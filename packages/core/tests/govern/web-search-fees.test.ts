// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Web search fees through `trust()`: Anthropic `create`, `stream`, `parse` and their beta forms, and OpenAI Responses,
 * plain and streaming.
 *
 * Expectations are worked by hand. Sonnet 4.6 is 30 in / 150 out per 1k (its hold reserves input at 37.5, the
 * 5-minute write rate); gpt-4o is 25 in / 100 out. One search at $10 per 1,000 is 100 usertokens, at $25 it is 250.
 *
 *   1,200 in + 340 out on Sonnet 4.6 = (36,000 + 51,000) / 1000 = 87.
 *   1,200 in + 340 out on gpt-4o     = (30,000 + 34,000) / 1000 = 64.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractPromptParts, trust } from "../../src/govern.js";
import {
	costFromRates,
	getModelRates,
	holdInputRate,
	holdInputTokens,
	holdTierRates,
} from "../../src/ledger/pricing.js";
import { evaluatePolicy } from "../../src/policy/gate.js";
import { PolicyDeniedError } from "../../src/shared/errors.js";
import type { TrustReceipt } from "../../src/shared/types.js";
import {
	anthropicClient,
	asEngine,
	create,
	dataOf,
	destroy,
	drain,
	FakeMessageStream,
	heldAmount,
	helperStream,
	makeCappingEngine,
	makeRecordingAudit,
	openaiClient,
	parse,
	SONNET,
	searchCall,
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

// The real gate, observed: what the policy gate was shown for a call.
vi.mock("../../src/policy/gate.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/gate.js")>();
	return { ...actual, evaluatePolicy: vi.fn(actual.evaluatePolicy) };
});

const USAGE = { input_tokens: 1200, output_tokens: 340 };
const SEARCH_TOOL = { type: "web_search_20250305", name: "web_search" };
const MESSAGE = { model: SONNET, max_tokens: 64, messages: [{ role: "user", content: "Hello" }] };
const SEARCHING = { ...MESSAGE, tools: [{ ...SEARCH_TOOL, max_uses: 5 }] };
const RESPONSE = { model: "gpt-4o", input: "Hello", max_output_tokens: 64 };
const RESPONSE_SEARCHING = { ...RESPONSE, tools: [{ type: "web_search" }], max_tool_calls: 5 };

const searches = (web_search_requests: unknown) => ({
	...USAGE,
	server_tool_use: { web_search_requests, web_fetch_requests: 0 },
});
const fee = (count: number, ratePer1k = 100_000, source = "provider") => [
	{ tool: "web_search", count, ratePer1k, source },
];

/** What a hold is without a search: the input estimate at the hold's input rate plus the output cap, rounded up. */
function tokenHold(
	request: Record<string, unknown>,
	kind: "anthropic" | "openai",
	plus = 0,
): number {
	const tokens = holdInputTokens(
		extractPromptParts(request, kind),
		JSON.parse(JSON.stringify(request)),
	);
	return kind === "anthropic"
		? Math.ceil((tokens * 37.5) / 1000 + (64 * 150) / 1000 + plus)
		: Math.ceil((tokens * 25) / 1000 + (64 * 100) / 1000 + plus);
}

/** A receipt's cost, recomputed from the receipt alone. */
function recompute(receipt: TrustReceipt): number {
	const usage = receipt.usage;
	const rates = receipt.pricing?.appliedRates;
	if (usage === undefined || rates === undefined) throw new Error("no counts or rates to add up");
	const tokens =
		usage.inputTokens * rates.inputPer1k +
		usage.outputTokens * rates.outputPer1k +
		usage.cacheReadTokens * rates.cacheReadPer1k +
		usage.cacheWriteTokens * rates.cacheWritePer1k;
	const fees = (receipt.toolFees ?? []).reduce((sum, f) => sum + f.count * f.ratePer1k, 0);
	return Math.max(1, Math.ceil((tokens + fees) / 1000));
}

describe("web search fees through trust()", () => {
	let tmpVault: string;
	beforeEach(() => {
		tmpVault = join(tmpdir(), `search-fees-${randomUUID()}`);
		mkdirSync(tmpVault, { recursive: true });
		vi.mocked(evaluatePolicy).mockClear();
	});
	afterEach(() => {
		try {
			rmSync(tmpVault, { recursive: true, force: true });
		} catch {
			// best-effort
		}
	});

	/** A governed client on a vault of its own: a vault keeps its spend, and one call's would lower the next budget. */
	async function governedFor(client: Record<string, unknown>, opts: Record<string, unknown> = {}) {
		const engine = makeCappingEngine();
		const audit = makeRecordingAudit();
		const vault = join(tmpVault, randomUUID());
		mkdirSync(vault);
		const governed = await trust(client, {
			dryRun: false,
			budget: 10_000_000,
			vaultBase: vault,
			_engine: asEngine(engine),
			_audit: audit,
			...opts,
		});
		return { governed, engine, audit };
	}

	// ── The charge and its record ──

	it("Anthropic create: 3 searches are 300 usertokens on top of the tokens, on the receipt and the chain", async () => {
		const { governed, engine, audit } = await governedFor(
			anthropicClient({ usage: searches(3) }).client,
		);
		const { receipt } = await create(governed, ["messages"], SEARCHING);
		await destroy(governed);

		// 87 for the tokens + 3 x 100000 / 1000.
		expect(receipt.cost).toBe(387);
		expect(receipt.toolFees).toEqual(fee(3));
		expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
		expect(receipt.usage).toEqual({
			inputTokens: 1200,
			outputTokens: 340,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		expect(receipt.usageSource).toBe("provider");
		expect(recompute(receipt)).toBe(387);
		// The hold covered it, so the whole charge was posted.
		expect(receipt.postedCost).toBeUndefined();
		expect(engine.postPendingSpend).toHaveBeenCalledWith(receipt.transferId, 387);

		const [call] = dataOf(audit, "llm_call");
		expect(call?.cost).toBe(387);
		expect(call?.toolFees).toEqual(fee(3));
		expect(call?.chargeFormula).toBe("exact-ceil-1+tool-fees");
		expect(dataOf(audit, "usage_implausible")).toEqual([]);
		expect(dataOf(audit, "settlement_shortfall")).toEqual([]);
	});

	it("the fee record is frozen, on the receipt and on the chain event", async () => {
		const { governed, audit } = await governedFor(anthropicClient({ usage: searches(3) }).client);
		const { receipt } = await create(governed, ["messages"], SEARCHING);
		await destroy(governed);
		for (const fees of [receipt.toolFees, dataOf(audit, "llm_call")[0]?.toolFees]) {
			expect(Object.isFrozen(fees)).toBe(true);
			expect(Object.isFrozen((fees as unknown[])[0])).toBe(true);
		}
	});

	it("beta create, parse and beta parse charge the same", async () => {
		for (const call of [
			(g: unknown) => create(g, ["beta", "messages"], SEARCHING).then((r) => r.receipt),
			(g: unknown) => parse(g, ["messages"], SEARCHING),
			(g: unknown) => parse(g, ["beta", "messages"], SEARCHING),
		]) {
			const { governed } = await governedFor(anthropicClient({ usage: searches(3) }).client);
			const receipt = await call(governed);
			await destroy(governed);
			expect(receipt.cost).toBe(387);
			expect(receipt.toolFees).toEqual(fee(3));
			expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
		}
	});

	it("fee and tokens are one sum with one rounding", async () => {
		// 1 input token is 0.03: with one search the sum is 100.03, which rounds up to 101.
		const fraction = await governedFor(
			anthropicClient({
				usage: { input_tokens: 1, output_tokens: 0, server_tool_use: { web_search_requests: 1 } },
			}).client,
		);
		const a = await create(fraction.governed, ["messages"], SEARCHING);
		await destroy(fraction.governed);
		expect(a.receipt.cost).toBe(101);

		// No tokens and one search is exactly 100: the 1-usertoken minimum is not added before the fee.
		const none = await governedFor(
			anthropicClient({
				usage: { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 1 } },
			}).client,
		);
		const b = await create(none.governed, ["messages"], SEARCHING);
		await destroy(none.governed);
		expect(b.receipt.cost).toBe(100);
		expect(recompute(b.receipt)).toBe(100);
	});

	it("a dry run records the fee and touches no ledger", async () => {
		const { governed, engine, audit } = await governedFor(
			anthropicClient({ usage: searches(3) }).client,
			{ dryRun: true, budget: 10_000 },
		);
		const { receipt } = await create(governed, ["messages"], SEARCHING);
		await destroy(governed);
		expect(receipt.cost).toBe(387);
		expect(receipt.toolFees).toEqual(fee(3));
		expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
		expect(receipt.budgetRemaining).toBe(10_000 - 387);
		expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(3));
		expect(engine.spendPending).not.toHaveBeenCalled();
		expect(engine.postPendingSpend).not.toHaveBeenCalled();
	});

	// ── The hold ──

	it("the hold reserves the request's own limit: max_uses x the rate", async () => {
		const { governed, engine } = await governedFor(anthropicClient({ usage: USAGE }).client);
		await create(governed, ["messages"], SEARCHING);
		await destroy(governed);
		// 5 x 100000 / 1000 = 500 on top of the tokens.
		expect(heldAmount(engine)).toBe(tokenHold(SEARCHING, "anthropic", 500));
		expect(heldAmount(engine)).toBeGreaterThan(500);
	});

	it("with no limit of its own, a request that declares web search reserves a flat 1,000", async () => {
		const request = { ...MESSAGE, tools: [SEARCH_TOOL] };
		const { governed, engine } = await governedFor(anthropicClient({ usage: USAGE }).client);
		await create(governed, ["messages"], request);
		await destroy(governed);
		expect(heldAmount(engine)).toBe(tokenHold(request, "anthropic", 1_000));
	});

	it("a request that declares no web search holds what it held before", async () => {
		const withTool = { ...MESSAGE, tools: [{ name: "get_weather", input_schema: {} }] };
		for (const request of [MESSAGE, withTool]) {
			const { governed, engine } = await governedFor(anthropicClient({ usage: USAGE }).client);
			await create(governed, ["messages"], request);
			await destroy(governed);
			expect(heldAmount(engine)).toBe(tokenHold(request, "anthropic"));
		}
	});

	it("OpenAI Responses: max_tool_calls x the rate of the declared tool, else a flat 1,000", async () => {
		const preview = { ...RESPONSE, tools: [{ type: "web_search_preview" }], max_tool_calls: 3 };
		const uncapped = { ...RESPONSE, tools: [{ type: "web_search" }] };
		const rows: [Record<string, unknown>, number][] = [
			[RESPONSE_SEARCHING, 500], // 5 x 100000 / 1000
			[preview, 750], // 3 x 250000 / 1000: gpt-4o is not a reasoning model
			[uncapped, 1_000],
			[RESPONSE, 0],
			[{ ...RESPONSE, max_tool_calls: 5 }, 0],
		];
		for (const [request, reserved] of rows) {
			const { governed, engine } = await governedFor(
				openaiClient({ response: { output: [], usage: USAGE } }).client,
			);
			await create(governed, ["responses"], request);
			await destroy(governed);
			expect(heldAmount(engine), JSON.stringify(request)).toBe(
				tokenHold(request, "openai", reserved),
			);
		}
	});

	it("a local endpoint and Chat Completions reserve nothing for a declared search tool", async () => {
		const local = await governedFor(
			anthropicClient({ usage: USAGE, baseURL: "http://localhost:8000" }).client,
		);
		const localCall = await create(local.governed, ["messages"], SEARCHING);
		await destroy(local.governed);
		// A local model's hold is in nominal units; 500 more would stand out.
		expect(heldAmount(local.engine)).toBeLessThan(500);
		expect(localCall.receipt.toolFees).toBeUndefined();

		const chat = await governedFor(openaiClient().client);
		const request = {
			model: "gpt-4o",
			max_tokens: 64,
			messages: [{ role: "user", content: "Hello" }],
			tools: [{ type: "web_search" }],
			max_tool_calls: 5,
		};
		await create(chat.governed, ["chat", "completions"], request);
		await destroy(chat.governed);
		expect(heldAmount(chat.engine)).toBe(tokenHold(request, "openai"));
	});

	it("the policy gate and the budget see the hold with the search part in it", async () => {
		const first = await governedFor(anthropicClient({ usage: USAGE }).client);
		await create(first.governed, ["messages"], SEARCHING);
		await destroy(first.governed);
		const shown = vi.mocked(evaluatePolicy).mock.calls.at(-1)?.[1] as Record<string, unknown>;
		expect(shown.estimated_cost).toBe(tokenHold(SEARCHING, "anthropic", 500));
		expect(shown.budget_remaining_after).toBe(10_000_000 - tokenHold(SEARCHING, "anthropic", 500));

		// A budget that covers the tokens but not the search reservation refuses the call before it is sent.
		const budget = tokenHold(SEARCHING, "anthropic", 499);
		expect(budget).toBeGreaterThan(tokenHold(SEARCHING, "anthropic"));
		const fake = anthropicClient({ usage: USAGE });
		const tight = await governedFor(fake.client, { budget });
		await expect(create(tight.governed, ["messages"], SEARCHING)).rejects.toThrow(
			PolicyDeniedError,
		);
		await destroy(tight.governed);
		expect(fake.create).not.toHaveBeenCalled();
		expect(tight.engine.spendPending).not.toHaveBeenCalled();

		// One usertoken more, and the same call is held and sent.
		const enough = await governedFor(anthropicClient({ usage: USAGE }).client, {
			budget: budget + 1,
		});
		await create(enough.governed, ["messages"], SEARCHING);
		await destroy(enough.governed);
		expect(heldAmount(enough.engine)).toBe(budget + 1);
	});

	it("a call that reports no usage is charged the token estimate, without the search reservation", async () => {
		const { governed, engine } = await governedFor(anthropicClient({ usage: undefined }).client);
		const { receipt } = await create(governed, ["messages"], SEARCHING);
		await destroy(governed);
		const tokens = holdInputTokens(
			extractPromptParts(SEARCHING, "anthropic"),
			JSON.parse(JSON.stringify(SEARCHING)),
		);
		// The metered estimate: the input estimate at the input rate (30) plus the output cap. No 500.
		expect(receipt.cost).toBe(Math.ceil((tokens * 30) / 1000 + (64 * 150) / 1000));
		expect(receipt.usageSource).toBe("estimated");
		expect(receipt.toolFees).toBeUndefined();
		expect(receipt.chargeFormula).toBe("exact-ceil-1");
		expect(heldAmount(engine)).toBe(tokenHold(SEARCHING, "anthropic", 500));
	});

	it("a settle above its hold is posted at the hold, and the shortfall is on the chain", async () => {
		const request = { ...MESSAGE, tools: [SEARCH_TOOL] };
		const { governed, engine, audit } = await governedFor(
			anthropicClient({ usage: searches(50) }).client,
		);
		const { receipt } = await create(governed, ["messages"], request);
		await destroy(governed);
		const held = tokenHold(request, "anthropic", 1_000);
		expect(heldAmount(engine)).toBe(held);
		// 87 + 50 x 100000 / 1000 = 5,087: the true cost stays on the receipt.
		expect(receipt.cost).toBe(5_087);
		expect(receipt.toolFees).toEqual(fee(50));
		expect(receipt.postedCost).toBe(held);
		expect(dataOf(audit, "llm_call")[0]?.cost).toBe(5_087);
		expect(dataOf(audit, "settlement_shortfall")).toEqual([
			{
				model: SONNET,
				actual: 5_087,
				posted: held,
				shortfall: 5_087 - held,
				transferId: receipt.transferId,
			},
		]);
	});

	it("searches a request did not declare are still charged, against a hold that reserved nothing for them", async () => {
		const { governed, engine, audit } = await governedFor(
			anthropicClient({ usage: searches(2) }).client,
		);
		const { receipt } = await create(governed, ["messages"], MESSAGE);
		await destroy(governed);
		expect(heldAmount(engine)).toBe(tokenHold(MESSAGE, "anthropic"));
		expect(receipt.cost).toBe(287);
		expect(receipt.toolFees).toEqual(fee(2));
		expect(receipt.postedCost).toBe(tokenHold(MESSAGE, "anthropic"));
		expect(dataOf(audit, "settlement_shortfall")).toHaveLength(1);
	});

	// ── Counts that cannot be used ──

	it("a bad count never throws and never charges: the tokens are priced as usual and the figure is recorded", async () => {
		const bad: [unknown, number][] = [
			[2.5, 2.5],
			[-1, 0],
			[Number.NaN, 0],
			[Number.POSITIVE_INFINITY, Number.MAX_VALUE],
			["3", 0],
			[10_001, 10_001],
			[{ n: 3 }, 0],
		];
		for (const [raw, figure] of bad) {
			const { governed, engine, audit } = await governedFor(
				anthropicClient({ usage: searches(raw) }).client,
			);
			const { receipt } = await create(governed, ["messages"], SEARCHING);
			await destroy(governed);
			const label = String(raw);
			expect(receipt.cost, label).toBe(87);
			expect(receipt.toolFees, label).toBeUndefined();
			expect(receipt.chargeFormula, label).toBe("exact-ceil-1");
			expect(receipt.usageSource, label).toBe("provider");
			expect(receipt.usage?.inputTokens, label).toBe(1200);
			expect(engine.postPendingSpend, label).toHaveBeenCalledWith(receipt.transferId, 87);
			const call = dataOf(audit, "llm_call")[0];
			expect(call?.cost, label).toBe(87);
			expect(call !== undefined && "toolFees" in call, label).toBe(false);
			// Written after the call it annotates, and holding only figures the chain can hold.
			expect(
				audit.events.map((e) => e.kind),
				label,
			).toEqual(["llm_call", "usage_implausible"]);
			const record = dataOf(audit, "usage_implausible")[0];
			expect(record, label).toEqual({
				model: SONNET,
				transferId: receipt.transferId,
				toolUses: { web_search: figure },
				ceilingToolUsesPerResponse: 10_000,
				toolFee: "none",
			});
			expect(JSON.parse(JSON.stringify(record)), label).toEqual(record);
		}
	});

	it("a bad count on OpenAI Responses is refused too, and is not replaced by counting the output", async () => {
		const { governed, audit } = await governedFor(
			openaiClient({
				response: {
					output: [searchCall("completed", "search")],
					usage: USAGE,
					tool_usage: { web_search: { num_requests: 2.5 } },
				},
			}).client,
		);
		const { receipt } = await create(governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(governed);
		expect(receipt.cost).toBe(64);
		expect(receipt.toolFees).toBeUndefined();
		expect(dataOf(audit, "usage_implausible")[0]?.toolUses).toEqual({ web_search: 2.5 });
	});

	it("a response whose token counts are refused is charged the estimate, with no fee", async () => {
		const { governed, audit } = await governedFor(
			anthropicClient({
				usage: {
					input_tokens: 1e12,
					output_tokens: 340,
					server_tool_use: { web_search_requests: 3 },
				},
			}).client,
		);
		const { receipt } = await create(governed, ["messages"], SEARCHING);
		await destroy(governed);
		expect(receipt.usageSource).toBe("estimated");
		expect(receipt.toolFees).toBeUndefined();
		expect(receipt.chargeFormula).toBe("exact-ceil-1");
		const record = dataOf(audit, "usage_implausible")[0];
		expect(record?.charged).toBe("estimate");
		expect(record !== undefined && "toolUses" in record).toBe(false);
	});

	// ── Streams ──

	const start = { type: "message_start", message: { usage: { input_tokens: 1200 } } };
	const text = { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } };
	const delta = (output_tokens: number, web_search_requests: unknown) => ({
		type: "message_delta",
		usage: { output_tokens, server_tool_use: { web_search_requests } },
	});

	it("a raw stream: the count is cumulative, so the largest stands and nothing is added twice", async () => {
		const rows: [unknown[], number][] = [
			[[start, delta(100, 1), text, delta(340, 3)], 3], // not 1 + 3
			[[start, delta(100, 2), delta(340, 2)], 2], // a repeat, not 2 + 2
			[[start, delta(100, 3), delta(340, 1)], 3], // a later, smaller figure does not lower it
		];
		for (const [events, count] of rows) {
			const { governed, audit } = await governedFor(
				anthropicClient({ streamEvents: events }).client,
			);
			const receipt = await drain(
				await create(governed, ["messages"], { ...SEARCHING, stream: true }),
			);
			await destroy(governed);
			expect(receipt.cost, JSON.stringify(events)).toBe(87 + count * 100);
			expect(receipt.toolFees).toEqual(fee(count));
			expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
			expect(recompute(receipt)).toBe(87 + count * 100);
			expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(count));
		}
	});

	it("messages.stream and beta.messages.stream: the final message repeats the count and it is charged once", async () => {
		for (const path of [["messages"], ["beta", "messages"]]) {
			const { governed, audit } = await governedFor(
				anthropicClient({
					messageStream: () =>
						new FakeMessageStream({
							events: [start, delta(100, 1), delta(340, 2)],
							final: { id: "msg_1", usage: searches(2) },
						}),
				}).client,
			);
			const receipt = await helperStream(governed, path, SEARCHING);
			await destroy(governed);
			expect(receipt.cost, path.join(".")).toBe(287);
			expect(receipt.toolFees).toEqual(fee(2));
			expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
			expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(2));
		}
	});

	it("messages.stream: a final message with no count keeps the one the events reported", async () => {
		const { governed } = await governedFor(
			anthropicClient({
				messageStream: () =>
					new FakeMessageStream({
						events: [start, delta(340, 2)],
						final: { id: "msg_1", usage: USAGE },
					}),
			}).client,
		);
		const receipt = await helperStream(governed, ["messages"], SEARCHING);
		await destroy(governed);
		expect(receipt.cost).toBe(287);
		expect(receipt.toolFees).toEqual(fee(2));
	});

	it("a bad count in a stream is refused for the whole call, whatever the other events say", async () => {
		const { governed, audit } = await governedFor(
			anthropicClient({ streamEvents: [start, delta(100, 2), delta(340, "many")] }).client,
		);
		const receipt = await drain(
			await create(governed, ["messages"], { ...SEARCHING, stream: true }),
		);
		await destroy(governed);
		expect(receipt.cost).toBe(87);
		expect(receipt.toolFees).toBeUndefined();
		expect(receipt.chargeFormula).toBe("exact-ceil-1");
		expect(dataOf(audit, "usage_implausible")[0]).toMatchObject({
			toolUses: { web_search: 0 },
			toolFee: "none",
		});
	});

	it("a raw stream the caller stops early settles what it reported so far, searches included", async () => {
		const events = [start, delta(100, 1), text, delta(340, 3)];
		const { governed, engine } = await governedFor(
			anthropicClient({ streamEvents: events }).client,
		);
		const receipt = await drain(
			await create(governed, ["messages"], { ...SEARCHING, stream: true }),
			2,
		);
		await destroy(governed);
		// 1,200 in + 100 out = (36,000 + 15,000) / 1000 = 51, plus the one search reported by then.
		expect(receipt.cost).toBe(151);
		expect(receipt.toolFees).toEqual(fee(1));
		expect(engine.voidPendingSpend).not.toHaveBeenCalled();
	});

	it("a raw stream stopped before any count arrived is charged no fee, and is priced as it was before", async () => {
		const events = [start, text, delta(340, 3)];
		const plain = await governedFor(anthropicClient({ streamEvents: events }).client);
		const before = await drain(
			await create(plain.governed, ["messages"], { ...MESSAGE, stream: true }),
			1,
		);
		await destroy(plain.governed);

		const { governed } = await governedFor(anthropicClient({ streamEvents: events }).client);
		const receipt = await drain(
			await create(governed, ["messages"], { ...SEARCHING, stream: true }),
			1,
		);
		await destroy(governed);
		// Only the input arrived: an incomplete report, priced by the rule for one (the estimate or the counts,
		// whichever is more), with no fee and no usage block.
		expect(receipt.usageSource).toBe("estimated");
		expect(receipt.usage).toBeUndefined();
		expect(receipt.toolFees).toBeUndefined();
		expect(receipt.chargeFormula).toBe("exact-ceil-1");
		expect(before.usageSource).toBe("estimated");
		expect(receipt.cost).toBeGreaterThanOrEqual(before.cost);
		expect(receipt.cost).toBeLessThan(before.cost + 100);
	});

	it("a stream the provider breaks is voided: nothing is charged, fee or tokens", async () => {
		async function* broken(): AsyncGenerator<unknown> {
			yield start;
			yield delta(100, 2);
			throw new Error("connection reset");
		}
		const fake = anthropicClient();
		fake.create.mockImplementation(async () => broken());
		const { governed, engine, audit } = await governedFor(fake.client);
		const result = await create(governed, ["messages"], { ...SEARCHING, stream: true });
		await expect(drain(result)).rejects.toThrow("connection reset");
		await destroy(governed);
		expect(engine.voidPendingSpend).toHaveBeenCalledOnce();
		expect(engine.postPendingSpend).not.toHaveBeenCalled();
		expect(dataOf(audit, "llm_call")).toEqual([]);
	});

	it("messages.stream: an abort by the caller settles what was reported; an error voids", async () => {
		const aborted = await governedFor(
			anthropicClient({
				messageStream: () =>
					new FakeMessageStream({ events: [start, delta(100, 1), delta(340, 3)], stopAfter: 2 }),
			}).client,
		);
		const receipt = await helperStream(aborted.governed, ["messages"], SEARCHING);
		await destroy(aborted.governed);
		expect(receipt.cost).toBe(151);
		expect(receipt.toolFees).toEqual(fee(1));

		const failed = await governedFor(
			anthropicClient({
				messageStream: () =>
					new FakeMessageStream({ events: [start, delta(100, 1), delta(340, 3)], failAfter: 2 }),
			}).client,
		);
		await expect(helperStream(failed.governed, ["messages"], SEARCHING)).rejects.toThrow(
			"stream interrupted",
		);
		await destroy(failed.governed);
		expect(failed.engine.voidPendingSpend).toHaveBeenCalledOnce();
		expect(failed.engine.postPendingSpend).not.toHaveBeenCalled();
		expect(dataOf(failed.audit, "llm_call")).toEqual([]);
	});

	it("the handle a stream returns before it settles carries the hold, and no fee record", async () => {
		const { governed } = await governedFor(
			anthropicClient({ streamEvents: [start, delta(340, 3)] }).client,
		);
		const result = await create(governed, ["messages"], { ...SEARCHING, stream: true });
		expect(result.receipt.settled).toBe(false);
		expect(result.receipt.cost).toBe(tokenHold({ ...SEARCHING, stream: true }, "anthropic", 500));
		expect(result.receipt.toolFees).toBeUndefined();
		expect(result.receipt.chargeFormula).toBe("exact-ceil-1");
		await drain(result);
		await destroy(governed);
	});

	// ── OpenAI Responses: both ways of counting ──

	const toolUsage = (num_requests: unknown) => ({
		image_gen: { num_requests: 0 },
		web_search: { num_requests },
	});
	const OUTPUT = [
		searchCall("completed", "search"),
		{ type: "message", content: [] },
		searchCall("completed", "search"),
		searchCall("completed", "open_page"),
		searchCall("completed", "find_in_page"),
		searchCall("failed", "search"),
		searchCall("incomplete", "search"),
	];

	it("OpenAI Responses: the provider's own count is charged", async () => {
		const { governed, audit } = await governedFor(
			openaiClient({ response: { output: OUTPUT, usage: USAGE, tool_usage: toolUsage(4) } }).client,
		);
		const { receipt } = await create(governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(governed);
		// 64 for the tokens + 4 x 100000 / 1000: the provider's 4, not the 2 completed searches in the output.
		expect(receipt.cost).toBe(464);
		expect(receipt.toolFees).toEqual(fee(4));
		expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
		expect(recompute(receipt)).toBe(464);
		expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(4));
	});

	it("OpenAI Responses: with no count from the provider, completed searches are counted; opened pages and failed searches are not", async () => {
		const { governed, audit } = await governedFor(
			openaiClient({ response: { output: OUTPUT, usage: USAGE } }).client,
		);
		const { receipt } = await create(governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(governed);
		// 2 of the 6 search calls are completed searches: 64 + 200.
		expect(receipt.cost).toBe(264);
		expect(receipt.toolFees).toEqual(fee(2, 100_000, "counted"));
		expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(2, 100_000, "counted"));

		// Nothing but opened pages and failed searches: no fee at all.
		const none = await governedFor(
			openaiClient({ response: { output: OUTPUT.slice(3), usage: USAGE } }).client,
		);
		const free = await create(none.governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(none.governed);
		expect(free.receipt.cost).toBe(64);
		expect(free.receipt.toolFees).toBeUndefined();
		expect(free.receipt.chargeFormula).toBe("exact-ceil-1");
	});

	it("OpenAI Responses: web_search_preview is $25 per 1,000 on gpt-4o and $10 on a reasoning model", async () => {
		const rows: [string, number, number][] = [
			["gpt-4o", 250_000, 64 + 500],
			// o3 is 20 in / 80 out: (24,000 + 27,200) / 1000 = 51.2, and 2 x 100 more is 251.2, rounded up once.
			["o3", 100_000, 252],
			// gpt-5.4 is 25 in / 150 out: (30,000 + 51,000) / 1000 = 81.
			["gpt-5.4", 100_000, 281],
		];
		for (const [model, rate, cost] of rows) {
			const { governed } = await governedFor(
				openaiClient({ response: { output: [], usage: USAGE, tool_usage: toolUsage(2) } }).client,
			);
			const { receipt } = await create(governed, ["responses"], {
				...RESPONSE,
				model,
				tools: [{ type: "web_search_preview" }],
				max_tool_calls: 5,
			});
			await destroy(governed);
			expect(receipt.toolFees, model).toEqual(fee(2, rate));
			expect(receipt.cost, model).toBe(cost);
		}
	});

	it("OpenAI Responses stream: the terminal event's count, by either way of counting", async () => {
		const completed = (response: Record<string, unknown>) => [
			{ type: "response.created" },
			{ type: "response.output_item.done", item: searchCall("completed", "search") },
			{ type: "response.completed", response: { id: "resp_1", usage: USAGE, ...response } },
		];
		const rows: [Record<string, unknown>, unknown][] = [
			[{ output: OUTPUT, tool_usage: toolUsage(4) }, fee(4)],
			[{ output: OUTPUT }, fee(2, 100_000, "counted")],
		];
		for (const [response, fees] of rows) {
			const { governed, audit } = await governedFor(
				openaiClient({ streamEvents: completed(response) }).client,
			);
			const receipt = await drain(
				await create(governed, ["responses"], { ...RESPONSE_SEARCHING, stream: true }),
			);
			await destroy(governed);
			expect(receipt.toolFees).toEqual(fees);
			expect(receipt.cost).toBe(64 + ((fees as { count: number }[])[0]?.count ?? 0) * 100);
			expect(receipt.chargeFormula).toBe("exact-ceil-1+tool-fees");
			expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fees);
		}
	});

	// ── Searches the request did not declare ──

	it("OpenAI Responses: undeclared searches settle at the rate of the tool the response lists, with no hold for them", async () => {
		const rows: [unknown, number][] = [
			[[{ type: "web_search" }], 100_000],
			[[{ type: "web_search_preview" }], 250_000],
			[[{ type: "web_search" }, { type: "web_search_preview" }], 250_000],
			// The response lists no search tool: the dearest rate a search by gpt-4o can cost.
			[[{ type: "function", name: "f" }], 250_000],
			[undefined, 250_000],
		];
		for (const [tools, rate] of rows) {
			const response = { output: [], usage: USAGE, tool_usage: toolUsage(2), tools };
			const { governed, engine, audit } = await governedFor(openaiClient({ response }).client);
			const { receipt } = await create(governed, ["responses"], RESPONSE);
			await destroy(governed);
			expect(heldAmount(engine), JSON.stringify(tools)).toBe(tokenHold(RESPONSE, "openai"));
			expect(receipt.toolFees, JSON.stringify(tools)).toEqual(fee(2, rate));
			expect(receipt.cost, JSON.stringify(tools)).toBe(64 + (2 * rate) / 1000);
			expect(dataOf(audit, "settlement_shortfall")).toHaveLength(1);

			const streamed = await governedFor(
				openaiClient({
					streamEvents: [{ type: "response.completed", response: { id: "resp_1", ...response } }],
				}).client,
			);
			const viaStream = await drain(
				await create(streamed.governed, ["responses"], { ...RESPONSE, stream: true }),
			);
			await destroy(streamed.governed);
			expect(heldAmount(streamed.engine)).toBe(tokenHold(RESPONSE, "openai"));
			expect(viaStream.toolFees, JSON.stringify(tools)).toEqual(fee(2, rate));
		}
	});

	it("OpenAI Responses: a request that declares its search tool settles at that tool's rate, whatever the response lists", async () => {
		const response = {
			output: [],
			usage: USAGE,
			tool_usage: toolUsage(2),
			tools: [{ type: "web_search_preview" }],
		};
		const { governed } = await governedFor(openaiClient({ response }).client);
		const { receipt } = await create(governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(governed);
		expect(receipt.toolFees).toEqual(fee(2, 100_000));
	});

	// ── The fee follows the model's maker ──

	const GATEWAY = "https://gateway.example.com/v1";

	/** What a call holds for its tokens alone, from its model's own rates. */
	function plainHold(request: Record<string, unknown>, kind: "anthropic" | "openai"): number {
		const tokens = holdInputTokens(
			extractPromptParts(request, kind),
			JSON.parse(JSON.stringify(request)),
		);
		const rates = holdTierRates(getModelRates(request.model as string));
		return costFromRates({ ...rates, inputPer1k: holdInputRate(rates, false) }, tokens, 64);
	}

	it("a model of the provider's own on another host is held and charged for its searches", async () => {
		expect(plainHold(RESPONSE_SEARCHING, "openai")).toBe(tokenHold(RESPONSE_SEARCHING, "openai"));
		expect(plainHold(SEARCHING, "anthropic")).toBe(tokenHold(SEARCHING, "anthropic"));

		const openai = await governedFor(
			openaiClient({
				baseURL: GATEWAY,
				response: { output: [], usage: USAGE, tool_usage: toolUsage(4) },
			}).client,
		);
		const viaOpenai = await create(openai.governed, ["responses"], RESPONSE_SEARCHING);
		await destroy(openai.governed);
		expect(heldAmount(openai.engine)).toBe(plainHold(RESPONSE_SEARCHING, "openai") + 500);
		expect(viaOpenai.receipt.toolFees).toEqual(fee(4));
		expect(viaOpenai.receipt.cost).toBe(464);

		const anthropic = await governedFor(
			anthropicClient({ baseURL: GATEWAY, usage: searches(3) }).client,
		);
		const viaAnthropic = await create(anthropic.governed, ["messages"], SEARCHING);
		await destroy(anthropic.governed);
		expect(heldAmount(anthropic.engine)).toBe(plainHold(SEARCHING, "anthropic") + 500);
		expect(viaAnthropic.receipt.toolFees).toEqual(fee(3));
		expect(viaAnthropic.receipt.cost).toBe(387);
	});

	it("a dated snapshot and a fine-tune of the provider's own model are charged as that model", async () => {
		const rows: [string, number][] = [
			["gpt-4o-2024-08-06", 250_000],
			["ft:gpt-4o-2024-08-06:acme::abc123", 250_000],
			["gpt-5.4-2026-03-05", 100_000],
			["ft:gpt-5.4:acme::abc123", 100_000],
		];
		for (const [model, rate] of rows) {
			const request = {
				...RESPONSE,
				model,
				tools: [{ type: "web_search_preview" }],
				max_tool_calls: 2,
			};
			const { governed, engine } = await governedFor(
				openaiClient({ response: { output: [], usage: USAGE, tool_usage: toolUsage(2) } }).client,
			);
			const { receipt } = await create(governed, ["responses"], request);
			await destroy(governed);
			expect(receipt.toolFees, model).toEqual(fee(2, rate));
			expect(heldAmount(engine), model).toBe(plainHold(request, "openai") + (2 * rate) / 1000);
		}
	});

	it("another maker's model is neither held nor charged for searches, and no count of its is refused", async () => {
		const responses = (model: string) => ({ ...RESPONSE_SEARCHING, model });
		const rows: [string, "anthropic" | "openai", Record<string, unknown>, boolean][] = [
			["grok-4.7 on the Responses API", "openai", responses("grok-4.7"), false],
			["grok-4.7 on the Responses API, streamed", "openai", responses("grok-4.7"), true],
			["gpt-oss-120b", "openai", responses("gpt-oss-120b"), false],
			["a gateway's openai/gpt-5.4", "openai", responses("openai/gpt-5.4"), false],
			[
				"kimi-k3 through an Anthropic client",
				"anthropic",
				{ ...SEARCHING, model: "kimi-k3" },
				false,
			],
			[
				"kimi-k3 through an Anthropic client, streamed",
				"anthropic",
				{ ...SEARCHING, model: "kimi-k3" },
				true,
			],
		];
		for (const [name, kind, request, streamed] of rows) {
			/** One call, with `count` searches reported by the provider, or none at all. */
			const run = async (count?: unknown) => {
				const body =
					count === undefined
						? { output: [], usage: USAGE }
						: { output: OUTPUT, usage: USAGE, tool_usage: toolUsage(count) };
				const usage = count === undefined ? USAGE : searches(count);
				const client =
					kind === "openai"
						? openaiClient({
								baseURL: GATEWAY,
								response: body,
								streamEvents: [{ type: "response.completed", response: { id: "resp_1", ...body } }],
							}).client
						: anthropicClient({
								baseURL: GATEWAY,
								usage,
								streamEvents: [
									{ type: "message_start", message: { usage: { input_tokens: 1200 } } },
									{ type: "message_delta", usage: { output_tokens: 340, ...(usage as object) } },
								],
							}).client;
				const { governed, engine, audit } = await governedFor(client);
				const path = kind === "openai" ? ["responses"] : ["messages"];
				const receipt = streamed
					? await drain(await create(governed, path, { ...request, stream: true }))
					: (await create(governed, path, request)).receipt;
				await destroy(governed);
				return {
					receipt,
					held: heldAmount(engine),
					kinds: audit.events.map((e) => e.kind),
					callKeys: Object.keys(dataOf(audit, "llm_call")[0] ?? {}).sort(),
				};
			};
			const plain = await run();
			expect(plain.held, name).toBe(
				plainHold(streamed ? { ...request, stream: true } : request, kind),
			);
			expect(plain.receipt.usageSource, name).toBe("provider");
			for (const count of [4, 10_001, -1]) {
				const searched = await run(count);
				expect(searched.held, name).toBe(plain.held);
				expect(searched.receipt.toolFees, name).toBeUndefined();
				expect(searched.receipt.chargeFormula, name).toBe("exact-ceil-1");
				expect(searched.receipt.cost, name).toBe(plain.receipt.cost);
				expect(searched.receipt.postedCost, name).toBe(plain.receipt.postedCost);
				expect(Object.keys(searched.receipt).sort(), name).toEqual(
					Object.keys(plain.receipt).sort(),
				);
				expect(searched.kinds, name).toEqual(plain.kinds);
				expect(searched.kinds, name).not.toContain("usage_implausible");
				expect(searched.callKeys, name).toEqual(plain.callKeys);
			}
		}
	});

	it("Chat Completions is charged no fee, whatever the response carries", async () => {
		const fake = openaiClient();
		(fake.client.chat as { completions: { create: unknown } }).completions.create = vi.fn(
			async () => ({
				id: "chat_1",
				usage: { prompt_tokens: 1200, completion_tokens: 340 },
				tool_usage: toolUsage(3),
				output: OUTPUT,
			}),
		);
		const { governed } = await governedFor(fake.client);
		const { receipt } = await create(governed, ["chat", "completions"], {
			model: "gpt-4o",
			max_tokens: 64,
			messages: [{ role: "user", content: "Hello" }],
		});
		await destroy(governed);
		expect(receipt.cost).toBe(64);
		expect(receipt.toolFees).toBeUndefined();
		expect(receipt.chargeFormula).toBe("exact-ceil-1");
	});
});
