// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `ledger/exact.ts`: the exact charge arithmetic.
 *
 * Three independent oracles hold it:
 *   1. `fixtures/charge-vectors.json`, written by `fixtures/charge-oracle.py` (stdlib Python, fractions). This file
 *      reads it and also REPRODUCES its calls from the seed, so the TypeScript generator below is tied to the Python one.
 *   2. A BigInt recompute in this file that parses each rate by a different route (`toFixed(6)`), run over 1,000,000
 *      seeded calls.
 *   3. The earlier float fold, kept here only as a POSITIVE CONTROL: the property run must see it differ from the exact
 *      answer at least once, or a run in which it never differs would prove nothing.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CHARGE_FORMULA,
	ceilCharge,
	chargeExact,
	exactSum,
	exactSumAsNumber,
	InexactRateError,
	isExactRate,
	LEGACY_CHARGE_FORMULA,
	RATE_PLACES,
} from "../../src/ledger/exact.js";
import {
	costFromRates,
	costFromRatesUnfloored,
	effectiveCacheWrite1hRate,
	effectiveCacheWriteRate,
	estimateCost,
	FALLBACK_RATE,
	getModelRates,
	type ModelRates,
	PRICING_TABLE,
	resolveAppliedRates,
} from "../../src/ledger/pricing.js";
import {
	MAX_PLAUSIBLE_TOKENS_PER_TIER,
	sanitizeUsage,
	withSupported1hTier,
} from "../../src/ledger/usage.js";

const HERE = import.meta.dirname;
const VECTORS = JSON.parse(
	readFileSync(join(HERE, "..", "fixtures", "charge-vectors.json"), "utf-8"),
) as {
	generator: string;
	seed: string;
	order: string[];
	cases: Vector[];
	divergent: Vector[];
};

interface Vector {
	counts: number[];
	rates: number[];
	exact: number;
	float: number;
}

const terms = (counts: readonly number[], rates: readonly number[]) =>
	counts.map((count, i) => ({ count, ratePer1k: rates[i] as number }));

/** The earlier arithmetic (`float-ceil-0`): multiply THEN divide, sum as floats in order, round up, floor at 1. */
function floatFold(counts: readonly number[], rates: readonly number[]): number {
	let sum = 0;
	for (let i = 0; i < counts.length; i++)
		sum += ((counts[i] as number) * (rates[i] as number)) / 1000;
	return Math.max(1, Math.ceil(sum));
}

/** A rate as a whole number of millionths, the form both languages can print identically. */
const rateUnits = (rate: number): string => BigInt(rate.toFixed(6).replace(".", "")).toString();

/** A second exact recompute: each rate is parsed through `toFixed(6)`, not through `String`, and a fractional count is
 *  doubled (exact in a double) until it is whole, instead of being read from its bits. */
function bigintCharge(counts: readonly number[], rates: readonly number[]): number {
	const parts = counts.map((c) => {
		let whole = c > 0 && Number.isFinite(c) ? c : 0;
		let shift = 0;
		while (!Number.isInteger(whole)) {
			whole *= 2;
			shift++;
		}
		return { whole: BigInt(whole), shift };
	});
	const finest = Math.max(0, ...parts.map((p) => p.shift));
	let numerator = 0n;
	for (let i = 0; i < parts.length; i++) {
		const units = BigInt((rates[i] as number).toFixed(6).replace(".", ""));
		numerator +=
			((parts[i] as { whole: bigint }).whole <<
				BigInt(finest - (parts[i] as { shift: number }).shift)) *
			units;
	}
	const denominator = 1_000_000_000n << BigInt(finest);
	const whole = (numerator + denominator - 1n) / denominator;
	return Number(whole < 1n ? 1n : whole);
}

// ── The generator: the same one `fixtures/charge-oracle.py` carries ──

const MASK = (1n << 64n) - 1n;
class SplitMix64 {
	private state: bigint;
	constructor(seed: bigint) {
		this.state = seed & MASK;
	}
	next(): bigint {
		this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK;
		let z = this.state;
		z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
		z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
		return z ^ (z >> 31n);
	}
	below(n: number): number {
		return Number(this.next() % BigInt(n));
	}
}

const COUNT_CEILINGS = [1, 100, 10_000, 1_000_000, 100_000_000];
const count = (rng: SplitMix64): number =>
	rng.below(4) === 0 ? 0 : rng.below(COUNT_CEILINGS[rng.below(COUNT_CEILINGS.length)] as number);
const rate = (rng: SplitMix64): number => {
	if (rng.below(8) === 0) return 0;
	const places = rng.below(7);
	const units = rng.below(10 ** (4 + places));
	return Number(`${units}e-${places}`);
};
function draw(rng: SplitMix64): [number[], number[]] {
	const counts = Array.from({ length: 5 }, () => count(rng));
	const rates = Array.from({ length: 5 }, () => rate(rng));
	return [counts, rates];
}
function drawRound(rng: SplitMix64): [number[], number[]] {
	const counts = Array.from({ length: 5 }, () => (rng.below(5) !== 0 ? 1000 * rng.below(2000) : 0));
	const rates = Array.from({ length: 5 }, () => {
		const places = 1 + rng.below(3);
		return Number(`${rng.below(10 ** (3 + places))}e-${places}`);
	});
	return [counts, rates];
}

describe("the golden vectors (written by charge-oracle.py)", () => {
	it("every call: chargeExact equals the oracle's exact charge", () => {
		expect(VECTORS.cases.length).toBeGreaterThan(2000);
		for (const v of VECTORS.cases) {
			expect(chargeExact(terms(v.counts, v.rates)), JSON.stringify(v)).toBe(v.exact);
		}
	});

	it("the oracle's float column is the earlier fold, and in the seeded vectors it is never below the exact answer", () => {
		for (const v of [...VECTORS.cases, ...VECTORS.divergent]) {
			expect(floatFold(v.counts, v.rates), JSON.stringify(v)).toBe(v.float);
			expect(v.float, JSON.stringify(v)).toBeGreaterThanOrEqual(v.exact);
		}
	});

	it("the divergent calls are real: float and exact differ by exactly one usertoken, and exact is the true ceiling", () => {
		expect(VECTORS.divergent.length).toBe(25);
		for (const v of VECTORS.divergent) {
			expect(v.float - v.exact, JSON.stringify(v)).toBe(1);
			expect(chargeExact(terms(v.counts, v.rates)), JSON.stringify(v)).toBe(v.exact);
			expect(bigintCharge(v.counts, v.rates), JSON.stringify(v)).toBe(v.exact);
		}
	});

	it("the Sonnet call that exposed the float fold charges 321, not 322", () => {
		const first = VECTORS.cases[0] as Vector;
		expect(first.counts).toEqual([607, 1062, 2800, 308, 2059]);
		expect(chargeExact(terms(first.counts, first.rates))).toBe(321);
		expect(first.float).toBe(322);
	});

	it("the TypeScript generator reproduces the Python one, call for call, from the seed", () => {
		const fixed = 16; // the hand-picked shapes that open the file
		const rng = new SplitMix64(BigInt(VECTORS.seed));
		for (let i = 0; i < 2000; i++) {
			const [counts, rates] = draw(rng);
			const v = VECTORS.cases[fixed + i] as Vector;
			expect({ counts, rates }, `random call ${i}`).toEqual({ counts: v.counts, rates: v.rates });
		}
		const found: Vector[] = [];
		while (found.length < VECTORS.divergent.length) {
			const [counts, rates] = drawRound(rng);
			const exact = bigintCharge(counts, rates);
			const float = floatFold(counts, rates);
			if (float !== exact) found.push({ counts, rates, exact, float });
		}
		expect(found).toEqual(VECTORS.divergent);
	});
});

describe("1,000,000 seeded calls against an independent BigInt recompute", () => {
	it("agrees on every call, and the float fold is seen to differ (the positive control)", () => {
		const rng = new SplitMix64(0xc0ffee0000000001n);
		let floatDiffered = 0;
		let floatLower = 0;
		const digest = createHash("sha256");
		const CALLS = 1_000_000;
		for (let i = 0; i < CALLS; i++) {
			// Half the calls are the round shape: that is where a float total meets a whole number.
			const [counts, rates] = i % 2 === 0 ? draw(rng) : drawRound(rng);
			const exact = chargeExact(terms(counts, rates));
			const oracle = bigintCharge(counts, rates);
			if (exact !== oracle)
				expect.fail(`call ${i}: ${JSON.stringify({ counts, rates })} ${exact} vs ${oracle}`);
			const float = floatFold(counts, rates);
			if (float !== exact) floatDiffered++;
			if (float < exact) floatLower++;
			if (i < 100_000)
				digest.update(`${counts.join(",")}|${rates.map(rateUnits).join(",")}|${exact}\n`);
		}
		expect(
			floatDiffered,
			"the float fold must differ somewhere, or this run proves nothing",
		).toBeGreaterThan(0);
		expect(
			floatLower,
			"in this seeded run the float fold was never below the exact answer (it can be, see exact.ts: tiny counts, six-decimal rates on very large sums)",
		).toBe(0);
		// The agreement pin: the proxy's own test generates the same first 100,000 calls with the same generator and pins
		// the same digest, so the two repositories are held to one list of answers without importing each other.
		expect(digest.digest("hex")).toBe(AGREEMENT_SHA256);
	}, 120_000); // timing: 120 s budget; the 1,000,000 calls took 13.6 s on a laptop at load 12 (about 6 s idle), 9x headroom; a coverage run slows a test up to 4x
});

/** sha256 of the first 100,000 calls of the seeded run above, as `counts|rate millionths|charge` lines. `charge-oracle.py --digest` computes the same figure. */
const AGREEMENT_SHA256 = "cd4a34e91704f1d81df71d593548bbc36dcc1606e5df425f77caa881aadc47ce";

describe("what a rate and a count are", () => {
	it("names the formulas", () => {
		expect(CHARGE_FORMULA).toBe("exact-ceil-1");
		expect(LEGACY_CHARGE_FORMULA).toBe("float-ceil-0");
		expect(RATE_PLACES).toBe(6);
	});

	it("refuses a rate it cannot price exactly", () => {
		for (const bad of [
			0.0000001,
			1e-7,
			0.1234567,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			1 / 3,
		]) {
			expect(() => exactSum([{ count: 1, ratePer1k: bad }]), String(bad)).toThrow(InexactRateError);
			expect(isExactRate(bad), String(bad)).toBe(false);
		}
	});

	it("accepts the finest rate, whole rates and large rates", () => {
		for (const good of [0, 0.000001, 0.5, 37.5, 30, 999.999999, 1e21]) {
			expect(isExactRate(good), String(good)).toBe(true);
		}
		expect(chargeExact([{ count: 1, ratePer1k: 0.000001 }])).toBe(1);
	});

	it("does not read the rate of a term that prices no tokens", () => {
		expect(
			chargeExact([
				{ count: 0, ratePer1k: Number.NaN },
				{ count: 1000, ratePer1k: 2 },
			]),
		).toBe(2);
		expect(
			chargeExact([
				{ count: Number.NaN, ratePer1k: 0.1234567 },
				{ count: 1000, ratePer1k: 2 },
			]),
		).toBe(2);
	});

	it("treats a count that is not finite and above zero as zero, and keeps a fractional count exact", () => {
		expect(chargeExact([{ count: -5, ratePer1k: 1000 }])).toBe(1);
		expect(chargeExact([{ count: Number.POSITIVE_INFINITY, ratePer1k: 1000 }])).toBe(1);
		// 0.4 of a token at 3000 per 1,000 is 1.2, so 2; 1001.2 tokens at 1000 per 1,000 is 1001.2, so 1002
		expect(chargeExact([{ count: 0.4, ratePer1k: 3000 }])).toBe(2);
		expect(chargeExact([{ count: 1001.2, ratePer1k: 1000 }])).toBe(1002);
		// a half token at 2 per 1,000 is 0.001: one, not the one a whole token would round to anyway
		expect(chargeExact([{ count: 1000.5, ratePer1k: 1 }])).toBe(2);
		// the case that matters: rounding the counts up first would give 656; the exact value gives 655
		expect(
			chargeExact([
				{ count: 16879.5, ratePer1k: 30 },
				{ count: 990.5, ratePer1k: 150 },
			]),
		).toBe(655);
		// the smallest positive double is a real, tiny count: it never overflows the denominator
		expect(chargeExact([{ count: 5e-324, ratePer1k: 999.999999 }])).toBe(1);
		expect(exactSumAsNumber(exactSum([{ count: 5e-324, ratePer1k: 1 }]))).toBeGreaterThanOrEqual(0);
	});

	it("a fractional count charges no more than the earlier float answer in these 200,000 seeded calls", () => {
		let state = 0x5eedn;
		const next = () => {
			state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
			return Number(state >> 11n) / 2 ** 53;
		};
		const rates = [30, 150, 3, 37.5, 60];
		let above = 0;
		for (let i = 0; i < 200_000; i++) {
			const counts = rates.map((_, j) => (j < 2 ? Math.floor(next() * 20000) + next() : 0));
			if (chargeExact(terms(counts, rates)) > floatFold(counts, rates)) above++;
		}
		expect(above).toBe(0);
	});

	it("floors at 1, rounds a total that is exactly whole to itself, and one millionth over rounds up", () => {
		expect(chargeExact([])).toBe(1);
		expect(chargeExact([{ count: 1000, ratePer1k: 1 }])).toBe(1);
		expect(chargeExact([{ count: 2000, ratePer1k: 1 }])).toBe(2);
		expect(chargeExact([{ count: 1000, ratePer1k: 1.000001 }])).toBe(2);
	});

	it("the order of the terms does not matter", () => {
		const a = [
			{ count: 607, ratePer1k: 30 },
			{ count: 1062, ratePer1k: 150 },
			{ count: 308, ratePer1k: 37.5 },
		];
		expect(chargeExact([...a].reverse())).toBe(chargeExact(a));
	});

	it("exactSumAsNumber keeps a true 0.03 as 0.03 and never rounds it to 1", () => {
		const sum = exactSum([{ count: 30, ratePer1k: 1 }]);
		expect(exactSumAsNumber(sum)).toBeCloseTo(0.03, 12);
		expect(ceilCharge(sum)).toBe(1);
	});

	it("a charge above 2^53 converts to the nearest double instead of throwing", () => {
		const huge = chargeExact([{ count: 2 ** 53, ratePer1k: 1_000_000 }]);
		expect(Number.isFinite(huge)).toBe(true);
		expect(huge).toBeGreaterThan(2 ** 53);
	});
});

describe("a count taken off a count, and a sum converted to a flow figure", () => {
	it("the 5-minute share is the writes less the 1-hour share, exactly: a 1-hour share of 0.3 does not raise a write at equal rates", () => {
		const rates = { inputPer1k: 1, outputPer1k: 1, cacheWritePer1k: 1, cacheWrite1hPer1k: 1 };
		// 1000 - 0.3 is the double 999.7, whose value plus 0.3 is just above 1000: as a float subtraction this charged 2.
		expect(costFromRates(rates, 0, 0, 0, 1000, 0.3)).toBe(1);
		expect(costFromRates(rates, 0, 0, 0, 1000, 0)).toBe(1);
		expect(costFromRates(rates, 0, 0, 0, 1000, 300)).toBe(1);
		expect(
			chargeExact([
				{ count: 1000, less: 0.3, ratePer1k: 1 },
				{ count: 0.3, ratePer1k: 1 },
			]),
		).toBe(1);
	});

	it("`less` takes the exact value off: (a - b) + b prices as a, and a difference not above zero prices nothing", () => {
		let state = 0x1e55n;
		const next = () => {
			state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
			return Number(state >> 11n) / 2 ** 53;
		};
		for (let i = 0; i < 20_000; i++) {
			const a = Math.floor(next() * 5000) + next();
			const b = next() * a;
			const split = exactSum([
				{ count: a, less: b, ratePer1k: 3 },
				{ count: b, ratePer1k: 3 },
			]);
			const whole = exactSum([{ count: a, ratePer1k: 3 }]);
			// Equal as fractions: cross-multiplied.
			expect(split.numerator * whole.denominator, `${a} less ${b}`).toBe(
				whole.numerator * split.denominator,
			);
		}
		expect(exactSum([{ count: 5, less: 5, ratePer1k: 1 }]).numerator).toBe(0n);
		expect(exactSum([{ count: 5, less: 9, ratePer1k: 1 }]).numerator).toBe(0n);
	});

	it("exactSumAsNumber is the double nearest the exact value", () => {
		// 100 tokens at 1 per 1,000 is 0.1, not 0.09999999999999998; at 60 a minute it is 6.
		expect(costFromRatesUnfloored({ inputPer1k: 1, outputPer1k: 1 }, 100, 0)).toBe(0.1);
		expect(costFromRatesUnfloored({ inputPer1k: 1, outputPer1k: 1 }, 100, 0) * 60).toBe(6);
		expect(costFromRatesUnfloored({ inputPer1k: 1, outputPer1k: 1 }, 1000, 0)).toBe(1);
		let state = 0xf10n;
		const next = () => {
			state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
			return Number(state >> 11n) / 2 ** 53;
		};
		for (let i = 0; i < 100_000; i++) {
			const count = Math.floor(next() * 1e8);
			const rate = Math.round(next() * 5e6) / 1e3;
			const sum = exactSum([{ count, ratePer1k: rate }]);
			// The decimal text of numerator / 10^9 is exact; Number() of a decimal string rounds to nearest.
			const digits = sum.numerator.toString().padStart(10, "0");
			const text = `${digits.slice(0, -9)}.${digits.slice(-9)}`;
			expect(exactSumAsNumber(sum), `${count} x ${rate}`).toBe(Number(text));
		}
		expect(exactSumAsNumber({ numerator: 0n, denominator: 1000n })).toBe(0);
	});

	it("exact.ts opens with the licence and copyright lines, like every other file under src", () => {
		const head = readFileSync(join(HERE, "..", "..", "src", "ledger", "exact.ts"), "utf-8").split(
			"\n",
		);
		expect(head[0]).toBe("// SPDX-License-Identifier: Apache-2.0");
		expect(head[1]).toBe("// Copyright 2026 Usertools, Inc.");
	});
});

describe("where the exact charge is ABOVE the earlier float fold (it is the true ceiling, and the fold dropped a fraction)", () => {
	// Each case: the float fold lands at or below a whole number the true sum is a hair above. The code is right and the
	// earlier answer was the low one. These are the only shapes found; none can occur with a price-table rate under the
	// plausibility ceiling (at most 100,000,000 tokens in any one tier): the bound after the sweep below shows it, and the sweep
	// only samples.
	it("a count of 5e-324 tokens on top of exactly 2 usertokens: 3, where the fold gave 2", () => {
		const counts = [2000, 5e-324];
		const rates = [1, 1];
		expect(floatFold(counts, rates)).toBe(2);
		expect(chargeExact(terms(counts, rates))).toBe(3);
		expect(costFromRates({ inputPer1k: 1, outputPer1k: 1 }, 2000, 5e-324)).toBe(3);
	});

	it("a request that holds 1e-300 output tokens beside 1,000 input tokens (claude-sonnet-4-6): 31, where the fold gave 30", () => {
		expect(estimateCost("claude-sonnet-4-6", 1000, 1e-300)).toBe(31);
	});

	it("whole counts with a custom six-decimal rate on a sum of about nine million usertokens: one higher", () => {
		const counts = [36_824_849];
		const rates = [257.777649];
		expect(floatFold(counts, rates)).toBe(9_492_623);
		expect(chargeExact(terms(counts, rates))).toBe(9_492_624);
		expect(bigintCharge(counts, rates)).toBe(9_492_624);
	});

	it("no row of the price table rises, at counts up to the plausibility ceiling, over a seeded sweep", () => {
		let state = 0x7ab1en;
		const next = () => {
			state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
			return Number(state >> 11n) / 2 ** 53;
		};
		const count = () =>
			next() < 0.1 ? 0 : Math.max(1, Math.floor(Math.exp(next() * Math.log(1e8))));
		let calls = 0;
		let rose = 0;
		const rows = Object.values(PRICING_TABLE).flatMap((row) =>
			row.longPrompt === undefined ? [row] : [row, row.longPrompt.rates],
		);
		for (const row of rows) {
			const rates = [
				row.inputPer1k,
				row.outputPer1k,
				resolveAppliedRates(row).cacheReadPer1k,
				effectiveCacheWriteRate(row),
				effectiveCacheWrite1hRate(row),
			];
			for (let i = 0; i < 3_000; i++) {
				const counts = rates.map(() => count());
				calls++;
				if (chargeExact(terms(counts, rates)) > floatFold(counts, rates)) rose++;
			}
		}
		expect(calls).toBeGreaterThan(200_000);
		expect(rose).toBe(0);
	});
});

describe("a built-in row with no 1-hour rate: a reported 1-hour share is ignored on the settle path, not priced from a derived rate", () => {
	// govern.ts and headless.ts pass every snapshot through withSupported1hTier(snapshot, rates, rateSource !== "table")
	// before it is priced, and that predicate is false for a built-in row with no 1-hour rate of its own.
	const row = PRICING_TABLE["gpt-4o"] as ModelRates;
	const reported = sanitizeUsage({
		inputTokens: 0,
		outputTokens: 0,
		cacheWriteTokens: 100_000,
		cacheWrite1hTokens: 60_000,
		source: "provider",
	});

	it("the row has no 1-hour rate, and the share is dropped before pricing while the write total stays", () => {
		expect(row.cacheWrite1hPer1k).toBeUndefined();
		const settled = withSupported1hTier(reported, row, false);
		expect(settled.cacheWrite1hTokens).toBeUndefined();
		expect(settled.cacheWriteTokens).toBe(100_000);
		// the whole write total prices at the single write rate
		const priced = costFromRates(
			row,
			0,
			0,
			0,
			settled.cacheWriteTokens,
			settled.cacheWrite1hTokens ?? 0,
		);
		expect(priced).toBe(costFromRates(row, 0, 0, 0, 100_000, 0));
	});

	it("control: priced WITHOUT that gate, the same share derives a dearer 1-hour rate, so the gate is what ignores it", () => {
		expect(costFromRates(row, 0, 0, 0, 100_000, 60_000)).toBeGreaterThan(
			costFromRates(row, 0, 0, 0, 100_000, 0),
		);
	});

	it("a custom row for the same model keeps the share (operator-owned rates derive a 1-hour rate)", () => {
		expect(withSupported1hTier(reported, row, true).cacheWrite1hTokens).toBe(60_000);
	});
});

describe("the bound: with whole counts and the built-in rates the exact charge is never above the float charge", () => {
	// "Plausible" here means at most MAX_PLAUSIBLE_TOKENS_PER_TIER (100,000,000) tokens in any one tier (usage.ts): a usage
	// report above it is not charged as reported. `costFromRates` itself has no ceiling, so the claim is about counts under it.
	//
	// Why a bound exists. Take rates of at most `d` decimal places per 1,000 tokens and whole counts: the exact sum S is a
	// whole number of steps of 10^-(d+3) usertokens. The exact charge is above the float one only if the float sum lands at or
	// below a whole number N while S is above it, so S is at least N + one step and the float fold must have lost one step.
	// Each term takes three roundings (the rate's nearest double, the multiply, the divide) and each add one, so for `t`
	// terms the fold loses at most about (t + 2) x 2^-53 x S. No rise is possible while S < 10^-(d+3) / ((t + 2) x 2^-53).
	const TERMS = 5; // input, output, cache read, 5-minute cache write, 1-hour cache write
	const bound = (places: number, terms: number): number =>
		(10 ** -(places + 3) * 2 ** 53) / (terms + 2);
	const decimalPlaces = (rate: number): number => {
		const [mantissa = "", exponent = "0"] = String(rate).split("e");
		return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
	};
	const rateSets = [
		...Object.entries(PRICING_TABLE).flatMap(([model, row]) =>
			row.longPrompt === undefined
				? [[model, row] as const]
				: [[model, row] as const, [`${model} (long prompt)`, row.longPrompt.rates] as const],
		),
		["the fallback rate", FALLBACK_RATE] as const,
	];

	it("the largest sum a set of rates can reach under the ceiling is below that set's own bound, for every row, tier and the fallback", () => {
		let smallestMargin = Number.POSITIVE_INFINITY;
		for (const [name, row] of rateSets) {
			const read = resolveAppliedRates(row).cacheReadPer1k;
			const rates = [
				row.inputPer1k,
				row.outputPer1k,
				read,
				effectiveCacheWriteRate(row),
				effectiveCacheWrite1hRate(row),
			];
			const places = Math.max(...rates.map(decimalPlaces));
			// the 1-hour writes are held to the total cache writes, so the two write terms share one tier's tokens
			const largest =
				(MAX_PLAUSIBLE_TOKENS_PER_TIER / 1000) *
				((rates[0] as number) +
					(rates[1] as number) +
					(rates[2] as number) +
					Math.max(rates[3] as number, rates[4] as number));
			expect(largest, name).toBeLessThan(bound(places, TERMS));
			smallestMargin = Math.min(smallestMargin, bound(places, TERMS) / largest);
		}
		expect(rateSets.length).toBeGreaterThan(50);
		expect(smallestMargin).toBeGreaterThan(1);
	});

	it("control: a bound with fewer places per rate is smaller, and the six-place rise that was pinned sits above its own", () => {
		expect(bound(6, 1)).toBeLessThan(bound(2, 5));
		// 36,824,849 tokens at 257.777649 add up to about 9.49 million usertokens, and the float fold gave one less
		expect((36_824_849 * 257.777649) / 1000).toBeGreaterThan(bound(6, 1));
	});

	it("at six places, where rises are real, the worst case below the bound never rises, and above it one does", () => {
		const modulus = 1_000_000_000n;
		const inverse = (a: bigint): bigint => {
			let [r0, r1, t0, t1] = [modulus, a % modulus, 0n, 1n];
			while (r1 !== 0n) {
				const q = r0 / r1;
				[r0, r1] = [r1, r0 - q * r1];
				[t0, t1] = [t1, t0 - q * t1];
			}
			return ((t0 % modulus) + modulus) % modulus;
		};
		let inside = 0;
		let aboveRises = 0;
		for (const rate of [0.123457, 0.999999, 1.000003, 3.333333, 7.777777, 33.333333]) {
			const units = BigInt(Math.round(rate * 1e6));
			expect(units % 2n !== 0n && units % 5n !== 0n, `${rate} shares no factor with 10`).toBe(true);
			// a count n with n x units = 1 (mod 1e9) leaves the sum exactly one step (1e-9) above a whole number
			const first = inverse(units);
			for (let j = 0n; j < 3000n; j++) {
				const n = first + j * modulus;
				const sum = (Number(n) * rate) / 1000;
				const exact = chargeExact([{ count: Number(n), ratePer1k: rate }]);
				const rose = exact > floatFold([Number(n)], [rate]);
				if (sum < bound(6, 1)) {
					inside++;
					expect(rose, `${n} tokens at ${rate}`).toBe(false);
				} else if (rose) {
					aboveRises++;
				}
			}
		}
		expect(inside).toBeGreaterThan(20);
		expect(aboveRises).toBeGreaterThan(0);
	});
});

describe("the price table cannot be edited by a caller, so a settle never meets a rate it cannot add up", () => {
	it("every row, every tier and the table itself are frozen, and an edit to a row from getModelRates does not take", () => {
		expect(Object.isFrozen(PRICING_TABLE)).toBe(true);
		expect(Object.isFrozen(FALLBACK_RATE)).toBe(true);
		let tiered = 0;
		for (const [model, row] of Object.entries(PRICING_TABLE)) {
			expect(Object.isFrozen(row), model).toBe(true);
			if (row.longPrompt !== undefined) {
				tiered++;
				expect(Object.isFrozen(row.longPrompt), `${model} tier`).toBe(true);
				expect(Object.isFrozen(row.longPrompt.rates), `${model} tier rates`).toBe(true);
			}
		}
		// Positive control: some rows do carry a tier, so the tier checks above ran.
		expect(tiered).toBeGreaterThan(0);
		const row = getModelRates("claude-sonnet-4-6") as { inputPer1k: number };
		const before = row.inputPer1k;
		expect(() => {
			row.inputPer1k = 0.0000001;
		}).toThrow(TypeError);
		expect(getModelRates("claude-sonnet-4-6").inputPer1k).toBe(before);
		expect(costFromRates(getModelRates("claude-sonnet-4-6"), 1000, 1000, 0, 0, 0)).toBeGreaterThan(
			0,
		);
	});
});

describe("a rate that is only floating-point noise away from a six-place decimal is read as that decimal", () => {
	const bits = (x: number): bigint => {
		const view = new DataView(new ArrayBuffer(8));
		view.setFloat64(0, x);
		return view.getBigUint64(0);
	};
	const fromBits = (b: bigint): number => {
		const view = new DataView(new ArrayBuffer(8));
		view.setBigUint64(0, b);
		return view.getFloat64(0);
	};
	const unitsOf = (rate: number): bigint => exactSum([{ count: 1, ratePer1k: rate }]).numerator;

	it("the rates the earlier `usertrust init` wrote load and charge exactly as the decimals they stand for", () => {
		// `dollars * 10`: 0.07 -> 0.7000000000000001, 0.57 -> 5.699999999999999 (0.3 -> 3 is already clean).
		const cases: Array<[number, number]> = [
			[0.07 * 10, 0.7],
			[0.57 * 10, 5.7],
			[0.1 + 0.2, 0.3],
			[0.3 * 3, 0.9],
			[0.1 * 3, 0.3],
		];
		for (const [noisy, clean] of cases) {
			expect(noisy, `${noisy} is a noisy value`).not.toBe(clean);
			expect(isExactRate(noisy), String(noisy)).toBe(true);
			expect(unitsOf(noisy), String(noisy)).toBe(unitsOf(clean));
			for (const count of [1, 7, 1000, 123_456, 9_999_999]) {
				expect(chargeExact([{ count, ratePer1k: noisy }]), `${count} x ${noisy}`).toBe(
					chargeExact([{ count, ratePer1k: clean }]),
				);
				expect(costFromRates({ inputPer1k: noisy, outputPer1k: noisy }, count, count)).toBe(
					costFromRates({ inputPer1k: clean, outputPer1k: clean }, count, count),
				);
			}
		}
		expect(
			costFromRates({ inputPer1k: 0.07 * 10, outputPer1k: 0.3 * 10 }, 1_000_000, 1_000_000),
		).toBe(3700);
	});

	it("a rate genuinely finer than six places is still refused", () => {
		for (const bad of [
			0.1234567, 1e-7, 0.0000015, 6.0000001, 0.0000005, 5e-324, 1e-300, 123.4567891,
		]) {
			expect(isExactRate(bad), String(bad)).toBe(false);
			expect(() => exactSum([{ count: 1, ratePer1k: bad }]), String(bad)).toThrow(InexactRateError);
		}
	});

	it("within four doubles of a six-place decimal is read as it, five or more is refused (10,000 seeded decimals)", () => {
		let state = 0x401en;
		const next = () => {
			state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
			return Number(state >> 11n) / 2 ** 53;
		};
		for (let i = 0; i < 10_000; i++) {
			const units = Math.floor(next() * 1_000_000_000) + 1; // 0.000001 .. 1000
			const decimal = Number(
				`${Math.floor(units / 1_000_000)}.${String(units % 1_000_000).padStart(6, "0")}`,
			);
			const base = bits(decimal);
			for (let k = -4n; k <= 4n; k++) {
				const rate = fromBits(base + k);
				expect(isExactRate(rate), `${decimal} ${k > 0n ? "+" : ""}${k} doubles`).toBe(true);
				expect(unitsOf(rate), `${decimal} ${k > 0n ? "+" : ""}${k} doubles`).toBe(BigInt(units));
			}
			for (const k of [-5n, 5n]) {
				const rate = fromBits(base + k);
				expect(isExactRate(rate), `${decimal} ${k > 0n ? "+" : ""}${k} doubles`).toBe(false);
			}
		}
	}, 30_000); // timing: 30 s budget; this test took 1.4 to 2.7 s in CI, 3.2 s on the release leg and 5.1 s and 5.3 s on the release rebuild leg (two attempts), against vitest's 5 s default

	it("the error says what is refused and what is read as the nearby decimal", () => {
		let message = "";
		try {
			exactSum([{ count: 1, ratePer1k: 0.1234567 }]);
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toContain("0.1234567");
		expect(message).toContain("more than 6 decimal places");
		expect(message).toContain("binary floating-point noise");
	});
});

describe("a rate the call does not use: what refuses it and what does not", () => {
	// A row whose INPUT rate is finer than six places (seven here), with no cache-read rate of its own.
	const fineInput = { inputPer1k: 0.1234567, outputPer1k: 3 };

	it("a call with output tokens only is charged: the fine input rate prices no tokens, so it is never read", () => {
		expect(costFromRates(fineInput, 0, 1000)).toBe(3);
	});

	it("a call with cache-read tokens and no input tokens is refused: the cache read is priced from the input rate", () => {
		expect(() => costFromRates(fineInput, 0, 0, 1000)).toThrow(InexactRateError);
	});

	it("the same call on a row with a cache-read rate of its own is charged", () => {
		expect(costFromRates({ ...fineInput, cacheReadPer1k: 0.5 }, 0, 0, 1000)).toBe(1);
	});

	it("a call with 1-hour cache-write tokens only is refused for the 5-minute write rate when that rate is the larger of the two it is priced from", () => {
		// the 1-hour rate a row does not write is the larger of the 5-minute write rate and twice the input rate
		const fineWrite = { inputPer1k: 0.01, outputPer1k: 3, cacheWritePer1k: 0.1234567 };
		expect(() => costFromRates(fineWrite, 0, 0, 0, 1000, 1000)).toThrow(InexactRateError);
		expect(costFromRates({ ...fineWrite, cacheWrite1hPer1k: 2 }, 0, 0, 0, 1000, 1000)).toBe(2);
		// when twice the input rate is the larger, the fine 5-minute rate prices nothing and is never read
		expect(costFromRates({ ...fineWrite, inputPer1k: 1 }, 0, 0, 0, 1000, 1000)).toBe(2);
	});

	it("an input rate of 0.0000005 prices a 1-hour write without refusal, because twice it is six places; the 5-minute write and the cache read still refuse", () => {
		const half = { inputPer1k: 0.0000005, outputPer1k: 3 };
		// 1-hour rate = the larger of the 5-minute write rate (the input rate, never checked here) and twice the input rate
		expect(effectiveCacheWrite1hRate(half)).toBe(0.000001);
		expect(costFromRates(half, 0, 0, 0, 1000, 1000)).toBe(1);
		expect(() => costFromRates(half, 0, 0, 0, 1000)).toThrow(InexactRateError);
		expect(() => costFromRates(half, 0, 0, 1000)).toThrow(InexactRateError);
	});

	it("a call with 5-minute cache-write tokens and no input tokens is refused too, and with a rate of its own it is charged", () => {
		expect(() => costFromRates(fineInput, 0, 0, 0, 1000)).toThrow(InexactRateError);
		expect(costFromRates({ ...fineInput, cacheWritePer1k: 1.25 }, 0, 0, 0, 1000)).toBe(2);
	});
});
