// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Provider tool fees: what a provider charges per use of a tool it runs, on top of the tokens. One tool is priced
 * here, web search. Rates are in usertokens per 1,000 USES (1 usertoken = $0.0001), so $10 per 1,000 searches is
 * 100000, and one search is 100 usertokens.
 *
 * A fee is one more term of the exact sum a call's tokens are added up in (`costFromRates`' `fees`), never a second
 * charge rounded on its own. A record that carries one names `TOOL_FEES_CHARGE_FORMULA` and lists the fee in its
 * root `toolFees`, so the cost can still be recomputed from the record alone.
 *
 * Only a cloud call through an Anthropic client, or through an OpenAI client's Responses API, is charged a fee, and
 * only for a model that is that provider's own (`providerOwnsModel`). A local endpoint is not, and nor is Chat
 * Completions, for which OpenAI publishes no per-search fee.
 */

import type { ToolFee } from "../shared/types.js";
import { canonicalModelId } from "./pricing.js";
import { aggregatedResponses, MAX_AGGREGATED_RESPONSES } from "./usage.js";

/**
 * The `chargeFormula` of a record that carries `toolFees`:
 * `max(1, ceil(sum(counts x rates / 1000) + sum(count x ratePer1k / 1000)))`, one exact sum and one rounding. A record
 * with no fee keeps `CHARGE_FORMULA`, so a reader that knows only that name never recomputes a record it would get
 * wrong.
 */
export const TOOL_FEES_CHARGE_FORMULA = "exact-ceil-1+tool-fees" as const;

/**
 * The most uses of one tool ONE response may plausibly report. A count above it is refused, as a token count above
 * `MAX_PLAUSIBLE_TOKENS_PER_TIER` is: no fee is charged for it and the figure is recorded. It also bounds a hold,
 * since no response can be charged for more.
 */
export const MAX_TOOL_USES_PER_RESPONSE = 10_000;

/** What a request that declares web search with no usable cap of its own reserves: 1,000 usertokens ($0.10). */
export const UNCAPPED_SEARCH_HOLD = 1_000;

/**
 * Web search rates, in usertokens per 1,000 searches. Read 2026-12-28.
 *
 * - Anthropic: $10 per 1,000 searches, for every version of the web search tool; a search that fails is not billed
 *   (platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool, platform.claude.com/docs/en/about-claude/pricing).
 * - OpenAI `web_search`: $10 per 1,000 calls. `web_search_preview`: $10 per 1,000 calls with a reasoning model, $25
 *   with any other (developers.openai.com/api/docs/pricing).
 *
 * Not priced: the fixed block of 8,000 input tokens OpenAI bills per call with `gpt-4o-mini` and `gpt-4.1-mini`
 * through the non-preview tool, and searches made by a Chat Completions search model.
 */
export const WEB_SEARCH_RATES = Object.freeze({
	anthropic: 100_000,
	openai: 100_000,
	openaiPreviewReasoning: 100_000,
	openaiPreview: 250_000,
});

/** The providers whose web search is priced: an Anthropic client, or an OpenAI client's Responses API. */
export type ToolFeeProvider = "anthropic" | "openai";

// A dated version of a tool type is that tool: Anthropic dates as `_YYYYMMDD`, OpenAI as `_YYYY_MM_DD`.
const ANTHROPIC_WEB_SEARCH = /^web_search_\d{8}$/;
const OPENAI_WEB_SEARCH = /^web_search(?:_\d{4}_\d{2}_\d{2})?$/;
const OPENAI_WEB_SEARCH_PREVIEW = /^web_search_preview(?:_\d{4}_\d{2}_\d{2})?$/;

/**
 * What an OpenAI id names: a fine-tune (`ft:<base>:<org>:...`) is its base model, and a dated snapshot is the model
 * it is a snapshot of.
 */
function openaiBaseModel(model: string): string {
	return canonicalModelId(model.startsWith("ft:") ? (model.slice(3).split(":")[0] ?? "") : model);
}

// OpenAI's own ids: `gpt-` (the open-weight `gpt-oss-` models are served by other hosts), the o-series, `chatgpt-`
// and `codex-`, and the `chat-latest` alias.
const OPENAI_OWN = /^(?:gpt-(?!oss-)|o\d|chatgpt-|codex-|chat-latest$)/;
// The OpenAI models that do not reason, a closed set of older families: GPT-3.5, GPT-4 (with 4o, 4.1, 4.5 and
// Turbo), and the chat aliases.
const OPENAI_NOT_REASONING = /^(?:gpt-3\.5|gpt-4|chatgpt-|gpt-.+-chat-latest$|chat-latest$)/;

/**
 * Whether `model` is `provider`'s own model. A fee follows the model's maker: it is the price that maker publishes,
 * so another maker's model reached through the same client shape (and an id a gateway prefixes, such as
 * `openai/gpt-5.4`) is neither held nor charged for searches. The host is not looked at, as it is not for tokens.
 */
export function providerOwnsModel(provider: ToolFeeProvider, model: string): boolean {
	if (typeof model !== "string") return false;
	return provider === "anthropic"
		? canonicalModelId(model).startsWith("claude-")
		: OPENAI_OWN.test(openaiBaseModel(model));
}

/**
 * The provider whose web search fee applies to `model`, read from the id alone: the model's maker, or `undefined` for
 * an id that is neither's own. For a caller with no client to tell the provider from (the headless controller).
 */
export function webSearchProviderOf(model: string): ToolFeeProvider | undefined {
	if (providerOwnsModel("anthropic", model)) return "anthropic";
	return providerOwnsModel("openai", model) ? "openai" : undefined;
}

/**
 * The rate of `web_search_preview` for `model`, the dearest a search by that model can cost: $25 per 1,000 for the
 * models that do not reason, $10 for every other of OpenAI's own, an id this file has not seen included.
 */
function previewRate(model: string): number {
	return OPENAI_NOT_REASONING.test(openaiBaseModel(model))
		? WEB_SEARCH_RATES.openaiPreview
		: WEB_SEARCH_RATES.openaiPreviewReasoning;
}

/**
 * The rate one search costs through a tool of type `toolType`, or `undefined` when that type is not a web search
 * tool of `provider`.
 */
export function webSearchToolRate(
	provider: ToolFeeProvider,
	toolType: unknown,
	model: string,
): number | undefined {
	if (typeof toolType !== "string") return undefined;
	if (provider === "anthropic") {
		return ANTHROPIC_WEB_SEARCH.test(toolType) ? WEB_SEARCH_RATES.anthropic : undefined;
	}
	if (OPENAI_WEB_SEARCH.test(toolType)) return WEB_SEARCH_RATES.openai;
	if (OPENAI_WEB_SEARCH_PREVIEW.test(toolType)) return previewRate(model);
	return undefined;
}

/** What a request's web search tools mean for the call: fixed when the call is authorized. */
export interface WebSearchPlan {
	/**
	 * The request declares a web search tool, so the rate is fixed here. For a request that is read, only then is
	 * anything reserved. A caller that states a search without naming its tool (`planStatedWebSearch`) reserves at
	 * the dearest rate and declares none: the tool its response lists sets the rate (`webSearchSettleRate`).
	 */
	readonly declared: boolean;
	/** Whole usertokens the hold reserves for searches, on top of the tokens. 0 when no search is declared or stated. */
	readonly hold: number;
	/** The rate each search the response reports is charged at. */
	readonly ratePer1k: number;
}

/**
 * The most searches a count that sums `responses` provider responses can be charged (default 1): the bound holds per
 * response, so it scales by the rule the token ceilings scale by (`aggregatedResponses`). A `responses` that cannot be
 * used is one response.
 */
export function toolUseCeiling(responses?: unknown): number {
	return MAX_TOOL_USES_PER_RESPONSE * aggregatedResponses(responses);
}

/** A cap a request states on its own searches: a whole number of at least 1, held as no more than `most`. */
function usableCap(value: unknown, most: number): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined;
	return Math.min(value, most);
}

/**
 * Read a request's web search tools, from the serialized body that is sent.
 *
 * The hold: Anthropic caps each tool (`max_uses`), so each declared tool reserves its cap x the rate, or
 * `UNCAPPED_SEARCH_HOLD` when it states no usable cap. OpenAI caps all built-in tool calls together
 * (`max_tool_calls`), so the request reserves that cap x the rate, or `UNCAPPED_SEARCH_HOLD` once. Either way the
 * hold is never more than `MAX_TOOL_USES_PER_RESPONSE` searches' worth, the most one response can be charged.
 *
 * The rate: the dearest among the declared tools. A request that declares none (a response can still report searches,
 * from tools a stored prompt carries) reserves nothing, so it holds exactly what it held before fees; its rate here
 * is the dearest a search by this model can cost, and `webSearchSettleRate` lowers it to the rate of the tool the
 * response lists when it lists one.
 */
export function planWebSearch(
	provider: ToolFeeProvider,
	model: string,
	request: Record<string, unknown>,
): WebSearchPlan {
	return planSearches(provider, model, request, MAX_TOOL_USES_PER_RESPONSE);
}

/** `planWebSearch`, with the most searches the hold may reserve: one response's for a request that is read. */
function planSearches(
	provider: ToolFeeProvider,
	model: string,
	request: Record<string, unknown>,
	mostSearches: number,
): WebSearchPlan {
	const tools = Array.isArray(request.tools) ? request.tools : [];
	let declaredRate: number | undefined;
	let perToolHold = 0;
	for (const tool of tools) {
		if (tool === null || typeof tool !== "object") continue;
		const rate = webSearchToolRate(provider, (tool as Record<string, unknown>).type, model);
		if (rate === undefined) continue;
		declaredRate = Math.max(declaredRate ?? 0, rate);
		const cap = usableCap((tool as Record<string, unknown>).max_uses, mostSearches);
		perToolHold += cap === undefined ? UNCAPPED_SEARCH_HOLD : (cap * rate) / 1000;
	}
	if (declaredRate === undefined) {
		const dearest = provider === "anthropic" ? WEB_SEARCH_RATES.anthropic : previewRate(model);
		return { declared: false, hold: 0, ratePer1k: dearest };
	}
	const most = (mostSearches * declaredRate) / 1000;
	if (provider === "anthropic") {
		return { declared: true, hold: Math.min(perToolHold, most), ratePer1k: declaredRate };
	}
	const cap = usableCap(request.max_tool_calls, mostSearches);
	return {
		declared: true,
		hold: cap === undefined ? UNCAPPED_SEARCH_HOLD : (cap * declaredRate) / 1000,
		ratePer1k: declaredRate,
	};
}

// Any dated version of Anthropic's tool: they are one tool at one rate.
const ANTHROPIC_WEB_SEARCH_TOOL = "web_search_20250305";

/**
 * The plan of a call whose caller STATES its request's web search tool, in place of the request (the headless
 * controller's `webSearch`): `tool` is OpenAI's tool type and `maxSearches` the request's own cap. It is
 * `planWebSearch` of a request that declares that one tool with that cap, so the hold and the rate follow the same
 * rule as a request `trust()` reads. An OpenAI call that names neither tool is held at the dearest, the preview
 * tool; Anthropic has one tool. `undefined` or `null` states no tool: the plan of a request that declares none.
 *
 * The rate is fixed here (`declared`) only when it is known here: the caller named its OpenAI tool, or the model is
 * Anthropic's, which has one tool at one rate. A call that names none leaves it to the tool its response lists, as
 * a request that declares none does.
 *
 * An authorize does not say how many responses its settle will sum, so the stated cap is held as stated, up to the most
 * any settle can be charged (`toolUseCeiling` of the most responses one may sum): a caller that settles a window of
 * responses states their sum, and the hold covers its whole fee.
 */
export function planStatedWebSearch(
	provider: ToolFeeProvider,
	model: string,
	stated: { readonly tool?: unknown; readonly maxSearches?: unknown } | null | undefined,
): WebSearchPlan {
	const most = toolUseCeiling(MAX_AGGREGATED_RESPONSES);
	if (stated == null) {
		return { ...planSearches(provider, model, {}, most), declared: provider === "anthropic" };
	}
	// Each field is read once: the caller's object is not trusted to answer the same twice.
	const { tool, maxSearches } = stated;
	const type =
		provider === "anthropic"
			? ANTHROPIC_WEB_SEARCH_TOOL
			: tool === "web_search"
				? "web_search"
				: "web_search_preview";
	const plan = planSearches(
		provider,
		model,
		{ tools: [{ type, max_uses: maxSearches }], max_tool_calls: maxSearches },
		most,
	);
	return {
		...plan,
		declared: provider === "anthropic" || tool === "web_search" || tool === "web_search_preview",
	};
}

/** What one response says about the web searches it made. */
export interface WebSearchReading {
	/**
	 * Billable searches: a whole number from 0 to `MAX_TOOL_USES_PER_RESPONSE`, or to `toolUseCeiling` of the responses
	 * a stated count sums. 0 when the figure was refused.
	 */
	readonly count: number;
	/** `"provider"`: the provider's own count. `"counted"`: the response's completed search items, counted here. */
	readonly source: "provider" | "counted";
	/**
	 * Present only when the figure could not be used as a count: the figure as a finite number >= 0, for the record.
	 * No fee is charged for a refused reading.
	 */
	readonly refused?: number;
	/**
	 * OpenAI only, present when the response lists a web search tool among its own `tools` (a response repeats the
	 * tools it ran with): the dearest of them.
	 */
	readonly listed?: "web_search" | "web_search_preview";
}

/**
 * The rate a call's searches settle at. A request that declares its search tools settles at their rate, fixed when
 * it was authorized. One that declares none settles at the rate of the dearest search tool the response lists, and
 * at the dearest rate for its model when the response lists none.
 */
export function webSearchSettleRate(
	plan: WebSearchPlan,
	read: WebSearchReading | undefined,
): number {
	return !plan.declared && read?.listed === "web_search" ? WEB_SEARCH_RATES.openai : plan.ratePer1k;
}

/** One figure as a reading: a whole number in bounds is the count; anything else is refused. */
function reading(
	raw: unknown,
	source: WebSearchReading["source"],
	ceiling = MAX_TOOL_USES_PER_RESPONSE,
): WebSearchReading {
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= ceiling) {
		// `+ 0` turns a reported -0 into 0.
		return { count: raw + 0, source };
	}
	// The figure recorded is always a finite number >= 0, so the chain can hold it: a finite one as stated, positive
	// Infinity as the largest number there is, and 0 for anything that states no figure at all.
	const figure =
		typeof raw === "number" && Number.isFinite(raw) && raw >= 0
			? raw
			: raw === Number.POSITIVE_INFINITY
				? Number.MAX_VALUE
				: 0;
	return { count: 0, source, refused: figure };
}

/**
 * A count a caller STATES, as a reading (the headless controller's `webSearches`): held to the same rule as a count
 * read from a response. `undefined` or `null` states none. A `source` other than `"counted"` is the provider's.
 * `responses` is how many provider responses the count sums (the settle's own `responses`): the bound is
 * `toolUseCeiling(responses)`, one response's unless the settle says it sums more. `listed` is the OpenAI web search
 * tool the caller says the response lists (the dearest, when it lists both): the reading's `listed`, as when the
 * response is read. Any other value states none.
 */
export function statedWebSearches(
	count: unknown,
	source?: unknown,
	responses?: unknown,
	listed?: unknown,
): WebSearchReading | undefined {
	if (count == null) return undefined;
	const read = reading(
		count,
		source === "counted" ? "counted" : "provider",
		toolUseCeiling(responses),
	);
	return listed === "web_search" || listed === "web_search_preview" ? { ...read, listed } : read;
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** The dearest web search tool in an OpenAI response's own `tools`: the preview tool never costs less. */
function listedSearchTool(tools: unknown): WebSearchReading["listed"] {
	let listed: WebSearchReading["listed"];
	for (const tool of Array.isArray(tools) ? tools : []) {
		const type = asObject(tool)?.type;
		if (typeof type !== "string") continue;
		if (OPENAI_WEB_SEARCH_PREVIEW.test(type)) return "web_search_preview";
		if (OPENAI_WEB_SEARCH.test(type)) listed = "web_search";
	}
	return listed;
}

/** An OpenAI reading with the search tool its response lists, when it lists one. */
function listing(read: WebSearchReading, tools: unknown): WebSearchReading {
	const listed = listedSearchTool(tools);
	return listed === undefined ? read : { ...read, listed };
}

/**
 * Read the web searches a provider response reports, or `undefined` when it says nothing about them.
 *
 * - Anthropic: `usage.server_tool_use.web_search_requests`, on a Message or on a stream's `message_delta`.
 * - OpenAI Responses: `tool_usage.web_search.num_requests`, which counts billable searches. A response without it is
 *   counted instead: its `web_search_call` output items with status `completed` and an action of type `search`.
 *   Opening a page, finding text in one, and a search that did not complete are not searches that are billed.
 *
 * Never throws: a response that cannot be read is a refused reading.
 */
export function readWebSearches(
	provider: ToolFeeProvider,
	response: unknown,
): WebSearchReading | undefined {
	try {
		const r = asObject(response);
		if (r === undefined) return undefined;
		if (provider === "anthropic") {
			const reported = asObject(asObject(r.usage)?.server_tool_use)?.web_search_requests;
			return reported == null ? undefined : reading(reported, "provider");
		}
		const reported = asObject(asObject(r.tool_usage)?.web_search)?.num_requests;
		if (reported != null) return listing(reading(reported, "provider"), r.tools);
		if (!Array.isArray(r.output)) return undefined;
		let counted = 0;
		for (const item of r.output) {
			const call = asObject(item);
			if (
				call?.type === "web_search_call" &&
				call.status === "completed" &&
				asObject(call.action)?.type === "search"
			) {
				counted++;
			}
		}
		return listing(reading(counted, "counted"), r.tools);
	} catch {
		return { count: 0, source: "provider", refused: 0 };
	}
}

/**
 * Read the web searches one stream event reports, or `undefined` for an event that reports none: Anthropic's
 * `message_start` (on its message) and `message_delta`, and the terminal events of an OpenAI Responses stream (on
 * their response). Any other client kind reports none.
 */
export function readStreamWebSearches(kind: string, event: unknown): WebSearchReading | undefined {
	const e = asObject(event);
	if (e === undefined) return undefined;
	try {
		if (kind === "anthropic") {
			if (e.type === "message_delta") return readWebSearches("anthropic", e);
			if (e.type === "message_start") return readWebSearches("anthropic", e.message);
			return undefined;
		}
		if (
			kind === "openai" &&
			(e.type === "response.completed" ||
				e.type === "response.incomplete" ||
				e.type === "response.failed")
		) {
			return readWebSearches("openai", e.response);
		}
		return undefined;
	} catch {
		return { count: 0, source: "provider", refused: 0 };
	}
}

/**
 * The one reading a call settles with, of two it saw. A provider's count in a stream is cumulative, and the final
 * message repeats it, so the larger of two stands and nothing is ever added. A refused reading stays refused.
 */
export function largerWebSearchReading(
	a: WebSearchReading | undefined,
	b: WebSearchReading | undefined,
): WebSearchReading | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	if (a.refused !== undefined && b.refused !== undefined) return b.refused > a.refused ? b : a;
	if (a.refused !== undefined) return a;
	if (b.refused !== undefined) return b;
	return b.count > a.count ? b : a;
}

/**
 * The `toolFees` record for a reading, or `undefined` when no fee is charged: no reading, a refused one, a count of
 * zero or a rate of zero. Frozen, so the record a cost was computed from cannot change after it.
 */
export function webSearchFees(
	read: WebSearchReading | undefined,
	ratePer1k: number,
): readonly ToolFee[] | undefined {
	if (read === undefined || read.refused !== undefined || read.count < 1 || !(ratePer1k > 0)) {
		return undefined;
	}
	return Object.freeze([
		Object.freeze({ tool: "web_search", count: read.count, ratePer1k, source: read.source }),
	]);
}

/**
 * What a `usage_implausible` chain event records for a refused web search count: the figure, the bound, and that no
 * fee was charged for it. `undefined` when the reading was not refused. The call's tokens are priced as usual.
 * A count that was held to the bound of several responses (`responses`, as `statedWebSearches` took it) states that
 * bound too, as `ceilingToolUses`; the record of one response is what it always was.
 */
export function refusedToolUseData(
	read: WebSearchReading | undefined,
	responses?: unknown,
): Record<string, unknown> | undefined {
	if (read?.refused === undefined) return undefined;
	const ceiling = toolUseCeiling(responses);
	return {
		toolUses: { web_search: read.refused },
		ceilingToolUsesPerResponse: MAX_TOOL_USES_PER_RESPONSE,
		...(ceiling > MAX_TOOL_USES_PER_RESPONSE ? { ceilingToolUses: ceiling } : {}),
		toolFee: "none",
	};
}

/**
 * The `data` of a call's `usage_implausible` event with a refused web search count in it: the token report's data when
 * there is one (unchanged when the count was not refused), else the call's model and transfer id, and beside either
 * the refused figure.
 */
export function withRefusedToolUse(
	implausible: Record<string, unknown> | undefined,
	read: WebSearchReading | undefined,
	fields: { model: string; transferId: string; responses?: unknown },
): Record<string, unknown> | undefined {
	const refused = refusedToolUseData(read, fields.responses);
	if (refused === undefined) return implausible;
	const { model, transferId } = fields;
	return { ...(implausible ?? { model, transferId }), ...refused };
}
