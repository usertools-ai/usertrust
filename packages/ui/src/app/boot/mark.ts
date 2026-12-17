// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The one mark, read for the boot. The file is `brand/usertrust-mark.svg`, bundled by the build into the page as a data
 * URL (the same import the header uses): nothing is fetched, and the glyph is never drawn by hand. The browser rasterises
 * the file; this reads the pixels of its chip.
 */

import markUrl from "../../../brand/usertrust-mark.svg?inline";
import { MARK_H, MARK_W } from "../../shared/boot-mark-close.js";
import { type GlyphGrid, sampleGlyph } from "../../shared/glyph-grid.js";
import { type MarkGrid, sampleMark } from "../../shared/mark-grid.js";

/** Pixels per unit when the chip is read: the chip is `MARK_H * SCALE` pixels square. */
const SCALE = 2;
/** The glyph is sampled onto a grid about this many cells wide. */
export const GLYPH_COLS = 22;
/** The whole mark is cut into cells this many mark units (pixels at 1x) wide, sampled every 2 units. */
const MARK_CELL = 9;

export interface Mark {
	/** The mark, decoded, to draw crisp. */
	image: HTMLImageElement;
	/** The glyph inside the chip, on a grid. */
	glyph: GlyphGrid;
	/** The whole mark (chip, bomb and name), on a grid of coloured cells. */
	grid: MarkGrid;
}

/** Decodes the mark and samples its chip's glyph; null when the browser cannot (the boot then does not run). */
export async function loadMark(): Promise<Mark | null> {
	try {
		const image = new Image();
		image.src = markUrl;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = MARK_W * SCALE;
		canvas.height = MARK_H * SCALE;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (ctx === null) return null;
		// An explicit size: the file gives a ratio and no size of its own, so the browser scales it to this.
		ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
		const side = MARK_H * SCALE;
		const glyph = sampleGlyph(ctx.getImageData(0, 0, side, side).data, side, GLYPH_COLS);
		const all = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
		const grid = sampleMark(all, canvas.width, canvas.height, MARK_CELL * SCALE, SCALE * 2);
		return glyph === null || grid === null ? null : { image, glyph, grid };
	} catch {
		return null;
	}
}
