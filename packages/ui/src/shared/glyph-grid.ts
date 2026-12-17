// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The shape the boot builds: the dark "ut" inside the usertrust chip, sampled from the one bundled mark onto a grid of
 * square cells. The glyph is read from pixels the browser draws from the mark file; it is never redrawn by hand, and
 * nothing here knows what it looks like.
 *
 * Positions are fractions of the chip square (0 to 1), so the same grid serves any size the chip is drawn at.
 */

export interface GlyphGrid {
	/** The cells that hold ink, as [column, row], ordered by column then row. */
	cells: readonly (readonly [number, number])[];
	cols: number;
	rows: number;
	/** One cell's side, as a fraction of the chip. */
	cell: number;
	/** The grid's left and top edge, as a fraction of the chip. */
	x: number;
	y: number;
}

/** A pixel is ink when it is opaque and dark: the glyph on the chip's gold, never the gold or the empty corners. */
function isInk(rgba: ArrayLike<number>, size: number, x: number, y: number): boolean {
	const i = (y * size + x) * 4;
	return (rgba[i + 3] as number) > 128 && (rgba[i] as number) < 90 && (rgba[i + 1] as number) < 90;
}

/**
 * Samples `rgba` (the chip square, `size` pixels a side, 4 bytes a pixel) onto a grid `cols` cells wide. The ink's
 * bounding box is cut into square cells; a cell is kept when more than half of the points tested in it are ink.
 * Returns null when the square holds no ink, or `cols` or `size` is not a positive whole number.
 */
export function sampleGlyph(rgba: ArrayLike<number>, size: number, cols: number): GlyphGrid | null {
	if (!Number.isInteger(size) || size < 1 || !Number.isInteger(cols) || cols < 1) return null;
	if (rgba.length < size * size * 4) return null;
	let x0 = size;
	let y0 = size;
	let x1 = -1;
	let y1 = -1;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			if (!isInk(rgba, size, x, y)) continue;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
	}
	if (x1 < 0) return null;
	const side = (x1 - x0 + 1) / cols;
	const rows = Math.max(1, Math.ceil((y1 - y0 + 1) / side - 1e-9));
	const cells: [number, number][] = [];
	for (let c = 0; c < cols; c++) {
		for (let r = 0; r < rows; r++) {
			let tested = 0;
			let ink = 0;
			const xa = Math.floor(x0 + c * side);
			const xb = Math.min(size, Math.ceil(x0 + (c + 1) * side));
			const ya = Math.floor(y0 + r * side);
			const yb = Math.min(size, Math.ceil(y0 + (r + 1) * side));
			for (let y = ya; y < yb; y++) {
				for (let x = xa; x < xb; x++) {
					tested++;
					if (isInk(rgba, size, x, y)) ink++;
				}
			}
			if (tested > 0 && ink / tested > 0.5) cells.push([c, r]);
		}
	}
	if (cells.length === 0) return null;
	return { cells, cols, rows, cell: side / size, x: x0 / size, y: y0 / size };
}
