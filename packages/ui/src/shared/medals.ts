// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Which medals the vault has earned, what is engraved on each, and what its live caption says. Pure.
 *
 * The rules, in short: a medal appears only once it is earned, and a medal that is not earned is not drawn, greyed or
 * mentioned. What is engraved can never go stale (the vault id, the date earned); anything that changes lives in the
 * caption, which says "live". Nothing says more than the vault shows: the checkpoints are this machine's own mirror,
 * so the anchored medal says "on this machine".
 *
 * The product name is written lowercase here, as everywhere in this package (`tests/brand.test.ts` fails a capitalised
 * one). A medal that wants the name in capitals sets it in capitals when it draws; the data stays lowercase.
 *
 * Two more medals exist in the design, Verified and Off-machine. Neither can be earned from what the desk can read
 * today (a passed `usertrust verify` leaves no record the desk reads, and the desk cannot see whether a copy is kept
 * where this machine cannot edit it), so neither is here: this file never returns them.
 */

import type { CheckpointFact, VaultFacts } from "./api.js";

export type MedalId = "chained" | "anchored";

export interface Medal {
	id: MedalId;
	/** The medal's name, as the page and a screen reader say it. */
	name: string;
	/** The permanent engraving, front and back, one entry per line or part. */
	engraving: { front: readonly string[]; back: readonly string[] };
	/** The live caption, shown under the medal. */
	caption: string;
	/** Events since the medal was earned. */
	eventsSince: number;
	/** 0 (new) to 1 (heirloom): `medalAge(eventsSince)`. */
	age: number;
	/** What a reader who cannot see the medal is told: its name, what earned it, and the caption. */
	text: string;
}

const AGE_FLOOR = 3;
const AGE_TOP = Math.log10(1 + 1e8);

/**
 * How worn a medal is, on one scale for every medal, from the events since it was earned: new below 1,000; first signs
 * about 10,000; well worn about 1,000,000; an heirloom at 100,000,000. 52,835 events is 34%.
 */
export function medalAge(eventsSince: number): number {
	const n = Number.isFinite(eventsSince) && eventsSince > 0 ? eventsSince : 0;
	const age = (Math.log10(1 + n) - AGE_FLOOR) / (AGE_TOP - AGE_FLOOR);
	return Math.min(1, Math.max(0, age));
}

/** The vault's short id for an engraving: the first four hex digits of its id, upper case; null when it has none. */
export function shortVaultId(vaultId: string | null): string | null {
	if (vaultId === null) return null;
	const hex = vaultId.replace(/[^0-9a-fA-F]/g, "");
	return hex.length >= 4 ? hex.slice(0, 4).toUpperCase() : null;
}

/** "2026 · 11 · 03": the UTC date of a recorded time, or null when it does not parse. */
export function engravedDate(iso: string | null): string | null {
	if (iso === null) return null;
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return null;
	const d = new Date(ms);
	const two = (n: number): string => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()} · ${two(d.getUTCMonth() + 1)} · ${two(d.getUTCDate())}`;
}

const COUNT = new Intl.NumberFormat("en-US");

function medal(
	id: MedalId,
	name: string,
	engraving: Medal["engraving"],
	caption: string,
	eventsSince: number,
	earnedBy: string,
): Medal {
	return {
		id,
		name,
		engraving,
		caption,
		eventsSince,
		age: medalAge(eventsSince),
		text: `${name} medal. ${earnedBy} ${caption}.`,
	};
}

function chained(facts: VaultFacts, id: string | null): Medal {
	const date = engravedDate(facts.firstEventAt);
	const back = [
		"u s e r t r u s t",
		...(id === null ? [] : [`VAULT ${id}`]),
		...(date === null ? [] : [`EARNED ${date}`]),
		"THE CHAIN BEGINS",
	];
	return medal(
		"chained",
		"Chained",
		{ front: ["usertrust", "CHAINED"], back },
		`every hash link intact · ${COUNT.format(facts.events)} events, live`,
		facts.events - 1,
		"Earned when the first event was chained.",
	);
}

function anchored(facts: VaultFacts, id: string | null, first: CheckpointFact): Medal {
	const newest = facts.newestCheckpoint ?? first;
	// After a mirror was resumed it starts at a later checkpoint: the first one it holds is then not the first one made,
	// so nothing is engraved or counted from it.
	const isFirst = first.seq === 1;
	const date = isFirst ? engravedDate(first.at) : null;
	const front = ["usertrust", "ANCHORED", ...(id === null ? [] : [`VAULT · ${id}`])];
	const back = [
		...(date === null ? [] : [date]),
		...(isFirst ? ["FIRST CHECKPOINT"] : []),
		"ON THIS · MACHINE",
	];
	return medal(
		"anchored",
		"Anchored",
		{ front, back },
		`newest checkpoint #${newest.seq}, on this machine, live`,
		isFirst ? Math.max(0, facts.events - first.treeSize) : 0,
		isFirst
			? "Earned when the first checkpoint was written on this machine."
			: "Earned by a checkpoint written on this machine.",
	);
}

/**
 * The medals the vault has earned, in the order they are shown. Nothing is earned from a chain the last full read did
 * not verify: a vault that fails its own check is a status the desk already shows, and no medal is struck for it.
 */
export function earnedMedals(facts: VaultFacts): Medal[] {
	if (!facts.chainValid || facts.events < 1) return [];
	const id = shortVaultId(facts.vaultId);
	const out = [chained(facts, id)];
	if (facts.checkpointCount >= 1 && facts.firstCheckpoint !== null && !mirrorDamaged(facts)) {
		out.push(anchored(facts, id, facts.firstCheckpoint));
	}
	return out;
}

/**
 * Whether the mirror cannot be counted: a line that could not be read, a mirror that contradicts itself, or a
 * checkpoint that names more events than this server has read. One such thing and the whole mirror earns nothing; the
 * last clears only when the events read reach that checkpoint.
 */
function mirrorDamaged(facts: VaultFacts): boolean {
	return facts.mirrorUnreadable > 0 || facts.mirrorContradictions > 0 || facts.mirrorAhead;
}

/**
 * The honest status line for a checkpoint mirror that cannot be counted, or null when it can (or when there is no
 * mirror). It is shown beside the medals, never as one: a damaged or contradictory record is exactly when no Anchored
 * medal may appear, and a medal drawn from it would claim more than this machine can read. A mirror that is ahead of
 * the events read is told apart from one that contradicts itself, and says so in its own words.
 */
export function mirrorProblem(facts: VaultFacts): string | null {
	if (facts.mirrorUnreadable > 0) {
		return "The checkpoint record on this machine cannot be read cleanly, so no checkpoint is counted.";
	}
	if (facts.mirrorContradictions > 0) {
		return "The checkpoint record on this machine disagrees with itself, so no checkpoint is counted.";
	}
	return facts.mirrorAhead
		? "The checkpoint record on this machine is ahead of the events read, so no checkpoint is counted until they reach it."
		: null;
}
