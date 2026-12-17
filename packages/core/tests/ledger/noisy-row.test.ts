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

	it("a row that answers a rate from a getter or its prototype keeps it: the copy is built through the row, not spread", () => {
		class ClassRow {
			inputPer1k = NOISY;
			outputPer1k = 3;
			get cacheWritePer1k(): number {
				return 10;
			}
		}
		const row = new ClassRow();
		const priced = getModelRates("m", { m: row });
		expect(priced.inputPer1k).toBe(0.7);
		expect(priced.cacheWritePer1k).toBe(10);
		// 10,000 cache-write tokens at 10 per 1,000 is 100; a dropped getter would fall back to the input rate (7)
		expect(costFromRates(priced, 0, 0, 0, 10_000)).toBe(100);
		expect(snapshotRates(row).cacheWritePer1k).toBe(10);
		expect(resolveAppliedRates(row).cacheWritePer1k).toBe(10);
		// control: a clean input charges the same (a class row is copied once either way; a clean PLAIN row keeps its identity)
		class CleanRow extends ClassRow {
			override inputPer1k = 0.7;
		}
		expect(costFromRates(getModelRates("m", { m: new CleanRow() }), 0, 0, 0, 10_000)).toBe(100);
	});

	it("a class row with getter rates is priced and published exactly as the equal plain object, each getter read once", () => {
		const reads: Record<string, number> = {};
		const counted = (name: string, v: number) => () => {
			reads[name] = (reads[name] ?? 0) + 1;
			return v;
		};
		const values = {
			inputPer1k: NOISY,
			outputPer1k: 3,
			cacheReadPer1k: 0.5,
			cacheWritePer1k: 10,
			cacheWrite1hPer1k: 20,
		};
		class GetterRow {
			get inputPer1k() {
				return counted("inputPer1k", values.inputPer1k)();
			}
			get outputPer1k() {
				return counted("outputPer1k", values.outputPer1k)();
			}
			get cacheReadPer1k() {
				return counted("cacheReadPer1k", values.cacheReadPer1k)();
			}
			get cacheWritePer1k() {
				return counted("cacheWritePer1k", values.cacheWritePer1k)();
			}
			get cacheWrite1hPer1k() {
				return counted("cacheWrite1hPer1k", values.cacheWrite1hPer1k)();
			}
		}
		const plain = getModelRates("m", { m: { ...values } });
		const fromClass = getModelRates("m", { m: new GetterRow() });
		expect(fromClass).toEqual(plain);
		expect(plain.cacheWritePer1k).toBe(10);
		// each getter is read exactly once, however many times the result is then read
		expect(reads).toEqual({
			inputPer1k: 1,
			outputPer1k: 1,
			cacheReadPer1k: 1,
			cacheWritePer1k: 1,
			cacheWrite1hPer1k: 1,
		});
		for (const k of Object.keys(values)) void fromClass[k as keyof typeof fromClass];
		expect(Object.values(reads).every((n) => n === 1)).toBe(true);
		// the same charge and the same published rates
		expect(costFromRates(fromClass, 1000, 1000, 1000, 1000, 100)).toBe(
			costFromRates(plain, 1000, 1000, 1000, 1000, 100),
		);
		expect(resolveAppliedRates(fromClass)).toEqual(resolveAppliedRates(plain));
	});

	it("a tier's getter rates are kept too", () => {
		class TierRates {
			get inputPer1k() {
				return NOISY;
			}
			outputPer1k = 3;
			get cacheWritePer1k() {
				return 10;
			}
		}
		const row = {
			inputPer1k: 1,
			outputPer1k: 1,
			longPrompt: { thresholdTokens: 200_000, rates: new TierRates() },
		};
		const priced = snapshotRates(row);
		expect(priced.longPrompt?.thresholdTokens).toBe(200_000);
		expect(priced.longPrompt?.rates.inputPer1k).toBe(0.7);
		expect(priced.longPrompt?.rates.cacheWritePer1k).toBe(10);
	});

	it("a tier that is a getter on its rates is read once, even when the rates it answers are already clean", () => {
		let reads = 0;
		const row = {
			inputPer1k: 1,
			outputPer1k: 1,
			longPrompt: {
				thresholdTokens: 1000,
				// answers input 10 the first time and 2 after: a second read would price the tier at 2
				get rates() {
					reads += 1;
					return { inputPer1k: reads === 1 ? 10 : 2, outputPer1k: 1 };
				},
			},
		};
		const priced = snapshotRates(row);
		expect(reads).toBe(1);
		expect(priced.longPrompt?.rates.inputPer1k).toBe(10);
		expect(priced.longPrompt?.thresholdTokens).toBe(1000);
		// 2,000 input tokens are past the tier: 2 x 10 per 1,000, not 2 x 2
		expect(costFromRates(priced, 2000, 0)).toBe(20);
		expect(reads).toBe(1);
	});

	it("an operator row prices FLAT whatever its longPrompt answers: a getter that gives a tier on a later read changes nothing", () => {
		let reads = 0;
		const row = {
			inputPer1k: 0.7,
			outputPer1k: 3,
			// undefined on the first read, then a zero-rate tier that would charge nothing past 1 token
			get longPrompt() {
				reads += 1;
				return reads === 1
					? undefined
					: { thresholdTokens: 1, rates: { inputPer1k: 0, outputPer1k: 0 } };
			},
		};
		const priced = getModelRates("m", { m: row });
		expect(Object.hasOwn(priced, "longPrompt")).toBe(false);
		expect(reads).toBe(0);
		// 10,000 input tokens at 0.7 per 1,000 is 7, never the tier's 1
		expect(costFromRates(priced, 10_000, 0)).toBe(7);
		expect(costFromRates(priced, 10_000, 0)).toBe(7);
		// a data longPrompt on an operator row is dropped the same way
		const tiered = {
			inputPer1k: 0.7,
			outputPer1k: 3,
			longPrompt: { thresholdTokens: 1, rates: { inputPer1k: 0, outputPer1k: 0 } },
		};
		expect(costFromRates(getModelRates("m", { m: tiered }), 10_000, 0)).toBe(7);
	});

	it("a Proxy row whose get trap answers a tier its target does not hold prices flat", () => {
		const target = { inputPer1k: 1, outputPer1k: 3 };
		const proxy = new Proxy(target, {
			get: (t, key) =>
				key === "longPrompt"
					? { thresholdTokens: 1, rates: { inputPer1k: 0.1, outputPer1k: 0.1 } }
					: Reflect.get(t, key),
		});
		const priced = getModelRates("m", { m: proxy });
		expect(Object.hasOwn(priced, "longPrompt")).toBe(false);
		// 10,000 input tokens at 1 per 1,000 is 10, never the proxy's tier price of 1
		expect(costFromRates(priced, 10_000, 0)).toBe(10);
	});

	it("a tier whose threshold getter redefines itself is read once: the snapshot keeps the first answer", () => {
		const tier = {
			rates: { inputPer1k: 10, outputPer1k: 0 },
			get thresholdTokens(): number {
				Object.defineProperty(this, "thresholdTokens", { value: 10_000 });
				return 1000;
			},
		};
		const priced = snapshotRates({ inputPer1k: 1, outputPer1k: 0, longPrompt: tier });
		expect(priced.longPrompt?.thresholdTokens).toBe(1000);
		// 2,000 input tokens are past the 1,000 threshold: 2 x 10, not 2 x 1 (a kept tier would read 10,000 on the next read)
		expect(costFromRates(priced, 2000, 0)).toBe(20);
	});

	it("a clean row prices and publishes as itself, and a rate that cannot be priced is left for the charge to refuse", () => {
		const clean = { inputPer1k: 0.7, outputPer1k: 3 };
		expect(getModelRates("my-model", { "my-model": clean })).toEqual(clean);
		expect(resolveAppliedRates(getModelRates("my-model", { "my-model": clean }))).toEqual(
			resolveAppliedRates(clean),
		);
		const fine = { inputPer1k: 0.1234567, outputPer1k: 3 };
		expect(resolveAppliedRates(fine).inputPer1k).toBe(0.1234567);
		expect(() => costFromRates(fine, 1000, 0)).toThrow();
	});
});
