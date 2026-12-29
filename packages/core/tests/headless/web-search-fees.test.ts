// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Web search fees through the headless controller.
 *
 * `authorize()` takes `webSearch` (the request declares a web search tool) and `settle()` takes `webSearches` (the
 * provider's count). The rules are `trust()`'s, from the same functions: the fee follows the model's maker, at a
 * cloud endpoint only, is one more term of the call's exact sum, and is charged only when a complete report priced
 * the call. A count that cannot be used charges nothing, is recorded, and never throws.
 *
 * Every expected figure is worked out by hand from the published rates: Sonnet is 30 in / 150 out per 1,000 tokens,
 * `gpt-4o` 25 / 100, and one search is 100 usertokens ($10 per 1,000), or 250 through OpenAI's preview tool with a
 * model that does not reason.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/audit/canonical.js";
import { trust } from "../../src/govern.js";
import {
	type AuthorizeParams,
	createGovernor,
	type Governor,
	type SettleParams,
} from "../../src/headless.js";
import { VAULT_DIR } from "../../src/shared/constants.js";
import { PolicyDeniedError } from "../../src/shared/errors.js";
import type { TrustReceipt } from "../../src/shared/types.js";
import {
	anthropicClient,
	asEngine,
	type CappingEngine,
	create,
	dataOf,
	destroy,
	heldAmount,
	makeCappingEngine,
	makeRecordingAudit,
	openaiClient,
	type RecordingAudit,
	SONNET,
	searchCall,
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

// 1,200 x 60 / 1000 + 400 x 150 / 1000 = 72 + 60: the hold of this authorize with no search part (Sonnet's input is
// held at its 1-hour write rate, 60).
const AUTHORIZE = { model: SONNET, estimatedInputTokens: 1200, maxOutputTokens: 400 };
const HOLD = 132;
// 1,200 x 30 / 1000 + 340 x 150 / 1000 = 36 + 51.
const USAGE = { inputTokens: 1200, outputTokens: 340 };
const COST = 87;
// 1,200 x 25 / 1000 + 340 x 100 / 1000 = 30 + 34.
const GPT_COST = 64;
const FEES = "exact-ceil-1+tool-fees";

const fee = (count: number, ratePer1k: number, source = "provider") => [
	{ tool: "web_search", count, ratePer1k, source },
];

/** A record with its per-run values replaced, so two calls can be compared. */
function stable(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, v) => {
			if (key === "transferId") return "<transfer>";
			if (key === "timestamp" || key === "createdAt") return "<time>";
			if (key === "auditHash") return "<hash>";
			return v;
		}),
	);
}

interface Outcome {
	held: number | null;
	receipt: TrustReceipt;
	audit: RecordingAudit;
	engine: CappingEngine;
	/** The hold, the receipt and the events, with the per-run values replaced. */
	records: unknown;
}

describe("web search fees through the headless controller", () => {
	let tmpVault: string;
	let vaults = 0;
	const open: Governor[] = [];
	beforeEach(() => {
		tmpVault = join(tmpdir(), `headless-search-${randomUUID()}`);
		mkdirSync(tmpVault, { recursive: true });
		process.env.USERTRUST_TEST = "1";
	});
	afterEach(async () => {
		for (const g of open.splice(0)) await g.destroy();
		process.env.USERTRUST_TEST = "";
		rmSync(tmpVault, { recursive: true, force: true });
	});

	/** A vault of its own for each controller: a vault keeps its spend. */
	function vault(): string {
		const dir = join(tmpVault, String(vaults++));
		mkdirSync(join(dir, VAULT_DIR), { recursive: true });
		return dir;
	}

	async function governor(opts: { budget?: number; dryRun?: boolean } = {}) {
		const engine = makeCappingEngine();
		const audit = makeRecordingAudit();
		const gov = await createGovernor({
			dryRun: opts.dryRun ?? false,
			budget: opts.budget ?? 10_000_000,
			vaultBase: vault(),
			_engine: asEngine(engine),
			_audit: audit,
		});
		open.push(gov);
		return { gov, engine, audit };
	}

	/** One authorize and one settle, on a controller of its own. */
	async function call(
		authorize: AuthorizeParams,
		settle?: SettleParams,
		opts: { dryRun?: boolean } = {},
	): Promise<Outcome> {
		const { gov, engine, audit } = await governor(opts);
		const auth = await gov.authorize(authorize);
		const receipt = await gov.settle(auth, settle);
		const held = opts.dryRun === true ? null : heldAmount(engine);
		return {
			held,
			receipt,
			audit,
			engine,
			records: stable({
				held,
				receipt,
				events: audit.events.map((e) => ({ kind: e.kind, actor: e.actor, data: e.data })),
			}),
		};
	}

	/** The hold of one authorize. */
	async function holdOf(authorize: AuthorizeParams): Promise<number> {
		const { gov, engine } = await governor();
		await gov.authorize(authorize);
		return heldAmount(engine);
	}

	describe("the hold", () => {
		it("a declared search tool reserves its cap x the rate, in the same sum as the tokens", async () => {
			// 5 searches x 100.
			expect(await holdOf({ ...AUTHORIZE, webSearch: { maxSearches: 5 } })).toBe(HOLD + 500);
			// 1,001 x 60 / 1000 + 60 = 120.06, plus 500: rounded up once, to 621.
			expect(
				await holdOf({ ...AUTHORIZE, estimatedInputTokens: 1001, webSearch: { maxSearches: 5 } }),
			).toBe(621);
		});

		it("with no usable cap it reserves a flat 1,000 usertokens", async () => {
			expect(await holdOf({ ...AUTHORIZE, webSearch: {} })).toBe(HOLD + 1000);
			for (const cap of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null, {}]) {
				const webSearch = { maxSearches: cap } as unknown as AuthorizeParams["webSearch"];
				expect(await holdOf({ ...AUTHORIZE, webSearch }), String(cap)).toBe(HOLD + 1000);
			}
		});

		it("a cap above 10,000 searches is held as stated: a hold may be for the sum of several responses", async () => {
			expect(await holdOf({ ...AUTHORIZE, webSearch: { maxSearches: 50_000 } })).toBe(
				HOLD + 5_000_000,
			);
		});

		it("an OpenAI model is held at the rate of the tool it states, and at the dearest when it states none", async () => {
			const gpt4o = { ...AUTHORIZE, model: "gpt-4o" };
			const base = await holdOf(gpt4o);
			const search = (webSearch: AuthorizeParams["webSearch"], model = "gpt-4o") =>
				holdOf({ ...gpt4o, model, webSearch });
			// `web_search`: 100 a search. `web_search_preview` with a model that does not reason: 250.
			expect(await search({ tool: "web_search", maxSearches: 4 })).toBe(base + 400);
			expect(await search({ tool: "web_search_preview", maxSearches: 4 })).toBe(base + 1000);
			expect(await search({ maxSearches: 4 })).toBe(base + 1000);
			const unknown = {
				tool: "file_search",
				maxSearches: 4,
			} as unknown as AuthorizeParams["webSearch"];
			expect(await search(unknown)).toBe(base + 1000);
			// A reasoning model pays 100 through either tool.
			const base54 = await holdOf({ ...gpt4o, model: "gpt-5.4" });
			expect(await search({ tool: "web_search_preview", maxSearches: 4 }, "gpt-5.4")).toBe(
				base54 + 400,
			);
			expect(await search({ maxSearches: 4 }, "gpt-5.4")).toBe(base54 + 400);
		});

		it("a local endpoint and another maker's model reserve nothing for searches", async () => {
			const cases: AuthorizeParams[] = [
				{ ...AUTHORIZE, model: "llama3.2", endpoint: { class: "local", runtime: "ollama" } },
				{ ...AUTHORIZE, endpoint: { class: "local", runtime: "vllm" } },
				{ ...AUTHORIZE, model: "gemini-2.5-pro" },
				{ ...AUTHORIZE, model: "mistral-large" },
				{ ...AUTHORIZE, model: "openai/gpt-5.4" },
			];
			for (const authorize of cases) {
				expect(
					await holdOf({ ...authorize, webSearch: { maxSearches: 50 } }),
					authorize.model,
				).toBe(await holdOf(authorize));
			}
		});

		it("the policy gate and the budget see the hold with its search part", async () => {
			// A budget of 500 covers the 132 of the tokens, and not 132 + 1,000.
			const { gov } = await governor({ budget: 500 });
			await expect(gov.authorize({ ...AUTHORIZE, webSearch: {} })).rejects.toBeInstanceOf(
				PolicyDeniedError,
			);
			const auth = await gov.authorize(AUTHORIZE);
			expect(auth.estimatedCost).toBe(HOLD);
			expect(gov.budgetRemaining()).toBe(500 - HOLD);
			const { gov: funded } = await governor({ budget: 5000 });
			const searching = await funded.authorize({ ...AUTHORIZE, webSearch: {} });
			expect(searching.estimatedCost).toBe(HOLD + 1000);
			expect(funded.budgetRemaining()).toBe(5000 - HOLD - 1000);
		});

		it("the estimate a call with no usage report is charged has no search part", async () => {
			const plain = await call(AUTHORIZE, {});
			const searching = await call({ ...AUTHORIZE, webSearch: { maxSearches: 5 } }, {});
			// 1,200 x 30 / 1000 + 400 x 150 / 1000 = 36 + 60.
			expect(plain.receipt.cost).toBe(96);
			expect(searching.receipt.cost).toBe(96);
			expect(searching.held).toBe(HOLD + 500);
		});

		it("what the caller stated is read once: a later change to its object changes nothing", async () => {
			const { gov, engine } = await governor();
			const reads = { tool: 0, maxSearches: 0 };
			const webSearch = {
				get tool() {
					reads.tool++;
					return "web_search" as const;
				},
				get maxSearches() {
					reads.maxSearches++;
					return reads.maxSearches === 1 ? 4 : 9000;
				},
			};
			const auth = await gov.authorize({ ...AUTHORIZE, model: "gpt-4o", webSearch });
			expect(reads).toEqual({ tool: 1, maxSearches: 1 });
			Object.defineProperty(webSearch, "tool", { value: "web_search_preview" });
			const receipt = await gov.settle(auth, { ...USAGE, webSearches: 2 });
			expect(heldAmount(engine)).toBe(70 + 400);
			expect(receipt.toolFees).toEqual(fee(2, 100_000));
		});
	});

	describe("the settle", () => {
		it("a count is charged as one more term of the sum, on the receipt and on the chain", async () => {
			const { receipt, audit, held } = await call(
				{ ...AUTHORIZE, webSearch: { maxSearches: 5 } },
				{ ...USAGE, webSearches: 3 },
			);
			expect(held).toBe(HOLD + 500);
			// 87 for the tokens, 3 x 100 for the searches.
			expect(receipt.cost).toBe(COST + 300);
			expect(receipt.toolFees).toEqual(fee(3, 100_000));
			expect(receipt.chargeFormula).toBe(FEES);
			expect(receipt.postedCost).toBeUndefined();
			const [llm] = dataOf(audit, "llm_call");
			expect(llm?.cost).toBe(COST + 300);
			expect(llm?.toolFees).toEqual(fee(3, 100_000));
			expect(llm?.chargeFormula).toBe(FEES);
			expect(audit.events.map((e) => e.kind)).toEqual(["llm_call"]);
			expect(Object.isFrozen(receipt.toolFees)).toBe(true);
		});

		it("tokens and fee are rounded up once, together", async () => {
			// 1,201 x 30 / 1000 + 51 = 87.03, plus 300: 387.03, rounded up to 388.
			const { receipt } = await call(AUTHORIZE, { ...USAGE, inputTokens: 1201, webSearches: 3 });
			expect(receipt.cost).toBe(388);
		});

		it("the source of the count is recorded, and anything but `counted` is the provider's", async () => {
			const counted = await call(AUTHORIZE, {
				...USAGE,
				webSearches: 2,
				webSearchSource: "counted",
			});
			expect(counted.receipt.toolFees).toEqual(fee(2, 100_000, "counted"));
			const other = await call(AUTHORIZE, {
				...USAGE,
				webSearches: 2,
				webSearchSource: "guessed" as unknown as "provider",
			});
			expect(other.receipt.toolFees).toEqual(fee(2, 100_000, "provider"));
		});

		it("a count of zero leaves the record of a call that states none", async () => {
			const plain = await call(AUTHORIZE, USAGE);
			const zero = await call(AUTHORIZE, { ...USAGE, webSearches: 0 });
			const negativeZero = await call(AUTHORIZE, { ...USAGE, webSearches: -0 });
			expect(JSON.stringify(zero.records)).toBe(JSON.stringify(plain.records));
			expect(JSON.stringify(negativeZero.records)).toBe(JSON.stringify(plain.records));
			expect(plain.receipt.cost).toBe(COST);
		});

		it("an undeclared search is charged at the dearest rate for the model, and capped at the hold", async () => {
			const { receipt, held, audit, engine } = await call(AUTHORIZE, { ...USAGE, webSearches: 2 });
			expect(held).toBe(HOLD);
			expect(receipt.cost).toBe(COST + 200);
			expect(receipt.toolFees).toEqual(fee(2, 100_000));
			// The hold reserved nothing for searches, so the post is capped at it and the gap is on record.
			expect(receipt.postedCost).toBe(HOLD);
			expect(receipt.settled).toBe(true);
			expect(engine.postPendingSpend).toHaveBeenCalledTimes(1);
			expect(dataOf(audit, "settlement_shortfall")[0]).toMatchObject({
				actual: COST + 200,
				posted: HOLD,
				shortfall: COST + 200 - HOLD,
			});
			const openai = await call({ ...AUTHORIZE, model: "gpt-4o" }, { ...USAGE, webSearches: 2 });
			expect(openai.receipt.toolFees).toEqual(fee(2, 250_000));
			expect(openai.receipt.cost).toBe(GPT_COST + 500);
		});

		it("an OpenAI model settles at the rate of the tool its authorize stated", async () => {
			const gpt4o = { ...AUTHORIZE, model: "gpt-4o" };
			const settle = { ...USAGE, webSearches: 2 };
			const search = await call({ ...gpt4o, webSearch: { tool: "web_search" } }, settle);
			expect(search.receipt.toolFees).toEqual(fee(2, 100_000));
			expect(search.receipt.cost).toBe(GPT_COST + 200);
			const preview = await call({ ...gpt4o, webSearch: { tool: "web_search_preview" } }, settle);
			expect(preview.receipt.toolFees).toEqual(fee(2, 250_000));
			const reasoning = await call(
				{ ...gpt4o, model: "gpt-5.4", webSearch: { tool: "web_search_preview" } },
				settle,
			);
			expect(reasoning.receipt.toolFees).toEqual(fee(2, 100_000));
		});

		it("a count that cannot be used charges nothing, is recorded, and never throws", async () => {
			const plain = await call(AUTHORIZE, USAGE);
			const bad: [unknown, number][] = [
				[-1, 0],
				[2.5, 2.5],
				[10_001, 10_001],
				[1e308, 1e308],
				[Number.NaN, 0],
				[Number.POSITIVE_INFINITY, Number.MAX_VALUE],
				[Number.NEGATIVE_INFINITY, 0],
				["3", 0],
				[true, 0],
				[{}, 0],
				[[3], 0],
			];
			for (const [raw, figure] of bad) {
				const label = String(raw);
				const { receipt, audit, engine } = await call(AUTHORIZE, {
					...USAGE,
					webSearches: raw as number,
				});
				expect(receipt.cost, label).toBe(COST);
				expect(receipt.toolFees, label).toBeUndefined();
				expect(receipt.chargeFormula, label).toBe("exact-ceil-1");
				expect(JSON.stringify(stable(receipt)), label).toBe(JSON.stringify(stable(plain.receipt)));
				expect(JSON.stringify(stable(dataOf(audit, "llm_call"))), label).toBe(
					JSON.stringify(stable(dataOf(plain.audit, "llm_call"))),
				);
				expect(engine.postPendingSpend, label).toHaveBeenCalledWith(expect.any(String), COST);
				// After the `llm_call`, never before it, and with nothing but the figure, the bound and the verdict.
				expect(
					audit.events.map((e) => e.kind),
					label,
				).toEqual(["llm_call", "usage_implausible"]);
				const [record] = dataOf(audit, "usage_implausible");
				expect(record, label).toEqual({
					model: SONNET,
					transferId: receipt.transferId,
					toolUses: { web_search: figure },
					ceilingToolUsesPerResponse: 10_000,
					toolFee: "none",
				});
				for (const event of audit.events)
					expect(() => canonicalize(event.data), label).not.toThrow();
			}
		});

		it("the largest count that can be used is charged, and one more is refused", async () => {
			const most = await call(AUTHORIZE, { ...USAGE, webSearches: 10_000 });
			expect(most.receipt.toolFees).toEqual(fee(10_000, 100_000));
			expect(most.receipt.cost).toBe(COST + 1_000_000);
			const over = await call(AUTHORIZE, { ...USAGE, webSearches: 10_001 });
			expect(over.receipt.cost).toBe(COST);
		});

		it("a settle that sums two responses of 6,000 searches charges 12,000: the bound is per response", async () => {
			const two = await call(AUTHORIZE, { ...USAGE, responses: 2, webSearches: 12_000 });
			expect(two.receipt.toolFees).toEqual(fee(12_000, 100_000));
			expect(two.receipt.cost).toBe(COST + 1_200_000);
			expect(two.audit.events.map((e) => e.kind)).not.toContain("usage_implausible");
			const most = await call(AUTHORIZE, { ...USAGE, responses: 2, webSearches: 20_000 });
			expect(most.receipt.toolFees).toEqual(fee(20_000, 100_000));
			// One more than two responses can hold is refused, and the record states the bound that was applied.
			const over = await call(AUTHORIZE, { ...USAGE, responses: 2, webSearches: 20_001 });
			expect(over.receipt.cost).toBe(COST);
			expect(over.receipt.toolFees).toBeUndefined();
			expect(dataOf(over.audit, "usage_implausible")).toEqual([
				{
					model: SONNET,
					transferId: over.receipt.transferId,
					toolUses: { web_search: 20_001 },
					ceilingToolUsesPerResponse: 10_000,
					ceilingToolUses: 20_000,
					toolFee: "none",
				},
			]);
		});

		it("one response of 12,000 is refused, and a `responses` that cannot be used does not widen the bound", async () => {
			for (const responses of [
				undefined,
				1,
				0,
				-2,
				2.5,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				2 ** 53,
				"2",
			]) {
				const label = String(responses);
				const one = await call(AUTHORIZE, {
					...USAGE,
					responses: responses as number,
					webSearches: 12_000,
				});
				expect(one.receipt.cost, label).toBe(COST);
				expect(one.receipt.toolFees, label).toBeUndefined();
				// The record of one response, as it always was: no wider bound is stated.
				expect(dataOf(one.audit, "usage_implausible"), label).toEqual([
					{
						model: SONNET,
						transferId: one.receipt.transferId,
						toolUses: { web_search: 12_000 },
						ceilingToolUsesPerResponse: 10_000,
						toolFee: "none",
					},
				]);
			}
		});

		it("a hold stated for the sum of several responses covers its whole fee", async () => {
			// Authorize does not know how many responses its settle will sum: a stated cap is held as stated.
			expect(await holdOf({ ...AUTHORIZE, webSearch: { maxSearches: 12_000 } })).toBe(
				HOLD + 1_200_000,
			);
			const { gov, engine } = await governor();
			const auth = await gov.authorize({ ...AUTHORIZE, webSearch: { maxSearches: 12_000 } });
			const receipt = await gov.settle(auth, { ...USAGE, responses: 2, webSearches: 12_000 });
			expect(receipt.cost).toBe(COST + 1_200_000);
			expect(receipt).not.toHaveProperty("postedCost");
			expect(engine.postPendingSpend).toHaveBeenCalledWith(expect.any(String), COST + 1_200_000);
		});

		it("a refused count beside refused token counts is one record, charged at the estimate", async () => {
			const { receipt, audit } = await call(AUTHORIZE, {
				inputTokens: 200_000_000,
				outputTokens: 340,
				webSearches: 20_000,
			});
			expect(receipt.cost).toBe(96);
			expect(receipt.toolFees).toBeUndefined();
			const records = dataOf(audit, "usage_implausible");
			expect(records).toHaveLength(1);
			expect(records[0]).toMatchObject({
				charged: "estimate",
				toolUses: { web_search: 20_000 },
				toolFee: "none",
			});
		});

		it("with no complete usage report there is no fee, and the record is the one of a call that states no count", async () => {
			for (const usage of [
				{},
				{ outputTokens: 340 },
				{ inputTokens: 1200 },
				{ cacheReadTokens: 50 },
			]) {
				const plain = await call(AUTHORIZE, usage);
				const searching = await call(AUTHORIZE, { ...usage, webSearches: 3 });
				expect(searching.receipt.toolFees).toBeUndefined();
				expect(JSON.stringify(searching.records)).toBe(JSON.stringify(plain.records));
			}
			const none = await call({ ...AUTHORIZE, webSearch: { maxSearches: 5 } });
			expect(none.receipt.cost).toBe(96);
			expect(none.receipt.toolFees).toBeUndefined();
		});

		describe("the tool the response lists (`webSearchTool`)", () => {
			const GPT4O = { ...AUTHORIZE, model: "gpt-4o" };
			const searched = (authorize: AuthorizeParams, settle: SettleParams = {}) =>
				call(authorize, { ...USAGE, webSearches: 3, ...settle });

			it("a call that named no tool at authorize settles at the rate of the tool its response lists", async () => {
				const plain = await call(GPT4O, USAGE);
				const listed = await searched(GPT4O, { webSearchTool: "web_search" });
				expect(listed.receipt.toolFees).toEqual(fee(3, 100_000));
				expect(listed.receipt.cost).toBe(plain.receipt.cost + 300);
				expect(dataOf(listed.audit, "llm_call")[0]?.toolFees).toEqual(fee(3, 100_000));
				// None listed, or the preview tool: the dearest a search by this model can cost.
				for (const webSearchTool of [undefined, "web_search_preview"] as const) {
					const dearest = await searched(GPT4O, { webSearchTool });
					expect(dearest.receipt.toolFees, String(webSearchTool)).toEqual(fee(3, 250_000));
					expect(dearest.receipt.cost, String(webSearchTool)).toBe(plain.receipt.cost + 750);
				}
			});

			it("the tool named at authorize wins over the settle's", async () => {
				const preview = await searched(
					{ ...GPT4O, webSearch: { tool: "web_search_preview" } },
					{ webSearchTool: "web_search" },
				);
				expect(preview.receipt.toolFees).toEqual(fee(3, 250_000));
				const search = await searched(
					{ ...GPT4O, webSearch: { tool: "web_search" } },
					{ webSearchTool: "web_search_preview" },
				);
				expect(search.receipt.toolFees).toEqual(fee(3, 100_000));
			});

			it("an authorize that states a search without its tool names none: the settle's tool sets the rate", async () => {
				const stated = { ...GPT4O, webSearch: { maxSearches: 4 } };
				// The hold is what it was: four searches at the dearer rate.
				expect(await holdOf(stated)).toBe((await holdOf(GPT4O)) + 1000);
				expect((await searched(stated, { webSearchTool: "web_search" })).receipt.toolFees).toEqual(
					fee(3, 100_000),
				);
				expect(
					(await searched(stated, { webSearchTool: "web_search_preview" })).receipt.toolFees,
				).toEqual(fee(3, 250_000));
				expect((await searched(stated)).receipt.toolFees).toEqual(fee(3, 250_000));
			});

			it("a value that names neither tool is ignored, and never thrown for", async () => {
				const none = await searched(GPT4O);
				for (const raw of ["web_search_20250305", "WEB_SEARCH", "", 7, null, {}, ["web_search"]]) {
					const ignored = await searched(GPT4O, { webSearchTool: raw as never });
					expect(JSON.stringify(ignored.records), String(raw)).toBe(JSON.stringify(none.records));
				}
			});

			it("it is read once, before the hold is claimed", async () => {
				let reads = 0;
				const settle = {
					...USAGE,
					webSearches: 3,
					get webSearchTool() {
						reads++;
						return reads === 1 ? ("web_search" as const) : ("web_search_preview" as const);
					},
				};
				const { receipt } = await call(GPT4O, settle);
				expect(reads).toBe(1);
				expect(receipt.toolFees).toEqual(fee(3, 100_000));
			});

			it("absent, the record is what it was; and for Anthropic's model it changes nothing", async () => {
				const before = await searched(GPT4O);
				const absent = await searched(GPT4O, { webSearchTool: undefined });
				expect(JSON.stringify(absent.records)).toBe(JSON.stringify(before.records));
				for (const authorize of [AUTHORIZE, { ...AUTHORIZE, webSearch: { maxSearches: 5 } }]) {
					const claude = await searched(authorize);
					for (const webSearchTool of ["web_search", "web_search_preview"] as const) {
						const named = await searched(authorize, { webSearchTool });
						expect(JSON.stringify(named.records)).toBe(JSON.stringify(claude.records));
					}
				}
				// With no searches stated the field says nothing.
				const plain = await call(GPT4O, USAGE);
				const alone = await call(GPT4O, { ...USAGE, webSearchTool: "web_search" });
				expect(JSON.stringify(alone.records)).toBe(JSON.stringify(plain.records));
			});
		});

		it("complete counts the caller labels estimated still price the call, and its searches", async () => {
			const { receipt } = await call(AUTHORIZE, {
				...USAGE,
				usageSource: "estimated",
				webSearches: 3,
			});
			expect(receipt.usageSource).toBe("estimated");
			expect(receipt.usage).toBeDefined();
			expect(receipt.cost).toBe(COST + 300);
			expect(receipt.toolFees).toEqual(fee(3, 100_000));
		});

		it("a local endpoint and another maker's model are charged no fee, whatever the count", async () => {
			const cases: AuthorizeParams[] = [
				{ ...AUTHORIZE, model: "llama3.2", endpoint: { class: "local", runtime: "ollama" } },
				{ ...AUTHORIZE, endpoint: { class: "local", runtime: "vllm" } },
				{ ...AUTHORIZE, model: "gemini-2.5-pro" },
				{ ...AUTHORIZE, model: "mistral-large" },
				{ ...AUTHORIZE, model: "openai/gpt-5.4" },
				{ ...AUTHORIZE, model: "gpt-oss-120b" },
			];
			for (const authorize of cases) {
				const plain = await call(authorize, USAGE);
				for (const webSearches of [3, 20_000, -1]) {
					const searching = await call(
						{ ...authorize, webSearch: { maxSearches: 5 } },
						{ ...USAGE, webSearches, webSearchSource: "counted" },
					);
					expect(searching.receipt.toolFees, authorize.model).toBeUndefined();
					expect(JSON.stringify(searching.records), authorize.model).toBe(
						JSON.stringify(plain.records),
					);
				}
			}
		});

		it("a dry run records the fee it would charge", async () => {
			const { receipt, audit } = await call(
				{ ...AUTHORIZE, webSearch: { maxSearches: 5 } },
				{ ...USAGE, webSearches: 3 },
				{ dryRun: true },
			);
			expect(receipt.cost).toBe(COST + 300);
			expect(dataOf(audit, "llm_call")[0]?.toolFees).toEqual(fee(3, 100_000));
		});

		it("the count is read once, before the hold is claimed", async () => {
			const { gov } = await governor();
			const auth = await gov.authorize(AUTHORIZE);
			let reads = 0;
			const params = {
				...USAGE,
				get webSearches() {
					reads++;
					return reads === 1 ? 2 : 9000;
				},
			};
			const receipt = await gov.settle(auth, params);
			expect(reads).toBe(1);
			expect(receipt.toolFees).toEqual(fee(2, 100_000));
		});

		it("a second settle of the same hold is refused and charges nothing more", async () => {
			const { gov, engine, audit } = await governor();
			const auth = await gov.authorize({ ...AUTHORIZE, webSearch: { maxSearches: 5 } });
			const settle = { ...USAGE, webSearches: 3 };
			const receipt = await gov.settle(auth, settle);
			const after = gov.budgetRemaining();
			await expect(gov.settle(auth, settle)).rejects.toThrow(/not active/);
			await expect(gov.settle(auth, { ...USAGE, webSearches: 6 })).rejects.toThrow(/not active/);
			expect(receipt.cost).toBe(COST + 300);
			expect(after).toBe(10_000_000 - COST - 300);
			expect(gov.budgetRemaining()).toBe(after);
			expect(engine.postPendingSpend).toHaveBeenCalledTimes(1);
			expect(dataOf(audit, "llm_call")).toHaveLength(1);
		});
	});

	describe("a settle for a hold that is gone", () => {
		const record = async (params: Record<string, unknown>) => {
			const { gov, audit } = await governor();
			const outcome = await gov.recordUnheldSettlement({ transferId: "tx_gone", ...params });
			return { gov, outcome, data: dataOf(audit, "settlement_unrecoverable") };
		};

		it("records the count the caller reported, and prices nothing", async () => {
			const { data, outcome } = await record({
				...USAGE,
				webSearches: 3,
				webSearchSource: "counted",
			});
			expect(outcome).toEqual({ outcome: "unrecoverable", recorded: true });
			expect(data[0]).toMatchObject({ usage: USAGE, webSearches: 3, webSearchSource: "counted" });
			expect(data[0]).not.toHaveProperty("cost");
			expect(data[0]).not.toHaveProperty("toolFees");
			const provider = await record({ ...USAGE, webSearches: 3 });
			expect(provider.data[0]).toMatchObject({ webSearches: 3 });
			expect(provider.data[0]).not.toHaveProperty("webSearchSource");
		});

		it("a count that cannot be used is left out, and never throws", async () => {
			const plain = await record(USAGE);
			for (const raw of [-1, 2.5, 10_000_000_001, Number.NaN, Number.POSITIVE_INFINITY, "3", {}]) {
				const { data } = await record({ ...USAGE, webSearches: raw, webSearchSource: "counted" });
				expect(JSON.stringify(stable(data)), String(raw)).toBe(JSON.stringify(stable(plain.data)));
			}
		});

		it("a count of several responses is recorded: this record does not say how many it sums", async () => {
			const { data } = await record({ ...USAGE, webSearches: 12_000 });
			expect(data[0]).toMatchObject({ webSearches: 12_000 });
		});

		it("an exact retry is not recorded twice", async () => {
			const { gov, data } = await record({ ...USAGE, webSearches: 3 });
			const again = await gov.recordUnheldSettlement({
				transferId: "tx_gone",
				...USAGE,
				webSearches: 3,
			});
			expect(again).toEqual({ outcome: "unrecoverable", recorded: false });
			expect(data).toHaveLength(1);
		});
	});

	describe("the same call through trust() and through the controller", () => {
		const MESSAGE = { model: SONNET, max_tokens: 64, messages: [{ role: "user", content: "Hi" }] };
		const RESPONSE = { model: "gpt-4o", input: "Hi", max_output_tokens: 64 };
		/** The fields of a record that say what the call cost and why. */
		const MONEY = [
			"cost",
			"usageSource",
			"usage",
			"toolFees",
			"chargeFormula",
			"appliedRates",
			"pricingTableVersion",
			"costBasis",
			"endpointClass",
			"model",
		];
		const pick = (data: Record<string, unknown> | undefined, keys: readonly string[]) =>
			JSON.stringify(keys.map((key) => [key, data?.[key]]));

		async function throughTrust(
			client: Record<string, unknown>,
			path: readonly string[],
			request: Record<string, unknown>,
		) {
			const engine = makeCappingEngine();
			const audit = makeRecordingAudit();
			const governed = await trust(client, {
				budget: 10_000_000,
				vaultBase: vault(),
				_engine: asEngine(engine),
				_audit: audit,
			});
			const { receipt } = await create(governed, path, request);
			await destroy(governed);
			return { receipt, audit, held: heldAmount(engine) };
		}

		const cases: {
			name: string;
			client: () => Record<string, unknown>;
			path: readonly string[];
			request: Record<string, unknown>;
			tools: Record<string, unknown>;
			authorize: AuthorizeParams;
			settle: SettleParams;
			fees: unknown;
		}[] = [
			{
				name: "Anthropic, a capped tool",
				client: () =>
					anthropicClient({
						usage: {
							input_tokens: 1200,
							output_tokens: 340,
							server_tool_use: { web_search_requests: 3 },
						},
					}).client,
				path: ["messages"],
				request: MESSAGE,
				tools: { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }] },
				authorize: { model: SONNET, webSearch: { maxSearches: 5 } },
				settle: { ...USAGE, webSearches: 3 },
				fees: fee(3, 100_000),
			},
			{
				name: "OpenAI Responses, the preview tool",
				client: () =>
					openaiClient({
						response: {
							output: [],
							usage: { input_tokens: 1200, output_tokens: 340 },
							tool_usage: { web_search: { num_requests: 2 } },
						},
					}).client,
				path: ["responses"],
				request: RESPONSE,
				tools: { tools: [{ type: "web_search_preview" }], max_tool_calls: 4 },
				authorize: { model: "gpt-4o", webSearch: { tool: "web_search_preview", maxSearches: 4 } },
				settle: { ...USAGE, webSearches: 2 },
				fees: fee(2, 250_000),
			},
			{
				name: "OpenAI Responses, searches counted from the response's items",
				client: () =>
					openaiClient({
						response: {
							output: [searchCall("completed", "search"), searchCall("completed", "open_page")],
							usage: { input_tokens: 1200, output_tokens: 340 },
						},
					}).client,
				path: ["responses"],
				request: RESPONSE,
				tools: { tools: [{ type: "web_search" }] },
				authorize: { model: "gpt-4o", webSearch: { tool: "web_search" } },
				settle: { ...USAGE, webSearches: 1, webSearchSource: "counted" },
				fees: fee(1, 100_000, "counted"),
			},
			{
				name: "OpenAI Responses, a stored prompt's tool that only the response lists",
				client: () =>
					openaiClient({
						response: {
							output: [],
							tools: [{ type: "web_search" }],
							usage: { input_tokens: 1200, output_tokens: 340 },
							tool_usage: { web_search: { num_requests: 3 } },
						},
					}).client,
				path: ["responses"],
				request: RESPONSE,
				tools: {},
				authorize: { model: "gpt-4o" },
				settle: { ...USAGE, webSearches: 3, webSearchTool: "web_search" },
				fees: fee(3, 100_000),
			},
			{
				name: "OpenAI Responses, a response that lists both tools",
				client: () =>
					openaiClient({
						response: {
							output: [],
							tools: [{ type: "web_search" }, { type: "web_search_preview" }],
							usage: { input_tokens: 1200, output_tokens: 340 },
							tool_usage: { web_search: { num_requests: 3 } },
						},
					}).client,
				path: ["responses"],
				request: RESPONSE,
				tools: {},
				// What a caller passes on: the dearest tool the response lists, as the reader gives it.
				authorize: { model: "gpt-4o" },
				settle: { ...USAGE, webSearches: 3, webSearchTool: "web_search_preview" },
				fees: fee(3, 250_000),
			},
			{
				name: "Anthropic, a count that cannot be used",
				client: () =>
					anthropicClient({
						usage: {
							input_tokens: 1200,
							output_tokens: 340,
							server_tool_use: { web_search_requests: 20_000 },
						},
					}).client,
				path: ["messages"],
				request: MESSAGE,
				tools: { tools: [{ type: "web_search_20250305", name: "web_search" }] },
				authorize: { model: SONNET, webSearch: {} },
				settle: { ...USAGE, webSearches: 20_000 },
				fees: undefined,
			},
		];

		for (const c of cases) {
			it(`${c.name}: the same cost, the same record and the same search part of the hold`, async () => {
				// The same request with a tool of another type in place of the search tool, so that its text, and with
				// it the input estimate, is as long.
				const other = JSON.parse(JSON.stringify(c.tools).replaceAll("web_search", "web_lookup"));
				const plain = await throughTrust(c.client(), c.path, { ...c.request, ...other });
				const viaTrust = await throughTrust(c.client(), c.path, { ...c.request, ...c.tools });
				const estimate = { estimatedInputTokens: 1200, maxOutputTokens: 400 };
				const noSearch = { ...c.authorize, ...estimate, webSearch: undefined };
				const viaHeadless = await call({ ...c.authorize, ...estimate }, c.settle);
				const headlessPlain = await holdOf(noSearch);

				expect(viaHeadless.receipt.toolFees).toEqual(c.fees);
				expect(viaHeadless.receipt.cost).toBe(viaTrust.receipt.cost);
				expect(
					pick(viaHeadless.receipt as never, [
						"cost",
						"usage",
						"toolFees",
						"chargeFormula",
						"pricing",
					]),
				).toBe(
					pick(viaTrust.receipt as never, [
						"cost",
						"usage",
						"toolFees",
						"chargeFormula",
						"pricing",
					]),
				);
				expect(pick(dataOf(viaHeadless.audit, "llm_call")[0], MONEY)).toBe(
					pick(dataOf(viaTrust.audit, "llm_call")[0], MONEY),
				);
				const refusal = ["model", "toolUses", "ceilingToolUsesPerResponse", "toolFee", "charged"];
				expect(pick(dataOf(viaHeadless.audit, "usage_implausible")[0], refusal)).toBe(
					pick(dataOf(viaTrust.audit, "usage_implausible")[0], refusal),
				);
				// The tokens are estimated differently by the two; what a declared search adds to the hold is not.
				expect((viaHeadless.held ?? 0) - headlessPlain).toBe(viaTrust.held - plain.held);
				// A request that declares no tool reserves nothing for searches, through either.
				if (Object.keys(c.tools).length > 0) expect(viaTrust.held - plain.held).toBeGreaterThan(0);
				else expect(viaTrust.held - plain.held).toBe(0);
			});
		}
	});
});
