// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A rate handed straight to pricing (not through the config schema) that is only floating-point noise away from a six-place
 * decimal is CHARGED as that decimal, so every surface that publishes it must publish that decimal too. Otherwise a record's
 * own rates recompute, exactly, to a charge one usertoken above the one made.
 */

import { describe, expect, it } from "vitest";
import { ceilCharge, exactSum } from "../../src/ledger/exact.js";
import {
	costFromRates,
	effectiveCacheWrite1hRate,
	getModelRates,
	resolveAppliedRates,
	snapshotRates,
} from "../../src/ledger/pricing.js";

const NOISY = 0.07 * 10; // 0.7000000000000001
const recompute = (
	counts: readonly number[],
	r: { inputPer1k: number; outputPer1k: number; cacheReadPer1k: number; cacheWritePer1k: number },
): number =>
	Math.max(
		1,
		ceilCharge(
			exactSum([
				{ count: counts[0] as number, ratePer1k: r.inputPer1k },
				{ count: counts[1] as number, ratePer1k: r.outputPer1k },
				{ count: counts[2] as number, ratePer1k: r.cacheReadPer1k },
				{ count: counts[3] as number, ratePer1k: r.cacheWritePer1k },
			]),
		),
	);

describe("a noisy rate given directly is published as the rate it is charged at", () => {
	it("the premise: 0.07 * 10 is not 0.7, and it is charged as 0.7", () => {
		expect(NOISY).not.toBe(0.7);
		expect(costFromRates({ inputPer1k: NOISY, outputPer1k: 3 }, 10_000, 0)).toBe(7);
	});

	it("resolveAppliedRates publishes 0.7, and an exact recompute from the published rates is the charge", () => {
		const row = { inputPer1k: NOISY, outputPer1k: 3 };
		const applied = resolveAppliedRates(row);
		expect(applied.inputPer1k).toBe(0.7);
		// the cache tiers fall back to the input rate, and publish it as clean too
		expect(applied.cacheReadPer1k).toBe(0.7);
		expect(applied.cacheWritePer1k).toBe(0.7);
		expect(recompute([10_000, 0, 0, 0], applied)).toBe(costFromRates(row, 10_000, 0));
		// the control: the clean row
		expect(resolveAppliedRates({ inputPer1k: 0.7, outputPer1k: 3 }).inputPer1k).toBe(0.7);
	});

	it("a noisy output, cache-read and cache-write rate are each published clean", () => {
		const row = {
			inputPer1k: 1,
			outputPer1k: 0.57 * 10,
			cacheReadPer1k: 0.07 * 10,
			cacheWritePer1k: 0.57 * 10,
		};
		const applied = resolveAppliedRates(row);
		expect([applied.outputPer1k, applied.cacheReadPer1k, applied.cacheWritePer1k]).toEqual([
			5.7, 0.7, 5.7,
		]);
		expect(recompute([1000, 10_000, 10_000, 10_000], applied)).toBe(
			costFromRates(row, 1000, 10_000, 10_000, 10_000),
		);
	});

	it("the 1-hour fallback point is derived from the clean rate, and a noisy explicit one publishes clean", () => {
		expect(effectiveCacheWrite1hRate({ inputPer1k: NOISY, outputPer1k: 1 })).toBe(1.4);
		expect(
			effectiveCacheWrite1hRate({ inputPer1k: 1, outputPer1k: 1, cacheWrite1hPer1k: NOISY }),
		).toBe(0.7);
	});

	it("an operator row reaches the hold clean: getModelRates and snapshotRates return 0.7", () => {
		const row = { inputPer1k: NOISY, outputPer1k: 3 };
		expect(getModelRates("my-model", { "my-model": row }).inputPer1k).toBe(0.7);
		expect(snapshotRates(row).inputPer1k).toBe(0.7);
		expect(Object.isFrozen(snapshotRates(row))).toBe(true);
	});

	it("a clean row is returned as it is, and a rate that cannot be priced is left for the charge to refuse", () => {
		const clean = { inputPer1k: 0.7, outputPer1k: 3 };
		expect(getModelRates("my-model", { "my-model": clean })).toBe(clean);
		const fine = { inputPer1k: 0.1234567, outputPer1k: 3 };
		expect(resolveAppliedRates(fine).inputPer1k).toBe(0.1234567);
		expect(() => costFromRates(fine, 1000, 0)).toThrow();
	});
});
