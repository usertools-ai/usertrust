import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { incompletenessErrors } from "../../src/audit/complete.js";
import { readChainDeadLetters } from "../../src/audit/dead-letters.js";

/**
 * The reader's error handling after the queue is open. `fstatSync` and `closeSync` can be made to fail,
 * which a real file system will not do on demand.
 *
 * - Only the OPEN's own error can mean "no queue". An ENOENT from the fstat or the read is a queue that
 *   went wrong after it was opened: unreadable, never "nothing was dead-lettered".
 * - A close that fails must not throw past the result.
 */
const mode: { fstatFail: string | null; closeFail: string | null } = {
	fstatFail: null,
	closeFail: null,
};
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const fail = (code: string) => Object.assign(new Error(code), { code });
	return {
		...fs,
		fstatSync: ((fd: number, ...rest: unknown[]) => {
			if (mode.fstatFail !== null) throw fail(mode.fstatFail);
			return (fs.fstatSync as (...a: unknown[]) => unknown)(fd, ...rest);
		}) as typeof fs.fstatSync,
		closeSync: ((fd: number) => {
			// the real descriptor is still closed, so the run leaks nothing
			fs.closeSync(fd);
			if (mode.closeFail !== null) throw fail(mode.closeFail);
		}) as typeof fs.closeSync,
	};
});

const dirs: string[] = [];
afterEach(() => {
	mode.fstatFail = null;
	mode.closeFail = null;
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function vaultWithQueue(withQueue: boolean) {
	const v = mkdtempSync(join(tmpdir(), "dlq-reader-errors-"));
	dirs.push(v);
	mkdirSync(join(v, "dlq"), { recursive: true });
	if (withQueue) writeFileSync(join(v, "dlq", "dead-letters.jsonl"), "");
	return v;
}
const wording = (v: string) =>
	incompletenessErrors(readChainDeadLetters(v, () => undefined)).join("\n");

describe("readChainDeadLetters: errors after the open", () => {
	it("control: an empty queue reads as nothing missing, and an absent queue the same", () => {
		expect(readChainDeadLetters(vaultWithQueue(true), () => undefined)).toMatchObject({
			missing: 0,
		});
		expect(readChainDeadLetters(vaultWithQueue(false), () => undefined)).toMatchObject({
			missing: 0,
		});
		expect(wording(vaultWithQueue(true))).toBe("");
	});

	it("an ENOENT from the fstat is unreadable, not an absent queue", () => {
		const v = vaultWithQueue(true);
		mode.fstatFail = "ENOENT";
		expect(readChainDeadLetters(v, () => undefined)).toMatchObject({ unreadable: "ENOENT" });
		expect(wording(v)).toContain("INCOMPLETE?");
	});

	it("a close that fails is reported as unreadable and never throws past the result", () => {
		const v = vaultWithQueue(true);
		mode.closeFail = "EIO";
		expect(() => readChainDeadLetters(v, () => undefined)).not.toThrow();
		expect(readChainDeadLetters(v, () => undefined)).toMatchObject({ unreadable: "EIO" });
		expect(wording(v)).toContain("INCOMPLETE?");
	});

	it("a close that fails after a failed fstat keeps the first error", () => {
		const v = vaultWithQueue(true);
		mode.fstatFail = "EIO";
		mode.closeFail = "EBADF";
		expect(readChainDeadLetters(v, () => undefined)).toMatchObject({ unreadable: "EIO" });
	});
});
