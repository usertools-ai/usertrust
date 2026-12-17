// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The boot's closing into the whole mark, as pure functions. When the last block has landed and the pass of light has
 * run, the written blocks break apart: one child block is made for every cell of the mark, flies from the nearest
 * written block along a curve to its cell, and takes that cell's colour on the way (gold for the chip, ink for the
 * "ut" and the bomb, white for the name). The crisp mark, from the one mark file, takes over; it holds; the boot fades.
 */

import {
	type Block,
	buildTimeline,
	clamp,
	easeInOut,
	type Layout,
	mix,
	type Span,
	seeded,
	type Timeline,
} from "./boot-timeline.js";
import type { GlyphGrid } from "./glyph-grid.js";
import type { MarkGrid, Tone } from "./mark-grid.js";

/**
 * The mark file's size in its own units: its viewBox (`tests/brand-mark.test.ts` holds this to the file). The chip is
 * the file's left square, `MARK_H` on a side.
 */
export const MARK_W = 942;
export const MARK_H = 256;

const CHILD_MS = 640;
const HOLD_MS = 600;
const FADE_MS = 300;

export interface MarkTimeline extends Timeline {
	/** The children fly (the last one lands about 1.6 s after the pass of light starts). */
	close: Span;
}

/** The phases for `waves` waves: the build, then the close (1.64 s), a hold and the fade. */
export function markTimeline(waves: number): MarkTimeline {
	const { gap, buildEnd } = buildTimeline(waves);
	const ink = { start: buildEnd, end: buildEnd + 380 };
	const close = { start: ink.start + 300, end: ink.start + 1620 };
	const crisp = { start: ink.start + 1400, end: ink.start + 1640 };
	const fade = { start: crisp.end + HOLD_MS, end: crisp.end + HOLD_MS + FADE_MS };
	return {
		gap,
		build: { start: 0, end: buildEnd },
		ink,
		crisp,
		fade,
		total: fade.end,
		close,
	};
}

/** Where things are, in CSS pixels: the build grid and the mark are centred on the view. */
export interface MarkLayout extends Layout {
	markX: number;
	markY: number;
	markW: number;
	markH: number;
}

export function markLayoutFor(viewW: number, viewH: number, glyph: GlyphGrid): MarkLayout {
	const short = Math.min(viewW, viewH);
	const markW = Math.min(viewW * 0.72, 680);
	const markH = (markW * MARK_H) / MARK_W;
	const cell = clamp(
		Math.floor(Math.min((viewW * 0.64) / glyph.cols, (viewH * 0.64) / glyph.rows)),
		8,
		26,
	);
	const gx = viewW / 2 - (glyph.cols * cell) / 2;
	const gy = viewH / 2 - (glyph.rows * cell) / 2;
	const markX = viewW / 2 - markW / 2;
	const markY = viewH / 2 - markH / 2;
	return {
		viewW,
		viewH,
		cell,
		gx,
		gy,
		slide: short * 0.4,
		markX,
		markY,
		markW,
		markH,
	};
}

export interface Child {
	/** Where the child starts (the centre of the written block it comes from) and where it ends (the centre of its cell). */
	sx: number;
	sy: number;
	tx: number;
	ty: number;
	/** Its side at the end. */
	ts: number;
	tone: Tone;
	/** When it starts to move, ms after the pass of light starts. */
	delay: number;
	/** How far its path bends, as a fraction of the way between its ends. */
	bend: number;
}

/** One child for each cell of `grid`, fed by the nearest written block (horizontal distance counts for less). */
export function planChildren(
	blocks: readonly Block[],
	lay: MarkLayout,
	grid: MarkGrid,
	seed: number,
): Child[] {
	if (blocks.length === 0) return [];
	const rand = seeded(seed);
	const src = blocks.map((b) => ({
		x: lay.gx + b.c * lay.cell + lay.cell / 2,
		y: lay.gy + b.r * lay.cell + lay.cell / 2,
	}));
	const ts = lay.markW * grid.cell;
	return grid.cells.map((c) => {
		const tx = lay.markX + c.x * lay.markW;
		const ty = lay.markY + c.y * lay.markH;
		let best = src[0] as { x: number; y: number };
		let bd = Number.POSITIVE_INFINITY;
		for (const p of src) {
			const q = (p.x - tx) ** 2 * 0.25 + (p.y - ty) ** 2;
			if (q < bd) {
				bd = q;
				best = p;
			}
		}
		const dist = Math.hypot(best.x - tx, best.y - ty);
		return {
			sx: best.x,
			sy: best.y,
			tx,
			ty,
			ts,
			tone: c.tone,
			delay: 300 + Math.min(520, dist * 0.9) + rand() * 160,
			bend: (rand() - 0.5) * 0.6,
		};
	});
}

export type Rgb = readonly [number, number, number];
export const GOLD: Rgb = [232, 181, 75];
export const TONES: Record<Tone, Rgb> = {
	gold: GOLD,
	ink: [8, 8, 10],
	white: [255, 255, 255],
};

export interface ChildFrame {
	x: number;
	y: number;
	size: number;
	radius: number;
	colour: Rgb;
	/** 0 to 1: a soft lift in the colour while it flies. */
	sheen: number;
	/** 0 to 1: the child fades as the crisp mark takes over. */
	alpha: number;
}

const bezier = (a: number, m: number, b: number, k: number): number =>
	(1 - k) * (1 - k) * a + 2 * (1 - k) * k * m + k * k * b;

/** What to draw for one child at time `t`; null before it starts to move. */
export function childFrame(
	c: Child,
	t: number,
	tl: MarkTimeline,
	lay: MarkLayout,
): ChildFrame | null {
	const p = clamp((t - tl.ink.start - c.delay) / CHILD_MS);
	if (p <= 0) return null;
	const k = easeInOut(p);
	const mx = (c.sx + c.tx) / 2 - (c.ty - c.sy) * c.bend;
	const my = (c.sy + c.ty) / 2 + (c.tx - c.sx) * c.bend;
	const size = mix(lay.cell * 0.5, c.ts + 0.6, k);
	const turn = easeInOut(clamp((p - 0.25) / 0.6));
	const to = TONES[c.tone];
	return {
		x: bezier(c.sx, mx, c.tx, k) - size / 2,
		y: bezier(c.sy, my, c.ty, k) - size / 2,
		size,
		radius: mix(size * 0.25, 0, k),
		colour: [mix(GOLD[0], to[0], turn), mix(GOLD[1], to[1], turn), mix(GOLD[2], to[2], turn)],
		sheen: p < 0.85 ? 0.22 * (1 - p) : 0,
		alpha: 1 - handoff(t, tl),
	};
}

/** How much the crisp mark has taken over, 0 to 1. */
export const handoff = (t: number, tl: MarkTimeline): number =>
	clamp((t - tl.crisp.start) / (tl.crisp.end - tl.crisp.start));

/** How far the written blocks have left (they break apart into children), 0 to 1. */
export const leave = (t: number, tl: MarkTimeline): number => clamp((t - tl.ink.start - 300) / 500);

/** A soft lit ground behind the mark, so its dark parts read on the black: 0 to 1. The mark itself is never altered. */
export const markGround = (t: number, tl: MarkTimeline): number =>
	clamp((t - tl.ink.start - 700) / 600) * (1 - handoff(t, tl) * 0.3);

/** The one ring of light that goes out as the crisp mark arrives; null outside its time. */
export function markRing(
	t: number,
	tl: MarkTimeline,
	lay: MarkLayout,
): {
	x: number;
	y: number;
	w: number;
	h: number;
	radius: number;
	alpha: number;
	line: number;
} | null {
	const start = tl.crisp.start;
	const k = clamp((t - start) / 640);
	if (t < start || k >= 1) return null;
	const padX = lay.markW * 0.04 + k * lay.markW * 0.5;
	const padY = lay.markH * 0.1 + k * lay.markH * 1.4;
	return {
		x: lay.markX - padX,
		y: lay.markY - padY,
		w: lay.markW + 2 * padX,
		h: lay.markH + 2 * padY,
		radius: lay.markH * 0.5 + padY,
		alpha: 0.5 * (1 - k),
		line: 2.5 * (1 - k) + 0.5,
	};
}
