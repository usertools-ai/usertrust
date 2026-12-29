// The plugin's price table is core's, resolved: the plugin runs without an install step, so it
// cannot import core, and carries hooks/prices.mjs, generated here. After a change to core's
// pricing, write it again with `vitest run packages/claude-code-plugin/tests/daily-prices.test.ts --update`.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	costFromRates,
	effectiveCacheWrite1hRate,
	FALLBACK_RATE,
	getModelRates,
	type ModelRates,
	PRICING_TABLE,
	PRICING_TABLE_VERSION,
	resolveAppliedRates,
	supported1hTokens,
	supportsCacheWrite1h,
} from "../../core/src/ledger/pricing.js";
import { fromAnthropicUsage } from "../../core/src/ledger/usage.js";

const PRICES_FILE = join(import.meta.dirname, "..", "hooks", "prices.mjs");

/** Input, output, cache read, 5-minute write, 1-hour write. A model with no 1-hour rate has none to charge. */
function five(rates: ModelRates): string {
	const r = resolveAppliedRates(rates);
	const hour = supportsCacheWrite1h(rates, false)
		? effectiveCacheWrite1hRate(rates)
		: r.cacheWritePer1k;
	return `[${[r.inputPer1k, r.outputPer1k, r.cacheReadPer1k, r.cacheWritePer1k, hour].join(", ")}]`;
}

const row = (rates: ModelRates) =>
	rates.longPrompt === undefined
		? `[${five(rates)}]`
		: `[${five(rates)}, ${rates.longPrompt.thresholdTokens}, ${five(rates.longPrompt.rates)}]`;

function pricesFile(): string {
	return `// GENERATED from packages/core/src/ledger/pricing.ts (${PRICING_TABLE_VERSION}) by
// tests/daily-prices.test.ts, which fails when the two differ. Never edit it by hand.
//
// Usertokens ($0.0001) per 1,000 tokens: [input, output, cache read, 5-minute write, 1-hour write].
// A model whose price rises with the prompt has a second row, for a prompt longer than the number
// between them.

/** The rates of a model with no row: the dearest there are. */
export const FALLBACK = ${row(FALLBACK_RATE)};

export const PRICES = new Map([
${Object.entries(PRICING_TABLE)
	.map(([model, rates]) => `\t[${JSON.stringify(model)}, ${row(rates)}],`)
	.join("\n")}
]);
`;
}

// @ts-expect-error TS7016: the hooks are plain .mjs, without type declarations.
const { costOf } = (await import("../hooks/daily-usage.mjs")) as {
	costOf(model: unknown, usage: Record<string, unknown>): { cost: number; estimated: boolean };
};

/** What core charges for the same response. */
function coreCost(model: string, usage: Record<string, unknown>): number {
	const rates = getModelRates(model);
	const u = fromAnthropicUsage(usage);
	const known = rates !== FALLBACK_RATE;
	return costFromRates(
		rates,
		u.inputTokens,
		u.outputTokens,
		u.cacheReadTokens,
		u.cacheWriteTokens,
		supported1hTokens(rates, !known, u.cacheWrite1hTokens ?? 0),
	);
}

const USAGES: Array<Record<string, unknown>> = [
	{ input_tokens: 0, output_tokens: 0 },
	{ input_tokens: 1, output_tokens: 1 },
	{ input_tokens: 3, output_tokens: 777, cache_read_input_tokens: 338_123 },
	{ input_tokens: 9, output_tokens: 11, cache_creation_input_tokens: 40_001 },
	{
		input_tokens: 9,
		output_tokens: 11,
		cache_creation_input_tokens: 300,
		cache_creation: { ephemeral_5m_input_tokens: 101, ephemeral_1h_input_tokens: 199 },
	},
	// One-sided breakdowns: the rest of the write is of unstated length.
	{
		input_tokens: 9,
		output_tokens: 11,
		cache_creation_input_tokens: 300,
		cache_creation: { ephemeral_5m_input_tokens: 101 },
	},
	{
		input_tokens: 9,
		output_tokens: 11,
		cache_creation_input_tokens: 300,
		cache_creation: { ephemeral_1h_input_tokens: 101 },
	},
	// Either side of every long-prompt threshold.
	{ input_tokens: 99_999, output_tokens: 5, cache_read_input_tokens: 100_001 },
	{ input_tokens: 100_000, output_tokens: 5, cache_read_input_tokens: 100_001 },
	{ input_tokens: 900_000, output_tokens: 64_000, cache_read_input_tokens: 99_999 },
	// A null tier is an unused one.
	{ input_tokens: 5, output_tokens: 5, cache_read_input_tokens: null },
];

describe("the plugin's prices are core's", () => {
	it("hooks/prices.mjs is what core's table generates today", async () => {
		await expect(pricesFile()).toMatchFileSnapshot(PRICES_FILE);
	});

	it("every model costs what core charges, for every shape of usage", () => {
		const models = [...Object.keys(PRICING_TABLE), "claude-haiku-4-5-20251001", "no-such-model"];
		for (const model of models) {
			for (const usage of USAGES) {
				const label = `${model} ${JSON.stringify(usage)}`;
				expect(costOf(model, usage).cost, label).toBe(coreCost(model, usage));
			}
		}
	});

	it("each threshold is the last prompt at the lower price", () => {
		for (const [model, rates] of Object.entries(PRICING_TABLE)) {
			if (rates.longPrompt === undefined) continue;
			for (const past of [0, 1]) {
				const usage = { input_tokens: rates.longPrompt.thresholdTokens + past, output_tokens: 1 };
				expect(costOf(model, usage).cost, `${model} +${past}`).toBe(coreCost(model, usage));
			}
		}
	});

	it("every rate has at most three decimals, which the plugin's whole-number sum relies on", () => {
		for (const rates of [FALLBACK_RATE, ...Object.values(PRICING_TABLE)]) {
			for (const rate of JSON.parse(`[${row(rates).slice(1, -1)}]`).flat() as number[]) {
				expect(Math.round(rate * 1000) / 1000).toBe(rate);
			}
		}
	});

	it("only a model with no row is marked as an estimate", () => {
		const usage = { input_tokens: 10, output_tokens: 10 };
		expect(costOf("claude-sonnet-4-6", usage).estimated).toBe(false);
		expect(costOf("claude-haiku-4-5-20251001", usage).estimated).toBe(false);
		expect(costOf("claude-sonnet-4-6-other", usage).estimated).toBe(true);
		expect(costOf(undefined, usage).estimated).toBe(true);
	});
});
