// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Exact whole-number charge arithmetic: the ONE place a charge is added up and rounded.
 *
 * A charge is `max(1, ceil( sum over tiers of count x ratePer1k / 1000 ))`. This module computes that sum with
 * integers only, so there is exactly one division and one rounding, at the very end, and the answer is the true
 * mathematical ceiling of the true sum. It has no imports, so that `packages/verify` can carry a byte-identical copy of
 * this file (the auditor's recompute must not import the code it audits; see AGENTS.md, "Mirrored files").
 *
 * Why: the earlier arithmetic added each `(count * rate) / 1000` as a binary float and then rounded the total UP. When
 * the true total was a whole number the float total could land a hair above it, and the round-up charged one whole extra
 * usertoken (a charge of 580 where the terms add up to exactly 579). Every error seen in real records ran against the
 * payer. The float total can also land a hair BELOW a whole number, and there the exact charge is one usertoken higher
 * than the float one was: when the true sum is a whole number plus a fraction smaller than the float total can hold, the
 * float fold dropped the fraction and this one keeps it. Cases found, not limits: a count of 5e-324 tokens; whole counts
 * with a custom six-decimal rate on a sum of about 6.4 million usertokens (and one of about nine million, pinned in
 * the tests); whole counts with a custom five-decimal rate on a sum of about 69 million. With the rates in the price
 * table (at most two decimals) and whole counts of at most 100,000,000 tokens in any one tier (the plausibility ceiling,
 * `MAX_PLAUSIBLE_TOKENS_PER_TIER` in `usage.ts`) that cannot happen: a rise needs the float fold to lose one whole step of
 * the sum, which it cannot do until the sum is far above the largest one those counts reach at those rates (the test of
 * the bound in `exact.test.ts` derives that line from each row's own rates and checks every row). The claim stops there:
 * `costFromRates` itself has no ceiling, a fractional count is outside it, and a custom rate is not covered. The float
 * rule survives as the named formula `float-ceil-0`, kept only so a receipt written before this one still verifies;
 * every charge now is `exact-ceil-1`.
 *
 * What a rate is: a decimal with at most {@link RATE_PLACES} places, read from its shortest round-trip text (the text
 * `String(rate)` gives, which Python `repr` and Go `strconv.FormatFloat(x, 'g', -1, 64)` reproduce). A value that is only
 * binary floating-point noise away from such a decimal is read AS that decimal: a rate within {@link NOISE_ULPS}
 * representable doubles of the double nearest a six-place decimal (0.7000000000000001, which `0.07 * 10` gives, is read as
 * 0.7). A rate genuinely finer than that (0.1234567, 1e-7), a negative rate and a non-finite rate cannot be priced
 * exactly and throw {@link InexactRateError}; the config schema refuses them at load, so this is a backstop and not a
 * user-facing path. A rate that prices no tokens is never checked, so a tier with no tokens of its own does not refuse
 * the call. A cache tier with no rate of its own is priced from the row's other rates (cache read and the 5-minute write
 * from the input rate; a 1-hour write from the larger of the 5-minute write rate and twice the input rate), so a call
 * whose only tokens are in such a tier can still be refused for the rate it is priced from.
 *
 * What a count is: the exact value the number holds. A count that is not finite and above zero is zero (the same clamp
 * every caller applies). A fractional count (a request's `max_tokens: 100.5`, an estimate passed to `estimateCost`) is
 * NOT rounded: a double is a whole number over a power of two, so its exact value goes into the sum as that fraction, and
 * the one rounding at the end still decides the charge. Rounding a count up first raised a charge above what the
 * earlier arithmetic gave for the same inputs in about a third of the fractional cases measured, so it is not done.
 * Keeping the count exact gives the true ceiling of the true sum, which can still be one usertoken above the float fold
 * where the float fold dropped a fraction (see above). A whole count has no fraction, so the sum's denominator is
 * unchanged for every call a provider reports.
 */

/** The finest rate a charge is computed from: six decimal places per 1,000 tokens. */
export const RATE_PLACES = 6;

/**
 * How many representable doubles a rate may sit from the double nearest a six-place decimal and still be read as that
 * decimal. The old `usertrust init` stored `dollars * 10`, which is off by one or two doubles (0.07 gives 0.7000000000000001,
 * 0.57 gives 5.699999999999999), and a vault it wrote must keep loading.
 */
export const NOISE_ULPS = 4n;

/** The name a receipt and a chain event give to this arithmetic. */
export const CHARGE_FORMULA = "exact-ceil-1" as const;

/** The name of the arithmetic every record written before {@link CHARGE_FORMULA} was priced with. */
export const LEGACY_CHARGE_FORMULA = "float-ceil-0" as const;

/** One metered quantity and the per-1,000-token rate it is priced at. */
export interface ChargeTerm {
	readonly count: number;
	/**
	 * A count taken off `count` EXACTLY before it is priced (the 5-minute cache write is the writes less the 1-hour share).
	 * The subtraction is done on the exact values the two numbers hold, never on doubles, so `(a - b) + b` prices as `a`
	 * even when `b` is not whole. A term whose difference is not above zero prices nothing.
	 */
	readonly less?: number;
	readonly ratePer1k: number;
}

/**
 * The exact value of a charge before it is rounded: `numerator / denominator`, both whole numbers. The denominator is
 * 1,000 tokens times 10^RATE_PLACES, times 2^k where k is the finest binary fraction among the counts (zero when every
 * count is whole, which is every count a provider reports).
 */
export interface ExactSum {
	readonly numerator: bigint;
	readonly denominator: bigint;
}

/** A rate that cannot be priced exactly: more than {@link RATE_PLACES} places, negative, or not finite. */
export class InexactRateError extends RangeError {
	readonly rate: number;

	constructor(rate: number, reason: string) {
		super(`rate ${String(rate)} cannot be priced exactly: ${reason}`);
		this.name = "InexactRateError";
		this.rate = rate;
	}
}

const RATE_SCALE = 10n ** BigInt(RATE_PLACES);
const DENOMINATOR = 1000n * RATE_SCALE;

/** `String(x)` for a finite number >= 0: digits, an optional fraction, an optional exponent. */
const NUMBER_TEXT = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/;

const bitsOf = (x: number): bigint => {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	return view.getBigUint64(0);
};

/**
 * The six-place decimal a rate is only floating-point noise away from, as a number, or the rate itself when it is not
 * within {@link NOISE_ULPS} doubles of one. `toFixed` rounds the exact value the double holds, and the distance is counted
 * on the doubles' bit patterns (for non-negative finite numbers they are ordered like the numbers).
 */
function noiseFree(rate: number): number {
	const nearest = Number(rate.toFixed(RATE_PLACES));
	// A rate that rounds to zero is never read as zero: a few doubles above 0 are denormals, not rounding noise.
	if (nearest === 0) return rate;
	const gap = bitsOf(rate) - bitsOf(nearest);
	return (gap < 0n ? -gap : gap) <= NOISE_ULPS ? nearest : rate;
}

/** A rate, as a whole number of 10^-RATE_PLACES units. */
function rateUnits(rate: number, original: number = rate): bigint {
	if (!Number.isFinite(rate)) throw new InexactRateError(rate, "it is not finite");
	if (rate < 0) throw new InexactRateError(rate, "it is negative");
	const match = NUMBER_TEXT.exec(String(rate));
	if (match === null) throw new InexactRateError(rate, "its text is not a plain decimal");
	const whole = match[1] as string;
	const fraction = match[2] ?? "";
	const exponent = match[3] === undefined ? 0 : Number(match[3]);
	// The shortest round-trip text carries no trailing zero, so every place it names is a place the rate has.
	const places = fraction.length - exponent;
	if (places > RATE_PLACES) {
		const clean = noiseFree(rate);
		if (clean !== rate) return rateUnits(clean, original);
		throw new InexactRateError(
			original,
			`it has more than ${RATE_PLACES} decimal places (a rate finer than that is refused; a value that is only binary floating-point noise away from a ${RATE_PLACES}-place decimal is read as that decimal)`,
		);
	}
	return BigInt(whole + fraction) * 10n ** BigInt(RATE_PLACES - places);
}

/**
 * Whether a rate can be priced exactly: finite, not negative, at most {@link RATE_PLACES} places, or only floating-point
 * noise away from a decimal that has. The config schema and openshell call this to refuse a custom rate before any call,
 * so a rate that {@link exactSum} would throw on never reaches one.
 */
export function isExactRate(rate: number): boolean {
	try {
		rateUnits(rate);
		return true;
	} catch {
		return false;
	}
}

/**
 * The number a rate is priced as: the rate itself, or the six-place decimal it is only floating-point noise away from
 * (0.7000000000000001 is 0.7), or `undefined` when it cannot be priced exactly. The config schema stores this value, so
 * a rate that loads is the rate every receipt shows and every charge uses.
 */
export function pricedRate(rate: number): number | undefined {
	return isExactRate(rate) ? noiseFree(rate) : undefined;
}

/** A count as `mantissa / 2^shift`, exactly: zero unless finite and above zero. */
function countParts(count: number): { mantissa: bigint; shift: number } {
	if (!Number.isFinite(count) || count <= 0) return { mantissa: 0n, shift: 0 };
	if (Number.isInteger(count)) return { mantissa: BigInt(count), shift: 0 };
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, count);
	const bits = view.getBigUint64(0);
	const biased = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & ((1n << 52n) - 1n);
	// value = mantissa x 2^(exponent - 1075); a non-integer double always has an exponent below 1075, so the shift is > 0.
	const exponent = biased === 0 ? 1 : biased;
	return { mantissa: biased === 0 ? fraction : fraction | (1n << 52n), shift: 1075 - exponent };
}

/** A term's count, `count - less`, as `mantissa / 2^shift`, exactly. The mantissa is not above zero for a term that prices nothing. */
function termCount(term: ChargeTerm): { mantissa: bigint; shift: number } {
	const whole = countParts(term.count);
	if (term.less === undefined) return whole;
	const off = countParts(term.less);
	const shift = Math.max(whole.shift, off.shift);
	return {
		mantissa:
			(whole.mantissa << BigInt(shift - whole.shift)) - (off.mantissa << BigInt(shift - off.shift)),
		shift,
	};
}

/**
 * The exact sum of `count x ratePer1k / 1000` over the terms, unrounded. The order of the terms does not matter: integer
 * addition is associative. A term with no tokens contributes exactly zero and its rate is not read.
 */
export function exactSum(terms: readonly ChargeTerm[]): ExactSum {
	const parts: { numerator: bigint; shift: number }[] = [];
	let finest = 0;
	for (const term of terms) {
		const { mantissa, shift } = termCount(term);
		if (mantissa <= 0n) continue;
		parts.push({ numerator: mantissa * rateUnits(term.ratePer1k), shift });
		if (shift > finest) finest = shift;
	}
	let numerator = 0n;
	for (const part of parts) numerator += part.numerator << BigInt(finest - part.shift);
	return { numerator, denominator: DENOMINATOR << BigInt(finest) };
}

/** The whole number at or above `numerator / denominator`, for a numerator >= 0 and a denominator > 0. */
export function ceilDivide(numerator: bigint, denominator: bigint): bigint {
	const quotient = numerator / denominator;
	return numerator % denominator === 0n ? quotient : quotient + 1n;
}

/** The ceiling of an exact sum, floored at 1: a ledger transfer cannot be zero. */
export function ceilCharge(sum: ExactSum): number {
	const whole = ceilDivide(sum.numerator, sum.denominator);
	return Number(whole < 1n ? 1n : whole);
}

/**
 * The charge for these terms: `max(1, ceil(sum))`, computed exactly.
 *
 * Above 2^53 usertokens ($900 billion) no whole number is exact in a double, and the figure is converted to the nearest
 * one; a charge that large is only ever refused by a budget, never posted.
 */
export function chargeExact(terms: readonly ChargeTerm[]): number {
	return ceilCharge(exactSum(terms));
}

/** The number of bits in a positive bigint. */
const bitLength = (n: bigint): number => n.toString(2).length;

/**
 * An exact sum as one number, rounded ONCE to the nearest double and never through a ceiling or a floor. For a figure that
 * is a flow measurement (spend velocity), where a true 0.03 must stay 0.03 and not become 1. It is the nearest double to
 * the exact figure and nothing more: a caller that compares the result with a threshold after its own float arithmetic
 * can still miss an exact tie.
 */
export function exactSumAsNumber(sum: ExactSum): number {
	if (sum.numerator <= 0n) return 0;
	// Scale until the quotient has at least 64 bits, then keep one sticky bit for a non-zero remainder: Number() of a
	// bigint rounds to nearest, so the result is the double nearest the exact value, not a truncation of it.
	const k = Math.max(0, 64 + bitLength(sum.denominator) - bitLength(sum.numerator));
	const scaled = sum.numerator << BigInt(k);
	let quotient = scaled / sum.denominator;
	if (scaled % sum.denominator !== 0n) quotient |= 1n;
	return Number(quotient) * 2 ** -Math.min(k, 1000) * 2 ** -Math.max(0, k - 1000);
}
