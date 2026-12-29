// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The web search fee: the rate table, what a request reserves, how a response's count is read, and how a fee joins
 * the charge. Expectations are worked by hand, never through the code under test.
 *
 * Sonnet 4.6: 30 in / 150 out per 1k. One search at $10 per 1,000 is 100000 usertokens per 1,000, so 100 usertokens.
 */

import { describe, expect, it } from "vitest";
import { costFromRates, getModelRates } from "../../src/ledger/pricing.js";
import {
	largerWebSearchReading,
	MAX_TOOL_USES_PER_RESPONSE,
	planWebSearch,
	readStreamWebSearches,
	readWebSearches,
	refusedToolUseData,
	TOOL_FEES_CHARGE_FORMULA,
	UNCAPPED_SEARCH_HOLD,
	webSearchFees,
	webSearchToolRate,
} from "../../src/ledger/tool-fees.js";

const SONNET = "claude-sonnet-4-6";

describe("web search fee: the rate table", () => {
	it("names the formula and the bounds", () => {
		expect(TOOL_FEES_CHARGE_FORMULA).toBe("exact-ceil-1+tool-fees");
		expect(MAX_TOOL_USES_PER_RESPONSE).toBe(10_000);
		expect(UNCAPPED_SEARCH_HOLD).toBe(1_000);
	});

	it("Anthropic: every dated web search tool is $10 per 1,000", () => {
		for (const type of ["web_search_20250305", "web_search_20260209", "web_search_20260318"]) {
			expect(webSearchToolRate("anthropic", type, SONNET), type).toBe(100_000);
		}
		// A version published after this table is still that tool.
		expect(webSearchToolRate("anthropic", "web_search_20991231", SONNET)).toBe(100_000);
	});

	it("Anthropic: nothing else is a web search tool", () => {
		for (const type of [
			"web_search",
			"web_fetch_20250910",
			"web_search_2025030",
			"web_search_20250305x",
			"xweb_search_20250305",
			"web_search_preview",
			"custom",
			undefined,
			null,
			7,
			{},
		]) {
			expect(webSearchToolRate("anthropic", type, SONNET), String(type)).toBeUndefined();
		}
	});

	it("OpenAI: web_search and its dated version are $10 per 1,000 on any model", () => {
		for (const model of ["gpt-4o", "o3", "no-such-model"]) {
			expect(webSearchToolRate("openai", "web_search", model)).toBe(100_000);
			expect(webSearchToolRate("openai", "web_search_2025_08_26", model)).toBe(100_000);
		}
	});

	it("OpenAI: web_search_preview is $10 on a known reasoning model, else $25", () => {
		for (const type of ["web_search_preview", "web_search_preview_2025_03_11"]) {
			for (const model of ["o3", "o4-mini", "gpt-5", "gpt-5-mini", "gpt-5.1"]) {
				expect(webSearchToolRate("openai", type, model), `${type} ${model}`).toBe(100_000);
			}
			for (const model of ["gpt-4o", "gpt-4.1", "gpt-4o-mini", "gpt-5-chat-latest", "no-such"]) {
				expect(webSearchToolRate("openai", type, model), `${type} ${model}`).toBe(250_000);
			}
		}
	});

	it("OpenAI: a dated snapshot of a reasoning model is that model; a look-alike id is not", () => {
		expect(webSearchToolRate("openai", "web_search_preview", "o3-2025-04-16")).toBe(100_000);
		expect(webSearchToolRate("openai", "web_search_preview", "gpt-5-2025-08-07")).toBe(100_000);
		for (const model of ["o3x", "o30", "gpt-5-turbo", "xo3", "toString", "__proto__"]) {
			expect(webSearchToolRate("openai", "web_search_preview", model), model).toBe(250_000);
		}
	});

	it("OpenAI: nothing else is a web search tool", () => {
		for (const type of [
			"file_search",
			"web_search_20250305",
			"web_search_preview_20250311",
			"web_search_x",
			"function",
			undefined,
			null,
		]) {
			expect(webSearchToolRate("openai", type, "gpt-4o"), String(type)).toBeUndefined();
		}
	});
});

describe("web search fee: what a request reserves", () => {
	const anthropic = (tools: unknown) => planWebSearch("anthropic", SONNET, { tools });
	const search = (extra: Record<string, unknown> = {}) => ({
		type: "web_search_20250305",
		name: "web_search",
		...extra,
	});

	it("a request with no web search tool reserves nothing", () => {
		for (const tools of [
			undefined,
			null,
			[],
			"web_search_20250305",
			{ type: "web_search_20250305" },
			[{ name: "get_weather", input_schema: {} }],
			[{ type: "web_fetch_20250910", name: "web_fetch", max_uses: 5 }],
			[null, 7, "x"],
		]) {
			expect(anthropic(tools), JSON.stringify(tools)).toEqual({
				declared: false,
				hold: 0,
				ratePer1k: 100_000,
			});
		}
		expect(planWebSearch("openai", "gpt-4o", { max_tool_calls: 5 })).toEqual({
			declared: false,
			hold: 0,
			ratePer1k: 250_000,
		});
	});

	it("Anthropic: max_uses x the rate", () => {
		// 5 searches x 100000 / 1000 = 500.
		expect(anthropic([search({ max_uses: 5 })])).toEqual({
			declared: true,
			hold: 500,
			ratePer1k: 100_000,
		});
		expect(anthropic([search({ max_uses: 1 })]).hold).toBe(100);
	});

	it("Anthropic: no usable max_uses reserves a flat 1,000", () => {
		for (const max_uses of [undefined, null, 0, -1, 2.5, "5", Number.NaN, {}, [5], true]) {
			const tool = max_uses === undefined ? search() : search({ max_uses });
			expect(anthropic([tool]).hold, String(max_uses)).toBe(1_000);
		}
	});

	it("Anthropic: each web search tool reserves its own", () => {
		// 5 x 100 + a flat 1,000 + 2 x 100.
		const plan = anthropic([
			search({ max_uses: 5 }),
			{ name: "get_weather", input_schema: {} },
			search({ type: "web_search_20260318" }),
			search({ type: "web_search_20260209", max_uses: 2 }),
		]);
		expect(plan.hold).toBe(1_700);
	});

	it("a cap above 10,000 searches is held as 10,000, for one tool and for all of them together", () => {
		// 10,000 x 100000 / 1000 = 1,000,000.
		expect(anthropic([search({ max_uses: 10_000 })]).hold).toBe(1_000_000);
		expect(anthropic([search({ max_uses: 10_001 })]).hold).toBe(1_000_000);
		expect(anthropic([search({ max_uses: 1e300 })]).hold).toBe(1_000_000);
		expect(anthropic([search({ max_uses: 9_000 }), search({ max_uses: 9_000 })]).hold).toBe(
			1_000_000,
		);
		expect(anthropic(Array.from({ length: 5_000 }, () => search())).hold).toBe(1_000_000);
	});

	it("OpenAI: max_tool_calls x the rate of the tool declared", () => {
		const plan = (model: string, type: string, extra: Record<string, unknown> = {}) =>
			planWebSearch("openai", model, { tools: [{ type }], ...extra });
		// 3 x 100000 / 1000 = 300; 3 x 250000 / 1000 = 750.
		expect(plan("gpt-4o", "web_search", { max_tool_calls: 3 })).toEqual({
			declared: true,
			hold: 300,
			ratePer1k: 100_000,
		});
		expect(plan("gpt-4o", "web_search_preview", { max_tool_calls: 3 })).toEqual({
			declared: true,
			hold: 750,
			ratePer1k: 250_000,
		});
		expect(plan("o3", "web_search_preview", { max_tool_calls: 3 })).toEqual({
			declared: true,
			hold: 300,
			ratePer1k: 100_000,
		});
		// 10,000 x 250000 / 1000.
		expect(plan("gpt-4o", "web_search_preview", { max_tool_calls: 50_000 }).hold).toBe(2_500_000);
	});

	it("OpenAI: no usable max_tool_calls reserves a flat 1,000, once", () => {
		for (const max_tool_calls of [undefined, null, 0, -3, 1.5, "3", Number.NaN]) {
			const plan = planWebSearch("openai", "gpt-4o", {
				tools: [{ type: "web_search" }, { type: "web_search_preview" }],
				...(max_tool_calls === undefined ? {} : { max_tool_calls }),
			});
			expect(plan.hold, String(max_tool_calls)).toBe(1_000);
		}
	});

	it("OpenAI: two search tools in one request are held and charged at the dearer rate", () => {
		const plan = planWebSearch("openai", "gpt-4o", {
			tools: [
				{ type: "web_search" },
				{ type: "function", name: "f" },
				{ type: "web_search_preview" },
			],
			max_tool_calls: 2,
		});
		expect(plan).toEqual({ declared: true, hold: 500, ratePer1k: 250_000 });
	});

	it("a request that declares none is charged, if the response still reports searches, at the dearest rate", () => {
		expect(planWebSearch("anthropic", SONNET, {}).ratePer1k).toBe(100_000);
		expect(planWebSearch("openai", "gpt-4o", {}).ratePer1k).toBe(250_000);
		expect(planWebSearch("openai", "o3", {}).ratePer1k).toBe(100_000);
	});
});

describe("web search fee: reading a response's count", () => {
	const anthropicUsage = (web_search_requests: unknown) => ({
		usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests } },
	});

	it("Anthropic: usage.server_tool_use.web_search_requests", () => {
		expect(readWebSearches("anthropic", anthropicUsage(3))).toEqual({
			count: 3,
			source: "provider",
		});
		expect(readWebSearches("anthropic", anthropicUsage(0))).toEqual({
			count: 0,
			source: "provider",
		});
		expect(readWebSearches("anthropic", anthropicUsage(10_000))).toEqual({
			count: 10_000,
			source: "provider",
		});
	});

	it("Anthropic: a response that says nothing about searches gives no reading", () => {
		for (const response of [
			undefined,
			null,
			"x",
			{},
			{ usage: null },
			{ usage: { input_tokens: 1, output_tokens: 1 } },
			{ usage: { server_tool_use: null } },
			{ usage: { server_tool_use: {} } },
			{ usage: { server_tool_use: { web_fetch_requests: 4 } } },
			{ usage: { server_tool_use: { web_search_requests: null } } },
		]) {
			expect(readWebSearches("anthropic", response), JSON.stringify(response)).toBeUndefined();
		}
	});

	it("a count that is not a whole number from 0 to 10,000 is refused: no count, and a finite figure for the record", () => {
		const refused: [unknown, number][] = [
			[2.5, 2.5],
			[10_001, 10_001],
			[1e12, 1e12],
			[-1, 0],
			[Number.NaN, 0],
			[Number.POSITIVE_INFINITY, Number.MAX_VALUE],
			[Number.NEGATIVE_INFINITY, 0],
			["3", 0],
			[true, 0],
			[{}, 0],
			[[3], 0],
		];
		for (const [raw, figure] of refused) {
			expect(readWebSearches("anthropic", anthropicUsage(raw)), String(raw)).toEqual({
				count: 0,
				source: "provider",
				refused: figure,
			});
			expect(
				readWebSearches("openai", { tool_usage: { web_search: { num_requests: raw } } }),
				String(raw),
			).toEqual({ count: 0, source: "provider", refused: figure });
		}
	});

	it("a response that throws when read is refused, never thrown", () => {
		const hostile = {
			get usage(): unknown {
				throw new Error("no");
			},
			get tool_usage(): unknown {
				throw new Error("no");
			},
		};
		expect(readWebSearches("anthropic", hostile)).toEqual({
			count: 0,
			source: "provider",
			refused: 0,
		});
		expect(readWebSearches("openai", hostile)).toEqual({
			count: 0,
			source: "provider",
			refused: 0,
		});
	});

	const call = (status: string, action: unknown) => ({
		type: "web_search_call",
		id: "ws_1",
		status,
		action,
	});

	it("OpenAI: tool_usage.web_search.num_requests, whatever the output items say", () => {
		const response = {
			tool_usage: { image_gen: { num_requests: 0 }, web_search: { num_requests: 2 } },
			output: [
				call("completed", { type: "search" }),
				call("completed", { type: "search" }),
				call("completed", { type: "search" }),
			],
		};
		expect(readWebSearches("openai", response)).toEqual({ count: 2, source: "provider" });
		expect(
			readWebSearches("openai", { ...response, tool_usage: { web_search: { num_requests: 0 } } }),
		).toEqual({ count: 0, source: "provider" });
	});

	it("OpenAI: with no count from the provider, completed searches in the output are counted", () => {
		const output = [
			call("completed", { type: "search", queries: ["a"] }),
			{ type: "message", content: [] },
			call("completed", { type: "search" }),
			// Opening a page, or finding text in one, is not a search.
			call("completed", { type: "open_page", url: "https://example.com" }),
			call("completed", { type: "find_in_page", pattern: "x", url: "https://example.com" }),
			// A search that did not complete is not charged.
			call("failed", { type: "search" }),
			call("in_progress", { type: "search" }),
			call("searching", { type: "search" }),
			call("incomplete", { type: "search" }),
			// Not a search call at all.
			{ type: "file_search_call", status: "completed", action: { type: "search" } },
			call("completed", null),
			call("completed", "search"),
			null,
			"web_search_call",
		];
		for (const tool_usage of [undefined, null, {}, { image_gen: { num_requests: 1 } }]) {
			const response = tool_usage === undefined ? { output } : { output, tool_usage };
			expect(readWebSearches("openai", response), JSON.stringify(tool_usage)).toEqual({
				count: 2,
				source: "counted",
			});
		}
	});

	it("OpenAI: a response with neither says nothing", () => {
		for (const response of [undefined, null, 7, {}, { output: "x" }, { usage: {} }]) {
			expect(readWebSearches("openai", response), JSON.stringify(response)).toBeUndefined();
		}
		expect(readWebSearches("openai", { output: [] })).toEqual({ count: 0, source: "counted" });
	});

	it("OpenAI: more than 10,000 counted searches is refused like any other count", () => {
		const output = Array.from({ length: 10_001 }, () => call("completed", { type: "search" }));
		expect(readWebSearches("openai", { output })).toEqual({
			count: 0,
			source: "counted",
			refused: 10_001,
		});
	});

	it("stream events: Anthropic message_start and message_delta, OpenAI terminal events", () => {
		const usage = { output_tokens: 5, server_tool_use: { web_search_requests: 2 } };
		expect(readStreamWebSearches("anthropic", { type: "message_delta", usage })).toEqual({
			count: 2,
			source: "provider",
		});
		expect(
			readStreamWebSearches("anthropic", { type: "message_start", message: { usage } }),
		).toEqual({ count: 2, source: "provider" });
		for (const event of [
			{ type: "content_block_delta", usage },
			{ type: "message_delta" },
			{ type: "message_start" },
			{ type: "message_start", message: null },
			null,
			"message_delta",
		]) {
			expect(readStreamWebSearches("anthropic", event), JSON.stringify(event)).toBeUndefined();
		}
		const response = { tool_usage: { web_search: { num_requests: 4 } }, output: [] };
		for (const type of ["response.completed", "response.incomplete", "response.failed"]) {
			expect(readStreamWebSearches("openai", { type, response }), type).toEqual({
				count: 4,
				source: "provider",
			});
		}
		for (const event of [
			{ type: "response.created", response },
			{ type: "response.output_item.done", item: call("completed", { type: "search" }) },
			{ type: "response.completed" },
			{ usage: { prompt_tokens: 1 }, tool_usage: { web_search: { num_requests: 4 } } },
			null,
		]) {
			expect(readStreamWebSearches("openai", event), JSON.stringify(event)).toBeUndefined();
		}
		expect(readStreamWebSearches("google", { type: "message_delta", usage })).toBeUndefined();
	});
});

describe("web search fee: one count per call", () => {
	const reading = (count: number) => ({ count, source: "provider" as const });

	it("of two readings the larger stands: a repeated or cumulative count is never added", () => {
		expect(largerWebSearchReading(undefined, undefined)).toBeUndefined();
		expect(largerWebSearchReading(reading(2), undefined)).toEqual(reading(2));
		expect(largerWebSearchReading(undefined, reading(2))).toEqual(reading(2));
		expect(largerWebSearchReading(reading(2), reading(2))).toEqual(reading(2));
		expect(largerWebSearchReading(reading(1), reading(3))).toEqual(reading(3));
		expect(largerWebSearchReading(reading(3), reading(1))).toEqual(reading(3));
	});

	it("a refused reading stays refused, whatever comes before or after it", () => {
		const refused = { count: 0, source: "provider" as const, refused: 2.5 };
		expect(largerWebSearchReading(reading(4), refused)).toEqual(refused);
		expect(largerWebSearchReading(refused, reading(4))).toEqual(refused);
		expect(largerWebSearchReading(refused, { ...refused, refused: 9e9 })).toEqual({
			...refused,
			refused: 9e9,
		});
	});
});

describe("web search fee: the record and the charge", () => {
	it("a fee is recorded only for a usable count above zero", () => {
		expect(webSearchFees({ count: 3, source: "provider" }, 100_000)).toEqual([
			{ tool: "web_search", count: 3, ratePer1k: 100_000, source: "provider" },
		]);
		expect(webSearchFees({ count: 2, source: "counted" }, 250_000)).toEqual([
			{ tool: "web_search", count: 2, ratePer1k: 250_000, source: "counted" },
		]);
		expect(webSearchFees(undefined, 100_000)).toBeUndefined();
		expect(webSearchFees({ count: 0, source: "provider" }, 100_000)).toBeUndefined();
		expect(webSearchFees({ count: 0, source: "provider", refused: 9 }, 100_000)).toBeUndefined();
		// A refused reading charges nothing even if it somehow carries a count.
		expect(webSearchFees({ count: 5, source: "provider", refused: 9 }, 100_000)).toBeUndefined();
	});

	it("the record cannot be changed after it is made", () => {
		const fees = webSearchFees({ count: 3, source: "provider" }, 100_000);
		expect(Object.isFrozen(fees)).toBe(true);
		expect(Object.isFrozen(fees?.[0])).toBe(true);
	});

	it("a refused count has a record of its own: the figure, the bound and that no fee was charged", () => {
		expect(refusedToolUseData({ count: 0, source: "provider", refused: 10_001 })).toEqual({
			toolUses: { web_search: 10_001 },
			ceilingToolUsesPerResponse: 10_000,
			toolFee: "none",
		});
		expect(refusedToolUseData({ count: 3, source: "provider" })).toBeUndefined();
		expect(refusedToolUseData(undefined)).toBeUndefined();
	});

	const rates = getModelRates(SONNET);

	it("fee and tokens are one sum: 1,200 in + 340 out + 3 searches", () => {
		// 1,200 x 30 + 340 x 150 + 3 x 100000 = 36,000 + 51,000 + 300,000 = 387,000 / 1000 = 387.
		const fees = webSearchFees({ count: 3, source: "provider" }, 100_000);
		expect(costFromRates(rates, 1_200, 340, 0, 0, 0, 0, fees)).toBe(387);
		// With no fee the eighth argument changes nothing.
		expect(costFromRates(rates, 1_200, 340, 0, 0, 0, 0, [])).toBe(costFromRates(rates, 1_200, 340));
	});

	it("one rounding: a fraction of a usertoken in the tokens and one in the fee round up once", () => {
		// 5 tokens x 100 / 1000 = 0.5, and one use at 500 per 1,000 = 0.5: together exactly 1, not 1 + 1.
		const flat = { inputPer1k: 100, outputPer1k: 100 };
		expect(costFromRates(flat, 5, 0, 0, 0, 0, 0, [{ count: 1, ratePer1k: 500 }])).toBe(1);
		// 1 token x 30 / 1000 = 0.03, plus 100: 100.03 rounds up to 101.
		expect(costFromRates(rates, 1, 0, 0, 0, 0, 0, [{ count: 1, ratePer1k: 100_000 }])).toBe(101);
	});

	it("the 1-usertoken minimum is applied to the whole charge, not to the tokens before the fee", () => {
		// No tokens and one search is 100, not the 1-usertoken minimum plus 100.
		expect(costFromRates(rates, 0, 0, 0, 0, 0, 0, [{ count: 1, ratePer1k: 100_000 }])).toBe(100);
	});
});
