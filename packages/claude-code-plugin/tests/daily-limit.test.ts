// The daily limit, driven as Claude Code drives it: each hook is the shell command that
// hooks/daily-limit.json (or hooks/hooks.json, for the server hooks beside it) registers for the
// event, with JSON on stdin and the answer on stdout. Every transcript is invented, and every home,
// config directory and state directory is a temporary one.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import {
	appendFile,
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error TS7016: the hooks are plain .mjs, without type declarations.
const { dayOf, dayTotal } = (await import("../hooks/daily-usage.mjs")) as {
	dayOf(ms: number): { name: string };
	dayTotal(state: object, dir: string): Promise<{ cost: number; estimated: boolean }>;
};

const PLUGIN = join(import.meta.dirname, "..");
const HOOKS = join(PLUGIN, "hooks");
const ROOT = join(PLUGIN, "..", "..");
const PRELOADS = ["passwd-home.mjs", "clock-at.mjs"]
	.map((name) => `--import=${pathToFileURL(join(import.meta.dirname, "helpers", name)).href}`)
	.join(" ");

type Manifest = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
const manifest = (name: string) => JSON.parse(readFileSync(join(HOOKS, name), "utf-8")) as Manifest;
const LIMIT_HOOKS = manifest("daily-limit.json");
const SERVER_HOOKS = manifest("hooks.json");

interface Ran {
	code: number | null;
	stdout: string;
	stderr: string;
	/** The hook's one JSON answer, or null when it said nothing. */
	answer: {
		systemMessage?: string;
		hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
	} | null;
}

let home: string;
let projects: string;
/** Noon today, so no test but the midnight ones can straddle a day. */
let now: number;
let server: Server | undefined;

beforeEach(async () => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "utcc-limit-")));
	projects = join(home, "projects");
	await mkdir(projects);
	now = new Date().setHours(12, 0, 0, 0);
});

afterEach(async () => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
	await rm(home, { recursive: true, force: true });
});

const LIMIT_20 = { CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "20", CLAUDE_PLUGIN_OPTION_SHOW_COST: "true" };

/** Run the command a hooks file registers for an event, as Claude Code would. */
function fire(
	event: string,
	input: Record<string, unknown>,
	env: Record<string, string> = LIMIT_20,
	hooks: Manifest = LIMIT_HOOKS,
): Promise<Ran> {
	const command = hooks.hooks[event]?.[0]?.hooks[0]?.command;
	if (command === undefined) throw new Error(`no hook for ${event}`);
	return new Promise((resolve, reject) => {
		const child = spawn("sh", ["-c", command], {
			// Nothing of this machine's environment but the way to node.
			env: {
				PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
				HOME: home,
				TEST_PASSWD_HOME: home,
				CLAUDE_CONFIG_DIR: join(home, ".claude"),
				CLAUDE_PLUGIN_ROOT: PLUGIN,
				NODE_OPTIONS: PRELOADS,
				TEST_NOW: String(now),
				...env,
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code, stdout, stderr, answer: stdout === "" ? null : JSON.parse(stdout) }),
		);
		child.stdin.end(JSON.stringify({ hook_event_name: event, ...input }));
	});
}

const transcript = (session: string) => join(projects, `${session}.jsonl`);
const subagentTranscript = (session: string, agent: string) =>
	join(projects, session, "subagents", `agent-${agent}.jsonl`);
const base = (session = "s1") => ({
	session_id: session,
	transcript_path: transcript(session),
	permission_mode: "default",
});
let calls = 0;
const call = (session = "s1", fields: Record<string, unknown> = {}) => {
	calls += 1;
	return {
		...base(session),
		tool_name: "Bash",
		tool_input: {},
		tool_use_id: `toolu_${calls}`,
		...fields,
	};
};

/** One transcript line of a response that costs `dollars`, all of it fresh input at $1 per million. */
const response = (
	id: string,
	dollars: number,
	{ at = now, model = "claude-haiku-4-5", stop = "tool_use", text = "invented" } = {},
) =>
	`${JSON.stringify({
		type: "assistant",
		timestamp: new Date(at).toISOString(),
		message: {
			id,
			model,
			role: "assistant",
			stop_reason: stop,
			content: [{ type: "text", text }],
			usage: { input_tokens: Math.round(dollars * 1_000_000), output_tokens: 0 },
		},
	})}\n`;
const prompt = (at = now, fields: Record<string, unknown> = {}) =>
	`${JSON.stringify({
		type: "user",
		timestamp: new Date(at).toISOString(),
		message: { role: "user", content: "invented" },
		...fields,
	})}\n`;
const result = (id: string, at = now) =>
	`${JSON.stringify({
		type: "user",
		timestamp: new Date(at).toISOString(),
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "refused" }],
		},
	})}\n`;
/** The line Claude Code writes when its WebSearch tool ends, with how many searches it ran. */
const search = (id: string, searchCount: unknown, at = now) =>
	`${JSON.stringify({
		type: "user",
		timestamp: new Date(at).toISOString(),
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, content: "found" }],
		},
		toolUseResult: { query: "invented", results: [], durationSeconds: 1.5, searchCount },
	})}\n`;

async function append(path: string, ...lines: string[]): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, lines.join(""));
}

const decision = (ran: Ran) => ran.answer?.hookSpecificOutput?.permissionDecision;
const reason = (ran: Ran) => ran.answer?.hookSpecificOutput?.permissionDecisionReason;
const today = async (session = "s1", env = LIMIT_20) =>
	/today (\S+(?: \$0\.01)?)/.exec(
		(await fire("Stop", base(session), env)).answer?.systemMessage ?? "",
	)?.[1];
const stateDir = () => join(home, ".local", "state", "usertrust", "daily-limit");
const FIRST_QUESTION =
	"usertrust: Claude Code has used $20.14 today at API prices. Your daily limit is $20.00. Yes allows this action and raises today's limit to $40.00. No stops this action.";

describe("counting", () => {
	it("one response written several times counts once, at its largest cost", async () => {
		await append(
			transcript("s1"),
			response("m1", 1),
			response("m1", 3),
			response("m1", 2),
			response("m2", 0.5),
		);
		expect(await today()).toBe("$3.50");
	});

	it("the same id in two sessions counts once, and each session's own responses count", async () => {
		await append(transcript("s1"), response("shared", 2), response("a", 1));
		await append(transcript("s2"), response("shared", 2), response("b", 4));
		expect(await today("s1")).toBe("$3.00");
		expect(await today("s2")).toBe("$7.00");
		expect(await today("s1")).toBe("$7.00");
	});

	it("a last line still being written is read once it is whole", async () => {
		const line = response("m2", 5);
		await append(transcript("s1"), response("m1", 1), line.slice(0, 60));
		expect(await today()).toBe("$1.00");
		await append(transcript("s1"), line.slice(60));
		expect(await today()).toBe("$6.00");
	});

	it("usage that arrives after a PreToolUse is counted at the next hook", async () => {
		await append(transcript("s1"), prompt());
		expect((await fire("PreToolUse", call())).stdout).toBe("");
		await append(transcript("s1"), response("m1", 20.14));
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
	});

	it.each([
		["a limit set", { ...LIMIT_20, CLAUDE_PLUGIN_OPTION_SHOW_COST: "false" }],
		["the cost shown", {}],
	])(
		"SessionEnd counts what a session interrupted without a Stop left, and prints nothing (%s)",
		async (_, env) => {
			await append(transcript("s2"), response("m2", 1));
			await append(transcript("s1"), prompt());
			await fire("PreToolUse", call("s1"), env);
			await append(transcript("s1"), response("m1", 20.14));
			await append(subagentTranscript("s1", "a1"), response("m3", 2));
			const ran = await fire("SessionEnd", { ...base("s1"), reason: "prompt_input_exit" }, env);
			expect([ran.code, ran.stdout, ran.stderr]).toEqual([0, "", ""]);
			expect(await today("s2")).toBe("$23.14");
		},
	);

	it.each([
		["a limit set", { ...LIMIT_20, CLAUDE_PLUGIN_OPTION_SHOW_COST: "false" }],
		["the cost shown", {}],
	])(
		"SubagentStop counts a background subagent that ends after its parent's Stop, once its last response is written, and prints nothing (%s)",
		async (_, env) => {
			await append(transcript("s2"), response("m2", 1));
			await append(transcript("s1"), prompt(), response("m1", 1));
			await append(subagentTranscript("s1", "a1"), response("m3", 1));
			await fire("Stop", base("s1"), env);
			const last = "the final words";
			const ran = fire(
				"SubagentStop",
				{ ...base("s1"), agent_id: "a1", agent_type: "Explore", last_assistant_message: last },
				env,
			);
			// timing: written while the hook waits up to 2 s for it; before it starts is also correct
			await new Promise((resolve) => setTimeout(resolve, 300));
			const final = response("m4", 20, { stop: "end_turn", text: last });
			await append(subagentTranscript("s1", "a1"), final);
			const { code, stdout, stderr } = await ran;
			expect([code, stdout, stderr]).toEqual([0, "", ""]);
			expect(await today("s2")).toBe("$23.00");
		},
	);

	it("SubagentStop that cannot count says nothing on stdout", async () => {
		const ran = await fire("SubagentStop", { ...base("s1"), agent_id: "a1", agent_type: "" });
		expect([ran.code, ran.stdout]).toEqual([0, ""]);
	});

	it("SessionEnd over the limit asks nothing, and one that cannot count says nothing", async () => {
		await append(transcript("s1"), response("m1", 99));
		expect((await fire("SessionEnd", { ...base("s1"), reason: "other" })).stdout).toBe("");
		const unreadable = await fire("SessionEnd", { ...base("s2"), reason: "other" });
		expect([unreadable.code, unreadable.stdout]).toEqual([0, ""]);
		// It did not use up the session's one notice.
		expect((await fire("PreToolUse", call("s2"))).answer?.systemMessage).toContain("not asking");
	});

	it("SessionEnd keeps to the time Claude Code gives it, and the next hook reads what is left", async () => {
		await append(transcript("s1"), response("m1", 1));
		await append(transcript("s2"), response("m2", 2));
		// 300 ms are kept for node to start and exit, so this leaves none to read in.
		const env = { ...LIMIT_20, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "300" };
		await fire("SessionEnd", { ...base("s1"), reason: "other" }, env);
		expect(await today("s2")).toBe("$2.00");
		expect(await today("s1")).toBe("$3.00");
	});

	it("a transcript that shrank is read from its start, and nothing counts twice", async () => {
		await append(transcript("s1"), response("m1", 1), response("m2", 2), response("m3", 3));
		expect(await today()).toBe("$6.00");
		await writeFile(transcript("s1"), response("m2", 2) + response("m4", 4));
		expect(await today()).toBe("$10.00");
	});

	it("subagents count, a Workflow's included, and a fork's copy of its parent's responses does not", async () => {
		await append(transcript("s1"), response("m1", 1));
		await append(subagentTranscript("s1", "a1"), response("m1", 1), response("m2", 2));
		await append(
			join(projects, "s1", "subagents", "workflows", "wf_1a2b3c4d-5e6", "agent-a2.jsonl"),
			response("m3", 4),
		);
		expect(await today()).toBe("$7.00");
	});

	it("Claude Code's own placeholder messages, and lines that are not JSON, cost nothing", async () => {
		await append(
			transcript("s1"),
			response("m1", 1),
			response("m2", 9, { model: "<synthetic>" }),
			'{"usage" broken\n',
		);
		expect(await today()).toBe("$1.00");
	});

	it("a model with no price is counted at the dearest rate, and every figure it is in says ~", async () => {
		// $25 per million input tokens: 25 times what `response` was written for.
		await append(transcript("s1"), prompt(), response("m1", 1, { model: "no-such-model" }));
		expect((await fire("Stop", base())).answer?.systemMessage).toBe(
			"usertrust: this reply ~$25.00 · today ~$25.00 of $20.00 · at API prices",
		);
		expect(reason(await fire("PreToolUse", call()))).toContain("has used ~$25.00 today");
	});

	it("a response belongs to the local day of its own timestamp, and the total starts again at midnight", async () => {
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		await append(
			transcript("s1"),
			response("m1", 30, { at: midnight - 1 }),
			response("m2", 1, { at: midnight }),
		);
		now = midnight - 1_000;
		expect(await today()).toBe("$30.00");
		now = midnight + 1_000;
		expect(await today()).toBe("$1.00");
	});

	describe("a response written on both sides of midnight", () => {
		let midnight: number;
		/** $1 stated before midnight and $2 after, with another call's result written between them. */
		let lines: string[];
		beforeEach(() => {
			midnight = new Date(now).setHours(24, 0, 0, 0);
			lines = [
				prompt(midnight - 9_000),
				response("m1", 1, { at: midnight - 1_000 }),
				search("toolu_a", 1, midnight - 500),
				response("m1", 2, { at: midnight + 1_000 }),
			];
		});

		it("belongs whole to the day it began, and adds nothing to the next", async () => {
			await append(transcript("s1"), ...lines.slice(0, 3));
			now = midnight - 100;
			expect(await today()).toBe("$1.01");
			await append(
				transcript("s1"),
				...lines.slice(3),
				response("m2", 4, { at: midnight + 2_000 }),
			);
			now = midnight + 3_000;
			// The reply is all of it: the $2 once, the search, and the next response.
			expect((await fire("Stop", base())).answer?.systemMessage).toContain(
				"this reply $6.01 · today $4.00 of",
			);
			now = midnight - 100;
			expect(await today()).toBe("$2.01");
		});

		it("adds nothing to the next day when a hook read its first line and a later one the rest", async () => {
			now = midnight + 500;
			await append(transcript("s1"), ...lines.slice(0, 3));
			await fire("PreToolUse", call());
			await append(transcript("s1"), ...lines.slice(3));
			now = midnight + 3_000;
			expect((await fire("Stop", base())).answer?.systemMessage).toContain(
				"this reply $2.01 · today $0.00 of",
			);
		});

		it("follows the same rule where its lines were copied: a resumed session, and a subagent", async () => {
			now = midnight + 3_000;
			await append(transcript("s1"), ...lines);
			await append(transcript("s2"), ...lines, response("m2", 4, { at: midnight + 2_000 }));
			await append(subagentTranscript("s2", "a1"), ...lines);
			await fire("Stop", base("s1"));
			expect(await today("s2")).toBe("$4.00");
			expect(await today("s1")).toBe("$4.00");
		});

		it("no other old response is remembered", async () => {
			now = midnight + 3_000;
			const old = Array.from({ length: 20 }, (_, i) =>
				response(`old_${i}`, 1, { at: midnight - 60_000 + i }),
			);
			await append(transcript("s1"), ...old, ...lines);
			await today();
			const [day] = (await readdir(stateDir())).sort().reverse();
			const [file] = await readdir(join(stateDir(), day as string));
			const saved = await readFile(join(stateDir(), day as string, file as string), "utf-8");
			expect(saved).toContain('"m1"');
			expect(saved).not.toContain("old_");
		});
	});

	it("the local day follows the time zone, not UTC", async () => {
		const at = Date.parse("2026-03-10T03:00:00Z");
		await append(transcript("s1"), response("m1", 2, { at }));
		now = Date.parse("2026-03-10T04:00:00Z");
		expect(await today("s1", { ...LIMIT_20, TZ: "UTC" } as typeof LIMIT_20)).toBe("$2.00");
		const west = { ...LIMIT_20, TZ: "America/Los_Angeles" } as typeof LIMIT_20;
		expect(await today("s1", west)).toBe("$2.00");
		expect((await readdir(stateDir())).sort()).toEqual(["2026-03-09", "2026-03-10"]);
	});

	it("hooks running at the same moment, of one session and of two, neither lose nor double a cost", async () => {
		for (const [n, session] of ["s1", "s2"].entries()) {
			for (let i = 0; i < 50; i += 1) {
				await append(transcript(session), response(`m${n}_${i}`, 0.1));
			}
		}
		await Promise.all(
			["s1", "s2", "s1", "s2", "s1", "s1"].map((session) => fire("PreToolUse", call(session))),
		);
		await append(transcript("s1"), response("late", 1));
		expect(await today("s1")).toBe("$11.00");
		expect(await today("s2")).toBe("$11.00");
	});

	describe("two hooks of one session that read different amounts", () => {
		// The lock's age is told from the disk's clock, so these run at the real time.
		beforeEach(() => {
			now = Date.now();
		});

		/** Start a hook that pauses while it saves, and wait until it has. `go` lets it finish. */
		async function paused(where: string, event = "Stop", session = "s1") {
			const [stopped, go] = [join(home, `paused-${where}`), join(home, `go-${where}`)];
			const helper = pathToFileURL(join(import.meta.dirname, "helpers", "pause-save.mjs")).href;
			const ran = fire(event, call(session), {
				...LIMIT_20,
				NODE_OPTIONS: `${PRELOADS} --import=${helper}`,
				TEST_PAUSE: where,
				TEST_PAUSED: stopped,
				TEST_GO: go,
			});
			// timing: a 5 ms poll for a file the hook makes about 50 ms in; bounded by the test's own timeout
			while (!existsSync(stopped)) await new Promise((resolve) => setTimeout(resolve, 5));
			return async () => {
				await writeFile(go, "");
				return ran;
			};
		}

		/** What another session would count: only what was saved. */
		const saved = () => dayTotal({ messages: new Map() }, join(stateDir(), dayOf(now).name));

		it.each(["read", "rename"])(
			"the slower one, holding less, takes nothing from the total (paused at its %s)",
			async (where) => {
				await append(transcript("s1"), response("m1", 1));
				const finish = await paused(where);
				await append(transcript("s1"), response("m1", 3), response("m2", 4));
				await append(subagentTranscript("s1", "a1"), response("m3", 5));
				await fire("PreToolUse", call());
				await finish();
				expect(await saved()).toEqual({ cost: 120_000, estimated: false });
				expect(await today("s1")).toBe("$12.00");
			},
		);

		it("a transcript replaced by a shorter one is still read from its start, and then on from there", async () => {
			await append(transcript("s1"), response("m1", 1), response("m2", 2), response("m3", 3));
			await fire("Stop", base());
			const replaced = response("m2", 2);
			await writeFile(transcript("s1"), replaced);
			await fire("Stop", base());
			// Past the old offset in one step: from the old offset, m4 would never be read.
			await append(transcript("s1"), response("m4", 4), response("m5", 5), response("m6", 6));
			await fire("Stop", base());
			expect((await saved()).cost).toBe(210_000);
		});

		it("many times over, whichever finishes last, no response is lost", {
			// timing: 30 s for 72 hook processes, 12 at a time; about 3 s on a busy laptop
			timeout: 30_000,
		}, async () => {
			const helper = pathToFileURL(join(import.meta.dirname, "helpers", "fault-at.mjs")).href;
			const slow = {
				...LIMIT_20,
				NODE_OPTIONS: `${PRELOADS} --import=${helper}`,
				UT_CC_FAULT: ".json|1|sleep 200",
			};
			/** Two hooks of one session after a first that is slow to save, `lead` ms after it. */
			async function round(session: string, lead: number) {
				await append(transcript(session), response(`${session}_1`, 1));
				const first = fire("Stop", base(session), slow);
				// timing: 0 to 184 ms, so the second lands at every point of the first; any is correct
				await new Promise((resolve) => setTimeout(resolve, lead));
				await append(transcript(session), response(`${session}_2`, 1));
				const end = { ...base(session), reason: "other" };
				await Promise.all([first, fire("PreToolUse", call(session)), fire("SessionEnd", end)]);
			}
			for (let n = 0; n < 24; n += 4) {
				await Promise.all([0, 1, 2, 3].map((i) => round(`r${n + i}`, (n + i) * 8)));
			}
			expect((await saved()).cost).toBe(24 * 20_000);
		});

		it("a lock its holder never gave back holds no hook up for long, and loses nothing", async () => {
			await append(transcript("s1"), response("m1", 1));
			await fire("Stop", base());
			const dir = join(stateDir(), dayOf(now).name);
			const file = (await readdir(dir)).find((name) => name.startsWith("session-")) as string;
			await mkdir(join(dir, `${file}.lock`));
			await append(transcript("s1"), response("m2", 2));
			expect((await fire("SessionEnd", { ...base(), reason: "other" })).code).toBe(0);
			expect((await saved()).cost).toBe(30_000);
			expect(await today("s1")).toBe("$3.00");
		});

		describe("what was saved beside the session's file", () => {
			const day = () => join(stateDir(), dayOf(now).name);
			const states = async () =>
				(await readdir(day())).filter((name) => /^session-.*\.json$/.test(name)).sort();
			/** Save beside s1's file what it holds and `more`, as a hook that could not have the lock does. */
			async function beside(more: Record<string, unknown>, tag = "a") {
				const file = (await states()).find((name) => name.length === 45) as string;
				const state = JSON.parse(await readFile(join(day(), file), "utf-8"));
				const name = file.replace(".json", `-${tag.repeat(12)}.json`);
				const messages = { ...state.messages, ...(more.messages as object) };
				await writeFile(join(day(), name), JSON.stringify({ ...state, ...more, messages }));
				return name;
			}
			const told = async (session: string) => {
				await append(transcript(session), response(`${session}_1`, 1));
				return (await fire("PreToolUse", call(session))).answer?.systemMessage;
			};
			beforeEach(async () => {
				await append(transcript("s1"), response("m1", 1));
				await fire("Stop", base());
			});

			it("a count that ran out of time with the lock taken is not told of once all is counted", async () => {
				const lock = join(day(), `${(await states())[0]}.lock`);
				await mkdir(lock);
				await append(transcript("s1"), response("m2", 2));
				const none = { ...LIMIT_20, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "1" };
				await fire("SessionEnd", { ...base(), reason: "other" }, none);
				expect(await told("s2")).toContain("(out of time)");
				await rm(lock, { recursive: true });
				expect(await today("s1")).toBe("$4.00");
				expect(await told("s3")).toBeUndefined();
				expect((await saved()).cost).toBe(50_000);
			});

			it("with nothing new to count, it is taken in and removed: its costs, its prompt and what it lost", async () => {
				const messages = { m1: [10_000, now, 0], m7: [40_000, now, 0] };
				await beside({ messages, unread: "out of time", prompt: now + 1 });
				await beside({ lost: "damaged line" }, "b");
				await fire("PostToolUse", call());
				expect(await states()).toHaveLength(3);
				await fire("PreToolUse", call());
				const [file, ...others] = await states();
				expect(others).toEqual([]);
				const state = JSON.parse(await readFile(join(day(), file as string), "utf-8"));
				expect(state).toMatchObject({ messages, prompt: now + 1, lost: "damaged line" });
				expect(state.unread).toBeUndefined();
				expect((await saved()).cost).toBe(50_000);
				expect(await told("s2")).toContain("(damaged line)");
			});

			it("one that cannot be read is left, and still told of", async () => {
				const name = await beside({});
				await writeFile(join(day(), name), "");
				await append(transcript("s1"), response("m2", 2));
				await fire("Stop", base());
				expect(await states()).toContain(name);
				expect(await told("s2")).toContain("(damaged)");
			});

			it("one that appears during the save is left for the next", async () => {
				await beside({});
				await append(transcript("s1"), response("m2", 2));
				const finish = await paused("rename");
				const later = await beside({ messages: { m7: [40_000, now, 0] } }, "b");
				await finish();
				expect((await states()).slice(0, -1)).toEqual([later]);
				expect((await saved()).cost).toBe(70_000);
				await fire("Stop", base());
				expect(await states()).toHaveLength(1);
				expect((await saved()).cost).toBe(70_000);
			});

			it("with the lock taken it stays, and no more are saved for it", async () => {
				await mkdir(join(day(), `${(await states())[0]}.lock`));
				const name = await beside({ messages: { m7: [40_000, now, 0] } });
				expect(await today("s1")).toBe("$5.00");
				expect(await states()).toHaveLength(2);
				// Nor is it removed for what is saved beside it: a reader may have listed it, and not that.
				await append(transcript("s1"), response("m2", 2));
				expect(await today("s1")).toBe("$7.00");
				expect(await states()).toHaveLength(3);
				expect(await states()).toContain(name);
			});

			it.each([true, false])(
				"a session that reads while it is taken in misses nothing (the main file there before: %s)",
				async (there) => {
					const [file] = await states();
					await beside({ messages: { m7: [40_000, now, 0] } });
					if (!there) await rm(join(day(), file as string));
					await append(transcript("s2"), response("m9", 1));
					const finish = await paused("beside", "Stop", "s2");
					await fire("Stop", base("s1"));
					expect(await states()).toHaveLength(2);
					expect((await finish()).answer?.systemMessage).toContain("today $6.00");
				},
			);
		});
	});

	it("state is private, and a day's is removed once it is more than seven days old", async () => {
		await append(transcript("s1"), response("m1", 1));
		const start = now;
		await today();
		const [day] = await readdir(stateDir());
		expect((await stat(join(stateDir(), day as string))).mode & 0o777).toBe(0o700);
		const [file] = await readdir(join(stateDir(), day as string));
		expect((await stat(join(stateDir(), day as string, file as string))).mode & 0o777).toBe(0o600);
		now = new Date(start).setDate(new Date(start).getDate() + 7);
		await today();
		expect(await readdir(stateDir())).toContain(day);
		now = new Date(start).setDate(new Date(start).getDate() + 8);
		await today();
		expect(await readdir(stateDir())).not.toContain(day);
	});
});

describe("the fee for web searches", () => {
	it("each search costs a cent, as many as the tool ran", async () => {
		await append(transcript("s1"), response("m1", 1), search("toolu_a", 1));
		expect(await today()).toBe("$1.01");
		await append(transcript("s1"), search("toolu_b", 2));
		expect(await today()).toBe("$1.03");
	});

	it("the same search in two sessions counts once", async () => {
		await append(transcript("s1"), response("m1", 1), search("toolu_a", 2));
		await append(transcript("s2"), response("m1", 1), search("toolu_a", 2), search("toolu_b", 1));
		expect(await today("s1")).toBe("$1.02");
		expect(await today("s2")).toBe("$1.03");
	});

	it("a subagent's search counts", async () => {
		await append(transcript("s1"), response("m1", 1));
		await append(subagentTranscript("s1", "a1"), search("toolu_a", 1));
		expect(await today()).toBe("$1.01");
	});

	it("a search just before midnight stays in its own day", async () => {
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		await append(
			transcript("s1"),
			search("toolu_a", 5, midnight - 1),
			search("toolu_b", 2, midnight),
		);
		now = midnight - 1_000;
		expect(await today()).toBe("$0.05");
		now = midnight + 1_000;
		expect(await today()).toBe("$0.02");
	});

	it("a search is part of the reply, and does not start a new one", async () => {
		await append(
			transcript("s1"),
			prompt(now - 9_000),
			response("m1", 1, { at: now - 8_000 }),
			search("toolu_a", 1, now - 7_000),
			response("m2", 1, { at: now - 6_000 }),
		);
		expect((await fire("Stop", base())).answer?.systemMessage).toContain(
			"this reply $2.01 · today $2.01 of",
		);
	});

	it("searches a response ran itself are added to its tokens, once however often it is written", async () => {
		const line = JSON.parse(response("m1", 1));
		line.message.usage.server_tool_use = { web_search_requests: 3 };
		await append(transcript("s1"), `${JSON.stringify(line)}\n`, `${JSON.stringify(line)}\n`);
		expect(await today()).toBe("$1.03");
	});

	it("a count that is no count of searches adds nothing", async () => {
		const bad = [undefined, null, 0, -1, 1.5, "2", true, [1], { n: 1 }, 1_001, 1e300];
		const lines = bad.flatMap((count, i) => {
			const line = JSON.parse(response("m1", 1));
			line.message.usage.server_tool_use = { web_search_requests: count };
			return [search(`toolu_${i}`, count), `${JSON.stringify(line)}\n`];
		});
		// Nor does a result with no call to name, or another tool's.
		const nameless = JSON.parse(search("toolu_n", 1));
		nameless.message.content = "found";
		const other = JSON.parse(search("toolu_o", 1));
		other.toolUseResult = { searchCount: 4 };
		lines.push(`${JSON.stringify(nameless)}\n`, `${JSON.stringify(other)}\n`);
		await append(transcript("s1"), ...lines, search("toolu_good", 1));
		const ran = await fire("Stop", base());
		expect(ran.answer?.systemMessage).toContain("today $1.01 of");
		expect(ran.stderr).toBe("");
	});

	it("searches alone can reach the limit", async () => {
		await append(transcript("s1"), search("toolu_a", 4), search("toolu_b", 1));
		const cents = { CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "0.05" };
		expect(reason(await fire("PreToolUse", call(), cents))).toBe(
			"usertrust: Claude Code has used $0.05 today at API prices. Your daily limit is $0.05. Yes allows this action and raises today's limit to $0.10. No stops this action.",
		);
	});
});

describe("asking", () => {
	it("asks once the total reaches the limit, and says nothing before", async () => {
		await append(transcript("s1"), response("m1", 19.99));
		expect((await fire("PreToolUse", call())).stdout).toBe("");
		await append(transcript("s1"), response("m2", 0.15));
		const ran = await fire("PreToolUse", call());
		expect(ran.code).toBe(0);
		expect(ran.answer).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "ask",
				permissionDecisionReason: FIRST_QUESTION,
			},
		});
	});

	it("a total exactly at the limit is asked about", async () => {
		await append(transcript("s1"), response("m1", 20));
		expect(decision(await fire("PreToolUse", call()))).toBe("ask");
	});

	it.each(["default", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"])(
		"asks in %s mode",
		async (permission_mode) => {
			await append(transcript("s1"), response("m1", 20.14));
			expect(decision(await fire("PreToolUse", call("s1", { permission_mode })))).toBe("ask");
		},
	);

	it.each(["AskUserQuestion", "ExitPlanMode", "EndConversation", "SubagentHandback"])(
		"never asks about %s",
		async (tool_name) => {
			await append(transcript("s1"), response("m1", 20.14));
			expect((await fire("PreToolUse", call("s1", { tool_name }))).stdout).toBe("");
		},
	);

	it.each(["PostToolUse", "PostToolUseFailure"])(
		"Yes, known by %s, raises the limit for every session, and the next question names it",
		async (event) => {
			await append(transcript("s1"), response("m1", 20.14));
			await append(transcript("s2"), response("m2", 0.01));
			const asked = call();
			expect(decision(await fire("PreToolUse", asked))).toBe("ask");
			await fire(event, asked);
			expect((await fire("PreToolUse", call("s1"))).stdout).toBe("");
			expect((await fire("PreToolUse", call("s2"))).stdout).toBe("");
			expect((await fire("Stop", base())).answer?.systemMessage).toContain("of $40.00 ·");
			await append(transcript("s2"), response("m3", 20));
			expect(reason(await fire("PreToolUse", call("s2")))).toBe(
				"usertrust: Claude Code has used $40.15 today at API prices. Today's limit is $40.00. Yes allows this action and raises today's limit to $60.00. No stops this action.",
			);
		},
	);

	it("No leaves nothing behind: the next call is asked again, with the same raise", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
		// A call that was never asked about ran meanwhile: it answers nothing.
		await fire("PostToolUse", call());
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
	});

	it("two questions at once, both answered Yes, raise the limit once", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		await append(transcript("s2"), response("m2", 0.01));
		await fire("Stop", base("s1"));
		const asked = [call("s1"), call("s1"), call("s2")];
		const ran = await Promise.all(asked.map((one) => fire("PreToolUse", one)));
		expect(ran.map(decision)).toEqual(["ask", "ask", "ask"]);
		await Promise.all(asked.map((one) => fire("PostToolUse", one)));
		expect((await fire("Stop", base())).answer?.systemMessage).toContain("of $40.00 ·");
	});

	it("a total past the next raise is offered the next multiple above it", async () => {
		await append(transcript("s1"), response("m1", 60));
		expect(reason(await fire("PreToolUse", call()))).toContain("raises today's limit to $80.00.");
	});

	it("a changed setting applies to the next call, with the day's raise still added", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		const asked = call();
		await fire("PreToolUse", asked);
		await fire("PostToolUse", asked);
		const five = { CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "5" };
		expect((await fire("PreToolUse", call(), five)).stdout).toBe("");
		await append(transcript("s1"), response("m2", 5));
		expect(reason(await fire("PreToolUse", call(), five))).toContain(
			"$25.14 today at API prices. Today's limit is $25.00. Yes allows this action and raises today's limit to $30.00.",
		);
	});

	it("a raise ends at midnight", async () => {
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		now = midnight - 60_000;
		await append(transcript("s1"), response("m1", 20.14));
		const asked = call();
		await fire("PreToolUse", asked);
		await fire("PostToolUse", asked);
		now = midnight + 60_000;
		await append(transcript("s1"), response("m2", 20.14));
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
	});

	describe("a subagent launch", () => {
		const launch = (fields: Record<string, unknown> = {}) =>
			call("s1", { tool_name: "Agent", tool_input: { subagent_type: "Explore" }, ...fields });
		/** What Claude Code writes beside a subagent's transcript, naming the call that launched it. */
		const meta = (agent: string, content: string) =>
			append(subagentTranscript("s1", agent).replace(".jsonl", ".meta.json"), content);
		const launchedBy = (toolUseId: unknown) => JSON.stringify({ agentType: "Explore", toolUseId });
		/** The answer to a subagent's first action, its meta file (if any) written before it. */
		async function runs(agent: string, content?: string) {
			const its = { agent_id: agent, agent_type: "Explore" };
			if (content !== undefined) await meta(agent, content);
			return fire("PreToolUse", call("s1", its));
		}
		beforeEach(() => append(transcript("s1"), response("m1", 20.14)));

		it.each(["Agent", "Task"])(
			"asked as %s and allowed: the subagent's own actions are not asked about again",
			async (tool_name) => {
				const allowed = launch({ tool_name });
				expect(decision(await fire("PreToolUse", allowed))).toBe("ask");
				await meta("a1", launchedBy(allowed.tool_use_id));
				const its = { agent_id: "a1", agent_type: "Explore" };
				expect((await fire("PreToolUse", call("s1", its))).stdout).toBe("");
				// The launch's own end comes after, and raises nothing more.
				await fire("PostToolUse", allowed);
				expect((await fire("Stop", base())).answer?.systemMessage).toContain("of $40.00 ·");
			},
		);

		it("a subagent that used no tool is a Yes when it ends", async () => {
			const allowed = launch();
			await fire("PreToolUse", allowed);
			await meta("a1", launchedBy(allowed.tool_use_id));
			await fire("SubagentStop", { ...base(), agent_id: "a1", agent_type: "Explore" });
			expect((await fire("PreToolUse", call())).stdout).toBe("");
		});

		it("refused, then another agent of the same type starts: nothing is raised", async () => {
			await fire("PreToolUse", launch());
			expect(reason(await runs("a2", launchedBy("toolu_another")))).toBe(FIRST_QUESTION);
			await fire("SubagentStop", { ...base(), agent_id: "a2", agent_type: "Explore" });
			expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
		});

		it("another agent's actions do not answer a question that is still open, of any tool", async () => {
			const [open, bash] = [launch(), call()];
			await fire("PreToolUse", open);
			await fire("PreToolUse", bash);
			expect(reason(await runs("a2", launchedBy("toolu_another")))).toBe(FIRST_QUESTION);
			expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
			// It is still there to be answered.
			await fire("PostToolUse", open);
			expect((await fire("PreToolUse", call())).stdout).toBe("");
		});

		it.each([
			["missing", undefined],
			["empty", ""],
			["damaged", '{"toolUseId":"toolu_'],
			["not an object", "null"],
			["with no id", "{}"],
			["with an id that is no text", launchedBy(5)],
		])("a meta file that is %s raises nothing", async (_, content) => {
			await fire("PreToolUse", launch());
			const ran = await runs("a1", content);
			expect([reason(ran), ran.stderr]).toEqual([FIRST_QUESTION, ""]);
		});

		it("a meta file that is no regular file raises nothing", async () => {
			await fire("PreToolUse", launch());
			await mkdir(subagentTranscript("s1", "a1").replace(".jsonl", ".meta.json"), {
				recursive: true,
			});
			expect(reason(await runs("a1"))).toBe(FIRST_QUESTION);
		});
	});
});

describe("showing the cost", () => {
	it("the reply is everything since the user's last prompt, subagents included", async () => {
		await append(
			transcript("s1"),
			prompt(now - 50_000),
			response("m1", 4, { at: now - 40_000 }),
			prompt(now - 30_000),
			response("m2", 0.01, { at: now - 20_000 }),
			// Not the user's: Claude Code writes these in their name.
			prompt(now - 9_000, { isMeta: true }),
			result("toolu_x", now - 8_000),
			response("m3", 0.01, { at: now - 7_000 }),
		);
		await append(subagentTranscript("s1", "a1"), response("m4", 0.1, { at: now - 10_000 }));
		expect((await fire("Stop", base())).answer).toEqual({
			systemMessage: "usertrust: this reply $0.12 · today $4.12 of $20.00 · at API prices",
		});
		expect((await fire("Stop", base(), {})).answer?.systemMessage).toBe(
			"usertrust: this reply $0.12 · today $4.12 · at API prices",
		);
	});

	it("less than a cent says so", async () => {
		await append(transcript("s1"), prompt(), response("m1", 0.002));
		expect((await fire("Stop", base())).answer?.systemMessage).toBe(
			"usertrust: this reply under $0.01 · today under $0.01 of $20.00 · at API prices",
		);
	});

	it("a reply that crossed midnight costs all of it, and today only its part", async () => {
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		now = midnight + 5_000;
		await append(
			transcript("s1"),
			prompt(midnight - 9_000),
			response("m1", 2, { at: midnight - 5_000 }),
			response("m2", 1, { at: midnight + 1_000 }),
		);
		expect((await fire("Stop", base())).answer?.systemMessage).toContain(
			"this reply $3.00 · today $1.00 of",
		);
	});

	it("waits for a final response that reaches the transcript after Stop began", async () => {
		await append(transcript("s1"), prompt(), response("m1", 1));
		const last = "the final words";
		const ran = fire("Stop", { ...base(), last_assistant_message: last });
		// timing: written while the hook waits up to 2 s for it; before it starts is also correct
		await new Promise((resolve) => setTimeout(resolve, 300));
		await append(transcript("s1"), response("m2", 1, { stop: "end_turn", text: last }));
		expect((await ran).answer?.systemMessage).toContain("this reply $2.00");
	});

	it("show_cost off shows nothing, and still counts for the other sessions' limit", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		await append(transcript("s2"), prompt());
		const quiet = { ...LIMIT_20, CLAUDE_PLUGIN_OPTION_SHOW_COST: "false" };
		expect((await fire("Stop", base("s1"), quiet)).stdout).toBe("");
		expect(reason(await fire("PreToolUse", call("s2"), quiet))).toBe(FIRST_QUESTION);
	});
});

describe("the settings", () => {
	const start = async (env: Record<string, string>) =>
		(await fire("SessionStart", { ...base(), source: "startup" }, env)).answer?.systemMessage;

	it("SessionStart says the limit in one line", async () => {
		expect(await start(LIMIT_20)).toBe(
			"usertrust: your daily limit is $20.00 at API prices. Claude Code asks you when today's total reaches it.",
		);
	});

	it.each(["twenty", "-5", "1e3", "$20", "0.001", "NaN"])(
		"a malformed limit (%s) is no limit, and SessionStart says so",
		async (value) => {
			const env = { CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: value };
			expect(await start(env)).toBe(
				"usertrust: the daily limit setting is not an amount in dollars, so no limit is set.",
			);
			await append(transcript("s1"), response("m1", 99));
			expect((await fire("PreToolUse", call(), env)).stdout).toBe("");
		},
	);

	it.each([
		{},
		{ CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "" },
		{ CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "0" },
	])("no limit (%o) never asks, and SessionStart says how to set one", async (env) => {
		expect(await start(env as Record<string, string>)).toBe(
			'usertrust: no daily limit is set. To set one, run /config and fill in "Daily limit in US dollars".',
		);
		await append(transcript("s1"), response("m1", 99));
		expect((await fire("PreToolUse", call(), env as Record<string, string>)).stdout).toBe("");
	});

	it("the manifest declares the two options, with no field an older Claude Code rejects", () => {
		const plugin = JSON.parse(
			readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf-8"),
		) as { hooks: string[]; userConfig: Record<string, Record<string, unknown>> };
		expect(plugin.hooks).toContain("./hooks/daily-limit.json");
		// Not SubagentStart: it names no call, so it can be the answer to none.
		expect(Object.keys(LIMIT_HOOKS.hooks).sort()).toEqual([
			"PostToolUse",
			"PostToolUseFailure",
			"PreToolUse",
			"SessionEnd",
			"SessionStart",
			"Stop",
			"SubagentStop",
		]);
		expect(plugin.userConfig.daily_limit).toMatchObject({
			type: "number",
			title: "Daily limit in US dollars",
			min: 0,
		});
		expect(plugin.userConfig.daily_limit).not.toHaveProperty("default");
		expect(plugin.userConfig.daily_limit).not.toHaveProperty("required");
		expect(plugin.userConfig.show_cost).toMatchObject({
			type: "boolean",
			title: "Show the cost after each reply",
			default: true,
		});
		for (const option of Object.values(plugin.userConfig)) {
			expect(typeof option.description).toBe("string");
			// An unknown key fails the whole plugin, and `options` does before v2.1.271.
			const known = ["type", "title", "description", "default", "min"];
			expect(Object.keys(option).filter((key) => !known.includes(key))).toEqual([]);
		}
	});

	it("the version is one number in all three manifests, with a changelog section", () => {
		const read = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf-8");
		const { version } = JSON.parse(read("packages/claude-code-plugin/.claude-plugin/plugin.json"));
		const market = JSON.parse(read(".claude-plugin/marketplace.json"));
		expect(JSON.parse(read("packages/claude-code-plugin/package.json")).version).toBe(version);
		expect([market.version, market.plugins[0].version]).toEqual([version, version]);
		expect(read("packages/claude-code-plugin/CHANGELOG.md")).toContain(`## [${version}]`);
	});
});

describe("what cannot be read or counted asks nothing and stops nothing", () => {
	it("an unreadable transcript: no question, and it is said once in the session", async () => {
		await append(transcript("s2"), response("m1", 99));
		await fire("Stop", base("s2"));
		const ran = [];
		for (const event of ["PreToolUse", "PreToolUse", "Stop"]) ran.push(await fire(event, call()));
		expect(ran.map((r) => [r.code, decision(r)])).toEqual([
			[0, undefined],
			[0, undefined],
			[0, undefined],
		]);
		expect(ran[0]?.answer?.systemMessage).toBe(
			"usertrust: today's cost could not be counted (ENOENT), so the daily limit is not asking.",
		);
		expect(ran.slice(1).map((r) => r.stdout)).toEqual(["", ""]);
	});

	it("a session that goes on the next day is not told again", async () => {
		expect((await fire("PreToolUse", call())).stdout).not.toBe("");
		now += 86_400_000;
		expect((await fire("PreToolUse", call())).stdout).toBe("");
	});

	it("a damaged state file is made again from the transcript", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		await fire("Stop", base());
		const [day] = await readdir(stateDir());
		const [file] = await readdir(join(stateDir(), day as string));
		await writeFile(join(stateDir(), day as string, file as string), '{"v":1,"mess');
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
	});

	describe("another session's file", () => {
		const TOO_LOW = (why: string) =>
			`part of today's cost could not be read (${why}), so the total may be too low`;
		let dir: string;
		/** s2 has saved $5, s3 $3; returns the path of s2's file. */
		async function others() {
			await append(transcript("s2"), response("m2", 5));
			await fire("Stop", base("s2"));
			dir = join(stateDir(), dayOf(now).name);
			const [file] = await readdir(dir);
			await append(transcript("s3"), response("m3", 3));
			await fire("Stop", base("s3"));
			return join(dir, file as string);
		}

		it.each([
			["cut short", (file: string) => writeFile(file, '{"v":1,"mess'), "damaged"],
			[
				"of another shape",
				(file: string) => writeFile(file, '{"v":1,"messages":{"m":[null]}}'),
				"damaged",
			],
			["not readable", (file: string) => chmod(file, 0o000), "EACCES"],
		])("%s: the rest is counted, and it is said once", async (_, spoil, why) => {
			await spoil(await others());
			await append(transcript("s1"), response("m1", 1));
			const first = await fire("PreToolUse", call());
			expect([first.code, first.answer]).toEqual([
				0,
				{ systemMessage: `usertrust: ${TOO_LOW(why)}.` },
			]);
			expect((await fire("PreToolUse", call())).stdout).toBe("");
			expect((await fire("Stop", base())).answer?.systemMessage).toBe(
				"usertrust: this reply $1.00 · today $4.00 of $20.00 · at API prices",
			);
		});

		it("the question still comes when what can be read is over the limit, and says it", async () => {
			await writeFile(await others(), "");
			await append(transcript("s1"), response("m1", 17.14));
			const allowed = call();
			const asked = await fire("PreToolUse", allowed);
			expect(decision(asked)).toBe("ask");
			expect(reason(asked)).toBe(
				`${FIRST_QUESTION} This total may be too low: part of today's cost could not be read (damaged).`,
			);
			expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
			await fire("PostToolUse", allowed);
			expect((await fire("PreToolUse", call())).stdout).toBe("");
		});

		it("without a limit, the reply's line says it, once", async () => {
			await writeFile(await others(), "");
			await append(transcript("s1"), response("m1", 1));
			const line = "usertrust: this reply $1.00 · today $4.00 · at API prices";
			expect((await fire("Stop", base(), {})).answer?.systemMessage).toBe(
				`${line} · ${TOO_LOW("damaged")}`,
			);
			expect((await fire("Stop", base(), {})).answer?.systemMessage).toBe(line);
		});

		it("gone between the listing and the read: nothing is said", async () => {
			const file = await others();
			// Listed, and then not there: what a link to nothing is to a reader.
			await rm(file);
			await symlink(join(home, "nowhere"), file);
			await append(transcript("s1"), response("m1", 1));
			expect((await fire("PreToolUse", call())).stdout).toBe("");
			expect(await today()).toBe("$4.00");
		});
	});

	describe("a part of this session's own cost", () => {
		const said = (why: string) =>
			`usertrust: part of today's cost could not be read (${why}), so the total may be too low.`;
		/** What another session is told at its next action. */
		const other = async () => {
			await append(transcript("s2"), response("m9", 1));
			return (await fire("PreToolUse", call("s2"))).answer?.systemMessage;
		};
		const line = () => response("m2", 5);
		const old = () => response("m2", 5, { at: now - 86_400_000 });

		it.each([
			["cut short, with the next one on it", () => `${line().slice(0, -20)}${line()}`],
			[
				"of a response with no time",
				() => line().replace(/"timestamp":"[^"]*"/, '"timestamp":"soon"'),
			],
			["of a response with no id", () => line().replace('"id":"m2",', "")],
			[
				"with a token count that is none",
				() => line().replace('"output_tokens":0', '"output_tokens":-1'),
			],
		])("a line %s: said once, here and in another session", async (_, bad) => {
			await append(transcript("s1"), response("m1", 1), bad());
			expect((await fire("PreToolUse", call())).answer).toEqual({
				systemMessage: said("damaged line"),
			});
			expect((await fire("PreToolUse", call())).stdout).toBe("");
			expect(await other()).toBe(said("damaged line"));
		});

		it.each([
			["of another day", () => `${old().slice(0, -20)}${old()}`],
			["that is no response", () => '{"type":"user","message":{"role":"user","content":"cut\n'],
		])("a damaged line %s is not said", async (_, bad) => {
			await append(transcript("s1"), response("m1", 1), bad());
			expect((await fire("PreToolUse", call())).stdout).toBe("");
		});

		it.each([
			[
				"transcript",
				async () => {
					await append(subagentTranscript("s1", "a1"), response("m3", 2));
					await chmod(subagentTranscript("s1", "a1"), 0o000);
				},
				"EACCES",
			],
			[
				"directory, a link elsewhere",
				async () => {
					await mkdir(join(projects, "s1"), { recursive: true });
					await symlink(home, join(projects, "s1", "subagents"));
				},
				"not a directory",
			],
		])(
			"an unreadable subagent %s: the rest is counted and asked on, until it can be read",
			async (_, spoil, why) => {
				await append(transcript("s1"), response("m1", 20.14));
				await spoil();
				const asked = await fire("PreToolUse", call());
				expect(reason(asked)).toBe(
					`${FIRST_QUESTION} This total may be too low: part of today's cost could not be read (${why}).`,
				);
				expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
				await append(transcript("s2"), response("m9", 1));
				expect(reason(await fire("PreToolUse", call("s2")))).toContain(
					`could not be read (${why})`,
				);
			},
		);

		it("not read by the time the session ended: another session says it, until it has been read", async () => {
			await append(transcript("s1"), response("m1", 1));
			await append(transcript("s3"), response("m8", 1));
			const none = { ...LIMIT_20, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "1" };
			await fire("SessionEnd", { ...base(), reason: "other" }, none);
			expect(await other()).toBe(said("out of time"));
			await fire("Stop", base());
			expect((await fire("PreToolUse", call("s3"))).stdout).toBe("");
		});

		it("its transcript unreadable as it ends: another session says it", async () => {
			await append(transcript("s1"), response("m1", 1));
			await chmod(transcript("s1"), 0o000);
			await fire("SessionEnd", { ...base(), reason: "other" });
			expect(await other()).toBe(said("EACCES"));
		});

		it("a session that ends with no transcript used nothing, and nothing is said", async () => {
			await fire("SessionEnd", { ...base(), reason: "other" });
			expect(await other()).toBeUndefined();
		});
	});

	it("a limit changed in the session to what is no amount: said once, after the reply", async () => {
		await append(transcript("s1"), response("m1", 1));
		await fire("Stop", base());
		const env = { CLAUDE_PLUGIN_OPTION_DAILY_LIMIT: "$20" };
		const why = "the daily limit setting is not an amount in dollars, so no limit is set";
		expect((await fire("Stop", base(), env)).answer?.systemMessage).toBe(
			`usertrust: this reply $1.00 · today $1.00 · at API prices · ${why}`,
		);
		expect((await fire("Stop", base(), env)).answer?.systemMessage).not.toContain(why);
		const quiet = { ...env, CLAUDE_PLUGIN_OPTION_SHOW_COST: "false" };
		expect((await fire("Stop", base("s2"), quiet)).answer?.systemMessage).toBe(`usertrust: ${why}`);
		expect((await fire("SessionStart", base("s3"), quiet)).answer?.systemMessage).toContain(why);
		expect((await fire("Stop", base("s3"), quiet)).stdout).toBe("");
	});

	it("old state that cannot be removed does not stop the counting", async () => {
		const old = join(stateDir(), "2020-01-01");
		await mkdir(join(old, "kept"), { recursive: true, mode: 0o700 });
		await chmod(stateDir(), 0o700);
		await writeFile(join(old, "kept", "file"), "");
		await chmod(join(old, "kept"), 0o500);
		await append(transcript("s1"), response("m1", 20.14));
		const ran = await fire("PreToolUse", call());
		await chmod(join(old, "kept"), 0o700);
		expect(reason(ran)).toBe(FIRST_QUESTION);
	});

	it.each([
		["another shape", '{"v":1,"prompt":0,"messages":{"m":["9"]}}'],
		["no offsets", '{"v":1,"prompt":0,"messages":{}}'],
		["a later version", '{"v":2}'],
	])("this session's own file with %s is made again, and nothing is said", async (_, text) => {
		await append(transcript("s1"), response("m1", 1));
		await fire("Stop", base());
		const dir = join(stateDir(), dayOf(now).name);
		const [file] = await readdir(dir);
		await writeFile(join(dir, file as string), text);
		expect((await fire("PreToolUse", call())).stdout).toBe("");
		expect((await dayTotal({ messages: new Map() }, dir)).cost).toBe(10_000);
	});

	describe("where nothing can be written down, it is said when the session starts and after each reply, and never at an action", () => {
		const day = () => join(stateDir(), dayOf(now).name);
		afterEach(async () => {
			await chmod(stateDir(), 0o700);
			if (existsSync(day())) await chmod(day(), 0o700);
		});

		it.each([
			[
				"a state directory others can write to",
				() => chmod(stateDir(), 0o777),
				"state dir refused (mode)",
			],
			[
				"a file where the state directory should be",
				async () => {
					await rm(stateDir(), { recursive: true });
					await writeFile(stateDir(), "");
				},
				"state dir refused (missing)",
			],
			["a day's directory that takes no new file", () => chmod(day(), 0o500), "EACCES"],
		])("%s", async (_, spoil, why) => {
			await append(transcript("s1"), response("m1", 1));
			await fire("Stop", base());
			await append(transcript("s1"), response("m2", 98));
			await spoil();
			for (let action = 0; action < 3; action += 1) {
				for (const event of ["PreToolUse", "PostToolUse"]) {
					const ran = await fire(event, call());
					expect([ran.code, ran.stdout]).toEqual([0, ""]);
					if (event === "PreToolUse") expect(ran.stderr).toContain(why);
				}
			}
			for (let reply = 0; reply < 2; reply += 1) {
				expect((await fire("Stop", base())).answer).toEqual({
					systemMessage: `usertrust: today's cost could not be counted (${why}), so the daily limit is not asking.`,
				});
			}
			expect((await fire("Stop", base(), {})).answer?.systemMessage).toContain(
				"so it is not shown.",
			);
			expect((await fire("SessionStart", base())).answer?.systemMessage).toBe(
				`usertrust: today's cost cannot be counted (${why}), so the daily limit is not asking.`,
			);
			for (const event of ["SubagentStop", "SessionEnd"]) {
				expect((await fire(event, { ...base(), agent_id: "a1" })).stdout).toBe("");
			}
		});

		it("only the note that it was said cannot be written", async () => {
			await append(transcript("s2"), response("m2", 5));
			await fire("Stop", base("s2"));
			await writeFile(join(day(), (await readdir(day()))[0] as string), "");
			await append(transcript("s1"), response("m1", 1));
			// Counts and says nothing, so this session has not been told of the damaged file yet.
			await fire("SessionEnd", { ...base("s1"), reason: "other" });
			await chmod(day(), 0o500);
			expect((await fire("PreToolUse", call())).stdout).toBe("");
			for (let reply = 0; reply < 2; reply += 1) {
				expect((await fire("Stop", base())).answer?.systemMessage).toContain(
					"part of today's cost could not be read (damaged)",
				);
			}
		});
	});

	it("input that names no session: it is said after a reply, and not at an action", async () => {
		const ran = await fire("PreToolUse", { session_id: "" });
		expect([ran.code, ran.stdout]).toEqual([0, ""]);
		expect((await fire("Stop", { session_id: "" })).answer?.systemMessage).toContain(
			"could not be counted (no session id)",
		);
	});
});

describe("beside the server hooks", () => {
	/** Every file under the home, but the daily limit's own state and the transcripts. */
	const written = () =>
		(readdirSync(home, { recursive: true }) as string[]).filter(
			(name) => !name.startsWith("projects"),
		);

	/** A server that answers every authorize with `status`. */
	async function listen(status: number): Promise<{ env: Record<string, string>; seen: string[] }> {
		const seen: string[] = [];
		server = createServer((req, res) => {
			seen.push(req.url ?? "");
			req.resume();
			const health = req.url === "/v1/health";
			res.writeHead(health ? 200 : status, { "content-type": "application/json" });
			res.end(JSON.stringify(health ? { capabilities: [] } : { error: "over", reason: "over" }));
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		return { env: { UT_SERVER_URL: `http://127.0.0.1:${port}`, UT_SERVER_KEY: "k" }, seen };
	}

	it("with nothing configured, no server hook says, writes or sends anything", async () => {
		await append(transcript("s1"), response("m1", 1));
		for (const event of Object.keys(SERVER_HOOKS.hooks)) {
			const ran = await fire(event, call("s1", { source: "startup" }), LIMIT_20, SERVER_HOOKS);
			expect([event, ran.code, ran.stdout, ran.stderr]).toEqual([event, 0, "", ""]);
		}
		expect(written()).toEqual([]);
	});

	it.each(["UT_SERVER_URL", "UT_CC_MODE", "UT_CC_STATE_DIR", "UT_CC_CONFIG", "UT_ANYTHING"])(
		"any one setting (%s) is a server configured: the server hooks run as they did",
		async (name) => {
			const env = { [name]: name === "UT_CC_STATE_DIR" ? join(home, "state") : "" };
			const ran = await fire("SessionStart", { ...base(), source: "startup" }, env, SERVER_HOOKS);
			expect(ran.answer?.systemMessage).toContain("usertrust: watch-only");
			// And the limit's own hook adds no line when there is no limit to name.
			expect((await fire("SessionStart", base(), env)).stdout).toBe("");
		},
	);

	it("a conventional config file, even a broken one, is a server configured", async () => {
		await mkdir(join(home, ".config", "usertrust"), { recursive: true });
		await writeFile(join(home, ".config", "usertrust", "claude-code.json"), "{");
		const ran = await fire("SessionStart", { ...base(), source: "startup" }, {}, SERVER_HOOKS);
		expect(ran.answer?.systemMessage).toContain("refused");
	});

	it("a session that started with a server stays that server's when its settings go away", async () => {
		await append(transcript("s1"), response("m1", 1));
		const { env } = await listen(500);
		await fire("SessionStart", { ...base(), source: "startup" }, env, SERVER_HOOKS);
		const ran = await fire("PreToolUse", call(), {}, SERVER_HOOKS);
		expect(ran.stderr).toContain("pin: key changed");
	});

	it("a session an earlier version pinned with nothing configured is silent too", async () => {
		const sessions = join(home, ".local", "state", "usertrust", "sessions");
		await mkdir(sessions, { recursive: true, mode: 0o700 });
		const settings = {
			url: "http://127.0.0.1:4519",
			mode: "watch",
			failOpen: false,
			stateDir: join(home, ".claude", "usertrust-cc"),
			usage: "transcript",
			sendContent: true,
			keyHash: "e3b0c44298fc1c14",
		};
		const pin = { v: 1, kind: "environment", createdAt: new Date(now).toISOString(), settings };
		await writeFile(join(sessions, "s1.json"), JSON.stringify(pin), { mode: 0o600 });
		const ran = await fire("PreToolUse", call(), {}, SERVER_HOOKS);
		expect([ran.stdout, ran.stderr]).toEqual(["", ""]);
	});

	it("a server's refusal and a question on one call: the refusal is the stricter answer", async () => {
		await append(transcript("s1"), response("m1", 20.14));
		const { env, seen } = await listen(402);
		const both = { ...LIMIT_20, ...env, UT_CC_MODE: "enforce" };
		const one = call();
		const ran = await Promise.all([
			fire("PreToolUse", one, both, SERVER_HOOKS),
			fire("PreToolUse", one, both),
		]);
		expect(seen).toContain("/v1/authorize");
		expect(ran.map(decision)).toEqual(["deny", "ask"]);
		// The documented rule: "precedence is `deny` > `defer` > `ask` > `allow`"
		// (https://code.claude.com/docs/en/hooks#pretooluse-decision-control).
		const order = ["deny", "defer", "ask", "allow"];
		const decided = ran
			.map(decision)
			.sort((a, b) => order.indexOf(a ?? "") - order.indexOf(b ?? ""));
		expect(decided[0]).toBe("deny");
		// The call never ran, so the question is not a Yes.
		expect(decision(await fire("PreToolUse", call(), both))).toBe("ask");
	});
});

describe("a 50 MB transcript", () => {
	it("is read whole once, and after that only what it gained", async () => {
		const filler = `${JSON.stringify({ type: "user", timestamp: new Date(now).toISOString(), message: { content: [{ type: "tool_result", content: "x".repeat(8_000) }] } })}\n`;
		const block = Array.from({ length: 5 }, () => filler).join("");
		const parts: string[] = [];
		for (let i = 0; i < 1_250; i += 1) parts.push(block, response(`m${i}`, 0.01));
		await append(transcript("s1"), parts.join(""));
		const { size } = await stat(transcript("s1"));
		expect(size).toBeGreaterThan(50_000_000);
		expect((await fire("PreToolUse", call())).stdout).toBe("");
		const [day] = await readdir(stateDir());
		const files = await readdir(join(stateDir(), day as string));
		const state = files.find((name) => name.startsWith("session-")) as string;
		const saved = JSON.parse(await readFile(join(stateDir(), day as string, state), "utf-8"));
		expect(saved.offsets[transcript("s1")]).toBe(size);
		// What was read is not read again: destroy it, keeping its length, and add one response.
		await writeFile(transcript("s1"), Buffer.alloc(size, 0x20));
		await append(transcript("s1"), response("m_last", 7.64));
		expect(reason(await fire("PreToolUse", call()))).toBe(FIRST_QUESTION);
	});
});
