// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The boot's plan, from the vault's own facts: how many waves it draws and how bright each is. Pure: no DOM, no clock,
 * no random. The same vault gives the same plan.
 *
 * The boot writes the mark left to right in waves, one wave per checkpoint, between `MIN_WAVES` and `MAX_WAVES` of
 * them; a wave is brighter the more events its checkpoint covers. A vault with fewer than `MIN_WAVES` checkpoints
 * (none, or one or two) still gets `MIN_WAVES` waves, cut from the whole chain in equal parts: the drawing is a picture
 * of the vault's size, not a claim that checkpoints exist, and the medals say what is earned.
 */

import type { CheckpointFact, VaultFacts } from "./api.js";

export const MIN_WAVES = 3;
export const MAX_WAVES = 24;

/** The dimmest a wave is drawn, so a wave covering few events is still seen. */
export const MIN_BRIGHTNESS = 0.35;

export interface Wave {
	/** The events this wave covers. */
	events: number;
	/** 0.35 to 1: `MIN_BRIGHTNESS` plus the rest in proportion to the wave's share of the biggest wave. */
	brightness: number;
}

/**
 * At most `cap` of `items`, spread evenly by index, the first and the last always among them, order kept. Fewer than
 * `cap` items come back whole. `cap` below 2 gives the last item only (the newest), or nothing for no items.
 */
export function sampleEvenly<T>(items: readonly T[], cap: number): T[] {
	const n = items.length;
	if (n <= cap) return [...items];
	if (cap < 2) return n === 0 || cap < 1 ? [] : [items[n - 1] as T];
	const picked: T[] = [];
	let last = -1;
	for (let i = 0; i < cap; i++) {
		const at = Math.round((i * (n - 1)) / (cap - 1));
		if (at === last) continue;
		last = at;
		picked.push(items[at] as T);
	}
	return picked;
}

/**
 * The events each wave covers: wave i covers what lies between checkpoint i-1 and checkpoint i (the first, from the
 * start). Events after the newest checkpoint are added to the last wave, so the waves add up to the whole chain. A
 * checkpoint that covers more events than the chain holds, or fewer than the one before it, is clamped, never negative.
 */
function spans(sample: readonly CheckpointFact[], events: number): number[] {
	const out: number[] = [];
	let from = 0;
	for (const c of sample) {
		const to = Math.min(Math.max(c.treeSize, from), events);
		out.push(to - from);
		from = to;
	}
	if (out.length > 0) out[out.length - 1] = (out[out.length - 1] as number) + (events - from);
	return out;
}

/** `total` cut into `parts` whole numbers that differ by at most one and add up to `total`. */
function equalParts(total: number, parts: number): number[] {
	const base = Math.floor(total / parts);
	const extra = total - base * parts;
	return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}

/** The waves for `facts`: `MIN_WAVES` to `MAX_WAVES` of them, oldest first. */
export function bootWaves(facts: VaultFacts): Wave[] {
	const events = Number.isSafeInteger(facts.events) && facts.events > 0 ? facts.events : 0;
	const sample = sampleEvenly(facts.checkpointSample, MAX_WAVES);
	const covered =
		sample.length >= MIN_WAVES ? spans(sample, events) : equalParts(events, MIN_WAVES);
	const biggest = Math.max(...covered);
	return covered.map((n) => ({
		events: n,
		brightness:
			biggest > 0 ? MIN_BRIGHTNESS + (1 - MIN_BRIGHTNESS) * (n / biggest) : MIN_BRIGHTNESS,
	}));
}
