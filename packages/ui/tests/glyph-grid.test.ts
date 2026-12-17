// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import { sampleGlyph } from "../src/shared/glyph-grid.js";

const GOLD = [232, 181, 75, 255] as const;
const INK = [8, 8, 10, 255] as const;
const NONE = [0, 0, 0, 0] as const;

/** A `size` square of gold with `ink` rectangles [x, y, w, h] drawn dark on it, and clear corners. */
function chip(
	size: number,
	ink: readonly (readonly [number, number, number, number])[],
): Uint8ClampedArray {
	const px = new Uint8ClampedArray(size * size * 4);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const corner = x + y < 6;
			const inInk = ink.some(([a, b, w, h]) => x >= a && x < a + w && y >= b && y < b + h);
			px.set(corner ? NONE : inInk ? INK : GOLD, (y * size + x) * 4);
		}
	}
	return px;
}

describe("sampleGlyph", () => {
	it("samples the dark shape on the gold onto square cells, as fractions of the chip", () => {
		// An L on a 100 square: a bar 20 wide and 60 tall, with a foot reaching 40 wide at its bottom 20.
		const px = chip(100, [
			[30, 20, 20, 60],
			[30, 60, 40, 20],
		]);
		const g = sampleGlyph(px, 100, 4);
		expect(g).not.toBeNull();
		if (g === null) return;
		expect([g.cols, g.rows]).toEqual([4, 6]);
		expect(g.x).toBeCloseTo(0.3, 10);
		expect(g.y).toBeCloseTo(0.2, 10);
		expect(g.cell).toBeCloseTo(0.1, 10);
		const want: string[] = [];
		for (const c of [0, 1]) for (let r = 0; r < 6; r++) want.push(`${c},${r}`);
		for (const c of [2, 3]) for (const r of [4, 5]) want.push(`${c},${r}`);
		expect(g.cells.map(([c, r]) => `${c},${r}`)).toEqual(want);
	});

	it("keeps a cell only when more than half of it is ink", () => {
		// 2 cells across a bar 35 wide: each cell is 17.5 px a side. A bar 10 tall fills 57% of its row; 8 tall, 44%.
		expect(sampleGlyph(chip(100, [[10, 10, 35, 10]]), 100, 2)?.cells).toEqual([
			[0, 0],
			[1, 0],
		]);
		expect(sampleGlyph(chip(100, [[10, 10, 35, 8]]), 100, 2)).toBeNull();
	});

	it("never counts the gold or the clear corners as ink", () => {
		expect(sampleGlyph(chip(64, []), 64, 8)).toBeNull();
	});

	it("is null for a bad size, a bad column count, or too few bytes", () => {
		const px = chip(32, [[8, 8, 8, 8]]);
		expect(sampleGlyph(px, 0, 4)).toBeNull();
		expect(sampleGlyph(px, 32, 0)).toBeNull();
		expect(sampleGlyph(px, 32, 2.5)).toBeNull();
		expect(sampleGlyph(px.slice(0, 100), 32, 4)).toBeNull();
	});

	it("is the same grid for the same pixels", () => {
		const px = chip(80, [[10, 10, 30, 50]]);
		expect(sampleGlyph(px, 80, 6)).toEqual(sampleGlyph(px, 80, 6));
	});
});
