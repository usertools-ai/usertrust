// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A chain that holds web search fee records verifies, on the REAL writer and both verifiers.
 *
 * Three calls are written to one vault with no audit fake: one charged a fee, one whose search count was refused,
 * and one that searched past its hold. The chain they leave must verify with core's own verifier and with
 * `usertrust-verify`, and the fee call's printout must show the searches its Spend is made of.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	verifyTransaction,
	verifyVault as verifyVaultStandalone,
} from "../../../verify/src/index.js";
import { verifyVault } from "../../src/audit/verify.js";
import { trust } from "../../src/govern.js";
import { VAULT_DIR } from "../../src/shared/constants.js";
import type { AuditEvent } from "../../src/shared/types.js";
import {
	anthropicClient,
	asEngine,
	create,
	destroy,
	makeCappingEngine,
	SONNET,
} from "./search-fee-fakes.js";

vi.mock("tigerbeetle-node", () => ({
	createClient: vi.fn(() => ({
		createAccounts: vi.fn(async () => []),
		createTransfers: vi.fn(async () => []),
		lookupAccounts: vi.fn(async () => []),
		lookupTransfers: vi.fn(async () => []),
		destroy: vi.fn(),
	})),
	AccountFlags: { linked: 1, debits_must_not_exceed_credits: 2, history: 4 },
	TransferFlags: { linked: 1, pending: 2, post_pending_transfer: 4, void_pending_transfer: 8 },
	CreateTransferError: { exists: 1, exceeds_credits: 34 },
	CreateAccountError: { exists: 1 },
	amount_max: 0xffffffffffffffffffffffffffffffffn,
}));

const MESSAGE = {
	model: SONNET,
	max_tokens: 64,
	messages: [{ role: "user", content: "Hello" }],
	tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
};
const usage = (web_search_requests: unknown) => ({
	input_tokens: 1200,
	output_tokens: 340,
	server_tool_use: { web_search_requests },
});

describe("a chain that holds web search fee records", () => {
	let vaultBase: string;
	beforeEach(() => {
		vaultBase = join(tmpdir(), `search-verify-${randomUUID()}`);
		mkdirSync(vaultBase, { recursive: true });
	});
	afterEach(() => {
		try {
			rmSync(vaultBase, { recursive: true, force: true });
		} catch {
			// best-effort
		}
	});

	it("verifies with core's verifier and with usertrust-verify, and prints the fee behind the Spend", async () => {
		const spent: string[] = [];
		for (const searches of [3, 10_001, 50]) {
			const governed = await trust(anthropicClient({ usage: usage(searches) }).client, {
				dryRun: false,
				budget: 10_000_000,
				vaultBase,
				_engine: asEngine(makeCappingEngine()),
			});
			const { receipt } = await create(governed, ["messages"], MESSAGE);
			await destroy(governed);
			spent.push(receipt.transferId);
		}
		const [charged, refused, capped] = spent as [string, string, string];

		const vault = join(vaultBase, VAULT_DIR);
		const events = readFileSync(join(vault, "audit", "events.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as AuditEvent);
		// The records under test are really on the chain: a fee, a refused count and a shortfall.
		expect(events.map((e) => e.kind)).toEqual([
			"llm_call",
			"llm_call",
			"usage_implausible",
			"llm_call",
			"settlement_shortfall",
		]);
		expect(events[0]?.data).toMatchObject({
			cost: 387,
			toolFees: [{ tool: "web_search", count: 3, ratePer1k: 100_000, source: "provider" }],
			chargeFormula: "exact-ceil-1+tool-fees",
		});
		expect(events[1]?.data).toMatchObject({ cost: 87, chargeFormula: "exact-ceil-1" });
		expect(events[1]?.data).not.toHaveProperty("toolFees");
		expect(events[2]?.data).toMatchObject({ toolUses: { web_search: 10_001 }, toolFee: "none" });
		expect(events[3]?.data).toMatchObject({ cost: 5087, chargeFormula: "exact-ceil-1+tool-fees" });

		for (const result of [verifyVault(vault), verifyVaultStandalone(vault)]) {
			expect(result.errors).toEqual([]);
			expect(result.valid).toBe(true);
			expect(result.chainLength).toBe(5);
			expect(result.validHashes).toBe(5);
		}

		for (const transferId of [charged, refused, capped]) {
			const tx = verifyTransaction(vault, transferId);
			expect(tx.errors).toEqual([]);
			expect(tx.found).toBe(true);
			expect(tx.valid).toBe(true);
		}
		const printed = verifyTransaction(vault, charged).receipt;
		expect(printed).toMatch(/Spend \.+ 387 UT/);
		expect(printed).toMatch(/Web searches \.+ 3 /);
		expect(printed).toMatch(/Rate search \/1k \.+ 100000 /);
		expect(printed).toMatch(/Search count from \.+ provider /);
		expect(printed).toContain("Web searches are one term of that sum.");
		const none = verifyTransaction(vault, refused).receipt;
		expect(none).not.toContain("Web searches");
		expect(none).toMatch(/Spend \.+ 87 UT/);

		// The fee is under its event's hash: a count changed on file is a chain that no longer verifies.
		const log = join(vault, "audit", "events.jsonl");
		const text = readFileSync(log, "utf-8");
		expect(text).toContain('"count":3');
		writeFileSync(log, text.replace('"count":3', '"count":2'));
		for (const result of [verifyVault(vault), verifyVaultStandalone(vault)]) {
			expect(result.valid).toBe(false);
		}
		expect(verifyTransaction(vault, charged).valid).toBe(false);
	});
});
