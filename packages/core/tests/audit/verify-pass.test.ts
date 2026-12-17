import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	parseVerifyPass,
	passStillHolds,
	readVerifyPass,
	recordVerifyPass,
	verifyPassPath,
} from "../../src/audit/verify-pass.js";

interface Vector {
	name: string;
	text: string;
	chain: { valid: boolean; hashes: string[] };
	parses: boolean;
	holds: boolean;
}

// The one file every reader of the format is tested against.
const vectors = (
	JSON.parse(readFileSync(new URL("./verify-pass.vectors.json", import.meta.url), "utf-8")) as {
		vectors: Vector[];
	}
).vectors;

describe("verify pass record: golden vectors", () => {
	it("has vectors for every outcome", () => {
		expect(vectors.length).toBeGreaterThan(20);
		expect(vectors.some((v) => v.holds)).toBe(true);
		expect(vectors.some((v) => v.parses && !v.holds)).toBe(true);
		expect(vectors.some((v) => !v.parses)).toBe(true);
	});

	for (const v of vectors) {
		it(v.name, () => {
			const record = parseVerifyPass(v.text);
			expect(record !== null).toBe(v.parses);
			const holds = record !== null && passStillHolds(record, v.chain);
			expect(holds).toBe(v.holds);
		});
	}
});

describe("recordVerifyPass", () => {
	let dir: string;
	const AT = "2026-12-17T05:00:00.000Z";
	const hash = (c: string) => c.repeat(64);
	const event = (c: string) => ({ hash: hash(c) }) as never;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-pass-"));
		mkdirSync(join(dir, "audit"), { recursive: true });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("writes a record a strict reader accepts, owner-only, with no temp file left", () => {
		const out = recordVerifyPass(
			dir,
			{ result: { chainLength: 2 }, events: [event("a"), event("b")] },
			AT,
		);
		expect(out).toEqual({ recorded: true, at: AT, events: 2 });
		const record = readVerifyPass(dir);
		expect(record).toMatchObject({ v: 1, at: AT, events: 2, headHash: hash("b") });
		expect(record?.verifyVersion).toMatch(/^\d+\.\d+\.\d+/);
		expect(statSync(verifyPassPath(dir)).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "audit", "verify-pass")).mode & 0o777).toBe(0o700);
		expect(readFileSync(verifyPassPath(dir), "utf-8").endsWith("\n")).toBe(true);
		expect(readdirSync(join(dir, "audit", "verify-pass"))).toEqual(["pass.json"]);
	});

	it("replaces an older record", () => {
		recordVerifyPass(dir, { result: { chainLength: 1 }, events: [event("a")] }, AT);
		recordVerifyPass(dir, { result: { chainLength: 2 }, events: [event("a"), event("b")] }, AT);
		expect(readVerifyPass(dir)).toMatchObject({ events: 2, headHash: hash("b") });
	});

	it("writes nothing for an empty vault", () => {
		const out = recordVerifyPass(dir, { result: { chainLength: 0 }, events: [] }, AT);
		expect(out).toEqual({ recorded: false, reason: "empty" });
		expect(readVerifyPass(dir)).toBeNull();
	});

	it("writes nothing for a partial walk (events left out of it)", () => {
		const out = recordVerifyPass(
			dir,
			{ result: { chainLength: 1 }, events: [event("a"), event("b")] },
			AT,
		);
		expect(out).toEqual({ recorded: false, reason: "partial" });
		expect(readVerifyPass(dir)).toBeNull();
	});

	it("writes nothing when the head is not a hash", () => {
		const out = recordVerifyPass(
			dir,
			{ result: { chainLength: 1 }, events: [{ hash: "nope" } as never] },
			AT,
		);
		expect(out).toEqual({ recorded: false, reason: "partial" });
		expect(readVerifyPass(dir)).toBeNull();
	});

	it("returns a failed write instead of throwing", () => {
		// `audit/verify-pass` exists as a FILE: the directory cannot be made.
		writeFileSync(join(dir, "audit", "verify-pass"), "x");
		const out = recordVerifyPass(dir, { result: { chainLength: 1 }, events: [event("a")] }, AT);
		expect(out.recorded).toBe(false);
		expect(!out.recorded && out.reason).toBe("write-failed");
	});

	it("readVerifyPass is null when absent or not a record", () => {
		expect(readVerifyPass(dir)).toBeNull();
		mkdirSync(join(dir, "audit", "verify-pass"));
		writeFileSync(verifyPassPath(dir), "{}");
		expect(readVerifyPass(dir)).toBeNull();
	});
});
