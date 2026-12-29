// Shared runtime for usertrust Claude Code hooks. Zero dependencies — node
// built-ins only, because hooks execute without an install step.
//
// State store design: each pending hold lives in its OWN file, named by its call
// AND its transfer (<stateDir>/<safeSession>__<safeAgent>__<safeCall>.<transferId>.json,
// the call being the tool_use_id, or the transferId when the host sends none; the
// transferId as the server sent it, which must be a valid id: `holdFilePath`). Hooks for the same session can run concurrently; because there
// is no shared file to read-modify-write, no locking is needed — concurrent-hook
// safety holds by construction. Two holds of one call (an earlier one being ended
// while a fresh one is made) never share a file, and a record is never written
// over another file: it is published with an exclusive link (`recordPending`).
//
// The agent dimension matters because Claude Code reuses one session_id across
// the parent and EVERY subagent (only agent_id is per-subagent). Keying holds
// by agent lets SubagentStop void just the stopping subagent's reservations
// without touching the parent's or a sibling's in-flight holds. The agent id is
// also stored inside each file so a whole-session sweep can recover it without
// re-splitting the (ambiguous, "__"-containing) filename.
//
// A transcript-mode hold file also names the transcript messages assigned to
// it and their counts; transcript.mjs journals its outcome beside it
// (<hold>.settling, <hold>.done), names listPending never returns.
//
// Every reader finds a hold by the ids its file STORES, never by its name: the
// "__" joins are ambiguous, and a 1.4.0 record still carries a per-call name
// (<safeSession>__<safeAgent>__<safeCall>.json). Each hold is then claimed,
// settled, journalled and cleared through the path its listing found, so a 1.4.0
// record is ended through its own name, once.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	link,
	mkdir,
	open,
	readdir,
	rename,
	stat,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { consultBreaker, noteAnswer, noteTimeout } from "./breaker.mjs";
import { hostEnv, howToSet, keyHash, refusalNote, settingName, settings } from "./config.mjs";

/** Set by launch.mjs, which runs every hook: the hook's payload and its start. */
let launched = null;

/**
 * launch.mjs starts each hook: it resolves the session's settings (config.mjs
 * `useSession`), then hands over what it read from stdin (null when the hook should
 * read stdin itself, as a child does) and when the hook started.
 */
export function launch({ payload, startedAt }) {
	launched = { payload, startedAt };
	hookStart = startedAt;
}

/**
 * Every hook module's first step: a hook runs only as launch.mjs starts it, never
 * from its own file, so no hook can run without its session's pinned settings.
 */
export function requireLaunch() {
	if (launched === null) throw new Error("usertrust: a hook runs only through launch.mjs");
}

/**
 * A request that got no answer. `timedOut` when this hook's own timer aborted it. `unsent`
 * when the request provably never reached the server: a refused config, a spent budget, or a
 * connection never made (`neverSent`). Only then can nothing have landed; any other failure
 * (a timeout, a connection dropped after the request went out) may yet be acted on.
 */
export class TransportError extends Error {
	constructor(message, { timedOut = false, unsent = false } = {}) {
		super(message);
		this.name = "TransportError";
		this.timedOut = timedOut;
		this.unsent = unsent;
	}
}

/** A connection that was never made: refused, unresolved, unreachable. */
const NEVER_SENT_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
]);

/**
 * fetch never follows a redirect on its own: by default it would, and a failure on the hop after
 * it would be read as the server's own. A refused connection there would say a settle the server
 * had already acted on was never sent (`neverSent`). With `manual`, a 3xx is returned as it came,
 * and `fetchServer` decides what to follow.
 */
const NO_REDIRECT = { redirect: "manual" };

/** The redirects `fetchServer` follows: the two that keep the method and the body. */
const FOLLOWED = new Set([307, 308]);

/** How many redirects `fetchServer` follows at most: fetch's own limit, which 2.0.0 had. */
const MAX_FOLLOWED = 20;

/**
 * A request to the server, as `serverRequest` and the capability probe make it. It follows by
 * hand up to MAX_FOLLOWED 307s or 308s, each whose `Location` has the origin (scheme, host and
 * port) of the URL the plugin asked, re-sending the same method, body and headers,
 * `Authorization` included: the fetch of 2.0.0 followed such redirects, so a server whose routes
 * redirect within their origin keeps working. Anything else is returned as the answer it is: a
 * 301, 302 or 303, a redirect to another origin, the redirect past the limit, a `Location` that
 * does not parse.
 *
 * `onSent` runs once the first response is in hand. From then on the request WAS sent, whatever
 * ends the follow: a timeout or a refused connection on a later hop may follow a request the
 * server already acted on, so it can never read as never sent.
 */
async function fetchServer(url, init, onSent = () => {}) {
	const origin = new URL(url).origin;
	let at = url;
	let response = await fetch(at, { ...init, ...NO_REDIRECT });
	onSent();
	for (let followed = 0; followed < MAX_FOLLOWED && FOLLOWED.has(response.status); followed += 1) {
		const location = response.headers.get("location");
		let next = null;
		try {
			next = location === null ? null : new URL(location, at);
		} catch {
			next = null;
		}
		if (next === null || next.origin !== origin) return response;
		await response.arrayBuffer();
		at = next.href;
		response = await fetch(at, { ...init, ...NO_REDIRECT });
	}
	return response;
}

/**
 * Whether a fetch failure proves its request never left: the connection was never made, or
 * fetch refused the port outright (`bad port`). Read from the error's cause, as undici reports it.
 */
function neverSent(err) {
	const cause = err?.cause;
	return (
		NEVER_SENT_CODES.has(cause?.code) ||
		NEVER_SENT_CODES.has(err?.code) ||
		cause?.message === "bad port"
	);
}

export function readStdin() {
	// launch.mjs read it already when it runs the hook in its own process.
	if (typeof launched?.payload === "string") return Promise.resolve(launched.payload);
	return new Promise((resolve, reject) => {
		let data = "";
		process.stdin.setEncoding("utf-8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => resolve(data));
		process.stdin.on("error", reject);
	});
}

export function estimateTokens(text) {
	return Math.max(1, Math.ceil(text.length / 4));
}

/** Shared 16 KiB content cap: tool_input is truncated here, and the output hold is sized to the same bound. */
export const MAX_CONTENT_CHARS = 16 * 1024;

// Conservative output hold: same 16 KiB cap as input, via estimateTokens, so a
// settle of (input + output) at the cap cannot price above the reservation.
// Leaving this at 1 under-debited the wallet on every large result.
export const MAX_OUTPUT_TOKENS = estimateTokens("x".repeat(MAX_CONTENT_CHARS));

/**
 * Where the plugin keeps its state: pending holds, and the transcript cursors and
 * message claims that say what was already posted. DURABLE on purpose, beside
 * Claude Code's own data (its transcripts live in the same config dir): state lost
 * while its transcripts survive would be read as "nothing posted yet". A temp dir
 * is not durable — macOS purges files untouched for three days.
 * `UT_CC_STATE_DIR`, or a config file's `stateDir` (config.mjs).
 */
export function stateRoot() {
	return settings().stateDir;
}

const stateDir = stateRoot;

/**
 * Where real usage comes from. `transcript` (default): Claude Code's own
 * session transcript (see transcript.mjs), with the per-call estimate — labelled
 * `estimated` — only for an agent in estimate mode (its transcript cannot be
 * used, or a subagent inherits it: transcript.mjs `inheritedEstimate`).
 * `estimate`: the per-call estimate only, and each agent's estimate mode is
 * recorded (transcript.mjs `stickToEstimate`), so a session resumed without it
 * posts nothing it settled at the estimate.
 */
export function usageMode() {
	return settings().usage;
}

/**
 * Server- or operator-provided text goes through here before it reaches a
 * permission-decision reason, the debug log or the user's terminal: C0/DEL/C1
 * control characters become spaces (callers clip afterwards).
 */
export function sanitizeReason(value, fallback = "unspecified") {
	const text = typeof value === "string" && value !== "" ? value : fallback;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars is the point
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

/** The longest line `say` or `announce` writes; anything longer is clipped, after sanitizing. */
export const MAX_NOTE_CHARS = 2000;

/**
 * Control characters out FIRST (`sanitizeReason`: C0, DEL and C1 become spaces),
 * clipped AFTER: the order AGENTS.md requires of untrusted text bound for a
 * terminal.
 */
function sanitizeThenClip(text, max) {
	return sanitizeReason(String(text), "").slice(0, max);
}

/**
 * The ONE way a hook writes to stderr — Claude Code's debug log, and the terminal
 * of whoever reads it. Everything a note carries is untrusted: server answers,
 * transcript ids, operator paths, error messages that quote them. So the line is
 * control-character sanitized first and clipped after (`sanitizeThenClip`), then
 * written with its newline.
 * tests/terminal-sinks.test.ts fails on any other stderr write in hooks/*.mjs.
 */
export function say(text, max = MAX_NOTE_CHARS) {
	process.stderr.write(`${sanitizeThenClip(text, max)}\n`);
}

/**
 * The ONE way a hook speaks to the user: hook JSON output whose `systemMessage`
 * (shown in the user's terminal) is sanitized, then clipped, as `say`'s lines are.
 * JSON escaping alone would leave DEL and C1 (U+007F-U+009F) raw.
 */
export function announce(text, options = MAX_NOTE_CHARS) {
	// A number is the old call form (`announce(text, max)`), kept working.
	const { max = MAX_NOTE_CHARS, additionalContext } =
		typeof options === "number" ? { max: options } : (options ?? {});
	const out = { systemMessage: sanitizeThenClip(text, max) };
	// SessionStart's context for the AGENT (not the user), in the SAME object: stdout is JSON only
	// when it is exactly one object, so a second write would be a parse failure and drop both.
	// Sanitized and clipped like the message; the caller passes fixed text, never user data.
	if (additionalContext !== undefined) {
		out.hookSpecificOutput = {
			hookEventName: "SessionStart",
			additionalContext: sanitizeThenClip(additionalContext, MAX_CONTEXT_CHARS),
		};
	}
	process.stdout.write(JSON.stringify(out));
}

/** The longest `additionalContext` `announce` writes (the host's own cap is 10,000). */
export const MAX_CONTEXT_CHARS = 2000;

/**
 * Whether the plugin may block a tool call. It never grants one, in either mode
 * (see `proceed` in pre-tool-use.mjs). `watch` (the default) NEVER blocks: a
 * budget, policy or anomaly refusal (402/403/429) is written down as a
 * `would_block` record, and a call that could not be metered (the server is
 * unreachable, times out, or answers something unusable) as a `gap` record —
 * missed metering is visible, never silent. `UT_CC_MODE=enforce` opts in to
 * blocking: denials are enforced, and a failed authorization blocks the call
 * unless `UT_FAIL_OPEN=1`. Any other value runs watch-only, and the
 * session-start announcement names the value it ignored. A config file's `mode`
 * and `failOpen` decide the same (config.mjs), and a refused one runs watch-only.
 */
export function guardMode() {
	return settings().mode;
}

/** Where watch records go: one JSON object per line, beside the plugin's other state. */
export function watchLogPath() {
	return join(stateRoot(), "watch.jsonl");
}

/**
 * The one line the session-start hook shows the user, so the mode is never a
 * surprise: a watch-only plugin must not look like it is enforcing.
 */
export function modeAnnouncement() {
	// The path (the operator's UT_CC_STATE_DIR / CLAUDE_CONFIG_DIR) is raw on
	// purpose: it reaches the user only through `announce`, which sanitizes all of
	// the message, then clips it. An unrecognised UT_CC_MODE value is clipped HERE,
	// so it is sanitized here first. A configured session's state dir is a value
	// from its config file, and no such value is ever echoed: that line names no path.
	const current = settings();
	if (current.refused !== null) {
		const why = refusalNote(current.refused, current.configSource);
		// A session whose mode is known still enforces, with nothing to send with.
		if (current.mode === "enforce") {
			return current.failOpen
				? `usertrust: ENFORCING, but nothing can be sent — ${why}: every tool call proceeds ungoverned (${howToSet("failOpen", true)}), each recorded as a gap in ${watchLogPath()}.`
				: `usertrust: ENFORCING, but nothing can be sent — ${why}: every tool call is blocked.`;
		}
		return `usertrust: watch-only and key-less — ${why}, so nothing is sent to any server: every tool call is recorded as a gap in ${watchLogPath()}.`;
	}
	const records = current.configured
		? "watch.jsonl in the config file's state dir"
		: watchLogPath();
	if (current.mode === "enforce") {
		return current.failOpen
			? `usertrust: ENFORCING — over-budget tool calls are blocked. While the server is unreachable, calls proceed unmetered (${howToSet("failOpen", true)}), each recorded as a gap in ${records}.`
			: `usertrust: ENFORCING — over-budget tool calls are blocked, and so is every tool call while the usertrust server is unreachable (${howToSet("failOpen", true)} lets those through).`;
	}
	const ignored = current.unrecognizedMode;
	const note =
		ignored === undefined
			? `Set ${howToSet("mode", "enforce")} to block over-budget calls.`
			: `${settingName("mode")}=${JSON.stringify(sanitizeThenClip(ignored, 40))} is not a mode: use ${howToSet("mode", "enforce")} to block over-budget calls.`;
	return `usertrust: watch-only — nothing is blocked. Calls that would have been blocked, and calls that could not be metered, are recorded in ${records}. ${note}`;
}

/**
 * When this plugin's transcript state (`dir`, its `transcripts` directory) was first made, in
 * ms: `since`, published once at `now` if it has none, and never moved (transcript.mjs
 * `firstRun`).
 */
export async function stateFirstRun(dir, now) {
	const path = join(dir, "since");
	const read = () =>
		readRegular(path, READ_BOUND.small).catch((err) => {
			if (err?.code === "ENOENT") return null;
			throw err;
		});
	let text = await read();
	if (text === null) {
		await publishOnce(path, new Date(now).toISOString());
		text = await read();
	}
	const at = Date.parse(text ?? "");
	if (!Number.isFinite(at)) throw new Error("not a time");
	return at;
}

/**
 * When a session was first metered in this state, in ms, never earlier than the state's own time
 * (`stateFirstRun`): `since-session/<session>`, published once and never moved. THE one place
 * that sets it, for every path that stamps it (transcript.mjs `sessionFirstRun`, and every watch
 * record that names a session, `stampSessionSeen`), so they share one rule:
 * - a session first stamped now is stamped at `now` (the caller's one clock read, or the
 *   record's own time), and the state's time with it if the state has none;
 * - a session this state already holds a cursor for (`<session>__*.json`) was metered before
 *   per-session times existed: it gets the state's time, so a response it left unposted is
 *   still posted.
 */
export async function sessionFirstRunAt(dir, sessionId, now) {
	const floor = await stateFirstRun(dir, now);
	const path = join(dir, "since-session", sanitize(sessionId));
	const read = () =>
		readRegular(path, READ_BOUND.small).catch((err) => {
			if (err?.code === "ENOENT") return null;
			throw err;
		});
	let text = await read();
	if (text === null) {
		await mkdir(join(dir, "since-session"), { recursive: true, mode: 0o700 });
		const prefix = `${sanitize(sessionId)}__`;
		const known = (await readdir(dir)).some((n) => n.startsWith(prefix) && n.endsWith(".json"));
		await publishOnce(path, new Date(known ? floor : now).toISOString());
		text = await read();
	}
	const at = Date.parse(text ?? "");
	if (!Number.isFinite(at)) throw new Error("not a time");
	return Math.max(floor, at);
}

/**
 * The first hook that touches a session in this state stamps when that session was first
 * metered, whatever it does: a hook that only writes a gap, a refusal or a deferral counts.
 * Metering was ON then, and failing, so what the session wrote after it is a gap to be posted,
 * never "before metering" (transcript.mjs `sessionFirstRun`, which reads this). Both times are
 * published once, whole, at the record's own time: the state's first-run time
 * (`transcripts/since`) if it has none, and the session's (`transcripts/since-session/<id>`).
 * Transcript mode only (estimate mode keeps no transcript state). Never throws: a stamp that
 * cannot be made is said on stderr, and the next hook that reaches the session's state stamps it.
 */
async function stampSessionSeen(session, at) {
	if (typeof session !== "string" || session === "" || session === "unknown") return;
	if (usageMode() !== "transcript") return;
	try {
		const dir = join(stateRoot(), "transcripts");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await sessionFirstRunAt(dir, session, Date.parse(at));
	} catch (err) {
		say(
			`usertrust: could not stamp when this session was first metered (${err?.code ?? (err instanceof Error ? err.message : String(err))})`,
		);
	}
}

/**
 * The watch record of the responses a session wrote before it was metered (transcript.mjs
 * `recordPreMetering`): counts only, never billed, and never a gap. Every reader of the gap
 * figure counts `gap` records alone, so this kind stays out of it by construction.
 */
export const PRE_METERING = "pre-metering";

/**
 * The watch record of a subagent id that names no agent type and has no transcript
 * (transcript.mjs `noteNoTranscriptAgent`): once per agent, the hook and tool it arrived
 * with, no content. Nothing of such an agent's usage can be read, and what it is cannot be
 * told from the plugin's side; the record is what a measurement can count. Never a gap.
 */
export const NO_TRANSCRIPT_AGENT = "no-transcript-agent";

/**
 * Append one watch record (`would_block`, `gap`, `deferred`, `pre-metering` or `no-transcript-agent`) as a JSON line, with the time,
 * session, agent and tool. Never throws: a record that cannot be written is said
 * on stderr, and the tool call proceeds either way. Returns whether the record was
 * written, so no note claims a record that is not there.
 */
export async function recordWatchEvent(event) {
	// `started` is when the EVENT'S OWN CALL began; `at` is when this record was written. EVERY
	// caller must say its own `started` (an ISO time), or `null` when it is not known. There is
	// no default: this hook's start is the call's start only for a PreToolUse event, and a
	// default of it stamped other writers' records with the Stop's time, which could land the
	// event in a later job while the job it belonged to read clean. An omitted `started` is
	// UNKNOWN (null), which counts against every job.
	const at = new Date().toISOString();
	const line = JSON.stringify({
		at,
		...event,
		started: event.started === undefined ? null : event.started,
	});
	let written = false;
	try {
		await mkdir(stateRoot(), { recursive: true });
		await appendRegular(watchLogPath(), `${line}\n`);
		written = true;
	} catch (err) {
		say(
			`usertrust: could not write a watch record to ${watchLogPath()} (${err instanceof Error ? err.message : String(err)}): ${line}`,
		);
	}
	// The hook ran, for this session, whether or not its record could be written: the session
	// was metered from here on. A failed append must not leave what follows to be read as
	// written before metering (never posted). `stampSessionSeen` never throws.
	await stampSessionSeen(event.session, at);
	return written;
}

// Every hook gets a wall-clock budget inside the time Claude Code gives it, so a
// slow server makes a hook give up cleanly instead of being killed mid-write. The
// hook's start is launch.mjs's (`launch`): for a configured session's child, its
// parent's start, so the budget counts the time it took to start the child.
let hookStart = Date.now();
/** Every hook's budget but SessionEnd's: well inside hooks.json's 15 s timeout. */
export const HOOK_BUDGET_MS = 10_000;
let hookBudgetMs = HOOK_BUDGET_MS;

const SESSION_END_DEFAULT_MS = 1_500;
/**
 * What node takes to start the hook before its budget starts, and to exit. A
 * configured session's child starts within the budget: it counts from its parent's start.
 */
const SESSION_END_MARGIN_MS = 300;

/**
 * SessionEnd's budget. Claude Code gives SessionEnd hooks far less time than any
 * other: "SessionEnd hooks have a default timeout of 1.5 seconds", "Timeouts set
 * on plugin-provided hooks don't raise the budget", and
 * `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`, in milliseconds, overrides it
 * (https://code.claude.com/docs/en/hooks#sessionend). Less the start-up margin,
 * and never more than any other hook's budget.
 */
export function sessionEndBudgetMs(env = hostEnv()) {
	const raw = env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS ?? "";
	const configured = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : SESSION_END_DEFAULT_MS;
	return Math.max(0, Math.min(configured, HOOK_BUDGET_MS) - SESSION_END_MARGIN_MS);
}

/** This hook's budget, counted from its start (SessionEnd: `sessionEndBudgetMs`). */
export function useHookBudget(ms) {
	hookBudgetMs = ms;
}

/** A share of this hook's budget: the time limits of its steps scale with it. */
export function budgetShare(fraction) {
	return Math.floor(hookBudgetMs * fraction);
}

/**
 * When this hook started (epoch ms): the moment it RECEIVED the call. For a configured
 * session's child, that is its parent's start (`launch`). A job is resolved at this time
 * and no later, so a `usertrust-job` switch that lands while the hook awaits a health
 * probe or a log read cannot move the call to the new job.
 */
export function hookStartedAt() {
	return hookStart;
}

/** Milliseconds left in this hook's budget (negative once it is spent). */
export function timeLeft() {
	return hookStart + hookBudgetMs - Date.now();
}

export function sanitize(part) {
	return String(part ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** What a server's transferId must be to name a hold's file (`isTransferId`). */
const TRANSFER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Whether a server's transferId can name a hold's file AS IT IS: 1 to 128 of
 * `A-Z a-z 0-9 _ -` (usertrust-server mints `tx_<base36 time>_<8 hex>`). It is
 * checked at every authorize answer, and a hold whose id fails it is never
 * recorded. Never sanitized into a name instead: a lossy mapping would let two
 * ids share one hold's file.
 */
export function isTransferId(value) {
	return typeof value === "string" && TRANSFER_ID.test(value);
}

/**
 * Path of one hold's pending file: `<session>__<agent>__<call>.<transferId>.json`,
 * the call being the toolUseId, or the transferId when the host sends none. It is
 * keyed by the TRANSFER, not the call alone: a call can have two holds at once (a
 * resumed call's earlier hold, being ended, and its fresh one), and each claim,
 * settle and journal entry must belong to exactly one of them. The transfer id
 * goes in as it is (`isTransferId`, or this throws), and the `.` before it is a
 * character neither it nor `sanitize` ever contains: no two holds share a name,
 * and no such name can equal a 1.4.0 per-call name (`<session>__<agent>__<call>.json`).
 */
export function holdFilePath(sessionId, agentId, entry) {
	if (!isTransferId(entry.transferId)) {
		throw new Error("a transferId that is not a valid id cannot name a hold's file");
	}
	const call = entry.toolUseId ?? entry.transferId;
	return join(
		stateDir(),
		`${sanitize(sessionId)}__${sanitize(agentId)}__${sanitize(call)}.${entry.transferId}.json`,
	);
}

/**
 * A name another hold's file already has. A record is never written over another
 * file: the fresh hold is given back instead, and the call refused.
 */
export class HoldNameTaken extends Error {
	constructor(path) {
		super(`another hold's file already has this hold's name (${basename(path)})`);
		this.name = "HoldNameTaken";
		this.code = "EEXIST";
	}
}

/**
 * Record a pending hold as its own file (`holdFilePath`), atomic AND exclusive
 * (`publishExclusive`: link(), which never replaces a file already there, as a
 * rename would; an exclusive create on a filesystem without hard links). A name
 * already taken throws `HoldNameTaken`, and that file is left untouched. The agent id is stored in the
 * file body so a whole-session sweep can recover which agent owns the hold.
 * Every hold is marked `gate: 1` (`isGated`) in this same atomic write, never
 * later. The file is the user's alone (0600), as every file in the state dir is.
 */
export async function recordPending(sessionId, agentId, entry, { settling = false } = {}) {
	const live = holdFilePath(sessionId, agentId, entry);
	const path = settling ? settlingPath(live) : live;
	await mkdir(stateDir(), { recursive: true });
	try {
		await publishExclusive(
			path,
			JSON.stringify({
				gate: 1,
				toolUseId: entry.toolUseId ?? null,
				transferId: entry.transferId,
				agentId: String(agentId ?? "main"),
				// The session, as given, never read back from the file name: a session id may itself
				// contain the name's `__` separator (`sweepReleasing` places a record's gaps by it).
				sessionId: String(sessionId),
				// When the CALL was received, kept on EVERY hold whether or not the server honours
				// `job`: a give-back at Stop that has to write a gap places it by this time, never
				// by the Stop's own.
				...(typeof entry.startedAt === "string" ? { startedAt: entry.startedAt } : {}),
				// Persist the authorize-time input estimate so settle can price both
				// legs. Without it, post-tool-use sent only outputTokens and a large
				// result priced above the 1-token hold.
				...(typeof entry.estimatedInputTokens === "number"
					? { estimatedInputTokens: entry.estimatedInputTokens }
					: {}),
				// The hold's life as its authorize knew it (pre-tool-use.mjs `holdLifeField`): a
				// `.settling` record of it is stale only after that (transcript.mjs `staleSettlingAfter`).
				...(Number.isSafeInteger(entry.holdTtlMs) ? { holdTtlMs: entry.holdTtlMs } : {}),
				// When the hold's life ends, on this machine's clock (`holdExpiresAt`): past it, no
				// settle is sent (`holdExpired`).
				...(Number.isSafeInteger(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
				// Which server and tenant made the hold: never the key itself.
				...tenantBinding(),
				// A transcript-mode hold also records what it will settle: the model it
				// was authorized at, the transcript message ids assigned to it, and their
				// summed counts. An estimate hold records its model alone (`estimateHoldModel`).
				...(entry.usage === "transcript" ? transcriptHoldFields(entry) : estimateHoldModel(entry)),
				// The job labels this hold was authorized with: what its settle names and what
				// a replacement hold must carry (the labels belong to the HOLD, not the clock).
				...jobHoldFields(entry),
			}),
			{ mode: 0o600 },
		);
	} catch (err) {
		if (err?.code === "EEXIST") throw new HoldNameTaken(path);
		throw err;
	}
	return path;
}

/**
 * When a hold's call began, as a gap record about the hold states it (`started`): the
 * hold's usage start, else the time the call was received. That is where coverage places
 * the hold's own records too (job-log.mjs `fromRecord`), so its gap lands in the same job.
 * With NEITHER (an older hold) the time is UNKNOWN: null, which counts against every job.
 * It is never the time of the hook writing the gap, which could put it in a later job.
 */
export function callStart(held) {
	if (typeof held.usageFrom === "string") return held.usageFrom;
	return typeof held.startedAt === "string" ? held.startedAt : null;
}

/**
 * When transcript usage a gap stands for began, by the one rule every such gap is dated by: the
 * start its labels give only when they name a JOB (a server that honours `job` labelled it, and
 * its messages were then one job interval); else null, a gap that may belong to any job. With no
 * job label, a window or a group was never split by job (the server does not honour `job`, or the
 * job log cannot be trusted, `jobState: "invalid"`), so any start would place the gap in one job
 * and leave an earlier one clean. `labels` is a hold record, a vehicle's labels or a group's.
 */
export function windowStart(labels) {
	return typeof labels?.job === "string" &&
		labels.job !== "" &&
		typeof labels.usageFrom === "string"
		? labels.usageFrom
		: null;
}

/**
 * The start of the usage a hold's gap stands for: a transcript hold that carries a window, its
 * window's (`windowStart`); any other hold, its call's (`callStart`): an estimate hold's usage is
 * the call itself, and an empty hold carries none.
 */
export function holdUsageStart(held) {
	// A pending hold's listing says `usage: "transcript"`; a settle-attempted one's, `transcript`.
	const transcript = held.usage === "transcript" || held.transcript === true;
	return transcript && (held.assignedIds?.length ?? 0) > 0 ? windowStart(held) : callStart(held);
}

/**
 * A give-back of a hold whose call RAN (or may have) without a confirmed charge is a GAP:
 * metered usage the ledger cannot vouch for. `started` is when its usage began
 * (`holdUsageStart`): an estimate hold's call, so a job switch that lands later cannot move it
 * to another job; a transcript hold's window, by the one rule. Returns whether the gap was
 * written.
 */
export async function recordUnconfirmedCall(sessionId, held, releaseClass) {
	return recordWatchEvent({
		kind: "gap",
		mode: guardMode(),
		session: sessionId,
		agent: held.agentId ?? "main",
		// The hold it is about, so a record of the same hold elsewhere (its settle's, a deferral's)
		// joins it.
		...(typeof held.transferId === "string" ? { transferId: held.transferId } : {}),
		tool: "(unconfirmed)",
		reason:
			releaseClass === "call-ran"
				? "the call ran and its charge is unconfirmed (its settle went unanswered)"
				: "the call may have run and was never charged (no PostToolUse settle)",
		releaseClass,
		started: holdUsageStart(held),
	});
}

/**
 * A settle or give-back of a hold, or a remainder's post, that ended other than `settled` or
 * `returned`, written down as a gap (`kind: "gap"`), so watch.jsonl alone carries every one.
 * - `phase`: settle, release, remainder or abandon.
 * - `outcome`: `unknown` (this hook's own timer aborted the request, which may yet land),
 *   `failed`, `claimed`, `unresolved`, `released` or `deferred`.
 * - `transferId`, when the hold is known: a deferral of the same hold names it too
 *   (`recordBreakerSkip`), and its settle's outcome decides it.
 * A `skipped` ending (another hook is settling the hold, and writes its own) and a `denied` one
 * (a budget refusal, recorded as such) are not written. Never throws; returns whether the
 * record was written.
 */
export async function recordSettleGap({
	phase,
	outcome,
	session,
	agent,
	transferId,
	reason,
	started,
	...extra
}) {
	return recordWatchEvent({
		kind: "gap",
		mode: guardMode(),
		phase,
		outcome,
		session,
		agent: agent ?? "main",
		...(typeof transferId === "string" ? { transferId } : {}),
		reason: sanitizeReason(reason, outcome).slice(0, MAX_NOTE_CHARS),
		started,
		...extra,
	});
}

/**
 * A request's failure as an outcome: `failed` only when it provably never reached the server
 * (`TransportError.unsent`), so nothing can have landed; else `unknown`, as the server may yet
 * act on it (this hook's own timeout, or a connection dropped after the request went out).
 */
export function failureOutcome(err) {
	return err?.unsent === true && err?.timedOut !== true ? "failed" : "unknown";
}

/** The reason every record of a hook that skipped the network under an open breaker gives. */
export const BREAKER_OPEN = "breaker-open";

/**
 * The one record of a hook that skipped the network because the breaker is open
 * (`breakerOpen`): its `phase` is the hook, its `outcome` `deferred`, and `transferIds` the
 * holds it left untouched (none for PreToolUse, whose call made none). `kind` says what that
 * deferral is worth: `deferred` when a later hook of the session settles it all, `gap` when
 * none will (an estimate-mode call, or SessionEnd). Returns whether it was written.
 */
export async function recordBreakerSkip({
	kind,
	phase,
	session,
	agent,
	tool,
	transferIds,
	started,
}) {
	return recordWatchEvent({
		kind,
		mode: guardMode(),
		phase,
		outcome: "deferred",
		session,
		agent: agent ?? "main",
		...(tool === undefined ? {} : { tool }),
		...(transferIds === undefined ? {} : { transferIds }),
		reason: BREAKER_OPEN,
		started,
	});
}

/**
 * A settle point (Stop, SubagentStop, SessionEnd) under an open breaker: nothing is sent, and
 * nothing is touched, no hold claimed, no window, no cursor. Its one record names the holds it
 * leaves (a listing reads them, and changes nothing): `kind` deferred when a later hook of the
 * session settles them, or gap at SessionEnd, after which none will unless the session is
 * resumed. `agent` scopes it to one subagent's holds; null, the whole session's.
 */
export async function skipSettlePoint({ kind, phase, session, agent }) {
	// The pending holds, and those whose settle was attempted (`.settling`, `.releasing`): every
	// hold this skip leaves, once each.
	const held = [
		...new Map(
			[...(await listPending(session, agent)), ...(await settlingRecords(session, agent))].map(
				(entry) => [entry.transferId, entry],
			),
		).values(),
	];
	const recorded = await recordBreakerSkip({
		kind,
		phase,
		session,
		agent: agent ?? "main",
		transferIds: held.map((entry) => entry.transferId),
		started: null,
	});
	const after =
		kind === "gap"
			? "and the session is ending: unless it is resumed, no later hook settles them"
			: "for the first hook after it closes";
	say(
		`usertrust: the server is not answering (its breaker is open): ${held.length} hold(s), and the transcript usage no hold carries, are left untouched, ${after}${recorded ? ` (recorded as ${kind === "gap" ? "a gap" : "deferred"})` : ""}`,
	);
}

/** Errors that mean the state dir's filesystem cannot make hard links. */
export const LINKLESS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

/**
 * Publish `content` at `path` unless something is there already: by link(2), which
 * never replaces a name, so it is whole the moment it exists — on a filesystem
 * without hard links, by an exclusive create.
 */
export async function publishOnce(path, content) {
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
		await link(tmp, path);
	} catch (err) {
		if (err?.code === "EEXIST") return;
		if (!LINKLESS.has(err?.code)) throw err;
		await writeFile(path, content, { flag: "wx", mode: 0o600 }).catch((exclusive) => {
			if (exclusive?.code !== "EEXIST") throw exclusive;
		});
	} finally {
		await unlink(tmp).catch(() => {});
	}
}

/**
 * Publish `content` at `path` unless a file is there already (EEXIST, thrown): written
 * in full under a temporary name, then linked into place by link(2), which never
 * replaces a name, so it is whole the moment it exists. On a filesystem without hard
 * links (`LINKLESS`), by an exclusive create instead: still never over another file.
 * Published or not, the temporary name goes, so a write that fails (ENOSPC, say, or
 * a name already taken) leaves no partial file.
 */
export async function publishExclusive(path, content, { mode } = {}) {
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	const options = mode === undefined ? {} : { mode };
	try {
		await writeFile(tmp, content, { ...options, flag: "wx" });
		try {
			await link(tmp, path);
		} catch (err) {
			if (!LINKLESS.has(err?.code)) throw err;
			await writeFile(path, content, { ...options, flag: "wx" });
		}
	} finally {
		await unlink(tmp).catch(() => {});
	}
}

/**
 * The bounds the plugin reads files under. A file whose size is naturally bounded is read
 * whole by `readRegular`, and a bound far above its real size refuses a file that is not what
 * it should be (a refused read fails as an unreadable one does, so a real file never reaches
 * it):
 * - `small`: one value: a marker, a stamp, a lock's owner, a session's notice state, the
 *   SessionStart mark. Each is under 200 bytes.
 * - `record`: JSON that carries lists or maps: a transcript cursor (two lists of at most
 *   ID_HISTORY ids, 355 KB measured), a hold, the capabilities cache, the job-capability map
 *   (one entry per server URL, never pruned), a subagent's meta file.
 * An append-only LOG (a session's job log, the vault's audit logs, watch.jsonl) only grows:
 * no ceiling on it is ever right, so it is never read whole. `eachLine` streams it instead,
 * and `line` bounds one line of it (the memory a read of any size holds).
 */
export const READ_BOUND = Object.freeze({
	small: 4 * 1024,
	record: 64 * 1024 * 1024,
	line: 16 * 1024 * 1024,
});

/** How much of a log `eachLine` reads at a time. */
const LINE_CHUNK_BYTES = 1024 * 1024;

function refused(path, code, why) {
	return Object.assign(new Error(`${path}: ${why}`), { code });
}

/**
 * Open `path` to read it, never waiting: non-blocking, so a FIFO (or a symlink to one) in a
 * file's place cannot hang the hook, and then only a regular file, else ENOTREG. Returns the
 * handle and its stat; the caller closes the handle. The ONE way the hooks open a file they
 * read (tests/key-rejected.test.ts holds them to it).
 */
export async function openRegular(path) {
	const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw refused(path, "ENOTREG", "not a regular file");
		return { handle, info };
	} catch (err) {
		await handle.close().catch(() => {});
		throw err;
	}
}

/**
 * `readFile(path, "utf-8")`, through `openRegular`, and refused (EFBIG) past `bound` bytes
 * (`READ_BOUND`). Throws as readFile does, so ENOENT is still "not there"; anything else is
 * unreadable to its caller. Reads at most the size it found, so a file growing meanwhile is
 * read to that size.
 */
export async function readRegular(path, bound) {
	const { handle, info } = await openRegular(path);
	try {
		if (info.size > bound) throw refused(path, "EFBIG", `over ${bound} bytes`);
		const buffer = Buffer.alloc(info.size);
		let read = 0;
		while (read < buffer.length) {
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.toString("utf-8", 0, read);
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Stream the append-only log at `path` line by line, through `openRegular` (non-blocking, a
 * regular file only): memory holds one chunk and one line, whatever the log's size. Calls
 * `onLine(text, terminated)` for each line in order:
 * - `text` is the line without its newline, or null for a line longer than `maxLineBytes`,
 *   which is skipped unread (the caller counts it, or refuses the log);
 * - `terminated` is false only for a final fragment with no newline (a write cut short, or one
 *   in flight).
 * An `onLine` that returns false stops the read. The log is read to the size it had when it
 * was opened, so a line appended meanwhile is read next time. Throws as `openRegular` does
 * (ENOENT is "not there").
 */
export async function eachLine(
	path,
	onLine,
	{ maxLineBytes = READ_BOUND.line, chunkBytes = LINE_CHUNK_BYTES } = {},
) {
	const { handle, info } = await openRegular(path);
	try {
		const chunk = Buffer.alloc(Math.max(1, Math.min(chunkBytes, info.size)));
		let parts = []; // the line so far, as copies: `chunk` is reused
		let partBytes = 0;
		let skipping = false; // the line is over maxLineBytes
		let position = 0;
		while (position < info.size) {
			const want = Math.min(chunk.length, info.size - position);
			const { bytesRead } = await handle.read(chunk, 0, want, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			const view = chunk.subarray(0, bytesRead);
			let from = 0;
			for (let end = view.indexOf(0x0a); end !== -1; end = view.indexOf(0x0a, from)) {
				const tail = view.subarray(from, end);
				const line =
					skipping || partBytes + tail.length > maxLineBytes
						? null
						: Buffer.concat([...parts, tail]).toString("utf-8");
				parts = [];
				partBytes = 0;
				skipping = false;
				from = end + 1;
				if (onLine(line, true) === false) return;
			}
			const rest = view.subarray(from);
			if (skipping || rest.length === 0) continue;
			if (partBytes + rest.length > maxLineBytes) {
				skipping = true;
				parts = [];
				partBytes = 0;
			} else {
				parts.push(Buffer.from(rest));
				partBytes += rest.length;
			}
		}
		if (skipping) onLine(null, false);
		else if (partBytes > 0) onLine(Buffer.concat(parts).toString("utf-8"), false);
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Append `text` to `path`, made with `mode` if it is not there, never waiting: opened
 * non-blocking, so a FIFO with no reader in a log's place is ENXIO at once, and one with a
 * reader, or anything else that is not a regular file, is ENOTREG before a byte is written.
 * O_APPEND, as appendFile: each call's text lands whole at the end. The ONE way the hooks
 * append (tests/key-rejected.test.ts holds them to it).
 */
export async function appendRegular(path, text, { mode = 0o600 } = {}) {
	const handle = await open(
		path,
		constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NONBLOCK ?? 0),
		mode,
	);
	await writeThenClose(path, handle, text);
}

/**
 * Write `text` through `handle` (a regular file only), then close it, and throw the FIRST
 * failure of either: a close can report a write that failed late (EIO, ENOSPC), and a write
 * that may not have landed must never read as written.
 */
async function writeThenClose(path, handle, text, { truncate = false } = {}) {
	let failure;
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw refused(path, "ENOTREG", "not a regular file");
		if (truncate) await handle.truncate(0);
		await handle.writeFile(text);
	} catch (err) {
		failure = err;
	}
	try {
		await handle.close();
	} catch (err) {
		failure ??= err;
	}
	if (failure !== undefined) throw failure;
}

/**
 * Whether a hold was recorded under the settle-attempt gate: its file carries
 * `gate: 1`. Such a hold's settle is claimed (`.json` → `.settling`) before it is
 * sent, so it is settled at most once. A hold an earlier release recorded has no
 * mark. That release kept a hold whose settle posted and lost its answer as a
 * pending `.json`, so the hold may have been charged already. Any other value,
 * including a later format's, is treated the same way. Such a hold is never
 * paired with a call by a host that sends no tool_use_id (`takePendingEntry`) and
 * never re-authorized after a 404 (post-tool-use.mjs `settleEstimateHold`): Stop
 * only gives it back.
 */
export function isGated(entry) {
	return entry?.gate === 1;
}

/**
 * Whether the plugin KNOWS no call ran behind a hold, the one case it gives a hold back as
 * `unused` and writes no call gap: a claim made only to END a deferred call's hold
 * (`.releasing`, `intent: "release"`), unless the hold is marked as one whose call ran (`ran`,
 * `quarantineHold`): a hold PostToolUse found the breaker open for, retired by a resumed call,
 * keeps that mark in its `.releasing` body, and its call ran.
 */
export function noCallRan(held) {
	return held?.intent === "release" && held.ran !== true;
}

/**
 * The hold a tool call already has. Claude Code fires PreToolUse again for the SAME
 * tool call when a deferred call resumes (hooks reference, "Defer a tool call for
 * later"), and PreToolUse then ends that hold before it reserves afresh. Returns
 * `{ state: "pending", entry }` for its pending record, the entry as `listPending`
 * gives it; `{ state: "settling", entry }` when its settle is under way or was cut
 * off unanswered (`.settling`; the entry is `{ transferId, assignedIds, transcript,
 * path, mtimeMs }`, with the record's tenant binding when it has one); or null,
 * also when the call has no `tool_use_id`.
 * A record counts only if the ids it STORES are this call's: it is found by its
 * body, never by its name. State-file names join ids with "__", so two calls can
 * share a call name (agent `a__b` with tool `c`, and agent `a` with tool `b__c`),
 * and a 1.4.0 record carries a per-call name. The pending record is found exactly as
 * PostToolUse finds the hold it settles (`takePendingEntry`), so PreToolUse ends
 * only a hold this call's PostToolUse would settle.
 */
export async function holdOfCall(sessionId, agentId, toolUseId) {
	if (typeof toolUseId !== "string" || toolUseId === "") return null;
	const entry = await takePendingEntry(sessionId, agentId, toolUseId);
	if (entry !== null) return { state: "pending", entry };
	const settling = (await settlingRecords(sessionId, agentId)).find(
		(record) => record.toolUseId === toolUseId,
	);
	if (settling === undefined) return null;
	const { toolUseId: _call, ...record } = settling;
	return { state: "settling", entry: record };
}

/** A pending hold's settle-attempted path: `<hold>.settling` beside `<hold>.json`. */
function settlingPath(livePath) {
	return `${livePath.slice(0, -".json".length)}.settling`;
}

/**
 * Mark an estimate hold settle-attempted BEFORE its one settle: touch it, then
 * rename its `.json` to `.settling` atomically — the gate a transcript hold's
 * settle already passes (transcript.mjs `settleTranscriptHold`). `listPending`
 * lists `.json` only, so no later hook can pick the hold again: not even a
 * PostToolUse whose host sent no tool_use_id, which takes the OLDEST hold. Stop
 * only gives a `.settling` estimate hold back (`cleanup`); nothing settles it
 * again. `live` is the pending file as its listing found it (`entry.path`): the
 * claim names one hold, never whatever file a call's name holds now. Returns the
 * `.settling` path, or null when another hook took it first.
 */
/**
 * Claim a hold ONLY to end it: a resumed call's earlier hold, whose call was DEFERRED and never
 * ran. It is renamed straight into `.releasing`, a name that carries the intent, so Stop gives
 * it back as `unused` with no gap, and no state between the claim and the intent exists to be
 * caught by a Stop or a kill. (Marking the `.json` first would let a PostToolUse claim inherit
 * the mark.) Returns the claimed path, or null when another hook claimed the hold first.
 */
export async function claimForRelease(live) {
	const now = new Date();
	await utimes(live, now, now).catch(() => {});
	const target = `${live.slice(0, -".json".length)}.releasing`;
	try {
		await rename(live, target);
	} catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
	return target;
}

/**
 * Take a pending hold out of the reach of a call with no `tool_use_id` (`takePendingEntry` pairs
 * only a gated hold, `isGated`): its gate mark dropped, written in place (no rename, which is
 * what failed when a hook needs this). A hold that cannot be rewritten is removed: its hold is
 * then left to the server's sweep, never paired with another call's usage. Returns "ungated",
 * "removed" or "failed". Never throws.
 */
export async function quarantineHold(path) {
	try {
		const { gate: _gate, ...body } = JSON.parse(await readRegular(path, READ_BOUND.record));
		// Its call RAN (PostToolUse found the breaker open): Stop gives it back as `call-ran`.
		// IN PLACE: a temp file and a rename need the directory's write access, which is what
		// failed when quarantine runs. Opened without O_CREAT or O_TRUNC (an existing regular
		// file only, never waiting on a FIFO), truncated and rewritten through that handle.
		const handle = await open(path, constants.O_WRONLY | (constants.O_NONBLOCK ?? 0));
		await writeThenClose(path, handle, JSON.stringify({ ...body, ran: true }), {
			truncate: true,
		});
		return "ungated";
	} catch {
		try {
			await unlink(path);
			return "removed";
		} catch {
			return "failed";
		}
	}
}

export async function claimForSettle(live) {
	const now = new Date();
	await utimes(live, now, now).catch(() => {});
	try {
		await rename(live, settlingPath(live));
	} catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
	return settlingPath(live);
}

/**
 * The `.settling` records of a session (or of one agent): holds whose one settle
 * was attempted, in flight or cut off unanswered. Each is identified by the ids
 * its body stores, never by its name.
 */
async function settlingRecords(sessionId, agentId) {
	const prefix = `${sanitize(sessionId)}__`;
	const wantAgent = agentId == null ? null : sanitize(agentId);
	let names;
	try {
		names = await readdir(stateDir());
	} catch {
		return [];
	}
	const held = [];
	for (const name of names) {
		// `.settling`: its one settle was attempted. `.releasing`: the claim only ENDS a deferred
		// call's hold. The intent is in the NAME the hold was claimed into, so it is atomic with
		// the claim: a Stop or a kill between the two can never read it as a settle attempt.
		const releasing = name.endsWith(".releasing");
		if (!name.startsWith(prefix) || !(releasing || name.endsWith(".settling"))) continue;
		const path = join(stateDir(), name);
		try {
			const body = JSON.parse(await readRegular(path, READ_BOUND.record));
			if (typeof body?.transferId !== "string") continue;
			if (wantAgent !== null && sanitize(body.agentId ?? "main") !== wantAgent) continue;
			const { mtimeMs } = await stat(path);
			held.push(heldOf(path, body, mtimeMs, releasing));
		} catch {
			// Corrupt or concurrently removed — skip.
		}
	}
	return held;
}

/**
 * A settle-attempted or `.releasing` record's entry, as `cleanup` and `sweepReleasing` read it, from
 * its file's `path`, parsed `body` and `mtimeMs`. `releasing`: the record's name is `.releasing`.
 */
function heldOf(path, body, mtimeMs, releasing) {
	return {
		path,
		transferId: body.transferId,
		toolUseId: body.toolUseId ?? null,
		agentId: sanitize(body.agentId ?? "main"),
		// The session the record was made in, as stored (`recordPending`); absent on an older one.
		...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
		...jobHoldFields(body),
		...(typeof body.startedAt === "string" ? { startedAt: body.startedAt } : {}),
		// Why the hold was claimed: `release` when its call was deferred and the claim only
		// serves to end the hold (the hold was claimed into `.releasing`), otherwise a settle attempt.
		...(releasing ? { intent: "release" } : {}),
		// A hold whose call ran though its claim says only release (`noCallRan`).
		...(body.ran === true ? { ran: true } : {}),
		// A windowed hold kept only to be given back, its window's outcome already journalled
		// (pre-tool-use.mjs `keepForRelease`): given back with no class, and no second gap.
		...(body.windowJournalled === true ? { windowJournalled: true } : {}),
		// A kept `.releasing` record whose gaps are written already (`markGapWritten`).
		...(body.gapWritten === true ? { gapWritten: true } : {}),
		assignedIds: Array.isArray(body.assignedIds) ? body.assignedIds : [],
		transcript: body.usage === "transcript",
		// Which server and tenant made the hold (`tenantBinding`), as written.
		...(typeof body.serverUrl === "string" ? { serverUrl: body.serverUrl } : {}),
		...(typeof body.keyHash === "string" ? { keyHash: body.keyHash } : {}),
		// The life its authorize asked for: how long before its record reads as stale.
		...(Number.isSafeInteger(body.holdTtlMs) ? { holdTtlMs: body.holdTtlMs } : {}),
		// How long its settle has been in flight: a claim touches the file first.
		mtimeMs,
	};
}

/**
 * The class a give-back of `held` carries: none for a windowed hold whose window is journalled
 * (`windowJournalled`), `unused` for a claim whose call never ran (`noCallRan`), `call-ran` otherwise.
 */
function releaseClassOf(held) {
	if (held.windowJournalled === true) return undefined;
	return noCallRan(held) ? "unused" : "call-ran";
}

/**
 * The estimate holds of a session (or of one agent) whose one settle was
 * attempted and never answered: `.settling` files without transcript usage. A
 * transcript hold's `.settling` belongs to the transcript journal instead.
 */
async function settlingEstimates(sessionId, agentId) {
	// A `.releasing` hold (claimed only to END a deferred call's earlier hold) is Stop's to give
	// back whatever mode made it: it has no usage by construction, so the transcript/estimate split
	// does not apply, and nothing else (the journal, the sweep) ever reads it.
	return (await settlingRecords(sessionId, agentId)).filter(
		(record) => !record.transcript || record.intent === "release",
	);
}

const COUNT_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"cacheWrite1hTokens",
];

function countOf(value) {
	return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A persisted per-tier REFUSED map (presence is the flag; the value is the raw figure when representable), or undefined. */
function refusedOf(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out = {};
	for (const key of COUNT_FIELDS) {
		const x = value[key];
		if (typeof x === "number" && Number.isFinite(x) && x >= 0) {
			out[key] = Math.min(Math.ceil(x), Number.MAX_SAFE_INTEGER);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * An estimate hold's model, as it was authorized: what PostToolUse authorizes a replacement of
 * the expired hold at (post-tool-use.mjs `settleEstimateHold`). Absent on an older record. And
 * `awaitingTranscript`, on a hold made while its subagent's transcript was not written yet: its
 * PostToolUse rules whether it settles at the estimate (transcript.mjs `resolveAwaitingHold`).
 */
function estimateHoldModel(entry) {
	return {
		...(typeof entry.holdModel === "string" && entry.holdModel !== ""
			? { holdModel: entry.holdModel }
			: {}),
		...(entry.awaitingTranscript === true ? { awaitingTranscript: true } : {}),
	};
}

function transcriptHoldFields(entry) {
	const fields = {
		usage: "transcript",
		holdModel: String(entry.holdModel ?? "unknown"),
		assignedIds: Array.isArray(entry.assignedIds)
			? entry.assignedIds.filter((id) => typeof id === "string")
			: [],
	};
	for (const key of COUNT_FIELDS) fields[key] = countOf(entry[key]);
	// The web searches the hold's responses state, when there are any: its settle sends them again.
	if (countOf(entry.webSearches) > 0) fields.webSearches = countOf(entry.webSearches);
	// The largest single response per tier: a retry of the settle must send it again, or one absurd response hides in the sum.
	const refused = refusedOf(entry.refused);
	if (refused !== undefined) fields.refused = refused;
	// A hold authorized under a key also records the key and the agent type its
	// principal named: what a retry of its settle needs (see transcript.mjs).
	if (typeof entry.idempotencyKey === "string") fields.idempotencyKey = entry.idempotencyKey;
	if (typeof entry.agentType === "string") fields.agentType = entry.agentType;
	return fields;
}

/**
 * List pending holds for a session, oldest first (by mtime). When agentId is a
 * string, only that agent's holds are returned; when it is null, holds for
 * EVERY agent in the session are returned (whole-session sweep). Corrupt or
 * concurrently-removed files are skipped — never brick a hook.
 */
export async function listPending(sessionId, agentId) {
	const prefix = `${sanitize(sessionId)}__`;
	const wantAgent = agentId == null ? null : sanitize(agentId);
	let names;
	try {
		names = await readdir(stateDir());
	} catch {
		return [];
	}
	const entries = [];
	for (const name of names) {
		if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
		const path = join(stateDir(), name);
		try {
			const parsed = JSON.parse(await readRegular(path, READ_BOUND.record));
			if (!parsed || typeof parsed.transferId !== "string") continue;
			// agentId lives in the body; the filename's "__" split is ambiguous
			// because sanitized ids can themselves contain "__".
			const entryAgent = sanitize(parsed.agentId ?? "main");
			if (wantAgent !== null && entryAgent !== wantAgent) continue;
			const { mtimeMs } = await stat(path);
			entries.push({
				entryKey: sanitize(parsed.toolUseId ?? parsed.transferId),
				// The file as found: every claim, settle and clear of this hold goes
				// through it (a 1.4.0 record keeps its per-call name).
				path,
				agentId: entryAgent,
				toolUseId: parsed.toolUseId ?? null,
				transferId: parsed.transferId,
				...(typeof parsed.estimatedInputTokens === "number"
					? { estimatedInputTokens: parsed.estimatedInputTokens }
					: {}),
				...(Number.isSafeInteger(parsed.holdTtlMs) ? { holdTtlMs: parsed.holdTtlMs } : {}),
				...(Number.isSafeInteger(parsed.expiresAt) ? { expiresAt: parsed.expiresAt } : {}),
				// The mark as written, whatever its value: `isGated` judges it.
				...(Object.hasOwn(parsed, "gate") ? { gate: parsed.gate } : {}),
				// A quarantined hold whose call ran (`quarantineHold`).
				...(parsed.ran === true ? { ran: true } : {}),
				...(typeof parsed.serverUrl === "string" ? { serverUrl: parsed.serverUrl } : {}),
				...(typeof parsed.keyHash === "string" ? { keyHash: parsed.keyHash } : {}),
				...(parsed.usage === "transcript"
					? transcriptHoldFields(parsed)
					: estimateHoldModel(parsed)),
				...jobHoldFields(parsed),
				...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
				mtimeMs,
			});
		} catch {
			// Corrupt or vanished entry — skip.
		}
	}
	entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.entryKey < b.entryKey ? -1 : 1));
	return entries.map(({ mtimeMs: _mtimeMs, ...entry }) => entry);
}

/**
 * Find the pending hold for a tool call within one agent's holds. A non-empty
 * toolUseId matches that row or returns null — it must NOT fall through to
 * another tool's reservation. The oldest-entry fallback is only for
 * hosts that omit tool_use_id (missing/null/empty), and it takes the oldest hold
 * recorded under the settle-attempt gate (`isGated`). An unmarked hold, an
 * earlier release's, may have been charged already, so it is never paired with a
 * call: Stop gives it back. Does NOT delete — the caller clears the file only
 * after a successful settle (clearPending), so a failed settle leaves the hold
 * for Stop cleanup.
 */
export async function takePendingEntry(sessionId, agentId, toolUseId) {
	const entries = await listPending(sessionId, agentId);
	if (typeof toolUseId === "string" && toolUseId !== "") {
		return entries.find((entry) => entry.toolUseId === toolUseId) ?? null;
	}
	return entries.find(isGated) ?? null;
}

/**
 * Delete one pending-hold file, by the path its listing found (`entry.path`), so a
 * hook acting on an earlier listing never deletes another hold's file. Idempotent
 * — a missing file is fine.
 */
export async function clearPending(path) {
	try {
		await unlink(path);
	} catch {
		// Already cleared.
	}
}

/**
 * The governance server this hook talks to (`UT_SERVER_URL`, or a config file's
 * `url`): null when a configured session's file was refused, which sends nothing.
 */
function serverBase() {
	return settings().url;
}

/**
 * The url of one of the server's routes (`route`, as `/v1/authorize`): the base's
 * origin and path as the URL parser reads them, then the route. The server matches
 * each route exactly, so the base's text will not do: with a trailing `/` it gave
 * `//v1/authorize`, and with a query it put the route inside the query. Both answer
 * 404, so every call went unmetered, or was blocked in enforce mode. A fragment is
 * never sent. Throws on a base that does not parse, as a fetch of it would.
 */
function routeUrl(route) {
	const url = new URL(serverBase());
	url.pathname = `${url.pathname.replace(/\/+$/, "")}${route}`;
	url.search = "";
	return url.href;
}

/**
 * Which server and tenant this hook talks to, without the key itself: the server's
 * URL, and the first 16 hex digits of the key's SHA-256 (`UT_SERVER_KEY`). Every
 * pending record carries it, so a tool call resumed under another server or key
 * never takes the earlier hold for one of its own (pre-tool-use.mjs `sameTenant`).
 * The URL is the base AS WRITTEN, not as requested (`routeUrl`): a hold recorded
 * under any spelling, by this version or an earlier one, is ended under that same
 * spelling exactly as before.
 */
export function tenantBinding() {
	return {
		serverUrl: serverBase(),
		keyHash: keyHash(settings().key),
	};
}

/**
 * Whether a hold record was made under the server and key this hook talks to
 * (`tenantBinding`). A record without a binding (written before the plugin kept
 * one) is not: its tenant is unknown.
 */
export function sameTenant(entry) {
	const here = tenantBinding();
	return entry.serverUrl === here.serverUrl && entry.keyHash === here.keyHash;
}

/**
 * Whether a hold record NAMES another server or key than this hook's. Every hook
 * is its own process and reads its settings afresh, so the server or key can
 * change between the hook that made a hold and the one that ends it (an edited
 * config file, or environment). Such a hold is never settled, released or given
 * back through this server: it answers 404 for a hold it never made, and the
 * estimate path would then charge the call to this tenant on a fresh hold. A
 * record without a binding names none, and is ended as it always was.
 */
export function boundElsewhere(entry) {
	return (
		typeof entry.serverUrl === "string" && typeof entry.keyHash === "string" && !sameTenant(entry)
	);
}

/** The watch record of a hold dropped unended (`boundElsewhere`): its usage goes unrecorded. */
const ABANDONED = "the hold was made under another server or key";

/**
 * Drop the record of a hold made under ANOTHER server or key, sending this hook's
 * server nothing about it (`boundElsewhere`). The record is claimed first, so only
 * one hook drops it, and the drop is recorded as a gap (`session`, the session's
 * id): any usage it carried goes unrecorded.
 * - A window it carried is then accounted by the journal as unrecorded (assigned
 *   ids whose hold is gone), never posted to this tenant: an under-count of the
 *   other one.
 * - The hold itself is left to its own server's sweep, or the ledger's timeout.
 * Returns false when another hook claimed the record first.
 */
export async function abandonHold(entry, what, session) {
	const claimed = await claimForSettle(entry.path);
	if (claimed !== null) {
		const recorded = await recordWatchEvent({
			kind: "gap",
			mode: guardMode(),
			phase: "abandon",
			session,
			agent: entry.agentId,
			transferId: entry.transferId,
			reason: ABANDONED,
			started: holdUsageStart(entry),
		});
		say(
			`usertrust: ${what} ${entry.transferId} was made under another server or key; nothing about it is sent here, and any usage it carried goes unrecorded${recorded ? " (recorded as a gap)" : ""}`,
		);
		await unlink(claimed).catch(() => {});
	}
	return claimed !== null;
}

// ── The breaker (breaker.mjs) ──

/** The server whose breaker this hook keeps: watch mode, with a server to send to; else none. */
function breakerUrl() {
	const { mode, refused, url } = settings();
	return mode === "watch" && refused === null && typeof url === "string" ? url : null;
}

/**
 * A governance route answered a request (`serverRequest`): a timeout before it was not one of a
 * row. Only a route's answer clears the count. A health answer neither counts nor clears it: a
 * server can answer `/v1/health` while its routes hang (a stuck ledger), and a health answer
 * from each hook's capability probe would reset the count before every route timeout, so the
 * breaker would never open in the very outage it is for. The half-open probe's answer closes an
 * open breaker (`consultBreaker`), a different question: whether the server answers at all.
 */
function answered() {
	const url = breakerUrl();
	if (url !== null) noteAnswer(url);
}

/** This hook's own timer aborted a request after `deadlineMs`: one more timeout. */
function timedOut(deadlineMs) {
	const url = breakerUrl();
	if (url !== null && noteTimeout(url, deadlineMs)) {
		say(
			"usertrust: the server stopped answering (3 timeouts within a minute): its breaker is open for a minute, and until then watch-mode hooks send nothing to it",
		);
	}
}

/**
 * The half-open probe: whether the server answers `/v1/health` at all, any status, within a
 * second and a fifth of this hook's budget (`budgetShare(0.2)`, as the capability probe), so it
 * never takes the time a settle point needs: SessionEnd's whole budget is 1.2 s. An answer is the
 * whole of it, its body read: a server that sends its headers and then stalls has not answered.
 * A redirect is such an answer, as it came, never followed: the probe asks only whether the server
 * answers. Null when there is no time to ask at all: the probe did not run, and decides nothing
 * (breaker.mjs `consultBreaker`). Not counted as a timeout: it is the breaker's own question.
 */
async function healthAnswers() {
	const timeoutMs = Math.min(1_000, budgetShare(0.2), timeLeft());
	if (!(timeoutMs > 0)) return null;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(routeUrl("/v1/health"), {
			signal: controller.signal,
			...NO_REDIRECT,
		});
		await response.arrayBuffer();
		return true;
	} catch {
		return false;
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Whether this hook must leave the network alone: the host's breaker for its server is open
 * (breaker.mjs). Watch mode only, and consulted ONCE, at the hook's start: a hook that starts
 * closed sends everything it would have sent, timeouts and all, even when they open the
 * breaker for the hooks after it. Stopping mid-hook would leave a hold claimed and never sent,
 * and an unkeyed claim is never retried: usage that happened would read as usage that did not.
 * Enforce never reads it.
 */
export async function breakerOpen() {
	const url = breakerUrl();
	if (url === null) return false;
	const verdict = await consultBreaker(url, healthAnswers);
	if (verdict.note !== undefined) {
		say(
			`usertrust: the breaker's directory is refused (${verdict.note}): it reads closed, and this hook sends as usual`,
		);
	}
	if (verdict.reopened === true) {
		say("usertrust: the server still does not answer: its breaker stays open for another minute");
	}
	if (verdict.unprobed === true) {
		say(
			"usertrust: the server's breaker is past its minute, but this hook has no time left to probe it: it sends nothing, and the next hook probes",
		);
	}
	return verdict.state === "open";
}

/**
 * POST to the governance server. `timeoutMs` bounds the whole exchange (5 s
 * unless the caller passes less); a spent budget throws without a request. An
 * answer and a timeout are counted by the breaker (watch mode, `breakerOpen`): an answer once
 * its body is read, so headers and then a stall count as the timeout they end in.
 *
 * One same-origin 307 or 308 is followed (`fetchServer`); any other 3xx is the server's answer,
 * read by its status as any other that is not a 200. Once the first response is in, the request
 * was sent: no ending after it can say it was not, as the server may have acted on it.
 */
export async function serverRequest(path, body, { timeoutMs = 5000 } = {}) {
	const { refused, key } = settings();
	// A refused config file: no request at all, and its fixed reason is the gap's.
	if (refused !== null) throw new TransportError(refused, { unsent: true });
	if (!(timeoutMs > 0)) throw new TransportError("hook time budget spent", { unsent: true });
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	let sent = false;
	try {
		const response = await fetchServer(
			routeUrl(path),
			{
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
				body: JSON.stringify(body),
				signal: controller.signal,
			},
			() => {
				sent = true;
			},
		);
		const text = await response.text();
		answered();
		let json = null;
		try {
			json = text === "" ? null : JSON.parse(text);
		} catch {
			json = null;
		}
		return { status: response.status, json };
	} catch (err) {
		const aborted = controller.signal.aborted;
		if (aborted) timedOut(timeoutMs);
		throw new TransportError(err instanceof Error ? err.message : String(err), {
			timedOut: aborted,
			unsent: !aborted && !sent && neverSent(err),
		});
	} finally {
		clearTimeout(timeout);
	}
}

// ── What the server honours ──

let capabilitiesRead;
/** The longest hold the server lets an authorize ask for (`/v1/health` `maxHoldTtlMs`), or null. */
let healthMaxHoldTtlMs = null;

/** The capability sets built from a health answer whose list was not a list of strings. */
const MALFORMED_LISTS = new WeakSet();

/**
 * Whether the health answer `capabilities` came from carried a `capabilities` value that was
 * not a list of strings (a non-list, or a list with a non-string in it). The Set itself holds
 * only the strings that were readable, so a caller that must not act on a half-readable answer
 * (`job-log.mjs` `probeJobType`) asks this first. A missing list is an older server's, not
 * malformed.
 */
export function capabilityListMalformed(capabilities) {
	return MALFORMED_LISTS.has(capabilities);
}

/**
 * Read the capabilities AGAIN, discarding a cached UNKNOWN. serverCapabilities() caches
 * its answer for the hook process, which is right for a settled answer but wrong for a
 * transient failure: a health probe that failed once would otherwise stay "unknown" for
 * every later call of the hook. Only an unknown answer is retried; a known one is kept.
 */
export async function refreshUnknownServerCapabilities() {
	const current = await serverCapabilities();
	if (current !== null) return current;
	capabilitiesRead = undefined;
	return serverCapabilities();
}

/**
 * The closed list of job types (usertrust-server's `job-type` capability; core's `JOB_TYPES`):
 * what KIND of work a job was. A label like the job itself, never a payer. A new type is a
 * deliberate change here, in core and in the CHANGELOG, never free text.
 */
export const JOB_TYPES = [
	"feature",
	"bugfix",
	"review",
	"test",
	"docs",
	"ops",
	"research",
	"other",
];
/** Who declared a type: `explicit` (a person ran the command) or `agent` (the agent did, on the plugin's instruction). */
export const TYPE_SOURCES = ["explicit", "agent"];

/**
 * Which job labels a record carries, off a hold's entry or its file: strings only,
 * so a corrupt file can never put a non-string into a request. Absent keys stay
 * absent (a hold authorized without the `job` capability records none).
 * A type is carried only as the server would accept it: on a job, from the closed list;
 * a source only beside a type. A file that says otherwise loses the type, never the job.
 * An older hold file has no type fields and reads exactly as before.
 */
export function jobHoldFields(entry) {
	const out = {};
	for (const key of ["job", "jobState", "usageFrom", "usageTo"]) {
		if (typeof entry?.[key] === "string" && entry[key] !== "") out[key] = entry[key];
	}
	if (out.job !== undefined && JOB_TYPES.includes(entry?.jobType)) {
		out.jobType = entry.jobType;
		if (TYPE_SOURCES.includes(entry?.typeSource)) out.typeSource = entry.typeSource;
	}
	return out;
}

/** `labels` without a job type or its source: what a server that does not list `job-type` is sent. */
export function withoutJobType(labels) {
	const { jobType: _jobType, typeSource: _typeSource, ...rest } = labels ?? {};
	return rest;
}

// Under jobs/, beside the logs: the state dir's top level lists holds, and a server that
// never offered `job` must leave it exactly as it was.
/**
 * Replace `path` with `text` ATOMICALLY: a temp file in the same directory, then rename(2) over
 * the name. A reader sees the old content or the new, never an empty or half-written file
 * (writeFile truncates in place first). `beforeCommit` is a test seam between the two steps.
 */
export async function writeFileAtomic(path, text, { mode = 0o600, beforeCommit } = {}) {
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, text, { flag: "wx", mode });
		await beforeCommit?.();
		await rename(tmp, path);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

const JOB_CAPABILITY_FILE = join("jobs", "capability.json");
const JOB_TYPE_CAPABILITY_FILE = join("jobs", "type-capability.json");
let jobCapableRead;
let jobTypeCapableRead;

/**
 * One capability bit, remembered per server URL under jobs/ (`file`): `capabilities` as
 * `serverCapabilities` resolved them (null when the probe failed, then the remembered bit
 * answers). A probe that ANSWERS always overwrites the remembered bit.
 */
async function rememberedCapability(file, name, capabilities) {
	const path = join(stateDir(), file);
	const url = serverBase();
	let known = {};
	try {
		const parsed = JSON.parse(await readRegular(path, READ_BOUND.record));
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) known = parsed;
	} catch {
		// unreadable or absent: nothing remembered
	}
	if (capabilities === null) return known[url] === true;
	const honoured = capabilities.has(name);
	if (known[url] !== honoured && (honoured || known[url] !== undefined)) {
		try {
			await mkdir(join(stateDir(), "jobs"), { recursive: true, mode: 0o700 });
			await writeFileAtomic(path, JSON.stringify({ ...known, [url]: honoured }));
		} catch {
			// the bit is a convenience: a failed write loses only the memory
		}
	}
	return honoured;
}

/**
 * Whether the server honours the `job` capability (job, jobState, usageFrom, usageTo).
 * An older server's schemas STRIP those keys in silence, so they are sent only to a
 * server known to honour them. Unlike an idempotency key, sending them to a server
 * that does not is HARMLESS (the record is simply untagged, and the coverage check
 * reports the untagged record as a known gap), so this one bit may be remembered per
 * server URL for the case where the health probe fails: losing attribution to a
 * probe timeout is the silent loss this exists to avoid. The idempotency-key and
 * release capabilities are NEVER cached: a stale "honoured" there double-posts.
 * A probe that ANSWERS always overwrites the remembered bit.
 */
export function jobCapable(capabilities) {
	jobCapableRead ??= rememberedCapability(JOB_CAPABILITY_FILE, "job", capabilities);
	return jobCapableRead;
}

/**
 * Whether the server honours `job-type` (jobType, typeSource beside a job). Remembered per URL
 * exactly as `jobCapable`'s bit, in its own file, for the same reason: a type sent to a server
 * that strips it is harmless (the record is untyped), and a probe that timed out must not drop
 * the type of a job the server would have recorded. It is a SEPARATE bit: a server may honour
 * `job` and not `job-type`, and then the job is sent and the type is not.
 */
export function jobTypeCapable(capabilities) {
	jobTypeCapableRead ??= rememberedCapability(JOB_TYPE_CAPABILITY_FILE, "job-type", capabilities);
	return jobTypeCapableRead;
}

/**
 * What the last `/v1/health` answer said besides the list: the server's `version` as sent (free
 * text: callers keep only a plain version, server-drift.mjs `plainVersion`), and whether it
 * stated `capabilities` as a list at all. Unset until an answer is read.
 */
let healthFacts = { version: undefined, listed: false };
export function serverHealthFacts() {
	return healthFacts;
}

/**
 * What the server honours (`/v1/health` `capabilities`), read once per hook
 * process. The answer is never READ from disk: a cache could still claim keys after
 * the server was downgraded to one that strips them. (One that answered is
 * remembered for the principal alone: `principalCapable`.) Resolves to a Set —
 * empty for an older server, which publishes none — or to null when it is UNKNOWN:
 * the probe failed or ran out of time (noted on stderr, once). Unknown is not
 * absent: a caller must not send a key it cannot know is honoured, and must not
 * treat a server that can release as one that cannot (its abort would count as a
 * breaker failure).
 *
 * WHY THIS GATES ANYTHING: an older usertrust-server's schemas STRIP request keys
 * they do not know. It would accept an `idempotencyKey` and drop it in silence —
 * and a settle retried "safely" under that key would then post twice.
 */
export function serverCapabilities({ maxMs = 2_000, count = true } = {}) {
	capabilitiesRead ??= (async () => {
		const timeoutMs = Math.min(maxMs, budgetShare(0.2), timeLeft());
		const unknown = async (why, { cache = true } = {}) => {
			principalCachedAt = cache ? await cachedPrincipal() : null;
			say(
				principalCachedAt === null
					? `usertrust: the server's capabilities are unknown (${why}) — this hook sends no idempotency key or principal`
					: `usertrust: capabilities unknown (${why}) — a cached answer from ${principalCachedAt} says it records a principal: this hook sends it, and no idempotency key`,
			);
			return null;
		};
		const { refused } = settings();
		if (refused !== null) return unknown(refused, { cache: false });
		if (!(timeoutMs > 0)) return unknown("hook time budget spent");
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchServer(routeUrl("/v1/health"), { signal: controller.signal });
			// Read whole: headers and then a stall end in the timeout, which counts. Its answer clears
			// nothing (`answered`): only a route's answer does.
			const text = await response.text();
			if (!response.ok) return unknown(`health returned ${response.status}`);
			const json = JSON.parse(text);
			const list = Array.isArray(json?.capabilities) ? json.capabilities : [];
			const capabilities = new Set(list.filter((c) => typeof c === "string"));
			// Existing decisions (job, principal, keys) keep reading the strings that are there;
			// a decision that must not trust a half-readable list asks `capabilityListMalformed`.
			if (
				json?.capabilities !== undefined &&
				!(Array.isArray(json.capabilities) && list.every((c) => typeof c === "string"))
			) {
				MALFORMED_LISTS.add(capabilities);
			}
			healthFacts = { version: json?.version, listed: Array.isArray(json?.capabilities) };
			const max = json?.maxHoldTtlMs;
			healthMaxHoldTtlMs = Number.isSafeInteger(max) && max > 0 ? max : null;
			principalCachedAt = null;
			await rememberCapabilities(capabilities);
			return capabilities;
		} catch (err) {
			// `count: false` is SessionStart's optional probe: a slow health answer there is not the
			// server's silence toward a governed call, and three session starts must never open the
			// breaker that every watch-mode hook then obeys. Every other probe counts, as before.
			if (controller.signal.aborted && count) timedOut(timeoutMs);
			return unknown(err instanceof Error ? err.message : String(err));
		} finally {
			clearTimeout(timeout);
		}
	})();
	return capabilitiesRead;
}

/**
 * How long a tool call's hold should live (`holdTtlMs`, capability `hold-ttl`), or undefined for
 * the server's default. Only a call that can outlive the default asks, and only a server that
 * honours the key and states its ceiling is asked, never above that ceiling. An older server
 * strips the key, and a hold that outlived its life could only be settled into a 410.
 * - Bash and PowerShell: the call's own `timeout` (Claude Code passes one whenever it wants longer
 *   than the default), else the host's `BASH_DEFAULT_TIMEOUT_MS` (two minutes unset), plus the
 *   session's `holdGraceMs`, since PreToolUse runs before the command starts and PostToolUse after
 *   it ends (https://code.claude.com/docs/en/tools-reference#timeout-and-output-limits). A command
 *   run in the background returns at once: the default.
 * - Agent and Task: the server's ceiling. A subagent runs until it is done, and this hold is only
 *   the call's own estimate (the subagent's usage is held by its own calls).
 * - Every other tool: the default.
 */
export async function holdTtlFor(toolName, toolInput, env = hostEnv()) {
	const capabilities = await serverCapabilities();
	const max = capabilities?.has("hold-ttl") === true ? healthMaxHoldTtlMs : null;
	if (max === null) return undefined;
	if (UNBOUNDED_TOOLS.has(toolName)) return max;
	if (!TIMED_TOOLS.has(toolName) || toolInput?.run_in_background === true) return undefined;
	const given = toolInput?.timeout;
	const raw = env.BASH_DEFAULT_TIMEOUT_MS ?? "";
	const timeout =
		Number.isSafeInteger(given) && given > 0
			? given
			: /^[0-9]{1,9}$/.test(raw) && Number(raw) > 0
				? Number(raw)
				: BASH_DEFAULT_TIMEOUT_MS;
	return Math.min(timeout + settings().holdGraceMs, max);
}

/** A foreground command's timeout when it names none and the host sets none: two minutes. */
const BASH_DEFAULT_TIMEOUT_MS = 120_000;
/** The tools whose call runs under a `timeout` (`holdTtlFor`). */
const TIMED_TOOLS = new Set(["Bash", "PowerShell"]);
/** The tools whose call no timeout bounds: a subagent runs until it is done. */
const UNBOUNDED_TOOLS = new Set(["Agent", "Task"]);

// ── The cached `principal` capability ──
//
// A health probe fails exactly when the server is slow, and a call then went out with no
// principal: the server recorded it unattributed. Capabilities do not change while a server
// runs, so a probe that ANSWERED is remembered, per server and key, and a probe that fails
// falls back to it for ONE question: may this hook send a principal? Never for keys: an older
// server strips a key it does not know, so a remembered "keys honoured" would let a settle
// retried under its key post twice after a downgrade. A principal sent to a server that
// strips it costs nothing (the record is unattributed, as it would be anyway).

const CAPABILITIES_DIR = "capabilities";
/** How long a remembered answer is believed, by its file's mtime. */
export const CAPABILITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** When the remembered answer this hook's failed probe falls back to was last confirmed; null when none. */
let principalCachedAt = null;

/** The remembered answer of this server and key: <stateDir>/capabilities/<sha256(url)[0:16]>-<keyHash>.json. */
function capabilitiesCachePath() {
	const { url, key } = settings();
	const server = createHash("sha256").update(String(url)).digest("hex").slice(0, 16);
	return join(stateDir(), CAPABILITIES_DIR, `${server}-${keyHash(key)}.json`);
}

/**
 * Remember a probe that answered: `{ capabilities, at }`, written whole (a temp file renamed
 * over the name), 0600, and only when the answer changed. An unchanged one only renews the
 * file's mtime, which the TTL reads. Never started for a server that records no principal,
 * the one thing it is ever read for; but an answer that drops it replaces one that had it.
 */
async function rememberCapabilities(capabilities) {
	try {
		const path = capabilitiesCachePath();
		const list = [...capabilities].sort();
		let previous;
		try {
			previous = JSON.parse(await readRegular(path, READ_BOUND.record));
		} catch {
			previous = undefined;
		}
		if (
			Array.isArray(previous?.capabilities) &&
			JSON.stringify(previous.capabilities) === JSON.stringify(list)
		) {
			const now = new Date();
			await utimes(path, now, now);
			return;
		}
		if (previous === undefined && !capabilities.has("principal")) return;
		await mkdir(join(stateDir(), CAPABILITIES_DIR), { recursive: true, mode: 0o700 });
		await writeFileAtomic(
			path,
			JSON.stringify({ capabilities: list, at: new Date().toISOString() }),
		);
	} catch {
		// A convenience: losing it loses only a principal on a failed probe.
	}
}

/**
 * When the remembered answer that lets a failed probe send a principal was last confirmed (an
 * ISO time), or null: none, unreadable, corrupt, older than a day, its mtime in the FUTURE (a
 * clock set back), or no `principal` in it.
 */
async function cachedPrincipal() {
	try {
		const path = capabilitiesCachePath();
		const { mtimeMs } = await stat(path);
		const age = Date.now() - mtimeMs;
		if (!(age >= 0 && age <= CAPABILITY_CACHE_TTL_MS)) return null;
		const value = JSON.parse(await readRegular(path, READ_BOUND.record));
		return Array.isArray(value?.capabilities) && value.capabilities.includes("principal")
			? new Date(mtimeMs).toISOString()
			: null;
	} catch {
		return null;
	}
}

/**
 * Whether this hook may send a principal, given `capabilities` as `serverCapabilities` resolved
 * them: the live answer when the probe answered; when it failed (null), the remembered answer
 * (`cachedPrincipal`). Nothing else ever reads the remembered answer.
 */
export function principalCapable(capabilities) {
	return capabilities !== null ? capabilities.has("principal") : principalCachedAt !== null;
}

/** A server's answer that it has no such route at all: an older server, not a refusal. */
export function isUnknownRoute(response) {
	return response.status === 404 && response.json?.reason === "unknown route";
}

/**
 * A server's answer that it holds no such transfer: the hold is gone (expired, or
 * ended by another hook). Only the body says so: a bare 404, an older server's
 * unknown route or a proxy's, does not.
 */
export function isUnknownTransfer(response) {
	return response.status === 404 && response.json?.reason === "unknown transferId";
}

/**
 * When a hold's life ends, on this machine's clock: the authorize answer's `expiresInMs`
 * (usertrust-server's `hold-expiry`, a DURATION) added to the clock read just BEFORE that
 * authorize was sent (`sentAt`). That is never later than the hold's last moment, whatever the
 * offset between the two machines' clocks. Undefined when the answer states no life: an older
 * server, or a hold whose life the server does not know.
 */
export function holdExpiresAt(sentAt, json) {
	const life = json?.expiresInMs;
	if (!Number.isSafeInteger(sentAt) || !Number.isSafeInteger(life) || life < 0) return undefined;
	return sentAt + life;
}

/**
 * Whether a hold is past its recorded life (`holdExpiresAt`) at `now`. A caller about to settle
 * passes the moment its settle could ARRIVE (now plus that request's timeout), never the moment it
 * leaves: with less life left than that, the settle can land after the ledger's pending timeout.
 * Past it, the ledger has voided the hold, or will have: a settle can only fail, as a 410
 * `settlement_unrecoverable` the server records as spend it never charged, though this plugin
 * charges that usage itself (a fresh hold, or a later settle point). So no settle is sent
 * (`endExpiredHold`), and the hold takes the path a gone answer takes.
 */
export function holdExpired(entry, now = Date.now()) {
	return Number.isSafeInteger(entry?.expiresAt) && now > entry.expiresAt;
}

/**
 * End a hold past its life (`holdExpired`) before anything replaces it, and say how the server
 * confirms it ended: `released` (200: this release ended it), `gone` (404 `unknown transferId`:
 * the server no longer has it), or null when unconfirmed. The server counts a hold against the
 * budget until its own sweep, which can run well after the hold's last moment, so a replacement
 * asked for beside it could be refused; and a clock that is wrong may leave it live. `gone` is
 * usually a hold the sweep ended long since, but can be one whose sweep is still voiding it, its
 * funds not yet free (PostToolUse's replacement waits for that once). Unconfirmed, the caller sends
 * the settle as before. No release class: it proves nothing. Never throws.
 */
export async function endExpiredHold(transferId, timeoutMs) {
	try {
		const response = await releaseHold(transferId, "the hold is past its life", { timeoutMs });
		if (response.status === 200) return "released";
		return isUnknownTransfer(response) ? "gone" : null;
	} catch {
		return null;
	}
}

/**
 * A SETTLE's answer that the server holds no such hold, so the hold is gone: an older server's 404
 * `unknown transferId`, or a newer one's 410 `settlement_unrecoverable` (the settle was recorded on its
 * chain; nothing is charged and no hold re-opened). Release and abort keep the 404 on every server, so
 * they keep `isUnknownTransfer`.
 */
export function isSettleGone(response) {
	return (
		isUnknownTransfer(response) ||
		(response.status === 410 && response.json?.error === "settlement_unrecoverable")
	);
}

/**
 * The longest an authorize call waits: usertrust-server's default deadline (`ledgerTimeoutMs`,
 * 5 s) plus 1.5 s for its answer to arrive. At 5 s the call gave up before the server's own 503
 * reached it, and read the server's answer as an outage of its own.
 */
export const AUTHORIZE_TIMEOUT_MS = 6_500;
/** The longest PreToolUse waits before it tries a `503 ledger_unavailable` authorize again. */
export const AUTHORIZE_RETRY_WAIT_MS = 1_000;
/** The least time an authorize retry gets for its own call; with less left, it is not tried. */
export const AUTHORIZE_RETRY_MIN_MS = 1_000;

/**
 * How long PreToolUse waits before trying an authorize once more, or `null` for no retry.
 * Only a `503` whose `error` is `ledger_unavailable` is retried: usertrust-server answers it when
 * no answer came in time, from its ledger or from the tenant's authorizes queued ahead, and
 * nothing was authorized. In a burst the server keeps answering it at once until its queue has
 * drained, so the retry waits first: `AUTHORIZE_RETRY_WAIT_MS`, less if the hook's budget
 * (`msLeft`, as `timeLeft()`) would not then leave its 500 ms margin and `AUTHORIZE_RETRY_MIN_MS`
 * for the retry's call. With no time for any wait, there is no retry. A late hold the first
 * attempt leaves is given back by the server itself. Any other answer, a refusal included, is final.
 */
export function authorizeRetryWait(response, msLeft) {
	if (response.status !== 503 || response.json?.error !== "ledger_unavailable") return null;
	const wait = Math.min(AUTHORIZE_RETRY_WAIT_MS, msLeft - 500 - AUTHORIZE_RETRY_MIN_MS);
	return wait > 0 ? wait : null;
}

/**
 * The server's answer that a key's charge already stands (usertrust #205): from
 * `/v1/authorize` when an earlier settle under the key landed, and from
 * `/v1/settle` when another hold already charged it.
 */
export function isAlreadySettled(response) {
	return response.status === 409 && response.json?.error === "already_settled";
}

/**
 * Give a hold back WITHOUT calling it a failure: `/v1/release` on a server that
 * has it, so a hold that simply was not needed records no breaker failure and no
 * `llm_call_failed` (usertrust #204). An older server has only `/v1/abort`. With
 * the capabilities unknown, release is tried first: only a server that answers it
 * has no such route gets the abort.
 */
export async function releaseHold(transferId, reason, { timeoutMs = 5000, releaseClass } = {}) {
	const capabilities = await serverCapabilities();
	if (capabilities === null || capabilities.has("release")) {
		// WHY the hold is given back, as the closed set the server records
		// (`releaseClass`, capability `job`): the only thing that can prove a released hold
		// spent nothing. Sent only to a server that honours it; a release that states none
		// proves nothing.
		const cls = releaseClass !== undefined && (await jobCapable(capabilities));
		const released = await serverRequest(
			"/v1/release",
			{ transferId, reason, ...(cls ? { releaseClass } : {}) },
			{ timeoutMs },
		);
		if (capabilities !== null || !isUnknownRoute(released))
			return { route: "release", ...released };
	}
	return {
		route: "abort",
		...(await serverRequest("/v1/abort", { transferId, error: reason }, { timeoutMs })),
	};
}

/**
 * SessionEnd is the last settle point: a hold it has no time left to give back is written down
 * as its call's gap, as the give-back would have written it (`recordUnconfirmedCall`), and left
 * to the server's sweep. A hold with no call behind it (a transcript window's, or one claimed
 * only to end a deferred call's) has no gap to write, and one with assigned usage was settled
 * first (transcript.mjs `settleAssignedHolds`).
 */
async function leftAtSessionEnd(sessionId, pending, settling) {
	for (const entry of pending) {
		if ((entry.assignedIds?.length ?? 0) > 0 || entry.usage === "transcript") continue;
		await recordUnconfirmedCall(
			sessionId,
			entry,
			entry.ran === true ? "call-ran" : "call-unconfirmed",
		);
	}
	for (const held of settling) {
		if (noCallRan(held) || held.transcript) continue;
		await recordUnconfirmedCall(sessionId, held, "call-ran");
	}
}

/**
 * Give back a hold whose transferId cannot name a file (`isTransferId`), through a
 * `release` the server advertises and nothing else: never an abort, which counts
 * as a breaker failure. Without `release`, the hold is left to the server's
 * pending-hold sweep. Never throws; never echoes the id, which may be anything.
 */
export async function giveBackInvalid(transferId, timeoutMs, releaseClass = "unused") {
	// The default: no call ever ran under a hold whose id came back malformed at PreToolUse.
	// A caller whose call DID run (PostToolUse's replacement hold) says so, `call-ran`.
	if (typeof transferId !== "string" || transferId === "") return;
	const capabilities = await serverCapabilities();
	if (!capabilities?.has("release")) {
		say(
			"usertrust: a hold whose transferId is not a valid id is left to the server's pending-hold sweep (no release)",
		);
		return;
	}
	try {
		const response = await serverRequest(
			"/v1/release",
			{
				transferId,
				reason: "its transferId is not a valid id",
				...((await jobCapable(capabilities)) ? { releaseClass } : {}),
			},
			{ timeoutMs },
		);
		if (response.status !== 200 && !isUnknownTransfer(response)) {
			say(
				`usertrust: the release of a hold whose transferId is not a valid id returned ${response.status}; the server's sweep releases it`,
			);
		}
	} catch (err) {
		say(
			`usertrust: a hold whose transferId is not a valid id could not be released (${err instanceof Error ? err.message : String(err)}); the server's sweep releases it`,
		);
	}
}

/**
 * Give back a hold a remediation path cannot keep (its record could not be
 * written), and say only what the server confirmed. `releaseHold` resolves on any
 * answer, so the status decides: a 200 is the one answer that means "given back";
 * any other is reported as refused, with its route, status and reason; a request
 * that throws is reported as thrown. A hold not given back is released by the
 * server's pending-TTL sweep. Never throws. Returns whether the give-back was
 * confirmed.
 */
export async function giveBack(transferId, reason, timeoutMs, releaseClass) {
	try {
		const response = await releaseHold(transferId, reason, { timeoutMs, releaseClass });
		// A 404 `unknown transferId` confirms it too: the server holds it no more.
		if (response.status === 200 || isUnknownTransfer(response)) return true;
		const why = response.json?.reason ?? response.json?.error;
		say(
			`usertrust: ${response.route} ${transferId} was refused (${response.status}${typeof why === "string" ? `: ${why}` : ""}); the server's TTL sweep releases the hold`,
		);
	} catch (err) {
		say(
			`usertrust: hold ${transferId} could not be given back (${err instanceof Error ? err.message : String(err)}); the server's TTL sweep releases it`,
		);
	}
	return false;
}

/**
 * Release remaining holds for a session — they are not failures. When agentId is
 * a string, only that agent's holds are released (SubagentStop for one subagent);
 * when it is null, every agent's holds are (Stop — the session really is ending).
 * A hold that carries assigned transcript usage is NOT released here: it is a
 * settlement, and transcript.mjs settles it. Non-200 responses and transport
 * failures are reported to stderr, and written down as gaps (`recordSettleGap`:
 * `failed`, or `unknown` when this hook's timer cut the request off), but never
 * thrown. Files are cleared
 * regardless: the session (or subagent) is over, so a hold that could not be
 * released is voided server-side by the pending-TTL sweep, and keeping the file
 * would only leak state-dir entries. A hold the hook budget no longer covers is
 * left for the next Stop and the TTL sweep. An estimate hold left settle-attempted
 * (`.settling`: its one settle went unanswered) is given back the same way and
 * then forgotten — never settled again. A hold made under another server or key
 * is forgotten without a word to this one (`boundElsewhere`), its gap written first:
 * every such hold has one but a claim that only ends a deferred call's hold.
 */
export async function cleanup(sessionId, agentId, { final = false } = {}) {
	const pending = await listPending(sessionId, agentId);
	for (const [index, entry] of pending.entries()) {
		if ((entry.assignedIds?.length ?? 0) > 0) continue;
		if (boundElsewhere(entry)) {
			await abandonHold(entry, "leftover hold", sessionId);
			continue;
		}
		const timeoutMs = Math.min(5000, timeLeft());
		if (timeoutMs < 100) {
			say(`usertrust: out of time; hold ${entry.transferId} left for Stop/TTL`);
			if (final) {
				await leftAtSessionEnd(
					sessionId,
					pending.slice(index),
					await settlingEstimates(sessionId, agentId),
				);
			}
			return;
		}
		// What the client KNOWS about this hold decides its class, never the reason text. A
		// transcript-mode hold with no assigned usage reserved a window of messages that is
		// posted by message, so nothing hides behind it: `unused`. An estimate-mode hold still
		// `.json` at Stop never reached PostToolUse: a failed or interrupted call (#264 A) that
		// MAY have run and was never charged. That is unconfirmed, and it is a gap. One that did
		// reach it, under an open breaker, and was quarantined (`ran`), RAN: `call-ran`.
		const ranUnconfirmed = entry.usage !== "transcript";
		const callClass = entry.ran === true ? "call-ran" : "call-unconfirmed";
		if (ranUnconfirmed) await recordUnconfirmedCall(sessionId, entry, callClass);
		const releaseClass = ranUnconfirmed ? callClass : "unused";
		// A give-back the server did not confirm is written down too (F2a): the hold may be live.
		const unconfirmed = (outcome, reason) =>
			recordSettleGap({
				phase: "release",
				outcome,
				session: sessionId,
				agent: entry.agentId,
				transferId: entry.transferId,
				reason,
				started: callStart(entry),
				releaseClass,
			});
		try {
			const response = await releaseHold(entry.transferId, "session ended with unsettled hold", {
				timeoutMs,
				releaseClass,
			});
			// A 404 `unknown transferId` says the hold is gone already (it expired, or another hook
			// ended it): nothing is left to give back, and no give-back failed.
			if (response.status !== 200 && !isUnknownTransfer(response)) {
				say(`usertrust: ${response.route} ${entry.transferId} returned ${response.status}`);
				await unconfirmed("failed", `${response.route} returned ${response.status}`);
			}
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			say(`usertrust: failed to give back ${entry.transferId}: ${why}`);
			await unconfirmed(failureOutcome(err), `give-back unanswered: ${why}`);
		}
		await clearPending(entry.path);
	}
	const settling = await settlingEstimates(sessionId, agentId);
	for (const [index, held] of settling.entries()) {
		// An estimate hold whose one settle went unanswered: it may have posted, so
		// it is NEVER settled again — only given back (a 404 here means it posted or
		// expired), then forgotten. Another server's or key's is only forgotten.
		if (boundElsewhere(held)) {
			// Its one settle went out unanswered under that server, and nothing about it is
			// sent here. Its call RAN all the same (unless the claim only ends a deferred call's
			// hold), and its charge is unconfirmed: the gap is written first, as for this
			// server's own below, so dropping the record never erases it.
			const recorded =
				!noCallRan(held) && (await recordUnconfirmedCall(sessionId, held, "call-ran"));
			say(
				`usertrust: leftover hold ${held.transferId} was made under another server or key; nothing about it is sent here${recorded ? ", and its unconfirmed charge is recorded as a gap" : ""}`,
			);
			await unlink(held.path).catch(() => {});
			continue;
		}
		const timeoutMs = Math.min(5000, timeLeft());
		if (timeoutMs < 100) {
			say(`usertrust: out of time; hold ${held.transferId} left for Stop/TTL`);
			if (final) await leftAtSessionEnd(sessionId, [], settling.slice(index));
			return;
		}
		// A claim made only to END a deferred call's hold (`intent: "release"`) is given back as
		// `unused`: that call never ran, so there is nothing to confirm and no gap. Unless it is
		// marked `ran`: then its call ran, as any settle-attempted hold's did (`noCallRan`).
		const releasing = noCallRan(held);
		// A windowed hold kept only to be given back (`windowJournalled`): its call ran, and its
		// window's outcome, a gap where it may be unrecorded, is journalled already. It is given back
		// with NO class, as the hygiene release does: `unused` would claim no usage hides behind it.
		const journalled = held.windowJournalled === true;
		// Otherwise the call RAN and its one settle went unanswered: the charge is unconfirmed, and a
		// give-back of the hold proves nothing about what was charged. Written down as a gap.
		const callRan = !releasing && !journalled;
		// A `.releasing` record is the NAME a re-fired PreToolUse of the same call finds
		// (`holdOfCall`), and is refused by instead of reserving beside a hold that may be live. So
		// one whose give-back fails is KEPT, at every Stop and at SessionEnd too: a resumed session
		// (`claude --resume`) can re-fire the deferred call later. The next Stop retries it (a
		// release is idempotent by transferId: a 200 ends it, a 404 says it is gone, as the
		// ledger's pending timeout makes it), and SessionStart drops one past that timeout
		// (`sweepReleasing`). Its gaps are written at the FIRST failed give-back, so a session
		// killed afterwards still has them, and the record is marked `gapWritten` so no later
		// attempt writes them again. A `.settling` record's call ran, and is never re-fired: it is
		// given back once and dropped, as before.
		const keepOnFailure = held.path.endsWith(".releasing");
		const gapWritten = held.gapWritten === true;
		// Whether every gap this give-back needs is on record: the record is marked only then. A
		// gap that could not be appended (watch.jsonl unwritable; the writers never throw) leaves it
		// unmarked, so the next Stop writes it again: a duplicate at worst, never a missing gap.
		let gapsOnRecord = gapWritten;
		if (callRan && !gapWritten) {
			gapsOnRecord = await recordUnconfirmedCall(sessionId, held, "call-ran");
		} else if (!gapWritten) {
			gapsOnRecord = true;
		}
		const releaseClass = releaseClassOf(held);
		let failed = null;
		try {
			const response = await releaseHold(
				held.transferId,
				"session ended after an unanswered settle",
				{ timeoutMs, releaseClass },
			);
			// A 404 `unknown transferId` says the hold is gone already: no give-back failed.
			if (response.status !== 200 && !isUnknownTransfer(response)) {
				say(`usertrust: ${response.route} ${held.transferId} returned ${response.status}`);
				failed = { outcome: "failed", reason: `${response.route} returned ${response.status}` };
			}
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			say(`usertrust: failed to give back ${held.transferId}: ${why}`);
			failed = { outcome: failureOutcome(err), reason: `give-back unanswered: ${why}` };
		}
		if (failed !== null && !gapWritten) {
			const written = await recordSettleGap({
				phase: "release",
				outcome: failed.outcome,
				session: sessionId,
				agent: held.agentId,
				transferId: held.transferId,
				reason: failed.reason,
				started: callStart(held),
				releaseClass,
			});
			gapsOnRecord = gapsOnRecord && written;
		}
		if (failed !== null && keepOnFailure) {
			if (!gapWritten && gapsOnRecord) await markGapWritten(held.path);
			say(`usertrust: hold ${held.transferId} is kept for a later Stop to give back`);
			continue;
		}
		await unlink(held.path).catch(() => {});
	}
}

/**
 * Mark a kept `.releasing` record `gapWritten` (its gaps are written), through the record's own
 * atomic rewrite, so no later give-back of it writes them again. A record already gone is left
 * gone: the rename is made only if the record still exists just before it. Declared: another
 * hook can still remove it in the instant between that check and the rename, and the rename then
 * puts it back. That is bounded and harmless: it is marked, so a later Stop's give-back is
 * idempotent (a 200 or 404 drops it, with no gap), a re-fire meanwhile is refused rather than
 * double-held, and `sweepReleasing` ends it in any case.
 */
async function markGapWritten(path) {
	try {
		const body = JSON.parse(await readRegular(path, READ_BOUND.record));
		if (body === null || typeof body !== "object" || Array.isArray(body)) return;
		await writeFileAtomic(path, JSON.stringify({ ...body, gapWritten: true }), {
			// Still there? A record a concurrent cleanup dropped is not put back (ENOENT aborts).
			beforeCommit: () => stat(path),
		});
	} catch {
		// Gone, or unreadable: a later give-back writes its gaps again rather than none.
	}
}

/**
 * How old a kept `.releasing` record must be before SessionStart drops it (`sweepReleasing`). The
 * sweep is only garbage collection: any bound above the ledger's pending timeout (core's
 * `LEDGER_HOLD_TIMEOUT_MS`, 5 min) is correct, so it is set far above it. Declared: the age is read
 * on the wall clock, so a clock stepped forward by more than this could drop the name of a hold
 * that is still live, and a re-fire could then reserve beside it until the ledger voids it. And a
 * record whose gaps could not be written (watch.jsonl unwritable) for this whole time loses them:
 * the sweep tries once more, and drops the record either way.
 */
export const RELEASING_SWEEP_MS = 24 * 60 * 60_000;

/**
 * The gaps of a `.releasing` record dropped with none on record (`sweepReleasing`): its call's,
 * when the call ran and its window is not journalled, and a release gap, `unresolved`, since its
 * give-back was never confirmed. Best effort: the writers never throw.
 */
async function lastGaps(sessionId, held) {
	if (!noCallRan(held) && held.windowJournalled !== true) {
		await recordUnconfirmedCall(sessionId, held, "call-ran");
	}
	await recordSettleGap({
		phase: "release",
		outcome: "unresolved",
		session: sessionId,
		agent: held.agentId,
		transferId: held.transferId,
		reason:
			"its give-back was never confirmed; its record is dropped past the ledger's pending timeout",
		started: callStart(held),
		releaseClass: releaseClassOf(held),
	});
}

/**
 * Drop every `.releasing` record (of any session) older than `maxAgeMs`: run at SessionStart, so a
 * record kept for a re-fire cannot live forever. Past the ledger's pending timeout (`maxAgeMs` is
 * far above it) the hold is voided, so dropping its name cannot let a re-fire reserve beside a
 * live hold. Its age is its file's mtime, which is never earlier than the hold. The sweep depends
 * on age alone: a record whose gaps are not on record (`gapWritten` unset: its give-back never
 * confirmed, or its gaps could not be written) gets one last attempt to write them, as an
 * `unresolved` give-back, and is dropped whether that attempt succeeds or not. Local, bounded to
 * one listing, and it never throws. Returns how many it dropped.
 */
export async function sweepReleasing(maxAgeMs) {
	let names;
	try {
		names = await readdir(stateDir());
	} catch {
		return 0;
	}
	let dropped = 0;
	for (const name of names) {
		if (!name.endsWith(".releasing")) continue;
		const path = join(stateDir(), name);
		try {
			const { mtimeMs } = await stat(path);
			if (!(Date.now() - mtimeMs > maxAgeMs)) continue;
			let body = null;
			try {
				body = JSON.parse(await readRegular(path, READ_BOUND.record));
			} catch {
				// Unreadable: nothing to write its gaps from. Dropped all the same.
			}
			if (body?.gapWritten !== true && typeof body?.transferId === "string") {
				// Its session as the record stores it, never parsed out of the file name (a session id
				// can contain the name's `__`). An older record without one gets gaps that name no
				// session, which coverage counts against every job.
				const held = heldOf(path, body, mtimeMs, true);
				await lastGaps(held.sessionId ?? null, held);
			}
			await unlink(path);
			dropped += 1;
		} catch {
			// Gone, or unreadable: left as it is.
		}
	}
	return dropped;
}
