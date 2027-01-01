// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A call that is charged no web search fee leaves the records it left before fees existed.
 *
 * `fixtures/no-search-records.json` was written by the release before web search fees (6.1.2) running the calls
 * below: for each, the hold, the receipt and every chain event, as JSON text, with only the per-run values (ids,
 * times, hashes, the vault path) replaced. This test runs the same calls and requires the same text, so a field
 * added to, moved in or renamed on a record that carries no fee fails here, key order included.
 *
 * The calls cover each governed surface with no search, a search count of zero, a count on a local endpoint, a
 * count with no token usage beside it, and a Chat Completions call, which has no published search fee.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trust } from "../../src/govern.js";
import { PRICING_TABLE_VERSION } from "../../src/ledger/pricing.js";
import type { TrustReceipt } from "../../src/shared/types.js";
import {
	anthropicClient,
	asEngine,
	create,
	destroy,
	drain,
	FakeMessageStream,
	heldAmount,
	helperStream,
	makeCappingEngine,
	makeRecordingAudit,
	openaiClient,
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

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "no-search-records.json");

const MESSAGE = { model: SONNET, max_tokens: 64, messages: [{ role: "user", content: "Hello" }] };
const RESPONSE = { model: "gpt-4o", input: "Hello", max_output_tokens: 64 };
const USAGE = { input_tokens: 1200, output_tokens: 340 };
const NO_SEARCHES = { web_search_requests: 0, web_fetch_requests: 0 };
const STREAM = [
	{ type: "message_start", message: { usage: { input_tokens: 1200, output_tokens: 1 } } },
	{ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
	{ type: "message_delta", usage: { output_tokens: 340, server_tool_use: NO_SEARCHES } },
];
const COMPLETED = {
	type: "response.completed",
	response: {
		id: "resp_1",
		output: [],
		usage: { input_tokens: 1200, output_tokens: 340 },
		tool_usage: { image_gen: { num_requests: 0 }, web_search: { num_requests: 0 } },
	},
};

type Run = (governed: unknown) => Promise<TrustReceipt>;

interface Case {
	name: string;
	client: Record<string, unknown>;
	run: Run;
	dryRun?: boolean;
}

const one =
	(path: readonly string[], params: Record<string, unknown>): Run =>
	async (governed) =>
		(await create(governed, path, params)).receipt;
const raw =
	(path: readonly string[], params: Record<string, unknown>): Run =>
	async (governed) =>
		drain(await create(governed, path, { ...params, stream: true }));

function cases(): Case[] {
	return [
		{
			name: "anthropic create",
			client: anthropicClient({ usage: USAGE }).client,
			run: one(["messages"], MESSAGE),
		},
		{
			name: "anthropic create, zero searches reported",
			client: anthropicClient({ usage: { ...USAGE, server_tool_use: NO_SEARCHES } }).client,
			run: one(["messages"], MESSAGE),
		},
		{
			name: "anthropic beta create",
			client: anthropicClient({ usage: USAGE }).client,
			run: one(["beta", "messages"], MESSAGE),
		},
		{
			name: "anthropic raw stream",
			client: anthropicClient({ streamEvents: STREAM }).client,
			run: raw(["messages"], MESSAGE),
		},
		{
			name: "anthropic messages.stream",
			client: anthropicClient({
				messageStream: () =>
					new FakeMessageStream({ events: STREAM, final: { id: "msg_1", usage: USAGE } }),
			}).client,
			run: (governed) => helperStream(governed, ["messages"], MESSAGE),
		},
		{
			name: "anthropic create, searches reported by a local endpoint",
			client: anthropicClient({
				usage: { ...USAGE, server_tool_use: { web_search_requests: 3 } },
				baseURL: "http://localhost:8000",
			}).client,
			run: one(["messages"], MESSAGE),
		},
		{
			name: "anthropic create, searches reported with no token usage",
			client: anthropicClient({ usage: { server_tool_use: { web_search_requests: 2 } } }).client,
			run: one(["messages"], MESSAGE),
		},
		{
			name: "anthropic create, dry run",
			client: anthropicClient({ usage: USAGE }).client,
			run: one(["messages"], MESSAGE),
			dryRun: true,
		},
		{
			name: "openai responses",
			client: openaiClient({ response: { output: [], usage: USAGE } }).client,
			run: one(["responses"], RESPONSE),
		},
		{
			name: "openai responses, zero searches reported",
			client: openaiClient({ response: COMPLETED.response }).client,
			run: one(["responses"], RESPONSE),
		},
		{
			name: "openai responses stream",
			client: openaiClient({ streamEvents: [{ type: "response.created" }, COMPLETED] }).client,
			run: raw(["responses"], RESPONSE),
		},
		{
			name: "openai responses, searches reported by a local endpoint",
			client: openaiClient({
				response: {
					output: [],
					usage: USAGE,
					tool_usage: { web_search: { num_requests: 3 } },
				},
				baseURL: "http://localhost:11434/v1",
			}).client,
			run: one(["responses"], RESPONSE),
		},
		{
			name: "openai chat completions",
			client: openaiClient().client,
			run: one(["chat", "completions"], {
				model: "gpt-4o",
				max_tokens: 64,
				messages: [{ role: "user", content: "Hello" }],
			}),
		},
	];
}

/** The per-run values of a record, replaced so two runs give the same text. */
function stable(value: unknown, vault: string): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, v) => {
			if (key === "transferId") return "<transfer>";
			if (key === "timestamp") return "<time>";
			if (key === "auditHash") return "<hash>";
			if (key === "chainPath" && typeof v === "string") return v.replace(vault, "<vault>");
			// The table in use, by its version: that moves with every price change. Any other value stays and fails.
			if ((key === "tableVersion" || key === "pricingTableVersion") && v === PRICING_TABLE_VERSION)
				return "<table>";
			return v;
		}),
	);
}

describe("a call with no web search fee leaves the records it always left", () => {
	let tmpVault: string;
	beforeEach(() => {
		tmpVault = join(tmpdir(), `no-search-${randomUUID()}`);
		mkdirSync(tmpVault, { recursive: true });
	});
	afterEach(() => {
		try {
			rmSync(tmpVault, { recursive: true, force: true });
		} catch {
			// best-effort
		}
	});

	it("the hold, the receipt and the chain events are the recorded text", async () => {
		const records: Record<string, unknown> = {};
		for (const [index, c] of cases().entries()) {
			const engine = makeCappingEngine();
			const audit = makeRecordingAudit();
			// A vault of its own: a vault keeps its spend, and one call's would lower the next one's budget.
			const vault = join(tmpVault, String(index));
			mkdirSync(vault);
			const governed = await trust(c.client, {
				dryRun: c.dryRun ?? false,
				budget: 1_000_000,
				vaultBase: vault,
				_engine: asEngine(engine),
				_audit: audit,
			});
			const receipt = await c.run(governed);
			await destroy(governed);
			records[c.name] = stable(
				{
					held: c.dryRun === true ? null : heldAmount(engine),
					receipt,
					events: audit.events.map((e) => ({ kind: e.kind, data: e.data })),
				},
				vault,
			);
		}
		expect(`${JSON.stringify(records, null, "\t")}\n`).toBe(readFileSync(FIXTURE, "utf-8"));
	});
});
