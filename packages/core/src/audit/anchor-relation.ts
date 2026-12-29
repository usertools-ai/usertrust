// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * How a chain relates to its `.meta` head anchor, and how a log that is being appended to is read.
 *
 * The writer appends a record, syncs it, and only then replaces the anchor. So an honest log is at
 * most ONE record ahead of its anchor, and an anchor is never ahead of its log. The verifiers read
 * the anchor first and the log second: a log shorter than the anchor it was read after is never
 * honest.
 *
 * INTENTIONAL DUPLICATION: this file is byte-for-byte the same in `usertrust` (src/audit/) and in
 * the zero-dependency `usertrust-verify` (src/). A test compares the two.
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
} from "node:fs";
import { canonicalize } from "./canonical.js";

export type AnchorRelation = "head" | "oneBehind" | "other";

/**
 * `head`: the anchor names the chain's last record. `oneBehind`: it names the record right before
 * the last one, by position AND by hash, which is the one state a writer leaves between its two
 * steps. Everything else is `other`. `previousHash` is the last record's, undefined on an empty chain.
 */
export function anchorRelation(
	anchor: { lastHash?: unknown; sequence?: unknown },
	chain: { count: number; lastHash: string; previousHash: unknown },
): AnchorRelation {
	if (anchor.sequence === chain.count && anchor.lastHash === chain.lastHash) return "head";
	if (
		chain.previousHash !== undefined &&
		anchor.sequence === chain.count - 1 &&
		anchor.lastHash === chain.previousHash
	) {
		return "oneBehind";
	}
	return "other";
}

/** The waits between two looks at a log or an anchor a writer may be halfway through, in ms. */
const RECHECK_WAITS_MS = [25, 50, 100, 200] as const;

/** Verification is synchronous, so its waits are too. */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const NEWLINE = 0x0a;
/** One `read` call takes at most this much: the system call's own length limit is about 2 GiB. */
const MAX_READ_BYTES = 2 ** 30;

/** The log as it stood at one moment: its text, and what is needed to read only what came after. */
export interface LogSnapshot {
	text: string;
	/** Bytes the text was decoded from. */
	bytes: number;
	/** The file those bytes came from, or null for one that is not a regular file. */
	identity: string | null;
}

/** An open file's size and identity; null identity for one that is not a regular file. */
function statOpen(fd: number): { size: number; identity: string | null } {
	const st = fstatSync(fd, { bigint: true });
	const regular = (Number(st.mode) & constants.S_IFMT) === constants.S_IFREG;
	return { size: Number(st.size), identity: regular ? `${st.dev}:${st.ino}` : null };
}

/** Bytes [from, to) of an open file, or fewer when the file ends first. */
function readRange(fd: number, from: number, to: number): Buffer {
	const buf = Buffer.alloc(to - from);
	let got = 0;
	while (got < buf.length) {
		const n = readSync(fd, buf, got, Math.min(buf.length - got, MAX_READ_BYTES), from + got);
		if (n === 0) break;
		got += n;
	}
	return buf.subarray(0, got);
}

function parses(line: string): boolean {
	try {
		JSON.parse(line);
		return true;
	} catch {
		return false;
	}
}

/**
 * Read the log up to the size it has when it is opened. The writer only appends, so however long
 * the read and the walk take, nothing that lands meanwhile is in the verdict.
 *
 * A bound that falls inside a line being written is moved to that line's end, once it has one. A
 * line that stays unfinished is returned as it is, and fails to parse. Throws what `readFileSync`
 * throws for a file that cannot be read.
 */
export function readLogSnapshot(path: string): LogSnapshot {
	const fd = openSync(path, "r");
	let data: Buffer;
	let identity: string;
	try {
		const st = statOpen(fd);
		if (st.identity === null) {
			const text = readFileSync(fd, "utf-8");
			return { text, bytes: Buffer.byteLength(text), identity: null };
		}
		identity = st.identity;
		data = readRange(fd, 0, st.size);
	} finally {
		closeSync(fd);
	}
	const lastLine = data.subarray(data.lastIndexOf(NEWLINE) + 1).toString("utf-8");
	if (lastLine.trim() !== "" && !parses(lastLine)) {
		for (const ms of RECHECK_WAITS_MS) {
			sleepSync(ms);
			const added = readAppended(path, { bytes: data.length, identity });
			if (added === null) break;
			const end = added.indexOf(NEWLINE);
			if (end >= 0) {
				data = Buffer.concat([data, added.subarray(0, end + 1)]);
				break;
			}
		}
	}
	// Decoded whole, after the last byte is in: a character the bound cut in two is one again.
	return { text: data.toString("utf-8"), bytes: data.length, identity };
}

/**
 * The bytes past a snapshot, or null when the path no longer holds the file the snapshot was taken
 * from (replaced, removed, cut below the snapshot, or not readable).
 */
function readAppended(path: string, snapshot: Omit<LogSnapshot, "text">): Buffer | null {
	try {
		const fd = openSync(path, "r");
		try {
			const { size, identity } = statOpen(fd);
			if (identity === null || identity !== snapshot.identity) return null;
			return size < snapshot.bytes ? null : readRange(fd, snapshot.bytes, size);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

/** The finished, non-blank lines of appended bytes: a last line without its newline is not one yet. */
function finishedLines(appended: Buffer): string[] {
	return appended
		.subarray(0, appended.lastIndexOf(NEWLINE) + 1)
		.toString("utf-8")
		.split("\n")
		.filter((l) => l.trim());
}

/** The anchor as a verifier reads it: absent, unreadable, or a position and a hash. */
export type AnchorReading = { lastHash: string; sequence: number } | { corrupt: true } | null;

export interface TailInput {
	/** The anchor, read BEFORE the log. */
	anchor: { lastHash: string; sequence: number };
	/** Every walked record's hash, in chain order. The walk found no error, and there is one at least. */
	hashes: readonly string[];
	genesisHash: string;
	/** `sequenced`: each record's `sequence` is its position. `legacy`: no record has one. `unchecked`: not looked at. */
	sequences: "sequenced" | "legacy" | "unchecked";
	/** The live log, and the snapshot of it that was walked (null when it did not exist). */
	logPath: string;
	snapshot: Omit<LogSnapshot, "text"> | null;
	/** The last walked record is the last one in the live log, the only file the writer appends to. */
	lastIsInLog: boolean;
	/** Read the anchor again, now. */
	rereadAnchor: () => AnchorReading;
}

/**
 * - `sealed`: the anchor covers the walked chain.
 * - `unsealed`: the live log's last record is on the chain and the anchor still names the one before it.
 * - `alarm`: the anchor and the chain disagree, in a way no writer leaves.
 * - `changed`: the log is not the one that was walked, plus appended records. Read it all again.
 */
export type TailVerdict = "sealed" | "unsealed" | "alarm" | "changed";

/**
 * Judge a chain that walked clean against its anchor. Between two looks only the anchor and the
 * appended bytes are read again: the walked records were hashed once, and a writer never touches them.
 */
export function judgeTail(input: TailInput): TailVerdict {
	const { anchor, hashes, genesisHash } = input;
	const count = hashes.length;
	const hashAt = (position: number): string | undefined =>
		position === 0 ? genesisHash : hashes[position - 1];
	const chain = {
		count,
		lastHash: hashAt(count) as string,
		previousHash: hashAt(count - 1),
	};

	const first = anchorRelation(anchor, chain);
	if (first === "head") return "sealed";
	// An honest anchor that is further behind was read before several appends, and it still names the
	// record at its own position.
	if (first === "other" && hashAt(anchor.sequence) !== anchor.lastHash) return "alarm";

	const look = (): TailVerdict => {
		const now = input.rereadAnchor();
		if (now === null || "corrupt" in now) return "alarm";
		if (now.sequence > count) return extendTo(input, chain.lastHash, now);
		const relation = anchorRelation(now, chain);
		if (relation === "head") return "sealed";
		// The walked log already holds `count` records, so the anchor for the one before the last was
		// written: one that is still further behind was put back.
		return relation === "oneBehind" ? "unsealed" : "alarm";
	};

	if (first === "other") {
		const verdict = look();
		if (verdict !== "unsealed") return verdict;
	}
	for (const ms of RECHECK_WAITS_MS) {
		sleepSync(ms);
		const verdict = look();
		if (verdict !== "unsealed") return verdict;
	}

	// Still one behind. A record after the last one makes the log two ahead of an anchor read after
	// it, which no writer leaves: that is not the one-record state.
	const appended = appendedSince(input);
	if (appended === null) return "changed";
	if (finishedLines(appended).length === 0) return input.lastIsInLog ? "unsealed" : "alarm";
	const verdict = look();
	return verdict === "unsealed" ? "changed" : verdict;
}

function appendedSince(input: TailInput): Buffer | null {
	if (input.snapshot !== null) return readAppended(input.logPath, input.snapshot);
	return existsSync(input.logPath) ? null : Buffer.alloc(0);
}

/** The anchor moved past the walked chain: `sealed` when the appended records verify up to it. */
function extendTo(
	input: TailInput,
	head: string,
	anchor: { lastHash: string; sequence: number },
): TailVerdict {
	const appended = appendedSince(input);
	if (appended === null) return "changed";
	const lines = finishedLines(appended);
	let hash = head;
	let position = input.hashes.length;
	for (const line of lines) {
		if (position === anchor.sequence) break;
		position++;
		const next = verifiedHash(line, hash, position, input.sequences);
		if (next === null) return "changed";
		hash = next;
	}
	return position === anchor.sequence && hash === anchor.lastHash ? "sealed" : "changed";
}

/** An appended line's hash when it is a record that verifies right after `previousHash`, else null. */
function verifiedHash(
	line: string,
	previousHash: string,
	position: number,
	sequences: TailInput["sequences"],
): string | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
		// The writer's own bytes, or no answer from here: `JSON.parse` rounds a number no double holds
		// (5.0000000000000001 to 5), and the position and the hash below would pass on the rounded
		// value. `canonicalize` throws for a number past the largest double.
		if (canonicalize(event) !== line) return null;
	} catch {
		return null;
	}
	if (event === null || typeof event !== "object" || Array.isArray(event)) return null;
	const { hash, ...rest } = event as Record<string, unknown>;
	if (rest.previousHash !== previousHash) return null;
	if (sequences === "sequenced" && rest.sequence !== position) return null;
	if (sequences === "legacy" && typeof rest.sequence === "number") return null;
	const computed = createHash("sha256").update(canonicalize(rest)).digest("hex");
	return hash === computed ? computed : null;
}
