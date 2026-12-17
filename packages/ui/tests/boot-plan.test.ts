// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import type { CheckpointFact, VaultFacts } from "../src/shared/api.js";
import {
	bootWaves,
	MAX_WAVES,
	MIN_BRIGHTNESS,
	MIN_WAVES,
	sampleEvenly,
} from "../src/shared/boot-plan.js";

function sample(sizes: readonly number[]): CheckpointFact[] {
	return sizes.map((treeSize, i) => ({ seq: i + 1, treeSize, at: "2026-11-03T15:00:00.000Z" }));
}

function facts(events: number, sizes: readonly number[]): VaultFacts {
	const all = sample(sizes);
	return {
		events,
		chainValid: true,
		firstEventAt: events > 0 ? "2026-11-03T14:00:00.000Z" : null,
		vaultId: null,
		checkpointCount: all.length,
		firstCheckpoint: all[0] ?? null,
		newestCheckpoint: all[all.length - 1] ?? null,
		checkpointSample: all,
		mirrorUnreadable: 0,
		mirrorContradictions: 0,
		mirrorAhead: false,
		verifyPass: null,
	};
}

const total = (f: VaultFacts): number => bootWaves(f).reduce((n, w) => n + w.events, 0);

describe("sampleEvenly", () => {
	it("returns a short list whole", () => {
		expect(sampleEvenly([1, 2, 3], 5)).toEqual([1, 2, 3]);
		expect(sampleEvenly([], 5)).toEqual([]);
	});

	it("keeps the first and the last, in order, at most `cap`, and no repeat", () => {
		const items = Array.from({ length: 1000 }, (_, i) => i);
		for (const cap of [2, 3, 7, 24]) {
			const got = sampleEvenly(items, cap);
			expect(got.length).toBe(cap);
			expect(got[0]).toBe(0);
			expect(got[got.length - 1]).toBe(999);
			expect(new Set(got).size).toBe(got.length);
			expect([...got].sort((a, b) => a - b)).toEqual(got);
		}
	});

	it("gives the newest alone for a cap of 1 and nothing for a cap of 0", () => {
		expect(sampleEvenly([1, 2, 3], 1)).toEqual([3]);
		expect(sampleEvenly([1, 2, 3], 0)).toEqual([]);
	});
});

describe("bootWaves", () => {
	it("draws MIN_WAVES waves for a vault with no checkpoint, cut from the chain in equal parts", () => {
		const waves = bootWaves(facts(10, []));
		expect(waves.map((w) => w.events)).toEqual([4, 3, 3]);
		expect(total(facts(10, []))).toBe(10);
	});

	it("draws MIN_WAVES waves for one or two checkpoints, too", () => {
		expect(bootWaves(facts(900, [500])).length).toBe(MIN_WAVES);
		expect(bootWaves(facts(900, [300, 600])).length).toBe(MIN_WAVES);
	});

	it("draws one wave per checkpoint, each covering what lies between it and the one before", () => {
		const waves = bootWaves(facts(1000, [100, 300, 600, 1000]));
		expect(waves.map((w) => w.events)).toEqual([100, 200, 300, 400]);
	});

	it("adds the events after the newest checkpoint to the last wave", () => {
		const waves = bootWaves(facts(1000, [100, 300, 600]));
		expect(waves.map((w) => w.events)).toEqual([100, 200, 700]);
	});

	it("never draws more than MAX_WAVES, and the waves always add up to the chain", () => {
		const sizes = Array.from({ length: 500 }, (_, i) => (i + 1) * 10);
		const f = facts(5000, sizes);
		expect(bootWaves(f).length).toBe(MAX_WAVES);
		expect(total(f)).toBe(5000);
	});

	it("clamps a checkpoint that claims more than the chain holds, or fewer than the one before it", () => {
		const f = facts(100, [50, 40, 400]);
		const waves = bootWaves(f);
		expect(waves.every((w) => w.events >= 0)).toBe(true);
		expect(total(f)).toBe(100);
	});

	it("gives the biggest wave full brightness and every wave at least MIN_BRIGHTNESS", () => {
		const waves = bootWaves(facts(1000, [10, 20, 1000]));
		expect(Math.max(...waves.map((w) => w.brightness))).toBe(1);
		for (const w of waves) {
			expect(w.brightness).toBeGreaterThanOrEqual(MIN_BRIGHTNESS);
			expect(w.brightness).toBeLessThanOrEqual(1);
		}
		expect(waves[0]?.brightness).toBeLessThan(waves[2]?.brightness ?? 0);
	});

	it("draws an empty vault as dim waves, not an error", () => {
		const waves = bootWaves(facts(0, []));
		expect(waves.length).toBe(MIN_WAVES);
		expect(waves.every((w) => w.events === 0 && w.brightness === MIN_BRIGHTNESS)).toBe(true);
	});

	it("is the same plan for the same vault", () => {
		const f = facts(1000, [100, 300, 600, 1000]);
		expect(bootWaves(f)).toEqual(bootWaves(f));
	});
});
