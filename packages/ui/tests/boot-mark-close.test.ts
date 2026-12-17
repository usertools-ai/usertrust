// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import {
	childFrame,
	GOLD,
	handoff,
	leave,
	MARK_H,
	MARK_W,
	markGround,
	markLayoutFor,
	markRing,
	markTimeline,
	planChildren,
	TONES,
} from "../src/shared/boot-mark-close.js";
import { blockFrame, FLY_MS, planBlocks } from "../src/shared/boot-timeline.js";
import type { GlyphGrid } from "../src/shared/glyph-grid.js";
import type { MarkGrid } from "../src/shared/mark-grid.js";

/** The first of a list that must not be empty. */
function first<T>(a: readonly T[]): T {
	const v = a[0];
	if (v === undefined) throw new Error("empty");
	return v;
}

const GLYPH: GlyphGrid = {
	cols: 6,
	rows: 4,
	cell: 0.07,
	x: 0.29,
	y: 0.31,
	cells: Array.from({ length: 6 }, (_, c) =>
		Array.from({ length: 4 }, (_, r) => [c, r] as const),
	).flat(),
};
const waves = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ events: 100, brightness: 0.35 + (0.65 * (i + 1)) / n }));
const GRID: MarkGrid = {
	cell: 9 / MARK_W,
	cells: [
		{ x: 0.05, y: 0.5, tone: "gold" },
		{ x: 0.1, y: 0.4, tone: "ink" },
		{ x: 0.6, y: 0.5, tone: "white" },
		{ x: 0.9, y: 0.5, tone: "white" },
		{ x: 0.3, y: 0.1, tone: "gold" },
	],
};

describe("markTimeline", () => {
	it("runs three to four and a half seconds for 3 to 24 waves, its phases in order", () => {
		for (let w = 3; w <= 24; w++) {
			const tl = markTimeline(w);
			expect(tl.total).toBeGreaterThanOrEqual(3000);
			expect(tl.total).toBeLessThanOrEqual(4500);
			expect(tl.ink.start).toBe(tl.build.end);
			expect(tl.close.start).toBeGreaterThan(tl.ink.start);
			expect(tl.crisp.start).toBeGreaterThan(tl.close.start);
			expect(tl.close.end).toBeLessThanOrEqual(tl.crisp.end);
			expect(tl.fade.start).toBeGreaterThan(tl.crisp.end);
			expect(tl.total).toBe(tl.fade.end);
		}
	});

	it("holds the finished mark for 600 ms before it fades, and fades over 300", () => {
		const tl = markTimeline(8);
		expect(tl.fade.start - tl.crisp.end).toBe(600);
		expect(tl.fade.end - tl.fade.start).toBe(300);
	});
});

describe("markLayoutFor", () => {
	it("centres the build grid and the mark on the view, the mark at the file's proportions", () => {
		for (const [w, h] of [
			[1440, 900],
			[390, 844],
			[3000, 600],
		] as const) {
			const l = markLayoutFor(w, h, GLYPH);
			expect(l.markX + l.markW / 2).toBeCloseTo(w / 2, 9);
			expect(l.markY + l.markH / 2).toBeCloseTo(h / 2, 9);
			expect(l.markW / l.markH).toBeCloseTo(MARK_W / MARK_H, 9);
			expect(l.gx + (GLYPH.cols * l.cell) / 2).toBeCloseTo(w / 2, 9);
			expect(l.gy + (GLYPH.rows * l.cell) / 2).toBeCloseTo(h / 2, 9);
			expect(l.markW).toBeLessThanOrEqual(680);
			expect(l.markW).toBeLessThanOrEqual(w * 0.72 + 1e-9);
		}
	});
});

describe("written blocks in this ending", () => {
	it("do not contract: a landed block sits in its build cell until it leaves", () => {
		const tl = markTimeline(6);
		const lay = markLayoutFor(1440, 900, GLYPH);
		for (const b of planBlocks(GLYPH, waves(6), 5)) {
			const f = blockFrame(b, tl.ink.end + 100, tl, lay, GLYPH);
			const inset = 0.07 * lay.cell;
			expect(f?.x).toBeCloseTo(lay.gx + b.c * lay.cell + inset, 9);
			expect(f?.y).toBeCloseTo(lay.gy + b.r * lay.cell + inset, 9);
			expect(f?.size).toBeCloseTo(lay.cell - 2 * inset, 9);
		}
		const b0 = first(planBlocks(GLYPH, waves(6), 5));
		expect(blockFrame(b0, b0.delay + FLY_MS, tl, lay, GLYPH)).not.toBeNull();
	});

	it("leave over 500 ms starting 300 ms after the pass of light starts", () => {
		const tl = markTimeline(6);
		expect(leave(tl.ink.start + 300, tl)).toBe(0);
		expect(leave(tl.ink.start + 550, tl)).toBeCloseTo(0.5, 9);
		expect(leave(tl.ink.start + 800, tl)).toBe(1);
		expect(leave(0, tl)).toBe(0);
	});
});

describe("planChildren", () => {
	const blocks = planBlocks(GLYPH, waves(6), 5);
	const lay = markLayoutFor(1440, 900, GLYPH);

	it("makes one child for each cell, ending at that cell's centre, with its tone", () => {
		const kids = planChildren(blocks, lay, GRID, 9);
		expect(kids.length).toBe(GRID.cells.length);
		kids.forEach((k, i) => {
			const c = GRID.cells[i] ?? first([]);
			expect(k.tx).toBeCloseTo(lay.markX + c.x * lay.markW, 9);
			expect(k.ty).toBeCloseTo(lay.markY + c.y * lay.markH, 9);
			expect(k.tone).toBe(c.tone);
			expect(k.ts).toBeCloseTo(lay.markW * GRID.cell, 9);
		});
	});

	it("starts each child at the centre of a written block, the nearest in the weighted distance", () => {
		const centres = blocks.map((b) => [
			lay.gx + b.c * lay.cell + lay.cell / 2,
			lay.gy + b.r * lay.cell + lay.cell / 2,
		]);
		for (const k of planChildren(blocks, lay, GRID, 9)) {
			expect(
				centres.some(
					([x, y]) => Math.abs((x ?? 0) - k.sx) < 1e-9 && Math.abs((y ?? 0) - k.sy) < 1e-9,
				),
			).toBe(true);
			const q = (x: number, y: number) => (x - k.tx) ** 2 * 0.25 + (y - k.ty) ** 2;
			const mine = q(k.sx, k.sy);
			for (const [x, y] of centres) expect(q(x ?? 0, y ?? 0)).toBeGreaterThanOrEqual(mine - 1e-9);
		}
	});

	it("is the same for the same seed, differs for another, and keeps every delay in 300 to 980 ms", () => {
		const a = planChildren(blocks, lay, GRID, 9);
		expect(planChildren(blocks, lay, GRID, 9)).toEqual(a);
		expect(planChildren(blocks, lay, GRID, 10)).not.toEqual(a);
		for (const k of a) {
			expect(k.delay).toBeGreaterThanOrEqual(300);
			expect(k.delay).toBeLessThan(980);
			expect(Math.abs(k.bend)).toBeLessThanOrEqual(0.3);
		}
	});

	it("is empty when there are no blocks to feed it", () => {
		expect(planChildren([], lay, GRID, 9)).toEqual([]);
	});
});

describe("childFrame", () => {
	const tl = markTimeline(6);
	const lay = markLayoutFor(1440, 900, GLYPH);
	const kids = planChildren(planBlocks(GLYPH, waves(6), 5), lay, GRID, 9);

	it("does not exist before its delay, starts gold at its block, and ends on its cell in its tone", () => {
		for (const k of kids) {
			const t0 = tl.ink.start + k.delay;
			expect(childFrame(k, t0 - 1, tl, lay)).toBeNull();
			expect(childFrame(k, t0 - 50, tl, lay)).toBeNull();
			const early = childFrame(k, t0 + 5, tl, lay);
			expect(early?.colour.map(Math.round)).toEqual([...GOLD]);
			const done = childFrame(k, t0 + 640, tl, lay);
			expect((done?.x ?? 0) + (done?.size ?? 0) / 2).toBeCloseTo(k.tx, 6);
			expect((done?.y ?? 0) + (done?.size ?? 0) / 2).toBeCloseTo(k.ty, 6);
			expect(done?.colour.map(Math.round)).toEqual([...TONES[k.tone]]);
			expect(done?.radius).toBeCloseTo(0, 9);
			expect(done?.size).toBeCloseTo(k.ts + 0.6, 9);
		}
	});

	it("fades as the crisp mark takes over, and is gone when it has", () => {
		const k = first(kids);
		expect(childFrame(k, tl.crisp.start, tl, lay)?.alpha).toBe(1);
		expect(childFrame(k, tl.crisp.end, tl, lay)?.alpha).toBe(0);
		const mid = childFrame(k, (tl.crisp.start + tl.crisp.end) / 2, tl, lay)?.alpha ?? -1;
		expect(mid).toBeGreaterThan(0);
		expect(mid).toBeLessThan(1);
	});
});

describe("handoff, ground and ring", () => {
	const tl = markTimeline(8);
	const lay = markLayoutFor(1440, 900, GLYPH);

	it("hand the mark over from 0 to 1 across the crisp span", () => {
		expect(handoff(tl.crisp.start - 1, tl)).toBe(0);
		expect(handoff(tl.crisp.end, tl)).toBe(1);
	});

	it("lights the ground before the hand-over and keeps most of it after", () => {
		expect(markGround(tl.ink.start, tl)).toBe(0);
		expect(markGround(tl.ink.start + 1300, tl)).toBe(1);
		expect(markGround(tl.crisp.end, tl)).toBeCloseTo(0.7, 9);
	});

	it("sends one ring out around the mark as it arrives, and none before or after", () => {
		expect(markRing(tl.crisp.start - 1, tl, lay)).toBeNull();
		expect(markRing(tl.crisp.start + 640, tl, lay)).toBeNull();
		const r = markRing(tl.crisp.start + 320, tl, lay);
		expect(r).not.toBeNull();
		expect(r?.w).toBeGreaterThan(lay.markW);
		expect(r?.alpha).toBeGreaterThan(0);
		expect(r?.alpha).toBeLessThan(0.5);
	});
});
