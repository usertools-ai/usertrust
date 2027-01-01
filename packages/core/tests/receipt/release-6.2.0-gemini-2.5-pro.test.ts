// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A `gemini-2.5-pro` call recorded by release 6.2.0 still verifies after that model's price changed.
 *
 * `fixtures/release-6.2.0-gemini-2.5-pro/` holds what release 6.2.0 (built from its tag) wrote: the audit log of one
 * dry-run call through `trust()` (the provider's answer was canned) and the receipt the call returned. 6.2.0 priced the
 * model at 12.5 / 100 / 1.25. A record carries the rates it was charged at, so today's table must not change it.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyVault as pkgVerifyVault, verifyTransaction } from "../../../verify/src/index.js";
import { verifyChain, verifyVault } from "../../src/audit/verify.js";
import { costFromRates, getModelRates, PRICING_TABLE_VERSION } from "../../src/ledger/pricing.js";
import type { TrustReceipt } from "../../src/shared/types.js";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "release-6.2.0-gemini-2.5-pro");
const LOG = readFileSync(join(FIXTURE, "events.jsonl"), "utf-8");
const receipt = JSON.parse(readFileSync(join(FIXTURE, "receipt.json"), "utf-8")) as TrustReceipt;

const RECORDED = {
	inputPer1k: 12.5,
	outputPer1k: 100,
	cacheReadPer1k: 1.25,
	cacheWritePer1k: 12.5,
};

describe("a gemini-2.5-pro record written by 6.2.0, read by this version", () => {
	let vault: string;

	const writeLog = (log: string): void => writeFileSync(join(vault, "audit", "events.jsonl"), log);

	beforeEach(() => {
		vault = mkdtempSync(join(tmpdir(), "release-620-"));
		mkdirSync(join(vault, "audit"));
		writeLog(LOG);
		writeFileSync(
			join(vault, "audit", "events.jsonl.meta"),
			readFileSync(join(FIXTURE, "events.jsonl.meta")),
		);
	});

	afterEach(() => {
		rmSync(vault, { recursive: true, force: true });
	});

	it("verifies in usertrust and in usertrust-verify, and is the event its receipt names", () => {
		const chain = verifyChain(join(vault, "audit", "events.jsonl"));
		expect(chain).toMatchObject({ valid: true, eventsVerified: 1, errors: [] });
		expect(chain.latestHash).toBe(receipt.auditHash);
		for (const verify of [verifyVault, pkgVerifyVault]) {
			expect(verify(vault)).toMatchObject({
				valid: true,
				errors: [],
				chainLength: 1,
				validHashes: 1,
			});
		}
		const tx = verifyTransaction(vault, receipt.transferId);
		expect(tx).toMatchObject({ found: true, valid: true, errors: [] });
	});

	it("fails in both when one recorded rate is replaced with today's (the check reads the rates)", () => {
		const forged = LOG.replace('"outputPer1k":100', '"outputPer1k":75');
		expect(forged).not.toBe(LOG);
		writeLog(forged);
		expect(verifyVault(vault).valid).toBe(false);
		expect(pkgVerifyVault(vault).valid).toBe(false);
	});

	it("keeps the rates, the table version and the cost it was charged at, where the table now differs", () => {
		const { data } = JSON.parse(LOG) as { data: Record<string, unknown> };
		expect(data).toMatchObject({
			model: "gemini-2.5-pro",
			appliedRates: RECORDED,
			pricingTableVersion: "2026-12-28",
			cost: 160,
		});
		expect(receipt.pricing).toStrictEqual({ appliedRates: RECORDED, tableVersion: "2026-12-28" });
		expect(receipt.cost).toBe(160);

		const now = getModelRates("gemini-2.5-pro");
		expect(now).toStrictEqual({ inputPer1k: 15, outputPer1k: 75, cacheReadPer1k: 1.5 });
		expect(PRICING_TABLE_VERSION).not.toBe("2026-12-28");

		// The record alone reproduces its cost; today's table prices the same tokens differently.
		const cost = (rates: Parameters<typeof costFromRates>[0]): number =>
			costFromRates(rates, 4_000, 1_000, 8_000, 0);
		expect(receipt.usage).toMatchObject({
			inputTokens: 4_000,
			outputTokens: 1_000,
			cacheReadTokens: 8_000,
			cacheWriteTokens: 0,
		});
		expect(cost(RECORDED)).toBe(160);
		expect(cost(now)).toBe(147);
	});
});
