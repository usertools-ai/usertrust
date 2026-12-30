// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Which provider's reading a non-streamed reply's usage gets.
 *
 * Providers share some field names and not others. A name that two of them send
 * says nothing about which one answered, so only a name one of them has may decide.
 */

import type { BetaUsage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { MessageDeltaUsage, Usage } from "@anthropic-ai/sdk/resources/messages/messages";
import type { GenerateContentResponseUsageMetadata, UsageMetadata } from "@google/genai";
import type { CompletionUsage } from "openai/resources/completions";
import type { ResponseUsage } from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import {
	fromAnthropicUsage,
	fromGeminiUsage,
	fromOpenAICompletionsUsage,
	fromOpenAIResponsesUsage,
	fromProviderResponse,
	type NormalizedUsage,
	type UsageWireShape,
} from "../../src/ledger/usage.js";

/** Every key of an SDK usage type: a field an SDK adds or drops stops this file compiling. */
type EveryField<T> = Record<keyof T, unknown>;

const FIELDS = {
	anthropic: {
		input_tokens: 1_000,
		output_tokens: 50,
		output_tokens_details: { thinking_tokens: 20 },
		cache_read_input_tokens: 700,
		cache_creation_input_tokens: 90,
		cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 60 },
		server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
		service_tier: "standard",
		inference_geo: "us",
		speed: "standard",
		iterations: null,
		fallback_credit: null,
	} satisfies EveryField<Usage & MessageDeltaUsage & BetaUsage>,
	"openai-completions": {
		prompt_tokens: 1_000,
		completion_tokens: 50,
		total_tokens: 1_050,
		prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 90 },
		completion_tokens_details: { reasoning_tokens: 20 },
	} satisfies EveryField<CompletionUsage>,
	"openai-responses": {
		input_tokens: 1_000,
		output_tokens: 50,
		total_tokens: 1_050,
		input_tokens_details: { cached_tokens: 700, cache_write_tokens: 90 },
		output_tokens_details: { reasoning_tokens: 20 },
	} satisfies EveryField<ResponseUsage>,
	gemini: {
		promptTokenCount: 1_000,
		candidatesTokenCount: 30,
		responseTokenCount: 30,
		thoughtsTokenCount: 20,
		cachedContentTokenCount: 700,
		toolUsePromptTokenCount: 5,
		totalTokenCount: 1_055,
		promptTokensDetails: [],
		candidatesTokensDetails: [],
		responseTokensDetails: [],
		cacheTokensDetails: [],
		toolUsePromptTokensDetails: [],
		trafficType: "ON_DEMAND",
	} satisfies EveryField<GenerateContentResponseUsageMetadata & UsageMetadata>,
} as const satisfies Record<UsageWireShape, Record<string, unknown>>;

const SHAPES = Object.keys(FIELDS) as UsageWireShape[];

const READ: Record<UsageWireShape, (usage: unknown) => NormalizedUsage> = {
	anthropic: fromAnthropicUsage,
	"openai-completions": fromOpenAICompletionsUsage,
	"openai-responses": fromOpenAIResponsesUsage,
	gemini: fromGeminiUsage,
};

/**
 * The fields that decide, strongest first. Every other field either belongs to two
 * providers or changes no count when it stands beside `input_tokens` and `output_tokens`.
 */
const DECIDES: ReadonlyArray<readonly [UsageWireShape, readonly string[]]> = [
	[
		"gemini",
		["promptTokenCount", "candidatesTokenCount", "cachedContentTokenCount", "thoughtsTokenCount"],
	],
	["openai-completions", ["prompt_tokens", "completion_tokens", "prompt_tokens_details"]],
	["openai-responses", ["input_tokens_details"]],
	["anthropic", ["cache_read_input_tokens", "cache_creation_input_tokens", "cache_creation"]],
];

const ownersOf = (field: string): UsageWireShape[] => SHAPES.filter((s) => field in FIELDS[s]);

/** Every distinct field name, with the value its first owner sends. */
const ALL_FIELDS = new Map<string, unknown>(
	[...SHAPES].reverse().flatMap((s) => Object.entries(FIELDS[s])),
);

const bothOrders = (entries: Array<[string, unknown]>): Array<Record<string, unknown>> => [
	Object.fromEntries(entries),
	Object.fromEntries([...entries].reverse()),
];

describe("which provider's reading a reply's usage gets", () => {
	it("four field names are shared by two providers; every other name has one owner", () => {
		const shared = [...ALL_FIELDS.keys()].filter((f) => ownersOf(f).length > 1).sort();
		expect(shared).toEqual([
			"input_tokens",
			"output_tokens",
			"output_tokens_details",
			"total_tokens",
		]);
	});

	it("no field that two providers send is among the deciding ones", () => {
		for (const [shape, fields] of DECIDES) {
			for (const field of fields) expect(ownersOf(field), field).toEqual([shape]);
		}
	});

	it.each(SHAPES)("%s: a whole usage object is read as its own, whatever the hint", (shape) => {
		const expected = READ[shape](FIELDS[shape]);
		expect(expected.source).toBe("provider");
		expect(expected.cacheReadTokens).toBe(700);
		for (const hint of SHAPES) {
			for (const usage of bothOrders(Object.entries(FIELDS[shape]))) {
				expect(fromProviderResponse({ usage }, hint), `hint ${hint}`).toEqual(expected);
			}
		}
	});

	// Each field beside every other one, on top of the two counts Anthropic and the Responses API share.
	it.each([...ALL_FIELDS.keys()])("%s beside every other field, in both key orders", (a) => {
		for (const b of ALL_FIELDS.keys()) {
			if (a === b) continue;
			const names = new Set([a, b, "input_tokens", "output_tokens"]);
			const winner = DECIDES.find(([, fields]) => fields.includes(a) || fields.includes(b))?.[0];
			for (const usage of bothOrders([...names].map((n) => [n, ALL_FIELDS.get(n)]))) {
				for (const hint of SHAPES) {
					const label = `${Object.keys(usage).join(", ")} (hint ${hint})`;
					const got = fromProviderResponse({ usage }, hint);
					if (winner !== undefined) {
						expect(got, label).toEqual(READ[winner](usage));
						continue;
					}
					// Nothing decides, and nothing has to: both readings are the same.
					expect(got, label).toEqual(fromAnthropicUsage(usage));
					expect(got, label).toEqual(fromOpenAIResponsesUsage(usage));
				}
			}
		}
	});
});

describe("an Anthropic reply that reports its thinking tokens", () => {
	const usage = {
		input_tokens: 2,
		cache_creation_input_tokens: 1_703,
		cache_read_input_tokens: 418_007,
		cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_703 },
		output_tokens: 500,
		output_tokens_details: { thinking_tokens: 120 },
		service_tier: "standard",
	};

	it.each(["anthropic", "openai-completions", "openai-responses"] as const)(
		"keeps its cache reads and writes with the hint %s",
		(hint) => {
			for (const ordered of bothOrders(Object.entries(usage))) {
				expect(fromProviderResponse({ usage: ordered }, hint)).toEqual({
					inputTokens: 2,
					outputTokens: 500,
					cacheReadTokens: 418_007,
					cacheWriteTokens: 1_703,
					cacheWrite1hTokens: 1_703,
					source: "provider",
				});
			}
		},
	);
});

describe("an OpenAI-compatible reply that adds Anthropic's cache fields", () => {
	// Here the prompt count (1,000) already includes the cache: 800 read and 100 written.
	const anthropicCache = { cache_read_input_tokens: 800, cache_creation_input_tokens: 100 };
	const promptTotal = (u: NormalizedUsage) =>
		u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

	it.each(SHAPES)("beside input_tokens_details: subtracted once (hint %s)", (hint) => {
		for (const usage of bothOrders([
			["input_tokens", 1_000],
			["output_tokens", 50],
			["input_tokens_details", { cached_tokens: 800, cache_write_tokens: 100 }],
			["output_tokens_details", { reasoning_tokens: 20 }],
			...Object.entries(anthropicCache),
		])) {
			expect(fromProviderResponse({ usage }, hint)).toEqual({
				inputTokens: 100,
				outputTokens: 50,
				cacheReadTokens: 800,
				cacheWriteTokens: 100,
				source: "provider",
			});
		}
	});

	it.each(SHAPES)("beside prompt_tokens: no token is counted twice or lost (hint %s)", (hint) => {
		for (const details of [{}, { prompt_tokens_details: { cached_tokens: 800 } }]) {
			for (const usage of bothOrders(
				Object.entries({
					prompt_tokens: 1_000,
					completion_tokens: 50,
					...details,
					...anthropicCache,
				}),
			)) {
				const got = fromProviderResponse({ usage }, hint);
				expect(promptTotal(got)).toBe(1_000);
				expect(got.outputTokens).toBe(50);
				expect(got.source).toBe("provider");
			}
		}
	});
});

describe("a details field that is null or empty", () => {
	const counts = { input_tokens: 100, output_tokens: 50 };
	const cache = { cache_read_input_tokens: 800, cache_creation_input_tokens: 100 };
	const plain = {
		inputTokens: 100,
		outputTokens: 50,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		source: "provider",
	};
	const cached = { ...plain, cacheReadTokens: 800, cacheWriteTokens: 100 };
	const nothing = { ...plain, inputTokens: 0, outputTokens: 0, source: "estimated" };
	const openaiCounts = { prompt_tokens: 100, completion_tokens: 50 };

	it.each([
		// null says nothing, so the other fields decide.
		[
			"input_tokens_details: null beside Anthropic's cache fields",
			{ input_tokens_details: null, ...counts, ...cache },
			cached,
		],
		[
			"prompt_tokens_details: null beside Anthropic's cache fields",
			{ prompt_tokens_details: null, ...counts, ...cache },
			cached,
		],
		[
			"both null beside Anthropic's cache fields",
			{ input_tokens_details: null, prompt_tokens_details: null, ...counts, ...cache },
			cached,
		],
		[
			"prompt_tokens_details: null beside input_tokens",
			{ prompt_tokens_details: null, ...counts },
			plain,
		],
		["input_tokens_details: null alone", { input_tokens_details: null }, nothing],
		["prompt_tokens_details: null alone", { prompt_tokens_details: null }, nothing],
		// An empty object is still that provider's field.
		[
			"input_tokens_details: {} beside Anthropic's cache fields",
			{ input_tokens_details: {}, ...counts, ...cache },
			plain,
		],
		[
			"prompt_tokens_details: {} beside Anthropic's cache fields",
			{ prompt_tokens_details: {}, ...counts, ...cache },
			nothing,
		],
		["input_tokens_details: {} alone", { input_tokens_details: {} }, nothing],
		["prompt_tokens_details: {} alone", { prompt_tokens_details: {} }, nothing],
		// An OpenAI reply has its token counts beside the details.
		[
			"a Responses reply with null details",
			{ ...counts, total_tokens: 150, input_tokens_details: null, output_tokens_details: null },
			plain,
		],
		[
			"a Responses reply with empty details",
			{ ...counts, total_tokens: 150, input_tokens_details: {}, output_tokens_details: {} },
			plain,
		],
		[
			"a completions reply with null details",
			{
				...openaiCounts,
				total_tokens: 150,
				prompt_tokens_details: null,
				completion_tokens_details: null,
			},
			plain,
		],
		[
			"a completions reply with empty details",
			{
				...openaiCounts,
				total_tokens: 150,
				prompt_tokens_details: {},
				completion_tokens_details: {},
			},
			plain,
		],
	] as Array<[string, Record<string, unknown>, Record<string, unknown>]>)(
		"%s",
		(_name, fields, expected) => {
			for (const usage of bothOrders(Object.entries(fields))) {
				for (const hint of SHAPES) {
					expect(fromProviderResponse({ usage }, hint), `hint ${hint}`).toEqual(expected);
				}
			}
		},
	);
});
