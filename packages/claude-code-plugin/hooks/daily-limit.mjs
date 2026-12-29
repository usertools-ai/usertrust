// The daily limit: `node daily-limit.mjs <hook>` (daily-limit.json). It shows what each reply cost,
// and once today's total reaches the user's `daily_limit` it asks before a tool call. It is a
// reminder, not a security control: it checks between actions, so the total can pass the limit, and
// when it cannot count at all it asks nothing and stops nothing. When it can count a part, it asks on
// that part. Either way it says so.
//
// It is apart from the server hooks (launch.mjs): it needs no server, no key and no network, and it
// runs in its own process beside them. When a server's refusal and this question meet on one call,
// Claude Code takes the stricter (`deny` over `ask`). It NEVER answers `allow`.
//
// THE RAISE. A question that is shown is written down first, under its `tool_use_id`, with what a
// Yes adds to the day (`extra`, above `daily_limit`). Yes is known when that action ran: its
// PostToolUse or PostToolUseFailure, or, for a subagent launch, a hook of that very subagent. The
// question's file is then renamed to a raise. The day's raise is the LARGEST `extra` of them, not
// their sum: two questions asked at once name the same new limit, and two Yeses give it once. A No
// leaves a question nothing can answer, since no other call has its id.
//
// WHAT IT CANNOT COUNT it says once in the session, and a file in the state directory notes that it
// did (`firstTime`). Where that file cannot be written, only Stop says it: once a reply, whatever
// failed, and never once an action. SessionStart says it by itself, each time.
import { constants } from "node:fs";
import { access, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { limitOptions } from "./config.mjs";

const { limit, malformed, showCost } = limitOptions();
const hook = process.argv[2];
const MALFORMED = "the daily limit setting is not an amount in dollars, so no limit is set";

async function run() {
	const lib = await import("./lib.mjs");
	const usage = await import("./daily-usage.mjs");
	const day = usage.dayOf(Date.now());
	let input = {};
	let dir = null;
	try {
		input = JSON.parse((await lib.readStdin()) || "{}");
		if (hook !== "session-start" && (typeof input.session_id !== "string" || !input.session_id)) {
			throw new Error("no session id");
		}
		dir = await usage.dayDir(day);
		if (hook === "session-start") await access(dir, constants.W_OK | constants.X_OK);
		if (hook === "pre-tool-use") await preToolUse({ lib, usage, day, dir, input });
		else if (hook === "post-tool-use") await answeredYes(dir, questionName(usage, input));
		else if (hook === "stop") await stop({ lib, usage, day, dir, input });
		else if (hook === "subagent-stop") await subagentStop({ lib, usage, day, dir, input });
		else if (hook === "session-end") await sessionEnd({ lib, usage, day, dir, input });
	} catch (err) {
		const why = err?.code ?? err?.message ?? "error";
		lib.say(`usertrust: daily limit: ${hook} failed: ${why}`);
		if (hook === "session-start") return start({ lib, usage, dir, input }, why);
		// The others say nothing: what one of them could not do, the next of these two meets as well. A
		// Yes that PostToolUse could not record is asked for again.
		if (hook !== "pre-tool-use" && hook !== "stop") return;
		if (await firstTime("failed", { usage, dir, input })) {
			lib.announce(
				`usertrust: today's cost could not be counted (${why}), so ${limit > 0 ? "the daily limit is not asking" : "it is not shown"}.`,
			);
		}
		return;
	}
	if (hook === "session-start") await start({ lib, usage, dir, input }, null);
}

/** Dollars, to the cent, with `~` when some of it is at the fallback rates. */
function money({ cost, estimated = false }) {
	const about = estimated ? "~" : "";
	if (cost > 0 && cost < 100) return `${about}under $0.01`;
	return `${about}$${(Math.round(cost / 100) / 100).toFixed(2)}`;
}

async function start(context, failure) {
	const line = await startLine(context.input, failure);
	if (line !== null) context.lib.announce(line);
	// So that Stop, which also says it, does not say it again.
	if (malformed) await firstTime("malformed", context);
}

/** SessionStart's line, or null: with a server configured and no limit, there is nothing to say. */
async function startLine(input, failure) {
	if (malformed) {
		return `usertrust: ${MALFORMED}.`;
	}
	if (failure !== null && (limit > 0 || showCost)) {
		return `usertrust: today's cost cannot be counted (${failure}), so ${limit > 0 ? "the daily limit is not asking" : "it is not shown"}.`;
	}
	if (limit > 0) {
		return `usertrust: your daily limit is ${money({ cost: limit })} at API prices. Claude Code asks you when today's total reaches it.`;
	}
	const { passwdHome } = await import("./config.mjs");
	const { withoutServer } = await import("./session.mjs");
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	return withoutServer({ payload: input, passwdHome: passwdHome(), uid })
		? 'usertrust: no daily limit is set. To set one, run /config and fill in "Daily limit in US dollars".'
		: null;
}

/**
 * Whether to tell the user this `kind` of thing now: the session's first time, on whichever day it
 * was. When that cannot be told, because the state directory or the session's id is what failed, it
 * is yes at Stop and no at an action (see the top of this file).
 */
async function firstTime(kind, { usage, dir, input }) {
	const session = input?.session_id;
	try {
		if (dir === null || typeof session !== "string" || session === "") throw new Error("no note");
		const name = `${kind}-${usage.hashOf(session)}`;
		for (const day of await readdir(join(dir, ".."))) {
			const names = await readdir(join(dir, "..", day)).catch(() => []);
			if (names.includes(name)) return false;
		}
		await writeFile(join(dir, name), "", { flag: "wx", mode: 0o600 });
		return true;
	} catch (err) {
		// EEXIST: another hook of the session, at the same moment, says it.
		return hook === "stop" && err?.code !== "EEXIST";
	}
}

/** What to say, once in the session, when the day's total lacks something. Null when it does not. */
async function gapNotice({ gap }, context) {
	if (gap === undefined || !(await firstTime("partial", context))) return null;
	return `part of today's cost could not be read (${gap})`;
}

/** Tools that are never asked about: they are questions to the user themselves, or end the session. */
const NEVER_ASKED = new Set([
	"AskUserQuestion",
	"ExitPlanMode",
	"EndConversation",
	// In auto mode its question is never shown and the call runs, which would read as a Yes no one gave
	// (https://code.claude.com/docs/en/hooks#pretooluse-ask-decisions-in-auto-mode).
	"SubagentHandback",
]);

const RAISE_FILE = /^raise-[0-9a-f]{32}-[0-9a-f]{32}\.json$/;

/** The file of a call's question, by its session and its `tool_use_id`. */
function questionName(usage, input) {
	if (typeof input.tool_use_id !== "string" || input.tool_use_id === "") {
		throw new Error("no tool_use_id");
	}
	return `asked-${usage.hashOf(input.session_id)}-${usage.hashOf(input.tool_use_id)}.json`;
}

/** Yes: the question becomes a raise, in one rename. No question by that name is no answer. */
async function answeredYes(dir, name) {
	try {
		await rename(join(dir, name), join(dir, name.replace(/^asked-/, "raise-")));
	} catch (err) {
		if (err?.code !== "ENOENT") throw err;
	}
}

/** Today's allowance: the limit as it is set now, and the day's raise. */
async function allowanceToday(lib, dir) {
	const extras = (await readdir(dir))
		.filter((name) => RAISE_FILE.test(name))
		.map(async (name) => {
			try {
				const text = await lib.readRegular(join(dir, name), lib.READ_BOUND.record);
				const { extra } = JSON.parse(text);
				return Number.isSafeInteger(extra) ? extra : 0;
			} catch {
				return 0;
			}
		});
	return limit + Math.max(0, ...(await Promise.all(extras)));
}

async function preToolUse({ lib, usage, day, dir, input }) {
	await answeredByAgent({ lib, usage, dir, input });
	if (NEVER_ASKED.has(input.tool_name)) return;
	const state = await usage.countSession(input, day, dir);
	const total = await usage.dayTotal(state, dir);
	const allowance = await allowanceToday(lib, dir);
	if (total.cost < allowance) {
		const notice = await gapNotice(total, { usage, dir, input });
		if (notice !== null) lib.announce(`usertrust: ${notice}, so the total may be too low.`);
		return;
	}
	// The limit once more, or as many times as it takes to be above the total.
	const next = allowance + (Math.floor((total.cost - allowance) / limit) + 1) * limit;
	const question = JSON.stringify({ extra: next - limit });
	await lib.writeFileAtomic(join(dir, questionName(usage, input)), question);
	const notice = await gapNotice(total, { usage, dir, input });
	const tooLow = notice === null ? "" : ` This total may be too low: ${notice}.`;
	const current =
		allowance === limit
			? `Your daily limit is ${money({ cost: limit })}.`
			: `Today's limit is ${money({ cost: allowance })}.`;
	ask(
		lib.sanitizeReason(
			`usertrust: Claude Code has used ${money(total)} today at API prices. ${current} Yes allows this action and raises today's limit to ${money({ cost: next })}. No stops this action.${tooLow}`,
		),
	);
}

/** The one permission decision this hook ever makes, in every permission mode: ask the user. */
function ask(reason) {
	process.stdout.write(
		JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "ask",
				permissionDecisionReason: reason,
			},
		}),
	);
}

/**
 * An agent that runs is a Yes to the launch it came from, whose own PostToolUse comes only when the
 * agent ends. The link is the agent's meta file, beside its transcript, whose `toolUseId` is the
 * `tool_use_id` of that launch. It is not documented. Observed on Claude Code v2.1.358, in
 * foreground and background launches: not there yet at SubagentStart, there from the agent's first
 * PreToolUse on. A launch by a subagent was not observed. With no such file or id, no question is
 * answered: the user may be asked once more, and never has a raise they did not give.
 */
async function answeredByAgent({ lib, usage, dir, input }) {
	if (typeof input.agent_id !== "string") return;
	const { transcriptPathFor } = await import("./transcript.mjs");
	let launch;
	try {
		const path = transcriptPathFor(input, input.agent_id).replace(/\.jsonl$/, ".meta.json");
		launch = JSON.parse(await lib.readRegular(path, lib.READ_BOUND.record)).toolUseId;
	} catch {
		return;
	}
	if (typeof launch !== "string" || launch === "") return;
	await answeredYes(dir, questionName(usage, { ...input, tool_use_id: launch }));
}

/**
 * The reply is done: count it, and show what it cost. A limit that was changed in the session to
 * something that is no amount is no limit, and this is the first hook that can say so.
 */
async function stop(context) {
	const parts = limit > 0 || showCost ? await replyParts(context) : [];
	if (malformed && (await firstTime("malformed", context))) parts.push(MALFORMED);
	if (parts.length > 0) context.lib.announce(`usertrust: ${parts.join(" · ")}`);
}

async function replyParts({ lib, usage, day, dir, input }) {
	const { awaitFinalResponse } = await import("./transcript.mjs");
	await awaitFinalResponse(input.transcript_path, input.last_assistant_message);
	const state = await usage.countSession(input, day, dir);
	const total = await usage.dayTotal(state, dir);
	const parts = [];
	if (showCost) {
		const reply = await usage.replyCost(input, state, day);
		const of = limit > 0 ? ` of ${money({ cost: await allowanceToday(lib, dir) })}` : "";
		if (total.cost > 0 || reply.cost > 0) {
			parts.push(`this reply ${money(reply)} · today ${money(total)}${of} · at API prices`);
		}
	}
	const notice = await gapNotice(total, { usage, dir, input });
	if (notice !== null) parts.push(`${notice}, so the total may be too low`);
	return parts;
}

/**
 * A subagent is done: count its last response, which no hook of the session may follow (one in the
 * background can end after its parent's Stop). It says nothing. Claude Code's own small agents, such
 * as the one that suggests a prompt, end here too, with an empty `agent_type`: no one waits for those
 * (https://code.claude.com/docs/en/hooks#subagentstop-input).
 */
async function subagentStop({ lib, usage, day, dir, input }) {
	await answeredByAgent({ lib, usage, dir, input });
	const { awaitFinalResponse, transcriptPathFor } = await import("./transcript.mjs");
	if (input.agent_type !== "") {
		const transcript = transcriptPathFor(input, input.agent_id);
		await awaitFinalResponse(transcript, input.last_assistant_message);
	}
	await usage.countSession(input, day, dir);
}

/**
 * The session is over: count what no Stop did (an interrupted turn has none), since other sessions
 * add only what this one saved. It says nothing. Claude Code gives SessionEnd far less time than
 * any other hook (lib.mjs `sessionEndBudgetMs`), so this reads for that long and saves its place.
 */
async function sessionEnd({ lib, usage, day, dir, input }) {
	await usage.countSession(input, day, dir, lib.hookStartedAt() + lib.sessionEndBudgetMs());
}

// Without a limit there is only the cost to count and show: the other hooks end here, with nothing
// loaded.
const counts = hook === "stop" || hook === "subagent-stop" || hook === "session-end";
const says = hook === "session-start" || (hook === "stop" && malformed);
if (says || limit > 0 || (counts && showCost)) await run();
