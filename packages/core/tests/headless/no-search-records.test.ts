// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A headless call that states nothing about web searches leaves the records it left before the controller knew of them.
 *
 * `fixtures/headless-no-search-records.json` was written by the code before `webSearch` and `webSearches` existed,
 * running the calls below: for each, the hold, the handle, the receipt and every chain event, as JSON text, with only
 * the per-run values (ids, times, hashes) replaced. This test runs the same calls and requires the same text, so a field
 * added to, moved in or renamed on such a record fails here, key order included.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AuthorizeParams,
	createGovernor,
	type SettleParams,
	type UnheldSettlementParams,
} from "../../src/headless.js";
import { PRICING_TABLE_VERSION } from "../../src/ledger/pricing.js";
import { VAULT_DIR } from "../../src/shared/constants.js";
import {
	asEngine,
	heldAmount,
	makeCappingEngine,
	makeRecordingAudit,
	SONNET,
} from "../govern/search-fee-fakes.js";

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

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "headless-no-search-records.json");

const AUTHORIZE = { model: SONNET, estimatedInputTokens: 1200, maxOutputTokens: 400 };
const USAGE = { inputTokens: 1200, outputTokens: 340 };

interface Case {
	name: string;
	authorize: AuthorizeParams;
	settle?: SettleParams;
	/** In place of a settle: a settle for a hold the controller does not have. */
	unheld?: Omit<UnheldSettlementParams, "transferId">;
	dryRun?: boolean;
}

const CASES: readonly Case[] = [
	{ name: "a complete report", authorize: AUTHORIZE, settle: USAGE },
	{
		name: "a complete report with cache tiers and a 1-hour share",
		authorize: { ...AUTHORIZE, estimatedCacheReadTokens: 9000, estimatedCacheWriteTokens: 500 },
		settle: {
			...USAGE,
			cacheReadTokens: 9000,
			cacheWriteTokens: 500,
			cacheWrite1hTokens: 200,
			chunksDelivered: 7,
			computeMs: 1500,
			usageTo: "2026-12-28T10:00:00.000Z",
		},
	},
	{ name: "no usage reported", authorize: AUTHORIZE, settle: {} },
	{ name: "an incomplete report", authorize: AUTHORIZE, settle: { outputTokens: 340 } },
	{
		name: "counts labelled estimated",
		authorize: AUTHORIZE,
		settle: { ...USAGE, usageSource: "estimated" },
	},
	{
		name: "a count above the plausibility ceiling",
		authorize: AUTHORIZE,
		settle: { inputTokens: 200_000_000, outputTokens: 340 },
	},
	{
		name: "a settle above its hold",
		authorize: { model: SONNET, estimatedInputTokens: 10, maxOutputTokens: 10 },
		settle: USAGE,
	},
	{
		name: "an OpenAI model",
		authorize: { ...AUTHORIZE, model: "gpt-4o" },
		settle: USAGE,
	},
	{
		name: "a local endpoint",
		authorize: { ...AUTHORIZE, model: "llama3.2", endpoint: { class: "local", runtime: "ollama" } },
		settle: USAGE,
	},
	{
		name: "a labelled call",
		authorize: {
			...AUTHORIZE,
			actor: "agent-7",
			principal: { id: "agent-7", unit: "research" },
			job: "job-1",
		},
		settle: USAGE,
	},
	{ name: "a dry run", authorize: AUTHORIZE, settle: USAGE, dryRun: true },
	{
		name: "a settle for a hold that is gone",
		authorize: AUTHORIZE,
		unheld: { ...USAGE, cacheReadTokens: 9000, usageSource: "provider" },
	},
];

/** The per-run values of a record, replaced so two runs give the same text. */
function stable(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, v) => {
			if (key === "transferId") return "<transfer>";
			if (key === "transferIdHash") return "<hash>";
			if (key === "timestamp") return "<time>";
			if (key === "createdAt") return "<time>";
			if (key === "auditHash") return "<hash>";
			// The table in use, by its version: that moves with every price change. Any other value stays and fails.
			if ((key === "tableVersion" || key === "pricingTableVersion") && v === PRICING_TABLE_VERSION)
				return "<table>";
			return v;
		}),
	);
}

/** Run one case against a controller of its own, and return its records. */
async function runCase(c: Case, vaultBase: string): Promise<Record<string, unknown>> {
	mkdirSync(join(vaultBase, VAULT_DIR), { recursive: true });
	const engine = makeCappingEngine();
	const audit = makeRecordingAudit();
	const governor = await createGovernor({
		dryRun: c.dryRun ?? false,
		budget: 1_000_000,
		vaultBase,
		_engine: asEngine(engine),
		_audit: audit,
	});
	const auth = await governor.authorize(c.authorize);
	const handle = JSON.parse(JSON.stringify(auth)) as unknown;
	let receipt: unknown = null;
	let outcome: unknown = null;
	if (c.unheld !== undefined) {
		outcome = await governor.recordUnheldSettlement({ transferId: "tx_gone", ...c.unheld });
		await governor.release(auth);
	} else {
		receipt = await governor.settle(auth, c.settle);
	}
	await governor.destroy();
	return stable({
		held: c.dryRun === true ? null : heldAmount(engine),
		handle,
		receipt,
		outcome,
		events: audit.events.map((e) => ({ kind: e.kind, actor: e.actor, data: e.data })),
	}) as Record<string, unknown>;
}

describe("a headless call that states no web search leaves the records it always left", () => {
	let tmpVault: string;
	beforeEach(() => {
		tmpVault = join(tmpdir(), `headless-no-search-${randomUUID()}`);
		mkdirSync(tmpVault, { recursive: true });
		process.env.USERTRUST_TEST = "1";
	});
	afterEach(() => {
		process.env.USERTRUST_TEST = "";
		rmSync(tmpVault, { recursive: true, force: true });
	});

	it("the hold, the handle, the receipt and the chain events are the recorded text", async () => {
		const records: Record<string, unknown> = {};
		for (const [index, c] of CASES.entries()) {
			// A vault of its own: a vault keeps its spend, and one call's would lower the next one's budget.
			records[c.name] = await runCase(c, join(tmpVault, String(index)));
		}
		expect(`${JSON.stringify(records, null, "\t")}\n`).toBe(readFileSync(FIXTURE, "utf-8"));
	});
});
