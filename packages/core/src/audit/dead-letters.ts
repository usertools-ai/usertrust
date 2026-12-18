// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Dead-lettered chain events: the audit events that never reached the chain.
 *
 * When an append fails, the writer writes the event to `<vault>/dlq/dead-letters.jsonl` (source
 * `audit.chain.appendEvent`) and the call goes on (unless `audit.failClosed`): the money moved, the
 * chain has no record of it. The chain itself cannot show that — a chain with an event missing
 * still verifies, link by link — so `usertrust verify` and `usertrust health` read this file beside
 * it, and a vault with a missing event is reported INCOMPLETE.
 *
 * A dead letter whose `eventHash` names an event on the chain, and that event is the dead-lettered
 * one (the same kind, actor and data), is not missing: its bytes reached the chain before the
 * failure (the `.meta` sidecar failed after the fsync). One without an `eventHash` (written before it
 * was recorded, or for an event that never reached the log), or whose `eventHash` names another
 * event, counts as missing. A line that is not a dead letter this code can read counts as missing too: a gap the
 * reader cannot rule out is reported, never assumed away.
 *
 * Each dead letter carries the writer's SHA-256 over its own content (`checksum`, corruption
 * detection, not tamper-evidence). It is recomputed here exactly as the writer computes it, and a
 * record that fails it is UNREADABLE: counted missing whatever its `source` or `eventHash` say, since
 * a corrupted `source` would otherwise hide a lost event. A record without a checksum is not one the
 * writer wrote (every release since the checksum was added writes it), and is read the same way.
 *
 * READ-ONLY, like every reader and verifier: nothing here writes to the vault.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "./canonical.js";

/** The `source` the chain writer stamps on a dead-lettered append. */
export const CHAIN_APPEND_DEAD_LETTER_SOURCE = "audit.chain.appendEvent";

export interface ChainDeadLetters {
	/** The file read: `<vault>/dlq/dead-letters.jsonl`. */
	path: string;
	/** Dead-lettered chain events not on the chain, plus unreadable lines (each a possible one). */
	missing: number;
	/** `missing`, by the dead-lettered event's `kind` (`"<unreadable>"` for a line that did not parse). */
	missingByKind: Record<string, number>;
	/** The `transferId` of each missing event that names one, in file order. */
	missingTransferIds: string[];
	/** Dead letters of chain events whose bytes reached the chain after all (their `eventHash` is that event). */
	onChain: number;
	/** Lines from another source: not chain events, reported for completeness only. */
	otherSources: number;
	/**
	 * `posted` of each dead-lettered `settlement_shortfall` chain event, by transfer id: a capped post whose shortfall append
	 * failed. Read from the SAME lines as the completeness count, so the two cannot disagree. Meaningful only when
	 * `shortfallsReliable`.
	 */
	shortfalls: Map<string, number>;
	/** False when a dead-lettered shortfall could not be read as one (no string transferId, or `posted` not a count). */
	shortfallsReliable: boolean;
	/**
	 * For each chain event that a dead letter's `eventHash` names (and that is the dead-lettered event, as `onChain` counts
	 * it): the dead letter's file line (1-based) and its own `timestamp`, as the writer stamped it when the append failed.
	 * An event that was written to the chain later than it happened (a dead letter put back) is dated by this time, not by
	 * the chain's `timestamp`, which then holds the later write. `timestamp` is as read: the caller checks it is a time.
	 * The first line naming a hash wins.
	 */
	datedAt: Map<string, DatedLine>;
}

/** A dead-letter line that names a chain event: its 1-based line in the file and its own `timestamp`, as read. */
export interface DatedLine {
	line: number;
	timestamp: unknown;
}

/**
 * When an event happened, for a reader that dates events. An event a dead letter names (`datedAt`, from
 * `readChainDeadLetters`) was written to the chain after its append failed, so its own `timestamp` is the later write's;
 * the dead-letter line is stamped when the call fails, as the call's receipt is, so the line's `timestamp` is when the
 * call happened. Every other event is dated by its own `timestamp`. A named line whose timestamp is not a time throws,
 * naming the line: dating the event some other way would hide a bad record. (The dashboard does not call this: it
 * names the line in its errors and reads the vault as not verified, because a throw at its startup load would end the
 * server. The report throws and the dashboard does not, on purpose.)
 */
export function datedTimestamp(
	e: { hash?: unknown; timestamp: string },
	datedAt: ReadonlyMap<string, DatedLine> | undefined,
): string {
	const named = typeof e.hash === "string" ? datedAt?.get(e.hash) : undefined;
	if (named === undefined) return e.timestamp;
	if (typeof named.timestamp !== "string" || !Number.isFinite(Date.parse(named.timestamp))) {
		throw new Error(
			`dead-letter line ${named.line} names event ${String(e.hash).slice(0, 16)} as put back on the chain, but its timestamp is not a readable time, so that event cannot be dated. Fix or remove that line.`,
		);
	}
	return named.timestamp;
}

/** The dead-letter file under a vault directory (the `.usertrust` directory): the ONE place its path is spelled. */
export function deadLetterPath(vaultDir: string): string {
	return join(vaultDir, "dlq", "dead-letters.jsonl");
}

/** One line of the file: a record whose checksum holds, or one that cannot be read as a dead letter. */
export type DeadLetterLine =
	| { unreadable: true }
	| { unreadable?: false; entry: Record<string, unknown> };

/**
 * Parse one non-blank line of the dead-letter file. EVERY reader of the file goes through this: a line that does not
 * parse, is not an object, or fails the writer's checksum is `unreadable`, and no reader may look inside it. The
 * checksum is recomputed exactly as the writer computes it, including its `JSON.stringify` fallback for a `NaN` payload.
 */
export function parseDeadLetterLine(line: string): DeadLetterLine {
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return { unreadable: true };
	}
	if (entry === null || typeof entry !== "object") return { unreadable: true };
	if (!checksumHolds(entry as Record<string, unknown>)) return { unreadable: true };
	return { entry: entry as Record<string, unknown> };
}

/** What the reader compares of the chain's event at a dead letter's `eventHash`. */
export interface ChainEventView {
	kind?: unknown;
	actor?: unknown;
	data?: unknown;
}

/** The file could not be read: whether events are missing is unknown, which is not "none". */
export interface ChainDeadLettersUnreadable {
	path: string;
	unreadable: string;
}

/**
 * Read `<vaultDir>/dlq/dead-letters.jsonl` (`vaultDir` is the `.usertrust` directory, as
 * `verifyVault` takes it). `eventAt` returns the vault's chain event with a hash, if there is one.
 * No file: nothing was ever dead-lettered, and nothing is missing. A file that exists but cannot be
 * read is reported as such, never as empty.
 */
export function readChainDeadLetters(
	vaultDir: string,
	eventAt: (hash: string) => ChainEventView | undefined,
): ChainDeadLetters | ChainDeadLettersUnreadable {
	const path = deadLetterPath(vaultDir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (err) {
		if ((err as { code?: unknown })?.code === "ENOENT") {
			return {
				path,
				missing: 0,
				missingByKind: Object.create(null) as Record<string, number>,
				missingTransferIds: [],
				onChain: 0,
				otherSources: 0,
				shortfalls: new Map(),
				shortfallsReliable: true,
				datedAt: new Map(),
			};
		}
		const code = (err as { code?: unknown })?.code;
		return { path, unreadable: typeof code === "string" ? code : "read failed" };
	}
	const result: ChainDeadLetters = {
		path,
		missing: 0,
		// No prototype: an event kind is caller text, and `constructor` or `__proto__` must count like
		// any other kind, never read an inherited property or vanish into the prototype.
		missingByKind: Object.create(null) as Record<string, number>,
		missingTransferIds: [],
		onChain: 0,
		otherSources: 0,
		shortfalls: new Map(),
		shortfallsReliable: true,
		datedAt: new Map(),
	};
	const countMissing = (kind: string, transferId: unknown) => {
		result.missing++;
		result.missingByKind[kind] = (result.missingByKind[kind] ?? 0) + 1;
		if (typeof transferId === "string" && transferId !== "")
			result.missingTransferIds.push(transferId);
	};
	const fileLines = raw.split("\n");
	for (let index = 0; index < fileLines.length; index++) {
		const line = fileLines[index] as string;
		if (line.trim() === "") continue;
		const parsed = parseDeadLetterLine(line);
		if (parsed.unreadable === true) {
			countMissing("<unreadable>", undefined);
			continue;
		}
		const e = parsed.entry as {
			source?: unknown;
			eventHash?: unknown;
			payload?: unknown;
			timestamp?: unknown;
		};
		if (e.source !== CHAIN_APPEND_DEAD_LETTER_SOURCE) {
			if (typeof e.source === "string") {
				result.otherSources++;
			} else {
				countMissing("<unreadable>", undefined);
			}
			continue;
		}
		const payload = (e.payload ?? {}) as ChainEventView;
		if (payload.kind === "settlement_shortfall") {
			const d = (payload.data ?? {}) as { transferId?: unknown; posted?: unknown };
			if (
				typeof d.transferId === "string" &&
				typeof d.posted === "number" &&
				Number.isFinite(d.posted) &&
				d.posted >= 0
			) {
				result.shortfalls.set(d.transferId, d.posted);
			} else {
				result.shortfallsReliable = false;
			}
		}
		if (typeof e.eventHash === "string" && isThisEvent(eventAt(e.eventHash), payload)) {
			result.onChain++;
			if (!result.datedAt.has(e.eventHash)) {
				result.datedAt.set(e.eventHash, { line: index + 1, timestamp: e.timestamp });
			}
			continue;
		}
		const kind =
			typeof payload.kind === "string" && payload.kind !== "" ? payload.kind : "<unknown>";
		const data = (payload.data ?? {}) as { transferId?: unknown };
		countMissing(kind, data.transferId);
	}
	return result;
}

/**
 * Whether a dead letter's `checksum` is the SHA-256 the writer computed over the rest of it: over
 * `canonicalize(rest)`, or over `JSON.stringify(rest)` where canonicalize could not run (a `NaN` in
 * the payload — which JSON then holds as `null`, so the writer's fallback string is reproduced from
 * the parsed record). `rest` is the record without `checksum` and `checksumAlg`, in its own key
 * order. Absent, or of another algorithm, it does not hold.
 */
function checksumHolds(entry: Record<string, unknown>): boolean {
	const { checksum, checksumAlg } = entry;
	if (typeof checksum !== "string" || (checksumAlg !== undefined && checksumAlg !== "sha256")) {
		return false;
	}
	const rest: Record<string, unknown> = {};
	for (const key of Object.keys(entry)) {
		if (key !== "checksum" && key !== "checksumAlg") rest[key] = entry[key];
	}
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	let canonical: string | undefined;
	try {
		canonical = canonicalize(rest);
	} catch {
		canonical = undefined;
	}
	if (canonical !== undefined && sha(canonical) === checksum) return true;
	try {
		return sha(JSON.stringify(rest)) === checksum;
	} catch {
		// A record nested past the serializer's depth (it parsed, but neither form can be rebuilt):
		// unreadable, and counted missing, never a crash that leaves verify with no verdict.
		return false;
	}
}

/**
 * Whether `onChain`, the chain's event at a dead letter's `eventHash`, is the dead-lettered event
 * itself: the same kind, actor and data. A checksum shows that a record is whole, not that it is
 * true, so an `eventHash` naming some other event on the chain does not put this one there.
 */
function isThisEvent(onChain: ChainEventView | undefined, payload: ChainEventView): boolean {
	if (onChain === undefined || onChain.kind !== payload.kind) return false;
	try {
		return (
			canonicalize(onChain.actor) === canonicalize(payload.actor) &&
			canonicalize(onChain.data) === canonicalize(payload.data)
		);
	} catch {
		return false;
	}
}

/** One line for a human: how many events are missing, by kind, and where they are. */
export function describeMissingEvents(d: ChainDeadLetters): string {
	const kinds = Object.entries(d.missingByKind)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([kind, n]) => `${kind} ×${n}`)
		.join(", ");
	return `${d.missing} audit event${d.missing === 1 ? "" : "s"} never reached the chain (${kinds}); they are dead-lettered in ${d.path}`;
}
