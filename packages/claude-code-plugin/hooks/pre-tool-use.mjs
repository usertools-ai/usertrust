// PreToolUse: authorize a spend reservation before the tool executes.
//
// The plugin NEVER grants permission: it can only deny. A call it does not block
// gets no permission decision at all (see `proceed`), so Claude Code's own
// permission flow decides it; a hook's `allow` would skip the user's permission
// prompt, a power a budget tool was never given.
//
// Watch-only by default (`guardMode` in lib.mjs): this hook NEVER blocks a tool
// call. A 402/403/429 refusal is written down as a `would_block` record; a call
// that could not be metered (the server is unreachable, or answers with
// something unusable) is written down as a `gap` record. With UT_CC_MODE=enforce
// it blocks: a denial is enforced (`deny`), and a failed authorization fails closed
// (exit 2) unless UT_FAIL_OPEN=1, which lets the call through and records the
// gap. A config file's `mode` and `failOpen` decide the same (config.mjs).
//
// A server that REJECTS the key (a 401, or a 403 saying `unauthorized`: key-rejected.mjs) is a
// configuration failure, not an outage and not a policy refusal. When the call proceeds (watch,
// or enforce with failOpen) its gap says so (`"cause":"key-rejected"`), and the user is SHOWN it
// as a hook `systemMessage`, the one channel Claude Code shows on exit 0: on the session's first
// such call, then at most once per key-rejected.mjs `NOTICE_INTERVAL_MS`. Enforce mode without
// failOpen blocks it (exit 2), as any failed authorization. Output
// contract adapted from the AGT Claude Code plugin's stdin-JSON
// permissionDecision convention (MIT — see repository NOTICE).
//
// Content minimization: tool_input is truncated at 16 KiB before it is sent
// (both message content and token estimation); UT_CC_SEND_CONTENT=0 (a config
// file's `"sendContent": false`) replaces the content with {"redacted":true} while
// keeping the size-based estimate.
// The output hold uses that same 16 KiB bound so a large tool_response cannot
// price above the reservation.
//
// Transcript usage mode (the default): this hold is also the SETTLEMENT VEHICLE
// for the agent's new complete transcript messages — one model's worth, the
// "window" (see transcript.mjs). They are marked "authorizing" in the cursor
// before the authorize, the hold is sized to cover them PLUS the upcoming tool,
// and on a 200 they are assigned to this hold's transferId for PostToolUse to
// settle. On any other answer they are released: nothing was posted. With no
// window (nothing new, or another hook holds the agent's lock) the hold is the
// tool estimate alone, and PostToolUse gives it back. So it is, too, while the
// agent's transcript state cannot be used (the state dir, a corrupt cursor):
// that usage stays in the transcript for a later settle point, and a hold
// settled at the estimate would charge it twice.
//
// On a server that honours them (its /v1/health `capabilities`), a window's
// authorize carries the window's idempotency key — so the server charges those
// messages at most once, however often a settle of them is retried — and every
// authorize carries the agent's `principal`, which the server records: built
// from the transcript on the transcript path, and from the hook's own input
// (`estimatePrincipalFor`) when no transcript is read — the estimate path, or
// while transcript state is unavailable. A key whose charge already stands (409
// `already_settled`) means an earlier settle of exactly this window landed: it
// is accounted, and the tool is held alone.
//
// While the server's breaker is open (lib.mjs `breakerOpen`, watch mode only), the call
// is not authorized and nothing of the agent's state is touched (`skipWhileOpen`): a
// transcript-mode call is recorded as deferred, its usage left for the first hold after
// the breaker closes; an estimate-mode call, which nothing later carries, as a gap.
import { rename, unlink } from "node:fs/promises";
import { howToSet, settings } from "./config.mjs";
import { labelsFor, resolveJob } from "./job-log.mjs";
import {
	KEY_REJECTED,
	KeyRejected,
	keyRejection,
	noteRejection,
	noticeText,
	rejectionDetail,
} from "./key-rejected.mjs";
import {
	AUTHORIZE_TIMEOUT_MS,
	abandonHold,
	announce,
	authorizeRetryWait,
	breakerOpen,
	claimForRelease,
	claimForSettle,
	estimateTokens,
	giveBack,
	giveBackInvalid,
	guardMode,
	HoldNameTaken,
	holdExpiresAt,
	holdOfCall,
	holdTtlFor,
	hookStartedAt,
	isAlreadySettled,
	isTransferId,
	isUnknownTransfer,
	jobCapable,
	jobHoldFields,
	jobTypeCapable,
	MAX_CONTENT_CHARS,
	MAX_OUTPUT_TOKENS,
	noCallRan,
	principalCapable,
	readStdin,
	recordBreakerSkip,
	recordPending,
	recordUnconfirmedCall,
	recordWatchEvent,
	releaseHold,
	requireLaunch,
	sameTenant,
	sanitizeReason,
	say,
	serverCapabilities,
	serverRequest,
	timeLeft,
	usageMode,
	writeFileAtomic,
} from "./lib.mjs";
import {
	authorizeLabels,
	estimatePrincipalFor,
	holdEstimate,
	holdModelFor,
	holdSearches,
	isoOf,
	OUTCOME_NOTES,
	prepareWindow,
	reconcileAgent,
	recordHoldOutcome,
	safeName,
	settlesAtEstimate,
	settleTranscriptHold,
	staleSettlingAfter,
	stampFirstRun,
} from "./transcript.mjs";

requireLaunch();

const MAX_REASON_CHARS = 500;

/** Block the call: the one permission decision this hook ever makes. */
function deny(reason) {
	process.stdout.write(
		JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: sanitizeReason(reason).slice(0, MAX_REASON_CHARS),
			},
		}),
	);
}

const mode = guardMode();

/**
 * Let the call through, in either mode, with NO decision: exit 0 with nothing on
 * stdout, which Claude Code reads as "no decision" — the call goes through the
 * user's normal permission flow. Never `allow`: that skips the permission prompt
 * (https://code.claude.com/docs/en/hooks#pretooluse-decision-control). The reason
 * goes to stderr: on exit 0, Claude Code's debug log, which is where an `allow`
 * reason went too.
 */
function proceed(reason) {
	say(reason, MAX_REASON_CHARS);
}

// Known before anything can fail, so a gap record can always say whose call it was.
let sessionId = "unknown";
let agentId = "main";
let toolName = "unknown";

try {
	const input = JSON.parse((await readStdin()) || "{}");
	sessionId = input.session_id ?? "unknown";
	// session_id is shared across the parent and all subagents; agent_id (absent
	// on older Claude Code) is what scopes a hold to the agent that made it.
	agentId = input.agent_id ?? "main";
	toolName = input.tool_name ?? "unknown";
	// The server stopped answering (lib.mjs `breakerOpen`, watch mode only): the call is not
	// authorized, and nothing of the agent's state is touched.
	if (await breakerOpen()) await skipWhileOpen(input);
	else await governCall(input);
} catch (err) {
	const why = sanitizeReason(err instanceof Error ? err.message : String(err)).slice(
		0,
		MAX_REASON_CHARS,
	);
	if (err instanceof HoldNameTaken) {
		// A known state, not an outage: `reserve` did not keep the fresh hold, and the
		// call is refused rather than write over another hold's file, UT_FAIL_OPEN or not.
		await unsettled(
			null,
			`${why}: the fresh hold is not kept, and the call is refused rather than write over that file`,
		);
	} else if (err instanceof KeyRejected && (mode === "watch" || settings().failOpen)) {
		await keyRejectedProceeds(err, why);
	} else if (mode === "watch" || settings().failOpen) {
		// The call proceeds unmetered: say so durably, so the gap is never silent.
		const recorded = await recordWatchEvent({
			started: new Date(hookStartedAt()).toISOString(),
			kind: "gap",
			mode,
			session: sessionId,
			agent: agentId,
			tool: toolName,
			reason: why,
		});
		proceed(
			mode === "watch"
				? `usertrust watch-only: this call is not metered (${why}) — ${recorded ? "recorded as a gap" : "and its gap record could not be written (see above)"}`
				: `usertrust unavailable — proceeding ungoverned (${howToSet("failOpen", true)}): ${why}`,
		);
	} else {
		say(`usertrust governance blocked this tool call because authorization failed closed: ${why}`);
		process.exit(2);
	}
}

/**
 * The server rejected this session's key, and the call proceeds unmetered (watch, or enforce
 * with failOpen). Its gap names the cause; the session's first carries the detail, and every
 * later one is compact. The USER is shown it (`announce`: a `systemMessage`, exit 0, never a
 * permission decision) on the session's first, then at most once per NOTICE_INTERVAL_MS
 * (key-rejected.mjs `noteRejection`).
 */
async function keyRejectedProceeds(err, why) {
	const { first, notify } = await noteRejection(sessionId);
	const recorded = await recordWatchEvent({
		started: new Date(hookStartedAt()).toISOString(),
		kind: "gap",
		mode,
		session: sessionId,
		agent: agentId,
		tool: toolName,
		reason: why,
		cause: KEY_REJECTED,
		status: err.status,
		...(first ? { detail: rejectionDetail(err) } : {}),
	});
	if (notify) announce(noticeText(err.status));
	proceed(
		`usertrust${mode === "watch" ? " watch-only" : ""}: this call is not metered (${why}${err.answer === undefined ? "" : `: ${err.answer}`}) — ${recorded ? "recorded as a gap" : "and its gap record could not be written (see above)"}`,
	);
}

/**
 * Govern this call. A deferred call's resume fires PreToolUse again for the SAME tool call (hooks
 * reference, "Defer a tool call for later"), and so might any repeat. That call
 * already has its hold. A second authorize alone would leave the first hold live
 * beside it: counting against the budget and, in transcript mode, its window
 * unsettled, until a Stop. A hold is never REUSED either: whether it is still
 * live, and still the current server's and tenant's, cannot be known from here,
 * and a reused hold skips the budget check. So the earlier hold is ended first
 * (`retire`), and the call then reserves afresh, its budget checked again. A hold
 * whose settle is under way or unanswered (`.settling`), or that another hook ends
 * first, gets no fresh hold beside it: the call is refused until that resolves
 * (`unsettled`).
 */
async function governCall(input) {
	const held = await holdOfCall(sessionId, agentId, input.tool_use_id);
	if (held === null) {
		await reserve(input);
	} else if (held.state === "settling") {
		// One made under another server or key never reaches this tenant's journal,
		// which would retry a keyed window through this server: this tenant charged
		// for the other's usage.
		if (!sameTenant(held.entry)) {
			if (await abandonSettling(held.entry)) await reserve(input);
			else await unsettled(held.entry);
		} else if (await journalDecides(held.entry, input.tool_use_id)) await reserve(input);
		else await unsettled(held.entry);
	} else {
		// A hold made under another server or key is never touched through this one.
		const ended = sameTenant(held.entry) ? await retire(held.entry) : await abandon(held.entry);
		if (ended) {
			say(
				`usertrust: this tool call's earlier hold ${held.entry.transferId} is ended: a resumed call never reuses a hold, so it reserves afresh`,
			);
			await reserve(input);
		} else {
			await unsettled(
				held.entry,
				`another hook is ending this tool call's earlier hold ${held.entry.transferId}; it is refused until that hold is resolved`,
			);
		}
	}
}

/**
 * The breaker is open (lib.mjs `breakerOpen`): nothing is sent, and nothing of the agent's
 * state is touched, its window, its cursor or its holds. A transcript-mode call's messages stay
 * unassigned, and the first hold after the breaker closes carries them: a DEFERRAL. A call
 * settled at the estimate (transcript.mjs `settlesAtEstimate`) has no later carrier: a GAP.
 */
async function skipWhileOpen(input) {
	// The state's first-run time, so the outage's transcript entries count as this state's
	// (transcript.mjs `stampFirstRun`).
	if (usageMode() === "transcript") await stampFirstRun(sessionId);
	const estimate = await settlesAtEstimate({ sessionId, agentId, input });
	const kind = estimate ? "gap" : "deferred";
	const recorded = await recordBreakerSkip({
		kind,
		phase: "pre-tool-use",
		session: sessionId,
		agent: agentId,
		tool: toolName,
		started: new Date(hookStartedAt()).toISOString(),
	});
	const what = estimate
		? "its estimate has no later carrier"
		: "its usage stays in the transcript for the first hold after the breaker closes";
	proceed(
		`usertrust watch-only: the server is not answering (its breaker is open), so this call is not metered now: ${what}${recorded ? ` (recorded as ${kind === "gap" ? "a gap" : "deferred"})` : ", and its record could not be written (see above)"}`,
	);
}

/**
 * End an earlier hold made under ANOTHER server or key, or an unknown one, without
 * sending this hook's server anything about it (lib.mjs `abandonHold`). That server
 * does not know the hold: a settle there answers 404, and the unkeyed path would
 * hand the old window to the fresh hold, so this tenant would pay for the other's
 * usage. A record without a binding counts as another tenant's here (lib.mjs
 * `sameTenant`): this call reserves afresh beside it, and its tenant is unknown.
 */
function abandon(entry) {
	return abandonHold(entry, "this tool call's earlier hold", sessionId);
}

/**
 * Keep a windowed hold that `retire` could not confirm ended NAMED, as a hold claimed only to
 * be ended (`<hold>.releasing`, the name `claimForRelease` gives). The settle's claim
 * (`.settling`, `claim`) is removed only after this record is written, so no instant passes
 * with the hold unnamed; if the record cannot be written, the claim stays its name, unless the
 * settle was refused outright (`released`), whose window is back in the pool. Its window's outcome is
 * already journalled, so the record carries no window, only what ends the hold: its transferId,
 * its call, its agent and its tenant binding, marked `windowJournalled` so Stop gives it back
 * with no `releaseClass` (as the hygiene release does) and writes no second gap. A later PreToolUse of the same call then finds it
 * (`holdOfCall`) and is refused instead of reserving beside a hold that may be live, and Stop
 * gives it back once (lib.mjs `cleanup`: a release, idempotent by transferId on the server: a
 * 200 ends it, a 404 says it is gone), after any retry of its window. Past that, the ledger's
 * pending timeout ends it. A record that cannot be written is said, and the call is refused
 * all the same.
 */
async function keepForRelease(entry, claim, outcome) {
	const path = `${entry.path.slice(0, -".json".length)}.releasing`;
	const body = {
		transferId: entry.transferId,
		toolUseId: entry.toolUseId,
		agentId: entry.agentId,
		// Its session, as stored on every hold (lib.mjs `recordPending`): `sweepReleasing` places
		// the record's gaps by it.
		sessionId: String(sessionId),
		// Its call ran and its window's outcome is already journalled (a gap where it may be
		// unrecorded): Stop gives it back with no class and writes no second gap.
		windowJournalled: true,
		...(typeof entry.startedAt === "string" ? { startedAt: entry.startedAt } : {}),
		...jobHoldFields(entry),
		...(typeof entry.serverUrl === "string" ? { serverUrl: entry.serverUrl } : {}),
		...(typeof entry.keyHash === "string" ? { keyHash: entry.keyHash } : {}),
	};
	try {
		await writeFileAtomic(path, JSON.stringify(body));
	} catch (err) {
		// Its claim stays its name: a later fire of the call is still refused, and once stale the
		// journal reads it as a settle of unknown outcome (retried under its key, else accounted).
		// Not for a settle the server refused outright (`released`: a 400, nothing posted): its
		// window is already back in the pool, and a kept claim would hold those ids out of every
		// new window until, stale, it wrote them off as possibly posted. That claim goes, and the
		// hold is left unnamed: counted twice until the ledger's pending timeout ends it.
		const keep = claim !== undefined && outcome !== "released";
		if (claim !== undefined && !keep) await unlink(claim).catch(() => {});
		say(
			`usertrust: hold ${entry.transferId} may still be live, and its record could not be kept (${err?.code ?? "error"})${keep ? "; its claim is kept instead" : "; a later call may reserve beside it until the server's sweep ends it"}`,
		);
		return;
	}
	// Written first, removed second: the hold is never without a name a later fire would find.
	if (claim !== undefined) await unlink(claim).catch(() => {});
}

/**
 * End a `.settling` record made under ANOTHER server or key, or an unknown one,
 * without this tenant's journal ever deciding it. Only a STALE one
 * (`staleSettlingAfter`) is ended: a fresh one's settle may still be in flight, so
 * the call is refused instead. It is abandoned through its own name: claimed by an
 * exclusive rename, then deleted. Nothing about it is sent to this hook's server,
 * and nothing is parked for a retry. Any window it carried is accounted by the
 * journal as unrecorded (assigned ids whose hold is gone): an under-count of the
 * other tenant, never charged to this one. Its call RAN (unless the claim only ends
 * a deferred call's hold), and its charge is unconfirmed: that gap is written before
 * the record goes, as Stop writes it (lib.mjs `cleanup`). Returns false when the
 * record is fresh, or another hook took it first.
 */
/**
 * The hold's life as its record keeps it (`holdTtlMs`, read by transcript.mjs `staleSettlingAfter`):
 * the longer of what it asked for and what the server's answer states it has left (`expiresInMs`).
 * The server can grant more than was asked (its `pendingTtlMs` is a floor), so the request alone
 * could read a live hold's record as stale. Nothing when neither is known.
 */
function holdLifeField(asked, json) {
	const stated = Number.isSafeInteger(json?.expiresInMs) ? json.expiresInMs : 0;
	const life = Math.max(asked ?? 0, stated);
	return life > 0 ? { holdTtlMs: life } : {};
}

async function abandonSettling(entry) {
	if (!(Date.now() - entry.mtimeMs > staleSettlingAfter(entry))) return false;
	const taken = `${entry.path}.abandoned.${process.pid}.${Math.random().toString(36).slice(2)}`;
	try {
		await rename(entry.path, taken);
	} catch {
		return false;
	}
	const recorded = !noCallRan(entry) && (await recordUnconfirmedCall(sessionId, entry, "call-ran"));
	say(
		`usertrust: this tool call's earlier hold ${entry.transferId} was made under another server or key, and its settle never resolved; nothing about it is sent here, and any usage it carried goes unrecorded${recorded ? " (recorded as a gap)" : ""}`,
	);
	await unlink(taken).catch(() => {});
	return true;
}

/**
 * Whether THIS hook's reconcile decided this call's `.settling` record, and removed
 * it. Only a transcript hold's record can be decided: the journal reads one as
 * abandoned once it is stale (transcript.mjs `STALE_SETTLING_MS`), parks its window
 * for a retry under its key or accounts its ids (at most once), and deletes its
 * file. A transcript record with no window (a `retire` cut off before its unlink)
 * is decided the same way. An estimate hold's record is not: its settle may have
 * charged the call. A fresh record may still be in flight.
 * True only when this hook's reconcile removed the record AND the call now has none.
 * Two hooks resumed together may both see the same stale record, and only the one
 * whose reconcile removed it reserves afresh: the other is refused.
 */
async function journalDecides(entry, toolUseId) {
	if (!entry.transcript) return false;
	const removed = await reconcileAgent(sessionId, agentId);
	return removed.includes(entry.path) && (await holdOfCall(sessionId, agentId, toolUseId)) === null;
}

/**
 * Refuse a tool call whose hold is not resolved: its earlier hold's settle is under
 * way, or was cut off unanswered (`.settling`), or another hook is ending it; or its
 * fresh hold's file name is another hold's (`HoldNameTaken`), and that hold was not
 * kept. No fresh hold is made beside an earlier one: that settle may already have
 * charged the call. Enforce mode denies, UT_FAIL_OPEN or not: the server is not
 * unreachable, the state is known. A later call (a new `tool_use_id`) reserves as
 * usual. Watch mode lets the call through unmetered, and records the gap.
 */
async function unsettled(
	entry,
	why = `this tool call's earlier hold ${entry.transferId} has a settle that is not resolved yet; it is refused until that settle resolves`,
) {
	if (mode === "enforce") {
		deny(`usertrust: ${why}`);
		return;
	}
	const recorded = await recordWatchEvent({
		started: new Date(hookStartedAt()).toISOString(),
		kind: "gap",
		mode,
		session: sessionId,
		agent: agentId,
		tool: toolName,
		reason: why,
	});
	proceed(
		`usertrust watch-only: this call is not metered (${why}) — ${recorded ? "recorded as a gap" : "and its gap record could not be written (see above)"}`,
	);
}

/**
 * End this tool call's earlier pending hold before the call reserves afresh, and say
 * whether THIS hook ended it. The hold may be gone, or still live, and is ended once,
 * by a path that adds no abort (the server counts an abort as a breaker failure):
 * - A hold with a transcript window carries real usage. It gets the one settle
 *   PostToolUse would have given it (`settleTranscriptHold`), failure handling
 *   included. Live, it is charged once, at the window's counts. Gone (a 404), its
 *   window is released for the fresh hold to carry (no key), or retried under its
 *   key at the next Stop. A settle that fails while the server does not confirm the
 *   hold is gone (`holdEnded`: its release unconfirmed, too) leaves it possibly
 *   live.
 * - Any other hold (an estimate, or an empty window) carries no usage: the call
 *   has not run, unless the hold is marked `ran` (`quarantineHold`): then its gap is
 *   written, and it is given back as `call-ran`. Its record is dropped. It is given back only through a `release`
 *   the server advertises; otherwise a hold the server still has is left to the
 *   server's TTL sweep. A release that answers neither 200 nor that the hold is gone
 *   leaves it possibly live: its record is kept settle-attempted, for Stop to give
 *   back.
 * Returns false when another hook claimed the hold first (its record renamed away):
 * that hook is ending it, and this call must not reserve beside it. A hold that
 * cannot be ended now (out of time, its claim fails, or its release is not
 * confirmed) throws: no fresh hold is made beside it, and the call fails as a failed
 * authorization does.
 */
async function retire(entry) {
	if ((entry.assignedIds?.length ?? 0) > 0) {
		const result = await settleTranscriptHold(sessionId, entry, { keepUnendedClaim: true });
		// Written down as at every settle (transcript.mjs `recordHoldOutcome`): a hold ended
		// badly here is a gap even when the call then reserves afresh.
		await recordHoldOutcome(sessionId, entry, result);
		if (result.outcome === "deferred") {
			throw new Error(`hold ${entry.transferId} could not be ended (${result.reason})`);
		}
		if (result.outcome === "skipped") return false;
		if (result.outcome !== "settled") {
			say(
				`usertrust: hold ${entry.transferId} ${result.outcome} — ${result.reason ?? ""}${OUTCOME_NOTES.get(result.outcome) ?? ""}`,
			);
		}
		if (result.holdEnded !== true) {
			// Its window's outcome is journalled as for any settle, but the hold itself
			// may still be live: no fresh hold is made beside it, now or at a later re-fire
			// of this call (`keepForRelease`), and Stop gives it back once.
			await keepForRelease(entry, result.claim, result.outcome);
			throw new Error(
				`hold ${entry.transferId} ${result.outcome}, and the server has not confirmed it is gone; no fresh hold is made beside it`,
			);
		}
		return true;
	}
	// This claim only ENDS a deferred call's hold, and says so in the name it claims into.
	const claimed = await claimForRelease(entry.path);
	if (claimed === null) return false;
	// Unless its call RAN (`ran`: PostToolUse found the breaker open, and could not mark it
	// settle-attempted, `quarantineHold`): its gap is written first, and it is given back as
	// `call-ran`, never as a call that did not run.
	const ran = entry.ran === true;
	if (ran) await recordUnconfirmedCall(sessionId, entry, "call-ran");
	const capabilities = await serverCapabilities();
	if (capabilities?.has("release")) {
		const unconfirmed = await releaseUnconfirmed(entry.transferId, ran);
		if (unconfirmed !== null) {
			// The hold may still be live: no fresh hold is made beside it. Its record
			// stays settle-attempted (`.settling`), so Stop gives it back, and the call
			// fails as a failed authorization does.
			throw new Error(
				`${unconfirmed}; the hold may be live, so it is kept for Stop to give back, and no fresh hold is made beside it`,
			);
		}
	}
	await unlink(claimed).catch(() => {});
	return true;
}

/**
 * Give a resumed call's earlier hold back through `release`, and say why the hold
 * may still be live: null once it is GONE, released (200) or no longer held by the
 * server (a 404 `unknown transferId`: it expired, or another hook ended it). Any
 * other answer, or none, leaves it possibly live.
 */
async function releaseUnconfirmed(transferId, ran) {
	let response;
	try {
		response = await releaseHold(transferId, "a resumed tool call's earlier hold", {
			timeoutMs: Math.min(5000, timeLeft()),
			// The earlier hold belonged to a call that was deferred, not run; unless its call ran.
			releaseClass: ran ? "call-ran" : "unused",
		});
	} catch (err) {
		return `release ${transferId} failed (${err instanceof Error ? err.message : String(err)})`;
	}
	if (response.status === 200 || isUnknownTransfer(response)) return null;
	return `release ${transferId} returned ${response.status}`;
}

/**
 * Reserve this tool call's hold: the window (transcript mode), the authorize, and
 * the record PostToolUse settles. A call that already has a hold ends it first
 * (`retire`): a hold is never reused.
 */
async function reserve(input) {
	const toolInput = JSON.stringify(input.tool_input ?? {}).slice(0, MAX_CONTENT_CHARS);
	const content = settings().sendContent ? toolInput : '{"redacted":true}';
	const estimatedInputTokens = estimateTokens(toolInput);
	// The job open at THIS call, from this session's own log read now (never cached):
	// a switch applies from the next call, so the call that runs `start job-b` still
	// bills job-a. Read only for a server that honours `job` (older servers strip the
	// keys, and an unlabelled hold must stay byte-identical to today's).
	const callMs = hookStartedAt();
	// The job's TYPE rides only to a server that also lists `job-type` (one that lists `job` alone
	// is sent the job and no type): `resolveJob`'s `types` is the one gate, so the labels below ARE
	// the outgoing authorize capture, and what the hold file records is exactly what was sent.
	const probed = await serverCapabilities();
	const jobs = (await jobCapable(probed))
		? await resolveJob(sessionId, { types: await jobTypeCapable(probed) })
		: null;
	// A log stamped by a clock far AHEAD of this one (since corrected) makes this call's job unknown.
	const { labels: holdLabels, key: holdKey } = labelsFor(jobs, callMs);
	const prepared = await prepareWindow({
		sessionId,
		agentId,
		agentTypeHint: input.agent_type,
		input,
		jobs,
		holdKey,
	});
	if (prepared.becameSticky) {
		say(
			`usertrust: ${prepared.reason}; this agent now settles at the ESTIMATE for the rest of the session`,
		);
	}
	// A subagent whose transcript is not written yet (transcript.mjs `notWrittenYet`): its hold is
	// an estimate hold that this call's PostToolUse rules on (`resolveAwaitingHold`).
	const awaitingTranscript = prepared.mode === "unavailable" && prepared.awaitingTranscript;
	if (awaitingTranscript) {
		say(
			`usertrust: ${prepared.reason}; this tool's hold is ruled on at its PostToolUse: given back if the transcript exists by then (the transcript posts the usage), else settled at the estimate`,
		);
	} else if (prepared.mode === "unavailable") {
		say(
			`usertrust: transcript usage unavailable for now (${prepared.reason}); this tool's hold will be given back, not settled at the estimate — the usage stays in the transcript for a later settle point`,
		);
	}
	try {
		const transcriptMode = prepared.mode === "transcript";
		// Only an estimate-mode hold, or one awaiting its transcript, settles at the estimate.
		// Every other one is a transcript hold: settled at its window's counts, or given back.
		const settlesAtEstimate = prepared.mode === "estimate" || awaitingTranscript;
		// What the server honours decides what this hold may carry (see lib.mjs).
		// Unknown (a failed probe) reads as absent here: a key is sent only to a server
		// known to honour it, and a principal — on either path, in one shape — only to
		// a server that records one, or that a remembered answer says does (lib.mjs
		// `principalCapable`).
		const capabilities = await serverCapabilities();
		const keyed = capabilities?.has("idempotency-key") ?? false;
		const principal = !principalCapable(capabilities)
			? undefined
			: transcriptMode
				? prepared.principal
				: estimatePrincipalFor(sessionId, agentId, input.agent_type);
		let window = transcriptMode ? prepared.window : null;
		// What the hold is authorized with: its job, and when its usage began (the earlier
		// of this call and its first assigned message, so a window never starts after it
		// ends). Fixed here, from the capture the server will keep. Recomputed if the
		// window is dropped below.
		const holdAuthorizeLabels = () =>
			jobs === null
				? {}
				: {
						...holdLabels,
						usageFrom: isoOf(
							Math.min(
								callMs,
								window?.usageFrom === undefined ? callMs : Date.parse(window.usageFrom),
							),
						),
						...(window?.usageTo === undefined ? {} : { usageTo: window.usageTo }),
					};
		// The model when no window names one (transcript.mjs `holdModelFor`): never a default.
		const fallback = await holdModelFor({
			sessionId,
			agentId,
			input,
			lastModel: prepared.lastModel,
			readBefore: prepared.readBefore === true,
		});
		const holdModel = () => window?.model ?? fallback.model;
		const modelSource = () => (window ? "transcript" : fallback.source);
		// Never past the hook's own budget: a hook killed mid-call leaves the tool
		// ungoverned and this agent's lock held.
		const callTimeout = () => Math.min(5_000, timeLeft() - 500);
		// How long this call's hold should live (lib.mjs `holdTtlFor`): a long Bash or a subagent
		// asks for its hold to outlive it, so its budget stays reserved until it settles.
		const holdTtlMs = await holdTtlFor(toolName, input.tool_input);
		// The clock just before the authorize whose answer is used: its hold's life counts from no
		// earlier (lib.mjs `holdExpiresAt`).
		let sentAt;
		const authorizeOnce = () => {
			sentAt = Date.now();
			return serverRequest(
				"/v1/authorize",
				{
					model: holdModel(),
					// Both legs: a 1-token output hold under-debited every large tool result
					// because settle prices the whole response. A window's usage is
					// ADDED, so the pre-call budget check still covers the upcoming tool.
					...(window
						? holdEstimate(window.counts, capabilities, {
								toolInput: estimatedInputTokens,
								toolOutput: MAX_OUTPUT_TOKENS,
							})
						: { estimatedInputTokens, maxOutputTokens: MAX_OUTPUT_TOKENS }),
					// The searches the window's settle will state, so the hold covers their fee.
					...(window ? holdSearches(window.counts, capabilities) : {}),
					params: window
						? {
								hook: "PreToolUse",
								tool_name: toolName,
								usageOrigin: "transcript",
								agent_id: agentId,
								agent_type: prepared.agentType,
								messages: window.ids.length,
								modelSource: modelSource(),
							}
						: { hook: "PreToolUse", tool_name: toolName, modelSource: modelSource() },
					actor: window
						? `claude-code:${sessionId}:${prepared.agentType}:${safeName(agentId, "main")}`
						: `claude-code:${sessionId}`,
					messages: [{ role: "user", content }],
					...(window && keyed ? { idempotencyKey: prepared.key } : {}),
					...(principal === undefined ? {} : { principal }),
					...(holdTtlMs === undefined ? {} : { holdTtlMs }),
					...authorizeLabels(holdAuthorizeLabels()),
				},
				// Past the server's own deadline, so its 503 is received (`AUTHORIZE_TIMEOUT_MS`).
				{ timeoutMs: Math.min(AUTHORIZE_TIMEOUT_MS, timeLeft() - 500) },
			);
		};
		// A 503 `ledger_unavailable` (an outage, or a burst past what the server answers in time) is
		// tried once more, after a short wait, when the hook's budget leaves room for both
		// (`authorizeRetryWait`); a second miss is the outage it was, below. A refusal is a decision
		// and is never retried.
		const authorize = async () => {
			const response = await authorizeOnce();
			const wait = authorizeRetryWait(response, timeLeft());
			if (wait === null) return response;
			await new Promise((resolve) => setTimeout(resolve, wait));
			return await authorizeOnce();
		};
		let response = await authorize();
		if (window && keyed && isAlreadySettled(response)) {
			// An earlier settle of exactly this window landed, though the cursor never
			// heard: account it, and hold the tool alone.
			await prepared.settledElsewhere();
			window = null;
			response = await authorize();
		}
		const json =
			response.json && typeof response.json === "object" && !Array.isArray(response.json)
				? response.json
				: null;
		if (response.status === 200 && json?.shadow === true) {
			await prepared.abandon?.();
			proceed(`usertrust shadow mode: would_deny (${sanitizeReason(json.reason)}) — not enforced`);
		} else if (response.status === 200) {
			if (!isTransferId(json?.transferId)) {
				// The id would name the hold's file, as it is (lib.mjs `isTransferId`). A hold
				// it names is given back, through `release` only, and the call fails closed.
				await giveBackInvalid(json?.transferId, Math.max(250, callTimeout()));
				throw new Error(
					"malformed authorize response from governance server: its transferId is not a valid id",
				);
			}
			try {
				await recordPending(sessionId, agentId, {
					toolUseId: input.tool_use_id ?? null,
					transferId: json.transferId,
					startedAt: new Date(callMs).toISOString(),
					estimatedInputTokens,
					// The model the hold was authorized at: a replacement of an expired estimate hold is
					// authorized at it too (post-tool-use.mjs `settleEstimateHold`).
					holdModel: holdModel(),
					...holdLifeField(holdTtlMs, json),
					expiresAt: holdExpiresAt(sentAt, json),
					...(settlesAtEstimate
						? awaitingTranscript
							? { awaitingTranscript: true }
							: {}
						: {
								usage: "transcript",
								assignedIds: window?.ids ?? [],
								...(window?.counts ?? {}),
								...(window && keyed
									? { idempotencyKey: prepared.key, agentType: prepared.agentTypeRaw }
									: {}),
							}),
					...holdAuthorizeLabels(),
				});
			} catch (err) {
				// Unrecorded, the hold could never be settled: give it back now. `giveBack`
				// reports a refused or failed give-back; the error below says the rest.
				await giveBack(
					json.transferId,
					"pending hold could not be recorded",
					Math.max(250, callTimeout()),
					// No call has run under a hold that was never recorded.
					"unused",
				);
				throw err;
			}
			await prepared.commit?.(json.transferId);
			// Server text, raw here: `proceed` writes it only through `say`, which
			// sanitizes it.
			proceed(`usertrust: reserved ${json.transferId} (${json.estimatedCost} ut)`);
		} else if (
			(response.status === 402 || response.status === 403 || response.status === 429) &&
			keyRejection(response.status, json) === null
		) {
			// A refusal — budget (402), policy (403) or an anomaly cutoff (429) — is a
			// governance decision, not an outage: enforce denies it whatever UT_FAIL_OPEN
			// says, and watch records what it would have blocked. A 403 that rejects the KEY
			// is neither a refusal nor an outage (key-rejected.mjs): it is thrown below.
			await prepared.abandon?.();
			const error = sanitizeReason(json?.error, "denied");
			const reason = sanitizeReason(json?.reason);
			if (mode === "enforce") {
				deny(`usertrust ${error}: ${reason}`);
			} else {
				await recordWatchEvent({
					started: new Date(hookStartedAt()).toISOString(),
					kind: "would_block",
					session: sessionId,
					agent: agentId,
					tool: toolName,
					status: response.status,
					error: error.slice(0, MAX_REASON_CHARS),
					reason: reason.slice(0, MAX_REASON_CHARS),
					// With the `job` capability, a refused call names its job (or why it has none).
					...(holdAuthorizeLabels().job === undefined ? {} : { job: holdAuthorizeLabels().job }),
					// And its type, as the authorize carried it (or none), so watch data agrees with the chain.
					...(holdAuthorizeLabels().jobType === undefined
						? {}
						: { jobType: holdAuthorizeLabels().jobType }),
					...(holdAuthorizeLabels().typeSource === undefined
						? {}
						: { typeSource: holdAuthorizeLabels().typeSource }),
					...(holdAuthorizeLabels().jobState === undefined
						? {}
						: { jobState: holdAuthorizeLabels().jobState }),
				});
				proceed(`usertrust watch-only: would have blocked (${error}: ${reason}) — not enforced`);
			}
		} else {
			// A rejected key (a 401, or a 403 saying `unauthorized`) is a configuration failure, not
			// an outage (key-rejected.mjs); anything else is no usable answer.
			throw (
				keyRejection(response.status, json) ??
				new Error(`unexpected governance response ${response.status}`)
			);
		}
	} catch (err) {
		// Nothing was posted for the window: release it before failing closed (or open).
		await prepared.abandon?.();
		throw err;
	} finally {
		await prepared.release?.();
	}
}
