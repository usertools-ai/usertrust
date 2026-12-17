// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The pass record: what `usertrust verify` leaves behind when it has just verified the WHOLE vault
 * and it passed. One JSON line:
 *
 *   {"v":1,"at":"<ISO time>","events":<N>,"headHash":"<hash of event N>","verifyVersion":"<version>"}
 *
 * It says "the last full, explicit verify this user ran on this vault path began at `at`, passed,
 * and walked the first N events, whose last hash was `headHash`". A reader (a dashboard, say) shows
 * "verify last passed <time>, N events" only while {@link passStillHolds} is true: the chain, read
 * now, is valid, still has N events and its Nth hash is the recorded one. Appended events keep it
 * true; a changed, removed or reordered event at or before N breaks it. The reader reads the record
 * as a claim and the chain as the proof.
 *
 * THE RECORD IS NOT IN THE VAULT. A verifier never writes to its subject, and `usertrust verify` is
 * the command people run on a vault someone else produced. The record lives in the verifying user's
 * own state directory, `<home>/.usertrust/verify/<id>/pass.json`, where `<id>` is {@link passId}: a
 * hash of the vault's real path and its first event's hash. So a vault that is moved or copied, or
 * replaced by another with other first events, has another id and inherits no record. It is per
 * user and per machine: a reader running as another user, in a container or on another host sees no
 * record, and shows none.
 *
 * WHO WRITES: only the `usertrust verify` command, and only when the verdict is a pass exactly as
 * its exit code says (valid, complete, any anchor gate met) AND the walk took every event on file.
 * A failed, incomplete or partial verify writes nothing and leaves an older record where it is (the
 * head match is what retires a stale one). `usertrust-verify`, `report` and every reader only
 * read. Every directory is created one level at a time, owner-only, and every component under the
 * home directory must be a REAL directory (never a link) owned by the user where the platform has
 * owners; an existing `pass.json` is replaced only if it is a regular file holding a record; the
 * state directory must not lie inside the vault nor the vault inside it. Any refusal is returned,
 * not thrown, and the pass is simply not recorded.
 *
 * WHAT IT IS NOT: a signature. Anyone who can write the user's own `~/.usertrust` and knows a
 * vault's true head can write this file. It stops a stale or foreign record, not that; say "verify
 * last passed <time>", never "protected" or "witnessed".
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { PRIVATE_DIR_MODE, writePrivateFileAtomic } from "../shared/private-fs.js";
import type { PersistedAuditEvent } from "./read.js";

/** The record format version. A reader that does not know a version reads the record as absent. */
export const VERIFY_PASS_FORMAT = 1;

/** A record is one short line; anything past this is not one. */
export const MAX_RECORD_BYTES = 1024;

export interface VerifyPass {
	v: typeof VERIFY_PASS_FORMAT;
	/** When the verify BEGAN, as `Date.toISOString()` prints it: the value `verify` prints as "Verified at". */
	at: string;
	/** How many events the verify walked and hash-checked: the whole vault. At least 1. */
	events: number;
	/** The stored hash of event number `events` (1-based): the head of the verified chain. */
	headHash: string;
	/** The version of the usertrust that verified. */
	verifyVersion: string;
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

/**
 * The record's directory name: the first 32 hex characters of the SHA-256 of the UTF-8 bytes of
 * `<realVaultPath>`, a newline, and `<firstEventHash>` (lowercase hex, 64 characters), with no
 * trailing newline. `realVaultPath` is `realpath` of the vault directory `verify` reads (the
 * `.usertrust` directory itself, after every link in it is resolved), and the first event is event
 * 1 in chain order after the walk, never the first line of the file. Every reader derives it
 * through this function (or its golden vectors) on the same inputs.
 */
export function passId(realVaultPath: string, firstEventHash: string): string {
	return createHash("sha256")
		.update(`${realVaultPath}\n${firstEventHash}`, "utf8")
		.digest("hex")
		.slice(0, 32);
}

/** `<realHome>/.usertrust/verify`, from the home directory's real path. */
function stateRoot(realHome: string): string {
	return join(realHome, ".usertrust", "verify");
}

function ownedByUser(st: { uid: number }): boolean {
	// Windows has no owner to check (`process.getuid` is absent there): the other checks stand alone.
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	return uid === undefined || st.uid === uid;
}

/** `dir` is a REAL directory, owned by the user: no link, no file. */
function isRealOwnedDir(dir: string): boolean {
	try {
		const st = lstatSync(dir);
		return !st.isSymbolicLink() && st.isDirectory() && ownedByUser(st);
	} catch {
		return false;
	}
}

/**
 * The file's text if it is a regular file of at most {@link MAX_RECORD_BYTES}, else null. It is OPENED
 * first (no link followed, never blocking) and checked through the descriptor, so a swap for a FIFO
 * between a check and the open cannot make it block, and no more than the bound is ever read.
 */
function readSmallRegularFile(path: string): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
		const buf = Buffer.alloc(MAX_RECORD_BYTES + 1);
		let off = 0;
		for (;;) {
			const n = readSync(fd, buf, off, buf.length - off, null);
			if (n === 0) break;
			off += n;
			if (off >= buf.length) return null;
		}
		return buf.toString("utf8", 0, off);
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// gone either way
			}
		}
	}
}

/**
 * The record for the vault directory `vaultDir` (the one `verify` reads) whose first event has hash
 * `firstEventHash`, as this user's `verify` left it; null when absent, unreadable, not a record, or
 * held anywhere but a real directory under the user's own state directory. Never follows a link,
 * never blocks on a FIFO, never reads more than {@link MAX_RECORD_BYTES} + 1 bytes. `home` is the
 * user's home directory (tests pass their own).
 */
export function readVerifyPass(
	vaultDir: string,
	firstEventHash: string,
	home: string = homedir(),
): VerifyPass | null {
	try {
		if (!HASH.test(firstEventHash)) return null;
		const realHome = realpathSync.native(home);
		const root = stateRoot(realHome);
		const dir = join(root, passId(realpathSync.native(vaultDir), firstEventHash));
		if (![join(realHome, ".usertrust"), root, dir].every(isRealOwnedDir)) return null;
		const text = readSmallRegularFile(join(dir, "pass.json"));
		return text === null ? null : parseVerifyPass(text);
	} catch {
		return null;
	}
}

/** This package's version. `../../package.json` is the package root from both `src/audit/` and `dist/audit/`. */
function ownVersion(): string {
	const manifest = JSON.parse(
		readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
	) as { version: string };
	return manifest.version;
}

/** One directory of the path: made one level at a time, owner-only, then required to be real and the user's own. */
function ensureRealDir(dir: string): void {
	try {
		mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	if (!isRealOwnedDir(dir)) {
		throw new Error(
			`${dir} is not a real directory of this user (a link, a file or another owner's)`,
		);
	}
}

/** `child` is `parent` or lies below it (a separator-bounded prefix: `/a/vault2` is not inside `/a/vault`). */
function isInside(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

export type PassOutcome =
	| { recorded: true; at: string; events: number }
	| { recorded: false; reason: "partial" | "empty" }
	| { recorded: false; reason: "write-failed"; message: string };

/**
 * Record a pass. The CALLER has judged the verdict a pass (exit 0); this decides only whether the
 * reading is a whole one (every event on file walked and hash-checked, at least one) and whether
 * the record can be written safely. A refusal or a failed write is returned, never thrown: it must
 * not change a verdict. `vaultDir` is the vault directory `verify` read, `home` the user's home
 * directory (tests pass their own).
 */
export function recordVerifyPass(
	vaultDir: string,
	reading: {
		result: { chainLength: number };
		events: readonly PersistedAuditEvent[];
	},
	at: string,
	onWarning?: (message: string) => void,
	home: string = homedir(),
): PassOutcome {
	const n = reading.result.chainLength;
	if (n === 0) return { recorded: false, reason: "empty" };
	// The first `chainLength` events are the walked ones: the walk was whole only if they are every event on file.
	const first = reading.events[0]?.hash;
	const head = reading.events[n - 1]?.hash;
	if (
		n !== reading.events.length ||
		typeof first !== "string" ||
		typeof head !== "string" ||
		!HASH.test(first)
	) {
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
		const text = `${JSON.stringify(record)}\n`;
		// A hash that is not a hash is not a pass: refuse before writing what no reader would accept.
		if (parseVerifyPass(text.trimEnd()) === null) return { recorded: false, reason: "partial" };
		const realVault = realpathSync.native(vaultDir);
		const realHome = realpathSync.native(home);
		const root = stateRoot(realHome);
		// Never inside the vault (a project rooted at the home directory makes `~/.usertrust` the vault
		// itself) and never the vault inside the state directory: real paths, so no link can slip past.
		if (isInside(root, realVault) || isInside(realVault, root)) {
			throw new Error("the state directory and the vault overlap, so the pass is not recorded");
		}
		const dir = join(root, passId(realVault, first));
		ensureRealDir(join(realHome, ".usertrust"));
		ensureRealDir(root);
		ensureRealDir(dir);
		const path = join(dir, "pass.json");
		// Only an absent file or a regular file that already holds a record is replaced: never a link
		// (whatever it points at), a directory, a FIFO or something that is not ours.
		let existing: string | null = null;
		try {
			lstatSync(path);
			existing = readSmallRegularFile(path);
			if (existing === null || parseVerifyPass(existing.trimEnd()) === null) {
				throw new Error(`${path} is not a pass record, so it is not replaced`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		writePrivateFileAtomic(path, text, onWarning);
		return { recorded: true, at, events: n };
	} catch (err) {
		return {
			recorded: false,
			reason: "write-failed",
			message: err instanceof Error ? err.message : String(err),
		};
	}
}
