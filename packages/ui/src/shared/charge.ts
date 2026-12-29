// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * How one charge adds up: each tier's token count, the rate applied to it and their product, the sum, and the
 * whole usertokens that sum was charged as, beside the cost the record carries.
 *
 * The whole usertokens (`computedUt`) are worked out as the record says it was charged (`chargeFormula`):
 *   - `exact-ceil-1`: the true ceiling of the exact sum, the same figure the text of the sum shows (core's
 *     `ledger/exact.ts`), with a minimum of 1.
 *   - absent or `float-ceil-0`: every record written before exact charges. Each term `(tokens * ratePer1k) / 1000`
 *     summed as floats in the order input, output, cache read, 5-minute write, 1-hour write, then rounded up, with a
 *     minimum of 1. That fold could land a hair above a whole number and charge one usertoken more than the terms come
 *     to (three terms whose decimals sum to exactly 3 charged as 4), so the whole figure agrees with THAT charge and the
 *     text of the sum says what the terms come to.
 *   - `exact-ceil-1+tool-fees`: the same true ceiling, over the token terms and one more term for each provider tool
 *     fee the record carries (`fees`): its count at its rate per 1,000 uses. One sum, rounded once.
 *   - any other name: `computedUt` is `null`. A formula this page does not know is not read as any of these. So is
 *     a record that carries a fee under a name that has none in it: how that cost was added up is not known.
 * The TEXT of each product and of the sum is exact decimal arithmetic in every case.
 *
 * A count or rate the record does not carry is never read as 0: its tier or fee has no product and the charge no sum.
 */

import {
	amountOf,
	type LedgerRow,
	type TierCounts,
	type TierRates,
	type ToolFeeRow,
} from "./rows.js";

/** The formula name of a cost that holds provider tool fees. */
const TOOL_FEES_FORMULA = "exact-ceil-1+tool-fees";

/** The pricing tiers, in the order a charge sums them. Every list of tiers is in this order. */
export const TIERS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Tier = (typeof TIERS)[number];

const FIELDS: Readonly<
	Record<Tier, { label: string; count: keyof TierCounts; rate: keyof TierRates }>
> = {
	input: { label: "Input", count: "inputTokens", rate: "inputPer1k" },
	output: { label: "Output", count: "outputTokens", rate: "outputPer1k" },
	cacheRead: { label: "Cache read", count: "cacheReadTokens", rate: "cacheReadPer1k" },
	cacheWrite: { label: "Cache write", count: "cacheWriteTokens", rate: "cacheWritePer1k" },
};

/** One term of the sum: a token count at one rate. `utText` and `usdText` are its exact product. */
export interface ChargePart {
	/** Set on the two terms of a cache write that has a 1-hour share; `null` on a tier that is one term. */
	label: "5-minute" | "1-hour" | null;
	count: number;
	ratePer1k: number;
	/** The product in usertokens: plain digits, no unit, no grouping. */
	utText: string;
	/** The product in dollars: `$`, at least 4 decimals, the whole part grouped. */
	usdText: string;
}

export interface ChargeLine {
	tier: Tier;
	label: string;
	/** The tier's recorded count and rate; `null` when the record carries none. Never 0 for an absent one. */
	count: number | null;
	ratePer1k: number | null;
	/** The tier's terms: empty when it cannot be priced, two for a cache write with a 1-hour share, else one. */
	parts: ChargePart[];
	/** The exact sum of the parts; `null` when the tier cannot be priced. */
	utText: string | null;
	usdText: string | null;
}

/** One provider tool fee: a count of uses at one rate. `utText` and `usdText` are its exact product. */
export interface ChargeFee {
	/** The tool, when it is one this page knows; `null` otherwise. Its name is never taken from the record as text. */
	tool: "web_search" | null;
	label: string;
	/** The recorded count and rate per 1,000 uses; `null` when the record carries none. Never 0 for an absent one. */
	count: number | null;
	ratePer1k: number | null;
	/** Where the count came from: the provider's own figure, or counted from the response. */
	source: "provider" | "counted" | null;
	/** The exact product; `null` when the fee cannot be priced. */
	utText: string | null;
	usdText: string | null;
}

/**
 * - `none`: the record carries no cost.
 * - `no-counts`: a cost, and none of the four token counts.
 * - `partial`: at least one count, but a tier cannot be priced: its count or its rate is missing, or the record
 *   carries a 1-hour cache write without a usable count and rate for it. Or a tool fee it carries cannot be priced.
 * - `priced`: every tier has its count and rate, and so has every tool fee.
 */
export type ChargeState = "none" | "no-counts" | "partial" | "priced";

export interface Charge {
	state: ChargeState;
	/** Always four, in `TIERS` order. */
	lines: ChargeLine[];
	/**
	 * The record's provider tool fees, in its order. Absent when the record carries none and its formula names none. A
	 * formula that names fees on a record with none is one fee with no count and no rate.
	 */
	fees?: ChargeFee[];
	/** The exact, unrounded sum of every term, in usertokens. `null` unless `priced`. */
	sumText: string | null;
	/**
	 * The whole usertokens the terms come to, as the record's own formula computes them. `null` unless `priced`, and `null`
	 * for a record that names a formula this page does not know.
	 */
	computedUt: number | null;
	/** The cost the record carries (the metered amount); `null` when it carries none, or no usable number. */
	costUt: number | null;
	/**
	 * `costUt - computedUt`: 0 when they agree, above 0 when the record charged more, below 0 when it charged less.
	 * Below 0 is ordinary: a charge capped under what its tokens come to (a cost of 100 against 275 gives -175).
	 * `null` unless `priced`.
	 */
	differenceUt: number | null;
	version: string | null;
}

/** An exact decimal: `digits / 10^places`. */
interface Decimal {
	digits: bigint;
	places: number;
}

/**
 * A recorded rate as an exact decimal: the shortest one that reads back as the same number, which for a rate
 * written in a record is the digits it was written with. (`0.3` is 0.3 here, not the float nearest to it.)
 */
function decimalOf(rate: number): Decimal {
	const [mantissa = "", exponent = "0"] = String(rate).split("e");
	const [whole = "", fraction = ""] = mantissa.split(".");
	const digits = BigInt(whole + fraction);
	const places = fraction.length - Number(exponent);
	return places >= 0 ? { digits, places } : { digits: digits * 10n ** BigInt(-places), places: 0 };
}

function plus(a: Decimal, b: Decimal): Decimal {
	const places = Math.max(a.places, b.places);
	return {
		digits:
			a.digits * 10n ** BigInt(places - a.places) + b.digits * 10n ** BigInt(places - b.places),
		places,
	};
}

/** `value / 10^shift` written out, trailing zeros dropped down to `minPlaces` decimals. */
function written(value: Decimal, shift: number, minPlaces: number, grouped: boolean): string {
	const places = value.places + shift;
	const digits = value.digits.toString().padStart(places + 1, "0");
	const whole = digits.slice(0, digits.length - places);
	const fraction = digits
		.slice(digits.length - places)
		.replace(/0+$/, "")
		.padEnd(minPlaces, "0");
	const head = grouped ? whole.replace(/\B(?=(\d{3})+$)/g, ",") : whole;
	return fraction === "" ? head : `${head}.${fraction}`;
}

/** A sum of `tokens * ratePer1k` in usertokens: the rate is per 1,000 tokens. */
const utText = (product: Decimal): string => written(product, 3, 0, false);
/** The same in dollars: 1 usertoken is $0.0001, four more places. */
const usdText = (product: Decimal): string => `$${written(product, 3 + 4, 4, true)}`;

const ZERO: Decimal = { digits: 0n, places: 0 };

type Term = Pick<ChargePart, "label" | "count" | "ratePer1k">;

/**
 * The terms a tier is priced as. A cache write with a 1-hour share is two: the share (never more than the write
 * count) at its own rate, and the 5-minute remainder at the tier's rate. A row carries `cacheWrite1h` whenever its
 * record does, with only the usable numbers: a share missing its count or its rate leaves the tier unpriced, since
 * how much of the write was priced at which rate is then not known. Only a row with no `cacheWrite1h` at all is
 * one term at the write rate.
 */
function termsOf(
	tier: Tier,
	count: number,
	ratePer1k: number,
	write1h: LedgerRow["cacheWrite1h"],
): Term[] {
	if (tier !== "cacheWrite" || write1h === undefined) return [{ label: null, count, ratePer1k }];
	const tokens = amountOf(write1h.tokens, true);
	const rate1h = amountOf(write1h.ratePer1k, false);
	if (tokens === undefined || rate1h === undefined) return [];
	const share = Math.min(tokens, count);
	return [
		{ label: "5-minute", count: count - share, ratePer1k },
		{ label: "1-hour", count: share, ratePer1k: rate1h },
	];
}

/** The ceiling of an exact decimal, floored at 1. */
function exactCeiling(value: Decimal): number {
	// `value` is a sum of `tokens * ratePer1k`; the rate is per 1,000 tokens, so the usertokens are a thousandth of it.
	const unit = 10n ** BigInt(value.places + 3);
	const whole = (value.digits + unit - 1n) / unit;
	return Number(whole < 1n ? 1n : whole);
}

/** The whole usertokens a record's own formula charges for these terms; `null` for a formula this page does not know. */
function wholeUsertokens(
	formula: string | undefined,
	floatSum: number,
	exact: Decimal,
): number | null {
	if (formula === undefined || formula === "float-ceil-0") return Math.max(1, Math.ceil(floatSum));
	if (formula === "exact-ceil-1" || formula === TOOL_FEES_FORMULA) return exactCeiling(exact);
	return null;
}

/** One recorded fee as a term: priced only when the record holds both a usable count and a usable rate. */
function feeOf(fee: ToolFeeRow): { fee: ChargeFee; product: Decimal | null } {
	const count = amountOf(fee.count, true) ?? null;
	const ratePer1k = amountOf(fee.ratePer1k, false) ?? null;
	const rate = ratePer1k === null ? null : decimalOf(ratePer1k);
	const product =
		count === null || rate === null
			? null
			: { digits: BigInt(count) * rate.digits, places: rate.places };
	return {
		fee: {
			tool: fee.tool ?? null,
			label: fee.tool === "web_search" ? "Web searches" : "Tool fee",
			count,
			ratePer1k,
			source: fee.source ?? null,
			utText: product === null ? null : utText(product),
			usdText: product === null ? null : usdText(product),
		},
		product,
	};
}

export function chargeOf(
	row: Pick<
		LedgerRow,
		| "costUt"
		| "usage"
		| "appliedRates"
		| "cacheWrite1h"
		| "toolFees"
		| "pricingTableVersion"
		| "chargeFormula"
	>,
): Charge {
	// The float fold, in its own order, for a record written by it. Do not reorder or regroup: see the note above.
	let sum = 0;
	let exact = ZERO;
	const lines: ChargeLine[] = [];
	for (const tier of TIERS) {
		const field = FIELDS[tier];
		const count = amountOf(row.usage?.[field.count], true) ?? null;
		const ratePer1k = amountOf(row.appliedRates?.[field.rate], false) ?? null;
		const terms =
			count === null || ratePer1k === null ? [] : termsOf(tier, count, ratePer1k, row.cacheWrite1h);
		let tierExact = ZERO;
		const parts: ChargePart[] = [];
		for (const term of terms) {
			sum += (term.count * term.ratePer1k) / 1000;
			const rate = decimalOf(term.ratePer1k);
			const product = { digits: BigInt(term.count) * rate.digits, places: rate.places };
			tierExact = plus(tierExact, product);
			parts.push({ ...term, utText: utText(product), usdText: usdText(product) });
		}
		exact = plus(exact, tierExact);
		const priced = parts.length > 0;
		lines.push({
			tier,
			label: field.label,
			count,
			ratePer1k,
			parts,
			utText: priced ? utText(tierExact) : null,
			usdText: priced ? usdText(tierExact) : null,
		});
	}
	// The fees are terms of the exact sum only: no float fold ever held one.
	// A record that names the formula with fees and carries none has a fee that was not recorded: its tokens alone are
	// not its charge.
	const recordedFees =
		row.chargeFormula === TOOL_FEES_FORMULA && !row.toolFees?.length ? [{}] : row.toolFees;
	const fees = recordedFees?.map((recorded) => {
		const { fee, product } = feeOf(recorded);
		if (product !== null) exact = plus(exact, product);
		return fee;
	});
	const feesPriced = fees === undefined || fees.every((fee) => fee.utText !== null);
	// A fee is added up only under the formula that names fees: under another name it is not known to be in the cost.
	const formulaFits = fees === undefined || row.chargeFormula === TOOL_FEES_FORMULA;
	// A cost that is not a finite number >= 0 is not a cost. It need not be whole: a recorded fraction is shown.
	const costUt = amountOf(row.costUt, false) ?? null;
	const state: ChargeState =
		costUt === null
			? "none"
			: lines.every((line) => line.count === null)
				? "no-counts"
				: lines.every((line) => line.parts.length > 0) && feesPriced
					? "priced"
					: "partial";
	const computedUt =
		state === "priced" && formulaFits ? wholeUsertokens(row.chargeFormula, sum, exact) : null;
	return {
		state,
		lines,
		...(fees === undefined ? {} : { fees }),
		sumText: state === "priced" ? utText(exact) : null,
		computedUt,
		costUt,
		differenceUt: costUt === null || computedUt === null ? null : costUt - computedUt,
		version: row.pricingTableVersion ?? null,
	};
}
