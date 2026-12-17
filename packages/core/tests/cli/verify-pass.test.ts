// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `usertrust verify` leaves a pass record in the vault (audit/verify-pass.ts) when, and only when, its
 * verdict is a pass over the whole vault. Every other verdict writes nothing and leaves an older
 * record where it is; the record's head match is what retires a stale one.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditWriter } from "../../src/audit/chain.js";
import { verifyVaultReading } from "../../src/audit/verify.js";
import { passStillHolds, readVerifyPass, verifyPassPath } from "../../src/audit/verify-pass.js";
import { run as verifyRun } from "../../src/cli/verify.js";
import { VAULT_DIR } from "../../src/shared/constants.js";

let tempDir: string;
let out: string[];
let err: string[];

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "trust-verify-pass-"));
	mkdirSync(join(tempDir, VAULT_DIR, "audit"), { recursive: true });
	out = [];
	err = [];
	process.exitCode = 0;
	vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		out.push(args.map(String).join(" "));
	});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		err.push(String(chunk));
		return true;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
	rmSync(tempDir, { recursive: true, force: true });
});

const vaultDir = () => join(tempDir, VAULT_DIR);
const json = () =>
	JSON.parse(out.join("\n")) as { success: boolean; data: Record<string, unknown> };

async function appendEvents(n: number, from = 1): Promise<void> {
	const w = createAuditWriter(tempDir);
	try {
		for (let i = from; i < from + n; i++) {
			await w.appendEvent({ kind: "test.event", actor: "sys", data: { n: i } });
		}
	} finally {
		w.release();
	}
}

/** One event on the chain from writer A, and one lost from writer B: the vault is INCOMPLETE. */
async function vaultWithOneLostEvent(): Promise<void> {
	const a = createAuditWriter(tempDir);
	const b = createAuditWriter(tempDir);
	try {
		await a.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_kept" } });
		await expect(
			b.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_lost" } }),
		).rejects.toThrow();
	} finally {
		a.release();
		b.release();
	}
}

function headOf(n: number): string {
	const reading = verifyVaultReading(vaultDir());
	return reading.orderedHashes[n - 1] ?? "";
}

describe("usertrust verify: the pass record", () => {
	it("a pass writes it: when, how many events, the head, the version", async () => {
		await appendEvents(3);
		await verifyRun(tempDir);
		const record = readVerifyPass(vaultDir());
		expect(record).toMatchObject({ v: 1, events: 3, headHash: headOf(3) });
		expect(record?.at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
		expect(out.join("\n")).toContain("Pass recorded in the vault.");
		expect(process.exitCode).toBe(0);
	});

	it("--json: passRecorded true, and the record's time is the verdict's verifiedAt", async () => {
		await appendEvents(2);
		await verifyRun(tempDir, { json: true });
		const r = json();
		expect(r.success).toBe(true);
		expect(r.data.passRecorded).toBe(true);
		expect(readVerifyPass(vaultDir())?.at).toBe(r.data.verifiedAt);
	});

	it("anchor mode with its gates met writes it too", async () => {
		await appendEvents(2);
		const anchors = join(tempDir, "anchors.jsonl");
		writeFileSync(anchors, "");
		await verifyRun(tempDir, { json: true }, ["--anchor", anchors]);
		expect(json().data.passRecorded).toBe(true);
		expect(readVerifyPass(vaultDir())).toMatchObject({ events: 2 });
	});

	it("verify again over the same vault still passes: the record is not part of the chain", async () => {
		await appendEvents(2);
		await verifyRun(tempDir, { json: true });
		out.length = 0;
		await verifyRun(tempDir, { json: true });
		const r = json();
		expect(r.success).toBe(true);
		expect(r.data.chainLength).toBe(2);
		expect(process.exitCode).toBe(0);
	});

	describe("writes nothing", () => {
		it("on a tampered chain", async () => {
			await appendEvents(2);
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			const first = JSON.parse(lines[0] ?? "{}") as { data: Record<string, unknown> };
			first.data.n = 999;
			lines[0] = JSON.stringify(first);
			writeFileSync(log, `${lines.join("\n")}\n`);
			await verifyRun(tempDir, { json: true });
			expect(json().success).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			expect(readVerifyPass(vaultDir())).toBeNull();
			expect(process.exitCode).toBe(1);
		});

		it("on an INCOMPLETE vault (a dead letter with no event on the chain)", async () => {
			await vaultWithOneLostEvent();
			await verifyRun(tempDir, { json: true });
			expect(json().data.valid).toBe(true);
			expect(json().data.complete).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			expect(readVerifyPass(vaultDir())).toBeNull();
			expect(process.exitCode).toBe(1);
		});

		it("when --require-anchor is not met", async () => {
			await appendEvents(2);
			await verifyRun(tempDir, { json: true }, ["--require-anchor"]);
			expect(json().success).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			expect(readVerifyPass(vaultDir())).toBeNull();
			expect(process.exitCode).toBe(1);
		});

		it("on an empty vault", async () => {
			await verifyRun(tempDir, { json: true });
			expect(json().success).toBe(true);
			expect(json().data.passRecorded).toBe(false);
			expect(readVerifyPass(vaultDir())).toBeNull();
		});

		it("on no vault at all", async () => {
			const bare = mkdtempSync(join(tmpdir(), "trust-verify-pass-bare-"));
			try {
				await verifyRun(bare, { json: true });
				expect(readVerifyPass(join(bare, VAULT_DIR))).toBeNull();
			} finally {
				rmSync(bare, { recursive: true, force: true });
			}
		});
	});

	it("a failed verify leaves an older record exactly as it was", async () => {
		await appendEvents(2);
		await verifyRun(tempDir);
		const before = readFileSync(verifyPassPath(vaultDir()), "utf-8");
		const log = join(vaultDir(), "audit", "events.jsonl");
		const lines = readFileSync(log, "utf-8").trim().split("\n");
		const last = JSON.parse(lines[1] ?? "{}") as { data: Record<string, unknown> };
		last.data.n = 999;
		lines[1] = JSON.stringify(last);
		writeFileSync(log, `${lines.join("\n")}\n`);
		await verifyRun(tempDir);
		expect(process.exitCode).toBe(1);
		expect(readFileSync(verifyPassPath(vaultDir()), "utf-8")).toBe(before);
	});

	it("a record that cannot be written changes neither the verdict nor the exit code", async () => {
		await appendEvents(2);
		// `audit/verify-pass` is a FILE: the directory for the record cannot be made.
		writeFileSync(join(vaultDir(), "audit", "verify-pass"), "in the way");
		await verifyRun(tempDir, { json: true });
		const r = json();
		expect(r.success).toBe(true);
		expect(r.data.valid).toBe(true);
		expect(r.data.passRecorded).toBe(false);
		expect(process.exitCode).toBe(0);
		expect(err.join("")).toContain("could not record the pass in the vault");
	});

	describe("what a reader makes of it (a dashboard's check)", () => {
		const holds = (): boolean => {
			const record = readVerifyPass(vaultDir());
			const reading = verifyVaultReading(vaultDir());
			return (
				record !== null &&
				passStillHolds(record, { valid: reading.result.valid, hashes: reading.orderedHashes })
			);
		};

		it("holds right after the pass, and while events are appended", async () => {
			await appendEvents(2);
			await verifyRun(tempDir);
			expect(holds()).toBe(true);
			await appendEvents(2, 3);
			expect(holds()).toBe(true);
		});

		it("breaks when an event at or before the head is rewritten", async () => {
			await appendEvents(3);
			await verifyRun(tempDir);
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			const second = JSON.parse(lines[1] ?? "{}") as { data: Record<string, unknown> };
			second.data.n = 999;
			lines[1] = JSON.stringify(second);
			writeFileSync(log, `${lines.join("\n")}\n`);
			expect(holds()).toBe(false);
		});

		it("breaks when events are removed from the end", async () => {
			await appendEvents(3);
			await verifyRun(tempDir);
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			writeFileSync(log, `${lines.slice(0, 2).join("\n")}\n`);
			expect(holds()).toBe(false);
		});
	});
});
