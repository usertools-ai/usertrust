// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The vault boot's time and space, as pure functions: which block lands when, and where every block is at any moment.
 * The canvas only draws what `blockFrame` says. Nothing here reads the clock or a random source: the same vault and the
 * same size give the same boot, frame for frame.
 *
 * The build: the blocks are written left to right in waves (one per checkpoint, 3 to 24 of them), each sliding in from
 * the nearest side and snapping into its cell with one small overshoot, and a pass of light runs left to right across
 * the glyph. What follows (the blocks break apart and become the whole mark, which holds and fades) is
 * `boot-mark-close.ts`.
 */

import type { Wave } from "./boot-plan.js";
import type { GlyphGrid } from "./glyph-grid.js";

export const FLY_MS = 380;
const JITTER_MS = 60;
const LAND_GLOW_MS = 160;

export const clamp = (v: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, v));
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
export const easeInOut = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Ease out with ONE small overshoot (about 4%), then rest exactly at 1. */
export function easeOutBack(t: number): number {
	const c1 = 1.1;
	const c3 = c1 + 1;
	const p = clamp(t);
	return 1 + c3 * (p - 1) ** 3 + c1 * (p - 1) ** 2;
}

/** A small seeded generator (mulberry32): a vault's boot is the same every time, and no `Math.random` is read. */
export function seeded(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export type Side = "l" | "r" | "t" | "b";

export interface Block {
	c: number;
	r: number;
	wave: number;
	/** When the block starts to move, ms from the start of the run. */
	delay: number;
	/** 0.35 to 1: the wave's brightness. */
	level: number;
	/** The side the block slides in from: the nearest edge of the glyph's grid. */
	from: Side;
}

export interface Span {
	start: number;
	end: number;
}

export interface Timeline {
	/** Gap between the starts of two waves. */
	gap: number;
	/** From the start to the landing of the last block. */
	build: Span;
	/** The pass of light across the glyph. */
	ink: Span;
	/** The crisp mark takes over. */
	crisp: Span;
	fade: Span;
	/** The whole run, the fade included. */
	total: number;
}

/** The build for `waves` waves (3 to 24): the gap between two waves and the moment the last block has landed. */
export function buildTimeline(waves: number): { gap: number; buildEnd: number } {
	const gap = clamp(1400 / Math.max(1, waves), 60, 420);
	return { gap, buildEnd: Math.max(0, waves - 1) * gap + JITTER_MS + FLY_MS };
}

function nearestSide(c: number, r: number, cols: number, rows: number): Side {
	const d: [number, Side][] = [
		[c, "l"],
		[cols - 1 - c, "r"],
		[r, "t"],
		[rows - 1 - r, "b"],
	];
	let best = d[0] as [number, Side];
	for (const entry of d) if (entry[0] < best[0]) best = entry;
	return best[1];
}

/**
 * The blocks of `glyph`, written in the order a ledger is written (by column, then row) and cut into one wave per entry
 * of `waves`, each as large as the others to within one block. A block carries its wave's brightness and a small seeded
 * delay inside the wave, so a wave is a ripple and not a wall.
 */
export function planBlocks(glyph: GlyphGrid, waves: readonly Wave[], seed: number): Block[] {
	const n = glyph.cells.length;
	const w = Math.max(1, waves.length);
	const rand = seeded(seed);
	const { gap } = buildTimeline(w);
	return glyph.cells.map(([c, r], i) => {
		const wave = Math.min(w - 1, Math.floor((i * w) / n));
		return {
			c,
			r,
			wave,
			delay: wave * gap + rand() * JITTER_MS,
			level: waves[wave]?.brightness ?? 1,
			from: nearestSide(c, r, glyph.cols, glyph.rows),
		};
	});
}

/** Where things are on screen, in CSS pixels. */
export interface Layout {
	viewW: number;
	viewH: number;
	/** The build grid: one cell's side and its top-left corner. */
	cell: number;
	gx: number;
	gy: number;
	/** How far a block slides in from its side. */
	slide: number;
}

/** What to draw for one block at time `t`; `null` before the block starts to move. */
export interface BlockFrame {
	x: number;
	y: number;
	/** Side of the square drawn. */
	size: number;
	/** 0 to 1. */
	alpha: number;
	/** 0 to 1: the short glow after the block lands. */
	glow: number;
	/** 0 to 1: the pass of light running across the glyph. */
	lit: number;
	/** 0.35 to 1: the wave's brightness. */
	level: number;
}

const GAP_INSET = 0.07;

export function blockFrame(
	b: Block,
	t: number,
	tl: Timeline,
	lay: Layout,
	glyph: GlyphGrid,
): BlockFrame | null {
	const p = (t - b.delay) / FLY_MS;
	if (p <= 0) return null;
	const e = easeOutBack(p);
	const off = (1 - e) * lay.slide;
	let x = lay.gx + b.c * lay.cell;
	let y = lay.gy + b.r * lay.cell;
	if (b.from === "l") x -= off;
	else if (b.from === "r") x += off;
	else if (b.from === "t") y -= off;
	else y += off;
	const inset = GAP_INSET * lay.cell;
	const sweep = clamp((t - tl.ink.start) / (tl.ink.end - tl.ink.start));
	return {
		x: x + inset,
		y: y + inset,
		size: lay.cell - 2 * inset,
		alpha: clamp(p / 0.35),
		glow: clamp(1 - (t - (b.delay + FLY_MS)) / LAND_GLOW_MS),
		lit:
			t < tl.ink.start || t > tl.ink.end + 200
				? 0
				: clamp(1 - Math.abs(sweep * 1.35 - b.c / glyph.cols) * 4.5),
		level: b.level,
	};
}

/** The whole boot's opacity, 1 until the fade starts and 0 at the end. */
export const bootOpacity = (t: number, tl: Timeline): number =>
	1 - clamp((t - tl.fade.start) / (tl.fade.end - tl.fade.start));
