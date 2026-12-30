// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Pricing table for the LLM models the SDK prices natively.
 * All rates are in usertokens per 1,000 LLM tokens.
 * 1 usertoken = $0.0001 (one basis point of a cent).
 *
 * Canonical pricing source for supported LLM models.
 */

import type {
	AppliedRates,
	CacheWrite1h,
	CostBasis,
	EndpointClass,
	RateSource,
	TrustConfig,
} from "../shared/types.js";
import {
	type ChargeTerm,
	ceilCharge,
	type ExactSum,
	exactSum,
	exactSumAsNumber,
	pricedRate,
} from "./exact.js";

export interface ModelRates {
	inputPer1k: number;
	outputPer1k: number;
	/**
	 * Rate for cached-prompt READ tokens (cache hits).
	 *
	 * OPTIONAL, and absence is meaningful: an entry omits this field when the
	 * provider publishes no cache-read rate. Absent does NOT mean free —
	 * `costFromRates` resolves it to `inputPer1k` (the D1 money invariant).
	 * Never set this to 0 to mean "unknown"; omit the field instead.
	 *
	 * `| undefined` is explicit because the repo runs `exactOptionalPropertyTypes`
	 * and this type also receives Zod-parsed config rates (`RateSchema`), whose
	 * inference for an optional field is `number | undefined`. An explicit
	 * `undefined` is treated exactly like absence by `effectiveCacheRate`, so the
	 * D1 invariant holds for both shapes; omitting the key is still the form to
	 * write by hand.
	 */
	cacheReadPer1k?: number | undefined;
	/**
	 * Rate for cache-WRITE tokens (cache creation).
	 *
	 * Same absence semantics as `cacheReadPer1k`: omitted means "unpublished",
	 * and `costFromRates` prices those tokens at `inputPer1k`.
	 */
	cacheWritePer1k?: number | undefined;
	/**
	 * Rate for 1-HOUR cache-write tokens (Anthropic's `ephemeral_1h` TTL, 2x base
	 * input), a SUBSET of the cache-write tokens priced by `cacheWritePer1k`, which
	 * stays the 5-minute rate. Every Anthropic row carries it explicitly. Absent
	 * means unpublished, not free and not the 5-minute rate: `effectiveCacheWrite1hRate`
	 * resolves it to the dearer of the 5-minute rate and 2x `inputPer1k`.
	 */
	cacheWrite1hPer1k?: number | undefined;
	/**
	 * A per-REQUEST price tier by prompt length. A request whose prompt is longer than
	 * `thresholdTokens` pays `rates` for EVERY category (input, output, cache read and
	 * both cache writes); a request at or under the threshold pays this row's own rates.
	 * "Prompt" means all input tokens of the request: fresh input, cache reads and cache
	 * writes (the 1-hour writes are a subset of the cache writes, counted once). Output
	 * never counts toward it. The tier is decided per request, by `promptTierRates`, inside
	 * the one cost function, so every estimate, hold, settle and stream prices it the same
	 * way. Table rows only: operator `customRates` (and local-model rates) are priced flat,
	 * and a `longPrompt` on one is dropped at lookup (`flatRow`).
	 */
	longPrompt?: LongPromptTier | undefined;
}

/** The higher price tier of a {@link ModelRates} row, for prompts over `thresholdTokens`. */
export interface LongPromptTier {
	thresholdTokens: number;
	rates: Omit<ModelRates, "longPrompt">;
}

/**
 * Pricing table for the models supported by the SDK.
 * Key: model identifier as sent by the client.
 *
 * All four tiers were re-derived from the providers' published pricing pages on
 * the PRICING_TABLE_VERSION date below, converted at 1 usertoken = $0.0001
 * (so $/MTok x 10 = the per-1k usertoken rate).
 *
 * A cache field is OMITTED wherever the provider publishes no rate for that
 * tier. Omission routes those tokens through the D1 fallback in costFromRates
 * (priced at inputPer1k — conservative overstatement). Never invent a discount
 * to fill a gap: understatement is the dangerous direction, because budgets then
 * deplete slower than the invoice and every scarcity number reads falsely high.
 */
export const PRICING_TABLE: Record<string, ModelRates> = {
	// ── Anthropic ──
	// Every row below was re-derived on 2026-10-07 (the 1-hour write column re-read raw on
	// 2026-10-08, all 20 models; every row re-read raw again on 2026-10-11 for Haiku 5.5's
	// per-request tier, which is why the table version is 2026-10-11) from Anthropic's published
	// model-pricing table (platform.claude.com/docs/en/about-claude/pricing),
	// $/MTok x 10 = usertokens per 1k. Published multipliers: 5-minute cache write
	// 1.25x base input; cache read 0.1x base input EXCEPT 0.05x on Opus and
	// Sonnet 5.5 and 5.6, and 0.025x on Fable 5.2, Mythos 5.2, Fable 5.1 and Mythos 5.1 (page footnotes
	// 1 and 2).
	// (The 1-hour write is 2x; collapsing per-TTL pricing to the 5m rate is a
	// documented approximation — operators with 1h-heavy workloads override via
	// customRates.)
	//
	// Every id is an EXACT key. There is no prefix matching (#143): `claude-sonnet-5-5`
	// is a different, separately priced model from `claude-sonnet-5`. A dated
	// snapshot (`<key>-YYYYMMDD`) resolves to its base key via canonicalModelId.
	"claude-sonnet-4-6": {
		inputPer1k: 30,
		outputPer1k: 150,
		cacheReadPer1k: 3,
		cacheWritePer1k: 37.5,
		cacheWrite1hPer1k: 60,
	},
	"claude-sonnet-4-5": {
		inputPer1k: 30,
		outputPer1k: 150,
		cacheReadPer1k: 3,
		cacheWritePer1k: 37.5,
		cacheWrite1hPer1k: 60,
	},
	// Retired on the first-party API (still served on Bedrock and Google Cloud).
	"claude-sonnet-4": {
		inputPer1k: 30,
		outputPer1k: 150,
		cacheReadPer1k: 3,
		cacheWritePer1k: 37.5,
		cacheWrite1hPer1k: 60,
	},
	"claude-haiku-4-5": {
		inputPer1k: 10,
		outputPer1k: 50,
		cacheReadPer1k: 1,
		cacheWritePer1k: 12.5,
		cacheWrite1hPer1k: 20,
	},
	// Retired on the first-party API. Published id is `claude-3-5-haiku-<date>`.
	"claude-3-5-haiku": {
		inputPer1k: 8,
		outputPer1k: 40,
		cacheReadPer1k: 0.8,
		cacheWritePer1k: 10,
		cacheWrite1hPer1k: 16,
	},
	// Haiku 5.5 is priced BY PROMPT LENGTH, per request (re-read 2026-10-11): up to
	// 100,000 prompt tokens $0.10 in / $0.50 out / $0.01 hit / $0.125 5m write / $0.20
	// 1h write; over 100,000, $0.50 / $2.50 / $0.05 / $0.625 / $1. "A request's prompt
	// length counts all of its input tokens, including cache reads and cache writes",
	// and exactly 100,000 is the lower tier. (Until 2026-10-11 this row held only the
	// higher tier and overstated every prompt of up to 100,000 tokens by 5x.)
	"claude-haiku-5-5": {
		inputPer1k: 1,
		outputPer1k: 5,
		cacheReadPer1k: 0.1,
		cacheWritePer1k: 1.25,
		cacheWrite1hPer1k: 2,
		longPrompt: {
			thresholdTokens: 100_000,
			rates: {
				inputPer1k: 5,
				outputPer1k: 25,
				cacheReadPer1k: 0.5,
				cacheWritePer1k: 6.25,
				cacheWrite1hPer1k: 10,
			},
		},
	},
	"claude-opus-4-6": {
		inputPer1k: 50,
		outputPer1k: 250,
		cacheReadPer1k: 5,
		cacheWritePer1k: 62.5,
		cacheWrite1hPer1k: 100,
	},
	"claude-opus-4-7": {
		inputPer1k: 50,
		outputPer1k: 250,
		cacheReadPer1k: 5,
		cacheWritePer1k: 62.5,
		cacheWrite1hPer1k: 100,
	},
	"claude-opus-4-5": {
		inputPer1k: 50,
		outputPer1k: 250,
		cacheReadPer1k: 5,
		cacheWritePer1k: 62.5,
		cacheWrite1hPer1k: 100,
	},
	// Retired on the first-party API: $15 in / $75 out / $1.50 hit / $18.75 write.
	"claude-opus-4-1": {
		inputPer1k: 150,
		outputPer1k: 750,
		cacheReadPer1k: 15,
		cacheWritePer1k: 187.5,
		cacheWrite1hPer1k: 300,
	},
	"claude-opus-4": {
		inputPer1k: 150,
		outputPer1k: 750,
		cacheReadPer1k: 15,
		cacheWritePer1k: 187.5,
		cacheWrite1hPer1k: 300,
	},
	// $10 in / $50 out / $1 hit / $12.50 5m write.
	"claude-fable-5": {
		inputPer1k: 100,
		outputPer1k: 500,
		cacheReadPer1k: 10,
		cacheWritePer1k: 125,
		cacheWrite1hPer1k: 200,
	},
	// $10 / $50 / $0.25 hit (0.025x) / $12.50 5m write.
	"claude-fable-5-1": {
		inputPer1k: 100,
		outputPer1k: 500,
		cacheReadPer1k: 2.5,
		cacheWritePer1k: 125,
		cacheWrite1hPer1k: 200,
	},
	// $8 in / $40 out / $0.20 hit (0.025x) / $10 5m write / $16 1h write, read from the page
	// on 2026-11-10. Until then the id had no row and was priced at the fallback rate.
	"claude-fable-5-2": {
		inputPer1k: 80,
		outputPer1k: 400,
		cacheReadPer1k: 2,
		cacheWritePer1k: 100,
		cacheWrite1hPer1k: 160,
	},
	// Deprecated 2026-06-09 (retirement date "to be announced") but still callable by
	// Project Glasswing participants, so it needs its own row or it falls to the
	// fallback. $25 in / $125 out per MTok: https://www.anthropic.com/project/glasswing
	// ("available to participants of Project Glasswing at $25/$125 per million
	// input/output tokens"); status: platform.claude.com/docs/en/about-claude/model-deprecations;
	// both retrieved 2026-10-07. The pricing page has no row for it, so its cache tiers
	// are the page's published multipliers for models without an exception ("All
	// other models use the standard 0.1x multiplier"; 5m write 1.25x, 1h write 2x):
	// read 25, 5m write 312.5.
	"claude-mythos-preview": {
		inputPer1k: 250,
		outputPer1k: 1250,
		cacheReadPer1k: 25,
		cacheWritePer1k: 312.5,
		cacheWrite1hPer1k: 500,
	},
	// Limited availability; same rates as Fable 5 / Fable 5.1 / Fable 5.2.
	"claude-mythos-5": {
		inputPer1k: 100,
		outputPer1k: 500,
		cacheReadPer1k: 10,
		cacheWritePer1k: 125,
		cacheWrite1hPer1k: 200,
	},
	"claude-mythos-5-1": {
		inputPer1k: 100,
		outputPer1k: 500,
		cacheReadPer1k: 2.5,
		cacheWritePer1k: 125,
		cacheWrite1hPer1k: 200,
	},
	"claude-mythos-5-2": {
		inputPer1k: 80,
		outputPer1k: 400,
		cacheReadPer1k: 2,
		cacheWritePer1k: 100,
		cacheWrite1hPer1k: 160,
	},
	// $5 in / $25 out / $0.50 hit / $6.25 5m write. These are the STANDARD-speed
	// rates; fast mode ($10 in / $50 out) is a request `speed` tier this per-model
	// table does not price.
	"claude-opus-5": {
		inputPer1k: 50,
		outputPer1k: 250,
		cacheReadPer1k: 5,
		cacheWritePer1k: 62.5,
		cacheWrite1hPer1k: 100,
	},
	// $4 in / $20 out / $0.20 hit (0.05x, NOT 0.1x) / $5 5m write / $8 1h write. Read 2026-12-28.
	"claude-opus-5-6": {
		inputPer1k: 40,
		outputPer1k: 200,
		cacheReadPer1k: 2,
		cacheWritePer1k: 50,
		cacheWrite1hPer1k: 80,
	},
	// $4 in / $20 out / $0.20 hit (0.05x) / $5 5m write. Standard speed; fast mode
	// ($8 / $40) is not priced here.
	"claude-opus-5-5": {
		inputPer1k: 40,
		outputPer1k: 200,
		cacheReadPer1k: 2,
		cacheWritePer1k: 50,
		cacheWrite1hPer1k: 80,
	},
	// $2 in / $10 out / $0.20 hit / $2.50 5m write. Page footnote 3: the $2/$10
	// introductory price is now the STANDARD price and the scheduled 2026-09-01
	// increase to $3/$15 will not occur. (This row held $3/$15 from 2026-08-10 to
	// 2026-10-07 and overstated every Sonnet 5 call by 50%.)
	"claude-sonnet-5": {
		inputPer1k: 20,
		outputPer1k: 100,
		cacheReadPer1k: 2,
		cacheWritePer1k: 25,
		cacheWrite1hPer1k: 40,
	},
	// $2 in / $10 out / $0.10 hit (0.05x, NOT 0.1x) / $2.50 5m write / $4 1h write. Read 2026-12-28.
	"claude-sonnet-5-6": {
		inputPer1k: 20,
		outputPer1k: 100,
		cacheReadPer1k: 1,
		cacheWritePer1k: 25,
		cacheWrite1hPer1k: 40,
	},
	// $2 in / $10 out / $0.10 hit (0.05x, NOT 0.1x) / $2.50 5m write.
	"claude-sonnet-5-5": {
		inputPer1k: 20,
		outputPer1k: 100,
		cacheReadPer1k: 1,
		cacheWritePer1k: 25,
		cacheWrite1hPer1k: 40,
	},
	"claude-opus-4-8": {
		inputPer1k: 50,
		outputPer1k: 250,
		cacheReadPer1k: 5,
		cacheWritePer1k: 62.5,
		cacheWrite1hPer1k: 100,
	},

	// ── OpenAI ──
	// Cached-input reads are published per model and the discount varies WITHIN
	// the family: gpt-5.4 reads at 0.1x, o3/o4-mini at 0.25x, the 4o family at
	// 0.5x. None of the entries below publish a separate cache-WRITE rate —
	// every one predates gpt-5.6 — so cacheWritePer1k is omitted and the D1
	// fallback (price at inputPer1k) reproduces the published behaviour
	// exactly. This is a claim about THIS table, not about OpenAI generally:
	// OpenAI's prompt-caching guide documents `cache_write_tokens`, billed at
	// 1.25x the uncached input rate, for gpt-5.6 and later model families. Any
	// gpt-5.6+ entry added here MUST carry an explicit cacheWritePer1k, or its
	// writes will silently misprice at the (now wrong) inputPer1k fallback.
	"gpt-4o": { inputPer1k: 25, outputPer1k: 100, cacheReadPer1k: 12.5 },
	// A dated snapshot priced differently from its alias, so it needs its OWN exact
	// row (an exact id is looked up before any date is stripped). $5 in / $15 out
	// per MTok, no cached-input price published (omitted: it prices at inputPer1k,
	// D1). Source: developers.openai.com/api/docs/pricing, retrieved 2026-10-07.
	"gpt-4o-2024-05-13": { inputPer1k: 50, outputPer1k: 150 },
	"gpt-4o-mini": { inputPer1k: 1.5, outputPer1k: 6, cacheReadPer1k: 0.75 },
	"gpt-5.4": { inputPer1k: 25, outputPer1k: 150, cacheReadPer1k: 2.5 },
	o3: { inputPer1k: 20, outputPer1k: 80, cacheReadPer1k: 5 },
	// Base was 5.5/22 before the 2026-08-08 audit — exactly half the published
	// standard rate. Corrected upward; understatement is the dangerous direction.
	"o4-mini": { inputPer1k: 11, outputPer1k: 44, cacheReadPer1k: 2.75 },
	// Retrieved 2026-12-20 from OpenAI's published model page
	// (developers.openai.com/api/docs/models/gpt-5.6-sol), which lists per 1M tokens
	// input $5.00, cached input $0.50, cache writes $6.25 and output $30.00, and from
	// the Standard table at developers.openai.com/api/docs/pricing (the same four
	// figures); the explicit cache-WRITE rate is the reason the comment above demands
	// one (1.25x uncached input, the 30-minute lifetime). Neither page carries
	// promotional wording for this model now. From 2026-10-28 to 2026-12-20 this row
	// held the promotional $4 / $20 / $0.40 / $5.00 price, whose page said "available
	// at least through November 21, 2026"; with the promotion over, those figures
	// metered a call 20% low on input and 33% low on output. Before 2026-10-28 the row
	// held this same $5 / $30 / $0.50 / $6.25 price. Rates are the standard short-context tier;
	// the >272k long-context uplift (2x in / 1.5x out) is a documented approximation
	// this per-token model does not carry, and so is the 12-hour write tier (2.5x input).
	"gpt-5.6-sol": { inputPer1k: 50, outputPer1k: 300, cacheReadPer1k: 5, cacheWritePer1k: 62.5 },
	// OpenAI, read 2026-10-28 from the Standard table of OpenAI's pricing page
	// (developers.openai.com/api/docs/pricing, its `.md` form). Rates are usertokens per 1,000 LLM
	// tokens (published $ per 1M tokens x 10); the cached-input rate is the
	// table's cached-input column. gpt-5.1 and gpt-5.2 are the Standard rates, not the Batch rates (half).
	"gpt-4.1": { inputPer1k: 20, outputPer1k: 80, cacheReadPer1k: 5 },
	"gpt-4.1-mini": { inputPer1k: 4, outputPer1k: 16, cacheReadPer1k: 1 },
	"gpt-5.1": { inputPer1k: 12.5, outputPer1k: 100, cacheReadPer1k: 1.25 },
	"gpt-5.2": { inputPer1k: 17.5, outputPer1k: 140, cacheReadPer1k: 1.75 },
	// OpenAI model page (developers.openai.com/api/docs/models/gpt-5.5), read 2026-08-22: $5 in / $0.50 cached / $30 out per 1M
	// tokens. The page also publishes a long-context (>272K input) surcharge, which this per-token table does not carry.
	"gpt-5.5": { inputPer1k: 50, outputPer1k: 300, cacheReadPer1k: 5 },
	// The other three gpt-5.6 models (gpt-5.6-sol is above): OpenAI's pricing page, Standard tier, short
	// context (developers.openai.com/api/docs/pricing, read 2026-08-21). The cache-write rate is the table's
	// 30-minute cache-write column, read 2026-11-01 (1.25x the uncached input rate). Not modeled: the long-context
	// (>272K input) rates and the 12-hour cache write.
	"gpt-5.6-terra": { inputPer1k: 20, outputPer1k: 120, cacheReadPer1k: 2, cacheWritePer1k: 25 },
	"gpt-5.6-luna": { inputPer1k: 2, outputPer1k: 12, cacheReadPer1k: 0.2, cacheWritePer1k: 2.5 },
	"gpt-5.6-cyber": {
		inputPer1k: 125,
		outputPer1k: 750,
		cacheReadPer1k: 12.5,
		cacheWritePer1k: 156.25,
	},
	// More OpenAI ids. Each rate was read on 2026-11-04 from OpenAI's own pages: the pricing page's Standard
	// tables, short-context columns (developers.openai.com/api/docs/pricing), or the model's own page
	// (developers.openai.com/api/docs/models/<id>); the comment on each row says which. A `-` in the cached-input
	// column means none is published: the field is omitted, and cached tokens price at the input rate. Not
	// modeled: the long-context (>272K input) columns, Batch / Flex / Fast tiers, audio and image tokens, and the
	// 12-hour cache write.
	"chat-latest": { inputPer1k: 50, outputPer1k: 300, cacheReadPer1k: 5 }, // model page
	"gpt-5.3-codex": { inputPer1k: 17.5, outputPer1k: 140, cacheReadPer1k: 1.75 }, // model page
	"gpt-5.4-mini": { inputPer1k: 7.5, outputPer1k: 45, cacheReadPer1k: 0.75 }, // pricing page
	"gpt-5.4-nano": { inputPer1k: 2, outputPer1k: 12.5, cacheReadPer1k: 0.2 }, // pricing page
	"gpt-6-astra": { inputPer1k: 100, outputPer1k: 500, cacheReadPer1k: 10, cacheWritePer1k: 125 }, // pricing page
	"gpt-6-luna": { inputPer1k: 1, outputPer1k: 5, cacheReadPer1k: 0.1, cacheWritePer1k: 1.25 }, // pricing page
	"gpt-6-sol": { inputPer1k: 20, outputPer1k: 100, cacheReadPer1k: 2, cacheWritePer1k: 25 }, // pricing page
	"gpt-6.1-sol": { inputPer1k: 20, outputPer1k: 100, cacheReadPer1k: 1, cacheWritePer1k: 25 }, // pricing page
	"gpt-6.1-terra": { inputPer1k: 10, outputPer1k: 50, cacheReadPer1k: 0.5, cacheWritePer1k: 12.5 }, // pricing page
	// gpt-6.2-astra: the pricing page's Standard table, short-context columns, read 2026-11-25; the model page
	// (developers.openai.com/api/docs/models/gpt-6.2-astra) agrees: input $8, cached input $0.4, cache writes $10,
	// output $40. Requests over 272K input tokens cost double on input and cache and 1.5x on output; this table has
	// no per-request tier, so they price at these rates.
	"gpt-6.2-astra": { inputPer1k: 80, outputPer1k: 400, cacheReadPer1k: 4, cacheWritePer1k: 100 },
	// gpt-6.3-astra: the pricing page's Standard table, short-context columns, read 2026-12-15: per 1M tokens, input $8,
	// output $40, cached input $0.40, 30-minute cache write $10; the model page agrees. Not modeled: the long-context columns,
	// the 12-hour write, Batch / Fast.
	"gpt-6.3-astra": { inputPer1k: 80, outputPer1k: 400, cacheReadPer1k: 4, cacheWritePer1k: 100 },
	// gpt-6.2-sol: the pricing page's Standard table, short-context columns, read 2026-11-30: per 1M tokens, input $2,
	// output $10, cached input $0.10, 30-minute cache write $2.50. Not modeled: the long-context columns, the 12-hour write, Batch / Flex / Fast.
	"gpt-6.2-sol": { inputPer1k: 20, outputPer1k: 100, cacheReadPer1k: 1, cacheWritePer1k: 25 },
	// The cyber rows of the specialized-models Standard table on OpenAI's pricing page, short-context arm, read 2026-11-30
	// (no model page was read, so the pricing page is the only source). gpt-6-cyber: $20 in / $100 out / $2 cached /
	// $25 30-minute write. gpt-5.5-cyber-preview: $12.50 / $75 / $1.25, no write rate published (writes price at input).
	// Not modeled: gpt-6-cyber's long-context row, the 12-hour write.
	"gpt-6-cyber": { inputPer1k: 200, outputPer1k: 1000, cacheReadPer1k: 20, cacheWritePer1k: 250 },
	"gpt-5.5-cyber-preview": { inputPer1k: 125, outputPer1k: 750, cacheReadPer1k: 12.5 },

	// ── Moonshot AI ──
	// Retrieved 2026-08-09 from Moonshot's published price list
	// (platform.kimi.ai/docs/pricing/chat-k3): $3.00 cache-miss input, $0.30
	// cache hit, $15.00 output per MTok, flat across the full 1M context. The
	// price list has no cache-CREATION column at all, so cacheWritePer1k is
	// omitted and writes price at inputPer1k through the D1 fallback.
	"kimi-k3": { inputPer1k: 30, outputPer1k: 150, cacheReadPer1k: 3 },

	// ── Google Gemini ──
	// Context-cache reads are 0.1x base input (0.05x on the Gemini 4 rows and Helium). Cache CREATION bills as ordinary
	// input plus an hourly storage charge that this per-token model does not
	// carry, so cacheWritePer1k is omitted rather than guessed. Rates are the
	// <=200k-prompt tier; long-context uplifts are a documented approximation.
	// Observed 2026-12-29: requests for `gemini-2.5-flash` are answered by gemini-3.5-flash-lite (the response's
	// `modelVersion`), whose row below is equal.
	"gemini-2.5-flash": { inputPer1k: 3, outputPer1k: 25, cacheReadPer1k: 0.3 },
	// Observed 2026-12-29: requests for `gemini-2.5-pro` are answered by gemini-3.8-flash (the response's `modelVersion`),
	// so this row is that model's. It is the answering model's price, not a bill we measured for this id. Until table
	// version 2027-01-01 it was 12.5 / 100 / 1.25, Gemini 2.5 Pro's own price.
	"gemini-2.5-pro": { inputPer1k: 15, outputPer1k: 75, cacheReadPer1k: 1.5 },
	// Google's pricing page (same address as below, read 2026-11-17), Standard tab, paid tier, per 1M tokens: $1.50 input,
	// $7.50 output (thinking tokens included), $0.15 cached input, each "starting January 1, 2027"; no prompt-size step.
	// The page gives only the date; we take it to be 2027-01-01T08:00Z, midnight Pacific time. Before that instant this
	// row and `gemini-2.5-pro` are above the published price ($0.75 / $3.75 / $0.075 through December 31, 2026).
	"gemini-3.8-flash": { inputPer1k: 15, outputPer1k: 75, cacheReadPer1k: 1.5 },
	// Google publishes this model only as `gemini-3.1-pro-preview` ("Gemini 3.1 Pro
	// Preview" on ai.google.dev/gemini-api/docs/pricing, retrieved 2026-10-28). Until
	// 2026-10-28 the key was `gemini-3.1-pro`, an id no request carries, so a real call
	// matched no row and was metered at FALLBACK_RATE.
	"gemini-3.1-pro-preview": { inputPer1k: 20, outputPer1k: 120, cacheReadPer1k: 2 },
	// Google's Gemini Developer API pricing page, raw `.md` form (ai.google.dev/gemini-api/docs/pricing.md.txt), read
	// 2026-11-15, Standard tab, paid tier, dollars per 1M tokens. Where the page gives a text rate and an audio rate,
	// the text rate is used (an audio token prices at the text rate). Not modeled: cache storage per hour,
	// Batch / Flex / Priority, grounding fees. gemini-3.1-pro-preview-customtools shares gemini-3.1-pro-preview's price
	// table on the page, so it takes that row's rates (the prompts <= 200k arm only; the > 200k arm is not modeled).
	// The page as read on 2026-12-19 gives the same input, output and cached-input rates for all four.
	"gemini-2.5-flash-lite": { inputPer1k: 1, outputPer1k: 4, cacheReadPer1k: 0.1 },
	"gemini-3.5-flash-lite": { inputPer1k: 3, outputPer1k: 25, cacheReadPer1k: 0.3 },
	"gemini-3.1-flash-lite": { inputPer1k: 2.5, outputPer1k: 15, cacheReadPer1k: 0.25 },
	"gemini-3.1-pro-preview-customtools": { inputPer1k: 20, outputPer1k: 120, cacheReadPer1k: 2 },
	// Four more models from the same page, Standard tab, paid tier, read 2026-12-19, dollars per 1M tokens. Hydrogen and
	// Helium: $1.50 input, $7.50 output (thinking tokens included), $0.075 cached input. Neon: $3.00, $15.00, $0.15.
	// Carbon: $4.00, $20.00, $0.20. No prompt-size step. Google's caching page says that from 2027-01-12 a cache write on
	// Gemini 4 models costs 1.25x input; that is not in this table, so cacheWritePer1k is omitted and a write prices at
	// input. Not modeled: Batch / Flex / Priority, grounding fees.
	"gemini-4-hydrogen": { inputPer1k: 15, outputPer1k: 75, cacheReadPer1k: 0.75 },
	"gemini-4-neon": { inputPer1k: 30, outputPer1k: 150, cacheReadPer1k: 1.5 },
	"gemini-4-carbon": { inputPer1k: 40, outputPer1k: 200, cacheReadPer1k: 2 },
	"gemini-helium": { inputPer1k: 15, outputPer1k: 75, cacheReadPer1k: 0.75 },

	// ── Mistral ──
	// Mistral's model page for Large 4 (docs.mistral.ai/models/mistral-large-4-0, retrieved
	// 2026-12-21) lists `mistral-large` as an alias of Large 4, so `mistral-large` is priced
	// at that published rate: $0.7 in / $0.07 cached input / $2.1 out per MTok (= 7 / 0.7 / 21
	// usertokens per 1,000 LLM tokens: input / cached input / output). No cache-WRITE price is
	// published (cacheWritePer1k omitted: writes price at input). Until 2026-12-21 this row held
	// Mistral Large 3's $0.50 / $1.50 (5 / 15), which metered a call 28.6% low on input and
	// output. (The $2/$6 figure still quoted in the marketing FAQ is the retired Large 2 rate
	// — do not use it.)
	"mistral-large": { inputPer1k: 7, outputPer1k: 21, cacheReadPer1k: 0.7 },
	// The published alias `mistral-large-latest` now resolves to Mistral Large 4.
	// Retrieved 2026-12-21 from Mistral's own model page
	// (docs.mistral.ai/models/mistral-large-4-0), which lists input $0.7, cached input
	// $0.07 and output $2.1 per MTok (= 7 / 0.7 / 21 usertokens per 1,000 LLM tokens: input / cached input / output) and names
	// `mistral-large-latest` among the model's `modelIds` (its API names). Until 2026-12-21 this row held
	// Large 3's $0.50 / $1.50, which metered a call 28.6% low on input and output.
	// No cache-WRITE price is published (cacheWritePer1k omitted: writes price at input).
	// Exact, not a prefix: an alias this table documents pricing for must not fall to the
	// fail-dearest fallback now that prefix matching is gone.
	"mistral-large-latest": { inputPer1k: 7, outputPer1k: 21, cacheReadPer1k: 0.7 },
	// Mistral Large 4's other two API names, `mistral-large-4` and `mistral-large-4-0`: Mistral's own model page
	// (docs.mistral.ai/models/mistral-large-4-0, read 2026-11-30) gives `mistral-large-4`, `mistral-large-4-0`
	// and `mistral-large-latest` as API names at one price: input $0.7, cached input $0.07, output $2.1 per 1M tokens, the same as
	// `mistral-large-latest` above. No cache-write price is published (cacheWritePer1k omitted: writes price at input).
	"mistral-large-4": { inputPer1k: 7, outputPer1k: 21, cacheReadPer1k: 0.7 },
	"mistral-large-4-0": { inputPer1k: 7, outputPer1k: 21, cacheReadPer1k: 0.7 },

	// ── DeepSeek ──
	// No cache pricing resolvable for these alias keys (see task report).
	"deepseek-chat": { inputPer1k: 2.8, outputPer1k: 4.2 },
	"deepseek-reasoner": { inputPer1k: 2.8, outputPer1k: 4.2 },

	// ── xAI ──
	// Retrieved 2026-11-02 from xAI's published model pricing (its language-models listing),
	// prices as $/MTok x 10 = usertokens per 1k: grok-4.7 and grok-4.6 $2.00 in / $0.50 cached /
	// $6.00 out; grok-4.5 $2.00 / $0.30 / $6.00; grok-4.3 and the three grok-4.20-0309 ids
	// $1.25 / $0.20 / $2.50; grok-build-0.1 $1.00 / $0.20 / $2.00. xAI publishes no cache-WRITE
	// price (cacheWritePer1k omitted: writes price at input, D1). Every model has a 200,000-token
	// long-context tier at exactly 2x each category, cached input included; it is carried as
	// `longPrompt`. xAI's long-context rates apply once the prompt REACHES 200,000 tokens (>=), and
	// `longPrompt` is "strictly greater than thresholdTokens", so these rows set the threshold to
	// 199_999: a 199,999-token prompt pays the rates below, a 200,000-token prompt the doubled ones.
	// Retired slugs: xAI's "Grok Model Retirement on May 15, 2026" notice says requests to any
	// deprecated slug are billed at grok-4.3 pricing, so each of these carries the grok-4.3 row
	// (including its tier). grok-code-fast-1 is routed to grok-build-0.1, but routing is not
	// billing: where the notice's pricing paragraph ($1.25 / $2.50, grok-4.3) and its routing note
	// differ, the higher price is metered (D1); this can drop to grok-build-0.1's row if xAI says
	// so. grok-4, grok-4-latest and grok-4-fast are not on that notice: their rows say where their rates come from.
	// grok-3-mini is not on it either and is not priced here.
	"grok-3": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4-0709": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4-1-fast-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4-1-fast-non-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4-fast-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4-fast-non-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-code-fast-1": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	// The rate xAI's API billed for this id on 2026-12-28 (the same as grok-4.3); not taken from a price page. Input,
	// output and cached input were measured; the long-prompt step was not: it is taken from the grok-4.3 row.
	"grok-4": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	// The rate xAI's API billed for this id on 2026-12-28 (the same as grok-4.3); not taken from a price page. Input,
	// output and cached input were measured; the long-prompt step was not: it is taken from the grok-4.3 row.
	"grok-4-latest": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	// The rate xAI's API billed for this id on 2026-12-28 (the same as grok-4.3); not taken from a price page. Input,
	// output and cached input were measured; the long-prompt step was not: it is taken from the grok-4.3 row.
	"grok-4-fast": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4.7": {
		inputPer1k: 20,
		outputPer1k: 60,
		cacheReadPer1k: 5,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 40, outputPer1k: 120, cacheReadPer1k: 10 },
		},
	},
	"grok-4.6": {
		inputPer1k: 20,
		outputPer1k: 60,
		cacheReadPer1k: 5,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 40, outputPer1k: 120, cacheReadPer1k: 10 },
		},
	},
	"grok-4.5": {
		inputPer1k: 20,
		outputPer1k: 60,
		cacheReadPer1k: 3,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 40, outputPer1k: 120, cacheReadPer1k: 6 },
		},
	},
	"grok-4.3": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4.20-0309-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4.20-0309-non-reasoning": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-4.20-multi-agent-0309": {
		inputPer1k: 12.5,
		outputPer1k: 25,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 25, outputPer1k: 50, cacheReadPer1k: 4 },
		},
	},
	"grok-build-0.1": {
		inputPer1k: 10,
		outputPer1k: 20,
		cacheReadPer1k: 2,
		longPrompt: {
			thresholdTokens: 199_999,
			rates: { inputPer1k: 20, outputPer1k: 40, cacheReadPer1k: 4 },
		},
	},

	// ── Meta (via Bedrock) ──
	"llama-4-maverick": { inputPer1k: 2.4, outputPer1k: 9.7 },

	// ── Cohere ──
	"command-a": { inputPer1k: 25, outputPer1k: 100 },

	// ── Perplexity ──
	"sonar-pro": { inputPer1k: 30, outputPer1k: 150 },

	// ── Alibaba ──
	"qwen-72b": { inputPer1k: 2.9, outputPer1k: 3.9 },

	// ── Amazon ──
	// Bedrock on-demand: $0.80 in / $3.20 out per MTok. No cache pricing published.
	"nova-pro": { inputPer1k: 8, outputPer1k: 32 },
};

// The rows are read at settle time, after the provider call, and a settle that meets a rate it cannot add up exactly
// throws after the hold's terminal claim. Frozen, no caller that gets a row from `getModelRates` can edit the table's
// own rates (a rate edited to more than six places, or to NaN, would strand a hold).
for (const row of Object.values(PRICING_TABLE)) {
	if (row.longPrompt !== undefined) {
		Object.freeze(row.longPrompt.rates);
		Object.freeze(row.longPrompt);
	}
	Object.freeze(row);
}
Object.freeze(PRICING_TABLE);

/**
 * Date the PRICING_TABLE rates were last verified against provider pricing pages.
 * Bump on every entry change; recorded on receipts so a metered cost can be
 * reproduced against the exact table that priced it.
 */
export const PRICING_TABLE_VERSION = "2027-01-01";

/**
 * Reduce a model id to its base table key. Strips EXACTLY ONE trailing date
 * suffix, in one of the two forms providers publish a dated snapshot in:
 * `-YYYYMMDD` (`claude-haiku-4-5-20251001`) or `-YYYY-MM-DD`
 * (`gpt-4o-2024-08-06`). Nothing else is reduced. This is deliberately NOT prefix
 * matching: `claude-sonnet-5-5` does not reduce to `claude-sonnet-5`, a
 * seven-digit or non-numeric suffix is left alone, `-fast` is left alone, and a
 * Gemini `MM-DD` preview suffix is left alone. Prefix matching priced every
 * variant at its base row and reported `rateSource: "table"` (#143), which
 * under-prices whenever the variant is dearer. Other id shapes (Bedrock
 * `anthropic.…:0`, Vertex `@…`) are not reduced; they resolve to FALLBACK_RATE,
 * flagged `unknown`.
 *
 * CALLED SECOND, never first: a dated snapshot can cost MORE than its alias
 * (`gpt-4o-2024-05-13` is $5/$15 against `gpt-4o`'s $2.50/$10), so
 * `lookupTableRates` tries the exact id before it reduces anything.
 */
export function canonicalModelId(model: string): string {
	return model.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

/**
 * Table lookup, in this order: (1) the EXACT id, (2) the id with one date suffix
 * stripped, then exact. Own keys only. Exact-first is load-bearing: a snapshot
 * with its own row must never be reduced to its alias's cheaper row.
 */
function lookupTableRates(model: string): ModelRates | undefined {
	for (const key of [model, canonicalModelId(model)]) {
		if (Object.hasOwn(PRICING_TABLE, key)) {
			const rates = PRICING_TABLE[key];
			if (rates) return rates;
		}
	}
	return undefined;
}

/**
 * Fallback rate for unknown models: the HIGHEST rate the table publishes ("fail
 * dearest"). An unknown id over-counts visibly (`rateSource: "fallback"`,
 * `unknown: true`) instead of under-counting silently. input/output are the table
 * maxima (today claude-mythos-preview, $25 / $125); the cache-write tier is
 * the dearest effective write rate. The cache-READ
 * tier is left absent on purpose: D1 prices it at inputPer1k, which is dearer than
 * any published read rate, and an unknown model is not known to be Anthropic-shaped.
 * `FALLBACK_RATE equals the table maximum` in tests/ledger/pricing.test.ts computes
 * the maxima from PRICING_TABLE, so a dearer row added later fails until this moves.
 */
export const FALLBACK_RATE: ModelRates = Object.freeze({
	inputPer1k: 250,
	outputPer1k: 1250,
	cacheWritePer1k: 312.5,
	// Explicit, so a HOLD on an unknown id reserves it: settlement meters 1-hour tokens
	// at the derived rate, and a hold that derives nothing from silence (table rows with no
	// 1-hour tier) would be capped below what the settle charged.
	cacheWrite1hPer1k: 500,
});

/** Maps provider names to their model key prefixes in PRICING_TABLE. */
const PROVIDER_MODEL_MAP: Record<string, string[]> = {
	anthropic: ["claude-"],
	openai: ["gpt-", "o3", "o4-", "chat-latest"],
	google: ["gemini-"],
	mistral: ["mistral-"],
	deepseek: ["deepseek-"],
	xai: ["grok-"],
	meta: ["llama-"],
	cohere: ["command-"],
	perplexity: ["sonar-"],
	alibaba: ["qwen-"],
	amazon: ["nova-"],
	// Kimi speaks the OpenAI wire protocol, so `detectClientKind` reports
	// "openai" for a Kimi client — that is a CLIENT SHAPE, not a vendor. This map
	// answers a different question ("which table keys does vendor X publish?"),
	// and leaving kimi-k3 unmapped would make `usertrust pricing` silently skip
	// it for an operator who configured Moonshot as a provider.
	moonshot: ["kimi-"],
};

/**
 * The vendor a model id belongs to, from this table's own provider data (`PROVIDER_MODEL_MAP`), or `undefined` when no
 * vendor publishes that prefix. A reader that labels models (the weekly report) derives from here, so a model added to
 * the table under a mapped prefix can never be labelled "unknown" by a second, hand-kept list.
 */
export function providerOfModel(model: string): string | undefined {
	for (const [provider, prefixes] of Object.entries(PROVIDER_MODEL_MAP)) {
		if (prefixes.some((p) => model.startsWith(p))) return provider;
	}
	return undefined;
}

/** Return all PRICING_TABLE model keys that belong to a given provider. */
export function modelsForProvider(provider: string): string[] {
	// Object.hasOwn guards against inherited Object.prototype keys: a provider
	// name like "constructor" must resolve to nothing, not Object's constructor.
	if (!Object.hasOwn(PROVIDER_MODEL_MAP, provider)) return [];
	const prefixes = PROVIDER_MODEL_MAP[provider];
	if (!prefixes) return [];
	return Object.keys(PRICING_TABLE).filter((model) => prefixes.some((p) => model.startsWith(p)));
}

/**
 * Look up rates by model string: custom rate, exact table key (a dated snapshot
 * reduces to its base key first), then FALLBACK_RATE — the dearest known rate.
 * Never a prefix match.
 *
 * Pairs with {@link isModelPriced}, which deliberately does NOT canonicalize: the
 * PRICE canonicalizes a dated snapshot for metering (so a real `-YYYYMMDD` id is
 * never billed at the fail-dearest fallback), while the CHECK stays exact and
 * fails closed for enforcement. Pinned together in tests/ledger/pricing.test.ts.
 */
export function getModelRates(model: string, customRates?: Record<string, ModelRates>): ModelRates {
	// Object.hasOwn guards both direct lookups against inherited Object.prototype
	// members: a model string like "constructor"/"__proto__"/"toString" would
	// otherwise resolve to a Function/object, survive the truthiness check, and
	// yield NaN cost (NaN then defeats the Math.max(1, ...) floor and poisons the
	// ledger). The table lookup below is own-key-only as well.
	if (customRates && Object.hasOwn(customRates, model)) {
		const custom = customRates[model];
		if (custom) return flatRow(custom);
	}

	return lookupTableRates(model) ?? FALLBACK_RATE;
}

/**
 * True only when `model` has rates of its OWN: a custom rate or an EXACT table entry.
 * For a caller that must REFUSE what it cannot price exactly (rather than bill it at
 * a guess). Stricter than {@link getModelRates} on purpose: that lookup reduces a
 * dated snapshot (`-YYYYMMDD`) to its base row for METERING, whereas this CHECK fails
 * closed for enforcement. A variant would otherwise be billed at its base's row —
 * `o3-pro` at `o3`, a `-fast` tier at standard speed, a dated snapshot at whatever
 * its base costs today — which can UNDER-charge. Such a variant is unpriced here
 * until the table or the operator names it.
 */
export function isModelPriced(model: string, customRates?: Record<string, ModelRates>): boolean {
	if (customRates && Object.hasOwn(customRates, model) && customRates[model]) return true;
	return Object.hasOwn(PRICING_TABLE, model) && PRICING_TABLE[model] !== undefined;
}

/** Models already warned about — unknownModelPolicy "warn" fires once per model per process. */
const warnedUnknownModels = new Set<string>();

/**
 * Emit the once-per-process cloud-scope "unknown model" warning for
 * unknownModelPolicy "warn". Shared by trust() and createGovernor() so both
 * governance paths log identical text and share a single dedup set. Idempotent
 * per model string; the receipt's meter.rateSource "fallback" marker is set by
 * the caller independently of this dedup.
 */
export function warnUnknownModel(model: string): void {
	if (warnedUnknownModels.has(model)) return;
	warnedUnknownModels.add(model);
	console.warn(
		`[usertrust] unknown model "${model}": metering at FALLBACK_RATE (the dearest known rate); add it to customRates or set unknownModelPolicy`,
	);
}

/** True once the D8 cache-rate migration warning has fired this process. */
let cacheRateMigrationWarned = false;

/**
 * D8 migration warning: `customRates` is replace-not-merge (D1) — a custom
 * entry for a model the table prices at four tiers, written before this ship,
 * silently loses the cache discount forever, not by operator choice but
 * because the fields didn't exist yet. This is NOT the D1 money invariant
 * (that fallback is correct and stays); it is a one-time notice so the
 * operator knows their cache reads are about to price at the full input
 * rate and can add `cacheReadPer1k`/`cacheWritePer1k` if that is unwanted.
 *
 * Fires at most ONCE per process — not once per call, not once per model —
 * via the module-level flag above, so a long-running governor isn't spammed
 * on every settle. Called from the config-load path of every entry point
 * that actually meters against `customRates` (`trust()`, `createGovernor()`),
 * mirroring how `warnUnknownModel` is shared by both.
 */
export function warnCacheRateMigration(customRates: Record<string, ModelRates> | undefined): void {
	if (cacheRateMigrationWarned || !customRates) return;

	const affected: string[] = [];
	for (const [model, custom] of Object.entries(customRates)) {
		const base = PRICING_TABLE[model];
		if (!base) continue;
		const missingRead = base.cacheReadPer1k !== undefined && custom.cacheReadPer1k === undefined;
		const missingWrite = base.cacheWritePer1k !== undefined && custom.cacheWritePer1k === undefined;
		if (missingRead || missingWrite) affected.push(model);
	}

	if (affected.length === 0) return;

	cacheRateMigrationWarned = true;
	process.stderr.write(
		`[usertrust] customRates for ${affected.join(", ")} omit cache rates the pricing table publishes for ` +
			`${affected.length === 1 ? "it" : "them"}; cache reads will price at full input rate. Add ` +
			"cacheReadPer1k/cacheWritePer1k to customRates to restore the discount.\n",
	);
}

/**
 * Resolve the effective rate for one cache tier — THE single site where the D1
 * money invariant is applied. Do not inline this resolution anywhere else: a
 * second resolution site is how a silent discount gets introduced.
 *
 * An absent (or garbage) cache rate resolves to `inputPer1k`. Overstatement is
 * fail-safe; zero-billing cache tokens is forbidden. A rate the operator set
 * explicitly to a finite value >= 0 is honoured as written — including 0, which
 * is a deliberate choice for self-hosted models, not an absence.
 */
function effectiveCacheRate(rate: number | undefined, inputPer1k: number): number {
	return pricedOr(rate !== undefined && Number.isFinite(rate) && rate >= 0 ? rate : inputPer1k);
}

/**
 * A rate as it is priced AND as it is published: the six-place decimal a value is only floating-point noise away from
 * (`0.07 * 10` is 0.7000000000000001, priced as 0.7), else the value unchanged. Charging reads a rate this way
 * (`exact.ts`), so every surface that shows a rate must show the same number, or a recompute from the record lands a
 * usertoken away from the charge. A rate that cannot be priced exactly is returned as it is, for the charge to refuse.
 */
function pricedOr(rate: number): number {
	// A whole-number rate is its own decimal: skip the noise check (most table rates).
	return Number.isInteger(rate) ? rate : (pricedRate(rate) ?? rate);
}

const RATE_FIELDS = [
	"inputPer1k",
	"outputPer1k",
	"cacheReadPer1k",
	"cacheWritePer1k",
	"cacheWrite1hPer1k",
] as const;

/**
 * A fresh plain row with each rate field read as it is priced ({@link pricedOr}). It is built from the five NAMED fields,
 * each read ONCE through the row, and is what gets priced, never the row it came from: a rate the row answers from a getter,
 * a prototype or a Proxy is kept (a spread would drop it, and a dropped cache-write rate falls back to the input rate, a
 * silent discount), and a row that answers differently on a second read cannot be priced at another value. A tier is rebuilt
 * the same way from the `thresholdTokens` and `rates` read once; the tier object itself is never kept.
 *
 * FLAT (an operator's row): `longPrompt` is never read, so nothing the row answers can bring a tier back onto a row that
 * must price flat.
 */
function pricedRow(rates: ModelRates, flat = false): ModelRates {
	const copy: Record<string, number> = {};
	for (const k of RATE_FIELDS) {
		const v = rates[k];
		if (typeof v === "number") copy[k] = pricedOr(v);
	}
	const row = copy as unknown as ModelRates;
	if (flat) return row;
	const tier = rates.longPrompt;
	if (tier === undefined) return row;
	const thresholdTokens = tier.thresholdTokens;
	const tierRates = tier.rates as ModelRates;
	return { ...row, longPrompt: { thresholdTokens, rates: pricedRow(tierRates, true) } };
}

/**
 * Resolve the effective cache-WRITE rate for a rate set — the same D1
 * resolution `costFromRates` applies internally, exposed as its own tiny
 * export so hold-sizing call sites (spec D3) can read it WITHOUT re-deriving
 * the `??` chain. Do not inline `rates.cacheWritePer1k ?? rates.inputPer1k`
 * anywhere else; that is exactly the second resolution site D1 forbids —
 * route through here (or `costFromRates`) instead.
 *
 * Absent/garbage `cacheWritePer1k` resolves to `inputPer1k`, identical to
 * `costFromRates`'s own cache-write pricing.
 */
export function effectiveCacheWriteRate(rates: ModelRates): number {
	return effectiveCacheRate(rates.cacheWritePer1k, rates.inputPer1k);
}

/**
 * Resolve the effective 1-HOUR cache-write rate, the one site that decides it.
 * An explicit finite rate >= 0 is honoured; an absent (or garbage) one resolves to
 * the DEARER of the 5-minute write rate and 2x `inputPer1k` (Anthropic's published
 * 1-hour multiple). Never the 5-minute rate alone: a custom row written before this
 * field existed would otherwise bill 1-hour writes at 1.25x and understate them.
 */
export function effectiveCacheWrite1hRate(rates: ModelRates): number {
	const r = rates.cacheWrite1hPer1k;
	if (r !== undefined && Number.isFinite(r) && r >= 0) return pricedOr(r);
	return pricedOr(Math.max(effectiveCacheWriteRate(rates), 2 * pricedOr(rates.inputPer1k)));
}

/**
 * A reported 1-hour share, or 0 when these rates have no 1-hour tier
 * (`supportsCacheWrite1h`). For the callers that price a running total outside a
 * settle (the anomaly detector's spend velocity) and so cannot use a snapshot.
 */
export function supported1hTokens(
	rates: ModelRates,
	operatorOwned: boolean,
	cacheWrite1hTokens: number,
): number {
	return supportsCacheWrite1h(rates, operatorOwned) ? cacheWrite1hTokens : 0;
}

/**
 * The 1-hour write rate a HOLD may reserve. A row that publishes one reserves it. A row
 * that does not reserves nothing if it is a built-in TABLE row, and the DERIVED rate if
 * it is operator-owned (`operatorOwned`: a customRates row, a local rate, the fallback):
 * settlement meters 1-hour tokens on such a row at `effectiveCacheWrite1hRate`, so a
 * hold that reserved less would be capped below what the settle charged. Silence in a
 * TABLE row is a model with no 1-hour tier (Mistral, Gemini, OpenAI) and derives nothing,
 * so those hold exactly as before.
 */
function hold1hWriteRate(rates: ModelRates, operatorOwned: boolean): number {
	return supportsCacheWrite1h(rates, operatorOwned) ? effectiveCacheWrite1hRate(rates) : 0;
}

/**
 * Whether these rates HAVE a 1-hour cache-write tier: the row publishes an explicit rate,
 * or the rates are operator-owned (`operatorOwned`: not a built-in table row), where the
 * operator may be pricing an Anthropic-shaped model and a silent row means "derive it".
 * A built-in TABLE row with no explicit 1-hour rate (Mistral, Gemini, OpenAI, ...) is a
 * model with NO such tier. This ONE predicate decides both halves: a hold reserves the
 * 1-hour rate only when it is true, and settlement counts a reported 1-hour share only
 * when it is true (`withSupported1hTier`), so the two can never disagree. A share reported
 * for a model without the tier is ignored, not priced at an invented 2x input.
 */
export function supportsCacheWrite1h(rates: ModelRates, operatorOwned: boolean): boolean {
	const r = rates.cacheWrite1hPer1k;
	return (r !== undefined && Number.isFinite(r) && r >= 0) || operatorOwned;
}

/**
 * The per-1k rate a HOLD reserves the input leg at. A hold cannot know which of its
 * input tokens will be written to cache, nor for how long, so the input leg is held
 * at the dearest of: fresh input, the 5-minute write, and (when `include1hWrite`) the
 * 1-hour write (spec D3, extended to the 1-hour tier; see `hold1hWriteRate` for which
 * rows have one). Reserving less lets the capped settle post `min(actual, held)` and
 * silently under-debit a call that wrote a 1-hour cache. Both hold-sizing sites call
 * this; do not re-derive the max anywhere else. `operatorOwned` is true when the rates are
 * not a built-in table row (`rateSource !== "table"`).
 */
export function holdInputRate(
	rates: ModelRates,
	include1hWrite = true,
	operatorOwned = false,
): number {
	return Math.max(
		rates.inputPer1k,
		effectiveCacheWriteRate(rates),
		include1hWrite ? hold1hWriteRate(rates, operatorOwned) : 0,
	);
}

/**
 * The cache-WRITE rate a hold with a STATED write estimate reserves those tokens at:
 * the dearer of the 5-minute and the 1-hour rate `hold1hWriteRate` allows, because a
 * caller that cannot say which TTL its writes will use (a headless authorize, before the
 * call) must be held at the worst case or a 1-hour write settles above its hold and is
 * capped.
 */
export function holdCacheWriteRate(rates: ModelRates, operatorOwned = false): number {
	return Math.max(effectiveCacheWriteRate(rates), hold1hWriteRate(rates, operatorOwned));
}

/**
 * A request serialized ONCE: `body` is the plain-data parse of the exact JSON text that was
 * scanned, and `declares1h` is the verdict on that same text. The caller sends `body`, so
 * the bytes checked and the bytes sent are one object: a stateful getter or `toJSON` that
 * answers 5-minute to a scan and 1-hour to the SDK has nothing left to flip, because the
 * SDK never sees the original.
 */
export interface SerializedRequest {
	readonly body: Record<string, unknown>;
	readonly declares1h: boolean;
}

/**
 * Serialize a request once, the way the provider SDKs do (`JSON.stringify`), and scan the
 * result. Returns `null` when the request cannot be serialized to a JSON object (a cycle, a
 * BigInt, a throwing getter or `toJSON`, a text too long to build): a governed call is then
 * refused (`unserializableRequestError`), and `requestDeclares1hCache` answers dearest. This replaced a property walk that had to enumerate every way
 * `JSON.stringify` reads a value (accessors, `toJSON` on objects, arrays and built-ins,
 * inherited array entries, ...) and found a new one each review round.
 */
export function serializeRequest(request: unknown): SerializedRequest | null {
	let body: unknown;
	try {
		const text = JSON.stringify(request);
		if (typeof text !== "string") return null;
		body = JSON.parse(text);
	} catch {
		return null;
	}
	if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
	return { body: body as Record<string, unknown>, declares1h: dataDeclares1h(body) };
}

/** A `cache_control` object with `ttl: "1h"` anywhere in plain JSON data. Iterative and bounded. */
function dataDeclares1h(root: unknown): boolean {
	const MAX_NODES = 200_000;
	const stack: unknown[] = [root];
	let nodes = 0;
	while (stack.length > 0) {
		const value = stack.pop();
		if (value === null || typeof value !== "object") continue;
		if (++nodes > MAX_NODES) return true;
		if (Array.isArray(value)) {
			for (const item of value) stack.push(item);
			continue;
		}
		const record = value as Record<string, unknown>;
		const control = record.cache_control;
		if (control !== null && typeof control === "object") {
			if ((control as Record<string, unknown>).ttl === "1h") return true;
		}
		for (const key of Object.keys(record)) stack.push(record[key]);
	}
	return false;
}

/**
 * True when an Anthropic-shaped REQUEST can produce 1-hour cache writes: some object
 * in it carries `cache_control` with `ttl: "1h"` (a content block, a system block,
 * a tool, or the top-level automatic-caching field). A request with no such marker
 * can only write 5-minute cache, so its hold needs no 1-hour reserve. The hold
 * covers the worst case THIS request can produce, not the worst case any request can.
 *
 * Decided on the request's JSON serialization (`serializeRequest`). Fails dearest: a
 * request that cannot be serialized answers `true`, never `false`. A caller that SENDS the
 * request must send `serializeRequest(...).body`, not the original, or this verdict
 * describes bytes other than the ones that leave.
 */
export function requestDeclares1hCache(request: unknown): boolean {
	return serializeRequest(request)?.declares1h ?? true;
}

/**
 * The 1-hour cache-write record for a RECEIPT, or undefined when the call wrote none.
 * A ROOT field (`receipt.cacheWrite1h`), never inside `usage` or `pricing.appliedRates`:
 * the v2 schema closes both, so a field added there would make every v2 validator
 * reject every receipt we emit. `tokens` is the 1-hour SUBSET of `usage.cacheWriteTokens`
 * (clamped to it); an auditor prices `cacheWriteTokens - tokens` at the 5-minute rate
 * and `tokens` at `ratePer1k`. FROZEN, like `resolveAppliedRates`: one snapshot reaches
 * several record surfaces.
 */
export function resolveCacheWrite1h(
	rates: ModelRates,
	cacheWrite1hTokens: number,
	cacheWriteTokens: number,
): CacheWrite1h | undefined {
	const tokens = clampWrite1h(cacheWrite1hTokens, cacheWriteTokens);
	if (tokens === 0) return undefined;
	return Object.freeze({ tokens, ratePer1k: effectiveCacheWrite1hRate(rates) });
}

/** The 1-hour subset of a write count: finite, integer-safe, within [0, total]. */
function clampWrite1h(write1h: number, write: number): number {
	const w = Number.isFinite(write) && write > 0 ? write : 0;
	const h = Number.isFinite(write1h) && write1h > 0 ? write1h : 0;
	return Math.min(h, w);
}

/**
 * The four RESOLVED per-1k rates a settle is metered with — the record-surface
 * half of the D1 invariant, and what `receipt.pricing.appliedRates` publishes.
 *
 * Same `effectiveCacheRate` the money goes through, deliberately: the published
 * rates and the rates the cost was computed with are the SAME resolution, so
 * they cannot drift. An absent cache tier is published as `inputPer1k` — which
 * is what the operator will actually be charged for it — never as `undefined`
 * and never as 0. Emitting the raw `ModelRates` here instead would leave a hole
 * in exactly the tiers the fallback makes non-zero, and an auditor recomputing
 * from the record would understate the bill: the same failure direction this
 * whole ship exists to kill.
 *
 * THE RESULT IS FROZEN (review PR-85 P1-2), and that is load-bearing rather than
 * hygienic. One snapshot is resolved per governed call and then shared by every
 * record surface that call produces — the estimate-priced stream handle HANDED
 * TO THE CALLER before the stream is consumed, the `llm_call` chain event
 * written at the terminal, and the settled receipt. Without the freeze, a
 * caller could mutate the rates on the handle it holds and the mutated numbers
 * would be what the audit chain records, while the cost stayed computed from
 * the untouched `ModelRates`. The chain would hash and verify perfectly around
 * rates that never priced anything — a receipt whose own recompute disagrees
 * with its own cost, with nothing in the record to show it happened.
 *
 * All four fields are numbers, so the shallow freeze is a deep freeze.
 */
export function resolveAppliedRates(rowRates: ModelRates, promptTokens?: number): AppliedRates {
	// A tiered row (`longPrompt`) publishes the tier the call was PRICED at, so
	// `ceil(sum(counts x appliedRates / 1000))` still reproduces the cost: pass the call's
	// `promptTokenCount`. Without one, a tiered row publishes its own (lower) tier, which
	// is right only for a surface that prices nothing (a display).
	const rates = promptTokens === undefined ? rowRates : promptTierRates(rowRates, promptTokens);
	return Object.freeze({
		inputPer1k: pricedOr(rates.inputPer1k),
		outputPer1k: pricedOr(rates.outputPer1k),
		cacheReadPer1k: effectiveCacheRate(rates.cacheReadPer1k, rates.inputPer1k),
		cacheWritePer1k: effectiveCacheRate(rates.cacheWritePer1k, rates.inputPer1k),
	});
}

/**
 * An INDEPENDENT frozen copy of a resolved rate snapshot, for one record
 * surface (review PR-85 P1-2).
 *
 * `resolveAppliedRates` already freezes, so this is defence in depth rather
 * than the primary guard: it means no two surfaces of a call — caller-visible
 * receipt, audit event, settled receipt — share object identity, so no single
 * escape hatch (a future refactor that drops the freeze, a `structuredClone`
 * round trip that loses it, a host that re-exposes the object) can turn a
 * mutation on one into a rewrite of another. Call it at the point of emission,
 * not at the point of resolution: the whole risk is one object reaching several
 * consumers.
 */
export function copyAppliedRates(rates: AppliedRates): AppliedRates {
	return Object.freeze({ ...rates });
}

/** A token count as the cost function reads it: finite and >= 0, anything else is 0. */
function usableCount(n: number): number {
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * A request's PROMPT length for a {@link LongPromptTier}: all of its input tokens, meaning
 * fresh input plus cache reads plus cache writes. The 1-hour writes are a subset of the
 * cache writes, so they are not added again, and output never counts. Each count is read
 * the way the cost function reads it (`usableCount`), so the tier and the price are
 * decided from the same numbers.
 */
export function promptTokenCount(
	inputTokens: number,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
): number {
	return usableCount(inputTokens) + usableCount(cacheReadTokens) + usableCount(cacheWriteTokens);
}

/** A tier whose threshold is a finite count >= 0; anything else is ignored. */
function usableTier(rates: ModelRates): LongPromptTier | undefined {
	const tier = rates.longPrompt;
	if (tier === undefined) return undefined;
	const t = tier.thresholdTokens;
	return Number.isFinite(t) && t >= 0 ? tier : undefined;
}

/**
 * The rates ONE request is priced at, given its prompt length (`promptTokenCount`): the
 * row's {@link LongPromptTier} rates when the prompt is longer than the threshold, else
 * the row's own rates. Strictly greater: a prompt of exactly the threshold is the lower
 * tier. A row without a tier is returned as is, so untiered pricing is unchanged.
 *
 * This is THE tier decision. `tieredCostSum` calls it, so every estimate, settle and
 * stream inherits it; the record surfaces (`resolveAppliedRates`, the 1-hour field) are
 * resolved from its result so a receipt publishes the tier that priced it.
 */
export function promptTierRates(rates: ModelRates, promptTokens: number): ModelRates {
	const tier = usableTier(rates);
	if (tier === undefined) return rates;
	return usableCount(promptTokens) > tier.thresholdTokens ? tier.rates : withoutTier(rates);
}

/**
 * The rates a HOLD is sized at: the DEARER tier of a tiered row, or the row itself. A hold
 * sized from an ESTIMATED prompt length cannot know which side of the threshold the
 * request lands on, and a hold below the settle is capped and under-debits, so it reserves
 * the dearer tier. The two-phase post releases the difference. The result carries no
 * tier, so a hold spread such as `{ ...holdTierRates(r), inputPer1k: x }` cannot re-select.
 * A caller holding against an UPPER BOUND on the prompt (the openshell gate) does not
 * need this: `costFromRates` tiers by the bound it is given.
 */
export function holdTierRates(rates: ModelRates): ModelRates {
	const tier = usableTier(rates);
	return tier === undefined ? rates : tier.rates;
}

/** The row's own rates without its tier, so nothing downstream re-selects. */
function withoutTier(rates: ModelRates): ModelRates {
	const { longPrompt: _tier, ...flat } = rates;
	return flat;
}

/**
 * An operator's row (`customRates`, a local model's rate) as it is priced: FLAT. Only the
 * built-in table carries per-request prompt tiers. A custom row built by spreading a tiered
 * table row (`{ ...getModelRates("claude-haiku-5-5"), inputPer1k: 100 }`) would otherwise
 * keep the table's `longPrompt`, which nothing validates and which need not be dearer than
 * the operator's own rates: a hold sized at that tier could then be BELOW the settle.
 * Always a fresh plain copy built from one read of each rate field, and `longPrompt` is never read: a row that answers
 * `undefined` on its first read of `longPrompt` and a tier on a later one, or a Proxy that answers a tier its target does not
 * hold, cannot bring a tier back onto a row that must price flat.
 */
function flatRow(rates: ModelRates): ModelRates {
	return pricedRow(rates, true);
}

/**
 * A DEEP-frozen copy of a rate row, for a snapshot that must not change after it is taken
 * (a hold that settles later). A tiered row's `longPrompt` is an object of its own, so a
 * shallow copy would still share it with the table.
 */
export function snapshotRates(row: ModelRates): ModelRates {
	// What a hold keeps is what it priced: each rate as it is read at settle, not its floating-point noise.
	const rates = pricedRow(row);
	const tier = rates.longPrompt;
	if (tier === undefined) return Object.freeze({ ...rates });
	return Object.freeze({
		...rates,
		longPrompt: Object.freeze({
			thresholdTokens: tier.thresholdTokens,
			rates: Object.freeze({ ...tier.rates }),
		}),
	});
}

/**
 * The exact, unrounded four-tier cost: the ONE place D1's cache-rate resolution
 * (`effectiveCacheRate`) is applied to token counts. Both `costFromRates` and
 * `costFromRatesUnfloored` route through here so the two never drift and
 * there is exactly one rate-resolution site (D1). It returns an `ExactSum`, never a
 * float: the one division and the one rounding happen in `ledger/exact.ts`.
 *
 * Defends against non-finite/negative token counts (garbage `max_tokens`, or
 * provider usage that reports a negative/NaN value): any count that is not a
 * finite number >= 0 is treated as 0.
 */
function tieredCostSum(
	rowRates: ModelRates,
	inputTokens: number,
	outputTokens: number,
	cacheReadTokens: number,
	cacheWriteTokens: number,
	cacheWrite1hTokens: number,
	promptTokensFloor: number,
	fees: readonly ChargeTerm[] = [],
): ExactSum {
	const inTok = usableCount(inputTokens);
	const outTok = usableCount(outputTokens);
	const cacheReadTok = usableCount(cacheReadTokens);
	const cacheWriteTok = usableCount(cacheWriteTokens);
	// The per-request prompt tier (a `longPrompt` row), decided HERE from the same counts
	// this function prices, so no caller can price a tiered row at one tier by forgetting
	// a helper. A row without a tier comes back unchanged. `promptTokensFloor` only ever
	// raises the prompt length the tier is chosen from (see `costFromRates`).
	const rates = promptTierRates(
		rowRates,
		Math.max(inTok + cacheReadTok + cacheWriteTok, usableCount(promptTokensFloor)),
	);

	// The 1-hour tokens are a SUBSET of cacheWriteTok (clamped to it), so the 5-minute
	// term is the remainder and nothing is counted twice. The remainder is taken inside
	// the exact sum (`less`), never as a float subtraction beforehand.
	const write1hTok = clampWrite1h(cacheWrite1hTokens, cacheWriteTok);

	// THE ARITHMETIC IS EXACT AND ITS ORDER DOES NOT MATTER. `exactSum` adds
	// `count x ratePer1k` over whole-number units and the charge rounds UP once, at the end:
	// `ceil(sum(counts x rates / 1000))`, floored at 1, is the true ceiling of the true sum,
	// and it is what an auditor recomputes from a receipt (`chargeFormula: "exact-ceil-1"`).
	// The earlier float fold (`float-ceil-0`, multiply THEN divide, summed in the order
	// input, output, read, 5-minute write, 1-hour write) landed a hair above a whole number
	// on some inputs and the ceiling charged one extra usertoken (580 where the terms add to
	// exactly 579); it is no longer computed here, and a verifier keeps it for receipts written before it was replaced.
	return exactSum([
		{ count: inTok, ratePer1k: rates.inputPer1k },
		{ count: outTok, ratePer1k: rates.outputPer1k },
		{
			count: cacheReadTok,
			ratePer1k: effectiveCacheRate(rates.cacheReadPer1k, rates.inputPer1k),
		},
		{
			count: cacheWriteTok,
			less: write1hTok,
			ratePer1k: effectiveCacheRate(rates.cacheWritePer1k, rates.inputPer1k),
		},
		{ count: write1hTok, ratePer1k: effectiveCacheWrite1hRate(rates) },
		// A provider tool fee is one more term of the SAME sum, so the charge is still rounded once.
		...fees.map((fee) => ({ count: fee.count, ratePer1k: fee.ratePer1k })),
	]);
}

/**
 * Compute usertoken cost from explicit rates across all four token tiers.
 *
 * Applies the same non-finite/negative clamp and >=1 floor as estimateCost —
 * the floor is per-call and load-bearing (zero-amount ledger transfers are
 * invalid; it is what makes a {0,0}-rate local call settle at exactly 1
 * nominal usertoken).
 *
 * `cacheReadTokens`/`cacheWriteTokens` default to 0, so existing three-argument
 * callers are unaffected. The four tiers are expected to be DISJOINT — callers
 * pass a normalized usage snapshot in which cached tokens have already been
 * separated out of `inputTokens`, so nothing is double-counted here.
 *
 * Cache rates resolve per D1 via effectiveCacheRate: absent means inputPer1k,
 * never zero.
 *
 * `promptTokensFloor` (default 0) raises the prompt length a tiered row's tier is
 * chosen from, never the counts priced: the tier is the one for
 * max(`promptTokenCount` of these counts, the floor). It is for an INCOMPLETE usage
 * report, whose input may be missing and priced as 0: its partial counts must not land
 * on a cheaper tier than the prompt the request was authorized with. A complete report
 * never passes one, so it keeps its own tier exactly.
 *
 * `fees` (default none) are provider tool fees, each `count` uses at `ratePer1k` usertokens per 1,000 uses
 * (`ledger/tool-fees.ts`). They are terms of the same exact sum as the tokens, so tokens and fees are rounded up
 * together, once, and the 1-usertoken minimum is applied to the whole. With none, the result is what it always was.
 */
export function costFromRates(
	rates: ModelRates,
	inputTokens: number,
	outputTokens: number,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
	cacheWrite1hTokens = 0,
	promptTokensFloor = 0,
	fees: readonly ChargeTerm[] = [],
): number {
	return ceilCharge(
		tieredCostSum(
			rates,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			cacheWrite1hTokens,
			promptTokensFloor,
			fees,
		),
	);
}

/**
 * The same four-tier D1 resolution as `costFromRates`, WITHOUT the per-call
 * >=1 floor (spec D7). Settlement floors per call — that is correct there,
 * a real ledger transfer cannot be zero-amount. The streaming anomaly
 * detector's spend-velocity signal instead measures a continuous FLOW: it
 * evaluates this same tiered cost repeatedly against growing cumulative
 * counts to derive a $/min rate, and a per-call floor would clamp every
 * early (genuinely near-zero) sample up to the same 1-usertoken plateau —
 * exactly how a cache-read flood with near-zero fresh input/output computed
 * ~zero velocity pre-fix. Never use this for anything that debits the
 * ledger; it exists only for flow measurement.
 */
export function costFromRatesUnfloored(
	rates: ModelRates,
	inputTokens: number,
	outputTokens: number,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
	cacheWrite1hTokens = 0,
): number {
	return exactSumAsNumber(
		tieredCostSum(
			rates,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			cacheWrite1hTokens,
			0,
		),
	);
}

/**
 * Estimate cost in usertokens for a model call.
 * Returns at least 1 (floor to prevent zero-amount transfers).
 */
export function estimateCost(
	model: string,
	inputTokens: number,
	outputTokens: number,
	customRates?: Record<string, ModelRates>,
): number {
	return costFromRates(getModelRates(model, customRates), inputTokens, outputTokens);
}

// ── Scoped rate resolution (M2 local-model governance) ──

/** A matched model-pattern entry: the pattern key that won and its value. */
export interface ModelPatternMatch<T> {
	pattern: string;
	value: T;
}

/**
 * Match a model string against a record keyed by exact models or TRAILING-star
 * globs ("llama3.3*"; "*" matches everything). Exact match beats any glob;
 * among globs the longest prefix wins. This is the model-pattern matcher (A2) —
 * hostname patterns use a different leading-star syntax, implemented in detect.ts.
 *
 * Used by local.models, anomaly tokenRate.perModel.
 */
export function matchModelPattern<T>(
	model: string,
	patterns: Record<string, T>,
): ModelPatternMatch<T> | undefined {
	// Object.hasOwn guards against inherited Object.prototype keys
	// (model "constructor" must not resolve to a Function).
	if (Object.hasOwn(patterns, model)) {
		return { pattern: model, value: patterns[model] as T };
	}
	let best: ModelPatternMatch<T> | undefined;
	let bestLen = -1;
	for (const [pattern, value] of Object.entries(patterns)) {
		if (!pattern.endsWith("*")) continue;
		const prefix = pattern.slice(0, -1);
		if (model.startsWith(prefix) && prefix.length > bestLen) {
			best = { pattern, value };
			bestLen = prefix.length;
		}
	}
	return best;
}

/** Result of scope-aware rate resolution. */
export interface RateResolution {
	rates: ModelRates;
	scope: EndpointClass;
	costBasis: CostBasis;
	rateSource: RateSource;
	/** true when cloud scope missed custom+table and fell back. */
	unknown: boolean;
}

/**
 * Resolve rates for a model within an endpoint scope. Never throws —
 * unknownModelPolicy enforcement lives in the callers (govern/headless).
 *
 * Local scope: local.models exact match → longest trailing-* glob →
 * local.defaultRate (rateSource "local-default"). NEVER FALLBACK_RATE, never
 * the cloud table, never `unknown: true` (A5). costBasis is "usd-proxy" when
 * local.rateClass is "amortized-usd", else "nominal".
 *
 * Cloud scope: delegates to the existing getModelRates(model, customRates)
 * semantics, including the callers' pricing==="custom" gate on customRates;
 * costBasis "usd-proxy"; unknown=true iff the result came from FALLBACK_RATE.
 */
export function resolveRates(
	model: string,
	scope: EndpointClass,
	config: TrustConfig,
): RateResolution {
	if (scope === "local") {
		const costBasis: CostBasis =
			config.local.rateClass === "amortized-usd" ? "usd-proxy" : "nominal";
		const match = matchModelPattern(model, config.local.models);
		if (match !== undefined) {
			return {
				rates: flatRow(match.value),
				scope,
				costBasis,
				rateSource: "local-model",
				unknown: false,
			};
		}
		return {
			rates: flatRow(config.local.defaultRate),
			scope,
			costBasis,
			rateSource: "local-default",
			unknown: false,
		};
	}

	// Cloud scope — mirrors getModelRates(model, customRates) exactly, including
	// the pricing==="custom" gate applied at the existing govern/headless call sites.
	// Object.hasOwn guards both lookups so a model string like "constructor"/
	// "__proto__" resolves to FALLBACK_RATE, never an inherited prototype member.
	const customRates = config.pricing === "custom" ? config.customRates : undefined;
	if (customRates && Object.hasOwn(customRates, model)) {
		const custom = customRates[model];
		if (custom) {
			return {
				rates: flatRow(custom),
				scope,
				costBasis: "usd-proxy",
				rateSource: "custom",
				unknown: false,
			};
		}
	}

	const tableRates = lookupTableRates(model);
	if (tableRates) {
		return {
			rates: tableRates,
			scope,
			costBasis: "usd-proxy",
			rateSource: "table",
			unknown: false,
		};
	}

	return {
		rates: FALLBACK_RATE,
		scope,
		costBasis: "usd-proxy",
		rateSource: "fallback",
		unknown: true,
	};
}

/**
 * Estimate the block-level token count for a non-text content block.
 * Extracts textual payload where possible, falls back to serialised length.
 */
function estimateBlockTokens(block: Record<string, unknown>): number {
	let chars = 0;

	if (typeof block.text === "string") chars += (block.text as string).length;
	if (typeof block.content === "string") chars += (block.content as string).length;

	// Handle nested arrays (tool_result payloads)
	if (Array.isArray(block.content)) {
		for (const item of block.content as unknown[]) {
			if (typeof item === "string") {
				chars += item.length;
			} else if (item != null && typeof item === "object") {
				chars += JSON.stringify(item).length;
			}
		}
	}

	// Conservative fallback for unknown/binary shapes
	if (chars === 0) chars = JSON.stringify(block).length;

	return Math.ceil(chars / 4);
}

/**
 * The input-token estimate of a WHOLE request body: the UTF-8 byte length of every key and every
 * scalar (string, number, boolean) in it, at the estimator's own heuristic and margin
 * (bytes / 4 x 1.5). `body` is the plain-data snapshot `serializeRequest` makes, the body that is
 * sent, so nothing is skipped by name: a field an SDK adds later is counted by default, a
 * user-named prompt variable is text like any other, schema keys and numeric payloads are billed
 * and counted. Bytes, not UTF-16 chars, so non-ASCII text holds near what tokenizers bill. Iterative
 * (no recursion), and a JSON parse has no cycles.
 */
export function estimateBodyTokens(body: unknown): number {
	let bytes = 0;
	const stack: unknown[] = [body];
	while (stack.length > 0) {
		const value = stack.pop();
		if (typeof value === "string") {
			bytes += Buffer.byteLength(value, "utf8");
		} else if (typeof value === "number" || typeof value === "boolean") {
			bytes += String(value).length;
		} else if (Array.isArray(value)) {
			for (const item of value) stack.push(item);
		} else if (value !== null && typeof value === "object") {
			for (const [key, item] of Object.entries(value)) {
				bytes += Buffer.byteLength(key, "utf8");
				stack.push(item);
			}
		}
	}
	return Math.max(1, Math.ceil((bytes / 4) * 1.5));
}

/**
 * The input tokens a hold reserves: the prompt parts' estimate or the whole body's, whichever is
 * larger, so no hold shrinks on input. `snapshot` is the serialized request body (a governed call
 * without one is refused before it is held); undefined reads as the parts' estimate alone.
 */
export function holdInputTokens(promptParts: unknown[], snapshot: unknown): number {
	return Math.max(
		estimateInputTokens(promptParts),
		snapshot !== undefined ? estimateBodyTokens(snapshot) : 0,
	);
}

/** The output tokens a hold reserves when a request names no cap. */
export const DEFAULT_OUTPUT_HOLD = 4096;

/**
 * The output tokens a hold reserves: the cap the request names, per candidate, times the number
 * of candidates it asks for. A cap that is not a finite positive number, or a count that is not a
 * positive integer, reads as absent.
 * - Anthropic: `max_tokens`, which bounds thinking too (`budget_tokens` must be below it).
 * - OpenAI Responses: `max_output_tokens`, reasoning included.
 * - OpenAI chat: `max_completion_tokens`, else `max_tokens`, reasoning included, times `n`.
 * - Google: `maxOutputTokens` when it names one, per candidate. Google documents it as a hard
 *   cutoff on everything a response generates, thought tokens included
 *   (https://ai.google.dev/gemini-api/docs/thinking, "Token limits and max_output_tokens"), so
 *   the thinking budget is not added to it. With no cap, never below the default, and never below
 *   the thinking budget. Either way, times `candidateCount`.
 * Anything else: the cap if named, else the default.
 */
export function holdOutputTokens(
	kind: "anthropic" | "openai" | "google" | string,
	request: Record<string, unknown>,
	surface: "chat" | "responses" | "other" = "other",
): number {
	const cap = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
	const count = (value: unknown): number =>
		typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
	if (kind === "google") {
		const config = request.config;
		const c =
			config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
		const thinking =
			c.thinkingConfig !== null && typeof c.thinkingConfig === "object"
				? (c.thinkingConfig as Record<string, unknown>)
				: {};
		const perCandidate =
			cap(c.maxOutputTokens) ?? Math.max(DEFAULT_OUTPUT_HOLD, cap(thinking.thinkingBudget) ?? 0);
		return perCandidate * count(c.candidateCount);
	}
	if (kind === "openai" && surface === "chat") {
		return (
			(cap(request.max_completion_tokens) ?? cap(request.max_tokens) ?? DEFAULT_OUTPUT_HOLD) *
			count(request.n)
		);
	}
	return cap(request.max_output_tokens) ?? cap(request.max_tokens) ?? DEFAULT_OUTPUT_HOLD;
}

/**
 * Estimate input token count from a messages array.
 * Heuristic: ~4 chars/token with a 1.5x safety margin so the PENDING
 * hold exceeds actual cost in the vast majority of cases.
 */
export function estimateInputTokens(messages: unknown[]): number {
	if (!Array.isArray(messages)) return 1;

	let textChars = 0;
	let blockTokens = 0;

	for (const msg of messages) {
		if (msg == null || typeof msg !== "object") continue;
		const m = msg as Record<string, unknown>;

		// ~4 tokens per-message overhead (role, structure)
		textChars += 16;

		const content = m.content;
		if (typeof content === "string") {
			textChars += content.length;
		} else if (Array.isArray(content)) {
			for (const block of content) {
				if (block == null || typeof block !== "object") continue;
				const b = block as Record<string, unknown>;
				if (b.type === "text" && typeof b.text === "string") {
					textChars += (b.text as string).length;
				} else {
					blockTokens += estimateBlockTokens(b);
				}
			}
		}

		// Tool-call overhead
		if (typeof m.tool_call_id === "string") blockTokens += 10;
	}

	const textTokens = Math.ceil(textChars / 4);
	const raw = textTokens + blockTokens;

	// 1.5x safety margin
	return Math.max(1, Math.ceil(raw * 1.5));
}
