// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Draws one frame of the vault boot on a 2D canvas. It decides nothing: where a block is, and how lit, comes from
 * `blockFrame`; this file turns that into pixels. One canvas, one context, no allocation per frame beyond the numbers.
 *
 * The colours are the mark's own: its gold, its ink, and a pale gold for the pass of light.
 */

import {
	type Child,
	childFrame,
	handoff,
	leave,
	type MarkLayout,
	type MarkTimeline,
	markGround,
	markRing,
} from "../../shared/boot-mark-close.js";
import {
	type Block,
	type BlockFrame,
	blockFrame,
	bootOpacity,
	type Layout,
	mix,
} from "../../shared/boot-timeline.js";
import type { GlyphGrid } from "../../shared/glyph-grid.js";

type Rgb = readonly [number, number, number];

const GROUND: Rgb = [8, 8, 10];
const GOLD: Rgb = [232, 181, 75];
const PALE: Rgb = [255, 242, 200];

const toCss = (c: Rgb, a = 1): string =>
	`rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
const lerpRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
	mix(a[0], b[0], t),
	mix(a[1], b[1], t),
	mix(a[2], b[2], t),
];

/** The dot grid, aligned to the build grid's cells, drawn once to its own canvas. */
export function drawDots(canvas: HTMLCanvasElement, lay: Layout, dpr: number): void {
	canvas.width = Math.round(lay.viewW * dpr);
	canvas.height = Math.round(lay.viewH * dpr);
	const ctx = canvas.getContext("2d");
	if (ctx === null) return;
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.fillStyle = toCss(GOLD, 0.16);
	const x0 = lay.gx - Math.ceil(lay.gx / lay.cell) * lay.cell;
	const y0 = lay.gy - Math.ceil(lay.gy / lay.cell) * lay.cell;
	for (let y = y0; y < lay.viewH; y += lay.cell) {
		for (let x = x0; x < lay.viewW; x += lay.cell) ctx.fillRect(x - 0.5, y - 0.5, 1.5, 1.5);
	}
}

function rect(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
): void {
	ctx.beginPath();
	if (typeof ctx.roundRect === "function" && r > 0.5) ctx.roundRect(x, y, w, h, r);
	else ctx.rect(x, y, w, h);
}

/** One written block: gold at its wave's brightness, lifted by the glow and the pass of light. */
function fillBlock(ctx: CanvasRenderingContext2D, f: BlockFrame, alpha: number): void {
	const colour = lerpRgb(
		lerpRgb(GOLD, GROUND, 1 - f.level),
		PALE,
		Math.max(f.lit * 0.85, f.glow * 0.55),
	);
	ctx.globalAlpha = f.alpha * alpha;
	if (f.glow > 0.02) {
		ctx.shadowColor = toCss(GOLD, 0.85 * f.glow);
		ctx.shadowBlur = 14 * f.glow;
	}
	ctx.fillStyle = toCss(colour);
	rect(ctx, f.x, f.y, f.size, f.size, f.size * 0.2);
	ctx.fill();
	ctx.shadowBlur = 0;
	ctx.shadowColor = "transparent";
}

/** What the boot draws from, for one size of the view. */
export interface Scene {
	ctx: CanvasRenderingContext2D;
	lay: MarkLayout;
	glyph: GlyphGrid;
	blocks: readonly Block[];
	children: readonly Child[];
	tl: MarkTimeline;
	/** The mark, drawn crisp at the end. */
	mark: CanvasImageSource;
	dots: CanvasImageSource;
}

/**
 * Draws one frame of the boot, `t` ms into the run. The written blocks leave as the children fly to
 * the cells of the mark and take their colours; the crisp mark, at the file's own proportions, takes over; one ring of
 * light goes out. A soft lit ground behind the mark lets its dark parts read on the black; the mark itself is not altered.
 */
export function drawFrame(scene: Scene, t: number): number {
	const { ctx, lay, glyph, blocks, children, tl } = scene;
	ctx.fillStyle = toCss(GROUND);
	ctx.fillRect(0, 0, lay.viewW, lay.viewH);

	const gone = leave(t, tl);
	ctx.globalAlpha = 1 - gone;
	ctx.drawImage(scene.dots, 0, 0, lay.viewW, lay.viewH);
	ctx.globalAlpha = 1;

	const ground = markGround(t, tl);
	if (ground > 0) {
		const cx = lay.viewW / 2;
		const cy = lay.viewH / 2;
		const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, lay.markW * 0.7);
		g.addColorStop(0, `rgba(26,26,38,${0.9 * ground})`);
		g.addColorStop(1, "rgba(26,26,38,0)");
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, lay.viewW, lay.viewH);
	}

	if (gone < 1) {
		for (const b of blocks) {
			const f = blockFrame(b, t, tl, lay, glyph);
			if (f !== null) fillBlock(ctx, f, 1 - gone);
		}
	}

	for (const c of children) {
		const f = childFrame(c, t, tl, lay);
		if (f === null || f.alpha <= 0) continue;
		ctx.globalAlpha = f.alpha;
		ctx.fillStyle = toCss(f.colour);
		rect(ctx, f.x, f.y, f.size, f.size, f.radius);
		ctx.fill();
		if (f.sheen > 0.005) {
			ctx.globalCompositeOperation = "lighter";
			ctx.fillStyle = toCss(PALE, f.sheen);
			ctx.fill();
			ctx.globalCompositeOperation = "source-over";
		}
	}
	ctx.globalAlpha = 1;

	const ring = markRing(t, tl, lay);
	if (ring !== null) {
		ctx.strokeStyle = toCss([255, 226, 160], ring.alpha);
		ctx.lineWidth = ring.line;
		ctx.beginPath();
		if (typeof ctx.roundRect === "function")
			ctx.roundRect(ring.x, ring.y, ring.w, ring.h, ring.radius);
		else ctx.rect(ring.x, ring.y, ring.w, ring.h);
		ctx.stroke();
	}

	const crisp = handoff(t, tl);
	if (crisp > 0) {
		ctx.globalAlpha = crisp;
		ctx.drawImage(scene.mark, lay.markX, lay.markY, lay.markW, lay.markH);
		ctx.globalAlpha = 1;
	}
	return bootOpacity(t, tl);
}
