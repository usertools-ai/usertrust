// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { createHash, type Hash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import {
	deadLettersAgainst,
	deriveChainIntegrity,
	describeBudgetSource,
	isKnownBudget,
	loadBudgetConfig,
	type PersistedAuditEvent,
	readLedgerEvents,
} from "usertrust";
import { canonicalize, verifyVaultReading } from "usertrust-verify";
import { isHeaderSpend } from "../shared/aggregate.js";
import type { SummaryPayload } from "../shared/api.js";
import { type RemoteSettings, remoteSettings } from "../shared/kit.js";
import { type LedgerRow, spendFactsOf, toLedgerRows } from "../shared/rows.js";
import { TotalsIndex } from "../shared/totals.js";
import { PositionIndex } from "./position-index.js";
import { TransferIndex } from "./verdicts.js";

export type { SummaryPayload } from "../shared/api.js";

export const ROW_CAP = 100_000;
const GENESIS = "0".repeat(64);

export interface LedgerState {
	rows: LedgerRow[];
	/** Every event by transfer, for each row's TRANSFER verdict; the live tail adds to it. */
	transfers: TransferIndex;
	/**
	 * Prefix sums over every event by position (its index in the list the chain was verified over, the one
	 * `summary.chain.breakIndex` points into), not only the rows held; the live tail extends it.
	 */
	positions: PositionIndex;
	/**
	 * Spend and calls per key over every event, not only the rows held, for `GET /api/totals`; the live tail folds each
	 * append in.
	 */
	totals: TotalsIndex;
	/**
	 * The index, in the FULL ordered list the chain was verified over (a position), of the first event that breaks the
	 * chain, or null when none does. The rows' integrity uses a copy re-derived for the slice held (relative to its
	 * first row); anything that compares a break with a position compares with this one.
	 */
	fullBreakIndex: number | null;
	/**
	 * Whether the chain break (`fullBreakIndex`) is the vault's ONLY failure, so the events before it verify on their
	 * own. False when there is no break, and whenever the vault also fails for a reason no event marks (a malformed or
	 * torn line, an anchor, a sequence gap, a deletion, a read that failed) or the load cannot tell (`breakIsOnlyFailure`).
	 */
	breakIsOnlyFailure: boolean;
	/**
	 * A digest of every record in position order, from each one's content hash RECOMPUTED (`contentHash`) and its stored
	 * `hash` (`RecordsDigest`): two loads with the same digest read the same records in the same order. Taken during the
	 * load's one pass over the events; the live tail extends it with each appended record.
	 */
	records: RecordsDigest;
	summary: SummaryPayload;
	lastHash: string;
	/**
	 * The last event's `sequence` when EVERY event carries a numeric one, else null. The reader then orders the vault by
	 * `sequence` (`readLedgerEvents`), so an append extends this state only while each appended event's sequence is above
	 * it: one at or below it would be sorted earlier by the next full read, moving every later position.
	 */
	lastSequence: number | null;
	/**
	 * Where the next read of `events.jsonl` starts: the log's size as the load's descriptor saw it (0 when absent), a
	 * fragment after its last newline included. Not the offset after that newline: the load already counted such a
	 * fragment as a malformed line, so a range read from there could join it to a later line onto a verdict that has
	 * counted it once; and a dead writer's fragment would then read as a grow on every check.
	 */
	byteOffset: number;
	/**
	 * Whether the load saw bytes after the log's last newline (a writer mid-line, or one that died mid-line). The load
	 * counted them as a malformed line, so a grow after such a load is a full reload, never an extension.
	 */
	pendingFragment: boolean;
	/**
	 * The identity of the `events.jsonl` that `lastHash` and `byteOffset` describe (`fileIdentity`), taken from the
	 * descriptor its bytes were read through. Undefined when the log was absent, when the filesystem gives no inode
	 * number, or when no load could read one unchanged file throughout: every grow is then a full reload.
	 */
	logId: string | undefined;
	/**
	 * The log's mtime and ctime as the descriptor that read it saw them (the load's, then each grow's). Where the log has
	 * no identity (inode 0), the watcher compares them to notice a same-size replacement. Undefined when the log was
	 * absent or no load read one unchanged file throughout.
	 */
	logTimes: LogTimes | undefined;
	/**
	 * The chain events the dead-letter queue names as put back after their append failed, with the line that dates each
	 * (the line's own time, checked), as this load read the queue. An event appended after the load was not on the chain
	 * for the queue to name, so it keeps its own stamp until the next full load (the periodic re-verify) reads the queue.
	 */
	datedAt: ReadonlyMap<string, string>;
	/**
	 * The last line this state verified, the one ending at `byteOffset` (`LineCheck`): set by every load, from the load's
	 * descriptor, and moved by every verified append. A grow re-reads it before extending, so an earlier event rewritten
	 * in place longer (every later byte shifts, the log grows) is a full reload, never an append. Undefined when the log
	 * holds no bytes, or ends in a fragment (`pendingFragment`): every grow is then a full reload anyway.
	 */
	lastLine: LineCheck | undefined;
	/**
	 * The `.meta` anchor as a stat saw it just before this load read it (`anchorStamp`). While the log holds no bytes, or
	 * this stamp is "absent", the watcher compares it with the anchor now, so an anchor written or changed beside no log,
	 * or written after a load that caught a first append's log line before its anchor, is a full reload at once.
	 */
	anchorStamp: string;
	/**
	 * Whether the audit directory EXISTED at this load (a `stat` of it succeeded), readable or not: once a server has
	 * seen it, its absence is a deletion, so a directory that was there and could not be listed still counts.
	 */
	auditDirPresent: boolean;
	/**
	 * Whether the audit directory existed AND could be listed at this load. False when it is absent and when it is
	 * unreadable alike: a verdict raised from no readable log cannot be extended by an append, only re-derived.
	 */
	auditDirReadable: boolean;
	/**
	 * The audit directory's identity at this load (`fileIdentity`), or undefined when it is absent, cannot be statted,
	 * or reports inode 0. The caller records the first one it sees and passes it to every later load (`auditDirId`).
	 */
	auditDirId: string | undefined;
	/**
	 * Whether this load found a deletion: the audit directory is absent after the process had seen it, or replaced by
	 * another directory, or the vault lost the event the dashboard last verified, or an earlier load's deletion was carried
	 * in (`loadState`'s `deletionSeen`). The caller latches `deletionCauses` for the life of the process.
	 */
	deletionDetected: boolean;
	/** What this load's `deletionDetected` rests on, the carried-in causes included: one chain error per cause. */
	deletionCauses: DeletionCause[];
	/**
	 * What later loads are judged against (`LogHead`), from any read of the whole vault that did not latch. Its
	 * `verifiedHash` is the chain's tip (`tipHash`) only when the load is `verified`, or when the caller passed no head
	 * (nothing remembered yet): on the first full read, the tip of a chain that does not verify is remembered when it is
	 * unambiguous, so a later replacement can still be detected (an ambiguous tip remembers no hash, and latches
	 * nothing). Otherwise it is the caller's: a chain that did not verify is not one to judge later loads against
	 * (another chain appended to a verified one, then the verified events removed, would otherwise leave only the other
	 * chain, reading valid). Its `hadEvidence` is the caller's OR this read's, verified or not: evidence once seen stays
	 * seen. Undefined when no pass read the vault unchanged throughout, when its read failed, or when its own check
	 * latched a deletion of events; the caller then keeps the head it had: a read that failed is not evidence of what
	 * the vault holds.
	 */
	head: LogHead | undefined;
	/**
	 * Whether this load VERIFIED the vault: it read the vault whole (`loadSucceeded`), that read's own verdict is
	 * valid, before any deletion cause (carried in or found by this load) is added, and its events have a single tip
	 * when they have any (`tipHash`). The caller keeps it as the last full
	 * load's outcome: while it is false, no append is extended onto the state, and a load is the only thing that moves
	 * the head.
	 */
	verified: boolean;
	/**
	 * Whether this load read the vault whole: one pass read it unchanged throughout, and its reads succeeded (an absent
	 * audit directory is a read of nothing). The caller keeps it as the last full load's outcome: while it is false, no
	 * append is extended onto the state and every check reloads in full, until a load succeeds again.
	 */
	loadSucceeded: boolean;
}

/**
 * Why a deletion was detected: "directory", the audit directory disappeared or was replaced by another one; "events",
 * the vault no longer holds the event the dashboard last verified, or holds nothing where it held something (`LogHead`).
 */
export type DeletionCause = "directory" | "events";

/**
 * A line of the log by its byte range `[start, end)` and the SHA-256 of those bytes. The range begins at the newline
 * that ends the line before it (at 0 for the first line), so a blank last line still has bytes a shift would change.
 */
export interface LineCheck {
	start: number;
	end: number;
	sha256: string;
}

/** A file's modification and status-change times, in nanoseconds, as one `fstat` saw them. */
export interface LogTimes {
	mtimeNs: bigint;
	ctimeNs: bigint;
}

/**
 * What the dashboard last verified of the log, and what every later full load must still hold.
 *
 * `verifiedHash` is the hash of the chain's tip as a full load that verified read it (`tipHash`: by linkage, never by
 * reading order), or of the last event a verified append added while the last full load had verified. Each event's
 * hash commits to every event before it, so an honest later log still holds an event with that hash, whatever was
 * appended or rotated since; one that does not was truncated, emptied or replaced by another chain. Undefined when the
 * load read no event with a hash, or no single tip (a fork or a cycle, which only a first load records: see `head`).
 *
 * `hadEvidence` is whether the vault held anything: log bytes in `events.jsonl` or in any rotated segment (malformed
 * lines included), an anchor, or events. A log of malformed lines only has no event to remember, so its removal is seen
 * by this instead, wherever its bytes are: a rotation that moves them into a segment still holds them.
 *
 * No count and no position: a load that races a rotation written in two steps reads some events twice, and a count
 * taken there is larger than the finished rotation's; in file order a rotation moves positions.
 */
export interface LogHead {
	verifiedHash: string | undefined;
	hadEvidence: boolean;
}

// Presence of the mirror file is not a verdict — a planted empty/junk file
// must not read as "anchored". verifyVaultWithAnchors needs a caller-pinned
// genesis the UI server does not have.
function anchorFile(vaultPath: string): "present" | "absent" {
	return existsSync(join(vaultPath, "audit", "anchors", "anchors.jsonl")) ? "present" : "absent";
}

/**
 * The summary's budget fields, read from the vault: the governor's record of what it enforces, else the vault config.
 * The server re-reads them when either file changes (a governor starting writes the record OUTSIDE `audit/`).
 */
export function budgetSummary(
	vaultPath: string,
	spentUt: number,
): Pick<
	SummaryPayload,
	"budget" | "budgetSource" | "budgetWrittenAt" | "budgetProvenance" | "remainingUt"
> {
	const config = loadBudgetConfig(vaultPath);
	const budget = isKnownBudget(config.source) ? config.budget : null;
	return {
		budget,
		budgetSource: config.source,
		budgetWrittenAt: config.writtenAt,
		budgetProvenance: describeBudgetSource(config),
		remainingUt: budget === null ? null : budget - spentUt,
	};
}

/**
 * The vault config's `remote` section. A missing or unreadable config leaves every remote load off. The path is
 * statted FIRST: opening a FIFO planted there would block this process (at startup, and on every config poll).
 */
export function readRemoteSettings(vaultPath: string): RemoteSettings {
	const path = join(vaultPath, "usertrust.config.json");
	try {
		if (!statSync(path).isFile()) return remoteSettings(undefined);
		return remoteSettings(JSON.parse(readFileSync(path, "utf-8")) as unknown);
	} catch {
		return remoteSettings(undefined);
	}
}

/**
 * What the vault's audit directory is: `dir` is "absent", "present", or the error code of a check that could not be
 * made, and `listError` is the error code of listing a PRESENT directory (undefined when it lists).
 * Only ENOENT is absence: `existsSync` is false on EACCES (no search permission on the vault) and on ENOTDIR too, and
 * both readers then see no events, so treating those as absence showed a vault this process cannot read as empty and
 * clean. Presence is decided by `stat` alone and listing is kept apart from it: a directory that exists and cannot be
 * listed (mode 111) is still there, so deleting it later is a deletion and never a first run.
 */
function auditDirState(vaultPath: string): {
	dir: "absent" | "present" | string;
	listError?: string;
	id?: string | undefined;
} {
	const auditPath = join(vaultPath, "audit");
	let id: string | undefined;
	try {
		id = fileIdentity(statSync(auditPath, { bigint: true }));
	} catch (err) {
		return { dir: statFailure(vaultPath, auditPath, err) };
	}
	// A directory this process may stat but not list (no read permission on it) is present and unreadable: both readers
	// see no events, and the verifier names it "could not be enumerated". Listing it here says so as an unreadable read.
	try {
		readdirSync(auditPath);
	} catch (err) {
		return {
			dir: "present",
			listError: (err as NodeJS.ErrnoException).code ?? "unknown error",
			id,
		};
	}
	return { dir: "present", id };
}

/** "absent" for a path that is really missing, else the code (or reason) the check could not be made. */
function statFailure(vaultPath: string, auditPath: string, err: unknown): string {
	const code = (err as NodeJS.ErrnoException).code;
	if (code !== "ENOENT") return code ?? "unknown error";
	// statSync follows links, so a link whose target is missing (an unmounted volume, say) throws ENOENT too: the vault
	// is out of reach, not absent. Either link counts: the audit entry or the vault directory itself.
	if (isDanglingLink(auditPath) || isDanglingLink(vaultPath))
		return "a symbolic link on its path has no target";
	return "absent";
}

/** True for a symbolic link that does not resolve; false for anything else, including a path that does not exist. */
function isDanglingLink(path: string): boolean {
	try {
		if (!lstatSync(path).isSymbolicLink()) return false;
	} catch {
		return false;
	}
	try {
		statSync(path);
		return false;
	} catch {
		return true;
	}
}

/** `verifyVault`'s error for a vault with no audit directory: no evidence either way, not tampering. */
const NO_AUDIT_DIR = "Audit directory not found:";

/** What a latched deletion's error tells the operator to do when the change was theirs. */
const RESTART_REMEDY = "If you restored or replaced this vault on purpose, restart the dashboard.";

/**
 * The chain error each cause of a deletion detected while the dashboard was open carries, on every load for as long as
 * it is latched. Each names the cause and the remedy: a legitimate restore reads as a deletion until a restart.
 */
const DELETION_ERRORS: Record<DeletionCause, string> = {
	directory: `The audit directory was replaced or deleted while this dashboard was open (deletion detected). ${RESTART_REMEDY}`,
	events: `The audit log lost or changed events it held while this dashboard was open (deletion detected). ${RESTART_REMEDY}`,
};

/**
 * `auditDirSeen`: whether this process has ever seen the vault's audit directory. A first run has none; a directory that
 * existed and is gone was deleted, whatever it held (events, malformed lines, nothing), and must never read as a first
 * run. A count of parsed events missed a log of malformed lines only, which verification fails with zero events.
 *
 * `deletionSeen`: the causes of a deletion an earlier load of this process already detected. The caller latches the
 * returned `deletionCauses` and passes them back, and they hold for the life of the process: the deletion error stays in
 * `summary.chain.errors` and the chain stays invalid whatever the directory holds afterwards, because a directory
 * recreated with a fresh valid chain is not the one that was destroyed. Its events may still load and show as rows; only
 * the verdict is fixed. A first run (never seen, nothing deleted) is unaffected.
 *
 * `auditDirId`: the audit directory's identity when this process first saw it (`fileIdentity`). A present directory
 * with a different identity is another directory in its place (removed, and a fresh vault renamed in, between two
 * checks): a deletion, as its absence would be. Unknown on either side (none recorded, inode 0) proves nothing.
 *
 * `head`: what the dashboard last verified (`LogHead`). A load fails the check when the head names a verified hash and
 * no event read now has it, or when the head had evidence and this read found no log bytes, no anchor and no events:
 * the log was truncated, emptied or replaced by another chain, whatever its own verdict. The CHECK runs on any read that
 * succeeded, valid or not; of the head this load RETURNS for later loads, the verified hash moves only with a read
 * whose chain verified, and `hadEvidence` with any read that succeeded (`LedgerState.head`). Membership only, never a count
 * or a position: a rotation moves positions, and a load that raced a rotation written in two steps (a segment, then
 * `events.jsonl`) reads events twice. A pass that fails it is read again, and the deletion is latched only when a
 * second pass that read the vault unchanged throughout (`consistent`) fails it too: a log renamed away and back during
 * one pass's read gives that pass no events that were ever missing. The check is judged only on a read that SUCCEEDED,
 * as the pass's own reads report it: the audit directory present and listable, the events' reader (`readLedgerEvents`,
 * through `onReadError`) naming no directory, log or segment it could not read, and the pass's read of the `.meta`
 * anchor not failing; an absent file (ENOENT) is a read of nothing. No separate probe of the files decides it, since a
 * permission change between a probe and the read would let a failed read pass. A directory or file that could not be
 * read gives no events, which is not evidence that events are gone. Such a read never latches a deletion and returns no
 * head; its own verdict (unreadable, invalid) stands, and a later read that succeeds is judged against the head the
 * caller kept.
 */
export function loadState(
	vaultPath: string,
	rowCap: number = ROW_CAP,
	auditDirSeen = false,
	deletionSeen: readonly DeletionCause[] = [],
	auditDirId: string | undefined = undefined,
	head: LogHead | undefined = undefined,
): LedgerState {
	// Whether an earlier pass of this load already failed containment: the next consistent pass that fails it confirms.
	let failedBefore = false;
	// A retry redoes the WHOLE load, so one pass's identity is never paired with another pass's events, verdict or offset.
	for (let retry = 0; ; retry++) {
		const pass = loadPass(
			vaultPath,
			rowCap,
			auditDirSeen,
			deletionSeen,
			auditDirId,
			head,
			failedBefore,
		);
		// A consistent pass that holds the head, or one that confirms a failure (latched inside the pass), is the answer.
		if (pass.consistent && (pass.contained || failedBefore)) return pass.state;
		const unconfirmed = pass.consistent && !pass.contained;
		// Still changing: every later grow is a full reload until a load reads one unchanged file throughout. A failure
		// never read consistently twice latches nothing, and its verdict stands on its own. A consistent first failure on
		// the last retry still gets its confirming pass.
		if (retry >= LOAD_RETRIES && !unconfirmed)
			return {
				...pass.state,
				logId: undefined,
				logTimes: undefined,
				lastLine: undefined,
				head: undefined,
				loadSucceeded: false,
				verified: false,
				summary: { ...pass.state.summary, verifiedAt: null },
			};
		failedBefore ||= !pass.contained;
		// What a discarded pass OBSERVED about the directory stays observed (a recreated directory must not undo a
		// deletion it saw); only what it read from the file (events, verdict, offset, identity) is rebuilt.
		auditDirSeen ||= pass.state.auditDirPresent;
		auditDirId ??= pass.state.auditDirId;
		deletionSeen = pass.state.deletionCauses;
	}
}

/** How many times a load whose log changed under it is redone before its identity is left unknown. */
const LOAD_RETRIES = 3;

/**
 * Test-only: called between a load's steps, so a row can change the log at a chosen point. Not exported from the
 * package (its entry point is `server.js`).
 */
export const loadSeam: {
	afterDescriptor?: (() => void) | undefined;
	afterReaders?: (() => void) | undefined;
	/** Called at the end of each pass with what it decided. */
	afterPass?:
		| ((pass: { consistent: boolean; readSucceeded: boolean; contained: boolean }) => void)
		| undefined;
} = {};

function loadPass(
	vaultPath: string,
	rowCap: number,
	auditDirSeen: boolean,
	deletionSeen: readonly DeletionCause[],
	auditDirId: string | undefined,
	head: LogHead | undefined,
	confirming: boolean,
): { state: LedgerState; consistent: boolean; contained: boolean } {
	const logPath = join(vaultPath, "audit", "events.jsonl");
	const snapshot = snapshotLog(logPath);
	const segmentsBefore = segmentsState(join(vaultPath, "audit"));
	loadSeam.afterDescriptor?.();
	// What the pass's own reads could not read: the error codes the events' reader reported (a directory it could not
	// stat or list, a log or segment it could not read), and the anchor's read. ENOENT is absence, which is a read.
	const unread: string[] = [];
	const events = readLedgerEvents(vaultPath, { onReadError: (_path, code) => unread.push(code) });
	// Statted BEFORE the read: an anchor rewritten between the two leaves an older stamp, which the watcher then sees as
	// a change (one more reload), never a newer stamp over bytes this pass did not read.
	const anchorBefore = anchorStamp(`${logPath}.meta`);
	const anchor = readAnchor(`${logPath}.meta`);
	if (anchor.error !== undefined) unread.push(anchor.error);
	const integrity = deriveChainIntegrity(events);
	// The verdict, and the events it walked (`orderedHashes`: one stored hash per event, in the order walked). A line
	// that does not parse, or parses to something other than a JSON object, is not walked: it is its own error.
	const reading = verifyVaultReading(vaultPath);
	const vault = reading.result;
	const { datedAt, errors: datingErrors } = datingOf(
		deadLettersAgainst(vaultPath, events.slice(0, vault.chainLength)),
	);
	loadSeam.afterReaders?.();
	// The readers read by PATH. Only if the path still names the file the descriptor read, with the same size and mtime,
	// do `lastHash`, `byteOffset` and `logId` all describe one file; otherwise (a rename, an append) the load is redone.
	// The rotated segments are bracketed too (the directory's listing, and each segment's identity and size), so a
	// containment failure is latched only on a read of one unchanged set of files: a segment listed and then removed
	// before it was read gave the reader ENOENT, which it reads as absence, and only the bracket sees it went.
	const consistent =
		(snapshot === undefined || snapshot.fingerprint === pathFingerprint(logPath)) &&
		segmentsBefore.fingerprint === segmentsState(join(vaultPath, "audit")).fingerprint;
	const { dir: auditDir, listError, id: dirId } = auditDirState(vaultPath);
	// Whether the pass's read SUCCEEDED, decided by the reads themselves, never by a separate probe of the files (a
	// permission change between a probe and the read would let a failed read pass): the audit directory present and
	// listable, the events' reader reporting no file it could not read, and the anchor read. A file that is absent
	// (ENOENT) was read successfully as "nothing there", so a log and anchor removed from a directory that stays is still
	// a read of the vault. An unreadable directory or file gives no events, and a read that failed is not evidence that
	// events are gone: its verdict stands on its own (the readability errors fail it), and it is never compared with the
	// head, nor recorded as one.
	const readSucceeded = auditDir === "present" && listError === undefined && unread.length === 0;
	// What the vault held, as this pass read it: log bytes in `events.jsonl` (the descriptor's size) or in any rotated
	// segment (its size, from the same bracket; the bracket checked neither changed), an anchor, or events. Bytes in a
	// segment count: a malformed-only log rotated into a segment still holds them, and malformed bytes only in a segment,
	// then that segment removed, held something and now hold nothing.
	const evidence = {
		logBytes: (snapshot?.byteOffset ?? 0) > 0 || segmentsBefore.bytes,
		anchor: anchor.present,
		events: events.length > 0,
	};
	// The check is evaluated only on a read that succeeded; a failed one holds the head trivially, so it is neither read
	// again for a confirmation nor latched.
	const contained = !readSucceeded || holdsHead(events, evidence, head);
	let spentUt = 0;
	const records = new RecordsDigest();
	for (const e of events) {
		if (isHeaderSpend(e.kind, e.data.cost)) spentUt += e.data.cost;
		records.add(contentHash(e), e.hash);
	}

	// A project before its first governed call has no audit directory, and verifyVault reports exactly that, which
	// the dashboard showed as a red CHAIN INTEGRITY FAILURE. That one error, with no events and the directory really
	// absent, is dropped; every other error stands. A log deleted while its anchor records events keeps its
	// "deletion detected" (the anchor lives in the audit directory, so that directory exists), and if verifyVault ever
	// words the missing-directory error differently, it is kept too: the vault reads as broken, never as clean.
	// The exception is for an audit directory this process has never seen: one deleted while the dashboard was open
	// (the live tail resyncs, and the reload finds it gone) is evidence destroyed, not a first run.
	// A deletion is latched: once detected it is carried by every later load, so a directory recreated in its place
	// (even one holding a valid chain) cannot clear the evidence that the original was destroyed. Another directory at
	// the path (a different identity) is the same evidence, however fast it was swapped in.
	const replaced = auditDirId !== undefined && dirId !== undefined && dirId !== auditDirId;
	const causes = new Set(deletionSeen);
	if ((auditDir === "absent" && auditDirSeen) || replaced) causes.add("directory");
	// Only a CONFIRMING pass that read the vault unchanged throughout latches a containment failure. A directory gone or
	// replaced lost its events with it, so that deletion is named once, by its directory.
	const latchesEvents = confirming && consistent && !contained && !causes.has("directory");
	if (latchesEvents) causes.add("events");
	const deletionCauses = (["directory", "events"] as const).filter((c) => causes.has(c));
	const deletionDetected = deletionCauses.length > 0;
	// The whole vault was read: one unchanged set of files, every read succeeded, or there was no audit directory to read.
	const loadSucceeded =
		consistent && (readSucceeded || (auditDir === "absent" && unread.length === 0));
	const noAuditDir =
		events.length === 0 && auditDir === "absent" && !auditDirSeen && !deletionDetected;
	const readErrors = noAuditDir
		? vault.errors.filter((e) => !e.startsWith(NO_AUDIT_DIR))
		: auditDir === "absent" || (auditDir === "present" && listError === undefined)
			? vault.errors
			: // verifyVault calls an unreadable directory "not found": say what actually stopped the read.
				[
					...vault.errors,
					`Audit directory could not be read (${listError ?? auditDir}): this vault was not verified`,
				];
	const errors = [...readErrors, ...deletionCauses.map((c) => DELETION_ERRORS[c]), ...datingErrors];
	// The read's own verdict, before any deletion cause is added: what `verified` rests on.
	const readValid = integrity.valid && (vault.valid || (noAuditDir && readErrors.length === 0));
	const valid =
		integrity.valid &&
		!deletionDetected &&
		datingErrors.length === 0 &&
		(vault.valid || (noAuditDir && errors.length === 0));
	// The chain's tip by linkage (`tipHash`). A read whose events hold no single tip (a fork, or a crafted cycle of
	// `previousHash`) never counts as verified, whatever the verifier said: no tip is ever picked from it.
	const tip = tipHash(events);
	const noUniqueTip = tip === undefined && events.some((e) => typeof e.hash === "string");
	const verified = loadSucceeded && readValid && !noUniqueTip && datingErrors.length === 0;

	// Kept before the slice's re-derivation below, which moves the index to the first row held.
	const fullBreakIndex = integrity.breakIndex;
	const truncated = events.length > rowCap;
	const visible = truncated ? events.slice(-rowCap) : events;
	// Integrity indexes are relative to the full ordered list; re-derive for the slice.
	const offset = events.length - visible.length;
	const sliceIntegrity =
		fullBreakIndex === null
			? integrity
			: { valid: false, breakIndex: Math.max(0, fullBreakIndex - offset) };
	// Every event, not only the visible slice: a visible row's verdict can rest on an earlier record of its transfer.
	const transfers = new TransferIndex();
	transfers.add(events, 0);
	// Every event too: a past position can fall before the rows held, and its totals are still exact.
	const positions = new PositionIndex();
	// The same pass folds every event into the totals: a category whose spend is all in older records still counts.
	const totals = new TotalsIndex();
	for (const e of events) {
		positions.add(e);
		totals.add(spendFactsOf(e, datedAt));
	}
	const rows = toLedgerRows(visible, sliceIntegrity, transfers.verdictOf, offset, datedAt);

	const state: LedgerState = {
		rows,
		transfers,
		positions,
		totals,
		fullBreakIndex,
		breakIsOnlyFailure: breakIsOnlyFailure(
			fullBreakIndex,
			errors,
			loadSucceeded,
			walkedReadersList(events, reading),
		),
		records,
		summary: {
			vaultPath,
			...budgetSummary(vaultPath, spentUt),
			spentUt,
			chain: {
				events: events.length,
				valid,
				empty: valid && events.length === 0,
				breakIndex: fullBreakIndex,
				errors,
			},
			anchorFile: anchorFile(vaultPath),
			remote: readRemoteSettings(vaultPath),
			rowCount: rows.length,
			truncated,
			verifiedAt: loadSucceeded ? new Date().toISOString() : null,
		},
		lastHash: events.at(-1)?.hash ?? GENESIS,
		lastSequence:
			events.length > 0 && events.every((e) => typeof e.sequence === "number")
				? (events.at(-1)?.sequence as number)
				: null,
		byteOffset: snapshot?.byteOffset ?? 0,
		pendingFragment: snapshot?.pendingFragment ?? false,
		logId: snapshot?.id,
		logTimes: snapshot?.times,
		lastLine: snapshot?.lastLine,
		datedAt,
		anchorStamp: anchorBefore,
		auditDirPresent: auditDir === "present",
		auditDirReadable: auditDir === "present" && listError === undefined,
		auditDirId: dirId,
		deletionDetected,
		deletionCauses,
		// Set by a pass that read the whole vault and whose own check did not latch. A pass that latched keeps the head
		// it was judged against. The two fields move on different rules:
		// `verifiedHash` moves only when the chain VERIFIED: a chain that did not verify may hold another chain beside the
		// verified one, and that chain's tip would let the verified events be removed unseen. The one exception, kept on
		// purpose: on the FIRST load (the caller remembers nothing yet, `head` undefined), the tip of a chain that does not
		// verify is remembered when it is unambiguous, so a vault already broken at startup still has something to hold a
		// later replacement against. It can only add detection: a replacement lacking that tip latches. An ambiguous tip
		// there (a fork, a cycle, no events) remembers NO hash (`tipHash` gives none), and never latches: with no head,
		// `holdsHead` holds, and the vault already reads red as broken, so a permanent "events lost" on top would be a
		// false red.
		// `hadEvidence` is a sticky OR over every such read, verified or not: once the vault was seen holding anything,
		// it stays seen. Tied to `verified`, malformed bytes appearing in a directory that started empty (the read does not
		// verify) were never recorded, and their removal read valid and empty.
		head:
			loadSucceeded && readSucceeded && !latchesEvents
				? {
						verifiedHash: verified || head === undefined ? tip : head.verifiedHash,
						hadEvidence:
							(head?.hadEvidence ?? false) ||
							evidence.logBytes ||
							evidence.anchor ||
							evidence.events,
					}
				: undefined,
		loadSucceeded,
		verified,
	};
	loadSeam.afterPass?.({ consistent, readSucceeded, contained });
	return { state, consistent, contained };
}

/**
 * What the dead-letter queue says about WHEN events happened: the chain events it names, each with its line. A named
 * line whose timestamp is not a time is not used and is an error naming the line: the vault then reads as not verified,
 * and that event keeps the chain's stamp only as the shown value, never silently. A queue that could not be read names
 * nothing (every event keeps its own stamp). This does NOT throw, on purpose: a throw in the load at startup would end
 * the server. The weekly report throws on the same line (`datedTimestamp`); the two differ by design, and neither
 * should be changed to match the other.
 */
export function datingOf(dead: ReturnType<typeof deadLettersAgainst>): {
	datedAt: Map<string, string>;
	errors: string[];
} {
	const datedAt = new Map<string, string>();
	const errors: string[] = [];
	if ("unreadable" in dead) return { datedAt, errors };
	for (const [hash, named] of dead.datedAt) {
		if (typeof named.timestamp === "string" && Number.isFinite(Date.parse(named.timestamp))) {
			datedAt.set(hash, named.timestamp);
		} else {
			errors.push(
				`dead-letter line ${named.line} names event ${hash.slice(0, 16)} as put back on the chain, but its timestamp is not a readable time, so that event cannot be dated. Fix or remove that line.`,
			);
		}
	}
	return { datedAt, errors };
}

/**
 * The verifier's errors that name one event, by its 1-based index in the list it walked: "Event N (id): hash mismatch"
 * and "Event N (id): previousHash mismatch". The prefix is the verifier's own text (the id follows it), so a vault cannot
 * make another error read as one of these. Every other error it writes (malformed JSON, a non-object line, an anchor, a
 * sequence gap, a deletion, a file it could not read) names no event.
 */
const EVENT_ERROR = /^Event (\d+) \(/;

/**
 * Whether the verifier walked exactly the reader's list: the same number of events, with the same stored hashes in the
 * same order. Only then do the event indexes in its errors (`EVENT_ERROR`) name the reader's positions, and only then
 * did it order the vault the way the reader did (by `sequence`, with its sequence checks, or by file without them).
 *
 * The reader and the verifier both skip a line that does not parse or that parses to something other than a JSON
 * object (`42`, `[]`, `"x"`, `null`), and both list what is left the same way: by `sequence`, then (in a log where only
 * some events carry one) the events without it, in file order. The verifier also reports each such line, and each
 * event without a sequence in such a log, as an error that names no event ("non-object line", "malformed JSON", "event
 * without sequence"), and that error alone makes `breakIsOnlyFailure` false. These checks are a second line of
 * defence, failing closed whenever the two lists differ anyway:
 * - the verifier's walked hashes (`orderedHashes`) against its own `events`. The verifier walks only the sequenced
 *   events of a log where only some events carry a sequence, and returns the others after them, so there
 *   `orderedHashes` is SHORTER than `events` and this fires: the vault reads invalid at every position, and no event is
 *   hidden (the reader still lists each one). It also guards against a verifier that walks a line it does not return as
 *   an event, whose indexes would then name no position the reader holds;
 * - the verifier's events against the reader's, by number and then one by one (a stored hash that is not a string is
 *   `""` on both sides, as the verifier records it). The two read the files separately, so any difference fails
 *   closed.
 */
function walkedReadersList(
	events: readonly PersistedAuditEvent[],
	reading: { events: readonly unknown[]; orderedHashes: readonly string[] },
): boolean {
	const walked = reading.orderedHashes;
	if (walked.length !== reading.events.length || walked.length !== events.length) return false;
	return events.every((e, i) => (typeof e.hash === "string" ? e.hash : "") === walked[i]);
}

/**
 * Whether the chain break at `breakIndex` is the vault's only failure: the load read the vault whole, the verifier
 * walked exactly the reader's list (`walkedReadersList`), and every error of the verdict names an event at or after the
 * break (which the break already accounts for). Any error that names no event, or an event before the break, means the
 * vault fails for another reason too, and so does a load that did not read the vault whole, a verifier that walked
 * another list, or a break the verifier reported nothing for: the answer is then false, never a guess, and no position
 * reads valid.
 */
function breakIsOnlyFailure(
	breakIndex: number | null,
	errors: readonly string[],
	loadSucceeded: boolean,
	sameList: boolean,
): boolean {
	if (breakIndex === null || !loadSucceeded || !sameList || errors.length === 0) return false;
	return errors.every((e) => {
		const m = EVENT_ERROR.exec(e);
		return m !== null && Number(m[1]) - 1 >= breakIndex;
	});
}

/**
 * An event's content hash, recomputed: the sha256 of its canonical form without `hash`, as the verifier computes it.
 * A record rewritten in place keeps whatever `hash` it stores; this moves with its content.
 */
export function contentHash(e: PersistedAuditEvent): string {
	const { hash: _hash, ...rest } = e;
	return createHash("sha256").update(canonicalize(rest)).digest("hex");
}

/**
 * A running digest of a vault's records in position order: each record's recomputed content hash (`contentHash`) and
 * its stored `hash`, one line per record. Two lists of records give the same digest only if every record has the same
 * content and the same stored hash in the same place, so a reload compares it to tell whether it read other records,
 * including a record rewritten in place with its stored hash, the tip, the count and the break all unchanged. It grows
 * with the records (the live tail adds each appended one), and reading it does not end it.
 */
export class RecordsDigest {
	private readonly hash: Hash = createHash("sha256");

	/** Adds the next record: its recomputed content hash, and its stored `hash` as it is (JSON, so any value is one line). */
	add(content: string, storedHash: unknown): void {
		this.hash.update(`${content} ${JSON.stringify(storedHash ?? null)}\n`);
	}

	/** The digest of every record added so far. */
	value(): string {
		return this.hash.copy().digest("hex");
	}
}

/**
 * The chain's tip, by LINKAGE: the one event whose hash no other event's `previousHash` names. Never the last event in
 * reading order: in file order (events without `sequence`) `events.jsonl` is read first and the segments after it, so
 * the last event read can be an older segment's tail. Undefined unless exactly one event is the tip: a read with no
 * event with a hash has none, a FORK (two or more events with no successor) has no tip, and neither has a crafted CYCLE
 * of `previousHash` (no event without a successor). No tip is ever picked from those, neither the last in sequence
 * order nor the first in reading order: a valid chain always has exactly one, and a guessed one would be remembered as
 * verified and let the verified events be removed unseen.
 */
function tipHash(
	events: readonly { hash?: unknown; previousHash?: unknown }[],
): string | undefined {
	const named = new Set<unknown>();
	for (const e of events) named.add(e.previousHash);
	// A Set, so an event read twice (a load racing a rotation's two steps) is one candidate, not two.
	const tips = new Set<string>();
	for (const e of events) if (typeof e.hash === "string" && !named.has(e.hash)) tips.add(e.hash);
	return tips.size === 1 ? [...tips][0] : undefined;
}

/**
 * Whether a read still holds `head`: an event with its verified hash (anywhere: a rotation moves positions in file
 * order), and, when the head had evidence, some evidence still (log bytes, an anchor, or an event). No head holds
 * trivially.
 */
function holdsHead(
	events: readonly { hash?: unknown }[],
	evidence: { logBytes: boolean; anchor: boolean; events: boolean },
	head: LogHead | undefined,
): boolean {
	if (head === undefined) return true;
	if (head.verifiedHash !== undefined && !events.some((e) => e.hash === head.verifiedHash))
		return false;
	return !head.hadEvidence || evidence.logBytes || evidence.anchor || evidence.events;
}

/**
 * The rotated segments as the readers would gather them: every `*.jsonl` but `events.jsonl` in the audit directory,
 * sorted, each with its identity, size and mtime, read through a descriptor so a segment that cannot be opened records
 * its error code. A listing or open that fails is part of the fingerprint, so two reads that both fail the same way
 * compare equal and a read that fails differently does not. It answers whether the set of files stayed the same, never
 * whether the readers could read them: that comes from the readers. `bytes`: whether any segment it opened holds bytes,
 * from the same `fstat`, so the evidence it reports describes the same set of files the bracket compared.
 */
export function segmentsState(auditPath: string): { fingerprint: string; bytes: boolean } {
	let names: string[];
	try {
		names = readdirSync(auditPath)
			.filter((n) => n.endsWith(".jsonl") && n !== "events.jsonl")
			.sort();
	} catch (err) {
		return {
			fingerprint: `list:${(err as NodeJS.ErrnoException).code ?? "unknown"}`,
			bytes: false,
		};
	}
	let bytes = false;
	const fingerprint = names
		.map((n) => {
			let fd: number;
			try {
				fd = openSync(join(auditPath, n), "r");
			} catch (err) {
				return `${n}=${(err as NodeJS.ErrnoException).code ?? "unknown"}`;
			}
			try {
				const st = fstatSync(fd, { bigint: true });
				if (st.size > 0n) bytes = true;
				return `${n}=${fingerprintOf(st)}`;
			} catch (err) {
				return `${n}=${(err as NodeJS.ErrnoException).code ?? "unknown"}`;
			} finally {
				closeSync(fd);
			}
		})
		.join("|");
	return { fingerprint, bytes };
}

/**
 * The `.meta` anchor's presence, identity (`fileIdentity`, "no-id" for inode 0) and ctime, from one BigInt stat:
 * "absent", or the error code of a stat that failed otherwise. The writer replaces the anchor by a rename, so every
 * write gives it a new inode, and the identity changes even where ctime is too coarse to.
 */
export function anchorStamp(metaPath: string): string {
	try {
		const st = statSync(metaPath, { bigint: true });
		return `${fileIdentity(st) ?? "no-id"}:${st.ctimeNs}`;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "ENOENT" ? "absent" : `error:${code ?? "unknown"}`;
	}
}

/**
 * Reads the `.meta` anchor: whether it is there, and the error code of a read that failed (none when it read, or is
 * absent: ENOENT).
 * `verifyVault` reads the anchor too, but folds a read that failed into "present but corrupt", the same answer as bytes
 * that do not parse, and it is the mirror of the standalone verifier, so it gives no way to see the code. This read is
 * the pass's own read of the anchor's bytes, made beside the events' read: its result is what the pass knows.
 */
function readAnchor(metaPath: string): { present: boolean; error?: string } {
	try {
		readFileSync(metaPath);
		return { present: true };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "ENOENT" ? { present: false } : { present: true, error: code ?? "unknown" };
	}
}

/**
 * A file's (or the audit directory's) identity: device and inode number, plus its birth time where the platform reports
 * one (so a log deleted and recreated on an inode number the filesystem reused still reads as another file). BigInt fields throughout: Windows
 * file ids exceed 2^53. Undefined for inode 0, which some filesystems report for every file.
 *
 * What it cannot see: a rewrite in place (same inode) that does not shorten the log, and a delete-and-recreate that
 * reuses the inode number where no birth time is reported. The load's bracket compares size and mtime as well, and
 * mtime is coarse on every filesystem (a few milliseconds on Linux's local filesystems, 1 s on HFS+, 2 s on FAT, coarser
 * on some network mounts), so a same-size rewrite within one tick passes it too.
 */
export function fileIdentity(st: BigIntStats): string | undefined {
	if (st.ino === 0n) return undefined;
	return st.birthtimeNs === 0n ? `${st.dev}:${st.ino}` : `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

/** The identity plus the size and mtime: what must not change between a load's descriptor read and its by-path reads. */
function fingerprintOf(st: BigIntStats): string {
	return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.size}:${st.mtimeNs}`;
}

function pathFingerprint(logPath: string): string | undefined {
	try {
		return fingerprintOf(statSync(logPath, { bigint: true }));
	} catch {
		return undefined;
	}
}

/**
 * The log as one descriptor sees it: its identity, its fingerprint, its size, whether bytes follow its last newline, and
 * its last line (`LineCheck`; none when it holds no bytes or ends in a fragment). Undefined when it cannot be read
 * (absent, say): the offset is then 0, so every grow is a full reload.
 */
function snapshotLog(logPath: string):
	| {
			id: string | undefined;
			fingerprint: string;
			byteOffset: number;
			pendingFragment: boolean;
			times: LogTimes;
			lastLine: LineCheck | undefined;
	  }
	| undefined {
	let fd: number;
	try {
		fd = openSync(logPath, "r");
	} catch {
		return undefined;
	}
	try {
		const st = fstatSync(fd, { bigint: true });
		const size = Number(st.size);
		const pendingFragment = afterLastNewline(fd, size) < size;
		return {
			id: fileIdentity(st),
			fingerprint: fingerprintOf(st),
			byteOffset: size,
			pendingFragment,
			times: { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs },
			lastLine: size === 0 || pendingFragment ? undefined : lastLineOf(fd, size),
		};
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/** The offset just after the last newline in `[0, size)` of `fd`, read backwards from the end; 0 when there is none. */
function afterLastNewline(fd: number, size: number): number {
	const chunk = Buffer.alloc(64 * 1024);
	let end = size;
	while (end > 0) {
		const start = Math.max(0, end - chunk.length);
		const buf = readRange(fd, start, end, chunk);
		const at = buf.lastIndexOf(0x0a);
		if (at !== -1) return start + at + 1;
		end = start;
	}
	return 0;
}

/** The line of `fd` that ends at `end` (a newline at `end - 1`), with the newline before it (`LineCheck`). */
function lastLineOf(fd: number, end: number): LineCheck {
	const after = afterLastNewline(fd, end - 1);
	const start = after > 0 ? after - 1 : 0;
	return { start, end, sha256: hashRange(fd, start, end) };
}

/** The SHA-256 of `[start, end)` of `fd`, read in chunks; a file that ends early hashes the bytes it has. */
function hashRange(fd: number, start: number, end: number): string {
	const hash = createHash("sha256");
	const chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(1, end - start)));
	for (let at = start; at < end; ) {
		const buf = readRange(fd, at, Math.min(end, at + chunk.length), chunk);
		if (buf.length === 0) break;
		hash.update(buf);
		at += buf.length;
	}
	return hash.digest("hex");
}

/**
 * The last line of a verified append (`LineCheck`): the line ending at `appended[lastNewline]`, where `appended` was read
 * from `byteOffset`. When the append is one line, the newline before it is the last byte of the log before the append
 * (the offset follows a newline: a load that saw a fragment never extends); a guess wrong there only makes the next
 * re-check read other bytes, and reload.
 */
export function lastLineOfAppend(
	byteOffset: number,
	appended: Buffer,
	lastNewline: number,
): LineCheck {
	const end = byteOffset + lastNewline + 1;
	// Not `lastIndexOf(0x0a, -1)`: a negative offset counts from the buffer's end.
	const prev = lastNewline === 0 ? -1 : appended.lastIndexOf(0x0a, lastNewline - 1);
	const hash = createHash("sha256");
	if (prev === -1) hash.update("\n");
	hash.update(appended.subarray(prev === -1 ? 0 : prev, lastNewline + 1));
	return {
		start: prev === -1 ? byteOffset - 1 : byteOffset + prev,
		end,
		sha256: hash.digest("hex"),
	};
}

/** Reads `[start, end)` of `fd` into `into` (or a new buffer), looping on short reads; stops early at end of file. */
function readRange(fd: number, start: number, end: number, into?: Buffer): Buffer {
	const buf = into ?? Buffer.alloc(end - start);
	let filled = 0;
	while (filled < end - start) {
		const n = readSync(fd, buf, filled, end - start - filled, start + filled);
		if (n === 0) break;
		filled += n;
	}
	return buf.subarray(0, filled);
}

export type Appended =
	| { kind: "bytes"; buf: Buffer; times: LogTimes; lastLine: "intact" | "changed" | "unchecked" }
	| { kind: "shrunk" }
	| { kind: "replaced" }
	| { kind: "unknown" };

/**
 * Test-only: called inside `readAppended` after its `fstat`, so a row can write to the log between a grow's stat and its
 * reads. Not exported from the package (its entry point is `server.js`).
 */
export const appendSeam: { afterStat?: (() => void) | undefined } = {};

/**
 * The bytes appended to the log after `byteOffset`, read through one descriptor whose identity is checked against
 * `logId` (the identity the last load recorded): only `[byteOffset, size)` is read, never the prefix this process has
 * already verified, with the log's timestamps as that descriptor saw them. "replaced" is another file at the path, "shrunk" a log shorter than the offset, and "unknown" an
 * identity that cannot be compared (none recorded, or inode 0); each calls for a full reload. A read that throws
 * (the log absent, unreadable) propagates.
 *
 * `lastLine`, the last line the caller verified (the one ending at `byteOffset`), is re-read through the SAME descriptor
 * when the appended bytes hold a newline (an append the caller would extend): "changed" when its bytes no longer hash
 * the same, as when an earlier event was rewritten in place longer and every later byte shifted, which calls for a full
 * reload; "intact" when they do. "unchecked" when none was given or nothing would be extended: a torn tail re-read on
 * each check costs its own bytes, never the last line's too.
 */
export function readAppended(
	logPath: string,
	byteOffset: number,
	logId: string | undefined,
	lastLine?: LineCheck,
): Appended {
	const fd = openSync(logPath, "r");
	try {
		const st = fstatSync(fd, { bigint: true });
		appendSeam.afterStat?.();
		const id = fileIdentity(st);
		if (id === undefined || logId === undefined) return { kind: "unknown" };
		if (id !== logId) return { kind: "replaced" };
		const size = Number(st.size);
		if (size < byteOffset) return { kind: "shrunk" };
		const buf = readRange(fd, byteOffset, size);
		let recheck: "intact" | "changed" | "unchecked" = "unchecked";
		if (lastLine !== undefined && buf.includes(0x0a)) {
			// A range that does not end at the offset describes some other state: re-derived in full, never trusted.
			recheck =
				lastLine.end === byteOffset &&
				hashRange(fd, lastLine.start, lastLine.end) === lastLine.sha256
					? "intact"
					: "changed";
		}
		return {
			kind: "bytes",
			buf,
			times: { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs },
			lastLine: recheck,
		};
	} finally {
		closeSync(fd);
	}
}
