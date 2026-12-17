// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The whole usertrust mark (the chip, the bomb and the name) read as a grid of cells, each with the one colour that
 * covers most of it. The boot's closing is built from this: every cell gets one block that flies to it and takes its
 * colour. It reads pixels the browser rasterised from the one mark file; it holds no shape of its own.
 */

export type Tone = "gold" | "ink" | "white";

export interface MarkCell {
	/** The cell's centre as a fraction of the mark's width and of its height, 0 to 1. */
	x: number;
	y: number;
	tone: Tone;
}

export interface MarkGrid {
	cells: MarkCell[];
	/** One cell's side as a fraction of the mark's width (cells are square, so of its height times height/width). */
	cell: number;
}

/**
 * Cuts `rgba` (width `w`, height `h`, 4 bytes a pixel) into square cells of `cell` pixels and keeps each cell that one
 * colour covers by at least half. White is all three channels above 200; gold is red above 150 and green above 120;
 * anything else drawn is ink. A cell is sampled every `step` pixels, and a transparent sample counts for no colour.
 * Returns null when the arguments do not fit the data or no cell has a colour.
 */
export function sampleMark(
	rgba: Uint8ClampedArray | readonly number[],
	w: number,
	h: number,
	cell: number,
	step: number,
): MarkGrid | null {
	if (![w, h, cell, step].every((n) => Number.isInteger(n) && n >= 1)) return null;
	if (rgba.length !== w * h * 4) return null;
	const cells: MarkCell[] = [];
	for (let y = 0; y + cell <= h; y += cell) {
		for (let x = 0; x + cell <= w; x += cell) {
			let gold = 0;
			let ink = 0;
			let white = 0;
			let n = 0;
			for (let yy = y; yy < y + cell; yy += step) {
				for (let xx = x; xx < x + cell; xx += step) {
					n++;
					const i = (yy * w + xx) * 4;
					if ((rgba[i + 3] ?? 0) < 128) continue;
					const r = rgba[i] ?? 0;
					const g = rgba[i + 1] ?? 0;
					const b = rgba[i + 2] ?? 0;
					if (r > 200 && g > 200 && b > 200) white++;
					else if (r > 150 && g > 120) gold++;
					else ink++;
				}
			}
			const best = Math.max(gold, ink, white);
			if (best / n < 0.5) continue;
			const tone: Tone = best === gold ? "gold" : best === white ? "white" : "ink";
			cells.push({ x: (x + cell / 2) / w, y: (y + cell / 2) / h, tone });
		}
	}
	return cells.length === 0 ? null : { cells, cell: cell / w };
}
