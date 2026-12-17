// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import { markLayoutFor, markTimeline } from "../src/shared/boot-mark-close.js";
import type { Wave } from "../src/shared/boot-plan.js";
import {
	blockFrame,
	bootOpacity,
	buildTimeline,
	easeInOut,
	easeOutBack,
	FLY_MS,
	planBlocks,
	seeded,
} from "../src/shared/boot-timeline.js";
import type { GlyphGrid } from "../src/shared/glyph-grid.js";

/** A 6 x 4 glyph with a few holes, so the cells are not a full rectangle. */
const GLYPH: GlyphGrid = {
	cols: 6,
	rows: 4,
	cell: 0.07,
	x: 0.29,
	y: 0.31,
	cells: Array.from({ length: 6 }, (_, c) => Array.from({ length: 4 }, (_, r) => [c, r] as const))
		.flat()
		.filter(([c, r]) => !(c === 2 && r === 0) && !(c === 4 && r === 3)),
};

const waves = (n: number): Wave[] =>
	Array.from({ length: n }, (_, i) => ({ events: 100, brightness: 0.35 + (0.65 * (i + 1)) / n }));

describe("easing", () => {
	it("reach exactly 0 and 1, and the back-ease overshoots once and by a small amount", () => {
		expect(easeOutBack(0)).toBe(0);
		expect(easeOutBack(1)).toBe(1);
		expect(easeInOut(0)).toBe(0);
		expect(easeInOut(1)).toBe(1);
		let peak = 0;
		let crossings = 0;
		let above = false;
		for (let i = 0; i <= 1000; i++) {
			const v = easeOutBack(i / 1000);
			peak = Math.max(peak, v);
			if (v > 1 !== above) {
				crossings++;
				above = v > 1;
			}
		}
		expect(peak).toBeGreaterThan(1.02);
		expect(peak).toBeLessThan(1.06);
		expect(crossings).toBe(2); // up past 1 once, back down to rest once
	});
});

describe("seeded", () => {
	it("gives the same numbers for the same seed, different for another, always in [0, 1)", () => {
		const a = seeded(52_835);
		const b = seeded(52_835);
		const c = seeded(52_836);
		const first = Array.from({ length: 50 }, () => a());
		expect(Array.from({ length: 50 }, () => b())).toEqual(first);
		expect(Array.from({ length: 50 }, () => c())).not.toEqual(first);
		for (const v of first) {
			expect(v).toBeGreaterThanOrEqual(0);
			expect(v).toBeLessThan(1);
		}
	});
});

describe("buildTimeline", () => {
	it("spaces the waves 60 to 420 ms apart and ends the build when the last has landed", () => {
		for (let w = 3; w <= 24; w++) {
			const { gap, buildEnd } = buildTimeline(w);
			expect(gap).toBeGreaterThanOrEqual(60);
			expect(gap).toBeLessThanOrEqual(420);
			expect(buildEnd).toBe((w - 1) * gap + 60 + FLY_MS);
		}
	});

	it("has the last wave land within the build", () => {
		const { buildEnd } = buildTimeline(24);
		const blocks = planBlocks(GLYPH, waves(24), 1);
		for (const b of blocks) expect(b.delay + FLY_MS).toBeLessThanOrEqual(buildEnd);
	});

	it("gives the opacity as 1 until the fade and 0 at the end", () => {
		const tl = markTimeline(3);
		expect(bootOpacity(0, tl)).toBe(1);
		expect(bootOpacity(tl.fade.start, tl)).toBe(1);
		expect(bootOpacity(tl.total, tl)).toBe(0);
	});
});

describe("planBlocks", () => {
	it("cuts the blocks into the waves, as even as whole blocks allow, in the order they are written", () => {
		const blocks = planBlocks(GLYPH, waves(5), 7);
		expect(blocks.length).toBe(GLYPH.cells.length);
		const sizes = [0, 1, 2, 3, 4].map((w) => blocks.filter((b) => b.wave === w).length);
		expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
		for (let i = 1; i < blocks.length; i++) {
			expect((blocks[i] as { wave: number }).wave).toBeGreaterThanOrEqual(
				(blocks[i - 1] as { wave: number }).wave,
			);
		}
		// Left to right: no block of a later wave sits in an earlier column than a block of an earlier wave.
		for (const a of blocks)
			for (const b of blocks) if (a.wave < b.wave) expect(a.c).toBeLessThanOrEqual(b.c);
	});

	it("starts each wave after the one before, with a small delay inside it, and carries the wave's brightness", () => {
		const w = waves(4);
		const { gap } = buildTimeline(4);
		for (const b of planBlocks(GLYPH, w, 3)) {
			expect(b.delay).toBeGreaterThanOrEqual(b.wave * gap);
			expect(b.delay).toBeLessThan(b.wave * gap + 60);
			expect(b.level).toBe((w[b.wave] as Wave).brightness);
		}
	});

	it("slides each block in from the nearest side of the glyph", () => {
		const blocks = planBlocks(GLYPH, waves(3), 1);
		const at = (c: number, r: number) => blocks.find((b) => b.c === c && b.r === r)?.from;
		expect(at(0, 1)).toBe("l");
		expect(at(5, 1)).toBe("r");
		expect(at(3, 0)).toBe("t");
		expect(at(2, 3)).toBe("b");
	});

	it("is the same plan for the same seed", () => {
		expect(planBlocks(GLYPH, waves(6), 99)).toEqual(planBlocks(GLYPH, waves(6), 99));
		expect(planBlocks(GLYPH, waves(6), 99)).not.toEqual(planBlocks(GLYPH, waves(6), 100));
	});
});

describe("blockFrame", () => {
	const tl = markTimeline(6);
	const blocks = planBlocks(GLYPH, waves(6), 5);
	const lay = markLayoutFor(1440, 900, GLYPH);

	it("keeps a block out of sight until it starts, then slides it in and rests it exactly in its cell", () => {
		const b = blocks[7] as (typeof blocks)[number];
		expect(blockFrame(b, b.delay, tl, lay, GLYPH)).toBeNull();
		const early = blockFrame(b, b.delay + 40, tl, lay, GLYPH);
		expect(early).not.toBeNull();
		const landed = blockFrame(b, b.delay + FLY_MS, tl, lay, GLYPH);
		const inset = 0.07 * lay.cell;
		expect(landed?.x).toBeCloseTo(lay.gx + b.c * lay.cell + inset, 6);
		expect(landed?.y).toBeCloseTo(lay.gy + b.r * lay.cell + inset, 6);
		expect(landed?.size).toBeCloseTo(lay.cell - 2 * inset, 6);
		expect(landed?.alpha).toBe(1);
		expect(landed?.glow).toBeCloseTo(1, 9);
	});

	it("glows after landing and the glow is gone 160 ms later", () => {
		const b = blocks[0] as (typeof blocks)[number];
		expect(blockFrame(b, b.delay + FLY_MS + 160, tl, lay, GLYPH)?.glow).toBe(0);
		expect(blockFrame(b, b.delay + FLY_MS + 80, tl, lay, GLYPH)?.glow).toBeCloseTo(0.5, 9);
	});

	it("keeps a landed block in its cell, at its wave's level, for the rest of the run", () => {
		for (const b of blocks) {
			const landed = blockFrame(b, b.delay + FLY_MS, tl, lay, GLYPH);
			for (const t of [b.delay + FLY_MS + 400, tl.close.start, tl.total]) {
				const f = blockFrame(b, t, tl, lay, GLYPH);
				expect(f?.x).toBe(landed?.x);
				expect(f?.y).toBe(landed?.y);
				expect(f?.size).toBe(landed?.size);
				expect(f?.level).toBe(b.level);
			}
		}
	});

	it("runs the pass of light across the glyph only during the ink pass", () => {
		const left = blocks.find((b) => b.c === 0) as (typeof blocks)[number];
		const right = blocks.find((b) => b.c === 5) as (typeof blocks)[number];
		expect(blockFrame(left, tl.ink.start - 1, tl, lay, GLYPH)?.lit).toBe(0);
		const early = tl.ink.start + (tl.ink.end - tl.ink.start) * 0.05;
		expect(blockFrame(left, early, tl, lay, GLYPH)?.lit).toBeGreaterThan(0.5);
		expect(blockFrame(right, early, tl, lay, GLYPH)?.lit).toBe(0);
	});

	it("is finite everywhere over the run, for a phone and for a wide screen", () => {
		for (const [w, h] of [
			[390, 844],
			[1440, 900],
			[3440, 1440],
		] as const) {
			const l = markLayoutFor(w, h, GLYPH);
			for (let t = 0; t <= tl.total; t += 50) {
				for (const b of blocks) {
					const f = blockFrame(b, t, tl, l, GLYPH);
					if (f === null) continue;
					for (const v of Object.values(f)) expect(Number.isFinite(v)).toBe(true);
				}
			}
		}
	});
});
