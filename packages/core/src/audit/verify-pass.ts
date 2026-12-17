// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The pass record: what `usertrust verify` leaves in a vault when it has just verified the WHOLE vault
 * and it passed. It is kept at `audit/verify-pass/pass.json`, one JSON line:
 *
 *   {"v":1,"at":"<ISO time>","events":<N>,"headHash":"<hash of event N>","verifyVersion":"<version>"}
 *
 * It says "a full, explicit verify passed at `at`, over the first N events, whose last hash was
 * `headHash`". A reader (a dashboard, say) shows "verified up to N events" only while
 * {@link passStillHolds} is true: the chain, read now, still has N events and its Nth hash is the
 * recorded one. Appended events keep it true; a changed, removed or reordered event at or before
 * N breaks it. The reader reads the record as a claim and the chain as the proof.
 *
 * WHO WRITES: only the `usertrust verify` command, and only when the verdict is a pass exactly as
 * its exit code says (valid, complete, any anchor gate met) AND the walk took every event on file.
 * A failed, incomplete or partial verify writes nothing and leaves an older record where it is
 * (the head match is what retires a stale one). `usertrust-verify`, `report` and every reader only
 * read.
 *
 * WHAT IT IS NOT: a signature. A vault holds no key of its own, so anyone who can write the vault
 * and knows its true head can write this file. It stops a stale or foreign record, not a forger
 * with the vault's own write access; say "verify last passed <time>", never "protected" or
 * "witnessed".
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkdirPrivate, writePrivateFileAtomic } from "../shared/private-fs.js";
import type { PersistedAuditEvent } from "./read.js";

/** The record format version. A reader that does not know a version reads the record as absent. */
export const VERIFY_PASS_FORMAT = 1;

/** A record is one short line; anything past this is not one. */
const MAX_RECORD_BYTES = 1024;

export interface VerifyPass {
	v: typeof VERIFY_PASS_FORMAT;
	/** The time the verify finished, as `Date.toISOString()` prints it. */
	at: string;
	/** How many events the verify walked and hash-checked: the whole vault. At least 1. */
	events: number;
	/** The stored hash of event number `events` (1-based): the head of the verified chain. */
	headHash: string;
	/** The version of the usertrust that verified. */
	verifyVersion: string;
}

export function verifyPassPath(vaultDir: string): string {
	return join(vaultDir, "audit", "verify-pass", "pass.json");
}

const KEYS = ["v", "at", "events", "headHash", "verifyVersion"] as const;
const HASH = /^[0-9a-f]{64}$/;

/**
 * Parse a record strictly: exactly the five keys, each of its type, nothing else; null for
 * anything that is not one (the text is untrusted: a stale file, a hand-edit, another tool's).
 */
export function parseVerifyPass(text: string): VerifyPass | null {
	if (text.length > MAX_RECORD_BYTES) return null;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const o = value as Record<string, unknown>;
	const keys = Object.keys(o);
	if (keys.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(o, k))) return null;
	const { v, at, events, headHash, verifyVersion } = o;
	if (v !== VERIFY_PASS_FORMAT) return null;
	// The canonical form only: a date written another way is not what this writer wrote.
	if (typeof at !== "string") return null;
	const when = new Date(at);
	if (Number.isNaN(when.getTime()) || when.toISOString() !== at) return null;
	if (typeof events !== "number" || !Number.isSafeInteger(events) || events < 1) return null;
	if (typeof headHash !== "string" || !HASH.test(headHash)) return null;
	if (typeof verifyVersion !== "string" || verifyVersion === "" || verifyVersion.length > 64) {
		return null;
	}
	return { v, at, events, headHash, verifyVersion };
}

/** The record read back from the vault; null when absent, unreadable or not a record. */
export function readVerifyPass(vaultDir: string): VerifyPass | null {
	try {
		return parseVerifyPass(readFileSync(verifyPassPath(vaultDir), "utf-8"));
	} catch {
		return null;
	}
}

/**
 * Whether a record still describes the chain as it stands: the chain read now (`chain`) is valid, has
 * at least `events` events, and its hash number `events` is the recorded head. `chain.hashes` are the
 * stored hashes in chain order (`VaultReading.orderedHashes`) of a reading whose walk found no error.
 */
export function passStillHolds(
	record: VerifyPass,
	chain: { valid: boolean; hashes: readonly string[] },
): boolean {
	return (
		chain.valid &&
		chain.hashes.length >= record.events &&
		chain.hashes[record.events - 1] === record.headHash
	);
}

/** This package's version. `../../package.json` is the package root from both `src/audit/` and `dist/audit/`. */
function ownVersion(): string {
	const manifest = JSON.parse(
		readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
	) as { version: string };
	return manifest.version;
}

export type PassOutcome =
	| { recorded: true; at: string; events: number }
	| { recorded: false; reason: "partial" | "empty" }
	| { recorded: false; reason: "write-failed"; message: string };

/**
 * Record a pass. The CALLER has judged the verdict a pass (exit 0); this decides only whether the
 * reading is a whole one: every event on file walked and hash-checked, and at least one. A failed
 * write is returned, never thrown: it must not change a verdict.
 */
export function recordVerifyPass(
	vaultDir: string,
	reading: {
		result: { chainLength: number };
		events: readonly PersistedAuditEvent[];
	},
	at: string,
	onWarning?: (message: string) => void,
): PassOutcome {
	const n = reading.result.chainLength;
	if (n === 0) return { recorded: false, reason: "empty" };
	// The first `chainLength` events are the walked ones: the walk was whole only if they are every event on file.
	const head = reading.events[n - 1]?.hash;
	if (n !== reading.events.length || typeof head !== "string") {
		return { recorded: false, reason: "partial" };
	}
	try {
		const record: VerifyPass = {
			v: VERIFY_PASS_FORMAT,
			at,
			events: n,
			headHash: head,
			verifyVersion: ownVersion(),
		};
		// A hash that is not a hash is not a pass: refuse before writing what no reader would accept.
		if (parseVerifyPass(JSON.stringify(record)) === null) {
			return { recorded: false, reason: "partial" };
		}
		mkdirPrivate(join(vaultDir, "audit", "verify-pass"));
		writePrivateFileAtomic(verifyPassPath(vaultDir), `${JSON.stringify(record)}\n`, onWarning);
		return { recorded: true, at, events: n };
	} catch (err) {
		return {
			recorded: false,
			reason: "write-failed",
			message: err instanceof Error ? err.message : String(err),
		};
	}
}
