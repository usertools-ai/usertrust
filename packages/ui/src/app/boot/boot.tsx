// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The vault boot: when the desk opens, the vault's record is written out as blocks, wave by wave, and the blocks become
 * the usertrust mark. It is drawn from this vault's own facts (`GET /api/vault-facts`), so a week-old vault and a year-old
 * one boot differently. It runs once per session. Any key but a modifier, a click or a tap skips it at once (Tab keeps
 * focus on its link, so a keyboard reader can reach it); a link in the corner turns it off for good; and a reader who
 * asked for reduced motion is shown the finished mark without any.
 *
 * It claims nothing: it has no words. When the facts or the mark cannot be had, or the vault's own record does not hold
 * up (a chain that does not verify, or a checkpoint record that cannot be read or contradicts itself), it draws nothing:
 * the black cover that lies over the desk from the first frame lifts as soon as that is known, after up to 3 s for a
 * server that does not answer. Its life, from the listeners it adds to the one way it ends, is `boot-session.ts`.
 */

import { useEffect, useRef, useState } from "react";
import type { VaultFacts } from "../../shared/api.js";
import {
	type BootGate,
	bootGate,
	type FlagStore,
	withoutBootParam,
} from "../../shared/boot-gate.js";
import { markLayoutFor, markTimeline, planChildren } from "../../shared/boot-mark-close.js";
import { bootWaves } from "../../shared/boot-plan.js";
import { planBlocks } from "../../shared/boot-timeline.js";
import { drawDots, drawFrame, type Scene } from "./boot-canvas.js";
import {
	type BootKeyEvent,
	type BootSession,
	type Clock,
	type Frames,
	type ListenerTarget,
	startBootSession,
} from "./boot-session.js";
import { loadVaultFacts } from "./load-vault-facts.js";
import { loadMark, type Mark } from "./mark.js";
import "./boot.css";

/** How long the facts may take before the boot gives up and does not run. */
const FACTS_TIMEOUT_MS = 3000;
/** The device pixel ratio is capped: the boot is flat colour and does not need more. */
const MAX_DPR = 2;

function store(kind: "session" | "local"): FlagStore | null {
	try {
		return kind === "session" ? window.sessionStorage : window.localStorage;
	} catch {
		return null;
	}
}

function readGate(): BootGate {
	let reduced = false;
	try {
		reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	} catch {
		reduced = false;
	}
	return bootGate({
		search: window.location.search,
		session: store("session"),
		local: store("local"),
		reducedMotion: reduced,
	});
}

/** The window, as the session's listener target (the one place the event types are narrowed). */
const windowTarget: ListenerTarget = {
	addEventListener: (type: string, fn: (e: BootKeyEvent) => void, capture: boolean) =>
		window.addEventListener(type, fn as unknown as EventListener, capture),
	removeEventListener: (type: string, fn: (e: BootKeyEvent) => void, capture: boolean) =>
		window.removeEventListener(type, fn as unknown as EventListener, capture),
};

const browserClock: Clock = {
	now: () => performance.now(),
	requestFrame: (fn) => requestAnimationFrame(fn),
	cancelFrame: (id) => cancelAnimationFrame(id),
	after: (fn, ms) => window.setTimeout(fn, ms),
	cancelAfter: (id) => clearTimeout(id),
};

/** Takes `?boot=on` out of the address without adding a history entry. */
function dropBootParam(): void {
	try {
		const { pathname, search, hash } = window.location;
		const next = withoutBootParam(search);
		if (next !== search)
			window.history.replaceState(window.history.state, "", pathname + next + hash);
	} catch {
		// An address that cannot be rewritten stays as it is.
	}
}

/** The drawing for these facts and this mark on `el`; null when the canvas has no 2D context. */
function framesFor(
	el: HTMLCanvasElement,
	cover: HTMLElement | null,
	facts: VaultFacts,
	mark: Mark,
): Frames | null {
	const ctx = el.getContext("2d");
	if (ctx === null) return null;
	const waves = bootWaves(facts);
	const blocks = planBlocks(mark.glyph, waves, facts.events);
	const tl = markTimeline(waves.length);
	let scene: Scene;
	const size = (): void => {
		const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
		const w = window.innerWidth;
		const h = window.innerHeight;
		el.width = Math.round(w * dpr);
		el.height = Math.round(h * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		const lay = markLayoutFor(w, h, mark.glyph);
		const dots = document.createElement("canvas");
		drawDots(dots, lay, dpr);
		const children = planChildren(blocks, lay, mark.grid, facts.events);
		scene = { ctx, lay, glyph: mark.glyph, blocks, children, tl, mark: mark.image, dots };
	};
	size();
	return {
		total: tl.total,
		still: tl.crisp.end,
		resize: size,
		paint(t) {
			const opacity = drawFrame(scene, t);
			if (cover !== null) cover.style.opacity = String(opacity);
		},
	};
}

export function Boot(): React.JSX.Element | null {
	// Decided once, before the first paint, so a boot that will run covers the desk from the first frame.
	const [gate] = useState(readGate);
	const [gone, setGone] = useState(gate.mode === "skip");
	const root = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const off = useRef<HTMLButtonElement>(null);
	const session = useRef<BootSession | null>(null);

	useEffect(() => {
		if (gate.mode === "skip") return;
		const started = startBootSession<Mark>({
			gate,
			target: windowTarget,
			session: store("session"),
			local: store("local"),
			clock: browserClock,
			offFocused: () => document.activeElement === off.current,
			focusOff: () => off.current?.focus(),
			dropBootParam,
			loadFacts: () => loadVaultFacts(fetch, FACTS_TIMEOUT_MS),
			loadMark,
			build: (facts, mark) =>
				canvas.current === null ? null : framesFor(canvas.current, root.current, facts, mark),
			onEnd: () => setGone(true),
		});
		session.current = started;
		return () => {
			started.dispose();
			session.current = null;
		};
	}, [gate]);

	if (gone) return null;
	return (
		<div ref={root} className="ut-boot">
			{/* A click or tap on the picture skips the boot, and so does any key (see boot-session.ts). */}
			{/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: a canvas takes no focus; the picture is decoration and the click a pointer's shortcut, while every key skips too. */}
			<canvas
				ref={canvas}
				className="ut-boot-canvas"
				aria-hidden="true"
				onClick={() => session.current?.skip()}
			/>
			<button
				ref={off}
				type="button"
				className="ut-boot-off"
				onClick={() => session.current?.off()}
			>
				Don't show this again
			</button>
		</div>
	);
}
