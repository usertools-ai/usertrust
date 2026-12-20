// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The charge check: does the `cost` a settled `llm_call` event records follow from the counts and rates the same event
 * carries? Checked from the event ALONE: nothing is looked up in a pricing table and no core code is imported.
 *
 * A charge is checked only when the event carries everything it was computed from. Every other event reports "not
 * checked" with the reason, and is never failed for it: the chain and anchor checks run on it as they always do.
 *
 * Two arithmetics exist, named by the event's `chargeFormula`:
 *   - absent or `float-ceil-0`: every record written before exact charges. Each term multiplied THEN divided, the five
 *     terms summed as binary floats in the order input, output, read, 5-minute write, 1-hour write, then rounded up and
 *     floored at 1. That rule could land one usertoken above the true ceiling; a record it priced is still accepted as
 *     written, and is never "corrected".
 *   - `exact-ceil-1`: the true ceiling of the true sum, in whole numbers (`./exact.js`).
 * Any other value is refused by name, so a future formula cannot be silently read as the float one.
 *
 * ZERO DEPENDENCIES: a `./`-relative sibling only.
 */

import { CHARGE_FORMULA, ceilCharge, exactSum, LEGACY_CHARGE_FORMULA } from "./exact.js";

/** The code a verifier reports for a formula it does not know. */
export const UNKNOWN_CHARGE_FORMULA = "UNKNOWN_CHARGE_FORMULA";

export type ChargeCheck =
	| { readonly result: "match"; readonly formula: string }
	| {
			readonly result: "mismatch";
			readonly formula: string;
			readonly expected: number;
			readonly actual: number;
	  }
	| { readonly result: "unchecked"; readonly reason: string }
	| { readonly result: "unknown-formula" };

const record = (v: unknown): Record<string, unknown> | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: undefined;
const wholeCount = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const rateOf = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const unchecked = (reason: string): ChargeCheck => ({ result: "unchecked", reason });
/** An event that cannot be recomputed because what it carries is not usable counts and rates. */
const mismatchInputs = (reason: string): ChargeCheck => unchecked(reason);

/** The `float-ceil-0` recompute: multiply THEN divide, sum in the documented order, round up, floor at 1. */
function floatCharge(terms: ReadonlyArray<readonly [number, number]>): number {
	let sum = 0;
	for (const [count, rate] of terms) sum += (count * rate) / 1000;
	return Math.max(1, Math.ceil(sum));
}

/**
 * Check one chain event's charge. `event` is the record under audit: its `kind` and flat `data`, as the producer wrote
 * them (`govern.ts`, `headless.ts`).
 */
export function checkCharge(event: { readonly kind: string; readonly data: object }): ChargeCheck {
	const d = event.data as Record<string, unknown>;
	if (event.kind !== "llm_call") return unchecked("not an LLM call record");
	// The formula comes first: a record that names one this verifier does not know is refused by name, whatever else it
	// does or does not carry. Read after the other guards, a missing `usage` would turn it into a quiet "not checked".
	const named: unknown = d.chargeFormula === undefined ? LEGACY_CHARGE_FORMULA : d.chargeFormula;
	if (named !== LEGACY_CHARGE_FORMULA && named !== CHARGE_FORMULA) {
		return { result: "unknown-formula" };
	}
	if (d.settled !== true) return unchecked("the call was not settled");
	const usage = record(d.usage);
	if (usage === undefined) return unchecked("no token counts in the record");
	const rates = record(d.appliedRates);
	if (rates === undefined) return unchecked("no applied rates in the record");
	if (d.costBasis === "nominal") return unchecked("priced in nominal units");

	const input = wholeCount(usage.inputTokens);
	const output = wholeCount(usage.outputTokens);
	const read = wholeCount(usage.cacheReadTokens);
	const write = wholeCount(usage.cacheWriteTokens);
	const inRate = rateOf(rates.inputPer1k);
	const outRate = rateOf(rates.outputPer1k);
	const readRate = rateOf(rates.cacheReadPer1k);
	const writeRate = rateOf(rates.cacheWritePer1k);
	if (
		input === undefined ||
		output === undefined ||
		read === undefined ||
		write === undefined ||
		inRate === undefined ||
		outRate === undefined ||
		readRate === undefined ||
		writeRate === undefined
	) {
		return mismatchInputs("a count or a rate in the record is not a usable number");
	}

	let write1h = 0;
	let write1hRate = 0;
	if (d.cacheWrite1h !== undefined) {
		const w = record(d.cacheWrite1h);
		const tokens = wholeCount(w?.tokens);
		const rate = rateOf(w?.ratePer1k);
		if (tokens === undefined || rate === undefined) {
			return mismatchInputs("the 1-hour cache-write block is not usable");
		}
		if (tokens > write)
			return mismatchInputs("the 1-hour cache-write share exceeds the cache writes");
		write1h = tokens;
		write1hRate = rate;
	}

	const cost = d.cost;
	if (typeof cost !== "number" || !Number.isSafeInteger(cost)) {
		return unchecked("the recorded cost is not a whole number");
	}

	const formula = named;
	const terms = [
		[input, inRate],
		[output, outRate],
		[read, readRate],
		[write - write1h, writeRate],
		[write1h, write1hRate],
	] as const;
	let expected: number;
	if (formula === LEGACY_CHARGE_FORMULA) {
		expected = floatCharge(terms);
	} else if (formula === CHARGE_FORMULA) {
		try {
			expected = ceilCharge(exactSum(terms.map(([count, ratePer1k]) => ({ count, ratePer1k }))));
		} catch {
			// A record that names the exact formula cannot hold a rate that formula refuses: it was not minted by it.
			return unchecked("a rate in the record cannot be priced exactly");
		}
	} else {
		return { result: "unknown-formula" };
	}
	return expected === cost
		? { result: "match", formula: String(formula) }
		: { result: "mismatch", formula: String(formula), expected, actual: cost };
}
