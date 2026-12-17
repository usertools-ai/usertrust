// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import { sampleMark } from "../src/shared/mark-grid.js";

type Px = readonly [number, number, number, number];
const GOLD: Px = [232, 181, 75, 255];
const INK: Px = [8, 8, 10, 255];
const WHITE: Px = [255, 255, 255, 255];
const CLEAR: Px = [0, 0, 0, 0];

/** An image `w` x `h` whose pixel (x, y) is `paint(x, y)`. */
function image(w: number, h: number, paint: (x: number, y: number) => Px): Uint8ClampedArray {
	const out = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) out.set(paint(x, y), (y * w + x) * 4);
	}
	return out;
}

describe("sampleMark", () => {
	// 12 x 4 pixels, cells of 4: gold | ink | white
	const data = image(12, 4, (x) => (x < 4 ? GOLD : x < 8 ? INK : WHITE));

	it("gives each cell the one colour that covers it, at its centre as a fraction of the image", () => {
		const g = sampleMark(data, 12, 4, 4, 1);
		expect(g?.cells).toEqual([
			{ x: 2 / 12, y: 0.5, tone: "gold" },
			{ x: 6 / 12, y: 0.5, tone: "ink" },
			{ x: 10 / 12, y: 0.5, tone: "white" },
		]);
		expect(g?.cell).toBeCloseTo(4 / 12, 12);
	});

	it("skips a cell that is transparent, or where no colour covers half of it", () => {
		const clear = image(8, 4, (x) => (x < 4 ? GOLD : CLEAR));
		expect(sampleMark(clear, 8, 4, 4, 1)?.cells.map((c) => c.tone)).toEqual(["gold"]);
		// a cell that is 3/8 gold, 3/8 ink, 2/8 clear has no majority colour
		const mixed = image(4, 2, (x, y) => (y === 0 ? (x < 3 ? GOLD : CLEAR) : x < 3 ? INK : CLEAR));
		expect(sampleMark(mixed, 4, 2, 2, 1)?.cells.length).toBe(1);
		const thirds = image(4, 4, (x, y) =>
			(x + y) % 4 === 0 ? GOLD : (x + y) % 4 === 1 ? INK : CLEAR,
		);
		expect(sampleMark(thirds, 4, 4, 4, 1)).toBeNull();
	});

	it("takes a cell that is exactly half one colour, and prefers gold, then white, then ink, on a tie", () => {
		const half = image(4, 4, (x) => (x < 2 ? GOLD : INK));
		expect(sampleMark(half, 4, 4, 4, 1)?.cells.map((c) => c.tone)).toEqual(["gold"]);
		const wi = image(4, 4, (x) => (x < 2 ? WHITE : INK));
		expect(sampleMark(wi, 4, 4, 4, 1)?.cells.map((c) => c.tone)).toEqual(["white"]);
	});

	it("classes colours by the same thresholds on every channel", () => {
		const one = (p: Px) =>
			sampleMark(
				image(2, 2, () => p),
				2,
				2,
				2,
				1,
			)?.cells[0]?.tone;
		expect(one([201, 201, 201, 255])).toBe("white");
		expect(one([200, 201, 201, 255])).toBe("gold"); // red is above 150 and green above 120
		expect(one([150, 200, 201, 255])).toBe("ink");
		expect(one([232, 181, 75, 255])).toBe("gold");
		expect(one([8, 8, 10, 255])).toBe("ink");
		expect(one([151, 121, 0, 255])).toBe("gold");
		expect(one([150, 121, 0, 255])).toBe("ink");
	});

	it("is null for arguments that do not fit the data, and for an image with nothing in it", () => {
		expect(sampleMark(data, 12, 4, 0, 1)).toBeNull();
		expect(sampleMark(data, 12, 4, 4, 0)).toBeNull();
		expect(sampleMark(data, 11, 4, 4, 1)).toBeNull();
		expect(sampleMark(data, 12.5, 4, 4, 1)).toBeNull();
		expect(sampleMark(new Uint8ClampedArray(16), 2, 2, 2, 1)).toBeNull();
	});

	it("leaves out the partial row and column at the edge, as whole cells only", () => {
		const g = sampleMark(
			image(10, 5, () => GOLD),
			10,
			5,
			4,
			1,
		);
		expect(g?.cells.length).toBe(2); // 2 whole columns, 1 whole row
	});
});
