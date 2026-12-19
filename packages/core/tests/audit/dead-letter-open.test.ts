import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriterLockHeldError, createAuditWriter } from "../../src/audit/chain.js";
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

function lockedVault() {
	const v = mkdtempSync(join(tmpdir(), "trust-dlq-open-"));
	dirs.push(v);
	mkdirSync(join(v, VAULT_DIR, "audit"), { recursive: true });
	mkdirSync(join(v, VAULT_DIR, "dlq"), { recursive: true });
	writeFileSync(
		join(v, VAULT_DIR, "audit", ".audit-writer.lock"),
		JSON.stringify({ pid: process.ppid, startedAt: "2020-01-01T00:00:00Z" }),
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
		},
	);

	posix("a dangling symlink at the queue's path is not created through", async () => {
		const { v, writer, queue } = lockedVault();
		const target = join(v, "never-created.txt");
		symlinkSync(target, queue);
		expect(await deadLetter(writer, "tx_dangling")).toBe(true);
		writer.release();
		expect(existsSync(target)).toBe(false);
	});

	posix(
		"a FIFO at the queue's path does not block the writer, and nothing is written into it",
		async () => {
			const { writer, queue } = lockedVault();
			execFileSync("mkfifo", [queue]);
			// A plain open of a FIFO with no reader blocks the whole process for good, so this ends the run
			// (not just the test) if the open ever blocks again; the run's own timeout is the net.
			expect(await deadLetter(writer, "tx_fifo")).toBe(true);
			writer.release();
		},
	);
});
