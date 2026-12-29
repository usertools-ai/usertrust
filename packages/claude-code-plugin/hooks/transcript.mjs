// Real usage from Claude Code's own session transcripts. Zero dependencies.
//
// WHAT THE TRANSCRIPT HOLDS (measured, shape only):
//  - One JSONL file per agent. The parent ("main") agent writes
//    <projectDir>/<sessionId>.jsonl — the hook's `transcript_path`. Every
//    subagent writes <projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl,
//    beside agent-<agentId>.meta.json (which carries `agentType`); a Workflow
//    tool's agent writes the same pair one level down, under
//    subagents/workflows/<wf_id>/ (`agentType` "workflow-subagent"). Each
//    subagent entry repeats the same `agentId` and has `isSidechain: true`; the
//    parent file carries no subagent usage.
//  - BUT a FORKED subagent's file begins with a copy of its ancestor's entries:
//    the same uuids and message ids, with `agentId` rewritten to the fork's own.
//    Read per agent, that usage would be counted once more per fork; the claims
//    below make each message id one agent's to post.
//  - Assistant entries carry `message.{id, model, usage, stop_reason}`. ONE API
//    response is written as SEVERAL entries sharing `message.id` (one per
//    content block, and progressively while streaming). Their input and cache
//    counts are identical; `output_tokens` only grows. A message is complete
//    once an entry has a non-null `stop_reason`, and one id can have several
//    complete entries. So an id's usage is the per-field MAX over its entries
//    (a later entry can never lower it), and an incomplete id waits. `message.id`
//    and the entry's `requestId` are one-to-one, so one id is one API request.
//  - `usage` is the provider's own response block: `input_tokens` (fresh input,
//    cache EXCLUDED), `cache_read_input_tokens`, `cache_creation_input_tokens`,
//    `output_tokens`. These four are already disjoint, which is exactly the
//    usertrust settle contract (cache tiers are never folded into inputTokens).
//    `cache_creation.ephemeral_1h_input_tokens` is the 1-HOUR share of the write
//    tier (a subset of `cache_creation_input_tokens`, never added to it); it is
//    carried as `cacheWrite1hTokens` and sent only to a server that advertises
//    `cache-write-1h` (an older server strips the key and bills it at the 5m rate).
//
// THE MECHANISM: the PreToolUse hold IS the settlement vehicle. PreToolUse
// assigns the agent's new complete messages (one model's worth: the "window")
// to the hold it authorizes, sized to cover them plus the upcoming tool;
// PostToolUse settles that hold at exactly the window's counts. Messages no
// hold picked up (another model, a final answer with no tool call, a lock that
// was busy) are posted by ONE remainder authorize→settle per model at
// Stop/SubagentStop.
//
// WHAT THE SERVER HONOURS (its /v1/health `capabilities`, read once per hook;
// an older server strips request keys it does not know, so nothing is assumed):
//  - `idempotency-key`: every authorize that carries messages carries their
//    VEHICLE KEY (`vehicleKey`, from the message ids alone), and the server
//    charges a key at most once. A settle whose outcome is unknown then leaves
//    its vehicle UNRESOLVED — retried as itself, same key, same ids, same
//    counts, at the next Stop/SubagentStop — instead of losing it. Settles never
//    carry the key: a settle the server cannot match stays a plain 404.
//  - `principal`: every transcript-mode authorize names the agent, its type and
//    the session — and the `unit` / `role` from UT_CC_UNIT / UT_CC_ROLE when they
//    are valid principal fields; the server records it on every audit record the
//    call leaves (and, ledger-backed, as tags on its transfers).
//  - `release`: a hold with no usage is released (no failure, no charge) rather
//    than settled at the 1-unit floor or aborted.
//
// INVARIANTS:
//  1. Every hold is terminated EXACTLY ONCE: settled when usage was assigned to
//     it, given back when none was. A failed settle's hold is given back for
//     hygiene (the server's TTL sweep is the backstop). An unresolved vehicle's
//     retry is a new authorize under its key, not the old hold.
//  2. Every transcript message id is posted AT MOST ONCE, decided in ONE place:
//     every post path takes its ids from `selectOwn`, which returns an id only
//     under a CLAIM this cursor made and recorded — published exclusively before
//     anything could post it. A claim that already exists, whoever made it, is
//     never posted again. Within the agent: an id is assigned to one hold (and
//     settled with it), posted by one remainder settle, parked in one unresolved
//     vehicle, or marked `denied`; it is held in the cursor before anything that
//     could post it, and released only when the server proved nothing was posted
//     (authorize failed, or settle answered 400, or an unkeyed 404). Under a key
//     an ambiguous outcome — a 5xx, no answer, a crash mid-settle — is retried
//     as the same vehicle: exactly once. Without one it stays claimed: usage can
//     be lost to an outage, never posted twice.
//  3. An estimate is SETTLED only where it is the agent's only record, so a
//     period settled at an estimate never has its real usage posted as well:
//     with an agent id unsafe in a path (no transcript of it is ever read), or
//     once the agent's estimate mode is RECORDED — UT_CC_USAGE=estimate, its
//     transcript could not be read (a subagent's still missing at its call's
//     PostToolUse or its last settle point: before that it is not written yet,
//     `notWrittenYet`, `resolveAwaitingHold`), a hook
//     named none, or (for a fork, or a subagent of no stated type) another agent
//     of its session is in estimate mode, since a fork copies its ancestor's
//     responses — by a marker outside its cursor (`stickToEstimate`),
//     written before any estimate is settled, so losing the cursor cannot undo
//     it. While the transcript state cannot be used (the state dir, a corrupt
//     cursor) or the marker cannot be written, a hold is given back instead: the
//     transcript still holds that usage, for the first settle point that can.
//
// STATE, per (session, agent), in <state>/transcripts (private: 0700, ours):
//   { v: 2, byteOffset, partial, accounted, denied, assigned, estimateMode,
//     lastModel, unresolved }
//  - byteOffset: the transcript is read incrementally, a bounded chunk at a
//    time, and only past complete lines — at most about 64 MiB per hook, the
//    next one reading on; a file shorter than the offset is re-read from 0 (the
//    id sets still prevent re-posting).
//  - partial: every id seen but not yet accounted or denied, with its counts,
//    and whether this agent holds its claim.
//  - accounted / denied: the most recent 10 000 ids each.
//  - posted: the most recent 10 000 accounted ids whose settle the server
//    CONFIRMED (200, or `already_settled`). `accounted` also holds ids that may
//    have posted (a settle never seen to end) and ids written off.
//  - assigned: id → the vehicle it is BOUND to — a transferId, "remainder" (a
//    remainder in flight) or "authorizing" (written BEFORE PreToolUse's
//    authorize) — each recorded before any call that could post it. A binding
//    whose outcome nothing recorded — its hold gone, no journal naming it — may
//    have posted, so its ids are NEVER posted again (`reconcile`): a crash after
//    a settle went out is charged once, and a crash before is an under-count. A
//    hold such a crash left behind is never settled: the server's TTL sweep, and
//    TigerBeetle's own timeout, void it.
//  - unresolved: vehicle key → { ids, model, agentType, counts }.
// Shared by every agent of every session: <state>/transcripts/claims, one file
// per claimed message id (named by its SHA-256), naming the agent that owns it.
// Per (session, agent), OUTSIDE the cursor: <state>/transcripts/estimate/
// <session>__<agent>, the agent's recorded estimate mode, and
// <state>/transcripts/no-transcript/<session>__<agent>, that its
// `no-transcript-agent` watch record is written (`noteNoTranscriptAgent`). And once:
// <state>/transcripts/since, when this state was first made — a transcript entry
// written before it is never posted (see `firstRun`). And per session:
// <state>/transcripts/since-session/<session>, when that session was first metered
// (see `sessionFirstRun`), never earlier than the state's own time.
// A hold's outcome is journalled beside its pending file (<hold>.settling while
// in flight, <hold>.done after) so the cursor can be brought up to date by the
// next hook that gets the lock, even when the settling hook could not. Each name
// is the hold's own, keyed by its transfer (lib.mjs `holdFilePath`): a stale
// settler of an earlier hold of the same call finds only that hold's file, and
// one hold's outcome never lands in another's journal.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import {
	link,
	lstat,
	mkdir,
	readdir,
	rename,
	rm,
	stat,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { howToSet, settingName, settings } from "./config.mjs";
import { labelsFor, resolveJob } from "./job-log.mjs";
import {
	abandonHold,
	boundElsewhere,
	budgetShare,
	callStart,
	cleanup,
	clearPending,
	endExpiredHold,
	failureOutcome,
	guardMode,
	holdExpired,
	holdExpiresAt,
	holdUsageStart,
	isAlreadySettled,
	isSettleGone,
	isUnknownRoute,
	isUnknownTransfer,
	jobCapable,
	jobHoldFields,
	jobTypeCapable,
	LINKLESS,
	listPending,
	NO_TRANSCRIPT_AGENT,
	openRegular,
	PRE_METERING,
	principalCapable,
	publishExclusive,
	READ_BOUND,
	readRegular,
	recordSettleGap,
	recordUnconfirmedCall,
	recordWatchEvent,
	refreshUnknownServerCapabilities,
	releaseHold,
	sanitize,
	sanitizeReason,
	say,
	serverCapabilities,
	serverRequest,
	sessionFirstRunAt,
	stateFirstRun,
	stateRoot,
	tenantBinding,
	timeLeft,
	usageMode,
	windowStart,
} from "./lib.mjs";

/** Never priced when its usage is all zero: Claude Code's local placeholder. */
const SYNTHETIC_MODEL = "<synthetic>";
/** A message no entry names a model for. */
const UNKNOWN_MODEL = "unknown";
/**
 * A model id as the transcript wrote it: 1 to 256 characters, none of them a
 * control, format or separator character. Pricing looks the id up VERBATIM (the
 * server's table and an operator's `customRates`), so an id is never rewritten:
 * one outside this rule is sent as `unknown`, never as a different id.
 */
const MODEL_ID = /^[^\p{C}\p{Z}]{1,256}$/u;

/**
 * The capability of a server that sizes a hold per cache tier, from
 * `estimatedCacheReadTokens` / `estimatedCacheWriteTokens` (see `holdEstimate`).
 */
const CACHE_TIERS = "authorize-cache-tiers";
/** The capability of a server that prices `cacheWrite1hTokens` at the 1-hour write rate. */
const CACHE_WRITE_1H = "cache-write-1h";
/** The capability of a server that reads a per-tier `refused` flag and charges the estimate for it. */
const REFUSED_FLAG = "refused";
/** The capability of a server that charges the provider's fee for the `webSearches` a settle states. */
const WEB_SEARCH_FEES = "web-search-fees";
/** The most web searches one response can state: the server's own bound for a count it will charge. */
const MAX_SEARCHES_PER_RESPONSE = 10_000;

const CURSOR_VERSION = 2;
/** v1 cursors (no `unresolved`) are read as v2 with nothing unresolved. */
const READABLE_CURSOR_VERSIONS = new Set([1, 2]);
/** A lock older than this is a crashed holder, not a live one. */
const STALE_LOCK_MS = 60_000;
/**
 * A hold left "settling" this long belongs to a crashed hook. It must stay ABOVE the
 * ledger's pending timeout (core's `LEDGER_HOLD_TIMEOUT_MS`, 5 min): the journal then
 * clears a stale record without giving its hold back, which strands nothing only
 * because the ledger has expired that hold by then. Pinned by
 * `tests/stale-settling.test.ts`. A hold asked to live longer (`holdTtlMs`) is stale
 * that much later (`staleSettlingAfter`).
 */
export const STALE_SETTLING_MS = 10 * 60_000;
/** The ledger's default pending timeout (core's `LEDGER_HOLD_TIMEOUT_MS`), pinned to it by test. */
export const DEFAULT_HOLD_LIFE_MS = 5 * 60_000;

/**
 * How long a `.settling` record of this hold must be left before it reads as a crashed hook's:
 * `STALE_SETTLING_MS`, plus however much longer than the default its authorize asked the hold
 * to live (`holdTtlMs`, lib.mjs `holdTtlFor`). The record's age counts from the settle's start,
 * after the call ended, so its hold is past its life by then.
 */
export function staleSettlingAfter(record) {
	const life = Number.isSafeInteger(record?.holdTtlMs) ? record.holdTtlMs : DEFAULT_HOLD_LIFE_MS;
	return STALE_SETTLING_MS + Math.max(0, life - DEFAULT_HOLD_LIFE_MS);
}
const ID_HISTORY = 10_000;
const MAX_ID_CHARS = 256;
/** A transcript is read a chunk of this size at a time: a hook's memory stays bounded. */
const READ_CHUNK_BYTES = 1 << 20;
/** One hook reads on until this much is behind it; the next settle point reads on from there. */
const MAX_READ_BYTES = 64 << 20;
/**
 * A line longer than this is skipped unread. No entry with usage comes near it:
 * each holds one content block of one response, bounded by its output tokens.
 */
const MAX_LINE_BYTES = 16 << 20;
/** Only a line with this in it can carry usage. */
const USAGE_FIELD = Buffer.from('"usage"');
/** How long a hook that names no transcript waits for its agent's lock to record that. */
const NO_PATH_LOCK_WAIT_MS = 500;
/**
 * How long Stop and SubagentStop wait for the turn's final response to reach the
 * transcript (`awaitFinalResponse`), and how much of the transcript's tail they
 * read to find it.
 */
const FLUSH_WAIT_MS = 2_000;
const FLUSH_TAIL_BYTES = 256 << 10;
/*
 * The time limits of a hook's steps are shares of its budget (lib.mjs
 * `budgetShare`), so SessionEnd's short one still holds every step. At the 10 s
 * budget of every other hook: a transcript request takes at most 3 s, none starts
 * with less than 250 ms, 3 s are kept for giving back holds, and no claim is made
 * with less than 6 s left.
 */
const callTimeoutCap = () => budgetShare(0.3);
const minCall = () => budgetShare(0.025);
/** Stop, SubagentStop and SessionEnd keep this much for giving back holds without usage. */
export const cleanupReserve = () => budgetShare(0.3);
/** Claiming new message ids stops while less than this is left of the hook's budget. */
const claimFloor = () => budgetShare(0.6);
/** How long SessionEnd waits for an agent's lock that a finishing Stop still holds. */
export const sessionEndLockWait = () => budgetShare(0.2);

const AUTHORIZING = "authorizing";
const REMAINDER = "remainder";
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const COUNT_KEYS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	// A SUBSET of cacheWriteTokens (the 1-hour share), carried beside it, never summed into it.
	"cacheWrite1hTokens",
];
/**
 * One field of a usertrust `principal`: the server refuses anything else. It must
 * equal core's PRINCIPAL_FIELD_PATTERN — a tightening there would turn every
 * attributed authorize into a 400 (a BLOCK in enforce mode); tests/principal-pattern
 * pins the two together.
 */
export const PRINCIPAL_FIELD = /^[A-Za-z0-9._:-]{1,128}$/;
/** What a settle vehicle's key is: the transcript messages it carries, and nothing else. */
const VEHICLE_KEY = /^cc:[0-9a-f]{48}$/;
/** Where the cross-agent message claims live, inside the private state dir (see `selectOwn`). */
const CLAIMS_DIR = "claims";
/** Where an agent's estimate mode is recorded, outside its cursor (see `stickToEstimate`). */
const ESTIMATE_DIR = "estimate";
/** Per (session, agent) under <state>/transcripts: its `no-transcript-agent` record is written. */
const NO_TRANSCRIPT_DIR = "no-transcript";
/** Per (session, agent) under <state>/transcripts: its late-transcript gap is written (`noteLateTranscript`). */
const LATE_TRANSCRIPT_DIR = "late-transcript";
/** Per (session, agent) under <state>/transcripts: the type its own hook stated (`rememberAgentType`). */
const AGENT_TYPE_DIR = "agent-type";
/** Why an agent whose transcript did not exist settles at the estimate (`ingest`'s ENOENT reason). */
const MISSING_TRANSCRIPT = "transcript unreadable (ENOENT)";
/** Why an agent whose transcript did not hold the call its hold waited for, at that call's PostToolUse, settles at the estimate (`resolveAwaitingHold`). */
const UNSEEN_CALL_TRANSCRIPT = "its transcript did not hold a call that waited for it";
/** Why an agent one of whose responses a waiting call claimed for its estimate settles at the estimate (`resolveAwaitingHold`). */
const CLAIMED_CALL_TRANSCRIPT = "a call that waited for its transcript was charged at the estimate";
/** Who a claim on a call's response is (`resolveAwaitingHold`): the call's estimate, never a window's post. */
const ESTIMATED_CALL = "estimated-call";

/**
 * Untrusted strings in a path or an actor string (agent type/id) →
 * [A-Za-z0-9._-], at most 128 chars. Never a model id: see `modelId`.
 */
export function safeName(value, fallback) {
	const text =
		typeof value === "string" ? value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) : "";
	return text === "" ? fallback : text;
}

/** The transcript's model id, exactly as written, or null (see MODEL_ID). */
function modelId(value) {
	return typeof value === "string" && MODEL_ID.test(value) ? value : null;
}

function count(value) {
	return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function errText(err) {
	return err instanceof Error ? err.message : String(err);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Per-call timeout for a transcript request: at most its cap, and never past the budget. */
function callTimeout(reserveMs = 0) {
	return Math.min(callTimeoutCap(), timeLeft() - reserveMs);
}

/**
 * A persisted per-tier REFUSED map, or undefined when it holds nothing. Presence of a tier is the flag; its value is the
 * raw figure when one was representable (else 0), kept for the server's event. Never a count: it does not enter arithmetic.
 */
function readRefused(v) {
	if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
	const out = {};
	for (const key of COUNT_KEYS) {
		const x = v[key];
		if (typeof x === "number" && Number.isFinite(x) && x >= 0) {
			out[key] = Math.min(Math.ceil(x), Number.MAX_SAFE_INTEGER);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The per-response, per-tier plausibility ceiling. Mirrors core's MAX_PLAUSIBLE_TOKENS_PER_TIER (a parity test pins the
 * two together); the plugin cannot import core.
 */
export const PLAUSIBLE_TOKENS_PER_TIER = 100_000_000;

/**
 * A token figure a PROVIDER stated (a transcript usage field), as `{ count, refused, raw }`:
 *   - `count` is ARITHMETIC-SAFE and is the only thing holds, sums and subtractions ever read. ABSENT (undefined, and JSON
 *     null: some shapes send null for an unused tier) is 0; a finite number >= 0 is rounded UP (a fractional count is
 *     real usage) and capped at the largest safe integer; a REFUSED figure counts 0.
 *   - `refused` is an explicit flag, never a count: set for a figure that is INVALID (NaN, an infinity, a negative, a
 *     string, an object, a boolean) or above the per-response ceiling. The server charges the estimate when any tier is
 *     flagged. A sentinel count here was the old design, and it reached the hold sizing as an absurd amount.
 *   - `raw` is the figure as stated when it is representable (finite, non-negative), else 0, kept for the event.
 */
export function providerFigure(value) {
	if (value === undefined || value === null) return { count: 0, refused: false, raw: 0 };
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		const stated = Math.min(Math.ceil(value), Number.MAX_SAFE_INTEGER);
		if (stated > PLAUSIBLE_TOKENS_PER_TIER) return { count: 0, refused: true, raw: stated };
		return { count: stated, refused: false, raw: stated };
	}
	return { count: 0, refused: true, raw: 0 };
}

/**
 * The web searches one response states (`usage.server_tool_use.web_search_requests`): a whole number up to the
 * bound, or 0 for anything else. A figure that cannot be used is never sent, so it is never charged.
 */
function searchCount(value) {
	return Number.isSafeInteger(value) && value > 0 && value <= MAX_SEARCHES_PER_RESPONSE ? value : 0;
}

/** A stored `webSearches` field, present only when there are searches: a record with none is the record it was. */
function searchField(value) {
	const searches = count(value);
	return searches > 0 ? { webSearches: searches } : {};
}

/** Records a refused tier on a message (sticky: it only ever accumulates). */
function noteRefused(m, key, figure) {
	if (!figure.refused) return;
	m.refused ??= {};
	m.refused[key] = Math.max(m.refused[key] ?? 0, figure.raw);
}

function sumCounts(messages) {
	const sum = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
	};
	// Capped at the largest safe integer: past it the wire (and any integer arithmetic) is meaningless, and every such
	// figure is far above the server's ceiling anyway.
	for (const m of messages) {
		for (const key of COUNT_KEYS) sum[key] = Math.min(sum[key] + m[key], Number.MAX_SAFE_INTEGER);
	}
	// The web searches the responses state, summed: each message's own count is already its largest reading.
	let searches = 0;
	for (const m of messages) searches += count(m.webSearches);
	if (searches > 0) sum.webSearches = searches;
	// How many provider responses the sum spans: the server's plausibility ceiling is per response, so a window of many
	// messages is not mistaken for one absurd one.
	sum.responses = messages.length;
	// A tier REFUSED in any response (invalid, or above the per-response ceiling) is flagged for the whole window: the
	// server charges the estimate. A flag, never a count: the sums above stay arithmetic-safe.
	for (const m of messages) {
		for (const key of COUNT_KEYS) {
			const raw = m.refused?.[key];
			if (typeof raw === "number") {
				sum.refused ??= {};
				sum.refused[key] = Math.max(sum.refused[key] ?? 0, raw);
			}
		}
	}
	return sum;
}

/**
 * Messages by model, each model's in their order, the models in first-seen order:
 * one authorize→settle per model. Appended in place — linear in the backlog, which
 * after a long outage can be tens of thousands of messages, every one of them
 * waiting on this before any settle.
 */
export function groupByModel(messages, keyOf) {
	const groups = new Map();
	for (const m of messages) {
		// One settle never spans a job switch: a group is a model AND a job, so a
		// record never carries two jobs and never the job open at settle time.
		const key = keyOf === undefined ? m.model : `${m.model}\u0000${keyOf(m)}`;
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [m]);
		else group.push(m);
	}
	return groups;
}

/** The ISO time of an epoch-ms value, or undefined when it is not a usable time. */
export function isoOf(ms) {
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * The job labels an AUTHORIZE carries: the job (or why there is none) and when the
 * usage began. The authorize capture is the only source of both on the record.
 */
export function authorizeLabels(labels) {
	return {
		...(labels.job === undefined ? {} : { job: labels.job }),
		// The job's type and who declared it, when the caller's labels carry them: the caller
		// puts them there only for a server that lists `job-type` (job-log.mjs `resolveJob`).
		...(labels.jobType === undefined ? {} : { jobType: labels.jobType }),
		...(labels.typeSource === undefined ? {} : { typeSource: labels.typeSource }),
		...(labels.jobState === undefined ? {} : { jobState: labels.jobState }),
		...(labels.usageFrom === undefined ? {} : { usageFrom: labels.usageFrom }),
	};
}

/**
 * The labels a SETTLE carries: the hold's job again (the server refuses a settle
 * that names another, which only a bug could send) and when the usage ended. NEVER
 * `usageFrom`: the server refuses a settle that states it.
 */
export function settleLabels(labels) {
	return {
		...(labels.job === undefined ? {} : { job: labels.job }),
		// The type again, only as the authorize SENT it (the hold file records what was sent): a
		// settle never names a type its authorize omitted. The server checks it against the hold's.
		...(labels.jobType === undefined ? {} : { jobType: labels.jobType }),
		...(labels.typeSource === undefined ? {} : { typeSource: labels.typeSource }),
		...(labels.jobState === undefined ? {} : { jobState: labels.jobState }),
		...(labels.usageTo === undefined ? {} : { usageTo: labels.usageTo }),
	};
}

/**
 * The session's LOCAL job log, the records' split (`resolveJob`), read afresh for every record,
 * never cached: a background subagent of the session can switch jobs (`usertrust-job`) while a
 * Stop sweeps its agents, and a record split by the log as it was would date usage in the job
 * before the switch.
 */
function localJobs(sessionId) {
	return resolveJob(sessionId);
}

/**
 * The ONE writer of a remainder's gap records, at Stop, SubagentStop and SessionEnd: a group or a
 * retried vehicle that did not settle, and everything SessionEnd leaves (`sweepRemainder`).
 *
 * A job's coverage places a record by its start alone, so `messages` are written down one record
 * per job interval of the session's LOCAL job log (`labelsFor`), each started at its own earliest
 * message, whether or not the server honours `job`. The wire's grouping (one settle per job only
 * when it does) is the server's business; the record's split is never the wire's. A part whose
 * key is no job interval is started at null, a gap that may belong to any job: messages of no
 * known time, and every message when there is no usable job log (none, torn, unreadable, or
 * stamped ahead of the clock, beside the time-less gap `labelsFor`'s guard writes). The log may
 * read cleanly by the time coverage runs, and a start then would place the record in one job and
 * leave every later job clean. Unlabelled time in a valid log keeps its start. With no
 * `messages` (a vehicle, whose ids carry no time, or an agent never read), one record started at
 * `started`, with `count` messages when it is known.
 */
async function recordRemainderGap({
	sessionId,
	agentId,
	outcome,
	reason,
	transferId,
	model,
	messages,
	started = null,
	count,
}) {
	const record = (fields) =>
		recordSettleGap({
			phase: "remainder",
			outcome,
			session: sessionId,
			agent: agentId,
			transferId,
			...fields,
			...(model === undefined ? {} : { model }),
		});
	if (messages === undefined) {
		return record({ reason, started, ...(count === undefined ? {} : { messages: count }) });
	}
	const jobs = await localJobs(sessionId);
	const parts = new Map();
	for (const m of messages) {
		const key = labelsFor(jobs, m.ts).key;
		const part = parts.get(key);
		if (part === undefined) parts.set(key, [m]);
		else part.push(m);
	}
	for (const [key, part] of parts) {
		await record({
			reason:
				parts.size > 1 ? `${reason}; this record: the ${part.length} of one job interval` : reason,
			// No usable job log (`none`), or one that cannot be read or trusted (`invalid`, a time-less
			// message too): no start can be vouched for, so none is written. A start at the earliest
			// message would place the record in one job, and once the log reads cleanly every later
			// job would read clean. Unlabelled time in a valid log (`none#…`) keeps its start: coverage
			// places it outside every job, which is where it is.
			started: key === "invalid" || key === "none" ? null : (usageSpan(part).usageFrom ?? null),
			messages: part.length,
		});
	}
}

/**
 * SessionEnd is the last settle point: what it leaves "for a later settle point" has none, unless
 * the session is resumed. So whatever `postRemainder` leaves there is written down as a gap,
 * `deferred`, never left to stderr alone, and by this sweep ALONE, whatever the exit: it runs in
 * `postRemainder`'s `finally`, over `left`, the messages it selected and has neither posted nor
 * written down (`left.messages`, each with why, or the exit's `left.exit`), or why the agent's
 * usage was never read at all (`left.agent`); and every transcript hold whose settle is in flight
 * (`left.holds`), its outcome never seen: a transfer-scoped settle gap, `unknown`. Those come from
 * the agent's own reconcile when it was read; else from its journal, the fresh ones (a stale one
 * is reconcile's, at the first hook that reads the agent, which writes it down then).
 */
async function sweepRemainder(sessionId, agentId, left) {
	for (const record of left.holds ?? (await inFlightSettles(sessionId, agentId))) {
		await recordInFlightSettle(sessionId, record, {
			outcome: "unknown",
			reason:
				"at SessionEnd: its settle was sent and never seen to end, by a hook that did not finish: whether it posted is unknown",
		});
	}
	const deferred = (reason, messages) =>
		recordRemainderGap({
			sessionId,
			agentId,
			outcome: "deferred",
			reason: `at SessionEnd: ${reason}`,
			messages,
		});
	if (left.agent !== null) await deferred(left.agent);
	const byWhy = new Map();
	for (const { m, why } of left.messages.values()) {
		const key = why ?? `not posted (${left.exit ?? "the remainder ended first"})`;
		const same = byWhy.get(key);
		if (same === undefined) byWhy.set(key, [m]);
		else same.push(m);
	}
	for (const [why, messages] of byWhy) {
		await deferred(`${messages.length} transcript message(s) ${why}`, messages);
	}
}

/** An agent's transcript holds whose settle is in flight and not yet stale, from its journal. */
async function inFlightSettles(sessionId, agentId) {
	const now = Date.now();
	return (await holdJournal(sessionId, agentId)).filter(
		(record) =>
			record.kind === "settling" &&
			!record.estimate &&
			record.ids.length > 0 &&
			now - record.mtimeMs <= staleSettlingAfter(record),
	);
}

/** The earliest and latest finite `ts` of a message list, as ISO strings. */
export function usageSpan(messages) {
	// A loop, never `Math.min(...times)`: a spread of ~125k arguments throws a RangeError, and
	// this runs in EVERY hook over whatever backlog a long outage left.
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const m of messages) {
		const t = m.ts;
		if (!Number.isFinite(t)) continue;
		if (t < min) min = t;
		if (t > max) max = t;
	}
	if (min === Number.POSITIVE_INFINITY) return {};
	return { usageFrom: isoOf(min), usageTo: isoOf(max) };
}

function describeCounts(c) {
	return `input ${c.inputTokens}, output ${c.outputTokens}, cache read ${c.cacheReadTokens}, cache write ${c.cacheWriteTokens}`;
}

/**
 * The idempotency key of a SETTLE VEHICLE: the set of transcript messages one
 * authorize→settle carries, for one agent of one session. Derived from the message
 * ids alone, sorted — never from which hook or path carries them — so the same
 * usage can be charged at most once whatever retries it: usertrust posts every
 * keyed charge under one ledger anchor per key. The raw ids never leave the
 * machine; the server sees this hash.
 */
export function vehicleKey(sessionId, agentId, ids) {
	const digest = createHash("sha256")
		.update(JSON.stringify([String(sessionId), String(agentId), [...ids].sort()]))
		.digest("hex");
	return `cc:${digest.slice(0, 48)}`;
}

/** A value forced into a usertrust principal field (`[A-Za-z0-9._:-]{1,128}`). */
function principalField(value, fallback) {
	const text =
		typeof value === "string" ? value.replace(/[^A-Za-z0-9._:-]/g, ".").slice(0, 128) : "";
	return PRINCIPAL_FIELD.test(text) ? text : fallback;
}

/** The attribution fields a note was already written for, in this hook. */
const attributionNoted = new Set();

/**
 * The optional `unit` and `role` a principal carries, from UT_CC_UNIT /
 * UT_CC_ROLE (a config file's `unit` and `role`: config.mjs). Each is sent only as
 * it is, and only if it is a valid principal
 * field: a strict server refuses a principal with anything else — a 400, which is
 * a gap in watch mode and a BLOCK in enforce mode — so a value that is empty or
 * invalid is never sent, nor forced into shape (it would attribute the spend to a
 * name nobody chose). It is left out, with one note on stderr per hook.
 */
function principalAttribution() {
	const fields = {};
	const { unit, role } = settings();
	for (const [key, value] of [
		["unit", unit],
		["role", role],
	]) {
		if (value === undefined) continue;
		if (PRINCIPAL_FIELD.test(value)) {
			fields[key] = value;
		} else if (!attributionNoted.has(key)) {
			attributionNoted.add(key);
			const why =
				value === ""
					? "it is empty"
					: value.length > 128
						? `it is ${value.length} characters long`
						: "it has a character outside that set";
			say(
				`usertrust: ${settingName(key)} is not sent — a principal ${key} must be 1-128 characters of [A-Za-z0-9._:-], and ${why}`,
			);
		}
	}
	return fields;
}

/**
 * WHO spent, as usertrust records it on every record the hold leaves: the agent,
 * its type, the Claude Code session it ran in, and — when set and valid — the
 * organisational `unit` and `role` (`principalAttribution`). Unlike `actor` and
 * `params`, which stay on the request, a principal reaches the audit chain; it is
 * sent only to a server that advertises the `principal` capability.
 */
export function principalFor(sessionId, agentId, agentType) {
	return {
		id: principalField(agentId, "main"),
		type: principalField(agentType, "subagent"),
		origin: principalField(`claude-code:${sessionId}`, "claude-code"),
		...principalAttribution(),
	};
}

/**
 * The principal for an authorize on the ESTIMATE path, where no transcript (and
 * no subagent meta file) is read: the same shape as `principalFor`, with the type
 * taken the way `agentTypeFor` takes it without a meta file — `main` for the
 * parent, else the hook's own `agent_type` hint, else `subagent`.
 */
export function estimatePrincipalFor(sessionId, agentId, agentTypeHint) {
	const type =
		agentId === "main"
			? "main"
			: typeof agentTypeHint === "string" && agentTypeHint !== ""
				? agentTypeHint.slice(0, 128)
				: "subagent";
	return principalFor(sessionId, agentId, type);
}

/**
 * The authorize fields that size a hold for transcript `counts`, on top of a tool
 * call's own estimate (`toolInput` tokens in, `toolOutput` out). A hold below the
 * real cost would cap what its settle can post (a shortfall), and one far above it
 * can be refused near the budget — and a refused window is usage already spent,
 * marked denied. So:
 *  - a server that publishes `authorize-cache-tiers` (`capabilities`) prices each
 *    cache tier at its own rate, as settle does: the tiers go separately;
 *  - any other server prices every estimated input token at the higher of its
 *    input and cache-write rates, which covers each tier's price already (cache
 *    reads are the cheapest tier): the counts go in as one plain sum, never
 *    weighted again. A rate table whose cache-read rate tops both would be
 *    under-held there.
 */
export function holdEstimate(counts, capabilities, { toolInput = 0, toolOutput = 0 } = {}) {
	const maxOutputTokens = toolOutput + Math.max(1, counts.outputTokens);
	if (capabilities?.has(CACHE_TIERS)) {
		return {
			estimatedInputTokens: toolInput + counts.inputTokens,
			estimatedCacheReadTokens: counts.cacheReadTokens,
			estimatedCacheWriteTokens: counts.cacheWriteTokens,
			maxOutputTokens,
		};
	}
	return {
		estimatedInputTokens:
			toolInput + counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens,
		maxOutputTokens,
	};
}

/**
 * The authorize field that sizes a hold for the web searches its settle will state: `webSearch.maxSearches` is
 * exactly `counts.webSearches`, the count the settle sends, so the hold reserves the whole fee. Stated only to a
 * server known to list `web-search-fees` (the one the settle sends the count to), and only for a count the server
 * will charge: its bound is per response, times the responses the settle says it sums (`counts.responses`, read as
 * `settleBody` sends it), and a count above that is refused at the settle, so it reserves nothing here. With no
 * searches the authorize is the one it always was. The fee itself never depends on this: the settle states the count
 * whatever the hold reserved.
 */
export function holdSearches(counts, capabilities) {
	const searches = count(counts?.webSearches);
	const responses =
		Number.isSafeInteger(counts?.responses) && counts.responses > 1 ? counts.responses : 1;
	return capabilities?.has(WEB_SEARCH_FEES) &&
		searches > 0 &&
		searches <= MAX_SEARCHES_PER_RESPONSE * responses
		? { webSearch: { maxSearches: searches } }
		: {};
}

function isAgentId(agentId) {
	return agentId === "main" || (typeof agentId === "string" && AGENT_ID.test(agentId));
}

/** A Workflow tool's run directory under subagents/workflows/ (measured: `wf_<8 hex>-<3 hex>`). */
const WORKFLOW_DIR = /^wf_[A-Za-z0-9_-]{1,64}$/;
/** At most this many run directories are looked in, so a crowded session's hook stays bounded. */
const MAX_WORKFLOW_DIRS = 512;

/** The session's subagents/ directory, beside the main transcript. */
function subagentsDir(main) {
	return join(dirname(main), basename(main, ".jsonl"), "subagents");
}

/**
 * What is at `path`, by lstat (a symlink is never followed): "dir" for a real directory,
 * "none" when nothing is there (ENOENT only), "other" for anything else, a symlink to a
 * directory included.
 */
function entryKind(path) {
	try {
		return lstatSync(path).isDirectory() ? "dir" : "other";
	} catch (err) {
		return err?.code === "ENOENT" ? "none" : "other";
	}
}

/**
 * The Workflow run directories under subagents/workflows/: real directories only (a symlink
 * is never followed: not at the run, nor at workflows/ or subagents/ above it), by a name safe
 * in a path, sorted, and at most MAX_WORKFLOW_DIRS of them.
 */
function workflowDirs(dir, onSkip = () => {}) {
	if (entryKind(dir) !== "dir") return [];
	const kind = entryKind(join(dir, "workflows"));
	if (kind === "other") onSkip("not a directory");
	if (kind !== "dir") return [];
	let entries;
	try {
		entries = readdirSync(join(dir, "workflows"), { withFileTypes: true });
	} catch (err) {
		onSkip(err?.code ?? "error");
		return [];
	}
	const runs = entries.filter((e) => e.isDirectory() && WORKFLOW_DIR.test(e.name));
	if (runs.length > MAX_WORKFLOW_DIRS) onSkip("too many workflows");
	return runs
		.map((e) => join(dir, "workflows", e.name))
		.sort()
		.slice(0, MAX_WORKFLOW_DIRS);
}

function isRegularFile(path) {
	try {
		return lstatSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The transcript file for one agent of a session, or undefined when there is none. A subagent's
 * is subagents/agent-<id>.jsonl, or, for a Workflow tool's agent, the same name in one of
 * subagents/workflows/<wf_id>/ (its tool hooks carry no `agent_transcript_path`
 * until SubagentStop, so the path has to be found). When neither exists yet, the subagents/
 * path is returned: a reader then finds it missing, as for any transcript not written yet.
 */
export function transcriptPathFor(input, agentId) {
	const main = input.transcript_path;
	if (agentId === "main") return typeof main === "string" && main !== "" ? main : undefined;
	if (!isAgentId(agentId)) return undefined;
	const file = `agent-${agentId}.jsonl`;
	const hinted = input.agent_transcript_path;
	if (typeof hinted === "string" && basename(hinted) === file) return hinted;
	if (typeof main !== "string" || main === "") return undefined;
	const dir = subagentsDir(main);
	// subagents/ is a real directory, or not there yet: anything else (a symlink to a directory
	// elsewhere) gives no transcript path, so nothing outside the session is ever read as its.
	if (entryKind(dir) === "other") return undefined;
	const direct = join(dir, file);
	if (isRegularFile(direct)) return direct;
	for (const run of workflowDirs(dir)) {
		const path = join(run, file);
		if (isRegularFile(path)) return path;
	}
	return direct;
}

/**
 * Every subagent of the session with a transcript, Workflow agents included, as agent ids safe to use
 * in a path. `onSkip` is told why whenever there is something here that this does not list.
 */
export async function subagentIds(input, onSkip = () => {}) {
	const main = input.transcript_path;
	if (typeof main !== "string" || main === "") return [];
	const dir = subagentsDir(main);
	// Never through a symlink: subagents/ itself is a real directory, or no subagent is listed.
	const kind = entryKind(dir);
	if (kind === "other") onSkip("not a directory");
	if (kind !== "dir") return [];
	const ids = new Set();
	for (const where of [dir, ...workflowDirs(dir, onSkip)]) {
		let names;
		try {
			names = await readdir(where);
		} catch (err) {
			onSkip(err?.code ?? "error");
			continue;
		}
		for (const name of names) {
			if (!name.startsWith("agent-") || !name.endsWith(".jsonl")) continue;
			const id = name.slice("agent-".length, -".jsonl".length);
			if (AGENT_ID.test(id)) ids.add(id);
			else onSkip("unknown name");
		}
	}
	return [...ids];
}

/**
 * `agentType` from the subagent's meta file, else the hook's, else "subagent":
 * `name` made safe for a path or an actor string, and `raw` for the principal
 * (which keeps characters such as `:` that a path cannot).
 */
async function agentTypeFor(transcriptPath, agentId, hinted) {
	if (agentId === "main") return { name: "main", raw: "main" };
	const type = await statedAgentType(transcriptPath, hinted);
	return type === null
		? { name: "subagent", raw: "subagent" }
		: { name: safeName(type, "subagent"), raw: type.slice(0, 128) };
}

/** The subagent's meta file's `agentType`, or null (no transcript path, no meta file, none in it). */
async function metaAgentType(transcriptPath) {
	if (transcriptPath === undefined) return null;
	try {
		const meta = JSON.parse(
			await readRegular(transcriptPath.replace(/\.jsonl$/, ".meta.json"), READ_BOUND.record),
		);
		if (typeof meta?.agentType === "string" && meta.agentType !== "") return meta.agentType;
	} catch {
		// No meta file.
	}
	return null;
}

/**
 * A subagent's type as something states it: its meta file's `agentType`, else the type an
 * earlier hook of its own stated (`typePath`, `rememberAgentType`), else this hook's
 * `agent_type`; null when none names one.
 */
async function statedAgentType(transcriptPath, hinted, typePath) {
	const meta = await metaAgentType(transcriptPath);
	if (meta !== null) return meta;
	if (typePath !== undefined) {
		try {
			const remembered = (await readRegular(typePath, READ_BOUND.record)).trim();
			if (remembered !== "") return remembered;
		} catch {
			// None remembered — use the hint.
		}
	}
	return typeof hinted === "string" && hinted !== "" ? hinted : null;
}

/**
 * Record the type the agent's OWN hook states (`hintFor`) when no meta file states one, once
 * (<state>/transcripts/agent-type/<session>__<agent>), so a later settle whose input is the
 * parent's (a session-wide Stop, SessionEnd) still knows it: without it, a named subagent
 * known by its hook's type alone would pass for an untyped one there, inherit a sibling's
 * estimate mode, and never have the rest of its transcript read. Never throws.
 */
async function rememberAgentType(where, hinted) {
	if (typeof hinted !== "string" || hinted === "" || where.typePath === undefined) return;
	try {
		if ((await metaAgentType(where.transcriptPath)) !== null) return;
		await mkdir(dirname(where.typePath), { recursive: true, mode: 0o700 });
		await writeFile(where.typePath, hinted.slice(0, 128), { flag: "wx", mode: 0o600 });
	} catch {
		// EEXIST: remembered already. Anything else: not this time.
	}
}

/** The agent type Claude Code gives a FORKED subagent, whose transcript begins with its ancestor's. */
const FORK_AGENT_TYPE = "fork";

/**
 * Whether a subagent's transcript may begin with a copy of an ancestor's responses: a fork's
 * does, and so may one whose type nothing states. A NAMED subagent (general-purpose, Explore,
 * a custom agent) starts from its own prompt, and copies no one's responses.
 */
async function mayCopyAncestor(transcriptPath, hinted, typePath) {
	const type = await statedAgentType(transcriptPath, hinted, typePath);
	return type === null || type === FORK_AGENT_TYPE;
}

/**
 * The hook's `agent_type`, only when the hook is the agent's own (its `agent_id`): a session-wide
 * settle (Stop, SessionEnd) carries the parent's input while it opens every subagent, and the
 * parent's type names none of them. Another agent's type would let a fork pass for a named one.
 */
function hintFor(input, agentId) {
	return input?.agent_id === agentId ? input?.agent_type : undefined;
}

/**
 * <state>/transcripts, created 0700 and verified: a real directory (not a
 * symlink), owned by this user, with no group/other write bit. Anything else
 * makes transcript accounting unavailable for this run.
 */
async function privateStateDir() {
	return privateDir("transcripts");
}

/**
 * <state>/<name>, made and checked as `privateStateDir` is. With `create: false` (a read) it is
 * only checked, and a missing one is unavailable: a read never makes a directory. A nested name
 * (`transcripts/session-models`) is checked level by level, its parent first: nothing is made in,
 * or trusted from, a directory that fails the checks itself.
 */
async function privateDir(name, { create = true } = {}) {
	const parent = dirname(name);
	if (parent !== ".") {
		const above = await privateDir(parent, { create });
		if (!above.ok) return above;
	}
	const dir = join(stateRoot(), name);
	try {
		if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
		const info = await lstat(dir);
		if (!info.isDirectory()) return { ok: false, reason: "state dir is not a directory" };
		if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
			return { ok: false, reason: "state dir is owned by another user" };
		}
		if ((info.mode & 0o022) !== 0) {
			return { ok: false, reason: "state dir is writable by group or others" };
		}
		return { ok: true, dir };
	} catch (err) {
		return { ok: false, reason: `state dir unavailable (${err?.code ?? "error"})` };
	}
}

function emptyCursor() {
	return {
		byteOffset: 0,
		nextSeq: 0,
		partial: new Map(),
		accounted: new Set(),
		posted: new Set(),
		denied: new Set(),
		assigned: new Map(),
		estimateMode: false,
		estimateReason: null,
		lastModel: null,
		unresolved: new Map(),
		// The responses this agent's transcript holds from before its session was metered
		// (`recordPreMetering`): how many, and the recent ids that keep one response from being
		// counted twice (its lines are adjacent), until they are declared.
		preMetering: { ids: new Set(), responses: 0, recorded: false },
	};
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * The refused map of a persisted message, including the OLD side channels: a cursor written by a build that kept
 * `rawMax` / `rawCacheWrite1hTokens` / `cacheWrite1hStated` carries the figures a tier STATED, and any above the
 * ceiling migrates to a flag, so a backlog keeps its anomaly across the upgrade.
 */
function refusedOnRead(m) {
	const out = { ...readRefused(m.refused) };
	const old = {
		inputTokens: m.rawMax?.inputTokens,
		outputTokens: m.rawMax?.outputTokens,
		cacheReadTokens: m.rawMax?.cacheReadTokens,
		cacheWriteTokens: m.rawMax?.cacheWriteTokens,
		cacheWrite1hTokens: Math.max(
			typeof m.rawCacheWrite1hTokens === "number" ? m.rawCacheWrite1hTokens : 0,
			typeof m.cacheWrite1hStated === "number" ? m.cacheWrite1hStated : 0,
		),
	};
	for (const [key, x] of Object.entries(old)) {
		if (typeof x === "number" && Number.isFinite(x) && x > PLAUSIBLE_TOKENS_PER_TIER) {
			out[key] = Math.max(out[key] ?? 0, Math.min(Math.ceil(x), Number.MAX_SAFE_INTEGER));
		}
	}
	return Object.keys(out).length > 0 ? { refused: out } : {};
}

/** A v1 or v2 cursor, or null if any field is not what this code wrote. */
function parseCursor(raw) {
	if (!isObject(raw) || !READABLE_CURSOR_VERSIONS.has(raw.v)) return null;
	if (!Number.isSafeInteger(raw.byteOffset) || raw.byteOffset < 0) return null;
	if (!isObject(raw.partial) || !isObject(raw.assigned)) return null;
	if (!isStringArray(raw.accounted) || !isStringArray(raw.denied)) return null;
	if (typeof raw.estimateMode !== "boolean") return null;
	const cursor = emptyCursor();
	cursor.byteOffset = raw.byteOffset;
	for (const [id, m] of Object.entries(raw.partial)) {
		if (!isObject(m) || !Number.isSafeInteger(m.n)) return null;
		cursor.partial.set(id, {
			n: m.n,
			model: modelId(m.model) ?? UNKNOWN_MODEL,
			synthetic: m.synthetic === true,
			complete: m.complete === true,
			claimed: m.claimed === true,
			// When the message happened (epoch ms), or null when no entry said: the job
			// it belongs to is the one open at THAT time, never at settle time.
			ts: Number.isFinite(m.ts) ? m.ts : null,
			inputTokens: count(m.inputTokens),
			outputTokens: count(m.outputTokens),
			cacheReadTokens: count(m.cacheReadTokens),
			cacheWriteTokens: count(m.cacheWriteTokens),
			cacheWrite1hTokens: count(m.cacheWrite1hTokens),
			...searchField(searchCount(m.webSearches)),
			...refusedOnRead(m),
		});
	}
	for (const [id, value] of Object.entries(raw.assigned)) {
		if (typeof value !== "string" || value === "") return null;
		cursor.assigned.set(id, value);
	}
	cursor.accounted = new Set(raw.accounted);
	// Absent in a cursor written before it was kept: no settle is known confirmed.
	if (raw.posted !== undefined && !isStringArray(raw.posted)) return null;
	cursor.posted = new Set(raw.posted ?? []);
	cursor.denied = new Set(raw.denied);
	cursor.estimateMode = raw.estimateMode;
	cursor.estimateReason = typeof raw.estimateReason === "string" ? raw.estimateReason : null;
	cursor.lastModel = modelId(raw.lastModel);
	if (raw.v >= 2) {
		if (!isObject(raw.unresolved)) return null;
		for (const [key, v] of Object.entries(raw.unresolved)) {
			const vehicle = parseVehicle(key, v);
			if (vehicle === null) return null;
			cursor.unresolved.set(key, vehicle);
		}
	}
	// Absent in a cursor written before per-session first-run times: nothing to declare.
	if (raw.preMetering !== undefined) {
		const pm = raw.preMetering;
		if (!isObject(pm) || !isStringArray(pm.ids) || typeof pm.recorded !== "boolean") return null;
		if (!Number.isSafeInteger(pm.responses) || pm.responses < 0) return null;
		cursor.preMetering = { ids: new Set(pm.ids), responses: pm.responses, recorded: pm.recorded };
	}
	const seqs = [...cursor.partial.values()].map((m) => m.n + 1);
	cursor.nextSeq = Math.max(Number.isSafeInteger(raw.nextSeq) ? raw.nextSeq : 0, 0, ...seqs);
	return cursor;
}

/**
 * An UNRESOLVED settle vehicle: its outcome is unknown (a settle that answered
 * 5xx, nothing, or `settled: false`), so it is retried as itself — the same key,
 * the same ids, the same counts — until the server says it posted (200, or 409
 * `already_settled`). Never folded into a new window or remainder: a different
 * set of ids is a different key, and would charge again what may have posted.
 */
function parseVehicle(key, v) {
	if (!VEHICLE_KEY.test(key) || !isObject(v) || !isStringArray(v.ids) || v.ids.length === 0) {
		return null;
	}
	const vehicle = {
		ids: v.ids,
		model: modelId(v.model) ?? UNKNOWN_MODEL,
		agentType: typeof v.agentType === "string" ? v.agentType : "subagent",
		// The server and key it was authorized under (lib.mjs `tenantBinding`), when
		// known: it is retried only through that server and key (`boundElsewhere`).
		...(typeof v.serverUrl === "string" && typeof v.keyHash === "string"
			? { serverUrl: v.serverUrl, keyHash: v.keyHash }
			: {}),
	};
	for (const k of COUNT_KEYS) vehicle[k] = count(v[k]);
	Object.assign(vehicle, searchField(v.webSearches));
	const refused = readRefused(v.refused);
	if (refused !== undefined) vehicle.refused = refused;
	// The job labels the vehicle was first sent with: a retry is the SAME charge, so it
	// carries the same job, never the one open when the retry happens.
	const labels = jobHoldFields(v.labels);
	if (Object.keys(labels).length > 0) vehicle.labels = labels;
	return vehicle;
}

/**
 * The settle vehicle a hold file (or its journal record) describes: its key and
 * vehicle when it was authorized under a key, else null.
 */
function holdVehicle(body) {
	const key = body?.idempotencyKey;
	if (typeof key !== "string") return null;
	const vehicle = parseVehicle(key, {
		ids: body.assignedIds,
		model: body.holdModel,
		agentType: body.agentType,
		serverUrl: body.serverUrl,
		keyHash: body.keyHash,
		inputTokens: body.inputTokens,
		outputTokens: body.outputTokens,
		cacheReadTokens: body.cacheReadTokens,
		cacheWriteTokens: body.cacheWriteTokens,
		cacheWrite1hTokens: body.cacheWrite1hTokens,
		webSearches: body.webSearches,
		refused: body.refused,
		labels: body,
	});
	return vehicle === null ? null : { key, vehicle };
}

/** Every id an unresolved vehicle carries: those are retried as that vehicle only. */
function unresolvedIds(cursor) {
	const ids = new Set();
	for (const vehicle of cursor.unresolved.values()) for (const id of vehicle.ids) ids.add(id);
	return ids;
}

/**
 * Only a MISSING cursor starts empty. One that exists but cannot be read or
 * parsed is reported, never treated as empty: an empty cursor would re-post
 * every message it had accounted.
 */
async function readCursor(path) {
	let text;
	try {
		text = await readRegular(path, READ_BOUND.record);
	} catch (err) {
		if (err?.code === "ENOENT") return { ok: true, cursor: emptyCursor() };
		return { ok: false, reason: `transcript cursor unreadable (${err?.code ?? "error"})` };
	}
	let cursor = null;
	try {
		cursor = parseCursor(JSON.parse(text));
	} catch {
		cursor = null;
	}
	if (cursor === null) return { ok: false, reason: "transcript cursor is corrupt" };
	return { ok: true, cursor };
}

async function writeAtomic(path, text) {
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(tmp, text, { flag: "wx", mode: 0o600 });
	await rename(tmp, path);
}

async function writeCursor(path, cursor) {
	await writeAtomic(
		path,
		JSON.stringify({
			v: CURSOR_VERSION,
			byteOffset: cursor.byteOffset,
			nextSeq: cursor.nextSeq,
			partial: Object.fromEntries(cursor.partial),
			accounted: [...cursor.accounted].slice(-ID_HISTORY),
			posted: [...cursor.posted].slice(-ID_HISTORY),
			denied: [...cursor.denied].slice(-ID_HISTORY),
			assigned: Object.fromEntries(cursor.assigned),
			estimateMode: cursor.estimateMode,
			estimateReason: cursor.estimateReason,
			lastModel: cursor.lastModel,
			unresolved: Object.fromEntries(cursor.unresolved),
			preMetering: {
				ids: [...cursor.preMetering.ids].slice(-ID_HISTORY),
				responses: cursor.preMetering.responses,
				recorded: cursor.preMetering.recorded,
			},
		}),
	);
}

function accountIds(cursor, ids) {
	for (const id of ids) {
		cursor.assigned.delete(id);
		cursor.partial.delete(id);
		cursor.accounted.add(id);
	}
}

/** Accounted ids whose settle the server confirmed: charged once, never posted again. */
function postIds(cursor, ids) {
	accountIds(cursor, ids);
	for (const id of ids) cursor.posted.add(id);
}

function releaseIds(cursor, ids) {
	for (const id of ids) {
		cursor.assigned.delete(id);
	}
}

function denyIds(cursor, ids) {
	for (const id of ids) {
		cursor.assigned.delete(id);
		cursor.partial.delete(id);
		cursor.denied.add(id);
	}
}

/**
 * Exclusive per-(session, agent) lock: an atomic mkdir holding an ownership
 * token. A lock older than STALE_LOCK_MS belongs to a crashed holder and is
 * reclaimed (`replaceStaleLock`); a lock is released only by the holder whose
 * token is still inside. Any failure reads as busy. Returns a release fn or null.
 */
export async function acquireLock(path, { waitMs = 0 } = {}) {
	const lock = `${path}.lock`;
	const token = `${process.pid}.${randomBytes(8).toString("hex")}`;
	const until = Date.now() + waitMs;
	for (;;) {
		if (await tryLock(lock, token)) {
			return async () => {
				try {
					if ((await readRegular(join(lock, "owner"), READ_BOUND.small)) === token) {
						await rm(lock, { recursive: true, force: true });
					}
				} catch {
					// Already gone, or no longer ours.
				}
			};
		}
		if (Date.now() >= until) return null;
		await sleep(25);
	}
}

async function tryLock(lock, token) {
	try {
		await mkdir(lock);
	} catch (err) {
		if (err?.code !== "EEXIST") return false;
		try {
			if (Date.now() - (await stat(lock)).mtimeMs < STALE_LOCK_MS) return false;
			return await replaceStaleLock(lock, token, await lockOwner(lock));
		} catch {
			return false;
		}
	}
	return writeOwner(lock, token);
}

/** The token inside a lock; "" when it has none (its holder died before writing it). */
async function lockOwner(lock) {
	try {
		return await readRegular(join(lock, "owner"), READ_BOUND.small);
	} catch (err) {
		if (err?.code === "ENOENT") return "";
		throw err;
	}
}

async function writeOwner(lock, token) {
	try {
		await writeFile(join(lock, "owner"), token, { flag: "wx", mode: 0o600 });
		return true;
	} catch {
		// Never removed here: the directory may no longer be the one this call made.
		// An ownerless lock goes stale and is reclaimed.
		return false;
	}
}

/**
 * Take over a STALE lock — one judged stale while it named `observed` as its owner
 * — and ONLY that lock. Two rules close the reclaim race:
 *  - one reclaimer per stale owner: a mutex file named by that owner's token,
 *    created exclusively, so no two reclaimers remove-and-recreate at once;
 *  - remove only what was judged: the lock must still name `observed`, and still
 *    be stale. A lock another reclaimer already replaced names its new holder,
 *    and is left alone.
 * Exported for tests.
 */
export async function replaceStaleLock(lock, token, observed) {
	const mutex = `${lock}.reclaim.${createHash("sha256").update(observed).digest("hex").slice(0, 16)}`;
	try {
		await writeFile(mutex, token, { flag: "wx", mode: 0o600 });
	} catch (err) {
		// Another reclaimer holds it — or died holding it: a stale mutex is cleared
		// for the next attempt.
		if (err?.code === "EEXIST") {
			const age = await stat(mutex).then(
				(info) => Date.now() - info.mtimeMs,
				() => 0,
			);
			if (age > STALE_LOCK_MS) await unlink(mutex).catch(() => {});
		}
		return false;
	}
	try {
		if ((await lockOwner(lock)) !== observed) return false;
		if (Date.now() - (await stat(lock)).mtimeMs < STALE_LOCK_MS) return false;
		await rm(lock, { recursive: true, force: true });
		await mkdir(lock);
		return await writeOwner(lock, token);
	} catch {
		return false;
	} finally {
		await unlink(mutex).catch(() => {});
	}
}

/**
 * Every hold file of one agent that carries assigned ids: live (`.json`),
 * in flight (`.settling`) and finished (`.done`, with the outcome).
 */
async function holdJournal(sessionId, agentId) {
	const root = stateRoot();
	const prefix = `${sanitize(sessionId)}__`;
	const want = sanitize(agentId);
	let names;
	try {
		names = await readdir(root);
	} catch {
		return [];
	}
	const records = [];
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		const kind = name.endsWith(".json")
			? "live"
			: name.endsWith(".settling")
				? "settling"
				: name.endsWith(".done")
					? "done"
					: null;
		if (kind === null) continue;
		const path = join(root, name);
		try {
			const body = JSON.parse(await readRegular(path, READ_BOUND.record));
			if (sanitize(body?.agentId ?? "main") !== want) continue;
			const ids = isStringArray(body.assignedIds) ? body.assignedIds : [];
			if (ids.length === 0 && kind === "live") continue;
			const { mtimeMs } = await stat(path);
			records.push({
				kind,
				path,
				ids,
				// The hold it is about: a gap written from this record joins the hold's other records.
				...(typeof body.transferId === "string" ? { transferId: body.transferId } : {}),
				outcome: body.outcome,
				keyed: holdVehicle(body),
				mtimeMs,
				estimate: body.usage !== "transcript",
				agentId: sanitize(body.agentId ?? "main"),
				...(Number.isSafeInteger(body.holdTtlMs) ? { holdTtlMs: body.holdTtlMs } : {}),
				...jobHoldFields(body),
				...(typeof body.startedAt === "string" ? { startedAt: body.startedAt } : {}),
			});
		} catch {
			// Corrupt or concurrently removed — skip.
		}
	}
	return records;
}

/**
 * Bring the cursor up to date with the hold journal. Returns the ids held by
 * live or in-flight holds (never part of a new window or the remainder) and the
 * finished-hold files to delete once the cursor is written.
 */
async function reconcile(cursor, sessionId, agentId) {
	const live = new Set();
	const finished = [];
	const inFlight = [];
	const now = Date.now();
	for (const record of await holdJournal(sessionId, agentId)) {
		if (record.kind === "done") {
			if (record.outcome === "released") releaseIds(cursor, record.ids);
			else if (record.outcome === "unresolved") holdUnresolved(cursor, record);
			else if (record.outcome === "settled") postIds(cursor, record.ids);
			else accountIds(cursor, record.ids);
			finished.push(record.path);
		} else if (record.kind === "settling" && now - record.mtimeMs > staleSettlingAfter(record)) {
			// Its hook died mid-settle: the outcome is unknown. An ESTIMATE hold's
			// .settling lands here too, with no ids: fresh, it adds nothing to `live`;
			// stale, its hold is past the ledger's pending timeout (STALE_SETTLING_MS), so
			// clearing the file is all there is left to do.
			holdUnresolved(cursor, record);
			// An ESTIMATE hold left `.settling` this long is a call that RAN whose charge was never
			// confirmed. Clearing the file would also clear the only trace of it: write the gap first.
			if (record.estimate && record.ids.length === 0) {
				await recordUnconfirmedCall(sessionId, record, "call-ran");
			}
			// A TRANSCRIPT hold's settle went out and its hook died before writing how it ended: it may
			// have posted. Its window is now accounted (no key) or parked unresolved (a key), and this is
			// the one place that knows why: written down, as its settle's own gap would have been.
			if (!record.estimate && record.ids.length > 0) await recordInFlightSettle(sessionId, record);
			finished.push(record.path);
		} else {
			for (const id of record.ids) live.add(id);
			// A transcript hold whose settle is in flight: SessionEnd's sweep writes it down.
			if (record.kind === "settling" && !record.estimate && record.ids.length > 0) {
				inFlight.push(record);
			}
		}
	}
	for (const [id] of cursor.assigned) {
		// A binding — AUTHORIZING, REMAINDER, or a hold — whose outcome nothing
		// recorded: its hold is gone and no journal names it. A crash after a settle
		// went out looks exactly like this, so it may have posted: at most once, its
		// ids are never posted again.
		if (!live.has(id)) accountIds(cursor, [id]);
	}
	return { live, finished, inFlight };
}

/**
 * A transcript hold's settle that went out and was never seen to end: its hook died after
 * claiming it (`.settling`). Stale, `reconcile` writes it as the settle's own gap would have
 * been: `claimed` without a key (its window accounted, never retried) or `unresolved` under one
 * (retried as a vehicle). Fresh at SessionEnd, the last settle point, the sweep writes it
 * `unknown` (`sweepRemainder`). Its start is the window's, from its job labels when a server
 * that honours `job` labelled it (one job interval, then); else null, a gap that may belong to
 * any job, as the window's messages carry no time here.
 */
function recordInFlightSettle(sessionId, record, { outcome, reason } = {}) {
	return recordSettleGap({
		phase: "settle",
		outcome: outcome ?? (record.keyed === null ? "claimed" : "unresolved"),
		session: sessionId,
		agent: record.agentId,
		transferId: record.transferId,
		reason:
			reason ??
			"its hook died after sending the settle and before writing how it ended: it may have posted",
		started: windowStart(record),
		messages: record.ids.length,
	});
}

/**
 * A hold whose settle may or may not have posted. Authorized under a key, it
 * becomes an UNRESOLVED vehicle, retried as itself until the server answers (the
 * key's anchor makes a second charge impossible). Without a key a retry could post
 * it twice, so its ids stay claimed: accounted, never retried.
 */
function holdUnresolved(cursor, record) {
	if (record.keyed === null) accountIds(cursor, record.ids);
	else keepUnresolved(cursor, record.keyed.key, record.keyed.vehicle);
}

/** Park a vehicle as unresolved: assigned to no hold, and kept out of every new window. */
function keepUnresolved(cursor, key, vehicle) {
	releaseIds(cursor, vehicle.ids);
	cursor.unresolved.set(key, vehicle);
}

async function removeFiles(paths) {
	for (const path of paths.splice(0)) await unlink(path).catch(() => {});
}

/**
 * Read the transcript on from the cursor's byte offset, a chunk at a time, and
 * fold each complete line into `cursor.partial` (`foldLine`). The offset only
 * ever moves past a complete line, so a line still being written is read whole
 * next time; a file shorter than the offset is read again from 0. Memory holds
 * one chunk and one line: a line over MAX_LINE_BYTES is skipped unread
 * (`longLines`). A call stops at the first line end MAX_READ_BYTES past where it
 * started — the next settle point reads on. Only an I/O failure is "unreadable".
 */
async function ingest(cursor, path, since) {
	let handle;
	try {
		({ handle } = await openRegular(path));
	} catch (err) {
		return {
			ok: false,
			code: err?.code,
			reason: `transcript unreadable (${err?.code ?? "error"})`,
		};
	}
	const result = { ok: true, badLines: 0, longLines: 0, metered: false, atEnd: false };
	const seen = { metered: false };
	try {
		const { size } = await handle.stat();
		if (size < cursor.byteOffset) cursor.byteOffset = 0; // truncated or replaced: start over
		const start = cursor.byteOffset;
		const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, size - start));
		let position = start;
		let line = []; // the line so far, as copies: `chunk` is reused
		let lineBytes = 0;
		let skipping = false; // the line is over MAX_LINE_BYTES
		while (position < size && cursor.byteOffset - start < MAX_READ_BYTES) {
			const want = Math.min(chunk.length, size - position);
			const { bytesRead } = await handle.read(chunk, 0, want, position);
			if (bytesRead === 0) break;
			const view = chunk.subarray(0, bytesRead);
			let from = 0;
			for (let end = view.indexOf(0x0a); end !== -1; end = view.indexOf(0x0a, from)) {
				const tail = view.subarray(from, end);
				if (skipping) result.longLines += 1;
				else if (
					!foldLine(cursor, line.length === 0 ? tail : Buffer.concat([...line, tail]), since, seen)
				) {
					result.badLines += 1;
				}
				line = [];
				lineBytes = 0;
				skipping = false;
				from = end + 1;
				cursor.byteOffset = position + from;
				if (cursor.byteOffset - start >= MAX_READ_BYTES) break;
			}
			position += bytesRead;
			lineBytes += bytesRead - from;
			if (lineBytes > MAX_LINE_BYTES) {
				skipping = true;
				line = [];
			} else if (from < bytesRead) {
				line.push(Buffer.from(view.subarray(from)));
			}
		}
		// Finished only when every byte of the transcript was consumed: a read stopped at
		// MAX_READ_BYTES has whole lines left in the chunk it fetched, and a trailing line still
		// being written (no newline yet) is not read at all, however far `position` went.
		result.atEnd = cursor.byteOffset === size;
	} catch (err) {
		return { ok: false, reason: `transcript unreadable (${err?.code ?? "error"})` };
	} finally {
		await handle.close().catch(() => {});
	}
	result.metered = seen.metered;
	return result;
}

/**
 * Declare, once per agent of a session, the responses its transcript holds from before the
 * session was metered (`sessionFirstRun`): one watch record, kind `pre-metering`, counts only.
 * They are never billed, and never a gap: the gap figure counts calls missed while metering
 * was ON, and this usage predates it. Written once every such response has been read (the
 * ingest reached a metered one, or the end of the transcript); a record that cannot be
 * written is tried again by the next hook.
 */
async function recordPreMetering(cursor, sessionId, agentId, ingested) {
	const pm = cursor.preMetering;
	if (pm.recorded || pm.responses === 0 || !(ingested.metered || ingested.atEnd)) return;
	const responses = pm.responses;
	const written = await recordWatchEvent({
		kind: PRE_METERING,
		mode: guardMode(),
		session: sessionId,
		agent: agentId,
		responses,
		reason: "written before this session was metered; not billed",
		started: null,
	});
	if (!written) return;
	pm.recorded = true;
	pm.ids.clear();
}

/**
 * Fold one transcript line into `cursor.partial`: per message id, the per-field
 * max of its entries' counts, and the first model an entry names (over a
 * placeholder) — skipping an entry written before `since`. False when the line is
 * not JSON.
 */
function foldLine(cursor, bytes, since, seen) {
	if (!bytes.includes(USAGE_FIELD)) return true;
	let entry;
	try {
		entry = JSON.parse(bytes.toString("utf-8"));
	} catch {
		return false;
	}
	// Which model the agent runs, from EVERY response read, before anything decides whether its
	// usage is posted: one from before metering, or one already accounted, is never billed again,
	// but a hold names its model (`holdModelFor`). Lines are read in file order, so a read that
	// reaches the end, a reread from zero after a truncation included, ends on the newest. A
	// response whose model is missing or unusable makes it `unknown`, never an older response's
	// (which may be cheaper); the `<synthetic>` placeholder names no model, and changes nothing.
	if (isObject(entry?.message?.usage)) {
		const responseModel = modelId(entry.message.model);
		if (responseModel !== SYNTHETIC_MODEL) cursor.lastModel = responseModel ?? UNKNOWN_MODEL;
	}
	// Written before this session was first metered: never posted (`sessionFirstRun`), and
	// counted once per response, to be declared (`recordPreMetering`).
	if (Date.parse(entry?.timestamp) < since) {
		const id = entry?.message?.id;
		const pm = cursor.preMetering;
		if (
			!pm.recorded &&
			typeof id === "string" &&
			id !== "" &&
			id.length <= MAX_ID_CHARS &&
			isObject(entry?.message?.usage) &&
			!pm.ids.has(id)
		) {
			pm.ids.add(id);
			pm.responses += 1;
		}
		return true;
	}
	seen.metered = true;
	const message = entry?.message;
	const usage = message?.usage;
	const id = message?.id;
	if (typeof id !== "string" || id === "" || id.length > MAX_ID_CHARS) return true;
	if (!isObject(usage)) return true;
	if (cursor.accounted.has(id) || cursor.denied.has(id)) return true;
	const model = modelId(message.model);
	// A model that generated tokens, not the placeholder.
	const named = model !== null && model !== SYNTHETIC_MODEL;
	let m = cursor.partial.get(id);
	if (m === undefined) {
		m = {
			n: cursor.nextSeq,
			model: model ?? UNKNOWN_MODEL,
			synthetic: model === SYNTHETIC_MODEL,
			complete: false,
			claimed: false,
			ts: null,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			cacheWrite1hTokens: 0,
		};
		cursor.nextSeq += 1;
		cursor.partial.set(id, m);
	} else if (named && (m.synthetic || m.model === UNKNOWN_MODEL)) {
		// First seen as a placeholder (`<synthetic>`, or no model): its usage is
		// the named model's, and is priced as that model's.
		m.model = model;
		m.synthetic = false;
	}
	// The EARLIEST entry's time: one API response is written as several entries, and
	// min is idempotent however many are re-read.
	const at = Date.parse(entry?.timestamp);
	if (Number.isFinite(at) && (m.ts === null || at < m.ts)) m.ts = at;
	const inFig = providerFigure(usage.input_tokens);
	const outFig = providerFigure(usage.output_tokens);
	const readFig = providerFigure(usage.cache_read_input_tokens);
	const writeFig = providerFigure(usage.cache_creation_input_tokens);
	noteRefused(m, "inputTokens", inFig);
	noteRefused(m, "outputTokens", outFig);
	noteRefused(m, "cacheReadTokens", readFig);
	noteRefused(m, "cacheWriteTokens", writeFig);
	m.inputTokens = Math.max(m.inputTokens, inFig.count);
	m.outputTokens = Math.max(m.outputTokens, outFig.count);
	m.cacheReadTokens = Math.max(m.cacheReadTokens, readFig.count);
	m.cacheWriteTokens = Math.max(m.cacheWriteTokens, writeFig.count);
	// The 1-hour share, from the per-TTL breakdown when the transcript carries one. When
	// the breakdown names only ONE TTL, what it leaves out of the flat total is a real
	// write whose TTL it did not attribute; it is counted as 1-hour (the dearer rate), the
	// same rule core's fromAnthropicUsage applies. Like every counter here it only rises,
	// and it is clamped to the write total so a subset can never exceed its whole.
	const breakdown = usage.cache_creation;
	const names5m = typeof breakdown?.ephemeral_5m_input_tokens === "number";
	const names1h = typeof breakdown?.ephemeral_1h_input_tokens === "number";
	const fig5m = providerFigure(breakdown?.ephemeral_5m_input_tokens);
	const fig1h = providerFigure(breakdown?.ephemeral_1h_input_tokens);
	// Both breakdown components are flagged BEFORE the clamp to the write total hides an absurd share. Their COUNTS (a
	// refused one is 0) are all the subtraction below reads, so a bad 5-minute figure leaves the remainder at the dearer
	// 1-hour rate for sizing while the call is flagged for the estimate.
	noteRefused(m, "cacheWrite1hTokens", fig1h);
	noteRefused(m, "cacheWriteTokens", fig5m);
	const named5m = fig5m.count;
	const named1h = fig1h.count;
	const unattributed = names5m !== names1h ? Math.max(0, writeFig.count - named5m - named1h) : 0;
	m.cacheWrite1hTokens = Math.min(
		Math.max(m.cacheWrite1hTokens, named1h + unattributed),
		m.cacheWriteTokens,
	);
	// The response's own web searches. One response is written as several entries and its count is a running total,
	// so like every counter here it only rises: the largest reading, never a sum. Kept only when there are any.
	const searches = Math.max(
		searchCount(m.webSearches),
		searchCount(usage.server_tool_use?.web_search_requests),
	);
	if (searches > 0) m.webSearches = searches;
	if (message.stop_reason != null) m.complete = true;
	return true;
}

/**
 * The agent's NEW complete messages — not accounted, assigned, denied, or held
 * by a live hold — oldest first. A `<synthetic>` placeholder whose usage is all
 * zero is accounted on the spot: it was never billed.
 */
function selectNew(cursor, live) {
	const fresh = [];
	const free = [];
	const retried = unresolvedIds(cursor);
	for (const [id, m] of cursor.partial) {
		if (!m.complete || cursor.assigned.has(id) || live.has(id) || retried.has(id)) continue;
		const total = m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheWriteTokens;
		if (m.synthetic && total === 0) free.push(id);
		else fresh.push({ id, ...m });
	}
	accountIds(cursor, free);
	return fresh.sort((a, b) => a.n - b.n);
}

/**
 * THE CHOKE POINT: the new messages THIS agent may post. Every post path takes its
 * messages from here — a window (`prepareWindow`) and a remainder (`postRemainder`)
 * — so "a message is settled at most once" is decided here and nowhere else. (Both
 * reach it through `openAgent`, which turns away an agent whose estimate mode is
 * recorded: its usage is never posted.)
 *
 * A message is this agent's to post only under a CLAIM this cursor made and
 * recorded (`claimed`): a file per message id (named by its SHA-256), published
 * exclusively — link(2), which never replaces a name — BEFORE anything can post
 * it. A claim that ALREADY exists is never posted again, whoever made it:
 *  - another agent (a fork's copy of its ancestor's messages): posted there, and
 *    accounted here;
 *  - this agent, with no record of it in this cursor — a cursor since removed or
 *    reset, a hook killed between claiming and saving, or a message re-read after
 *    its id left the cursor's history: posted then, or written off with a note.
 * Nothing about such a claim can say whether it was posted, so it never is again:
 * the worst a lost record does is under-count. An id whose claim cannot be made or
 * read, or that the hook's time no longer covers, is left for a later settle
 * point, never posted unverified. With `left` (`postRemainder`), every message selected goes
 * into it as it is selected: an own one with no why yet, an unclaimed one with its own.
 */
async function selectOwn(opened, { left = null } = {}) {
	const { cursor } = opened;
	const fresh = selectNew(cursor, opened.live);
	const own = [];
	const failed = new Map();
	const unclaimed = [];
	const deferred = [];
	let writtenOff = 0;
	for (const m of fresh) {
		if (m.claimed) {
			own.push(m);
			left?.messages.set(m.id, { m, why: null });
			continue;
		}
		// Each claim is file I/O: never let them eat the time the calls need.
		if (timeLeft() < claimFloor()) {
			deferred.push(m);
			left?.messages.set(m.id, { m, why: "not claimed (out of time)" });
			continue;
		}
		const claim = await claimHolder(opened.claimsDir, m.id, opened.owner);
		if (claim.created) {
			const state = cursor.partial.get(m.id);
			if (state !== undefined) state.claimed = true;
			own.push(m);
			left?.messages.set(m.id, { m, why: null });
		} else if (claim.holder === opened.owner) {
			accountIds(cursor, [m.id]);
			writtenOff += 1;
		} else if (claim.holder !== null) {
			accountIds(cursor, [m.id]);
		} else {
			failed.set(claim.code, (failed.get(claim.code) ?? 0) + 1);
			unclaimed.push(m);
			left?.messages.set(m.id, { m, why: `could not be claimed (${claim.code})` });
		}
	}
	if (failed.size > 0) {
		const codes = [...failed.keys()].join(", ");
		say(
			`usertrust: ${unclaimed.length} transcript message(s) could not be claimed (${codes}) — NOT posted; tried again at the next settle point`,
		);
	}
	if (deferred.length > 0) {
		say(
			`usertrust: ${deferred.length} transcript message(s) not claimed this time (out of time) — posted at a later settle point`,
		);
	}
	if (writtenOff > 0) {
		say(
			`usertrust: ${writtenOff} transcript message(s) were claimed by this agent before its cursor was removed or reset, or by a hook that died before saving — not posted again (any of them not yet posted is written off)`,
		);
	}
	return own;
}

/**
 * The claim on a message id, only read: `{ holder, created: false }`, or `{ holder: null, code }`
 * when there is none (`ENOENT`) or it cannot be read.
 */
async function claimOn(claimsDir, id) {
	const digest = createHash("sha256").update(id).digest("hex");
	try {
		const holder = await readRegular(
			join(claimsDir, digest.slice(0, 2), digest.slice(2)),
			READ_BOUND.small,
		);
		return holder === "" ? { holder: null, code: "EMPTY" } : { holder, created: false };
	} catch (err) {
		return { holder: null, code: err?.code ?? "error" };
	}
}

/**
 * The claim on a message id: `{ holder, created }` — `created` when this call made
 * it — or `{ holder: null, code }` when it can be neither made nor read. Published
 * by link(2), which never replaces an existing name, so a claim is whole the moment
 * it exists; on a filesystem without hard links, by an exclusive create.
 */
async function claimHolder(claimsDir, id, owner) {
	const digest = createHash("sha256").update(id).digest("hex");
	const dir = join(claimsDir, digest.slice(0, 2));
	const path = join(dir, digest.slice(2));
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(tmp, owner, { flag: "wx", mode: 0o600 });
		await link(tmp, path);
		return { holder: owner, created: true };
	} catch (err) {
		if (LINKLESS.has(err?.code)) {
			try {
				await writeFile(path, owner, { flag: "wx", mode: 0o600 });
				return { holder: owner, created: true };
			} catch (exclusive) {
				if (exclusive?.code !== "EEXIST") return { holder: null, code: exclusive?.code ?? "error" };
			}
		} else if (err?.code !== "EEXIST") {
			return { holder: null, code: err?.code ?? "error" };
		}
	} finally {
		await unlink(tmp).catch(() => {});
	}
	try {
		const holder = await readRegular(path, READ_BOUND.small);
		return holder === "" ? { holder: null, code: "EMPTY" } : { holder, created: false };
	} catch (err) {
		return { holder: null, code: err?.code ?? "error" };
	}
}

/**
 * Where an agent's transcript, cursor, claims and estimate marker live, or why it
 * has none this run. With an agent id unsafe in a path, no transcript of the agent
 * is ever read: its estimate is its only record. `unavailable`: the state dir
 * cannot be used now. A hook that reads no transcript — under UT_CC_USAGE=estimate,
 * or naming none — gets `transcriptPath: undefined` and the reason in `unread`
 * when it `mayEstimate`, so its estimate is recorded before it settles (see
 * `openAgent`); one that does not is turned away before the state dir is touched.
 * `anySetting`: the transcript path whatever the setting says now (an awaiting hold's
 * ruling, `resolveAwaitingHold`, which must claim its response before any estimate).
 */
async function locate({ sessionId, agentId, input, mayEstimate, anySetting = false }) {
	const configured = usageMode() === "estimate";
	// The user's own setting, as this session spells it: UT_CC_USAGE=estimate, or the config file's.
	const bySetting = howToSet("usage", "estimate");
	if (configured && !mayEstimate) return { ok: false, reason: bySetting };
	if (!isAgentId(agentId)) return { ok: false, reason: "agent id is not safe in a path" };
	const transcriptPath = configured && !anySetting ? undefined : transcriptPathFor(input, agentId);
	if (transcriptPath === undefined && !mayEstimate) {
		return { ok: false, reason: "no transcript path" };
	}
	const where = await cursorLocation(sessionId, agentId);
	if (!where.ok) return where;
	return {
		...where,
		transcriptPath,
		unread: configured ? bySetting : "no transcript path",
	};
}

/**
 * A FORK inherits the estimate mode of any agent of its session: a forked
 * subagent's transcript begins with a copy of its ancestor's responses, and an
 * agent in estimate mode never claims its responses, so the fork would post them
 * — usage its ancestor already settled at the estimate. Which agent a fork copied
 * is not recorded anywhere, so every fork of such a session settles at the
 * estimate too, and so does a subagent whose type nothing states
 * (`mayCopyAncestor`). A NAMED subagent copies no one: it reads its own
 * transcript, like the parent ("main"), which inherits nothing. Inheriting
 * further settled every subagent of a session at its tool-I/O estimate once one
 * agent's transcript was missing, about a tenth of what their transcripts held.
 * Only an agent with nothing of its transcript read yet inherits (`readsUnderWay`): one
 * that switched mid-read would settle at the estimate calls whose responses it may post
 * as well. `hinted`: the hook's `agent_type` (`hintFor`). Returns why, or null; a marker dir that
 * cannot be read throws.
 */
async function inheritedEstimate(where, agentId, hinted) {
	if (agentId === "main") return null;
	const dir = dirname(where.estimatePath);
	const own = basename(where.estimatePath);
	const prefix = own.slice(0, own.length - agentId.length);
	let names;
	try {
		names = await readdir(dir);
	} catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
	const other = names.find((name) => name !== own && name.startsWith(prefix));
	if (
		other === undefined ||
		!(await mayCopyAncestor(where.transcriptPath, hinted, where.typePath))
	) {
		return null;
	}
	return `${other.slice(prefix.length)} of this session settles at the estimate (a fork copies its ancestor's responses)`;
}

/**
 * Whether some of the agent's transcript has been read: its cursor's offset is past 0. Such
 * an agent never inherits estimate mode (`inheritedEstimate`); a response of its fork copy
 * that the ancestor settled at the estimate is claimed under the same message id
 * (`resolveAwaitingHold`), so it is not posted again. A cursor that cannot be read answers no.
 * `read`: a `readCursor` result.
 */
function underWay(read) {
	return read.ok && read.cursor.byteOffset > 0;
}

/** `underWay` of the cursor at `cursorPath`. */
async function readsUnderWay(cursorPath) {
	return underWay(await readCursor(cursorPath));
}

/** The agent's cursor, its estimate marker and the message claims, in the private state dir. */
async function cursorLocation(sessionId, agentId) {
	if (!isAgentId(agentId)) return { ok: false, reason: "agent id is not safe in a path" };
	const dir = await privateStateDir();
	if (!dir.ok) return { ok: false, reason: dir.reason, unavailable: true };
	let since;
	try {
		since = await sessionFirstRun(dir.dir, sessionId);
	} catch (err) {
		return {
			ok: false,
			reason: `first-run time unreadable (${err?.code ?? errText(err)})`,
			unavailable: true,
		};
	}
	const name = `${sanitize(sessionId)}__${agentId}`;
	return {
		ok: true,
		cursorPath: join(dir.dir, `${name}.json`),
		claimsDir: join(dir.dir, CLAIMS_DIR),
		estimatePath: join(dir.dir, ESTIMATE_DIR, name),
		typePath: join(dir.dir, AGENT_TYPE_DIR, name),
		since,
	};
}

/**
 * When this plugin's transcript state was first made, in ms: published once, whole
 * (`publishOnce`), and never moved. A transcript entry written before it is never
 * posted: usage from before this state existed — a session resumed after an upgrade
 * from the estimate plugin, or after the state dir was deleted and remade — may have
 * been settled another way, and at most once means an under-count there. An entry
 * with no readable timestamp counts as after it. One that cannot be read leaves the
 * state unavailable: nothing is posted, and nothing settled at the estimate.
 */
async function firstRun(dir, now = Date.now()) {
	return stateFirstRun(dir, now);
}

/**
 * When THIS SESSION was first metered, in ms, and never earlier than the state's own time
 * (`firstRun`): published once per session, whole (`publishOnce`), and never moved. Its
 * SessionStart stamps it; a session the plugin first meets at a later hook (one that ran with
 * no hook of this plugin, such as a lane metered later or a session open at install) is
 * stamped at that hook. A response the session wrote before it is never posted: usage from
 * before the session was metered is not billed, and is declared instead (`recordPreMetering`),
 * never settled late onto the session's first hold. A session this state already holds a
 * cursor for was metered before per-session times existed: it keeps the state's time, so a
 * response it left unposted is still posted, once.
 */
async function sessionFirstRun(dir, sessionId) {
	// ONE clock read for both stamps: a hook that makes the state's time and the session's makes
	// them equal, so nothing written between two reads can fall before the session's alone. The
	// rule itself, the legacy cursor included, is lib.mjs `sessionFirstRunAt`'s, shared with
	// every watch record that stamps a session.
	return sessionFirstRunAt(dir, sessionId, Date.now());
}

/**
 * Stamp this state's first-run time now, if it has none (`firstRun`), and with a session id the
 * session's own (`sessionFirstRun`), and touch nothing else. SessionStart stamps both, before
 * any response of its session is written (session-start.mjs).
 * A transcript-mode hook that skips the server (its breaker is open) stamps it all the same:
 * otherwise the first hook after the breaker closes would, and every transcript entry of the
 * outage would read as from before this state existed, never posted. In estimate mode there is
 * no transcript state, and nothing is stamped. Never throws: the next hook that needs the time
 * reads it, and says what failed.
 */
export async function stampFirstRun(sessionId) {
	try {
		if (usageMode() !== "transcript") return;
		const dir = await privateStateDir();
		if (!dir.ok) return;
		if (typeof sessionId === "string" && sessionId !== "")
			await sessionFirstRun(dir.dir, sessionId);
		else await firstRun(dir.dir);
	} catch {
		// The first hook that needs it reports it.
	}
}

/**
 * Under the state dir, beside the other per-session transcript state: the model Claude Code
 * reported for each session (`recordSessionModel`), its latest switch (`recordModelSwitch`), and
 * which agents have read a response (`markSeen`).
 */
const SESSION_MODEL_DIR = join("transcripts", "session-models");

/** `lastSwitch`'s answer when a switch may be recorded but cannot be read. */
const SWITCH_UNREADABLE = Symbol("switch unreadable");

/** A session's model switches (`recordModelSwitch`): one record per hook run, never overwritten. */
const switchDir = (sessionId) => join(SESSION_MODEL_DIR, `${sanitize(sessionId)}.switches`);

/**
 * A session's switch run that left no evidence in its directory (`markSessionSwitchFailed`): beside
 * SessionStart's record, which it replaces. A sanitized session id holds no dot, so it names no
 * other session's file.
 */
const sessionSwitchFailed = (sessionId) => `${sanitize(sessionId)}.switch-failed`;

/**
 * How far apart two switch records can be and still have landed out of order. A hook writes its
 * record within its own timeout (5 s, hooks/model-switch.json), so an earlier switch whose record
 * lands after a later one's lies within that of it. Twice that, for margin.
 */
const SWITCH_OVERLAP_MS = 10_000;

/** More switch records than this in one session's directory are not read: `SWITCH_UNREADABLE`. */
const MAX_SWITCH_RECORDS = 256;

/** `newestTranscriptModel`'s answers that name no model: the file is missing, or holds no response. */
const TRANSCRIPT_MISSING = Symbol("transcript missing");
const NO_RESPONSE = Symbol("no response");
/** `newestTranscriptModel`'s answer when the file cannot be inspected: no model can be told. */
const UNINSPECTABLE = Object.freeze({ model: UNKNOWN_MODEL, at: Number.NaN });

/**
 * Record the model Claude Code reports for a session: SessionStart's `model`, "the active
 * model identifier", which it may omit (https://code.claude.com/docs/en/hooks#sessionstart-input).
 * An omitted or unusable one leaves any earlier record as it is. Local, bounded, and it never
 * throws: a session with no record has one source fewer (`holdModelFor`).
 */
export async function recordSessionModel(sessionId, model) {
	try {
		const id = modelId(model);
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (id === null || id === SYNTHETIC_MODEL || id === UNKNOWN_MODEL) return;
		const dir = await privateDir(SESSION_MODEL_DIR);
		if (!dir.ok) return;
		await writeAtomic(join(dir.dir, sanitize(sessionId)), id);
	} catch {
		// The next hold resolves without it.
	}
}

/**
 * The model recorded for a session (`recordSessionModel`), or null. Read only from a directory
 * that passes `privateDir`'s checks, as it is written: an id planted where others can write
 * would price a hold at a model of their choosing.
 */
async function sessionModel(sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return null;
	try {
		const dir = await privateDir(SESSION_MODEL_DIR, { create: false });
		if (!dir.ok) return null;
		const text = await readRegular(join(dir.dir, sanitize(sessionId)), READ_BOUND.small);
		const id = modelId(text);
		return id === UNKNOWN_MODEL ? null : id;
	} catch {
		return null;
	}
}

/**
 * Record a switch of the session's model: PostModelSwitch's `to_model`, "the model ID the switch
 * changes to", with when this hook saw it (https://code.claude.com/docs/en/hooks#postmodelswitch).
 * Claude Code runs it after every change of the session's model: one requested, an automatic
 * fallback, a plan-mode setting, a resume. Each run writes a record of its own, so two runs that
 * overlap never replace each other's (`lastSwitch` reads them together); records too old to matter
 * are then removed. An unusable `to_model` records nothing. Local, bounded, and it never throws.
 *
 * A record is evidence only once its write COMPLETED: it is written whole and renamed into place
 * (`writeAtomic`), and the run marks itself `.pending` first, removing the mark only after. A
 * write that fails leaves the switch unrecorded, and the previous record would then read as the
 * session's model: so a failed run leaves a `.failed` mark, or, when even that cannot be written
 * (a full disk), renames the records there are to `.failed` (a rename needs no space). With neither
 * (no record yet to rename), its `.pending` mark is kept as the evidence. `lastSwitch` reads any
 * mark as unreadable, `unknown`, until a later run's record completes and clears it, and reads a
 * directory with no record in it the same way. A run that leaves no evidence there at all (its
 * directory not made, or not even its `.pending` mark written) marks the SESSION instead
 * (`markSessionSwitchFailed`), which `lastSwitch` reads as unreadable too, on every path.
 */
export async function recordModelSwitch(sessionId, model) {
	const id = modelId(model);
	if (typeof sessionId !== "string" || sessionId === "") return;
	if (id === null || id === SYNTHETIC_MODEL || id === UNKNOWN_MODEL) return;
	let dir;
	try {
		dir = await privateDir(switchDir(sessionId));
	} catch {
		dir = { ok: false };
	}
	if (!dir.ok) {
		await markSessionSwitchFailed(sessionId);
		return;
	}
	const at = Date.now();
	const base = `${at}.${process.pid}.${randomBytes(6).toString("hex")}`;
	const pending = join(dir.dir, `${base}.pending`);
	let marked = false;
	try {
		await writeFile(pending, "", { flag: "wx", mode: 0o600 });
		marked = true;
		await writeAtomic(join(dir.dir, `${base}.json`), JSON.stringify({ model: id, at }));
	} catch {
		// A failure mark stands in for the `.pending` one, which would read as a live writer. With
		// none recorded (a full disk, no record to rename), the `.pending` mark is the only evidence
		// of the switch: kept, it reads `unknown` until a later run prunes it. Without even that,
		// the session is marked.
		if (await markSwitchFailed(dir.dir, base)) await unlink(pending).catch(() => {});
		else if (!marked) await markSessionSwitchFailed(sessionId);
		return;
	}
	// The record is complete. A mark already gone was cleared by a newer run, never a failure.
	await unlink(pending).catch(() => {});
	try {
		for (const other of await readdir(dir.dir)) {
			const recorded = Number.parseInt(other, 10);
			// Superseded: a record too old to overlap this one, a failure mark a run before this one
			// left, and a `.pending` mark of a run too old to be still writing (a run writes within its
			// hook's timeout, well inside the overlap window). A younger one is a live writer's: kept.
			const stale = other.endsWith(".json")
				? recorded < at - SWITCH_OVERLAP_MS
				: other.endsWith(".failed")
					? recorded < at
					: other.endsWith(".pending") && recorded < at - SWITCH_OVERLAP_MS;
			if (stale) await unlink(join(dir.dir, other)).catch(() => {});
		}
	} catch {
		// Pruning is housekeeping: the record stands.
	}
}

/**
 * A switch run that left no evidence in its own directory (a full disk): the session's state would
 * read as no switch, so a transcript response or SessionStart's record from before it (which may
 * name the cheaper model) would price the session's holds (`holdModelFor`). SessionStart's record
 * is renamed to the session's failure mark (a rename needs no space), else the mark is written,
 * and it is dated now (`utimes` needs no space either). `lastSwitch` reads it as unreadable until a
 * switch is recorded after that date. Nothing removes it: a run that removed a mark it found older
 * could remove one a later failing run had just re-dated, the only evidence of that switch. When
 * neither the rename nor the mark's write succeeds, SessionStart's record is removed, so the
 * session reads as having no model. With no record to rename and no room for the mark, nothing
 * records the switch. Never throws.
 */
async function markSessionSwitchFailed(sessionId) {
	try {
		const dir = await privateDir(SESSION_MODEL_DIR, { create: false });
		if (!dir.ok) return;
		const record = join(dir.dir, sanitize(sessionId));
		const mark = join(dir.dir, sessionSwitchFailed(sessionId));
		try {
			await rename(record, mark);
		} catch (error) {
			// No record to rename: the mark is written, or kept as an earlier run left it.
			await writeFile(mark, "", { flag: "wx", mode: 0o600 }).catch(() => {});
			// The rename itself can want space (the longer name may grow the directory). With no mark
			// standing, SessionStart's record is removed (an unlink needs none), so it prices nothing.
			const standing = await lstat(mark).then(
				() => true,
				() => false,
			);
			if (error?.code !== "ENOENT" && !standing) await unlink(record).catch(() => {});
		}
		const now = new Date();
		await utimes(mark, now, now).catch(() => {});
	} catch {
		// Nothing more can be done.
	}
}

/**
 * How much later than a session's mark (`markSessionSwitchFailed`) a switch must be recorded to
 * supersede it. A filesystem may store an mtime coarsely, rounded down (HFS+ to the second, FAT to
 * two), so the failure may have come up to this long after the date its mark reads: a record inside
 * that window may predate the failure, and the tie goes to the mark (fail dearest). Both sides are
 * the wall clock in epoch ms: a record's `at` is `Date.now()`, and the mark is dated `new Date()`.
 */
const MARK_RESOLUTION_MS = 2_000;

/**
 * When the session was last marked (`markSessionSwitchFailed`), in epoch ms; null when it never
 * was; `SWITCH_UNREADABLE` when that cannot be told, since then no switch state can be trusted.
 */
async function sessionSwitchMark(sessionId) {
	try {
		const dir = await privateDir(SESSION_MODEL_DIR, { create: false });
		if (!dir.ok) return dir.reason.includes("ENOENT") ? null : SWITCH_UNREADABLE;
		return (await lstat(join(dir.dir, sessionSwitchFailed(sessionId)))).mtimeMs;
	} catch (err) {
		return err?.code === "ENOENT" ? null : SWITCH_UNREADABLE;
	}
}

/**
 * A switch run that could not record its switch: leave state that reads `unknown`. True when a
 * failure mark was written or a record renamed to one, false when nothing was. Never throws.
 */
async function markSwitchFailed(dir, base) {
	try {
		await writeFile(join(dir, `${base}.failed`), "", { flag: "wx", mode: 0o600 });
		return true;
	} catch {
		// Not even an empty file could be written: rename what is there instead.
	}
	let marked = false;
	try {
		for (const other of await readdir(dir)) {
			if (other.endsWith(".json")) {
				try {
					await rename(join(dir, other), join(dir, `${other}.failed`));
					marked = true;
				} catch {
					// That record stays as it is; any other renamed still marks the failure.
				}
			}
		}
	} catch {
		// Nothing more can be done here: the caller keeps its `.pending` mark.
	}
	return marked;
}

/**
 * The session's latest switch (`recordModelSwitch`) as `{ models, at }`: `at` the newest record's
 * time, and `models` every model recorded within `SWITCH_OVERLAP_MS` of it, since records that
 * close may have landed out of order. One model means the session's model is known; more mean the
 * latest switch is ambiguous. Null when none is recorded, or `SWITCH_UNREADABLE` when one may be
 * but cannot be read (fail dearest): a session marked by a run that could record nothing
 * (`markSessionSwitchFailed`) with no switch recorded since, a directory that fails `privateDir`'s
 * checks for any reason but ENOENT, more than `MAX_SWITCH_RECORDS`, or a record that cannot be
 * read or does not parse. A record still being written (`.tmp`) is not yet one.
 */
async function lastSwitch(sessionId) {
	if (typeof sessionId !== "string" || sessionId === "") return null;
	const marked = await sessionSwitchMark(sessionId);
	if (marked === SWITCH_UNREADABLE) return marked;
	const read = await readSwitchDir(sessionId);
	// A switch the session's mark records, unless a switch recorded after it supersedes it.
	if (
		marked !== null &&
		(read === null || (typeof read === "object" && read.at < marked + MARK_RESOLUTION_MS))
	) {
		return SWITCH_UNREADABLE;
	}
	return read;
}

/** `lastSwitch`'s reading of the session's switch directory alone. */
async function readSwitchDir(sessionId) {
	const dir = await privateDir(switchDir(sessionId), { create: false });
	if (!dir.ok) return dir.reason.includes("ENOENT") ? null : SWITCH_UNREADABLE;
	// A record listed and then gone was removed by a newer run (`recordModelSwitch`), whose own
	// record the listing may have missed: never read as no switch, the directory is listed again.
	for (let attempt = 0; attempt < SWITCH_READ_ATTEMPTS; attempt += 1) {
		const read = await readSwitches(dir.dir);
		if (read !== RECORD_GONE) return read;
	}
	return SWITCH_UNREADABLE;
}

/** `readSwitches`' answer when a record it listed is gone before it is read. */
const RECORD_GONE = Symbol("record gone");

/** How many times `lastSwitch` lists a directory whose records keep going. */
const SWITCH_READ_ATTEMPTS = 3;

/** One listing of a session's switch records, as `lastSwitch` answers, or `RECORD_GONE`. */
async function readSwitches(dir) {
	let names;
	try {
		names = (await readdir(dir)).filter((name) => !name.endsWith(".tmp"));
		// A switch run in progress, or one whose write did not complete (`recordModelSwitch`): no
		// record can be trusted as current, so `unknown`.
		if (names.some((name) => name.endsWith(".pending") || name.endsWith(".failed"))) {
			return SWITCH_UNREADABLE;
		}
		// The directory is made only by a switch run, and a run whose record completes leaves it
		// there: empty, it is a run that could write nothing (a full disk) or one still starting.
		if (names.length === 0) return SWITCH_UNREADABLE;
	} catch {
		return SWITCH_UNREADABLE;
	}
	if (names.length > MAX_SWITCH_RECORDS) return SWITCH_UNREADABLE;
	const records = [];
	for (const name of names) {
		let text;
		try {
			text = await readRegular(join(dir, name), READ_BOUND.small);
		} catch (err) {
			return err?.code === "ENOENT" ? RECORD_GONE : SWITCH_UNREADABLE;
		}
		let record;
		try {
			record = JSON.parse(text);
		} catch {
			return SWITCH_UNREADABLE;
		}
		const id = modelId(record?.model);
		if (id === null || id === UNKNOWN_MODEL || !Number.isSafeInteger(record.at)) {
			return SWITCH_UNREADABLE;
		}
		records.push({ model: id, at: record.at });
	}
	if (records.length === 0) return null;
	const at = Math.max(...records.map((record) => record.at));
	const models = new Set(
		records.filter((record) => record.at >= at - SWITCH_OVERLAP_MS).map((record) => record.model),
	);
	return { models, at };
}

/**
 * A transcript line's response, as `{ model, at }`: its model id, `unknown` when unusable, and its
 * `timestamp` in epoch ms (NaN when it has none); or undefined when it is no response. A complete
 * line that holds the `"usage"` key but does not parse is `unknown`, never passed over for an older
 * response: that key cannot occur inside escaped JSON text, so such a line is a corrupt response.
 * (A line still being written never gets here: `newestTranscriptModel`.)
 */
function responseModelOf(line) {
	if (!line.includes(USAGE_FIELD)) return undefined;
	let entry;
	try {
		entry = JSON.parse(line.toString("utf-8"));
	} catch {
		return { model: UNKNOWN_MODEL, at: Number.NaN };
	}
	if (!isObject(entry?.message?.usage)) return undefined;
	const id = modelId(entry.message.model);
	// The `<synthetic>` placeholder is no response of any model.
	if (id === SYNTHETIC_MODEL) return undefined;
	return { model: id ?? UNKNOWN_MODEL, at: Date.parse(entry.timestamp) };
}

/**
 * The NEWEST response in a transcript (`responseModelOf`'s `{ model, at }`), scanned BACKWARD from
 * its end in `READ_CHUNK_BYTES` chunks, so a response line of any size the ingest accepts is read
 * whole:
 * - the newest complete response line, its model `unknown` when it names no usable one (never an
 *   older response's, which may be cheaper);
 * - `UNINSPECTABLE`, an `unknown` model, when the transcript cannot be inspected: unreadable for any
 *   reason but ENOENT, a final line its newline has not yet ended (still being written, whatever it
 *   holds), a line over `MAX_LINE_BYTES`, or `MAX_READ_BYTES` scanned without reaching its start;
 * - `NO_RESPONSE` only after a read back to its first byte found no response;
 * - `TRANSCRIPT_MISSING` when it does not exist (ENOENT).
 * Nothing here is posted.
 */
async function newestTranscriptModel(path) {
	let handle;
	try {
		({ handle } = await openRegular(path));
	} catch (err) {
		return err?.code === "ENOENT" ? TRANSCRIPT_MISSING : UNINSPECTABLE;
	}
	try {
		const { size } = await handle.stat();
		let end = size;
		// The bytes before the first newline seen so far: a line whose start lies further back.
		let carry = Buffer.alloc(0);
		while (end > 0) {
			if (size - end >= MAX_READ_BYTES) return UNINSPECTABLE;
			const start = Math.max(0, end - READ_CHUNK_BYTES);
			const chunk = Buffer.alloc(end - start);
			let read = 0;
			while (read < chunk.length) {
				const { bytesRead } = await handle.read(chunk, read, chunk.length - read, start + read);
				if (bytesRead === 0) return UNINSPECTABLE;
				read += bytesRead;
			}
			// Only a line its newline has ended is evidence. A final one without it is still being
			// written (Claude Code appends asynchronously), whatever it holds so far, parsed or not and
			// with or without its `"usage"` key: the response it will be cannot be told yet.
			if (end === size && chunk[chunk.length - 1] !== 0x0a) return UNINSPECTABLE;
			const buffer = carry.length === 0 ? chunk : Buffer.concat([chunk, carry]);
			// Newest first: every line after a newline is whole.
			let stop = buffer.length;
			let newline = stop > 0 ? buffer.lastIndexOf(0x0a, stop - 1) : -1;
			while (newline !== -1) {
				const found = responseModelOf(buffer.subarray(newline + 1, stop));
				if (found !== undefined) return found;
				stop = newline;
				newline = stop > 0 ? buffer.lastIndexOf(0x0a, stop - 1) : -1;
			}
			carry = buffer.subarray(0, stop);
			if (carry.length > MAX_LINE_BYTES) return UNINSPECTABLE;
			end = start;
		}
		// At its first byte: the carry is the transcript's first line.
		return responseModelOf(carry) ?? NO_RESPONSE;
	} catch {
		return UNINSPECTABLE;
	} finally {
		await handle.close().catch(() => {});
	}
}

/** The marker that a hold of this agent has read a response from its transcript (`holdModelFor`). */
const seenName = (sessionId, agentId) => `${sanitize(sessionId)}__${agentId}.seen`;

/** Record, once, that a hold of this agent read a response from its transcript. Never throws. */
async function markSeen(sessionId, agentId) {
	try {
		const dir = await privateDir(SESSION_MODEL_DIR);
		if (!dir.ok) return;
		await writeFile(join(dir.dir, seenName(sessionId, agentId)), "", { flag: "wx", mode: 0o600 });
	} catch {
		// Recorded already (EEXIST), or not now: the cursor is the other record of it.
	}
}

/** Whether `markSeen` recorded this agent; true when that cannot be told (fail dearest). */
async function seenBefore(sessionId, agentId) {
	const dir = await privateDir(SESSION_MODEL_DIR, { create: false });
	if (!dir.ok) return !dir.reason.includes("ENOENT");
	try {
		await lstat(join(dir.dir, seenName(sessionId, agentId)));
		return true;
	} catch (err) {
		return err?.code !== "ENOENT";
	}
}

/**
 * The model a hold is authorized at when no transcript window names one: every estimate hold,
 * a transcript hold with no window, and PostToolUse's replacement of an expired hold. Never a
 * configured or built-in default, which priced an Opus session's holds at a cheaper model's
 * rate, and never a model cheaper than the one the session might be using NOW:
 *  1. the newest response in the agent's transcript (`newestTranscriptModel`): only the file is
 *     always current (a cursor lags it while another hook holds the agent's lock, or when a read
 *     stopped before the end). In estimate mode too (`UT_CC_USAGE=estimate`, or an agent that
 *     settles at the estimate): only that response's model id is read, never its usage, which is
 *     still estimated. A newest response with no usable model, or a transcript that cannot be
 *     inspected, is `unknown`. The file may LAG: Claude Code writes it asynchronously, so it "may
 *     not yet include the current turn's most recent messages when a hook fires"
 *     (https://code.claude.com/docs/en/hooks#common-input-fields). So when the session's latest
 *     model switch (`recordModelSwitch`) names another model than that response, or is ambiguous
 *     (two hook runs that overlapped name different models), and the response is not dated after
 *     the switch (or bears no date), the response may predate it: `unknown`,
 *     never the cheaper of the two, and never the switch's model either, since a one-turn
 *     fallback model can serve a turn without a switch. A switch record that cannot be read is
 *     `unknown` too. It counts for every agent of the session: an automatic fallback changes the
 *     session's model;
 *  2. with no response to read (the transcript is missing, holds none, or no path names it), the
 *     model of the session's latest switch (`unknown` when it is ambiguous), else the one Claude
 *     Code reported for the session at
 *     SessionStart (`recordSessionModel`), for the MAIN agent only: it is the session's model,
 *     and a subagent may run a dearer one (Claude Code's
 *     SubagentStart input names no model, https://code.claude.com/docs/en/hooks#subagentstart-input,
 *     and the Agent tool's `resolvedModel` arrives only once the subagent has finished). And ONLY
 *     while it is provably current: before this agent has read anything (its cursor has read no
 *     byte and names no model, and no hold of it has read a response, `markSeen`). After that a
 *     switch may have happened since, so the transcript gone, or never named, is `unknown`;
 *  3. `unknown`: the server prices an id it does not know at the dearest rate it publishes (core
 *     pricing.ts `FALLBACK_RATE`) and marks the receipt `rateSource: "fallback"`.
 * `readBefore` is whether this agent's cursor has read a byte; `lastModel`, the model it last
 * read. Returns `{ model, source }`, `source` being `transcript`, `session` or `unknown`: what the
 * hold's `params.modelSource` says. Never throws.
 */
export async function holdModelFor({ sessionId, agentId, input, lastModel, readBefore = false }) {
	const unknown = { model: UNKNOWN_MODEL, source: "unknown" };
	if (!isAgentId(agentId)) return unknown;
	const path = transcriptPathFor(input ?? {}, agentId);
	const switched = await lastSwitch(sessionId);
	if (path !== undefined) {
		const newest = await newestTranscriptModel(path);
		if (typeof newest === "object") {
			await markSeen(sessionId, agentId);
			if (newest.model === UNKNOWN_MODEL || switched === SWITCH_UNREADABLE) return unknown;
			// NaN (no date) is never after the switch. Before it, only the one model the session
			// switched to is taken: another model, or an ambiguous switch, is `unknown`.
			const current = switched?.models.size === 1 && switched.models.has(newest.model);
			if (switched !== null && !(newest.at > switched.at) && !current) return unknown;
			return { model: newest.model, source: "transcript" };
		}
	}
	const read =
		readBefore === true || modelId(lastModel) !== null || (await seenBefore(sessionId, agentId));
	if (read || agentId !== "main" || switched === SWITCH_UNREADABLE) return unknown;
	if (switched !== null) {
		return switched.models.size === 1
			? { model: [...switched.models][0], source: "session" }
			: unknown;
	}
	const reported = await sessionModel(sessionId);
	if (reported !== null) return { model: reported, source: "session" };
	return unknown;
}

/**
 * Why an agent's estimate mode is recorded, or null when it is not. A marker that
 * cannot be read throws: an agent that may be in estimate mode posts nothing.
 */
async function estimateMarker(path) {
	try {
		const text = await readRegular(path, READ_BOUND.small);
		return text === "" ? "estimate mode" : text;
	} catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
}

/**
 * Make an agent's estimate mode DURABLE — a marker outside its cursor, so losing
 * the cursor cannot undo it — BEFORE any of its holds settles at the estimate: a
 * period settled at an estimate must never have its real usage posted as well.
 * From then on `openAgent` turns the agent away from every post path. It is
 * recorded while holding the agent's lock, as every post is made, so no hook posts
 * while it is being recorded — except to back-fill a cursor that already records
 * estimate mode, whose agent posts nothing anyway. A marker that cannot be written
 * leaves the agent `unavailable`: the hold is given back, never settled at the
 * estimate.
 */
async function stickToEstimate(where, reason, announce) {
	const unrecorded = (code) => ({
		kind: "unavailable",
		reason: `${reason}, and estimate mode could not be recorded (${code})`,
	});
	try {
		await mkdir(dirname(where.estimatePath), { recursive: true, mode: 0o700 });
		await writeFile(where.estimatePath, reason, { flag: "wx", mode: 0o600 });
	} catch (err) {
		if (err?.code !== "EEXIST") return unrecorded(err?.code ?? errText(err));
		// Recorded already, by a hook that got here first — if it reads back.
		const recorded = await estimateMarker(where.estimatePath).catch(() => null);
		return recorded === null ? unrecorded("EEXIST") : { kind: "estimate", reason: recorded };
	}
	return { kind: "estimate", reason, becameSticky: announce };
}

/** Why an agent's hold settles at the estimate, for PostToolUse's note; null when unknown. */
export async function estimateReasonFor({ sessionId, agentId, input }) {
	if (usageMode() === "estimate") return howToSet("usage", "estimate");
	if (!isAgentId(agentId)) return "agent id is not safe in a path";
	const marker = join(
		stateRoot(),
		"transcripts",
		ESTIMATE_DIR,
		`${sanitize(sessionId)}__${agentId}`,
	);
	const recorded = await estimateMarker(marker).catch(() => null);
	if (recorded !== null) return recorded;
	return transcriptPathFor(input, agentId) === undefined ? "no transcript path" : null;
}

/**
 * Whether this agent's usage is settled at the ESTIMATE, read without the agent's lock and
 * without writing anything (the breaker's skip, pre-tool-use.mjs, must touch no state):
 * UT_CC_USAGE=estimate (or the config file's), an agent id unsafe in a path, no transcript
 * path, or a recorded estimate mode, the agent's own or, for a fork (or a subagent of no
 * stated type) with nothing of its transcript read yet (`readsUnderWay`), another agent's
 * of its session (`inheritedEstimate`). A marker directory
 * that cannot be read answers yes: an
 * answer this cannot give is never "no".
 */
export async function settlesAtEstimate({ sessionId, agentId, input }) {
	if (usageMode() === "estimate" || !isAgentId(agentId)) return true;
	if (transcriptPathFor(input, agentId) === undefined) return true;
	const own = `${sanitize(sessionId)}__${agentId}`;
	let names;
	try {
		names = await readdir(join(stateRoot(), "transcripts", ESTIMATE_DIR));
	} catch (err) {
		return err?.code !== "ENOENT";
	}
	if (names.includes(own)) return true;
	const prefix = `${sanitize(sessionId)}__`;
	if (agentId === "main" || !names.some((name) => name !== own && name.startsWith(prefix))) {
		return false;
	}
	if (await readsUnderWay(join(stateRoot(), "transcripts", `${own}.json`))) return false;
	return mayCopyAncestor(transcriptPathFor(input, agentId), hintFor(input, agentId));
}

/**
 * Open an agent's transcript state: lock, cursor, journal reconcile, then an
 * incremental read. Returns one of:
 *  - `{ kind: "estimate", reason }`: the agent's usage is settled at the
 *    estimate, and nothing of its transcript is ever posted: see `locate`, or its
 *    recorded estimate mode (`stickToEstimate`: UT_CC_USAGE=estimate, its
 *    transcript could not be read, a hook that `mayEstimate` named none, or one it
 *    inherited, `inheritedEstimate`);
 *  - `{ kind: "unavailable", reason }`: its transcript state cannot be used NOW
 *    (the state dir, a corrupt cursor, an error). Nothing is posted, and nothing
 *    may be settled at the estimate either: the transcript still holds that
 *    usage, and the first settle point that can use the state posts it;
 *  - `{ kind: "busy", lastModel }`, or `{ kind: "ready", ... }` holding the lock.
 * `hook` names the hook, for a watch record; `lastChance`: no later settle point of this agent
 * reads its transcript (its SubagentStop, or SessionEnd), so a transcript still missing there
 * is the agent's settled state (`notWrittenYet`).
 */
async function openAgent({
	sessionId,
	agentId,
	input,
	hook,
	waitMs = 0,
	mayEstimate = false,
	lastChance = false,
}) {
	const where = await locate({ sessionId, agentId, input, mayEstimate });
	if (!where.ok) {
		return { kind: where.unavailable ? "unavailable" : "estimate", reason: where.reason };
	}
	let recorded;
	try {
		recorded = await estimateMarker(where.estimatePath);
	} catch (err) {
		return { kind: "unavailable", reason: `estimate marker unreadable (${err?.code ?? "error"})` };
	}
	if (recorded !== null) {
		await noteLateTranscript({ where, sessionId, agentId, recorded, hook });
		return { kind: "estimate", reason: recorded };
	}
	await rememberAgentType(where, hintFor(input, agentId));
	let inherited;
	try {
		inherited = await inheritedEstimate(where, agentId, hintFor(input, agentId));
	} catch (err) {
		return { kind: "unavailable", reason: `estimate markers unreadable (${err?.code ?? "error"})` };
	}
	const { cursorPath, transcriptPath } = where;
	// Nothing of this agent is read now (UT_CC_USAGE=estimate, no transcript path),
	// or its session's estimate mode is its own (`inheritedEstimate`), and a hold
	// may settle at the estimate: recorded first, so no later hook posts the same
	// usage for real. An agent whose reads are under way inherits nothing
	// (`readsUnderWay`): it goes on reading, holding the lock taken here.
	let release = null;
	if (transcriptPath === undefined || inherited !== null) {
		const reason = inherited ?? where.unread;
		const held = await acquireLock(cursorPath, { waitMs: Math.max(waitMs, NO_PATH_LOCK_WAIT_MS) });
		if (held === null) {
			return { kind: "unavailable", reason: `${reason}, and another hook holds the agent's lock` };
		}
		if (transcriptPath !== undefined && (await readsUnderWay(cursorPath))) {
			release = held;
		} else {
			try {
				if (inherited !== null) {
					await noteNoTranscriptAgent({ where, sessionId, agentId, input, hook });
				}
				// UT_CC_USAGE=estimate (or the config file's) is the user's own setting: nothing to announce.
				return await stickToEstimate(where, reason, reason !== howToSet("usage", "estimate"));
			} finally {
				await held();
			}
		}
	}
	release ??= await acquireLock(cursorPath, { waitMs });
	if (release === null) {
		const peek = await readCursor(cursorPath);
		if (!peek.ok) return { kind: "unavailable", reason: peek.reason };
		if (peek.cursor.estimateMode) {
			// A cursor from before the marker: record it now.
			return stickToEstimate(where, peek.cursor.estimateReason ?? "transcript unreadable", false);
		}
		return {
			kind: "busy",
			lastModel: peek.cursor.lastModel,
			readBefore: peek.cursor.byteOffset > 0,
			transcriptPath,
		};
	}
	try {
		// Again under the lock: a hook that recorded estimate mode since the check
		// above did so holding it (`stickToEstimate`), so it is done.
		const marked = await estimateMarker(where.estimatePath);
		if (marked !== null) {
			await release();
			return { kind: "estimate", reason: marked };
		}
		const read = await readCursor(cursorPath);
		// An agent whose reads are under way inherits nothing (`underWay`); one whose
		// cursor cannot be read still does.
		if (!underWay(read)) {
			const inheritedNow = await inheritedEstimate(where, agentId, hintFor(input, agentId));
			if (inheritedNow !== null) {
				const sticky = await stickToEstimate(where, inheritedNow, true);
				await release();
				return sticky;
			}
		}
		if (!read.ok) {
			// Post nothing, and leave the cursor exactly as it is.
			await release();
			return { kind: "unavailable", reason: read.reason };
		}
		const { cursor } = read;
		if (cursor.estimateMode) {
			await release();
			return stickToEstimate(where, cursor.estimateReason ?? "transcript unreadable", false);
		}
		const { live, finished, inFlight } = await reconcile(cursor, sessionId, agentId);
		const ingested = await ingest(cursor, transcriptPath, where.since);
		if (!ingested.ok && notWrittenYet(ingested, agentId, cursor, lastChance)) {
			// A subagent's first hooks can run before Claude Code creates its transcript: nothing is
			// recorded yet, so the transcript, once it exists, is still read. A hold made now is an
			// estimate hold that its PostToolUse rules on (`resolveAwaitingHold`), from the call's
			// own response and its claim: given back if a post took it, else settled at the estimate,
			// so no call goes uncharged, or is charged twice, for a transcript not written yet.
			await noteNoTranscriptAgent({ where, sessionId, agentId, input, hook });
			await writeCursor(cursorPath, cursor);
			await removeFiles(finished);
			await release();
			return {
				kind: "unavailable",
				awaitingTranscript: true,
				reason: `${ingested.reason}: not written yet`,
			};
		}
		if (!ingested.ok) {
			const sticky = await stickToEstimate(where, ingested.reason, true);
			if (sticky.kind === "estimate") {
				cursor.estimateMode = true;
				cursor.estimateReason = ingested.reason;
				await writeCursor(cursorPath, cursor);
				await removeFiles(finished);
			}
			await release();
			return sticky;
		}
		await recordPreMetering(cursor, sessionId, agentId, ingested);
		if (ingested.badLines > 0) {
			say(`usertrust: skipped ${ingested.badLines} unparseable transcript line(s)`);
		}
		if (ingested.longLines > 0) {
			say(
				`usertrust: skipped ${ingested.longLines} transcript line(s) over ${MAX_LINE_BYTES >> 20} MiB, unread`,
			);
		}
		return {
			kind: "ready",
			cursor,
			live,
			inFlight,
			transcriptPath,
			claimsDir: where.claimsDir,
			owner: `${sanitize(sessionId)}/${agentId}`,
			release,
			async save() {
				await writeCursor(cursorPath, cursor);
				await removeFiles(finished);
			},
		};
	} catch (err) {
		await release();
		return { kind: "unavailable", reason: `transcript state unavailable (${errText(err)})` };
	}
}

/**
 * Whether a failed first read is a SUBAGENT's transcript not written yet: missing (ENOENT)
 * before any of it was read, at a hook a later settle point of the agent follows. Claude Code
 * can run a subagent's first hooks before it creates the transcript, and settling such an agent
 * at the estimate for good settled what its transcript would hold at a tool-I/O estimate. Still
 * missing at the call's PostToolUse (`resolveAwaitingHold`), or at its last chance
 * (`lastChance`: SubagentStop, SessionEnd), the estimate is the agent's only record: it sticks.
 * The parent's, a transcript read before, and any other failure stick at once, as before.
 */
function notWrittenYet(ingested, agentId, cursor, lastChance) {
	return ingested.code === "ENOENT" && agentId !== "main" && cursor.byteOffset === 0 && !lastChance;
}

/**
 * The once-per-agent watch record (lib.mjs `NO_TRANSCRIPT_AGENT`) of a subagent id that no
 * type is stated for (no meta file, no hook `agent_type`) and whose transcript does not exist:
 * the hook and tool it arrived with, never content. An agent with a stated type writes none
 * (its transcript is merely late). Once: a marker beside the estimate markers
 * (<state>/transcripts/no-transcript/<session>__<agent>), made before the record and removed
 * if the record could not be written. Best-effort evidence: it never throws.
 */
async function noteNoTranscriptAgent({ where, sessionId, agentId, input, hook }) {
	const { transcriptPath } = where;
	if (agentId === "main" || transcriptPath === undefined) return;
	try {
		if ((await statedAgentType(transcriptPath, hintFor(input, agentId))) !== null) return;
		const missing = await stat(transcriptPath).then(
			() => false,
			(err) => err?.code === "ENOENT",
		);
		if (!missing) return;
		const marker = join(
			dirname(dirname(where.estimatePath)),
			NO_TRANSCRIPT_DIR,
			basename(where.estimatePath),
		);
		await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
		await writeFile(marker, "", { flag: "wx", mode: 0o600 });
		const written = await recordWatchEvent({
			kind: NO_TRANSCRIPT_AGENT,
			mode: guardMode(),
			session: sessionId,
			agent: agentId,
			hook: typeof hook === "string" ? hook : "unknown",
			tool: typeof input?.tool_name === "string" ? input.tool_name.slice(0, 128) : null,
			reason:
				"a subagent id with no stated agent type and no transcript; none of its usage can be read",
			started: null,
		});
		if (!written) await unlink(marker).catch(() => {});
	} catch {
		// EEXIST: recorded already. Anything else: not this time.
	}
}

/**
 * PostToolUse's ruling on a hold PreToolUse made while the subagent's transcript was not written
 * yet (the hold's `awaitingTranscript`, `notWrittenYet`). It is ruled only from what is read now,
 * under the agent's lock, so no read of the transcript runs between the check and the ruling, and
 * never from what a later read is expected to do. The call's own response is the assistant entry
 * that holds the call's `tool_use` block (`responseOfCall`). In this order:
 *  - the response is in the transcript, and nothing of the transcript was read yet (cursor at
 *    0): this hold races every post for its message's CLAIM, in the claims dir every window and
 *    remainder posts through (`selectOwn`). Claimed by this hold (now, or by a run of it that
 *    died before its settle), it settles at the estimate (`estimate`), and no post can take the
 *    message after (a claim that exists is never posted again, and is never removed, so a failed
 *    estimate settle cannot let it be posted either).
 *  - the response is in the transcript, and some of it was read: the claim is only looked up
 *    (`claimOn`), never made. A hold of another call of the same response may be counting on the
 *    agent's reads to post it, so an unclaimed response is left to them: `unknown`, one gap.
 *  - either way, a claim held for an estimate (this hold's, or another call's of the same
 *    response: a response can make several calls) settles this call at its OWN estimate. An
 *    estimate prices one call's tool input and output, never the response, while a post of the
 *    response charges all of its calls, so a response is charged per call or posted whole, never
 *    split: one response with two calls is charged two estimates, as in estimate mode. The agent
 *    is recorded at the estimate first (`CLAIMED_CALL_TRANSCRIPT`), so every later call of it,
 *    the response's other calls included, settles at its own estimate too, and its transcript is
 *    never read after (`noteLateTranscript`). Claimed by the agent's own reads AND a settle of it
 *    the server confirmed (the cursor's `posted`, or a finished hold not brought into it yet), the
 *    response, every call of it, is charged there, so the hold is given back (`transcript`,
 *    released as `unused`). Any other claim is `unknown`: a read claims a message before it posts
 *    it, and a claim of another agent's is not read under this lock.
 *  - the response is not there (or the host named no call), and nothing of the transcript was
 *    read yet (cursor at 0): nothing of it was posted, so the hold settles at the estimate. The
 *    agent's estimate mode is recorded first (its own marker, a sibling's it inherits, a missing
 *    transcript's, or `UNSEEN_CALL_TRANSCRIPT`), so its transcript is never read after: a late
 *    one's lines are skipped, and a gap names them (`noteLateTranscript`).
 *  - `unknown`, for everything else: the response is not there, but some of the transcript was
 *    read (any of the response could have been posted from a part read before), or the lock,
 *    the state, or the transcript could not be read whole. The hold is given back as a call that
 *    ran uncharged, one gap that names the call. Never the estimate: a later post could charge
 *    the same response again.
 */
export async function resolveAwaitingHold({ sessionId, agentId, input, waitMs = 0 }) {
	// Whatever the usage setting says now: a hold made while it read transcripts may be settled
	// at the estimate only once its response is claimed, or a setting switched back would let a
	// later read post that response too.
	const where = await locate({ sessionId, agentId, input, mayEstimate: true, anySetting: true });
	if (!where.ok || where.transcriptPath === undefined) {
		return { kind: "unknown", reason: where.reason ?? "no transcript path" };
	}
	const release = await acquireLock(where.cursorPath, { waitMs });
	if (release === null) return { kind: "unknown", reason: "another hook holds the agent's lock" };
	try {
		const read = await readCursor(where.cursorPath);
		if (!read.ok) return { kind: "unknown", reason: read.reason };
		const toolUseId = callIdOf(input);
		const response =
			toolUseId === null
				? await transcriptPresence(where.transcriptPath)
				: await responseOfCall(where.transcriptPath, agentId, toolUseId);
		if (response.kind === "unknown") return response;
		if (response.kind === "found") {
			const window = `${sanitize(sessionId)}/${agentId}`;
			const mine = `${window} ${ESTIMATED_CALL} ${toolUseId}`;
			// Once the agent's reads are under way, a hold of another call of the same response may
			// be counting on them to post it: the response is claimed for no estimate then.
			const reading = read.cursor.byteOffset > 0;
			const claim = reading
				? await claimOn(where.claimsDir, response.id)
				: await claimHolder(where.claimsDir, response.id, mine);
			if (claim.holder === null) {
				return {
					kind: "unknown",
					reason:
						reading && claim.code === "ENOENT"
							? "its response is not posted yet, and the agent's reads, which post it, are under way"
							: `its response could not be claimed (${claim.code})`,
				};
			}
			// Claimed now, or by this same hold before a hook died ahead of its settle, or by another
			// call of the same response for ITS estimate: the response is never posted from the
			// transcript. An estimate prices one call's own tool input and output, never the
			// response, so every call of it is charged its own estimate, and so is every later call
			// of the agent, which is recorded at the estimate first: a response is never split
			// between a post and an estimate.
			if (
				claim.created ||
				claim.holder === mine ||
				claim.holder.startsWith(`${window} ${ESTIMATED_CALL} `)
			) {
				const sticky = await stickToEstimate(where, CLAIMED_CALL_TRANSCRIPT, true);
				if (sticky.kind !== "estimate") return { kind: "unknown", reason: sticky.reason };
				await noteLateTranscript({
					where,
					sessionId,
					agentId,
					recorded: sticky.reason,
					hook: "PostToolUse",
				});
				return {
					kind: "estimate",
					reason: `the call's response is claimed for ${claim.holder === mine ? "this" : "another call's"} estimate, and never posted from the transcript; the agent settles at the estimate from now on`,
				};
			}
			// The agent's own window claims a message BEFORE posting it, so its claim alone proves
			// nothing: only a settle of it the server confirmed does, in the cursor's `posted` or a
			// finished hold not brought into it yet. `accounted` is not proof: it also holds ids that
			// may have posted and ids written off. Any other holder's state is not read under this lock.
			if (
				claim.holder === window &&
				(read.cursor.posted.has(response.id) ||
					(await settledInJournal(sessionId, agentId, response.id)))
			) {
				return { kind: "transcript" };
			}
			return {
				kind: "unknown",
				reason:
					claim.holder === window
						? "its response is claimed by the agent's own reads, and no settle of it is confirmed"
						: "its response is claimed by another agent's reads",
			};
		}
		if (read.cursor.byteOffset > 0) {
			return {
				kind: "unknown",
				reason:
					toolUseId === null
						? "the host named no call, and some of the transcript was read"
						: "its response is not in the transcript, and some of the transcript was read",
			};
		}
		const marked = await estimateMarker(where.estimatePath);
		if (marked !== null) return { kind: "estimate", reason: marked };
		const missing = response.kind === "missing";
		const reason =
			(await inheritedEstimate(where, agentId, hintFor(input, agentId))) ??
			(missing ? MISSING_TRANSCRIPT : UNSEEN_CALL_TRANSCRIPT);
		const sticky = await stickToEstimate(where, reason, true);
		if (sticky.kind !== "estimate") return { kind: "unknown", reason: sticky.reason };
		if (reason === UNSEEN_CALL_TRANSCRIPT) {
			await noteLateTranscript({
				where,
				sessionId,
				agentId,
				recorded: reason,
				hook: "PostToolUse",
			});
		}
		return sticky;
	} catch (err) {
		return { kind: "unknown", reason: `transcript state unreadable (${err?.code ?? "error"})` };
	} finally {
		await release();
	}
}

/** Whether a finished hold of the agent, not yet brought into its cursor, confirms a settle that posted `id`. */
async function settledInJournal(sessionId, agentId, id) {
	for (const record of await holdJournal(sessionId, agentId)) {
		if (record.kind === "done" && record.outcome === "settled" && record.ids.includes(id))
			return true;
	}
	return false;
}

/** The hook's `tool_use_id`, when it is one a claim may carry; else null. */
function callIdOf(input) {
	const id = input?.tool_use_id;
	return typeof id === "string" && id !== "" && id.length <= MAX_ID_CHARS ? id : null;
}

/** Whether the transcript exists, for a call the host named no id for: `missing`, `absent`, or `unknown`. */
async function transcriptPresence(transcriptPath) {
	try {
		await stat(transcriptPath);
		return { kind: "absent" };
	} catch (err) {
		return err?.code === "ENOENT"
			? { kind: "missing" }
			: { kind: "unknown", reason: `transcript unreadable (${err?.code ?? "error"})` };
	}
}

/**
 * The call's own response in the agent's transcript, read WHOLE: `{ kind: "found", id }`, the
 * message id of the assistant entry of this agent that holds the call's `tool_use` block;
 * `missing` (no transcript); `absent` (every line was read, and none holds it); or `unknown`, when
 * the answer cannot be told: a transcript over MAX_READ_BYTES, one that shrank or failed while it
 * was read, a line over MAX_LINE_BYTES, an unparseable line or an unfinished last line that
 * names the call, or a response with no usable id. Entries a fork copied from its ancestor hold
 * the ancestor's calls, never this one: a tool_use id names one call.
 */
async function responseOfCall(transcriptPath, agentId, toolUseId) {
	let handle;
	try {
		({ handle } = await openRegular(transcriptPath));
	} catch (err) {
		return err?.code === "ENOENT"
			? { kind: "missing" }
			: { kind: "unknown", reason: `transcript unreadable (${err?.code ?? "error"})` };
	}
	try {
		const { size } = await handle.stat();
		if (size > MAX_READ_BYTES) {
			return {
				kind: "unknown",
				reason: `transcript over ${MAX_READ_BYTES >> 20} MiB, not read for the call`,
			};
		}
		const needle = Buffer.from(JSON.stringify(toolUseId));
		const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, size));
		let carry = Buffer.alloc(0);
		let position = 0;
		while (position < size) {
			const want = Math.min(chunk.length, size - position);
			const { bytesRead } = await handle.read(chunk, 0, want, position);
			if (bytesRead === 0) {
				return { kind: "unknown", reason: "transcript shrank while it was read for the call" };
			}
			position += bytesRead;
			const data =
				carry.length === 0
					? chunk.subarray(0, bytesRead)
					: Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
			let from = 0;
			for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, from)) {
				const found = callInLine(data.subarray(from, end), agentId, toolUseId, needle);
				if (found !== null) return found;
				from = end + 1;
			}
			carry = Buffer.from(data.subarray(from));
			if (carry.length > MAX_LINE_BYTES) {
				return {
					kind: "unknown",
					reason: `a transcript line over ${MAX_LINE_BYTES >> 20} MiB, not read for the call`,
				};
			}
		}
		if (carry.includes(needle)) {
			return { kind: "unknown", reason: "the call's transcript entry is still being written" };
		}
		return { kind: "absent" };
	} catch (err) {
		return { kind: "unknown", reason: `transcript unreadable (${err?.code ?? "error"})` };
	} finally {
		await handle.close().catch(() => {});
	}
}

/** One transcript line's answer for `responseOfCall`: found, unknown, or null (not this call's). */
function callInLine(line, agentId, toolUseId, needle) {
	if (!line.includes(needle)) return null;
	let entry;
	try {
		entry = JSON.parse(line.toString("utf-8"));
	} catch {
		return { kind: "unknown", reason: "a transcript line that names the call is not JSON" };
	}
	const message = entry?.message;
	if (entry?.type !== "assistant" || entry?.agentId !== agentId) return null;
	if (!Array.isArray(message?.content)) return null;
	if (!message.content.some((block) => block?.type === "tool_use" && block.id === toolUseId)) {
		return null;
	}
	const id = message.id;
	if (typeof id !== "string" || id === "" || id.length > MAX_ID_CHARS) {
		return { kind: "unknown", reason: "the call's response has no usable message id" };
	}
	return { kind: "found", id };
}

/**
 * The once-per-agent gap record of an agent recorded at the estimate because its transcript did
 * not exist (`MISSING_TRANSCRIPT`), did not hold a call that waited for it
 * (`UNSEEN_CALL_TRANSCRIPT`), or held a response a call that waited for it claimed for its
 * estimate (`CLAIMED_CALL_TRANSCRIPT`), whose transcript exists now. Its lines are never posted: the
 * calls it covers were charged at the estimate, and posting them would charge them twice. So
 * what they hold reaches the ledger only as that estimate, which this record says. Once: a
 * marker under <state>/transcripts/late-transcript/, removed if the record could not be written.
 * Never throws.
 */
async function noteLateTranscript({ where, sessionId, agentId, recorded, hook }) {
	if (
		recorded !== MISSING_TRANSCRIPT &&
		recorded !== UNSEEN_CALL_TRANSCRIPT &&
		recorded !== CLAIMED_CALL_TRANSCRIPT
	) {
		return;
	}
	if (where.transcriptPath === undefined) return;
	try {
		await stat(where.transcriptPath);
		const marker = join(
			dirname(dirname(where.estimatePath)),
			LATE_TRANSCRIPT_DIR,
			basename(where.estimatePath),
		);
		await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
		await writeFile(marker, "", { flag: "wx", mode: 0o600 });
		const written = await recordWatchEvent({
			kind: "gap",
			mode: guardMode(),
			phase: "late-transcript",
			session: sessionId,
			agent: agentId,
			hook: typeof hook === "string" ? hook : "unknown",
			reason:
				recorded === MISSING_TRANSCRIPT
					? "its transcript appeared after the agent was settled at the estimate; its lines are not posted, so nothing is charged twice"
					: recorded === UNSEEN_CALL_TRANSCRIPT
						? "its transcript did not hold a call that waited for it, so the agent was settled at the estimate; its lines are not posted, so nothing is charged twice"
						: "a call that waited for its transcript was charged at the estimate, so the agent was settled at the estimate; its lines are not posted, so nothing is charged twice",
			started: null,
		});
		if (!written) await unlink(marker).catch(() => {});
	} catch {
		// ENOENT: still missing. EEXIST: recorded already. Anything else: not this time.
	}
}

/**
 * Apply journalled hold outcomes to one agent's cursor, if its lock is free soon, and
 * return the hold files this reconcile finished and removed (none when it could not
 * run). PreToolUse runs it before it decides what a `.settling` record of the same
 * tool call still blocks: the journal decides a stale one (`STALE_SETTLING_MS`) and
 * removes its file. Under the agent's lock, only one reconcile can remove a given
 * file, so the hook whose reconcile removed it is the one that may reserve afresh.
 */
export async function reconcileAgent(sessionId, agentId) {
	const where = await cursorLocation(sessionId, agentId);
	if (!where.ok) return [];
	const release = await acquireLock(where.cursorPath, { waitMs: 300 });
	if (release === null) return []; // the next lock holder reconciles
	try {
		const read = await readCursor(where.cursorPath);
		if (!read.ok) return [];
		const { finished } = await reconcile(read.cursor, sessionId, agentId);
		await writeCursor(where.cursorPath, read.cursor);
		const removed = [...finished];
		await removeFiles(finished);
		return removed;
	} catch {
		return []; // Left for the next lock holder.
	} finally {
		await release();
	}
}

/**
 * Pick this tool call's window and mark it "authorizing" BEFORE the authorize.
 * Returns `{ mode: "estimate" | "unavailable", reason, becameSticky }` (see
 * `openAgent`) or `{ mode: "transcript",
 * window: null | { model, ids, counts }, key, agentType, agentTypeRaw, principal,
 * lastModel, commit, settledElsewhere, abandon, release }`. With the lock busy,
 * the window is empty. `key` is the window's vehicle key (null without a window);
 * `agentType` is safe for an actor string, `agentTypeRaw` is what a principal is
 * built from, and `principal` is what the server may record.
 */
export async function prepareWindow({
	sessionId,
	agentId,
	agentTypeHint,
	input,
	jobs = null,
	holdKey = "none",
}) {
	const opened = await openAgent({
		sessionId,
		agentId,
		input,
		hook: "PreToolUse",
		mayEstimate: true,
	});
	if (opened.kind === "estimate" || opened.kind === "unavailable") {
		return {
			mode: opened.kind,
			reason: opened.reason,
			becameSticky: opened.becameSticky === true,
			awaitingTranscript: opened.awaitingTranscript === true,
		};
	}
	const none = async () => {};
	const empty = (lastModel, agentType, readBefore) => ({
		mode: "transcript",
		window: null,
		key: null,
		agentType: agentType.name,
		agentTypeRaw: agentType.raw,
		principal: principalFor(sessionId, agentId, agentType.raw),
		lastModel,
		readBefore,
		commit: none,
		settledElsewhere: none,
		abandon: none,
		release: none,
	});
	if (opened.kind === "busy") {
		return empty(
			opened.lastModel,
			await agentTypeFor(opened.transcriptPath, agentId, agentTypeHint),
			opened.readBefore,
		);
	}
	const { cursor } = opened;
	const agentType = await agentTypeFor(opened.transcriptPath, agentId, agentTypeHint);
	let window = null;
	try {
		const fresh = await selectOwn(opened);
		// With the `job` capability the hold has ONE job (the one open at this call), and
		// only messages that happened under that job may ride it: a message from before a
		// switch stays unassigned and is posted by a remainder under ITS job. The hold is
		// never settled with a job it was not authorized with.
		const eligible =
			jobs === null ? fresh : fresh.filter((m) => labelsFor(jobs, m.ts).key === holdKey);
		if (eligible.length > 0) {
			const model = eligible[0].model;
			const messages = eligible.filter((m) => m.model === model);
			for (const m of messages) cursor.assigned.set(m.id, AUTHORIZING);
			window = {
				model,
				ids: messages.map((m) => m.id),
				counts: sumCounts(messages),
				...usageSpan(messages),
			};
		}
		await opened.save();
	} catch (err) {
		await opened.release();
		say(`usertrust: transcript window skipped — ${errText(err)}`);
		return empty(cursor.lastModel, agentType, cursor.byteOffset > 0);
	}
	let decided = false;
	const key = window === null ? null : vehicleKey(sessionId, agentId, window.ids);
	return {
		mode: "transcript",
		window,
		key,
		agentType: agentType.name,
		agentTypeRaw: agentType.raw,
		principal: principalFor(sessionId, agentId, agentType.raw),
		lastModel: cursor.lastModel,
		readBefore: cursor.byteOffset > 0,
		async commit(transferId) {
			if (window === null || decided) return;
			decided = true;
			for (const id of window.ids) cursor.assigned.set(id, transferId);
			// If this write fails the pending file still names the ids, and the
			// journal keeps them out of every other window until the hold ends.
			await opened.save().catch((err) => {
				say(`usertrust: cursor not updated — ${errText(err)}`);
			});
		},
		async settledElsewhere() {
			// The server answered `already_settled` for the window's key: an earlier
			// settle of exactly these messages landed, though this cursor never heard.
			// If this write fails they stay "authorizing", a binding with no recorded
			// outcome, which the next lock holder writes off all the same.
			if (window === null || decided) return;
			decided = true;
			postIds(cursor, window.ids);
			await opened.save().catch((err) => {
				say(`usertrust: cursor not updated — ${errText(err)}`);
			});
		},
		async abandon() {
			// Once committed the ids belong to a recorded hold: never release them.
			if (window === null || decided) return;
			decided = true;
			releaseIds(cursor, window.ids);
			await opened.save().catch((err) => {
				say(`usertrust: cursor not updated — ${errText(err)}`);
			});
		},
		release: opened.release,
	};
}

/** Give a hold back after a settle that failed: the server re-queues such a hold. */
/** Give a hold back for hygiene; say whether the server confirmed it is gone. */
async function hygieneRelease(transferId, why) {
	const timeoutMs = callTimeout();
	if (timeoutMs < minCall()) return false;
	try {
		const response = await releaseHold(transferId, why, { timeoutMs });
		return response.status === 200 || isUnknownTransfer(response);
	} catch {
		// The server's pending-TTL sweep releases it.
		return false;
	}
}

/**
 * Settle a hold at `counts`; `keyed` when it was authorized under a vehicle key.
 * Outcomes:
 *  - `settled`: the server charged it — or, keyed, answered `already_settled`:
 *    the key's charge stands;
 *  - `released`: the server proved nothing posted (400; 404 when unkeyed);
 *  - `unresolved` (keyed only): it may or may not have posted — a 404, a 5xx, no
 *    answer, or a receipt that says `settled: false`. Retried as itself under its
 *    key: the server answers `already_settled` if this settle landed, or places a
 *    hold for the key and charges it once;
 *  - `claimed` (unkeyed only): it may have posted, so its ids are never retried.
 * Every hold that is not settled is given back for hygiene (the server re-queues a
 * hold after a failed settle), except one a `settled: false` receipt says is spent.
 */
/**
 * Whether the server prices the 1-hour share, for a settle that carries `share` of them:
 * true or false when the capabilities are known; null when they are UNKNOWN (the health
 * probe failed, even once more) and there IS a share. An older server answers false (it is
 * known not to price it: the total is sent, the share is not); an unknown one is not
 * an older one, and is retried once (a transient failure) before it defers the settle.
 */
async function oneHourSupport(share) {
	if (!(share > 0)) return true;
	const capabilities = await refreshUnknownServerCapabilities();
	if (capabilities === null) return null;
	return capabilities.has(CACHE_WRITE_1H);
}

/**
 * Every capability a settle body depends on, decided BEFORE the hold is claimed: the 1-hour share (`oneHourSupport`) and a
 * refused flag (`refused`). Returns `null` when any is UNKNOWN (the server cannot be asked), so the caller defers with the
 * hold untouched. A decision taken after the claim journals the deferral as done and the usage is lost for good.
 */
async function settleCapabilitiesKnown(counts) {
	if ((await oneHourSupport(counts.cacheWrite1hTokens)) === null) return null;
	if (counts.refused !== undefined && (await refreshUnknownServerCapabilities()) === null)
		return null;
	if ((await searchFeeSupport(counts.webSearches)) === null) return null;
	return true;
}

/**
 * Whether the server charges the web search fee, for a settle that states `searches` of them: true or false when
 * the capabilities are known; null when they are UNKNOWN and there ARE searches (the caller defers, as for the
 * 1-hour share: an older server would strip the key and the fee would never be charged).
 */
async function searchFeeSupport(searches) {
	if (!(searches > 0)) return true;
	const capabilities = await refreshUnknownServerCapabilities();
	if (capabilities === null) return null;
	return capabilities.has(WEB_SEARCH_FEES);
}

/**
 * The body of a transcript settle. The 1-hour share goes only to a server that prices it
 * (`cache-write-1h`): an older server strips the unknown key, and those tokens would
 * silently bill at the cheaper 5-minute rate. The write TOTAL is always sent, so the
 * worst case against an old server is the 5-minute price, never a dropped count.
 */
async function settleBody(transferId, counts, labels) {
	const { cacheWrite1hTokens, responses, refused, webSearches, ...rest } = counts;
	if (refused !== undefined) {
		// A refused tier is a FLAG the server must understand. An older server strips the unknown key and would price the
		// zeroed counts at the floor, so for it the counts are WITHHELD: with none the settle falls back to the held estimate
		// (the conservative figure). Support unknown: no body is built and the caller defers, as for the 1-hour share.
		const capabilities = await refreshUnknownServerCapabilities();
		if (capabilities === null) return null;
		if (!capabilities.has(REFUSED_FLAG)) {
			return { transferId, usageSource: "estimated", ...settleLabels(labels) };
		}
	}
	const support = await oneHourSupport(cacheWrite1hTokens);
	// Support UNKNOWN with a share to carry: sending only the flat total would bill the
	// 1-hour tokens at the 5-minute rate for good, so no body is built; the caller defers.
	if (support === null) return null;
	const sendShare = cacheWrite1hTokens > 0 && support;
	// The searches go only to a server that charges for them (`web-search-fees`): to any other the body is the one
	// of a settle with none. Support UNKNOWN with searches to state: no body is built; the caller defers.
	const searchSupport = await searchFeeSupport(webSearches);
	if (searchSupport === null) return null;
	return {
		transferId,
		...rest,
		...(sendShare ? { cacheWrite1hTokens } : {}),
		...(webSearches > 0 && searchSupport ? { webSearches } : {}),
		...(Number.isSafeInteger(responses) && responses > 1 ? { responses } : {}),
		// A flag per refused tier (invalid or above the per-response ceiling): the server charges the estimate.
		...(refused !== undefined ? { refused } : {}),
		usageSource: "provider",
		...settleLabels(labels),
	};
}

async function settleAt(transferId, counts, { keyed, labels = {}, expiresAt }) {
	// Judged at the moment the settle could arrive: one sent with less life left than its own
	// timeout could land after the ledger's pending timeout.
	if (
		holdExpired({ expiresAt }, Date.now() + callTimeout()) &&
		(await endExpiredHold(transferId, callTimeout())) !== null
	) {
		// Past its recorded life, and given back with the server's confirmation (lib.mjs
		// `endExpiredHold`): no settle is sent, so nothing posted through it, under a key or not.
		// Its window is released to a later settle point, as an unkeyed gone answer releases it,
		// and a keyed window, whose key its ids derive, is posted there under the same key.
		// Unconfirmed, the settle below is sent as before.
		return {
			outcome: "released",
			reason: "the hold is past its life, so no settle was sent",
			holdEnded: true,
			unknownTransfer: true,
		};
	}
	let settle;
	try {
		const body = await settleBody(transferId, counts, labels);
		if (body === null) {
			// `unsent`: nothing left the process. A claiming caller gives the hold back rather than journal it done.
			return {
				outcome: "deferred",
				unsent: true,
				reason:
					"the server's capabilities are unknown, so the settle cannot be sent yet; the hold is untouched",
			};
		}
		settle = await serverRequest("/v1/settle", body, { timeoutMs: callTimeout() });
	} catch (err) {
		const holdEnded = await hygieneRelease(transferId, "transcript settle unanswered");
		return {
			// A settle that never left (lib.mjs `TransportError.unsent`) posted nothing: its window is
			// released to a later settle point. Any other may have posted: claimed, or unresolved
			// under a key.
			outcome: keyed ? "unresolved" : err?.unsent === true ? "released" : "claimed",
			reason: `settle unreachable: ${errText(err)}`,
			holdEnded,
			timedOut: err?.timedOut === true,
			failure: failureOutcome(err),
		};
	}
	return settleOutcome(transferId, settle, keyed);
}

async function settleOutcome(transferId, settle, keyed) {
	if (settle.status === 200) {
		// `settled: false`: the server's ledger post was ambiguous. The hold is spent,
		// and whether it charged is unknown.
		if (settle.json?.settled === false) {
			const reason = "the ledger post is ambiguous (settled: false)";
			return keyed
				? { outcome: "unresolved", reason, holdEnded: true }
				: { outcome: "claimed", reason: `${reason}; the usage may be unrecorded`, holdEnded: true };
		}
		return { outcome: "settled", holdEnded: true };
	}
	// The server charged it already (a re-send after another settle landed): the charge stands.
	if (isAlreadySettled(settle)) return { outcome: "settled", holdEnded: true };
	// The hold is known gone only when the server says so: this settle's 404
	// `unknown transferId`, or a confirmed hygiene release.
	const released = await hygieneRelease(transferId, "transcript settle failed");
	const holdEnded = released || isSettleGone(settle);
	const reason = `settle returned ${settle.status}`;
	if (settle.status === 400) return { outcome: "released", reason, holdEnded };
	if (keyed) return { outcome: "unresolved", reason, holdEnded };
	return {
		outcome: settle.status === 404 || isSettleGone(settle) ? "released" : "claimed",
		reason,
		holdEnded,
		// The server holds no such transfer: the caller of an empty hold's settle at zero reads
		// this as the hold gone (`returnEmptyHold`).
		...(isSettleGone(settle) ? { unknownTransfer: true } : {}),
	};
}

/**
 * A hold no usage was assigned to (a parallel tool call, or nothing new yet)
 * carries no spend: it is released — no charge, no failure. A server that cannot
 * release gets the old settle at zero, which costs its 1-unit floor. A hold the
 * server no longer has (a 404 `unknown transferId`: it expired, or another hook
 * ended it) is gone already, and carried nothing: returned, either way.
 */
async function returnEmptyHold(transferId, expiresAt) {
	const capabilities = await serverCapabilities();
	if (capabilities === null || capabilities.has("release")) {
		try {
			const response = await serverRequest(
				"/v1/release",
				{
					transferId,
					reason: "no transcript usage was assigned to this hold",
					// Its call's usage is posted by message, never by this hold: nothing hides behind it.
					...((await jobCapable(capabilities)) ? { releaseClass: "unused" } : {}),
				},
				{ timeoutMs: callTimeout() },
			);
			if (response.status === 200 || isUnknownTransfer(response)) return { outcome: "returned" };
			// Capabilities unknown, and the server has no release route: an older one.
			if (capabilities !== null || !isUnknownRoute(response)) {
				return { outcome: "unreturned", reason: `release returned ${response.status}` };
			}
		} catch (err) {
			// The server's pending-TTL sweep releases it.
			return {
				outcome: "unreturned",
				reason: `release unreachable: ${errText(err)}`,
				timedOut: err?.timedOut === true,
				failure: failureOutcome(err),
			};
		}
	}
	const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
	const result = await settleAt(transferId, zero, { keyed: false, expiresAt });
	if (result.outcome === "settled" || result.unknownTransfer === true)
		return { outcome: "returned" };
	// The settle at zero stands in for a release, so it ends as one: a give-back that did not end
	// cleanly, written down as such (`recordHoldOutcome`), whatever the settle's own words.
	return {
		outcome: "unreturned",
		reason: result.reason ?? result.outcome,
		timedOut: result.timedOut === true,
		...(result.failure === undefined ? {} : { failure: result.failure }),
	};
}

/**
 * Terminate a transcript-mode hold. A hold with assigned usage is SETTLED at its
 * counts: claimed first by renaming its file, so it is settled at most once even
 * if two hooks reach it, and its outcome journalled and applied to the cursor. A
 * hold with none is given back — released, on a server that can release; settled
 * at zero (the server's 1-unit floor) on one that cannot. Returns `{ outcome,
 * reason?, holdEnded? }`; `returned` is an empty hold given back, `deferred` means
 * out of time, hold untouched. A claimed hold whose settle was not sent and whose file
 * could not be handed back says so (`handBack: "failed"`, `handBackFailed`): it is
 * `claimed`, or `unresolved` under a key, never `deferred`. A windowed hold's
 * `holdEnded` says whether the server is known to hold it no more: settled or
 * spent, a 404 `unknown transferId`, or a confirmed release. Otherwise it may
 * still be live. With `keepUnendedClaim`, such a hold's claim (`.settling`) is kept
 * after its outcome is journalled, and its path returned (`claim`): the caller names
 * the hold anew before it removes the claim, so a name exists throughout.
 */
export async function settleTranscriptHold(sessionId, entry, { keepUnendedClaim = false } = {}) {
	if (callTimeout() < minCall()) return { outcome: "deferred", reason: "out of time" };
	const ids = entry.assignedIds ?? [];
	if (ids.length === 0) {
		const result = await returnEmptyHold(entry.transferId, entry.expiresAt);
		await clearPending(entry.path);
		return result;
	}
	const counts = {};
	for (const key of COUNT_KEYS) counts[key] = count(entry[key]);
	Object.assign(counts, searchField(entry.webSearches));
	counts.responses = ids.length;
	const entryRefused = readRefused(entry.refused);
	if (entryRefused !== undefined) counts.refused = entryRefused;
	// A 1-hour share the server may or may not price: decide BEFORE claiming the hold's file,
	// so an unknown server leaves the pending record in place for a later settle point instead
	// of journalling a `.done` for a settle that never went out.
	if ((await settleCapabilitiesKnown(counts)) === null) {
		return {
			outcome: "deferred",
			reason:
				"the server's capabilities are unknown, so the settle cannot be sent yet (the 1-hour cache-write share, or a refused figure); the hold is untouched",
		};
	}
	// The hold's own file, as its listing found it: never whatever file the call's
	// name holds now, which may be a later hold's.
	const livePath = entry.path;
	const base = livePath.slice(0, -".json".length);
	// A rename keeps the hold's own mtime: from authorize, maybe long ago. The
	// journal reads a .settling file's age as how long a settle has been in flight,
	// so the file is touched first — the .settling file is never born old.
	const now = new Date();
	await utimes(livePath, now, now).catch(() => {});
	try {
		await rename(livePath, `${base}.settling`);
	} catch (err) {
		if (err?.code === "ENOENT") {
			return { outcome: "skipped", reason: "another hook is settling this hold" };
		}
		return { outcome: "deferred", reason: `hold could not be claimed (${err?.code ?? "error"})` };
	}
	const keyed = typeof entry.idempotencyKey === "string";
	const result = await settleAt(entry.transferId, counts, {
		keyed,
		labels: jobHoldFields(entry),
		expiresAt: entry.expiresAt,
	});
	if (result.outcome === "deferred" && result.unsent === true) {
		// The preflight above passed but the capabilities went unknown before the body was built. A claimed hold must not be
		// journalled as done for a settle that never went out: hand the file back so a later settle point retries it.
		try {
			await rename(`${base}.settling`, livePath);
		} catch (err) {
			return handBackFailed(err, keyed);
		}
		return result;
	}
	try {
		// Exclusive: an outcome never lands over another hold's. Only a 1.4.0 per-call
		// name can already be taken (two holds of one call shared it then). That leaves
		// this hold `.settling`, which the journal reads as unknown once stale: retried
		// under its key, or (unkeyed) its ids accounted, at most once.
		await publishExclusive(
			`${base}.done`,
			JSON.stringify({
				agentId: entry.agentId,
				transferId: entry.transferId,
				assignedIds: ids,
				outcome: result.outcome,
				// What a retry of an unresolved settle needs: the vehicle, as authorized.
				...(keyed
					? {
							idempotencyKey: entry.idempotencyKey,
							holdModel: entry.holdModel,
							agentType: entry.agentType,
							...counts,
							...(typeof entry.serverUrl === "string" && typeof entry.keyHash === "string"
								? { serverUrl: entry.serverUrl, keyHash: entry.keyHash }
								: {}),
							// The labels it was authorized with: a retry is the SAME charge, so it
							// must carry the job that was open when the usage happened.
							...jobHoldFields(entry),
						}
					: {}),
			}),
			{ mode: 0o600 },
		);
		if (keepUnendedClaim && result.holdEnded !== true) {
			// The hold may still be live: its claim stays its name until the caller has
			// written the next one (pre-tool-use.mjs `keepForRelease`).
			result.claim = `${base}.settling`;
		} else {
			await unlink(`${base}.settling`).catch(() => {});
		}
	} catch (err) {
		// The .settling file stays: once stale, its settle reads as unknown — retried
		// under its key, or (unkeyed) its ids stay claimed.
		say(
			`usertrust: hold ${entry.transferId} ${result.outcome}, but the outcome could not be journalled (${err?.code ?? errText(err)}); a later settle point treats it as unknown`,
		);
	}
	await reconcileAgent(sessionId, entry.agentId);
	return result;
}

/**
 * A claimed hold whose settle was never sent (`unsent`) and whose file could not be handed back
 * (`.settling` → `.json`). It is NOT untouched: it stays claimed as `.settling`, so no later settle
 * point lists it, and the journal reads it as a settle of unknown outcome once stale
 * (`reconcile`): retried under its key, or (no key) its ids accounted and never posted. The
 * outcome names that ending, as any other settle's does: `unresolved` under a key, else
 * `claimed`. The hold itself was not ended (`holdEnded: false`): the ledger's pending timeout
 * expires it.
 */
function handBackFailed(err, keyed) {
	const code = err?.code ?? "error";
	return {
		outcome: keyed ? "unresolved" : "claimed",
		unsent: true,
		handBack: "failed",
		code,
		reason: `the settle was not sent (the server's capabilities are unknown), and the hold could not be handed back (${code}): it stays claimed as .settling`,
		holdEnded: false,
	};
}

/** What an outcome means for the usage, where its name alone does not say. */
export const OUTCOME_NOTES = new Map([
	["unresolved", "; its usage is NOT recorded yet, and is retried under its key at the next Stop"],
	["claimed", "; its usage may be unrecorded, and is never retried (no key)"],
]);

/**
 * Write down a transcript hold's settle that ended other than `settled` or `returned` (lib.mjs
 * `recordSettleGap`), under the hold's transferId. `skipped` is not: another hook is settling
 * the hold, and writes its own. An empty hold's give-back that failed (`unreturned`), by a
 * release or by the settle at zero that stands in for one, is a `release`: `failed` when the
 * server answered with an error or the request never left, else `unknown` (lib.mjs
 * `failureOutcome`). Every other ending keeps its name. Returns whether a record was written.
 */
export async function recordHoldOutcome(sessionId, entry, result) {
	const { outcome } = result;
	if (outcome === "settled" || outcome === "returned" || outcome === "skipped") return false;
	const release = outcome === "unreturned";
	return recordSettleGap({
		phase: release ? "release" : "settle",
		outcome: release ? (result.failure ?? "failed") : outcome,
		session: sessionId,
		agent: entry.agentId,
		transferId: entry.transferId,
		reason: result.reason ?? outcome,
		// A settle stands for its window's usage, dated by the one rule (`holdUsageStart`). A
		// give-back stands for no usage: it keeps its call's time.
		started: release ? callStart(entry) : holdUsageStart(entry),
		// A settle never sent whose hold stays claimed (`handBackFailed`): the record says so.
		...(result.handBack === "failed" ? { handBack: "failed", code: result.code } : {}),
	});
}

/**
 * Stop/SubagentStop: SETTLE every leftover hold that carries assigned usage. One made
 * under another server or key is dropped instead, nothing sent (lib.mjs
 * `boundElsewhere`): its usage goes unrecorded, never charged to this tenant.
 */
export async function settleAssignedHolds(sessionId, agentId) {
	for (const entry of await listPending(sessionId, agentId)) {
		if ((entry.assignedIds?.length ?? 0) === 0) continue;
		if (boundElsewhere(entry)) {
			// Its window is accounted unrecorded by the agent's next reconcile.
			await abandonHold(entry, "leftover hold", sessionId);
			continue;
		}
		const result = await settleTranscriptHold(sessionId, entry);
		if (result.outcome !== "settled") {
			say(
				`usertrust: leftover hold ${entry.transferId} ${result.outcome} — ${result.reason ?? ""}${OUTCOME_NOTES.get(result.outcome) ?? ""}`,
			);
		}
		await recordHoldOutcome(sessionId, entry, result);
	}
}

/**
 * Stop and SubagentStop fire as a turn ends, and the turn's final response may
 * not be in the transcript yet — after the LAST turn, nothing would ever post it.
 * The hooks reference (https://code.claude.com/docs/en/hooks) says: "The
 * transcript file is written asynchronously and may lag the in-memory
 * conversation", and, of Stop's `last_assistant_message`, "use this field rather
 * than reading `transcript_path`: the transcript file isn't guaranteed to include
 * the final message at Stop time on all versions". So, given that text, wait — at
 * most FLUSH_WAIT_MS, and never into the time the hook keeps back — until the
 * transcript's last complete assistant entry carries it; then go on either way:
 * "not flushed" leaves the response for SessionEnd or a later Stop.
 */
export async function awaitFinalResponse(transcriptPath, lastMessage, waitMs = FLUSH_WAIT_MS) {
	const want = typeof lastMessage === "string" ? lastMessage.trim() : "";
	if (want === "" || typeof transcriptPath !== "string" || transcriptPath === "") {
		return "nothing to wait for";
	}
	// Never so long that the remainder could not claim what it then reads.
	const until = Date.now() + Math.min(waitMs, timeLeft() - claimFloor() - budgetShare(0.1));
	for (;;) {
		const text = await lastCompleteText(transcriptPath);
		if (text !== null && text !== "" && (text === want || want.endsWith(text))) return "flushed";
		if (Date.now() >= until) return "not flushed";
		await sleep(100);
	}
}

/** The text of the transcript's last complete assistant entry, or null. */
async function lastCompleteText(path) {
	let handle;
	try {
		({ handle } = await openRegular(path));
		const { size } = await handle.stat();
		const length = Math.min(size, FLUSH_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf-8", 0, bytesRead).split("\n");
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i] ?? "";
			if (!line.includes('"stop_reason"')) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const message = entry?.message;
			if (entry?.type !== "assistant" || message?.stop_reason == null) continue;
			const blocks = Array.isArray(message.content) ? message.content : [];
			return blocks
				.filter((b) => b?.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("")
				.trim();
		}
		return null;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * The end of a turn of the session (Stop) or of the session itself (SessionEnd):
 *  1. LEFTOVER HOLDS, across all agents. A hold with assigned transcript usage was
 *     billed even if its tool was interrupted, so it is SETTLED with its counts —
 *     first, so that one whose settle is UNRESOLVED is retried by step 2.
 *  2. REMAINDER. For the parent ("main") and every subagent transcript recorded for
 *     the session — so an agent whose SubagentStop never fired is still accounted —
 *     first retry each unresolved settle as itself, then post the complete messages
 *     no hold picked up (another model, a final answer with no tool call), one
 *     authorize→settle per model, through `selectOwn` like every post. An agent in
 *     estimate mode is skipped: its holds already carried its usage.
 *  3. What is left holds no usage: it is given back — released, or aborted on a
 *     server that cannot release.
 * The remainder stops early enough to leave time for step 3. `lockWaitMs`: how long
 * to wait for an agent's lock another hook holds (SessionEnd is the last chance).
 */
export async function settleSession({ input, hook, lockWaitMs = 0 }) {
	const sessionId = input.session_id ?? "unknown";
	// SessionEnd is the last settle point: what it leaves is written down (`sweepRemainder`).
	const final = hook === "SessionEnd";
	await settleAssignedHolds(sessionId, null);
	if (usageMode() === "transcript") {
		const agents = ["main", ...(await subagentIds(input))];
		let serverDown = false;
		for (const [index, agentId] of agents.entries()) {
			// Once the server stops answering, a later agent is not tried. At SessionEnd it still
			// goes through postRemainder, which sends nothing and whose sweep writes it down.
			if (serverDown && !final) break;
			try {
				const result = await postRemainder({
					sessionId,
					agentId,
					input,
					hook,
					reserveMs: cleanupReserve(),
					lockWaitMs,
					final,
					serverDown,
				});
				if (serverDown) continue;
				if (result.skipped !== undefined) {
					say(`usertrust: no transcript usage for ${agentId} — ${result.skipped}`);
				}
				for (const note of result.notes ?? []) {
					say(`usertrust: transcript usage for ${agentId}: ${note}`);
				}
				if (result.serverDown) {
					serverDown = true;
					const rest = agents.slice(index + 1);
					if (rest.length > 0) {
						say(
							`usertrust: server unreachable — transcript usage of ${rest.join(", ")} left for the next settle point`,
						);
					}
				}
			} catch (err) {
				say(`usertrust: transcript usage failed for ${agentId}: ${errText(err)}`);
			}
		}
	}
	await cleanup(sessionId, null, { final });
}

/**
 * Post one agent's usage that no hold carried: first every UNRESOLVED vehicle,
 * retried exactly as it was; then the unassigned complete messages, one
 * authorize→settle per model. A call starts only if the budget (less
 * `reserveMs`) still covers authorize + settle + release. Returns `{ skipped }` or
 * `{ posted, notes, serverDown }`. With `serverDown` (an earlier agent's server stopped
 * answering), it sends nothing and reads nothing.
 *
 * At SessionEnd (`final`), whatever it selected and did not post or write down is written down
 * by ONE exit sweep (`sweepRemainder`), in a `finally`, whatever the exit: out of time, the
 * server down, a busy lock, an unusable state, an error. No exit writes a deferral of its own,
 * so none can be missed.
 */
export async function postRemainder(args) {
	// What this call selected and has neither posted nor written down, and why: the sweep's input.
	const left = { messages: new Map(), agent: null, exit: null, read: false, holds: null };
	try {
		return await remainderOf(args, left);
	} catch (err) {
		const why = `an error ended it (${errText(err)})`;
		left.exit ??= why;
		// Before selection, the agent's usage was never read: the agent is written down whole. After
		// it, what is left in `left` is all there is to write, which may be nothing.
		if (!left.read) left.agent ??= `${why}, before this agent's usage was read`;
		throw err;
	} finally {
		// SessionEnd's one exit sweep: every exit above passes through here.
		if (args.final === true) await sweepRemainder(args.sessionId, args.agentId, left);
	}
}

/**
 * `postRemainder`'s body. It writes no deferral: each exit says only why (`left.exit`, or
 * `left.agent` when the agent's usage was never read; `left.read` once it is selected), and the
 * sweep writes what is left. A message leaves `left` once it is posted, refused, or its group's
 * own gap is written: until then an exit, a throw included, leaves it to the sweep. An
 * unresolved vehicle is not in `left`: it was written down as `unresolved` when it became one.
 */
async function remainderOf(
	{ sessionId, agentId, agentTypeHint, input, hook, reserveMs, lockWaitMs = 0, serverDown = false },
	left,
) {
	if (serverDown) {
		left.agent = "the server stopped answering, so this agent's usage was not posted";
		return { skipped: "the server stopped answering" };
	}
	const opened = await openAgent({
		sessionId,
		agentId,
		input,
		hook,
		waitMs: lockWaitMs,
		lastChance: hook === "SubagentStop" || hook === "SessionEnd",
	});
	if (opened.kind === "estimate") return { skipped: opened.reason };
	if (opened.kind === "unavailable") {
		left.agent = `transcript state unavailable (${opened.reason}), so this agent's usage was not posted`;
		return { skipped: opened.reason };
	}
	if (opened.kind === "busy") {
		// A concurrent Stop holding the lock posts the usage; a hook that died holding it, within
		// the lock's stale window, leaves it unposted. Which one cannot be told from here.
		left.agent =
			"another hook holds this agent's lock, so its usage was not posted here (a concurrent settle point may post it)";
		return { skipped: "a concurrent hook holds this agent's lock" };
	}
	// The transcript holds whose settle is in flight, as this agent's reconcile found them.
	left.holds = opened.inFlight;
	const { cursor } = opened;
	const summary = { posted: 0, notes: [], serverDown: false };
	const callBudget = () => Math.min(callTimeoutCap(), Math.floor((timeLeft() - reserveMs) / 3));
	try {
		const fresh = await selectOwn(opened, { left });
		left.read = true;
		await opened.save();
		if (fresh.length === 0 && cursor.unresolved.size === 0) return summary;
		// What the server honours decides what these calls may carry (see lib.mjs).
		// Unknown (a failed probe) reads as absent: no key, no principal, no retry.
		const capabilities = await serverCapabilities();
		const keyed = capabilities?.has("idempotency-key") ?? false;
		const principalOf = (rawType) =>
			principalCapable(capabilities) ? principalFor(sessionId, agentId, rawType) : undefined;
		const agentType = await agentTypeFor(opened.transcriptPath, agentId, agentTypeHint);

		// A retry under a key the server would strip could post twice: unresolved
		// vehicles wait for a server that honours keys.
		if (!keyed && cursor.unresolved.size > 0) {
			summary.notes.push(
				capabilities === null
					? `${cursor.unresolved.size} unresolved settle(s) not retried: the server's capabilities are unknown`
					: `${cursor.unresolved.size} unresolved settle(s) wait for a server that honours idempotency keys`,
			);
		}
		for (const [key, vehicle] of keyed ? [...cursor.unresolved] : []) {
			if (boundElsewhere(vehicle)) {
				// Its settle may have posted at that server. Retried here, under a key this
				// server never saw, it would be charged to this tenant as well: it goes
				// unrecorded instead. That is a gap, written before the vehicle goes, so
				// dropping it never erases the one record of an unconfirmed charge.
				const recorded = await recordWatchEvent({
					kind: "gap",
					mode: guardMode(),
					phase: "abandon",
					session: sessionId,
					agent: agentId,
					reason: "an unresolved settle was made under another server or key",
					// When its usage began, from the job labels it was sent with, else unknown.
					started: windowStart(vehicle.labels),
				});
				cursor.unresolved.delete(key);
				accountIds(cursor, vehicle.ids);
				await opened.save();
				summary.notes.push(
					`an unresolved ${vehicle.model} settle made under another server or key is not retried here: its usage goes unrecorded${recorded ? " (recorded as a gap)" : ""}`,
				);
				continue;
			}
			const timeoutMs = callBudget();
			if (timeoutMs < minCall()) {
				summary.notes.push("unresolved settles: deferred to the next settle point (out of time)");
				left.exit = "out of time";
				return summary;
			}
			const counts = vehicleCounts(vehicle);
			const result = await postGroup({
				sessionId,
				agentId,
				agentType: safeName(vehicle.agentType, "subagent"),
				hook,
				model: vehicle.model,
				ids: vehicle.ids,
				counts,
				timeoutMs,
				key,
				principal: principalOf(vehicle.agentType),
				capabilities,
				labels: vehicle.labels ?? {},
				retry: true,
			});
			if (result.outcome !== "unresolved") cursor.unresolved.delete(key);
			if (result.outcome === "settled") {
				postIds(cursor, vehicle.ids);
				summary.posted += vehicle.ids.length;
			} else if (result.outcome === "denied") {
				denyIds(cursor, vehicle.ids);
				await reportDenied(
					agentType.name,
					agentId,
					result.reason,
					vehicle.ids,
					vehicle.model,
					counts,
					{
						sessionId,
						labels: vehicle.labels,
						status: result.status,
						error: result.error,
					},
				);
			} else summary.notes.push(`unresolved ${vehicle.model} settle: ${result.reason}`);
			await opened.save();
			if (result.outcome !== "settled" && result.outcome !== "denied") {
				// Its ids carry no time: the record starts when its labels say, else unknown.
				await recordRemainderGap({
					sessionId,
					agentId,
					outcome: result.outcome,
					transferId: result.transferId,
					reason: result.reason,
					started: windowStart(vehicle.labels),
					model: vehicle.model,
					count: vehicle.ids.length,
				});
			}
			if (result.serverDown) {
				summary.serverDown = true;
				left.exit = "the server stopped answering";
				return summary;
			}
		}

		// What this session's job log says NOW, read once per remainder: a message's job
		// is the one open at the message's OWN time, so a remainder spanning a switch
		// settles once per job.
		// The type rides only to a server that lists `job-type`; `labels` below is what is SENT, and
		// is what an unresolved vehicle keeps for its retry.
		const jobs = (await jobCapable(capabilities))
			? await resolveJob(sessionId, { types: await jobTypeCapable(capabilities) })
			: null;
		const groups = groupByModel(
			fresh,
			jobs === null ? undefined : (m) => labelsFor(jobs, m.ts).key,
		);
		for (const messages of groups.values()) {
			const model = messages[0].model;
			const span = jobs === null ? {} : usageSpan(messages);
			const labels =
				jobs === null
					? {}
					: {
							...labelsFor(jobs, messages.find((m) => Number.isFinite(m.ts))?.ts ?? Number.NaN)
								.labels,
							...span,
						};
			const timeoutMs = callBudget();
			if (timeoutMs < minCall()) {
				summary.notes.push(`${model}: deferred to the next settle point (out of time)`);
				left.exit = "out of time";
				break;
			}
			const ids = messages.map((m) => m.id);
			const counts = sumCounts(messages);
			const key = keyed ? vehicleKey(sessionId, agentId, ids) : undefined;
			// CLAIM first, before anything could post it. Under a key the group is
			// parked as an unresolved vehicle, so a hook killed mid-call leaves it to be
			// retried as itself; without one, a crash can only lose it, never repeat it.
			if (key === undefined) for (const id of ids) cursor.assigned.set(id, REMAINDER);
			else {
				cursor.unresolved.set(key, {
					ids,
					model,
					agentType: agentType.raw,
					...counts,
					...tenantBinding(),
					...(Object.keys(labels).length === 0 ? {} : { labels }),
				});
			}
			await opened.save();
			const result = await postGroup({
				sessionId,
				agentId,
				agentType: agentType.name,
				hook,
				model,
				ids,
				counts,
				timeoutMs,
				key,
				principal: principalOf(agentType.raw),
				capabilities,
				labels,
				retry: false,
			});
			// An unresolved vehicle stays parked; any other outcome is final for it.
			if (key !== undefined && result.outcome !== "unresolved") cursor.unresolved.delete(key);
			if (result.outcome === "settled") postIds(cursor, ids);
			else if (result.outcome === "claimed") accountIds(cursor, ids);
			else if (result.outcome === "denied") denyIds(cursor, ids);
			else if (result.outcome !== "unresolved") releaseIds(cursor, ids);
			if (result.outcome === "settled") summary.posted += ids.length;
			else if (result.outcome === "denied") {
				await reportDenied(agentType.name, agentId, result.reason, ids, model, counts, {
					sessionId,
					labels,
					status: result.status,
					error: result.error,
				});
			} else summary.notes.push(`${model}: ${result.outcome} — ${result.reason}`);
			if (result.outcome !== "settled" && result.outcome !== "denied") {
				await recordRemainderGap({
					sessionId,
					agentId,
					outcome: result.outcome,
					transferId: result.transferId,
					reason: result.reason,
					model,
					messages,
				});
			}
			// Posted, refused, or written down: no longer the sweep's. Before the cursor's save, so a
			// save that fails cannot make a group the server settled read as deferred.
			for (const id of ids) left.messages.delete(id);
			await opened.save();
			if (result.serverDown) {
				summary.serverDown = true;
				left.exit = "the server stopped answering";
				break;
			}
		}
		return summary;
	} finally {
		await opened.release();
	}
}

function vehicleCounts(vehicle) {
	const counts = {};
	for (const key of COUNT_KEYS) counts[key] = count(vehicle[key]);
	Object.assign(counts, searchField(vehicle.webSearches));
	counts.responses = Array.isArray(vehicle.ids) ? vehicle.ids.length : 1;
	const vehicleRefused = readRefused(vehicle.refused);
	if (vehicleRefused !== undefined) counts.refused = vehicleRefused;
	return counts;
}

async function reportDenied(agentType, agentId, reason, ids, model, counts, extra = {}) {
	// A refused segment is never dropped silently: with a job it is also written down as a
	// `would_block` record naming the job and the tokens, so a job's refused spend stays
	// countable (the posted records alone would understate it).
	if (
		extra.labels !== undefined &&
		(extra.labels.job !== undefined || extra.labels.jobState !== undefined)
	) {
		await recordWatchEvent({
			kind: "would_block",
			session: extra.sessionId,
			agent: agentId,
			tool: "(remainder)",
			// The refused usage's own start, not the Stop that ran when it was refused: a
			// remainder refused while another job is open belongs to ITS job's interval.
			// When the refused usage began, or null when it is not known (a timestamp-less message):
			// never the time of the Stop that ran the refusal.
			started: windowStart(extra.labels),
			status: extra.status,
			error: extra.error,
			reason: sanitizeReason(reason),
			...(extra.labels.job === undefined ? {} : { job: extra.labels.job }),
			// Beside the job, as the chain will carry it, so a report built on watch data agrees.
			...(extra.labels.jobType === undefined ? {} : { jobType: extra.labels.jobType }),
			...(extra.labels.typeSource === undefined ? {} : { typeSource: extra.labels.typeSource }),
			...(extra.labels.jobState === undefined ? {} : { jobState: extra.labels.jobState }),
			model,
			tokens: { ...counts },
		});
	}
	say(
		`usertrust: ${agentType}:${agentId} usage NOT recorded — ${reason}; ${ids.length} ${model} message(s) (${describeCounts(counts)} tokens) are marked denied and never retried`,
	);
}

/**
 * One authorize→settle for a remainder group, or for an unresolved vehicle's
 * retry (`retry`). Under a key the server charges a vehicle at most once: a key
 * whose charge stands is `already_settled`, which settles the vehicle. Release
 * ONLY when nothing was posted for certain — and never on a retry, whose earlier
 * settle may have posted: what is not settled or denied stays unresolved.
 */
async function postGroup({
	sessionId,
	agentId,
	agentType,
	hook,
	model,
	ids,
	counts,
	timeoutMs,
	key,
	principal,
	capabilities,
	labels = {},
	retry,
}) {
	const unsettled = (reason, extra = {}) => ({
		outcome: retry ? "unresolved" : "released",
		reason,
		...extra,
	});
	// A 1-hour share the server may or may not price: decide BEFORE placing a hold, so an
	// unknown server leaves the messages unposted for a later settle point rather than
	// stranding a hold or billing the share at the 5-minute rate.
	if ((await settleCapabilitiesKnown(counts)) === null) {
		return unsettled(
			"the server's capabilities are unknown, so the settle cannot be sent yet (the 1-hour cache-write share, or a refused figure)",
		);
	}
	let auth;
	// The clock just before the authorize: its hold's life counts from no earlier (lib.mjs
	// `holdExpiresAt`).
	const sentAt = Date.now();
	try {
		auth = await serverRequest(
			"/v1/authorize",
			{
				model,
				...holdEstimate(counts, capabilities),
				// Read as the settle below reads it (one cached answer per hook), so the hold is sized for the
				// count that settle sends.
				...holdSearches(counts, await serverCapabilities()),
				params: {
					hook,
					usageOrigin: "transcript",
					agent_id: agentId,
					agent_type: agentType,
					messages: ids.length,
				},
				actor: `claude-code:${sessionId}:${agentType}:${agentId}`,
				...(key === undefined ? {} : { idempotencyKey: key }),
				...(principal === undefined ? {} : { principal }),
				...authorizeLabels(labels),
			},
			{ timeoutMs },
		);
	} catch (err) {
		// No answer: a hold may exist server-side, but nothing settled it; the TTL
		// sweep releases it. Pointless to try the next group now.
		return unsettled(`authorize unreachable: ${errText(err)}`, { serverDown: true });
	}
	if (key !== undefined && isAlreadySettled(auth)) return { outcome: "settled" };
	if (auth.status === 402 || auth.status === 403 || auth.status === 429) {
		return {
			outcome: "denied",
			status: auth.status,
			error: safeName(auth.json?.error, "denied"),
			reason: `authorize ${auth.status} (${safeName(auth.json?.error, "denied")})`,
		};
	}
	const transferId = auth.json?.transferId;
	if (auth.status !== 200 || typeof transferId !== "string" || transferId === "") {
		return unsettled(
			auth.json?.shadow === true
				? "shadow mode (not recorded)"
				: `authorize returned ${auth.status}`,
		);
	}
	// A server with a short pending timeout can grant a hold whose life ends before its settle could
	// arrive. Settled, it could only fail, as a 410 the server records as spend it never charged
	// (lib.mjs `holdExpired`): the hold is given back instead, and the group left for a later settle
	// point.
	if (holdExpired({ expiresAt: holdExpiresAt(sentAt, auth.json) }, Date.now() + timeoutMs)) {
		await hygieneRelease(transferId, "hold's life ends before its settle could arrive");
		return unsettled("the hold's life ends before its settle could arrive, so it was given back");
	}
	let settle;
	try {
		const body = await settleBody(transferId, counts, labels);
		if (body === null) {
			// The capabilities went unknown after the gate above: give the hold back.
			await hygieneRelease(transferId, "1-hour share cannot be priced yet");
			return unsettled(
				"the server's capabilities are unknown, so the 1-hour cache-write share cannot be priced yet",
			);
		}
		settle = await serverRequest("/v1/settle", body, { timeoutMs });
	} catch (err) {
		await hygieneRelease(transferId, "transcript settle unanswered");
		return {
			// A settle that never left posted nothing (`settleAt`): its group is released.
			outcome: key !== undefined ? "unresolved" : err?.unsent === true ? "released" : "claimed",
			reason: `settle unreachable: ${errText(err)}`,
			transferId,
			timedOut: err?.timedOut === true,
		};
	}
	const result = { ...(await settleOutcome(transferId, settle, key !== undefined)), transferId };
	return retry && result.outcome === "released" ? { ...result, outcome: "unresolved" } : result;
}
