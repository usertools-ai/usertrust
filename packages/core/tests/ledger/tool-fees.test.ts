// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The web search fee: the rate table, what a request reserves, how a response's count is read, and how a fee joins
 * the charge. Expectations are worked by hand, never through the code under test.
 *
 * Sonnet 4.6: 30 in / 150 out per 1k. One search at $10 per 1,000 is 100000 usertokens per 1,000, so 100 usertokens.
 */

import { describe, expect, it } from "vitest";
import {
	costFromRates,
	getModelRates,
	modelsForProvider,
	PRICING_TABLE,
} from "../../src/ledger/pricing.js";
import {
	largerWebSearchReading,
	MAX_TOOL_USES_PER_RESPONSE,
	planStatedWebSearch,
	planWebSearch,
	providerOwnsModel,
	readStreamWebSearches,
	readWebSearches,
	refusedToolUseData,
	statedWebSearches,
	TOOL_FEES_CHARGE_FORMULA,
	toolUseCeiling,
	UNCAPPED_SEARCH_HOLD,
	webSearchFees,
	webSearchProviderOf,
	webSearchSettleRate,
	webSearchToolRate,
	withRefusedToolUse,
} from "../../src/ledger/tool-fees.js";
import { MAX_AGGREGATED_RESPONSES, usageCeiling } from "../../src/ledger/usage.js";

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

	it("OpenAI: web_search_preview is $25 on the older models that do not reason, and $10 on every other", () => {
		const older = [
			"gpt-3.5-turbo",
			"gpt-4",
			"gpt-4-turbo",
			"gpt-4o",
			"gpt-4o-mini",
			"gpt-4.1",
			"gpt-4.1-nano",
			"gpt-4.5-preview",
			"chatgpt-4o-latest",
			"gpt-5-chat-latest",
			"gpt-5.2-chat-latest",
			"chat-latest",
		];
		const reasoning = [
			"o1",
			"o3",
			"o3-pro",
			"o3-deep-research",
			"o4-mini",
			"gpt-5",
			"gpt-5-mini",
			"gpt-5.1",
			"gpt-5.4",
			"gpt-5.5",
			"gpt-5.6-sol",
			"gpt-6-astra",
			"gpt-7",
			"codex-mini-latest",
		];
		for (const type of ["web_search_preview", "web_search_preview_2025_03_11"]) {
			for (const model of older) {
				expect(webSearchToolRate("openai", type, model), `${type} ${model}`).toBe(250_000);
			}
			for (const model of reasoning) {
				expect(webSearchToolRate("openai", type, model), `${type} ${model}`).toBe(100_000);
			}
		}
	});

	it("OpenAI: the family is read from the start of the id", () => {
		for (const model of ["gpt-5-gpt-4o", "o3-chatgpt-", "gpt-6-gpt-3.5", "codex-chat-latest"]) {
			expect(webSearchToolRate("openai", "web_search_preview", model), model).toBe(100_000);
		}
	});

	it("OpenAI: a dated snapshot and a fine-tune are priced as their base model", () => {
		const rows: [string, number][] = [
			["o3-2025-04-16", 100_000],
			["gpt-5-2025-08-07", 100_000],
			["gpt-4o-2024-05-13", 250_000],
			["gpt-4.1-mini-2025-04-14", 250_000],
			["gpt-5.2-chat-latest-2026-01-15", 250_000],
			["chatgpt-4o-latest-2025-03-27", 250_000],
			["ft:gpt-4o-mini-2024-07-18:acme::abc123", 250_000],
			["ft:gpt-4.1-2025-04-14:acme:name:abc123", 250_000],
			["ft:gpt-5.4:acme::abc123", 100_000],
			["ft:o4-mini-2025-04-16:acme::abc123", 100_000],
		];
		for (const [model, rate] of rows) {
			expect(webSearchToolRate("openai", "web_search_preview", model), model).toBe(rate);
		}
	});

	// What web_search_preview costs with each OpenAI row of the pricing table. A row added to the table has to be
	// added here, classed, before this passes.
	const OPENAI_ROWS: Record<string, number> = {
		"gpt-4o": 250_000,
		"gpt-4o-2024-05-13": 250_000,
		"gpt-4o-mini": 250_000,
		"gpt-4.1": 250_000,
		"gpt-4.1-mini": 250_000,
		"chat-latest": 250_000,
		o3: 100_000,
		"o4-mini": 100_000,
		"gpt-5.1": 100_000,
		"gpt-5.2": 100_000,
		"gpt-5.3-codex": 100_000,
		"gpt-5.4": 100_000,
		"gpt-5.4-mini": 100_000,
		"gpt-5.4-nano": 100_000,
		"gpt-5.5": 100_000,
		"gpt-5.5-cyber-preview": 100_000,
		"gpt-5.6-sol": 100_000,
		"gpt-5.6-terra": 100_000,
		"gpt-5.6-luna": 100_000,
		"gpt-5.6-cyber": 100_000,
		"gpt-6-astra": 100_000,
		"gpt-6-luna": 100_000,
		"gpt-6-sol": 100_000,
		"gpt-6-cyber": 100_000,
		"gpt-6.1-sol": 100_000,
		"gpt-6.1-terra": 100_000,
		"gpt-6.2-astra": 100_000,
		"gpt-6.2-sol": 100_000,
		"gpt-6.3-astra": 100_000,
	};

	it("every OpenAI model in the pricing table is classed, and is OpenAI's own", () => {
		const inTable = modelsForProvider("openai");
		expect(inTable.length).toBeGreaterThan(20);
		expect([...inTable].sort()).toEqual(Object.keys(OPENAI_ROWS).sort());
		for (const model of inTable) {
			expect(providerOwnsModel("openai", model), model).toBe(true);
			expect(webSearchToolRate("openai", "web_search_preview", model), model).toBe(
				OPENAI_ROWS[model],
			);
		}
	});

	it("no other model in the pricing table is OpenAI's own, and only the Claude rows are Anthropic's", () => {
		const openai = new Set(modelsForProvider("openai"));
		const anthropic = new Set(modelsForProvider("anthropic"));
		expect(anthropic.size).toBeGreaterThan(20);
		for (const model of Object.keys(PRICING_TABLE)) {
			expect(providerOwnsModel("openai", model), model).toBe(openai.has(model));
			expect(providerOwnsModel("anthropic", model), model).toBe(anthropic.has(model));
		}
	});

	it("a fee follows the model's maker: which ids are a provider's own", () => {
		const openai = [
			"gpt-4o",
			"gpt-5.4",
			"gpt-5.4-2026-03-05",
			"o1",
			"o3-deep-research",
			"o4-mini-2025-04-16",
			"chatgpt-4o-latest",
			"codex-mini-latest",
			"chat-latest",
			"ft:gpt-4o-mini-2024-07-18:acme::abc123",
			"ft:o4-mini:acme::abc123",
		];
		const notOpenai = [
			"gpt-oss-120b",
			"gpt-oss-20b",
			"ft:gpt-oss-120b:acme::abc123",
			"openai/gpt-5.4",
			"openai/gpt-oss-120b",
			"grok-4.7",
			"deepseek-chat",
			"kimi-k3",
			"claude-sonnet-4-6",
			"omni-moderation-latest",
			"o",
			"ollama-3",
			"xo3",
			"gpt",
			"my-gpt-4o",
			"ft:",
			"ft:grok-4.7:acme::abc123",
			"",
			"toString",
			"__proto__",
		];
		for (const model of openai) expect(providerOwnsModel("openai", model), model).toBe(true);
		for (const model of notOpenai) expect(providerOwnsModel("openai", model), model).toBe(false);

		for (const model of [
			"claude-sonnet-4-6",
			"claude-opus-5-6-20260301",
			"claude-3-5-haiku-20241022",
		]) {
			expect(providerOwnsModel("anthropic", model), model).toBe(true);
		}
		for (const model of [
			"anthropic/claude-sonnet-4-6",
			"anthropic.claude-sonnet-4-6-v1:0",
			"kimi-k3",
			"gpt-4o",
			"claude",
			"",
		]) {
			expect(providerOwnsModel("anthropic", model), model).toBe(false);
		}
		// A model that is not a string is no provider's own, and is never thrown on.
		for (const model of [undefined, null, 5, {}, ["gpt-4o"]]) {
			expect(providerOwnsModel("openai", model as unknown as string)).toBe(false);
			expect(providerOwnsModel("anthropic", model as unknown as string)).toBe(false);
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

	it("a request that declares none settles at the rate of the dearest search tool the response lists", () => {
		const undeclared = planWebSearch("openai", "gpt-4o", {});
		const read = (listed?: "web_search" | "web_search_preview") => ({
			count: 2,
			source: "provider" as const,
			...(listed === undefined ? {} : { listed }),
		});
		expect(webSearchSettleRate(undeclared, read("web_search"))).toBe(100_000);
		expect(webSearchSettleRate(undeclared, read("web_search_preview"))).toBe(250_000);
		// The response lists no search tool, or there is no reading: the dearest rate for the model.
		expect(webSearchSettleRate(undeclared, read())).toBe(250_000);
		expect(webSearchSettleRate(undeclared, undefined)).toBe(250_000);
		expect(
			webSearchSettleRate(planWebSearch("openai", "gpt-5.4", {}), read("web_search_preview")),
		).toBe(100_000);
		// A request that declares its tools settles at their rate, whatever the response lists.
		const declared = planWebSearch("openai", "gpt-4o", { tools: [{ type: "web_search_preview" }] });
		expect(webSearchSettleRate(declared, read("web_search"))).toBe(250_000);
		const cheap = planWebSearch("openai", "gpt-4o", { tools: [{ type: "web_search" }] });
		expect(webSearchSettleRate(cheap, read("web_search_preview"))).toBe(100_000);
		expect(webSearchSettleRate(planWebSearch("anthropic", SONNET, {}), read())).toBe(100_000);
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

	it("OpenAI: a reading names the dearest web search tool the response lists among its own tools", () => {
		const response = (tools: unknown) => ({
			tool_usage: { web_search: { num_requests: 2 } },
			tools,
		});
		const rows: [unknown, string | undefined][] = [
			[[{ type: "web_search" }], "web_search"],
			[[{ type: "function", name: "f" }, { type: "web_search_2025_08_26" }], "web_search"],
			[[{ type: "web_search_preview" }], "web_search_preview"],
			[[{ type: "web_search_preview_2025_03_11" }, { type: "web_search" }], "web_search_preview"],
			[[{ type: "web_search" }, { type: "web_search_preview" }], "web_search_preview"],
			[[{ type: "file_search" }, null, "web_search", { type: 7 }], undefined],
			[[], undefined],
			[undefined, undefined],
			["web_search", undefined],
			[{ type: "web_search" }, undefined],
		];
		for (const [tools, listed] of rows) {
			const read = readWebSearches("openai", response(tools));
			expect(read?.listed, JSON.stringify(tools)).toBe(listed);
			expect(read?.count).toBe(2);
			expect(Object.hasOwn(read ?? {}, "listed"), JSON.stringify(tools)).toBe(listed !== undefined);
		}
		// The counted route names it too, and so does a stream's terminal event.
		const counted = readWebSearches("openai", {
			output: [call("completed", { type: "search" })],
			tools: [{ type: "web_search" }],
		});
		expect(counted).toEqual({ count: 1, source: "counted", listed: "web_search" });
		expect(
			readStreamWebSearches("openai", {
				type: "response.completed",
				response: response([{ type: "web_search" }]),
			}),
		).toEqual({ count: 2, source: "provider", listed: "web_search" });
		// An Anthropic response has no such list.
		expect(
			readWebSearches("anthropic", {
				usage: { server_tool_use: { web_search_requests: 2 } },
				tools: [{ type: "web_search" }],
			}),
		).toEqual({ count: 2, source: "provider" });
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

describe("web search fee: a call whose caller states its tool and its count", () => {
	it("the provider is the model's maker, read from the id", () => {
		for (const model of modelsForProvider("anthropic")) {
			expect(webSearchProviderOf(model), model).toBe("anthropic");
		}
		for (const model of Object.keys(PRICING_TABLE)) {
			const expected = providerOwnsModel("anthropic", model)
				? "anthropic"
				: providerOwnsModel("openai", model)
					? "openai"
					: undefined;
			expect(webSearchProviderOf(model), model).toBe(expected);
		}
		expect(webSearchProviderOf("gpt-4o")).toBe("openai");
		expect(webSearchProviderOf("gpt-5.4-2026-03-05")).toBe("openai");
		for (const model of ["gemini-2.5-pro", "mistral-large", "openai/gpt-5.4", "gpt-oss-120b", ""]) {
			expect(webSearchProviderOf(model), model).toBeUndefined();
		}
	});

	it("a stated tool is planned as the request that declares it", () => {
		const cases: [Parameters<typeof planStatedWebSearch>[2], Record<string, unknown>][] = [
			[{ maxSearches: 5 }, { tools: [{ type: "web_search_20250305", max_uses: 5 }] }],
			[{}, { tools: [{ type: "web_search_20250305" }] }],
			[
				{ tool: "web_search_preview", maxSearches: 0 },
				{ tools: [{ type: "web_search_20250305" }] },
			],
			[undefined, {}],
			[null, {}],
		];
		for (const [stated, request] of cases) {
			// Anthropic has one tool at one rate, so a stated plan's rate is fixed even when no tool is stated.
			expect(planStatedWebSearch("anthropic", SONNET, stated)).toEqual({
				...planWebSearch("anthropic", SONNET, request),
				declared: true,
			});
		}
		const openai: [Parameters<typeof planStatedWebSearch>[2], Record<string, unknown>][] = [
			[
				{ tool: "web_search", maxSearches: 4 },
				{ tools: [{ type: "web_search" }], max_tool_calls: 4 },
			],
			[
				{ tool: "web_search_preview", maxSearches: 4 },
				{ tools: [{ type: "web_search_preview" }], max_tool_calls: 4 },
			],
			[{ tool: "web_search" }, { tools: [{ type: "web_search" }] }],
			[undefined, {}],
		];
		for (const model of ["gpt-4o", "gpt-5.4"]) {
			for (const [stated, request] of openai) {
				expect(planStatedWebSearch("openai", model, stated), model).toEqual(
					planWebSearch("openai", model, request),
				);
			}
		}
	});

	it("worked by hand: cap x rate, a flat 1,000 with no usable cap, and a cap above one response's held as stated", () => {
		expect(planStatedWebSearch("anthropic", SONNET, { maxSearches: 5 })).toEqual({
			declared: true,
			hold: 500,
			ratePer1k: 100_000,
		});
		for (const maxSearches of [undefined, 0, -1, 2.5, Number.NaN, "5", null]) {
			expect(planStatedWebSearch("anthropic", SONNET, { maxSearches }).hold).toBe(1000);
		}
		expect(planStatedWebSearch("anthropic", SONNET, { maxSearches: 1e9 }).hold).toBe(
			100_000_000_000,
		);
		expect(planStatedWebSearch("openai", "gpt-4o", { tool: "web_search", maxSearches: 4 })).toEqual(
			{
				declared: true,
				hold: 400,
				ratePer1k: 100_000,
			},
		);
		// 4 x 250.
		expect(
			planStatedWebSearch("openai", "gpt-4o", { tool: "web_search_preview", maxSearches: 4 }).hold,
		).toBe(1000);
		expect(planStatedWebSearch("anthropic", SONNET, undefined)).toEqual({
			declared: true,
			hold: 0,
			ratePer1k: 100_000,
		});
	});

	it("OpenAI: a call that names neither tool is held at the dearer of the two, and its rate is not fixed", () => {
		for (const tool of [undefined, null, "file_search", "web_search_20250305", 7, {}]) {
			expect(planStatedWebSearch("openai", "gpt-4o", { tool, maxSearches: 4 })).toEqual({
				declared: false,
				hold: 1000,
				ratePer1k: 250_000,
			});
			expect(planStatedWebSearch("openai", "gpt-5.4", { tool, maxSearches: 4 }).ratePer1k).toBe(
				100_000,
			);
		}
	});

	it("the rate is fixed at authorize only when the caller names its tool; else the tool the response lists sets it", () => {
		const plan = (stated: Parameters<typeof planStatedWebSearch>[2], model = "gpt-4o") =>
			planStatedWebSearch("openai", model, stated);
		expect(plan({ tool: "web_search" }).declared).toBe(true);
		expect(plan({ tool: "web_search_preview" }).declared).toBe(true);
		// A search stated without its tool is held at the dearest and names none; so does no statement at all.
		expect(plan({ maxSearches: 4 })).toEqual({ declared: false, hold: 1000, ratePer1k: 250_000 });
		expect(plan({})).toEqual({ declared: false, hold: 1000, ratePer1k: 250_000 });
		expect(plan({ tool: "web_search_20250305" }).declared).toBe(false);
		expect(plan(undefined)).toEqual({ declared: false, hold: 0, ratePer1k: 250_000 });
		// Anthropic has one tool and one rate: it is always fixed, whatever a settle names.
		for (const stated of [undefined, null, {}, { maxSearches: 5 }]) {
			expect(planStatedWebSearch("anthropic", SONNET, stated).declared).toBe(true);
		}

		// The tool a caller says the response lists is the reading's `listed`, as when the response is read.
		expect(statedWebSearches(3, undefined, undefined, "web_search")).toEqual({
			count: 3,
			source: "provider",
			listed: "web_search",
		});
		for (const raw of [undefined, null, "", "web_search_20250305", "WEB_SEARCH", 7, {}]) {
			expect(statedWebSearches(3, undefined, undefined, raw), String(raw)).toEqual({
				count: 3,
				source: "provider",
			});
		}
		for (const tools of [
			[{ type: "web_search" }],
			[{ type: "web_search_preview" }],
			[{ type: "web_search" }, { type: "web_search_preview" }],
			[{ type: "web_search_preview_2025_03_11" }, { type: "web_search" }],
		]) {
			const read = readWebSearches("openai", {
				tools,
				tool_usage: { web_search: { num_requests: 3 } },
			});
			expect(read?.listed).toBeDefined();
			expect(statedWebSearches(3, undefined, undefined, read?.listed)).toEqual(read);
			// The same rate as `trust()` gives the response, under every plan a caller can state.
			for (const stated of [
				undefined,
				{},
				{ tool: "web_search" },
				{ tool: "web_search_preview" },
			]) {
				for (const model of ["gpt-4o", "gpt-5.4"]) {
					const named = (stated as { tool?: string } | undefined)?.tool;
					const request = named === undefined ? {} : { tools: [{ type: named }] };
					expect(
						webSearchSettleRate(
							plan(stated as never, model),
							statedWebSearches(3, undefined, undefined, read?.listed),
						),
						JSON.stringify([tools, stated, model]),
					).toBe(webSearchSettleRate(planWebSearch("openai", model, request), read));
				}
			}
		}
		expect(
			webSearchSettleRate(
				plan({ maxSearches: 4 }),
				statedWebSearches(3, undefined, undefined, "web_search"),
			),
		).toBe(100_000);
		expect(webSearchSettleRate(plan({ maxSearches: 4 }), statedWebSearches(3))).toBe(250_000);
	});

	it("a stated count is held to the rule of a count read from a response", () => {
		expect(statedWebSearches(undefined)).toBeUndefined();
		expect(statedWebSearches(null, "counted")).toBeUndefined();
		expect(statedWebSearches(3)).toEqual({ count: 3, source: "provider" });
		expect(statedWebSearches(3, "counted")).toEqual({ count: 3, source: "counted" });
		expect(statedWebSearches(3, "guessed")).toEqual({ count: 3, source: "provider" });
		expect(statedWebSearches(0)).toEqual({ count: 0, source: "provider" });
		expect(statedWebSearches(10_000)?.refused).toBeUndefined();
		const refused: [unknown, number][] = [
			[10_001, 10_001],
			[-1, 0],
			[2.5, 2.5],
			[Number.NaN, 0],
			[Number.POSITIVE_INFINITY, Number.MAX_VALUE],
			["3", 0],
			[{}, 0],
		];
		for (const [raw, figure] of refused) {
			expect(statedWebSearches(raw), String(raw)).toEqual({
				count: 0,
				source: "provider",
				refused: figure,
			});
		}
		// A count that sums several responses is held to the bound of that many, by the rule the token ceilings scale by.
		expect(statedWebSearches(12_000, undefined, 2)).toEqual({ count: 12_000, source: "provider" });
		expect(statedWebSearches(20_001, "counted", 2)).toEqual({
			count: 0,
			source: "counted",
			refused: 20_001,
		});
		for (const responses of [undefined, 1, 0, -2, 2.5, Number.NaN, 2 ** 53, "2"]) {
			expect(statedWebSearches(12_000, undefined, responses), String(responses)).toEqual({
				count: 0,
				source: "provider",
				refused: 12_000,
			});
			expect(toolUseCeiling(responses), String(responses)).toBe(10_000);
		}
		expect(toolUseCeiling(3)).toBe(30_000);
		expect(toolUseCeiling(MAX_AGGREGATED_RESPONSES + 1)).toBe(10_000 * MAX_AGGREGATED_RESPONSES);
		expect(toolUseCeiling(7)).toBe((usageCeiling(7) / usageCeiling(1)) * 10_000);
		// A stated cap is held as stated, up to the most any settle can be charged; a request `trust()` reads is one
		// response.
		expect(planStatedWebSearch("anthropic", SONNET, { maxSearches: 12_000 }).hold).toBe(1_200_000);
		expect(
			planStatedWebSearch("openai", "gpt-5.4", { tool: "web_search", maxSearches: 12_000 }).hold,
		).toBe(1_200_000);
		expect(
			planStatedWebSearch("anthropic", SONNET, {
				maxSearches: 10_000 * MAX_AGGREGATED_RESPONSES + 1,
			}).hold,
		).toBe(1_000_000 * MAX_AGGREGATED_RESPONSES);
		expect(
			planWebSearch("anthropic", SONNET, {
				tools: [{ type: "web_search_20250305", max_uses: 12_000 }],
			}).hold,
		).toBe(1_000_000);
		// The same answer as the provider's own field holding the same value.
		for (const raw of [3, 0, 10_001, -1, 2.5, "3"]) {
			expect(statedWebSearches(raw)).toEqual(
				readWebSearches("anthropic", { usage: { server_tool_use: { web_search_requests: raw } } }),
			);
		}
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
		// A count held to the bound of several responses states that bound too.
		expect(refusedToolUseData({ count: 0, source: "provider", refused: 20_001 }, 2)).toEqual({
			toolUses: { web_search: 20_001 },
			ceilingToolUsesPerResponse: 10_000,
			ceilingToolUses: 20_000,
			toolFee: "none",
		});
		expect(refusedToolUseData({ count: 0, source: "provider", refused: 10_001 }, 1)).toEqual({
			toolUses: { web_search: 10_001 },
			ceilingToolUsesPerResponse: 10_000,
			toolFee: "none",
		});
		expect(
			withRefusedToolUse(
				undefined,
				{ count: 0, source: "provider", refused: 20_001 },
				{
					model: "m",
					transferId: "tx",
					responses: 2,
				},
			),
		).toEqual({
			model: "m",
			transferId: "tx",
			toolUses: { web_search: 20_001 },
			ceilingToolUsesPerResponse: 10_000,
			ceilingToolUses: 20_000,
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
