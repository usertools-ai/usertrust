import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const mode: { cut: "before-newline" | "mid-record" | null; cutDone: boolean; failRead: boolean } = {
	cut: null,
	cutDone: false,
	failRead: false,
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
	return { ...fs, writeSync, readSync, default: { ...fs, writeSync, readSync } };
});

const { AuditWriterLockHeldError, createAuditWriter } = await import("../../src/audit/chain.js");
const { readChainDeadLetters } = await import("../../src/audit/dead-letters.js");
const { VAULT_DIR } = await import("../../src/shared/constants.js");

const dirs: string[] = [];
afterEach(() => {
	mode.cut = null;
	mode.cutDone = false;
	mode.failRead = false;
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
});
