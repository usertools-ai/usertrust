// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Whether the vault boot runs, and the two flags behind it. Pure but for the stores it is handed.
 *
 * The boot runs once per session (a flag in `sessionStorage`), never when the reader turned it off for good (a flag in
 * `localStorage`, per browser: it is a convenience, not a setting of the vault), and in place of its motion shows the end
 * state when the reader asked the system for reduced motion. `?boot=on` in the address runs it once more and clears the
 * off flag, the way back after turning it off; the parameter is then taken out of the address (`withoutBootParam`), so a
 * reload does not run the boot again and undo a fresh "Don't show this again". Every store access is guarded: a browser that refuses storage (a private
 * window, blocked site data) gets the boot on every load rather than an error.
 */

import type { VaultFacts } from "./api.js";
import { mirrorProblem } from "./medals.js";

export const BOOT_SEEN_KEY = "usertrust.boot.seen";
export const BOOT_OFF_KEY = "usertrust.boot.off";

/** The part of `Storage` the boot uses, so a test can hand it a plain object. */
export interface FlagStore {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export type BootMode = "run" | "still" | "skip";

export interface BootGateInput {
	/** `location.search`. */
	search: string;
	/** `sessionStorage`, or null when the browser has none. */
	session: FlagStore | null;
	/** `localStorage`, or null when the browser has none. */
	local: FlagStore | null;
	reducedMotion: boolean;
}

export interface BootGate {
	mode: BootMode;
	/** The address asked for the boot: the off flag is to be cleared. */
	clearOff: boolean;
}

/** Whether the flag `key` is set in `store`; a store that throws, or is missing, reads as not set. */
export function readFlag(store: FlagStore | null, key: string): boolean {
	try {
		return store?.getItem(key) === "1";
	} catch {
		return false;
	}
}

/** Sets or clears the flag; a store that throws is ignored (the boot is a convenience, never a failure). */
export function writeFlag(store: FlagStore | null, key: string, on: boolean): void {
	try {
		if (on) store?.setItem(key, "1");
		else store?.removeItem(key);
	} catch {
		// Storage refused: the flag is simply not kept.
	}
}

function asked(search: string): boolean {
	return new URLSearchParams(search).getAll("boot").includes("on");
}

export function bootGate(input: BootGateInput): BootGate {
	const force = asked(input.search);
	if (!force && (readFlag(input.local, BOOT_OFF_KEY) || readFlag(input.session, BOOT_SEEN_KEY))) {
		return { mode: "skip", clearOff: false };
	}
	return { mode: input.reducedMotion ? "still" : "run", clearOff: force };
}

/**
 * `search` (a `location.search`) without the `boot=on` that asked for the boot, everything else kept as it was written;
 * "" when nothing else is left. The same match the gate makes: a `boot` parameter whose value is `on`.
 */
export function withoutBootParam(search: string): string {
	const kept = search
		.replace(/^\?/, "")
		.split("&")
		.filter((pair) => {
			if (pair === "") return false;
			const [name, value] = [...new URLSearchParams(pair)][0] ?? [pair, ""];
			return !(name === "boot" && value === "on");
		});
	return kept.length === 0 ? "" : `?${kept.join("&")}`;
}

/**
 * Whether the vault's own record holds up enough for the boot to run. A pass of light over a chain that does not verify,
 * or over a checkpoint record that cannot be read, contradicts itself, or names more events than have been read, would
 * say what is not true, so the boot does not run then (the desk shows the status line for it). This is the same test that withholds the Anchored medal
 * (`mirrorProblem`). A vault with no events yet is a valid chain and does run.
 */
export function bootMayRun(facts: VaultFacts): boolean {
	return facts.chainValid && mirrorProblem(facts) === null;
}
