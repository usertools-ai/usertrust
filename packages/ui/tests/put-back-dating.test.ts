// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalize } from "../../core/src/audit/canonical.js";
import { createAuditWriter } from "../../core/src/audit/chain.js";
import { loadState } from "../src/server/state.js";
import { spendOverTime } from "../src/shared/aggregate.js";

// An event whose append failed and was put back later has the replay's time as its chain stamp. The dead-letter line that
// names it (its `eventHash`) is stamped when the call failed, and the dashboard dates the event by that line.
describe("a call put back from the dead-letter queue is dated by the line that names it", () => {
	const FAILED_AT = "2026-10-08T01:00:00.000Z";
	let tempDir: string;
	let vaultPath: string;
	let hashes: string[];

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-dating-"));
		vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		const writer = createAuditWriter(tempDir);
		for (const cost of [3, 5, 7]) {
			await writer.appendEvent({ kind: "llm_call", actor: "local", data: { cost, model: "m" } });
		}
		writer.release();
		hashes = readFileSync(join(vaultPath, "audit", "events.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { hash: string }).hash);
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** A dead-letter line as the writer wrote it, naming `eventHash` and carrying the payload of event `of`. */
	function letter(of: number, over: { eventHash?: string; timestamp?: unknown } = {}): string {
		const costs = [3, 5, 7];
		const entry = {
			source: "audit.chain.appendEvent",
			payload: { kind: "llm_call", actor: "local", data: { cost: costs[of], model: "m" } },
			error: "Audit writer lock held",
			timestamp: "timestamp" in over ? over.timestamp : FAILED_AT,
			eventHash: over.eventHash ?? hashes[of],
		};
		const checksum = createHash("sha256").update(canonicalize(entry)).digest("hex");
		return JSON.stringify({ ...entry, checksum, checksumAlg: "sha256" });
	}
	function queue(lines: string[]): void {
		mkdirSync(join(vaultPath, "dlq"), { recursive: true });
		writeFileSync(join(vaultPath, "dlq", "dead-letters.jsonl"), `${lines.join("\n")}\n`);
	}

	it("the named event's row is dated by its line, and the day buckets follow; the others keep their stamp", () => {
		queue([letter(1)]);
		const state = loadState(vaultPath);
		const [a, b, c] = state.rows;
		expect(b?.ts).toBe(FAILED_AT);
		expect(a?.ts).not.toBe(FAILED_AT);
		expect(c?.ts).not.toBe(FAILED_AT);
		const days = spendOverTime(state.rows, "day");
		expect(days.find((d) => d.bucket === "2026-10-08")).toMatchObject({ costUt: 5, count: 1 });
		expect(state.datedAt.get(hashes[1] as string)).toBe(FAILED_AT);
		expect(state.summary.chain.valid).toBe(true);
	});

	it("with no queue, or a queue naming nothing, every row keeps its own stamp", () => {
		const bare = loadState(vaultPath).rows.map((r) => r.ts);
		queue([letter(1, { eventHash: "f".repeat(64) })]);
		expect(loadState(vaultPath).rows.map((r) => r.ts)).toEqual(bare);
	});

	it("a line naming one event with another event's payload dates nothing", () => {
		queue([letter(2, { eventHash: hashes[0] as string })]);
		const state = loadState(vaultPath);
		expect(state.datedAt.size).toBe(0);
		expect(state.rows[0]?.ts).not.toBe(FAILED_AT);
	});

	it("a named line whose timestamp is not a time is named in the errors and the vault reads as not verified", () => {
		for (const bad of ["not a time", 42, null, ""]) {
			queue([letter(0, { eventHash: "e".repeat(64) }), letter(1, { timestamp: bad })]);
			const state = loadState(vaultPath);
			expect(state.summary.chain.valid, String(bad)).toBe(false);
			expect(state.verified, String(bad)).toBe(false);
			expect(state.summary.chain.errors.join(" "), String(bad)).toMatch(
				/dead-letter line 2 names event/,
			);
			// Never dated by a bad stamp: the event is not in the dated set.
			expect(state.datedAt.size, String(bad)).toBe(0);
		}
	});
});
