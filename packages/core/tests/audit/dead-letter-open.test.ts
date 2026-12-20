import { execFileSync, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriterLockHeldError, createAuditWriter } from "../../src/audit/chain.js";
import { incompletenessErrors } from "../../src/audit/complete.js";
import { readChainDeadLetters } from "../../src/audit/dead-letters.js";
import { VAULT_DIR } from "../../src/shared/constants.js";

/**
 * The dead-letter queue's path is opened like the log's: never through a symlink, and never in a way
 * that blocks. The dead letters here come from the path the writer takes most often: another live
 * process holds the vault's lock (the parent PID stands in for it), so the append is refused and the
 * event is dead-lettered with NO lock held.
 */
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.restoreAllMocks();
});

const CHILD = join(import.meta.dirname, "fixtures", "dlq-fifo-child.mts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
/** Well past a child's own time, well short of a hang. */
const BOUND_MS = 30_000;

/** The queue's reading, as `usertrust verify` words it for the vault. */
function verifyWording(v: string) {
	return incompletenessErrors(readChainDeadLetters(join(v, VAULT_DIR), () => undefined));
}

function lockedVault(holderPid = process.ppid) {
	const v = mkdtempSync(join(tmpdir(), "trust-dlq-open-"));
	dirs.push(v);
	mkdirSync(join(v, VAULT_DIR, "audit"), { recursive: true });
	mkdirSync(join(v, VAULT_DIR, "dlq"), { recursive: true });
	writeFileSync(
		join(v, VAULT_DIR, "audit", ".audit-writer.lock"),
		JSON.stringify({ pid: holderPid, startedAt: "2020-01-01T00:00:00Z" }),
	);
	return {
		v,
		writer: createAuditWriter(v),
		queue: join(v, VAULT_DIR, "dlq", "dead-letters.jsonl"),
	};
}

/** One refused append: it must reject with the lock error (the dead-letter write never throws into it). */
async function deadLetter(writer: ReturnType<typeof createAuditWriter>, transferId: string) {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const failed = vi.spyOn(console, "error").mockImplementation(() => {});
	const err = await writer
		.appendEvent({ kind: "llm_call", actor: "local", data: { transferId } })
		.catch((e: unknown) => e);
	expect(err).toBeInstanceOf(AuditWriterLockHeldError);
	return failed.mock.calls.some((c) => String(c[0]).includes("Dead-letter write failed"));
}

const posix = process.platform === "win32" ? it.skip : it;

describe("the dead-letter queue is opened without following a symlink and without blocking", () => {
	it("control: a plain queue takes the dead letter and nothing is reported failed", async () => {
		const { writer, queue } = lockedVault();
		expect(await deadLetter(writer, "tx_plain")).toBe(false);
		writer.release();
		const rows = readFileSync(queue, "utf-8").split("\n").filter(Boolean);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0] as string)).toMatchObject({
			payload: { data: { transferId: "tx_plain" } },
		});
	});

	posix(
		"a symlink at the queue's path is refused: the file it points at is never written, the append still rejects as before",
		async () => {
			const { v, writer, queue } = lockedVault();
			const outside = join(v, "outside.txt");
			writeFileSync(outside, "untouched\n");
			symlinkSync(outside, queue);
			expect(await deadLetter(writer, "tx_symlink")).toBe(true);
			writer.release();
			expect(readFileSync(outside, "utf-8")).toBe("untouched\n");
			// the reader must not follow the link either: a refused write is not "nothing was dead-lettered"
			expect(readChainDeadLetters(join(v, VAULT_DIR), () => undefined)).toMatchObject({
				unreadable: "ELOOP",
			});
			expect(verifyWording(v)[0]).toContain("INCOMPLETE?");
		},
	);

	posix("a dangling symlink at the queue's path is not created through", async () => {
		const { v, writer, queue } = lockedVault();
		const target = join(v, "never-created.txt");
		symlinkSync(target, queue);
		expect(await deadLetter(writer, "tx_dangling")).toBe(true);
		writer.release();
		expect(existsSync(target)).toBe(false);
		// a dangling link is unreadable, not an absent queue (which would read as "nothing missing")
		expect(verifyWording(v)[0]).toContain("INCOMPLETE?");
	});

	posix(
		"a FIFO at the queue's path takes no record, and nothing reaches a reader that holds it open",
		async () => {
			const { writer, queue } = lockedVault();
			execFileSync("mkfifo", [queue]);
			// a reader that holds the pipe open without blocking: before the fix the writer put the record into it
			const reader = openSync(queue, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
			expect(await deadLetter(writer, "tx_fifo")).toBe(true);
			writer.release();
			let got = 0;
			try {
				got = readSync(reader, Buffer.alloc(4096), 0, 4096, null);
			} catch (err) {
				if ((err as { code?: string }).code !== "EAGAIN") throw err;
			} finally {
				closeSync(reader);
			}
			expect(got).toBe(0);
		},
	);

	posix(
		"a write-only FIFO with no reader does not block the writer (the case O_NONBLOCK exists for)",
		() => {
			// The read-write open is refused (mode 0200), so the writer takes its write-only open, and a plain
			// write-only open of a FIFO with no reader blocks for good. A blocked open cannot be interrupted from
			// inside the process, so the write runs in a child with a deadline: a regression fails, it never hangs.
			const { v, writer, queue } = lockedVault(process.pid);
			writer.release();
			execFileSync("mkfifo", ["-m", "200", queue]);
			const run = spawnSync(process.execPath, ["--import", TSX, CHILD, "write", v], {
				encoding: "utf-8",
				timeout: BOUND_MS,
			});
			expect(run.signal).toBeNull();
			expect(run.stdout).toContain("done");
		},
		BOUND_MS + 10_000,
	);

	posix(
		"the reader does not block on a FIFO at the queue's path, and reports it unreadable",
		() => {
			const { v, writer, queue } = lockedVault();
			writer.release();
			execFileSync("mkfifo", [queue]);
			const run = spawnSync(
				process.execPath,
				["--import", TSX, CHILD, "read", v, join(v, VAULT_DIR)],
				{ encoding: "utf-8", timeout: BOUND_MS },
			);
			expect(run.signal).toBeNull();
			expect(run.stdout).toContain("unreadable:not a regular file");
		},
		BOUND_MS + 10_000,
	);
});
