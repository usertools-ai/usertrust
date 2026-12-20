import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A dead letter that does not end in a newline must not swallow the next one.
 *
 * `writeSync` is mocked so a dead letter's write can be CUT: `before-newline` lands every byte but
 * the last (a complete record, no newline), `mid-record` lands half; either way the next call makes
 * no progress, so `writeFully` throws with the bytes on disk. `readSync` can be made to throw (the
 * tail read of the repair).
 *
 * The dead letters here come from the path the writer actually takes most often: another live process
 * holds the vault's lock (the parent PID stands in for it), so the append is refused and the event
 * is dead-lettered with NO lock held.
 */
const mode: {
	cut: "before-newline" | "mid-record" | null;
	cutDone: boolean;
	failRead: boolean;
	openFail: string | null;
	openFailPlain: string | null;
} = {
	cut: null,
	cutDone: false,
	failRead: false,
	openFail: null,
	openFailPlain: null,
};
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const writeSync = ((fd: number, data: unknown, ...rest: unknown[]) => {
		const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : (data as Buffer);
		// Only a dead letter's write is cut (its line carries the checksum algorithm): the lock file's
		// own writes, and every other, go through whole.
		if (mode.cut !== null && buf.includes('"checksumAlg"')) {
			if (mode.cutDone) return 0;
			const offset = typeof rest[0] === "number" ? rest[0] : 0;
			const length = typeof rest[1] === "number" ? rest[1] : buf.length - offset;
			const n = mode.cut === "before-newline" ? length - 1 : Math.floor(length / 2);
			mode.cutDone = true;
			return fs.writeSync(fd, buf, offset, n);
		}
		return (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
	}) as typeof fs.writeSync;
	const readSync = ((...a: unknown[]) => {
		if (mode.failRead) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
		return (fs.readSync as (...b: unknown[]) => number)(...a);
	}) as typeof fs.readSync;
	// An "a+" open of the queue that fails with the given code (only EACCES, from a mode 0200 file, can be provoked for
	// real here; the other codes are mocked), and optionally the plain "a" open as well.
	// The queue is opened with numeric flags (O_NOFOLLOW and O_NONBLOCK cannot be spelled as a string): read-write is the "a+"
	// open, write-only the plain "a" one.
	const accessMode = (flags: unknown) => (typeof flags === "number" ? flags & 3 : null);
	const isReadAppend = (flags: unknown) =>
		flags === "a+" || accessMode(flags) === fs.constants.O_RDWR;
	const isAppendOnly = (flags: unknown) =>
		flags === "a" || accessMode(flags) === fs.constants.O_WRONLY;
	const openSync = ((path: unknown, flags: unknown, ...rest: unknown[]) => {
		const queueOpen = String(path).endsWith("dead-letters.jsonl");
		if (mode.openFail && isReadAppend(flags) && queueOpen) {
			throw Object.assign(new Error(`${mode.openFail}: open failed`), { code: mode.openFail });
		}
		if (mode.openFailPlain && isAppendOnly(flags) && queueOpen) {
			throw Object.assign(new Error(`${mode.openFailPlain}: open failed`), {
				code: mode.openFailPlain,
			});
		}
		return (fs.openSync as (...a: unknown[]) => number)(path, flags, ...rest);
	}) as typeof fs.openSync;
	return {
		...fs,
		writeSync,
		readSync,
		openSync,
		default: { ...fs, writeSync, readSync, openSync },
	};
});

const { AuditWriterLockHeldError, createAuditWriter } = await import("../../src/audit/chain.js");
const { readChainDeadLetters } = await import("../../src/audit/dead-letters.js");
const { VAULT_DIR } = await import("../../src/shared/constants.js");

const dirs: string[] = [];
afterEach(() => {
	mode.cut = null;
	mode.cutDone = false;
	mode.failRead = false;
	mode.openFail = null;
	mode.openFailPlain = null;
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** A vault whose lock another live process holds, and a writer on it: every append is dead-lettered. */
function lockedVault() {
	const v = mkdtempSync(join(tmpdir(), "trust-dlq-newline-"));
	dirs.push(v);
	mkdirSync(join(v, VAULT_DIR, "audit"), { recursive: true });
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

async function deadLetter(writer: ReturnType<typeof createAuditWriter>, transferId: string) {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	const err = await writer
		.appendEvent({ kind: "llm_call", actor: "local", data: { transferId, pad: "x".repeat(200) } })
		.catch((e: unknown) => e);
	expect(err).toBeInstanceOf(AuditWriterLockHeldError);
}

const lines = (text: string) => text.split("\n").slice(0, -1);

describe("a dead letter that does not end in a newline does not swallow the next one", () => {
	it("a write cut just before its newline, then a second dead letter: two lines, both whole, both read", async () => {
		const { v, writer, queue } = lockedVault();
		mode.cut = "before-newline";
		await deadLetter(writer, "tx_first");
		mode.cut = null;
		mode.cutDone = false;
		// The record is complete and checksum-valid, and the queue ends without a newline.
		const afterCut = readFileSync(queue, "utf-8");
		expect(afterCut.endsWith("\n")).toBe(false);
		expect(JSON.parse(afterCut)).toMatchObject({ payload: { data: { transferId: "tx_first" } } });

		await deadLetter(writer, "tx_second");
		writer.release();
		const text = readFileSync(queue, "utf-8");
		expect(text.endsWith("\n")).toBe(true);
		const rows = lines(text);
		expect(rows).toHaveLength(2);
		expect(rows.map((r) => JSON.parse(r).payload.data.transferId)).toEqual([
			"tx_first",
			"tx_second",
		]);
		const read = readChainDeadLetters(join(v, VAULT_DIR), () => undefined);
		if ("unreadable" in read) throw new Error(read.unreadable);
		expect(read.missing).toBe(2);
		expect(read.missingByKind["<unreadable>"]).toBeUndefined();
		expect([...read.missingTransferIds].sort()).toEqual(["tx_first", "tx_second"]);
	});

	it("a write cut in the middle of the record: the torn line stays its own line, and the next record is whole", async () => {
		const { v, writer, queue } = lockedVault();
		mode.cut = "mid-record";
		await deadLetter(writer, "tx_torn");
		mode.cut = null;
		mode.cutDone = false;
		await deadLetter(writer, "tx_after");
		writer.release();
		const rows = lines(readFileSync(queue, "utf-8"));
		expect(rows).toHaveLength(2);
		expect(() => JSON.parse(rows[0] as string)).toThrow();
		expect(JSON.parse(rows[1] as string)).toMatchObject({
			payload: { data: { transferId: "tx_after" } },
		});
		const read = readChainDeadLetters(join(v, VAULT_DIR), () => undefined);
		if ("unreadable" in read) throw new Error(read.unreadable);
		expect(read.missingTransferIds).toEqual(["tx_after"]);
		expect(read.missingByKind["<unreadable>"]).toBe(1);
	});

	it("a queue that ends in a newline gets exactly the new line: no blank line, byte for byte", async () => {
		const { writer, queue } = lockedVault();
		await deadLetter(writer, "tx_a");
		const one = readFileSync(queue, "utf-8");
		await deadLetter(writer, "tx_b");
		writer.release();
		const two = readFileSync(queue, "utf-8");
		expect(two.startsWith(one)).toBe(true);
		const added = two.slice(one.length);
		expect(added.startsWith("\n")).toBe(false);
		expect(added.endsWith("\n")).toBe(true);
		expect(added.slice(0, -1).includes("\n")).toBe(false);
		expect(two.includes("\n\n")).toBe(false);
		expect(JSON.parse(added)).toMatchObject({ payload: { data: { transferId: "tx_b" } } });
	});

	it("an absent queue, and an empty one, start with the record: no leading newline", async () => {
		const { writer, queue } = lockedVault();
		await deadLetter(writer, "tx_new");
		expect(readFileSync(queue, "utf-8").startsWith("{")).toBe(true);
		writer.release();
		const empty = lockedVault();
		mkdirSync(join(empty.v, VAULT_DIR, "dlq"), { recursive: true });
		writeFileSync(empty.queue, "");
		await deadLetter(empty.writer, "tx_empty");
		empty.writer.release();
		expect(readFileSync(empty.queue, "utf-8").startsWith("{")).toBe(true);
	});

	it("a queue left unterminated by a crash, with no catch having run, is separated from the next record", async () => {
		const { writer, queue, v } = lockedVault();
		mkdirSync(join(v, VAULT_DIR, "dlq"), { recursive: true });
		writeFileSync(queue, '{"source":"left.by.a.crash","payload":{"kind":"x"}');
		await deadLetter(writer, "tx_next");
		writer.release();
		const rows = lines(readFileSync(queue, "utf-8"));
		expect(rows).toHaveLength(2);
		expect(rows[0]).toBe('{"source":"left.by.a.crash","payload":{"kind":"x"}');
		expect(JSON.parse(rows[1] as string)).toMatchObject({
			payload: { data: { transferId: "tx_next" } },
		});
	});

	it("a tail that cannot be read gets a newline anyway: a blank line is harmless, a merged record is not", async () => {
		const { v, writer, queue } = lockedVault();
		await deadLetter(writer, "tx_one");
		mode.failRead = true;
		await deadLetter(writer, "tx_two");
		mode.failRead = false;
		writer.release();
		const text = readFileSync(queue, "utf-8");
		expect(text).toContain("\n\n");
		const rows = lines(text).filter((r) => r !== "");
		expect(rows).toHaveLength(2);
		expect(rows.every((r) => JSON.parse(r).payload.data.transferId.startsWith("tx_"))).toBe(true);
		const read = readChainDeadLetters(join(v, VAULT_DIR), () => undefined);
		if ("unreadable" in read) throw new Error(read.unreadable);
		expect(read.missing).toBe(2);
	});
	// A queue the writer may append to but not read (mode 0200): "a+" is refused with EACCES, which must not lose the record.
	// Root reads anything, and chmod 0200 cannot remove read access on win32, so the rows below cannot hold there.
	const writeOnly = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;

	writeOnly(
		"a write-only queue with a terminated tail still gets the record, after a blank line readers skip",
		async () => {
			const { v, writer, queue } = lockedVault();
			mkdirSync(join(v, VAULT_DIR, "dlq"), { recursive: true });
			writeFileSync(queue, '{"source":"before","payload":{"kind":"x"}}\n');
			chmodSync(queue, 0o200);
			await deadLetter(writer, "tx_wo1");
			writer.release();
			chmodSync(queue, 0o600);
			const text = readFileSync(queue, "utf-8");
			expect(text.startsWith('{"source":"before","payload":{"kind":"x"}}\n\n{')).toBe(true);
			const rows = lines(text).filter((r) => r !== "");
			expect(rows).toHaveLength(2);
			expect(JSON.parse(rows[1] as string)).toMatchObject({
				payload: { data: { transferId: "tx_wo1" } },
			});
		},
	);

	writeOnly(
		"a write-only queue with an unterminated tail is separated from the record",
		async () => {
			const { v, writer, queue } = lockedVault();
			mkdirSync(join(v, VAULT_DIR, "dlq"), { recursive: true });
			writeFileSync(queue, '{"source":"left.by.a.crash","payload":{"kind":"x"}');
			chmodSync(queue, 0o200);
			await deadLetter(writer, "tx_wo2");
			writer.release();
			chmodSync(queue, 0o600);
			const rows = lines(readFileSync(queue, "utf-8")).filter((r) => r !== "");
			expect(rows).toHaveLength(2);
			expect(rows[0]).toBe('{"source":"left.by.a.crash","payload":{"kind":"x"}');
			expect(JSON.parse(rows[1] as string)).toMatchObject({
				payload: { data: { transferId: "tx_wo2" } },
			});
		},
	);

	it("any other open error is as it was: the failure is logged, nothing throws, and nothing is written", async () => {
		const { writer, queue } = lockedVault();
		mkdirSync(queue, { recursive: true }); // the queue path is a directory: EISDIR, not a permission error
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const err = await writer
			.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_dir" } })
			.catch((e: unknown) => e);
		writer.release();
		expect(err).toBeInstanceOf(AuditWriterLockHeldError);
		expect(errors.mock.calls.some((c) => String(c[0]).includes("Dead-letter write failed"))).toBe(
			true,
		);
	});
	// Whatever the read-write open fails with, the record is still written the way master's plain "a" open
	// writes it (never worse than master's open): the tail is unreadable, so a newline goes first.
	it.each([
		["EPERM"],
		["EIO"],
		["ERR_ACCESS_DENIED"], // pins the any-error fallback for a code a list would miss; not a reachable path on Node 22 (its permission model refuses the directory check first, before this open)
		["E_SOME_CODE_NOBODY_LISTED"],
	])(
		"a %s on the read-write open falls back to the plain open: the record is written, after a separating newline",
		async (code) => {
			const { writer, queue } = lockedVault();
			await deadLetter(writer, "tx_p1");
			mode.openFail = code;
			await deadLetter(writer, "tx_p2");
			mode.openFail = null;
			writer.release();
			const text = readFileSync(queue, "utf-8");
			expect(text).toContain("\n\n");
			const rows = lines(text).filter((r) => r !== "");
			expect(rows.map((r) => JSON.parse(r).payload.data.transferId)).toEqual(["tx_p1", "tx_p2"]);
		},
	);

	it("when the plain open fails too, the failure is logged, nothing throws and nothing is written, as on master", async () => {
		const { writer, queue } = lockedVault();
		await deadLetter(writer, "tx_e1");
		const before = readFileSync(queue, "utf-8");
		mode.openFail = "ERR_ACCESS_DENIED";
		mode.openFailPlain = "EIO";
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		await deadLetter(writer, "tx_e2");
		mode.openFail = null;
		mode.openFailPlain = null;
		writer.release();
		expect(readFileSync(queue, "utf-8")).toBe(before);
		expect(errors.mock.calls.some((c) => String(c[0]).includes("Dead-letter write failed"))).toBe(
			true,
		);
	});
});
