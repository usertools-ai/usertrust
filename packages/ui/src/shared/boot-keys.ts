// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * What a key does while the vault boot is up, as a pure function of the key, where focus is and whether the boot is
 * over. The boot listens in the capture phase and consumes the keys it acts on, so the desk underneath never sees them:
 * an Escape that skips the boot does not also close a record, and a Tab never moves focus to a control the reader
 * cannot see.
 */

export interface BootKeyInput {
	key: string;
	ctrlKey?: boolean;
	metaKey?: boolean;
	altKey?: boolean;
	isComposing?: boolean;
}

/**
 * `pass`: leave the key alone (the boot neither acts on it nor consumes it).
 * `focus-off`: keep focus on the boot's own link, and consume the key.
 * `skip`: end the boot, and consume the key.
 */
export type BootKeyVerdict = "pass" | "focus-off" | "skip";

/** Keys that are only a modifier or a lock: pressing one on the way to a shortcut is not a request to skip. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
	"Shift",
	"Control",
	"Alt",
	"AltGraph",
	"Meta",
	"OS",
	"CapsLock",
	"NumLock",
	"ScrollLock",
	"Fn",
	"FnLock",
	"Hyper",
	"Super",
	"Symbol",
	"SymbolLock",
]);

export function bootKey(e: BootKeyInput, onOffLink: boolean, over: boolean): BootKeyVerdict {
	// After the end every key is the desk's.
	if (over) return "pass";
	// A browser or system shortcut (reload, close the tab, switch tabs) is never taken away, and does not skip.
	if (e.ctrlKey === true || e.metaKey === true || e.altKey === true) return "pass";
	if (e.isComposing === true || MODIFIER_KEYS.has(e.key)) return "pass";
	// Tab, with or without Shift, stays on the link: the desk behind the boot is not reachable while it is up.
	if (e.key === "Tab") return "focus-off";
	// Enter and Space on the link press it.
	if ((e.key === "Enter" || e.key === " ") && onOffLink) return "pass";
	return "skip";
}
