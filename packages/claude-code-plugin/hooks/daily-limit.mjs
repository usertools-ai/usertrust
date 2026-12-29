// The daily limit: `node daily-limit.mjs <hook>` (daily-limit.json). It shows what each reply cost,
// and once today's total reaches the user's `daily_limit` it asks before a tool call. It is a
// reminder, not a security control: it checks between actions, so the total can pass the limit, and
// anything it cannot read or count asks nothing and stops nothing.
//
// It is apart from the server hooks (launch.mjs): it needs no server, no key and no network, and it
// runs in its own process beside them. When a server's refusal and this question meet on one call,
// Claude Code takes the stricter (`deny` over `ask`). It NEVER answers `allow`.
//
// THE RAISE. A question that is shown is written down first, under its `tool_use_id`, with what a
// Yes adds to the day (`extra`, above `daily_limit`). Yes is known when that action ran: its
// PostToolUse or PostToolUseFailure, or, for a subagent launch, the subagent starting. The
// question's file is then renamed to a raise. The day's raise is the LARGEST `extra` of them, not
// their sum: two questions asked at once name the same new limit, and two Yeses give it once. A No
// leaves a question nothing can answer, since no other call has its id.
import { readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { limitOptions } from "./config.mjs";

const { limit, malformed, showCost } = limitOptions();
const hook = process.argv[2];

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
		if (hook === "pre-tool-use") await preToolUse({ lib, usage, day, dir, input });
		else if (hook === "post-tool-use") await answeredYes(dir, questionName(usage, input));
		else if (hook === "subagent-start") await subagentStart({ lib, usage, dir, input });
		else if (hook === "stop") await stop({ lib, usage, day, dir, input });
		else if (hook === "subagent-stop") await subagentStop({ usage, day, dir, input });
		else if (hook === "session-end") await sessionEnd({ lib, usage, day, dir, input });
	} catch (err) {
		const why = err?.code ?? err?.message ?? "error";
		lib.say(`usertrust: daily limit: ${hook} failed: ${why}`);
		if (hook === "session-start") return start(lib, input, why);
		if (hook === "subagent-stop" || hook === "session-end") return;
		if (dir !== null && (await firstFailure({ lib, usage, dir, input }))) {
			lib.announce(
				`usertrust: today's cost could not be counted (${why}), so ${limit > 0 ? "the daily limit is not asking" : "it is not shown"}.`,
			);
		}
		return;
	}
	if (hook === "session-start") await start(lib, input, null);
}

/** Dollars, to the cent, with `~` when some of it is at the fallback rates. */
function money({ cost, estimated = false }) {
	const about = estimated ? "~" : "";
	if (cost > 0 && cost < 100) return `${about}under $0.01`;
	return `${about}$${(Math.round(cost / 100) / 100).toFixed(2)}`;
}

async function start(lib, input, failure) {
	const line = await startLine(input, failure);
	if (line !== null) lib.announce(line);
}

/** SessionStart's line, or null: with a server configured and no limit, there is nothing to say. */
async function startLine(input, failure) {
	if (malformed) {
		return "usertrust: the daily limit setting is not an amount in dollars, so no limit is set.";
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

/** Whether this is the session's first failure: it is said once, on whichever day it came. */
async function firstFailure({ lib, usage, dir, input }) {
	const name = `failed-${usage.hashOf(String(input?.session_id))}`;
	try {
		const days = await readdir(join(dir, ".."));
		for (const day of days) {
			if ((await readdir(join(dir, "..", day))).includes(name)) return false;
		}
		await lib.writeFileAtomic(join(dir, name), "");
		return true;
	} catch {
		return false;
	}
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
const LAUNCHES = new Set(["Agent", "Task"]);

const ANSWER_FILE = /^(?:asked|raise)-[0-9a-f]{32}-[0-9a-f]{32}\.json$/;

/** The file of a call's question, by its session and its `tool_use_id`. */
function questionName(usage, input) {
	if (typeof input.tool_use_id !== "string" || input.tool_use_id === "") {
		throw new Error("no tool_use_id");
	}
	return `asked-${usage.hashOf(input.session_id)}-${usage.hashOf(input.tool_use_id)}.json`;
}

/** The day's questions (`asked-`) or raises (`raise-`) whose file name starts with `prefix`. */
async function answers(lib, dir, prefix) {
	const names = (await readdir(dir)).filter((n) => ANSWER_FILE.test(n) && n.startsWith(prefix));
	const read = await Promise.all(
		names.map(async (name) => {
			try {
				const value = JSON.parse(await lib.readRegular(join(dir, name), lib.READ_BOUND.record));
				return Number.isSafeInteger(value?.extra) ? { ...value, name } : null;
			} catch {
				return null;
			}
		}),
	);
	return read.filter((value) => value !== null);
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
	const raises = await answers(lib, dir, "raise-");
	return limit + Math.max(0, ...raises.map((raise) => raise.extra));
}

async function preToolUse({ lib, usage, day, dir, input }) {
	if (NEVER_ASKED.has(input.tool_name)) return;
	const state = await usage.countSession(input, day, dir);
	const total = await usage.dayTotal(state, dir);
	const allowance = await allowanceToday(lib, dir);
	if (total.cost < allowance) return;
	// The limit once more, or as many times as it takes to be above the total.
	const next = allowance + (Math.floor((total.cost - allowance) / limit) + 1) * limit;
	const { transcriptPathFor } = await import("./transcript.mjs");
	const transcript = transcriptPathFor(input, input.agent_id ?? "main");
	const launch = LAUNCHES.has(input.tool_name);
	await lib.writeFileAtomic(
		join(dir, questionName(usage, input)),
		JSON.stringify({
			extra: next - limit,
			at: Date.now(),
			// Only for a launch: how its subagent's start is known to be the answer (`subagentStart`).
			...(launch && {
				launch: String(input.tool_input?.subagent_type ?? ""),
				call: input.tool_use_id,
				transcript,
				offset: state.offsets[transcript] ?? 0,
			}),
		}),
	);
	const current =
		allowance === limit
			? `Your daily limit is ${money({ cost: limit })}.`
			: `Today's limit is ${money({ cost: allowance })}.`;
	ask(
		lib.sanitizeReason(
			`usertrust: Claude Code has used ${money(total)} today at API prices. ${current} Yes allows this action and raises today's limit to ${money({ cost: next })}. No stops this action.`,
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
 * A subagent started: the Yes to the launch that was asked about, whose own PostToolUse may come
 * only when the subagent ends. The event names no call, so it is matched to the session's oldest
 * open launch question, of the same agent type when the call named one. A launch that was refused has
 * its result in the transcript by then, and one still running has none: a question whose call has a
 * result is dropped, and never read as a Yes.
 */
async function subagentStart({ lib, usage, dir, input }) {
	const open = await answers(lib, dir, `asked-${usage.hashOf(input.session_id)}-`);
	const launches = open.filter((q) => typeof q.launch === "string").sort((a, b) => a.at - b.at);
	for (const question of launches) {
		const type = question.launch.toLowerCase();
		if (type !== "" && input.agent_type && String(input.agent_type).toLowerCase() !== type) {
			continue;
		}
		let answered = false;
		await usage.readLines(question.transcript, question.offset, Date.now() + 2_000, (line) => {
			if (line.includes('"tool_result"') && line.includes(question.call)) answered = true;
		});
		if (!answered) return answeredYes(dir, question.name);
		await unlink(join(dir, question.name)).catch(() => {});
	}
}

/** The reply is done: count it, and show what it cost. */
async function stop({ lib, usage, day, dir, input }) {
	const { awaitFinalResponse } = await import("./transcript.mjs");
	await awaitFinalResponse(input.transcript_path, input.last_assistant_message);
	const state = await usage.countSession(input, day, dir);
	if (!showCost) return;
	const total = await usage.dayTotal(state, dir);
	const reply = await usage.replyCost(input, state, day);
	if (total.cost === 0 && reply.cost === 0) return;
	const of = limit > 0 ? ` of ${money({ cost: await allowanceToday(lib, dir) })}` : "";
	lib.announce(
		`usertrust: this reply ${money(reply)} · today ${money(total)}${of} · at API prices`,
	);
}

/**
 * A subagent is done: count its last response, which no hook of the session may follow (one in the
 * background can end after its parent's Stop). It says nothing. Claude Code's own small agents, such
 * as the one that suggests a prompt, end here too, with an empty `agent_type`: no one waits for those
 * (https://code.claude.com/docs/en/hooks#subagentstop-input).
 */
async function subagentStop({ usage, day, dir, input }) {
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
if (hook === "session-start" || limit > 0 || (counts && showCost)) await run();
