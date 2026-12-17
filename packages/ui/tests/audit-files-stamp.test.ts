// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

// The key `/api/vault-facts` uses to decide whether a full reload is due looks at every `*.jsonl` in the audit
// directory with `lstat` and never opens one. These rows run it over a named pipe (which blocks an `open` for reading
// until a writer shows up) and count the `open` calls through a pass-through `node:fs`.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ opens: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	return {
		...real,
		// An open of a `.jsonl` is recorded and refused (a real open of the pipe would block this test for good).
		openSync: ((p: Parameters<typeof real.openSync>[0], ...rest: unknown[]) => {
			if (String(p).endsWith(".jsonl")) {
				io.opens.push(String(p));
				throw Object.assign(new Error("refused by the test"), { code: "EACCES" });
			}
			return (real.openSync as (...a: unknown[]) => number)(p, ...rest);
		}) as typeof real.openSync,
	};
});

const { auditFilesStamp } = await import("../src/server/state.js");

const made: string[] = [];
afterEach(() => {
	io.opens.length = 0;
	for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function auditDir(): string {
	const root = mkdtempSync(join(tmpdir(), "stamp-"));
	made.push(root);
	const audit = join(root, "audit");
	mkdirSync(audit);
	return audit;
}

describe("auditFilesStamp", () => {
	it("returns at once over a named pipe called events.0001.jsonl, and opens no file", () => {
		const audit = auditDir();
		writeFileSync(join(audit, "events.jsonl"), "x\n");
		execFileSync("mkfifo", [join(audit, "events.0001.jsonl")]);
		const stamp = auditFilesStamp(audit);
		expect(stamp).toContain("events.0001.jsonl=");
		expect(stamp).toContain("events.jsonl=");
		expect(io.opens).toEqual([]);
	});

	it("changes when a segment arrives beside an unchanged live log, and when one is replaced", () => {
		const audit = auditDir();
		writeFileSync(join(audit, "events.jsonl"), "four\n");
		const before = auditFilesStamp(audit);
		expect(auditFilesStamp(audit)).toBe(before);
		writeFileSync(join(audit, "events.0001.jsonl"), "one\n");
		const withSegment = auditFilesStamp(audit);
		expect(withSegment).not.toBe(before);
		writeFileSync(join(audit, "events.0001.jsonl"), "one two\n");
		expect(auditFilesStamp(audit)).not.toBe(withSegment);
	});

	it("names the failure when the directory cannot be listed", () => {
		expect(auditFilesStamp(join(tmpdir(), "no-such-audit-dir-for-stamp"))).toBe("list:ENOENT");
	});
});
