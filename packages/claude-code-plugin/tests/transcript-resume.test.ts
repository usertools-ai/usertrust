// The second half of transcript.test.ts's cases: forked subagents, resumed sessions, replayed
// calls and a changed server. The shared helpers are in helpers/transcript-harness.ts.
import { createHash } from "node:crypto";
import {
	appendFile,
	chmod,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costFromRates, getModelRates, readLedgerEvents } from "usertrust";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveCacheWriteRate } from "../../core/src/ledger/pricing.js";
import { hashKey } from "../../server/src/config.js";
import { createUsertrustServer } from "../../server/src/server.js";
import {
	ALL_CAPABILITIES,
	aborts,
	appendMain,
	authorizes,
	cursorPath,
	holdFile,
	holdStateFiles,
	keyedServer,
	keyOf,
	mainTranscript,
	nextTransfer,
	okResponder,
	postInput,
	preInput,
	projectDir,
	type Responder,
	readCursor,
	releases,
	repin,
	requests,
	responseEntries,
	run,
	SESSION,
	SONNET,
	secondSettles,
	setCapabilities,
	setNextTransfer,
	setReal,
	settles,
	setUp,
	startServer,
	stateDir,
	stopInput,
	sub,
	TOOL_INPUT_ESTIMATE,
	TOOL_OUTPUT_HOLD,
	TRANSCRIPT_HOOK,
	tearDown,
	transferOf,
	type Usage,
	u,
	WF,
	writeMain,
	writeSubagent,
	writeWorkflowAgent,
} from "./helpers/transcript-harness.js";

beforeEach(setUp);
afterEach(tearDown);

describe("forked subagents — inherited messages are posted once", () => {
	const inherited = () => [
		...responseEntries("msg_a", SONNET, u(100, 1)),
		...responseEntries("msg_b", SONNET, u(200, 2)),
	];
	const forkTranscript = () => [
		// A fork's transcript starts with its ancestor's entries: same ids, its own agentId.
		...responseEntries("msg_a", SONNET, u(100, 1), sub("f1")),
		...responseEntries("msg_b", SONNET, u(200, 2), sub("f1")),
		...responseEntries("msg_f", SONNET, u(7, 3), sub("f1")),
	];

	it("the parent posts its own messages; the fork posts only what it added", async () => {
		await startServer(okResponder);
		await writeMain(inherited());
		await writeSubagent("f1", "fork", forkTranscript());
		await run("stop.mjs", stopInput());
		const byActor = new Map(
			authorizes().map((a) => [String(a.body.actor), transferOf(a)] as const),
		);
		const settledFor = (actor: string) =>
			settles().find((s) => s.body.transferId === byActor.get(actor))?.body.inputTokens;
		expect(settledFor(`claude-code:${SESSION}:main:main`)).toBe(300);
		expect(settledFor(`claude-code:${SESSION}:fork:f1`)).toBe(7);
		expect(settles().reduce((sum, s) => sum + Number(s.body.inputTokens), 0)).toBe(307);
		// The fork's cursor accounts the inherited ids as posted elsewhere.
		expect((await readCursor("f1")).accounted.sort()).toEqual(["msg_a", "msg_b", "msg_f"]);
	});

	it("whichever agent claims a message first posts it — never both, in either order", async () => {
		await startServer(okResponder);
		await writeMain(inherited());
		await writeSubagent("f1", "fork", forkTranscript());
		// The fork stops first and claims the inherited messages.
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "f1", agent_type: "fork" });
		await run("stop.mjs", stopInput());
		await run("stop.mjs", stopInput());
		expect(settles().reduce((sum, s) => sum + Number(s.body.inputTokens), 0)).toBe(307);
		expect((await readCursor()).accounted.sort()).toEqual(["msg_a", "msg_b"]);
	});

	it("a window never carries a message another agent owns", async () => {
		await startServer(okResponder);
		await writeMain(inherited());
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await writeSubagent("f1", "fork", forkTranscript());
		await run("pre-tool-use.mjs", preInput("tu_2", { agent_id: "f1" }));
		expect(authorizes()[1]?.body.params).toMatchObject({ agent_id: "f1", messages: 1 });
		expect(authorizes()[1]?.body.estimatedInputTokens).toBe(7 + TOOL_INPUT_ESTIMATE);
	});

	it("a parent's estimate mode recorded just as its fork takes its lock: the fork still inherits it", async () => {
		await startServer(okResponder);
		await writeMain(inherited());
		await writeSubagent("f1", "fork", forkTranscript());
		// The parent's record lands after the fork's first check, before anything it
		// could post: at its lock.
		const marker = join(stateDir, "transcripts", "estimate", `${SESSION}__main`);
		const pre = await run("pre-tool-use.mjs", preInput("tu_f", { agent_id: "f1" }), {
			NODE_OPTIONS: `--import=${join(import.meta.dirname, "helpers", "crash-at.mjs")}`,
			UT_CC_CRASH: "create|1|after",
			UT_CC_CRASH_ACTION: `write ${marker}`,
		});
		expect(pre.code).toBe(0);
		await run("post-tool-use.mjs", postInput("tu_f", { agent_id: "f1" }));
		expect(settles().map((s) => s.body.usageSource)).toEqual(["estimated"]);
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "transcript",
		});
	});

	it("a fork of a parent in estimate mode posts none of what it inherited: it inherits the estimate mode", async () => {
		await startServer(okResponder);
		// The parent's transcript cannot be read at its first hook: it settles at the
		// estimate for the rest of the session, and claims none of its responses.
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await writeMain(inherited());
		// Its fork's transcript begins with a copy of them.
		await writeSubagent("f1", "fork", forkTranscript());
		const pre = await run("pre-tool-use.mjs", preInput("tu_f", { agent_id: "f1" }));
		await run("post-tool-use.mjs", postInput("tu_f", { agent_id: "f1" }));
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "f1", agent_type: "fork" });
		await run("stop.mjs", stopInput());
		// Nothing for real: msg_a and msg_b were the parent's estimates already.
		expect(settles().map((s) => s.body.usageSource)).toEqual(["estimated", "estimated"]);
		expect(pre.stderr).toContain("main of this session settles at the estimate");
		expect(
			await readFile(join(stateDir, "transcripts", "estimate", `${SESSION}__f1`), "utf-8"),
		).toContain("main of this session settles at the estimate");
	});
});

describe("estimate mode is inherited by a fork only; a subagent's missing transcript waits", () => {
	const markerDir = () => join(stateDir, "transcripts", "estimate");
	const markerOf = (agentId: string) => join(markerDir(), `${SESSION}__${agentId}`);
	/** A session as measured: one agent stuck at the estimate (its transcript never existed). */
	async function stuckSibling() {
		await mkdir(markerDir(), { recursive: true });
		await writeFile(markerOf("a0"), "transcript unreadable (ENOENT)");
	}
	const sources = () => settles().map((s) => s.body.usageSource);
	/** Give-backs, by either route (a server without `release` is sent an abort). */
	const givenBack = () =>
		requests.filter((r) => r.path === "/v1/release" || r.path === "/v1/abort");
	async function watchRecords(): Promise<Array<Record<string, unknown>>> {
		const text = await readFile(join(stateDir, "watch.jsonl"), "utf-8").catch(() => "");
		return text
			.trim()
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}
	const noTranscriptRecords = async () =>
		(await watchRecords()).filter((r) => r.kind === "no-transcript-agent");
	const subagentPath = (agentId: string) =>
		join(projectDir, SESSION, "subagents", `agent-${agentId}.jsonl`);
	/** The response that issued `toolUseId`, as `agentId`'s transcript entries. */
	const issued = (id: string, toolUseId: string, usage: Usage, agentId: string) =>
		responseEntries(id, SONNET, usage, sub(agentId), { toolUse: toolUseId });
	/** The transferId of the hold the Nth authorize made (0-based). */
	const holdOf = (n: number) => transferOf(authorizes()[n]);
	/** Settles that post the response of 1200 input tokens from the transcript. */
	const postedResponse = () =>
		settles().filter(
			(s) => s.body.usageSource === "provider" && Number(s.body.inputTokens) >= 1200,
		);

	it("a NAMED subagent whose transcript exists is charged from it, though a sibling settles at the estimate", async () => {
		// The lab's measurement: a named subagent of such a session was charged its tool-I/O
		// estimate, about a tenth of what its transcript held.
		await startServer(okResponder);
		await stuckSibling();
		await writeMain([]);
		await writeSubagent("g1", "general-purpose", [
			...responseEntries("msg_g1", SONNET, u(1200, 300, 40_000, 2_000), sub("g1")),
		]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		const pre = await run("pre-tool-use.mjs", preInput("tu_g", named));
		expect(pre.code).toBe(0);
		expect(pre.stderr).not.toContain("settles at the estimate");
		await run("post-tool-use.mjs", postInput("tu_g", named));
		await appendFile(
			join(projectDir, SESSION, "subagents", "agent-g1.jsonl"),
			`${responseEntries("msg_g2", SONNET, u(800, 100, 41_000, 0), sub("g1")).join("\n")}\n`,
		);
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(sources()).toEqual(["provider", "provider"]);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([1200, 800]);
		expect(settles().map((s) => s.body.cacheReadTokens)).toEqual([40_000, 41_000]);
		expect(authorizes().map((a) => a.body.actor)).toEqual([
			`claude-code:${SESSION}:general-purpose:g1`,
			`claude-code:${SESSION}:general-purpose:g1`,
		]);
		// It records no estimate mode of its own, so no later hook settles it at the estimate.
		await expect(stat(markerOf("g1"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	describe("a Workflow tool's agent, whose transcript is under subagents/workflows/<wf_id>/", () => {
		// Measured on Claude Code 2.1.319: such an agent's PreToolUse and PostToolUse carry no
		// agent_transcript_path, so a resolver that looked only in subagents/ read its transcript as
		// missing, settled every call at the estimate (priced at model "unknown") and wrote a
		// late-transcript gap at SubagentStop.
		const wfInput = { agent_id: "w1" };

		it("is charged from its transcript, call by call, under its own type: no estimate, no gap", async () => {
			await startServer(okResponder);
			await writeMain([]);
			await writeWorkflowAgent("w1", issued("msg_w1", "tu_w1", u(1200, 300, 40_000, 2_000), "w1"));
			const pre = await run("pre-tool-use.mjs", preInput("tu_w1", wfInput));
			expect(pre.code).toBe(0);
			expect(pre.stderr).not.toContain("not written yet");
			expect(pre.stderr).not.toContain("settles at the estimate");
			await run("post-tool-use.mjs", postInput("tu_w1", wfInput));
			await appendFile(
				join(projectDir, SESSION, "subagents", "workflows", WF, "agent-w1.jsonl"),
				`${issued("msg_w2", "tu_w2", u(800, 100, 41_000, 0), "w1").join("\n")}\n`,
			);
			await run("pre-tool-use.mjs", preInput("tu_w2", wfInput));
			await run("post-tool-use.mjs", postInput("tu_w2", wfInput));
			await run("subagent-stop.mjs", {
				...stopInput(),
				...wfInput,
				agent_transcript_path: join(
					projectDir,
					SESSION,
					"subagents",
					"workflows",
					WF,
					"agent-w1.jsonl",
				),
			});
			expect(sources()).toEqual(["provider", "provider"]);
			expect(settles().map((s) => s.body.inputTokens)).toEqual([1200, 800]);
			expect(settles().map((s) => s.body.cacheReadTokens)).toEqual([40_000, 41_000]);
			expect(new Set(authorizes().map((a) => a.body.actor))).toEqual(
				new Set([`claude-code:${SESSION}:workflow-subagent:w1`]),
			);
			expect((await watchRecords()).filter((r) => r.kind === "gap")).toEqual([]);
			expect(await noTranscriptRecords()).toEqual([]);
			await expect(stat(markerOf("w1"))).rejects.toMatchObject({ code: "ENOENT" });
		});

		it("is found by Stop's remainder too, beside a subagents/ agent, each settled once under its own type", async () => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_m", SONNET, u(1, 1)));
			await writeSubagent("a1", "Explore", responseEntries("msg_a1", SONNET, u(2, 2), sub("a1")));
			await writeWorkflowAgent("w1", responseEntries("msg_w1", SONNET, u(3, 3), sub("w1")));
			await writeWorkflowAgent(
				"w2",
				responseEntries("msg_w2", SONNET, u(4, 4), sub("w2")),
				"wf_77154874-f00",
			);
			await run("stop.mjs", stopInput());
			expect(
				authorizes()
					.map((a) => a.body.actor)
					.sort(),
			).toEqual([
				`claude-code:${SESSION}:Explore:a1`,
				`claude-code:${SESSION}:main:main`,
				`claude-code:${SESSION}:workflow-subagent:w1`,
				`claude-code:${SESSION}:workflow-subagent:w2`,
			]);
			expect(
				settles()
					.map((s) => s.body.inputTokens)
					.sort(),
			).toEqual([1, 2, 3, 4]);
		});

		it("is never looked for through a symlinked run directory, nor one whose name is not a run's", async () => {
			await startServer(okResponder);
			await writeMain([]);
			// The real transcript sits outside the session, reachable only through a symlink.
			const outside = await mkdtemp(join(tmpdir(), "ut-wf-outside-"));
			await writeFile(
				join(outside, "agent-w1.jsonl"),
				`${issued("msg_w1", "tu_w1", u(1200, 300), "w1").join("\n")}\n`,
			);
			const workflows = join(projectDir, SESSION, "subagents", "workflows");
			await mkdir(workflows, { recursive: true });
			await symlink(outside, join(workflows, WF));
			// And a directory that is not a run's name.
			await mkdir(join(workflows, "..not-a-run"), { recursive: true });
			await writeFile(
				join(workflows, "..not-a-run", "agent-w1.jsonl"),
				`${issued("msg_w1", "tu_w1", u(1200, 300), "w1").join("\n")}\n`,
			);
			const pre = await run("pre-tool-use.mjs", preInput("tu_w1", wfInput));
			expect(pre.code).toBe(0);
			expect(pre.stderr).toContain("not written yet");
			await rm(outside, { recursive: true, force: true });
		});

		it("is never looked for through a symlinked subagents/workflows/: the run below it is outside the session", async () => {
			await startServer(okResponder);
			await writeMain([]);
			const outside = await mkdtemp(join(tmpdir(), "ut-wf-outside-"));
			await mkdir(join(outside, WF), { recursive: true });
			await writeFile(
				join(outside, WF, "agent-w1.jsonl"),
				`${issued("msg_w1", "tu_w1", u(1200, 300), "w1").join("\n")}\n`,
			);
			const subagents = join(projectDir, SESSION, "subagents");
			await mkdir(subagents, { recursive: true });
			await symlink(outside, join(subagents, "workflows"));
			// mutant: no lstat of workflows/ → the outside run is read, and its usage charged
			const pre = await run("pre-tool-use.mjs", preInput("tu_w1", wfInput));
			expect(pre.code).toBe(0);
			expect(pre.stderr).toContain("not written yet");
			await run("post-tool-use.mjs", postInput("tu_w1", wfInput));
			await run("stop.mjs", stopInput());
			expect(settles().map((x) => x.body.inputTokens)).not.toContain(1200);
			expect(sources()).not.toContain("provider");
			await rm(outside, { recursive: true, force: true });
		});

		it("is never looked for through a symlinked subagents/: no transcript path, so the estimate, and nothing outside is listed", async () => {
			await startServer(okResponder);
			await writeMain([]);
			const outside = await mkdtemp(join(tmpdir(), "ut-wf-outside-"));
			await mkdir(join(outside, "workflows", WF), { recursive: true });
			for (const at of [
				join(outside, "agent-w1.jsonl"),
				join(outside, "workflows", WF, "agent-w1.jsonl"),
			]) {
				await writeFile(at, `${issued("msg_w1", "tu_w1", u(1200, 300), "w1").join("\n")}\n`);
			}
			await writeFile(
				join(outside, "agent-x9.jsonl"),
				`${issued("msg_x9", "tu_x9", u(900, 90), "x9").join("\n")}\n`,
			);
			await mkdir(join(projectDir, SESSION), { recursive: true });
			await symlink(outside, join(projectDir, SESSION, "subagents"));
			// mutant: no lstat of subagents/ → its agent-w1.jsonl is read as this session's
			const pre = await run("pre-tool-use.mjs", preInput("tu_w1", wfInput));
			expect(pre.code).toBe(0);
			expect(pre.stderr).toContain("no transcript path; this agent now settles at the ESTIMATE");
			await run("post-tool-use.mjs", postInput("tu_w1", wfInput));
			// mutant: no lstat in subagentIds → the agents outside are listed as this session's
			const { subagentIds, transcriptPathFor } = (await import(
				/* @vite-ignore */ TRANSCRIPT_HOOK
			)) as {
				subagentIds: (input: { transcript_path: string }) => Promise<string[]>;
				transcriptPathFor: (
					input: { transcript_path: string },
					agentId: string,
				) => string | undefined;
			};
			const main = { transcript_path: mainTranscript };
			expect(await subagentIds(main)).toEqual([]);
			expect(transcriptPathFor(main, "x9")).toBeUndefined();
			await run("stop.mjs", stopInput());
			const charged = settles().map((x) => x.body.inputTokens);
			expect(charged).not.toContain(1200);
			expect(charged).not.toContain(900);
			expect(sources()).not.toContain("provider");
			await rm(outside, { recursive: true, force: true });
		});
	});

	it("a fork of the same session still inherits the estimate mode, and posts none of its transcript", async () => {
		await startServer(okResponder);
		await stuckSibling();
		await writeMain([]);
		await writeSubagent("f1", "fork", responseEntries("msg_f", SONNET, u(1200, 300), sub("f1")));
		const pre = await run("pre-tool-use.mjs", preInput("tu_f", { agent_id: "f1" }));
		expect(pre.stderr).toContain("a0 of this session settles at the estimate");
		await run("post-tool-use.mjs", postInput("tu_f", { agent_id: "f1" }));
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "f1", agent_type: "fork" });
		expect(sources()).toEqual(["estimated"]);
		expect(await readFile(markerOf("f1"), "utf-8")).toContain(
			"a0 of this session settles at the estimate",
		);
	});

	it("a subagent whose type nothing states inherits it too: it may be a fork", async () => {
		await startServer(okResponder);
		await stuckSibling();
		await writeMain([]);
		await writeSubagent("x1", null, responseEntries("msg_x", SONNET, u(1200, 300), sub("x1")));
		await run("pre-tool-use.mjs", preInput("tu_x", { agent_id: "x1" }));
		await run("post-tool-use.mjs", postInput("tu_x", { agent_id: "x1" }));
		expect(sources()).toEqual(["estimated"]);
		expect(await readFile(markerOf("x1"), "utf-8")).toContain(
			"of this session settles at the estimate",
		);
	});

	it("a named subagent that recorded the estimate mode before stays at it: nothing is posted twice", async () => {
		await startServer(okResponder);
		await stuckSibling();
		await writeFile(
			markerOf("g1"),
			"a0 of this session settles at the estimate (a fork copies its ancestor's responses)",
		);
		await writeMain([]);
		await writeSubagent(
			"g1",
			"general-purpose",
			responseEntries("msg_g", SONNET, u(1200, 300), sub("g1")),
		);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_g", named));
		await run("post-tool-use.mjs", postInput("tu_g", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(sources()).toEqual(["estimated"]);
	});

	it("a subagent's transcript missing at its first hook waits: its own response, there by its PostToolUse, is claimed for the estimate, and the agent settles at the estimate from then on, so the claimed response is never posted", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		const pre = await run("pre-tool-use.mjs", preInput("tu_1", named));
		expect(pre.code).toBe(0);
		expect(pre.stderr).toContain("not written yet");
		expect(pre.stderr).not.toContain("ESTIMATE");
		await expect(stat(markerOf("g1"))).rejects.toMatchObject({ code: "ENOENT" });
		// The transcript appears, holding the response that issued the first call.
		await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("claimed for this estimate");
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		// Another call of the same response may hold a transcript hold counting on a post of it: the
		// agent switches to the estimate, so that call is charged its own.
		expect(await readFile(markerOf("g1"), "utf-8")).toBe(
			"a call that waited for its transcript was charged at the estimate",
		);
		await appendFile(
			subagentPath("g1"),
			`${issued("msg_g2", "tu_2", u(800, 100), "g1").join("\n")}\n`,
		);
		await run("pre-tool-use.mjs", preInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_2", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(sources()).toEqual(["estimated", "estimated"]);
		expect(settles().some((s) => s.body.usageSource === "provider")).toBe(false);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toMatchObject([{ phase: "late-transcript", agent: "g1", started: null }]);
		// A named agent's late transcript is not a phantom: no probe record.
		expect(await noTranscriptRecords()).toEqual([]);
	});

	it("still missing at the call's PostToolUse, the estimate is the agent's only record: it sticks there, and the call is charged at it", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await expect(stat(markerOf("g1"))).rejects.toMatchObject({ code: "ENOENT" });
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("settling at the ESTIMATE");
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		expect(await readFile(markerOf("g1"), "utf-8")).toBe("transcript unreadable (ENOENT)");
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(sources()).toEqual(["estimated"]);
	});

	it("a call that never reached its PostToolUse, the transcript still missing at SubagentStop: it sticks there, and the hold is a call unconfirmed", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(await readFile(markerOf("g1"), "utf-8")).toBe("transcript unreadable (ENOENT)");
		expect(settles()).toEqual([]);
		expect(givenBack()).toHaveLength(1);
		expect(
			(await watchRecords()).filter(
				(r) => r.kind === "gap" && r.releaseClass === "call-unconfirmed",
			),
		).toHaveLength(1);
	});

	it("a LATE transcript, after the agent stuck at the estimate, is skipped: the call is charged once, and one gap names the skip", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(sources()).toEqual(["estimated"]);
		// Now the transcript appears, holding the same call's response.
		await writeSubagent(
			"g1",
			"general-purpose",
			responseEntries("msg_g", SONNET, u(1200, 300), sub("g1")),
		);
		await run("pre-tool-use.mjs", preInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_2", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		// Rule: skip. Nothing of the transcript is posted: its lines are the calls charged at the estimate.
		expect(sources()).toEqual(["estimated", "estimated"]);
		expect(settles().some((s) => Number(s.body.inputTokens) === 1200)).toBe(false);
		const late = (await watchRecords()).filter((r) => r.phase === "late-transcript");
		expect(late).toHaveLength(1);
		expect(late[0]).toMatchObject({ kind: "gap", session: SESSION, agent: "g1", started: null });
	});

	it("the transcript arriving between PreToolUse and PostToolUse without the call's response: nothing of it was read, so the agent sticks there, and the call is charged once, at the estimate, with one gap naming the skip", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		// A response that issued no call of this agent's hooks.
		await writeSubagent(
			"g1",
			"general-purpose",
			responseEntries("msg_g", SONNET, u(1200, 300), sub("g1")),
		);
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("settling at the ESTIMATE");
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		expect(await readFile(markerOf("g1"), "utf-8")).toBe(
			"its transcript did not hold a call that waited for it",
		);
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(sources()).toEqual(["estimated"]);
		const late = (await watchRecords()).filter((r) => r.phase === "late-transcript");
		expect(late).toHaveLength(1);
		expect(late[0]).toMatchObject({ kind: "gap", session: SESSION, agent: "g1", started: null });
	});

	it("a fork's awaiting hold whose transcript appears, and whose sibling sticks, before its PostToolUse: the call settles at the inherited estimate, never given back uncharged", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", responseEntries("msg_f", SONNET, u(1200, 300), sub("f1")));
		await stuckSibling();
		await run("post-tool-use.mjs", postInput("tu_1", fork));
		// The fork inherits, so its transcript is never read: the estimate is this call's only charge.
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		expect(await readFile(markerOf("f1"), "utf-8")).toContain(
			"a0 of this session settles at the estimate",
		);
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		expect(sources()).toEqual(["estimated"]);
	});

	it("a fork's transcript present at its PostToolUse, a sibling sticking only after: the call settles at the estimate, never given back uncharged", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", responseEntries("msg_f", SONNET, u(1200, 300), sub("f1")));
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		// Nothing of it was read, and its response is not in it: the fork sticks here.
		expect(post.stderr).toContain("settling at the ESTIMATE");
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		expect(await readFile(markerOf("f1"), "utf-8")).toContain("did not hold a call that waited");
		// Named at once, though no later hook of the agent may open it again.
		expect((await watchRecords()).filter((r) => r.phase === "late-transcript")).toHaveLength(1);
		await stuckSibling();
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		expect(sources()).toEqual(["estimated"]);
		expect(settles().some((s) => Number(s.body.inputTokens) === 1200)).toBe(false);
		const late = (await watchRecords()).filter((r) => r.phase === "late-transcript");
		expect(late).toHaveLength(1);
		expect(late[0]).toMatchObject({ kind: "gap", session: SESSION, agent: "f1", started: null });
	});

	it("an agent of no stated type in the same shape settles at the estimate too: it may be a fork", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await run("pre-tool-use.mjs", preInput("tu_1", { agent_id: "x1" }));
		await writeSubagent("x1", null, responseEntries("msg_x", SONNET, u(1200, 300), sub("x1")));
		await run("post-tool-use.mjs", postInput("tu_1", { agent_id: "x1" }));
		expect(sources()).toEqual(["estimated"]);
		expect(givenBack()).toEqual([]);
		expect(await readFile(markerOf("x1"), "utf-8")).toContain("did not hold a call that waited");
	});

	it("a fork's own response at its PostToolUse, behind entries copied from its ancestor: only its call's tool_use is matched, the hold claims it for the estimate, the fork settles at the estimate from then on, and nothing posts the response", async () => {
		await startServer(okResponder);
		// The parent's response that spawned the fork, posted by the parent's own window.
		await writeMain(responseEntries("msg_anc", SONNET, u(50, 10), {}, { toolUse: "tu_spawn" }));
		await run("pre-tool-use.mjs", preInput("tu_spawn"));
		await run("post-tool-use.mjs", postInput("tu_spawn"));
		expect(settles().map((s) => s.body.inputTokens)).toEqual([50]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		// The fork's file begins with a copy of the parent's entries, `agentId` rewritten to its own.
		await writeSubagent("f1", "fork", [
			...issued("msg_anc", "tu_spawn", u(50, 10), "f1"),
			...issued("msg_f", "tu_1", u(1200, 300), "f1"),
		]);
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		expect(post.stderr).toContain("claimed for this estimate");
		expect(settles().filter((s) => s.body.transferId === holdOf(1))).toHaveLength(1);
		expect(sources()).toEqual(["provider", "estimated"]);
		await stuckSibling();
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		await run("stop.mjs", stopInput());
		expect(sources()).toEqual(["provider", "estimated"]);
		expect(postedResponse()).toEqual([]);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toMatchObject([{ phase: "late-transcript", agent: "f1" }]);
	});

	it("a fork's transcript holding only entries copied from its ancestor at its PostToolUse: no copied call is this one, so nothing of it was read, the fork sticks, and the call is charged at the estimate", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_anc", SONNET, u(50, 10), {}, { toolUse: "tu_spawn" }));
		await run("pre-tool-use.mjs", preInput("tu_spawn"));
		await run("post-tool-use.mjs", postInput("tu_spawn"));
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", issued("msg_anc", "tu_spawn", u(50, 10), "f1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		expect(post.stderr).toContain("settling at the ESTIMATE");
		expect(givenBack()).toEqual([]);
		expect(sources()).toEqual(["provider", "estimated"]);
		expect(await readFile(markerOf("f1"), "utf-8")).toContain("did not hold a call that waited");
	});

	it("a named subagent known by its hook's agent_type alone, whose SubagentStop never arrives: its call charged once at the estimate its claim switched the agent to, and a session-wide Stop after a sibling sticks posts nothing of its transcript", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		// No meta file: only the hook says the agent is named.
		await writeSubagent("g1", null, issued("msg_g", "tu_1", u(1200, 300), "g1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("claimed for this estimate");
		await appendFile(
			subagentPath("g1"),
			`${issued("msg_g2", "tu_x", u(800, 100), "g1").join("\n")}\n`,
		);
		await stuckSibling();
		// The parent's input names no type for g1: the type its own hook stated is recorded.
		await run("stop.mjs", stopInput());
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toHaveLength(1);
		expect(sources()).toEqual(["estimated"]);
		expect(await readFile(markerOf("g1"), "utf-8")).toBe(
			"a call that waited for its transcript was charged at the estimate",
		);
	});

	it("a named subagent known by its hook's agent_type alone, read at its first hook: a session-wide Stop after a sibling sticks still posts the rest of its transcript", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await writeSubagent("g1", null, responseEntries("msg_g1", SONNET, u(1200, 300), sub("g1")));
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await run("post-tool-use.mjs", postInput("tu_1", named));
		await stuckSibling();
		await appendFile(
			join(projectDir, SESSION, "subagents", "agent-g1.jsonl"),
			`${responseEntries("msg_g2", SONNET, u(800, 100), sub("g1")).join("\n")}\n`,
		);
		await run("stop.mjs", stopInput());
		expect(sources()).toEqual(["provider", "provider"]);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([1200, 800]);
		await expect(stat(markerOf("g1"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("an awaiting hold whose response a parallel call posted, then a sibling sticks: the agent's reads are under way, so a third call inherits nothing; the claim is the parallel window's, so the hold is given back, and the call is charged once", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", issued("msg_f", "tu_1", u(1200, 300), "f1"));
		// A parallel call reads the transcript: the response that made tu_1 is posted at its counts.
		await run("pre-tool-use.mjs", preInput("tu_2", fork));
		await run("post-tool-use.mjs", postInput("tu_2", fork));
		expect(sources()).toEqual(["provider"]);
		// Then a sibling sticks. The agent's reads are under way, so a third call inherits nothing.
		await stuckSibling();
		await run("pre-tool-use.mjs", preInput("tu_3", fork));
		await expect(readFile(markerOf("f1"), "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		expect(post.stderr).toContain("claimed by the post that charges it");
		expect(sources()).toEqual(["provider"]);
		expect(givenBack()).toHaveLength(1);
		// The third call's read found no response of its own: its hold settles empty.
		await run("post-tool-use.mjs", postInput("tu_3", fork));
		expect(settles().filter((s) => s.body.transferId === holdOf(2))).toMatchObject([
			{ body: { usageSource: "provider", inputTokens: 0, outputTokens: 0 } },
		]);
		expect(postedResponse()).toHaveLength(1);
	});

	it("a parallel call reads the transcript while it holds only the prompt, the response lands, a sibling sticks and a third call reads on, then the first call's PostToolUse: the agent's reads are under way, so it inherits nothing, its response is left to them, and the call is given back with ONE gap naming it while the read posts the response once", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", [
			JSON.stringify({
				type: "user",
				sessionId: SESSION,
				...sub("f1"),
				message: { role: "user", content: "synthetic" },
			}),
		]);
		// The read moves the cursor past the prompt, and posts nothing.
		await run("pre-tool-use.mjs", preInput("tu_2", fork));
		await run("post-tool-use.mjs", postInput("tu_2", fork));
		await appendFile(
			subagentPath("f1"),
			`${issued("msg_f", "tu_1", u(1200, 300), "f1").join("\n")}\n`,
		);
		await stuckSibling();
		// The third call inherits nothing: its read assigns the response to its own window.
		await run("pre-tool-use.mjs", preInput("tu_3", fork));
		await expect(readFile(markerOf("f1"), "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		expect(post.stderr).toContain("its response is claimed by the agent's own reads");
		expect(givenBack()).toHaveLength(1);
		await run("post-tool-use.mjs", postInput("tu_3", fork));
		await run("stop.mjs", stopInput());
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toEqual([]);
		// The response is posted once, by the read, at its own counts.
		expect(postedResponse()).toMatchObject([
			{ body: { transferId: holdOf(2), inputTokens: 1200, outputTokens: 300 } },
		]);
		const gaps = (await watchRecords()).filter(
			(r) => r.kind === "gap" && r.transferId === holdOf(0),
		);
		expect(gaps).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
		// A claim for it is recorded, under its message id.
		const digest = createHash("sha256").update("msg_f").digest("hex");
		await expect(
			stat(join(stateDir, "transcripts", "claims", digest.slice(0, 2), digest.slice(2))),
		).resolves.toBeDefined();
	});

	it("the same read, and no sibling: the call is given back with ONE gap, and the agent's next read posts its response, so the call is charged once", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await writeSubagent("f1", "fork", [
			JSON.stringify({
				type: "user",
				sessionId: SESSION,
				...sub("f1"),
				message: { role: "user", content: "synthetic" },
			}),
		]);
		await run("pre-tool-use.mjs", preInput("tu_2", fork));
		await run("post-tool-use.mjs", postInput("tu_2", fork));
		await appendFile(
			subagentPath("f1"),
			`${issued("msg_f", "tu_1", u(1200, 300), "f1").join("\n")}\n`,
		);
		const post = await run("post-tool-use.mjs", postInput("tu_1", fork));
		expect(post.stderr).toContain("the agent's reads, which post it, are under way");
		await run("pre-tool-use.mjs", preInput("tu_3", fork));
		await run("post-tool-use.mjs", postInput("tu_3", fork));
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toEqual([]);
		expect(postedResponse()).toHaveLength(1);
		// Every other settle is an empty window's, at zero.
		expect(settles().filter((s) => Number(s.body.inputTokens) > 0)).toHaveLength(1);
		expect(sources()).not.toContain("estimated");
		expect(
			(await watchRecords()).filter((r) => r.kind === "gap" && r.transferId === holdOf(0)),
		).toHaveLength(1);
	});

	it("a fork whose cursor cannot be read, with a sibling at the estimate: none of its reads is known to be under way, so it inherits, as an agent with nothing read does", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const fork = { agent_id: "f1", agent_type: "fork" };
		await writeSubagent("f1", "fork", [
			JSON.stringify({
				type: "user",
				sessionId: SESSION,
				...sub("f1"),
				message: { role: "user", content: "synthetic" },
			}),
		]);
		await mkdir(join(stateDir, "transcripts"), { recursive: true });
		await writeFile(cursorPath("f1"), "not a cursor");
		await stuckSibling();
		await run("pre-tool-use.mjs", preInput("tu_1", fork));
		await expect(readFile(markerOf("f1"), "utf-8")).resolves.toContain("a0 of this session");
	});

	it("a fork's copy of its ancestor's responses written in parts: its first read catches part, the ancestor then settles its call at the estimate and claims the response, the fork's later read reaches the rest: the claim, keyed by the message id, keeps the fork from posting it, so each response is charged once", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		const fork = { agent_id: "f1", agent_type: "fork" };
		// The ancestor's call is held before its transcript exists: an awaiting hold.
		await run("pre-tool-use.mjs", preInput("tu_spawn", named));
		await writeSubagent("g1", null, [
			...responseEntries("msg_ga", SONNET, u(100, 1), sub("g1")),
			...issued("msg_gb", "tu_spawn", u(200, 2), "g1"),
		]);
		// The fork's copy so far: the first response only. Its first read takes it.
		await writeSubagent("f1", "fork", responseEntries("msg_ga", SONNET, u(100, 1), sub("f1")));
		await run("pre-tool-use.mjs", preInput("tu_f1", fork));
		await run("post-tool-use.mjs", postInput("tu_f1", fork));
		expect((await readCursor("f1")).byteOffset).toBeGreaterThan(0);
		// The ancestor, nothing of it read, claims its call's response for the estimate.
		const post = await run("post-tool-use.mjs", postInput("tu_spawn", named));
		expect(post.stderr).toContain("claimed for this estimate");
		// The rest of the copy, and the fork's own response.
		await appendFile(
			subagentPath("f1"),
			`${[
				...responseEntries("msg_gb", SONNET, u(200, 2), sub("f1"), { toolUse: "tu_spawn" }),
				...issued("msg_f", "tu_f2", u(7, 3), "f1"),
			].join("\n")}\n`,
		);
		await run("pre-tool-use.mjs", preInput("tu_f2", fork));
		await run("post-tool-use.mjs", postInput("tu_f2", fork));
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		await run("stop.mjs", stopInput());
		const posted = (n: number) =>
			settles().filter(
				(s) => s.body.usageSource === "provider" && Number(s.body.inputTokens) === n,
			);
		// msg_gb: the ancestor's estimate only, never posted. msg_ga and msg_f: posted once each.
		expect(posted(200)).toEqual([]);
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toMatchObject([
			{ body: { usageSource: "estimated" } },
		]);
		expect(posted(100)).toHaveLength(1);
		expect(posted(7)).toHaveLength(1);
		expect((await readCursor("f1")).accounted).toContain("msg_gb");
		// The fork read on: it inherited nothing.
		await expect(stat(markerOf("f1"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	// A RESIDUAL, pinned as it is: an ancestor that sticks because its transcript cannot be read
	// claims nothing it has not read. A fork whose reads were under way before it does not inherit,
	// so its later read posts its copy of the response that issued a call the ancestor settled at
	// the estimate. The response is charged at its own counts once, and the call's estimate (its
	// tool input and output, never the response) on top: what this row measures.
	it("RESIDUAL: an ancestor that sticks for a read failure after its fork's reads began claims nothing, so the fork posts its copy of the response, and the ancestor's call is charged its estimate as well", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		const fork = { agent_id: "f1", agent_type: "fork" };
		const prompt = (agentId: string) =>
			JSON.stringify({
				type: "user",
				sessionId: SESSION,
				...sub(agentId),
				message: { role: "user", content: "synthetic" },
			});
		// The fork's first read catches only the copied prompt: its reads are under way.
		await writeSubagent("f1", "fork", [prompt("f1")]);
		await run("pre-tool-use.mjs", preInput("tu_f1", fork));
		await run("post-tool-use.mjs", postInput("tu_f1", fork));
		expect((await readCursor("f1")).byteOffset).toBeGreaterThan(0);
		// The ancestor's response issues its call, and its transcript cannot be read at the call's
		// PreToolUse, where a hold's responses are read: it sticks, claiming nothing.
		await writeSubagent("g1", null, [prompt("g1"), ...issued("msg_gb", "tu_x", u(200, 2), "g1")]);
		await chmod(subagentPath("g1"), 0o000);
		try {
			await run("pre-tool-use.mjs", preInput("tu_x", named));
		} finally {
			await chmod(subagentPath("g1"), 0o600);
		}
		await expect(readFile(markerOf("g1"), "utf-8")).resolves.toContain("EACCES");
		await run("post-tool-use.mjs", postInput("tu_x", named));
		await appendFile(
			subagentPath("f1"),
			`${responseEntries("msg_gb", SONNET, u(200, 2), sub("f1"), { toolUse: "tu_x" }).join("\n")}\n`,
		);
		await run("subagent-stop.mjs", { ...stopInput(), ...fork });
		await run("stop.mjs", stopInput());
		// The fork inherited nothing.
		await expect(readFile(markerOf("f1"), "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
		const ancestor = settles().filter((s) => s.body.transferId === holdOf(1));
		expect(ancestor).toMatchObject([{ body: { usageSource: "estimated" } }]);
		const copy = settles().filter(
			(s) => s.body.usageSource === "provider" && Number(s.body.inputTokens) === 200,
		);
		expect(copy).toHaveLength(1);
		// The measurement: the response's own 200 input tokens, posted once, plus the estimate.
		console.log(
			`RESIDUAL measured: response posted by the fork at ${String(copy[0]?.body.inputTokens)} input / ${String(copy[0]?.body.outputTokens)} output; the ancestor's call charged its estimate of ${String(ancestor[0]?.body.inputTokens)} input / ${String(ancestor[0]?.body.outputTokens)} output on top`,
		);
	});

	describe("one response that makes two calls is written one block per entry, only the last complete", () => {
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		const prompt = JSON.stringify({
			type: "user",
			sessionId: SESSION,
			...sub("g1"),
			message: { role: "user", content: "synthetic" },
		});
		/** The entry of `call`'s tool_use block in the response msg_r, as the host writes it. */
		const block = (call: string, last: boolean) =>
			JSON.stringify({
				type: "assistant",
				sessionId: SESSION,
				uuid: `msg_r-${call}`,
				...sub("g1"),
				message: {
					id: "msg_r",
					model: SONNET,
					role: "assistant",
					type: "message",
					stop_reason: last ? "tool_use" : null,
					content: [{ type: "tool_use", id: call, name: "Bash", input: { command: "ls" } }],
					usage: {
						input_tokens: 1200,
						cache_creation_input_tokens: 0,
						cache_read_input_tokens: 0,
						output_tokens: last ? 300 : 150,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
						service_tier: "standard",
					},
				},
			});
		const append = (line: string) => appendFile(subagentPath("g1"), `${line}\n`);
		const estimatedOnce = (n: number) =>
			expect(settles().filter((s) => s.body.transferId === holdOf(n))).toMatchObject([
				{ body: { usageSource: "estimated" } },
			]);

		it("both calls waiting, the first one's PostToolUse before the second block lands: each call is charged its own estimate, two in all, and the response is never posted", async () => {
			await startServer(okResponder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await run("pre-tool-use.mjs", preInput("tu_2", named));
			await writeSubagent("g1", "general-purpose", [prompt]);
			await append(block("tu_1", false));
			const first = await run("post-tool-use.mjs", postInput("tu_1", named));
			expect(first.stderr).toContain("claimed for this estimate");
			await run("post-tool-use.mjs", postInput("tu_2", named));
			await append(block("tu_2", true));
			await run("subagent-stop.mjs", { ...stopInput(), ...named });
			estimatedOnce(0);
			estimatedOnce(1);
			expect(sources()).toEqual(["estimated", "estimated"]);
			expect(givenBack()).toEqual([]);
			expect(
				(await watchRecords()).filter((r) => r.kind === "gap" && r.transferId !== undefined),
			).toEqual([]);
		});

		it("the second call's hold reads the transcript before the first call's PostToolUse: the response is left to the reads, so the first call is given back with ONE gap, and the second call's window posts the response once, for both calls", async () => {
			await startServer(okResponder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await writeSubagent("g1", "general-purpose", [prompt]);
			await append(block("tu_1", false));
			const second = await run("pre-tool-use.mjs", preInput("tu_2", named));
			expect(second.stderr).not.toContain("not written yet");
			const first = await run("post-tool-use.mjs", postInput("tu_1", named));
			expect(first.stderr).toContain("the agent's reads, which post it, are under way");
			await append(block("tu_2", true));
			await run("post-tool-use.mjs", postInput("tu_2", named));
			await run("subagent-stop.mjs", { ...stopInput(), ...named });
			expect(settles().filter((s) => s.body.transferId === holdOf(0))).toEqual([]);
			expect(
				(await watchRecords()).filter((r) => r.kind === "gap" && r.transferId === holdOf(0)),
			).toHaveLength(1);
			expect(postedResponse()).toHaveLength(1);
			expect(settles().filter((s) => Number(s.body.inputTokens) > 0)).toHaveLength(1);
			expect(sources()).not.toContain("estimated");
		});

		it("the second call's hold made after the agent switched: it is charged its estimate, and the response is still never posted", async () => {
			await startServer(okResponder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await writeSubagent("g1", "general-purpose", [prompt]);
			await append(block("tu_1", false));
			await run("post-tool-use.mjs", postInput("tu_1", named));
			await append(block("tu_2", true));
			await run("pre-tool-use.mjs", preInput("tu_2", named));
			await run("post-tool-use.mjs", postInput("tu_2", named));
			await run("subagent-stop.mjs", { ...stopInput(), ...named });
			estimatedOnce(0);
			estimatedOnce(1);
			expect(postedResponse()).toEqual([]);
		});
	});

	it("its response not in a transcript read before: whether any of it was posted cannot be told, so the call is given back uncharged, with ONE gap naming the call", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await writeSubagent("g1", "general-purpose", [
			JSON.stringify({
				type: "user",
				sessionId: SESSION,
				...sub("g1"),
				message: { role: "user", content: "synthetic" },
			}),
		]);
		await run("pre-tool-use.mjs", preInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toEqual([]);
		const gaps = (await watchRecords()).filter(
			(r) => r.kind === "gap" && r.transferId === holdOf(0),
		);
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({ releaseClass: "call-ran", toolUseId: "tu_1", agent: "g1" });
		expect(String(gaps[0]?.reason)).toContain("some of the transcript was read");
		// The response lands later and is read: charged once, from the transcript; the gap over-reports.
		await appendFile(
			subagentPath("g1"),
			`${issued("msg_g", "tu_1", u(1200, 300), "g1").join("\n")}\n`,
		);
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(postedResponse()).toHaveLength(1);
	});

	it("a transcript over the read bound at the call's PostToolUse is not ruled absent: the call is given back uncharged, with ONE gap naming the call and why", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		// 65 lines of 1 MiB of NULs (holes: a sparse file), so a scan that ignored the bound would
		// read it all, find no call, and rule it absent.
		await mkdir(join(projectDir, SESSION, "subagents"), { recursive: true });
		const handle = await open(subagentPath("g1"), "w");
		try {
			for (let i = 1; i <= 65; i += 1) await handle.write("\n", i * (1 << 20) - 1);
		} finally {
			await handle.close();
		}
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(settles()).toEqual([]);
		expect(givenBack()).toHaveLength(1);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({
			releaseClass: "call-ran",
			toolUseId: "tu_1",
			transferId: holdOf(0),
		});
		expect(String(gaps[0]?.reason)).toContain("over 64 MiB");
		await expect(stat(markerOf("g1"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("a transcript line over the line bound before the call's response is not ruled past: the call is given back uncharged, with ONE gap naming the call and why", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		// One line of 17 MiB of NULs (a hole), then the call's response: a scan that dropped the
		// line bound would find the response past it.
		await mkdir(join(projectDir, SESSION, "subagents"), { recursive: true });
		const handle = await open(subagentPath("g1"), "w");
		try {
			const tail = `\n${issued("msg_g", "tu_1", u(1200, 300), "g1").join("\n")}\n`;
			await handle.write(tail, 17 * (1 << 20));
		} finally {
			await handle.close();
		}
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(settles()).toEqual([]);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toMatchObject([
			{ releaseClass: "call-ran", toolUseId: "tu_1", transferId: holdOf(0) },
		]);
		expect(String(gaps[0]?.reason)).toContain("over 16 MiB");
	});

	it("the call's entry still being written (no newline yet) at its PostToolUse is not ruled absent: given back uncharged, with one gap", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await mkdir(join(projectDir, SESSION, "subagents"), { recursive: true });
		const [first] = issued("msg_g", "tu_1", u(1200, 300), "g1");
		await writeFile(subagentPath("g1"), String(first).slice(0, -20));
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(settles()).toEqual([]);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
		expect(String(gaps[0]?.reason)).toContain("still being written");
	});

	it("an unparseable line naming the call is not ruled absent: given back uncharged, with one gap", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await mkdir(join(projectDir, SESSION, "subagents"), { recursive: true });
		await writeFile(subagentPath("g1"), `{"type":"assistant","id":"tu_1",\n`);
		await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(settles()).toEqual([]);
		const gaps = (await watchRecords()).filter((r) => r.kind === "gap");
		expect(gaps).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
		expect(String(gaps[0]?.reason)).toContain("not JSON");
	});

	it("an entry of ANOTHER agent holding the call is not this agent's response: nothing of the transcript was read, so the agent sticks and the call is charged at the estimate", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await writeSubagent("g1", "general-purpose", issued("msg_o", "tu_1", u(1200, 300), "a9"));
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("settling at the ESTIMATE");
		expect(post.stderr).not.toContain("claimed for this estimate");
		expect(await readFile(markerOf("g1"), "utf-8")).toContain("did not hold a call that waited");
	});

	it("an estimate settle that fails after its hold claimed the response leaves the claim: no later read posts the response as well", async () => {
		let failed = false;
		await startServer((path, body) => {
			if (path === "/v1/settle" && !failed) {
				failed = true;
				return { status: 500, json: { error: "internal" } };
			}
			return okResponder(path, body);
		});
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1", named));
		expect(post.stderr).toContain("claimed for this estimate");
		expect(settles().map((s) => s.status)).toEqual([500]);
		// The claim is made before the settle is sent, and never removed.
		const digest = createHash("sha256").update("msg_g").digest("hex");
		const claim = join(stateDir, "transcripts", "claims", digest.slice(0, 2), digest.slice(2));
		expect(await readFile(claim, "utf-8")).toBe(`${SESSION}/g1 estimated-call tu_1`);
		await run("pre-tool-use.mjs", preInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_2", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(postedResponse()).toEqual([]);
		expect((await watchRecords()).filter((r) => r.kind === "gap")).not.toEqual([]);
	});

	it("the usage setting switched to estimate between the call's PreToolUse and PostToolUse (the session's pins removed), then back: the hold is still ruled, its response claimed before the estimate, and never posted after", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		await run("pre-tool-use.mjs", preInput("tu_1", named));
		await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
		// A session's settings are pinned at its first hook; its pins removed, the next hook pins
		// the setting then current.
		repin();
		const post = await run("post-tool-use.mjs", postInput("tu_1", named), {
			UT_CC_USAGE: "estimate",
		});
		expect(post.stderr).toContain("claimed for this estimate");
		expect(settles().filter((s) => s.body.transferId === holdOf(0))).toMatchObject([
			{ body: { usageSource: "estimated" } },
		]);
		// Back to reading transcripts: the next call's read and the agent's end post nothing twice.
		repin();
		await run("pre-tool-use.mjs", preInput("tu_2", named));
		await run("post-tool-use.mjs", postInput("tu_2", named));
		await run("subagent-stop.mjs", { ...stopInput(), ...named });
		expect(postedResponse()).toEqual([]);
	});

	describe("a claim on the call's response that exists already is ruled by WHOSE it is", () => {
		const named = { agent_id: "g1", agent_type: "general-purpose" };
		/**
		 * The hold awaits, its response is in the transcript, and `holder` claimed it first; then
		 * `before` sets up the agent's state, and the call's PostToolUse runs.
		 */
		async function claimedBy(holder: string, before?: () => Promise<void>) {
			await startServer(okResponder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
			const digest = createHash("sha256").update("msg_g").digest("hex");
			const dir = join(stateDir, "transcripts", "claims", digest.slice(0, 2));
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, digest.slice(2)), holder);
			await before?.();
			return run("post-tool-use.mjs", postInput("tu_1", named));
		}
		const gaps = async () => (await watchRecords()).filter((r) => r.kind === "gap");
		/** The agent's cursor, with `fields` over what it holds (or over an empty one). */
		async function cursorWith(fields: Record<string, unknown>) {
			let base: Record<string, unknown> = {
				v: 2,
				byteOffset: 0,
				nextSeq: 0,
				partial: {},
				accounted: [],
				denied: [],
				assigned: {},
				estimateMode: false,
				estimateReason: null,
				lastModel: null,
				unresolved: {},
			};
			try {
				base = JSON.parse(await readFile(cursorPath("g1"), "utf-8"));
			} catch {
				// No cursor yet: the empty one.
			}
			await writeFile(cursorPath("g1"), JSON.stringify({ ...base, ...fields }));
		}
		/** A finished hold of the agent whose settle of the response ended `outcome`, not brought into its cursor yet. */
		const finishedHold = (outcome: string) =>
			writeFile(
				join(stateDir, `${SESSION}__tx_parallel.done`),
				JSON.stringify({
					agentId: "g1",
					transferId: "tx_parallel",
					assignedIds: ["msg_g"],
					outcome,
					usage: "transcript",
				}),
			);

		it("this hold's own, left by a run of it that died before its settle: the call settles at the estimate, and the response is never posted", async () => {
			const post = await claimedBy(`${SESSION}/g1 estimated-call tu_1`);
			expect(post.stderr).toContain("claimed for this estimate");
			expect(settles().filter((s) => s.body.transferId === holdOf(0))).toMatchObject([
				{ body: { usageSource: "estimated" } },
			]);
			expect(givenBack()).toEqual([]);
			await run("subagent-stop.mjs", { ...stopInput(), ...named });
			expect(postedResponse()).toEqual([]);
		});

		it("another call's estimate of the same response: that estimate covers that call only, so this call settles at its own, and the response is never posted", async () => {
			const post = await claimedBy(`${SESSION}/g1 estimated-call tu_0`);
			expect(post.stderr).toContain("claimed for another call's estimate");
			expect(settles().filter((s) => s.body.transferId === holdOf(0))).toMatchObject([
				{ body: { usageSource: "estimated" } },
			]);
			expect(givenBack()).toEqual([]);
			expect(await gaps()).toMatchObject([{ phase: "late-transcript", agent: "g1" }]);
			expect(await readFile(markerOf("g1"), "utf-8")).toBe(
				"a call that waited for its transcript was charged at the estimate",
			);
			await run("subagent-stop.mjs", { ...stopInput(), ...named });
			expect(postedResponse()).toEqual([]);
		});

		it("the agent's own reads, but not accounted in its cursor (a read claims before it posts): not proof of a charge, so a gap names the call", async () => {
			await claimedBy(`${SESSION}/g1`);
			expect(settles()).toEqual([]);
			const found = await gaps();
			expect(found).toMatchObject([
				{ releaseClass: "call-ran", toolUseId: "tu_1", transferId: holdOf(0) },
			]);
			expect(String(found[0]?.reason)).toContain(
				"claimed by the agent's own reads, and no settle of it is confirmed",
			);
		});

		it("the agent's own reads, whose settle the server confirmed (the cursor's posted): charged there, so the hold is given back, with no gap", async () => {
			await claimedBy(`${SESSION}/g1`, () =>
				cursorWith({ accounted: ["msg_g"], posted: ["msg_g"] }),
			);
			expect(settles()).toEqual([]);
			expect(givenBack()).toHaveLength(1);
			expect(await gaps()).toEqual([]);
		});

		it("the agent's own reads, accounted in its cursor with no settle confirmed (a binding whose hook died, written off by a later lock holder): not proof of a charge, so a gap names the call", async () => {
			await claimedBy(`${SESSION}/g1`, () => cursorWith({ accounted: ["msg_g"] }));
			expect(settles()).toEqual([]);
			const found = await gaps();
			expect(found).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
			expect(String(found[0]?.reason)).toContain("no settle of it is confirmed");
		});

		it("the agent's own reads, whose finished hold says the server confirmed the settle, not brought into the cursor yet: the hold is given back, with no gap", async () => {
			await claimedBy(`${SESSION}/g1`, () => finishedHold("settled"));
			expect(settles()).toEqual([]);
			expect(givenBack()).toHaveLength(1);
			expect(await gaps()).toEqual([]);
		});

		it("the agent's own reads, whose finished hold says its settle may have posted (claimed): not proof of a charge, so a gap names the call", async () => {
			await claimedBy(`${SESSION}/g1`, () => finishedHold("claimed"));
			expect(settles()).toEqual([]);
			const found = await gaps();
			expect(found).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
			expect(String(found[0]?.reason)).toContain("no settle of it is confirmed");
		});

		it("a parallel call's read posts the response, and a later hook brings that settle into the cursor before the call's PostToolUse: the cursor's posted names it, and the hold is given back, with no gap", async () => {
			await startServer(okResponder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
			await run("pre-tool-use.mjs", preInput("tu_2", named));
			await run("post-tool-use.mjs", postInput("tu_2", named));
			await run("pre-tool-use.mjs", preInput("tu_3", named));
			const cursor = (await readCursor("g1")) as unknown as { posted?: string[] };
			expect(cursor.posted).toContain("msg_g");
			await run("post-tool-use.mjs", postInput("tu_1", named));
			expect(postedResponse()).toHaveLength(1);
			expect(givenBack().filter((r) => r.body.transferId === holdOf(0))).toHaveLength(1);
			expect(await gaps()).toEqual([]);
		});

		it("the same finished hold, brought into the cursor by a later hook before the call's PostToolUse: still not proof of a charge, so a gap names the call", async () => {
			await claimedBy(`${SESSION}/g1`, async () => {
				await finishedHold("claimed");
				await run("pre-tool-use.mjs", preInput("tu_3", named));
			});
			const cursor = (await readCursor("g1")) as unknown as { posted?: string[] };
			expect(cursor.posted ?? []).not.toContain("msg_g");
			expect(settles().filter((s) => s.body.transferId === holdOf(0))).toEqual([]);
			const found = await gaps();
			expect(found.filter((r) => r.toolUseId === "tu_1")).toMatchObject([
				{ releaseClass: "call-ran" },
			]);
		});

		it("a parallel call's window whose key the server says is charged already (already_settled) holds the response: posted names it, and the hold is given back, with no gap", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			server.charged.add(keyOf("g1", ["msg_g"]));
			await startServer(server.responder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1", named));
			await writeSubagent("g1", "general-purpose", issued("msg_g", "tu_1", u(1200, 300), "g1"));
			await run("pre-tool-use.mjs", preInput("tu_2", named));
			expect(authorizes().map((a) => a.status)).toEqual([200, 409, 200]);
			const cursor = (await readCursor("g1")) as unknown as { posted?: string[] };
			expect(cursor.posted).toContain("msg_g");
			await run("post-tool-use.mjs", postInput("tu_1", named));
			expect(postedResponse()).toEqual([]);
			expect(givenBack().filter((r) => r.body.transferId === holdOf(0))).toHaveLength(1);
			expect(await gaps()).toEqual([]);
		});

		it("another agent's reads, whose state is not read under this lock: a gap names the call", async () => {
			await claimedBy(`${SESSION}/f9`);
			expect(settles()).toEqual([]);
			const found = await gaps();
			expect(found).toMatchObject([{ releaseClass: "call-ran", toolUseId: "tu_1" }]);
			expect(String(found[0]?.reason)).toContain("claimed by another agent's reads");
		});
	});

	it("a session-wide Stop does not lend the parent's agent_type to a subagent: a fork with no meta file still inherits", async () => {
		await startServer(okResponder);
		await stuckSibling();
		await writeMain([]);
		await writeSubagent("f1", null, responseEntries("msg_f", SONNET, u(1200, 300), sub("f1")));
		// The parent's own input names a type (a session started as a named agent).
		await run("stop.mjs", { ...stopInput(), agent_type: "general-purpose" });
		expect(settles().filter((s) => s.body.usageSource === "provider")).toEqual([]);
		expect(await readFile(markerOf("f1"), "utf-8")).toContain(
			"a0 of this session settles at the estimate",
		);
	});

	it("the parent's missing transcript still sticks at once: only a subagent's waits", async () => {
		await startServer(okResponder);
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.stderr).toContain("ESTIMATE");
		expect(await readFile(markerOf("main"), "utf-8")).toBe("transcript unreadable (ENOENT)");
	});

	it("a subagent id with no stated type and no transcript writes ONE probe record: its hook and tool, never content", async () => {
		await startServer(okResponder);
		await writeMain([]);
		const phantom = { agent_id: "p1", tool_input: { command: "echo planted-content-7f3a" } };
		await run("pre-tool-use.mjs", preInput("tu_1", phantom));
		await run("pre-tool-use.mjs", preInput("tu_2", phantom));
		await run("pre-tool-use.mjs", preInput("tu_3", { ...phantom, tool_name: "Read" }));
		const records = await noTranscriptRecords();
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			kind: "no-transcript-agent",
			session: SESSION,
			agent: "p1",
			hook: "PreToolUse",
			tool: "Bash",
			started: null,
		});
		expect(JSON.stringify(await watchRecords())).not.toContain("planted-content-7f3a");
		// A probe is never a gap: the gap figure counts `gap` records alone.
		expect((await watchRecords()).filter((r) => r.kind === "gap")).toEqual([]);
	});

	it("the probe is written in a session with a sticky sibling too, where such an agent inherits the estimate", async () => {
		await startServer(okResponder);
		await stuckSibling();
		await writeMain([]);
		await run("pre-tool-use.mjs", preInput("tu_1", { agent_id: "p1" }));
		await run("pre-tool-use.mjs", preInput("tu_2", { agent_id: "p1" }));
		expect(await noTranscriptRecords()).toMatchObject([{ agent: "p1", hook: "PreToolUse" }]);
		// Control: a subagent of no stated type whose transcript exists is not one.
		await writeSubagent("x1", null, responseEntries("msg_x", SONNET, u(1, 1), sub("x1")));
		await run("pre-tool-use.mjs", preInput("tu_3", { agent_id: "x1" }));
		expect(await noTranscriptRecords()).toHaveLength(1);
	});
});

describe("against a REAL usertrust-server — cache tokens priced separately, never double-counted", () => {
	it("the receipts' four-tier usage is exactly the transcript's, and the cost reconciles", async () => {
		const KEY = "ut_plugin_transcript_key";
		const serverState = await mkdtemp(join(tmpdir(), "utcc-tx-srv-"));
		const real = setReal(
			createUsertrustServer({
				config: {
					host: "127.0.0.1",
					port: 0,
					stateDir: serverState,
					enforcement: "enforce",
					pendingTtlMs: 240_000,
					dryRun: true,
					tenants: [{ id: "t", keyHash: hashKey(KEY), budget: 10_000_000 }],
				},
			}),
		);
		const { port: realPort } = await real.listen();
		// What THIS server honours decides what the plugin sends: today's server
		// publishes `principal` (#227) and no `idempotency-key`, so settles take the
		// at-most-once path.
		const health = (await (await fetch(`http://127.0.0.1:${realPort}/v1/health`)).json()) as {
			capabilities?: string[];
		};
		expect(health.capabilities).toContain("principal");
		// And since #231 it sizes a hold per cache tier, and says so.
		expect(health.capabilities).toContain("authorize-cache-tiers");
		await startServer({ forwardTo: `http://127.0.0.1:${realPort}`, key: KEY });
		// Two responses before the tool call: the hold carries them.
		await writeMain([
			...responseEntries("msg_a", SONNET, u(120, 800, 40_000, 2_000)),
			...responseEntries("msg_b", SONNET, u(30, 200, 42_000, 0)),
		]);
		expect((await run("pre-tool-use.mjs", preInput("tu_1"))).code).toBe(0);
		expect((await run("post-tool-use.mjs", postInput("tu_1"))).code).toBe(0);
		// The final answer: posted by Stop's remainder.
		await appendMain(responseEntries("msg_c", SONNET, u(5, 60, 44_000, 1_000)));
		expect((await run("stop.mjs", stopInput())).code).toBe(0);
		expect(aborts()).toHaveLength(0);
		const receipts = settles().map((s) => {
			expect(s.status).toBe(200);
			return s.response as {
				cost: number;
				postedCost?: number;
				usageSource: string;
				usage: Record<string, number>;
				pricing: { appliedRates: Record<string, number> };
			};
		});
		// No key is sent: this server claims no `idempotency-key`. The principal is
		// sent on every authorize, and the server records it on the call's AUDIT
		// records (not in the settle response).
		const principal = { id: "main", type: "main", origin: `claude-code:${SESSION}` };
		for (const a of authorizes()) {
			expect(a.status).toBe(200);
			expect(a.body).not.toHaveProperty("idempotencyKey");
			expect(a.body.principal).toEqual(principal);
		}
		await real.close();
		setReal(undefined);
		const calls = readLedgerEvents(join(serverState, "t", ".usertrust")).filter(
			(e) => e.kind === "llm_call",
		);
		expect(calls).toHaveLength(2);
		for (const call of calls) expect(call.data).toMatchObject({ principal });
		// What the server held for the window: each cache tier at its own rate, as the
		// window's authorize gave them apart — never under the window's real cost.
		expect(authorizes()[0]?.body).toMatchObject({
			estimatedInputTokens: 150 + TOOL_INPUT_ESTIMATE,
			estimatedCacheReadTokens: 82_000,
			estimatedCacheWriteTokens: 2_000,
			maxOutputTokens: 1000 + TOOL_OUTPUT_HOLD,
		});
		const rates = getModelRates(SONNET);
		// The server cannot see the transcript's cache TTLs before the call, so it holds the
		// window's input leg AND its stated cache writes at the dearest write rate: the
		// 1-hour 60/1k (2x input), written out by hand, not the 37.5 5-minute rate.
		const holdRates = {
			...rates,
			inputPer1k: Math.max(rates.inputPer1k, effectiveCacheWriteRate(rates), 60),
			cacheWritePer1k: 60,
		};
		const hold = costFromRates(
			holdRates,
			150 + TOOL_INPUT_ESTIMATE,
			1000 + TOOL_OUTPUT_HOLD,
			82_000,
			2_000,
		);
		const windowAuth = authorizes()[0]?.response as { estimatedCost?: number } | undefined;
		expect(windowAuth?.estimatedCost).toBe(hold);
		// The window's own part of it, less the tool call's estimate: 525 (150 x 60 + 82,000 x 3
		// + 2,000 x 60 + 1,000 x 150, per 1k), against a real cost of 476 (the 5-minute rate).
		expect(costFromRates(holdRates, 150, 1000, 82_000, 2_000)).toBe(525);
		expect(receipts[0]?.cost).toBe(476);
		const expected = [
			{ inputTokens: 150, outputTokens: 1000, cacheReadTokens: 82_000, cacheWriteTokens: 2_000 },
			{ inputTokens: 5, outputTokens: 60, cacheReadTokens: 44_000, cacheWriteTokens: 1_000 },
		];
		expect(receipts).toHaveLength(2);
		receipts.forEach((receipt, i) => {
			const want = expected[i] as Record<string, number>;
			expect(receipt.usageSource).toBe("provider");
			expect(receipt.usage).toMatchObject(want);
			const r = receipt.pricing.appliedRates as {
				inputPer1k: number;
				outputPer1k: number;
				cacheReadPer1k: number;
				cacheWritePer1k: number;
			};
			// Each tier at its own rate. Folding cache into input (the double count)
			// would price every cache token at inputPer1k instead.
			const cost = Math.max(
				1,
				Math.ceil(
					((want.inputTokens ?? 0) * r.inputPer1k +
						(want.outputTokens ?? 0) * r.outputPer1k +
						(want.cacheReadTokens ?? 0) * r.cacheReadPer1k +
						(want.cacheWriteTokens ?? 0) * r.cacheWritePer1k) /
						1000,
				),
			);
			expect(receipt.cost).toBe(cost);
			expect(r.cacheReadPer1k).toBeLessThan(r.inputPer1k);
			// The hold was large enough: the full cost was posted, no shortfall cap.
			expect(receipt.postedCost ?? receipt.cost).toBe(receipt.cost);
		});
	});
});

describe("a tool call whose PreToolUse fires again (a resumed defer) never reuses its hold, and never keeps two", () => {
	// Claude Code fires PreToolUse again for the SAME tool call when a deferred call
	// resumes (hooks reference, "Defer a tool call for later"). 1.4.0 reserved a second
	// hold and overwrote the first's record: the first hold was stranded until the
	// server's TTL, and in transcript mode its window was written off, never charged.
	// Now every re-fire ends the call's earlier hold first (`retire`), then reserves
	// afresh, so the budget is checked at every resume: a hold is never reused.
	const endInput = () => ({ ...stopInput(), hook_event_name: "SessionEnd", reason: "other" });
	const SESSION_END_BUDGET = { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "" };
	const notFound = { status: 404, json: { error: "not_found", reason: "unknown transferId" } };
	const LOSE_CLAIM = join(import.meta.dirname, "helpers", "lose-claim.mjs");
	const LOSE_RECONCILE = join(import.meta.dirname, "helpers", "lose-reconcile.mjs");
	const PAUSE_AT = join(import.meta.dirname, "helpers", "pause-at.mjs");

	/**
	 * A server that holds what it authorizes, forgets what `expire` names, logs
	 * charges, and refuses every authorize after `refuse` (a budget 402). Each answer
	 * states a fresh 300 s life (`expiresInMs`, `hold-expiry`). The plugin never reuses a
	 * hold however much life one has left; it records only when that life ends, and
	 * sends no settle past it (hold-expiry.test.ts).
	 */
	function holdingServer() {
		const pending = new Set<string>();
		const charges: Array<{ transferId: string; inputTokens: unknown; outputTokens: unknown }> = [];
		let refusing = false;
		const responder: Responder = (path, body) => {
			if (path === "/v1/authorize") {
				if (refusing) {
					return { status: 402, json: { error: "budget_exceeded", reason: "need 9, have 1" } };
				}
				setNextTransfer(nextTransfer + 1);
				pending.add(`tx_${nextTransfer}`);
				return {
					status: 200,
					json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1, expiresInMs: 300_000 },
				};
			}
			const id = String(body.transferId);
			if (!pending.delete(id)) return notFound;
			if (path === "/v1/settle") {
				charges.push({
					transferId: id,
					inputTokens: body.inputTokens,
					outputTokens: body.outputTokens,
				});
				return { status: 200, json: { settled: true, transferId: id } };
			}
			return { status: 200, json: { released: true, aborted: true } };
		};
		return {
			responder,
			charges,
			expire: (id: string) => pending.delete(id),
			refuse: () => {
				refusing = true;
			},
		};
	}

	/** The first hold's files: each hold of the call has its own (by transfer). */
	const RECORD = holdFile("tu_1", "tx_1");
	const SETTLING = holdFile("tu_1", "tx_1", "settling");
	/** An estimate hold claimed only to be ENDED (a resumed call's earlier hold) is `.releasing`. */
	const RELEASING = holdFile("tu_1", "tx_1", "releasing");
	/** The call's one pending record as written, whichever hold it is. */
	async function record(): Promise<Record<string, unknown>> {
		const pending = (await holdStateFiles()).filter((name) => name.endsWith(".json"));
		expect(pending).toHaveLength(1);
		return JSON.parse(await readFile(join(stateDir, pending[0] ?? ""), "utf-8")) as Record<
			string,
			unknown
		>;
	}
	/** Requests about tx_1 after its authorize: a settle, a release or an abort. */
	const aboutTx1 = () => requests.filter((r) => r.body.transferId === "tx_1");
	/** The gap records in watch.jsonl. */
	async function gaps(): Promise<Array<{ kind: string; reason: string }>> {
		return (await readFile(join(stateDir, "watch.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { kind: string; reason: string });
	}

	describe("estimate mode", () => {
		const env = { UT_CC_USAGE: "estimate" };
		const enforce = { ...env, UT_CC_MODE: "enforce" };

		it("an immediate re-fire ends the first hold, then reserves afresh: one authorize per fire, and the fresh hold settled once", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(authorizes()).toHaveLength(1);
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(again.code).toBe(0);
			expect(again.stdout).toBe("");
			expect(again.stderr).toContain("this tool call's earlier hold tx_1 is ended");
			expect(again.stderr).toContain("reserved tx_2");
			expect(authorizes()).toHaveLength(2);
			// No release on this server, so nothing is sent about the first hold: its record
			// is dropped, and the hold is left to the server's sweep. It is never aborted.
			expect(aboutTx1()).toEqual([]);
			expect((await record()).transferId).toBe("tx_2");
			await run("post-tool-use.mjs", postInput("tu_1"), env);
			await run("stop.mjs", stopInput(), env);
			expect(server.charges).toEqual([
				{ transferId: "tx_2", inputTokens: TOOL_INPUT_ESTIMATE, outputTokens: 3 },
			]);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("on a server with release, the first hold is RELEASED before the second is asked for, and never aborted", async () => {
			setCapabilities(["release"]);
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(requests.map((r) => [r.path, r.body.transferId ?? transferOf(r)])).toEqual([
				["/v1/authorize", "tx_1"],
				["/v1/release", "tx_1"],
				["/v1/authorize", "tx_2"],
			]);
			expect(aborts()).toEqual([]);
		});

		it("enforce mode: a budget refusal (402) at the resume DENIES the call", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), enforce);
			server.refuse();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), enforce);
			expect(again.code).toBe(0);
			const decision = JSON.parse(again.stdout).hookSpecificOutput;
			expect(decision.permissionDecision).toBe("deny");
			expect(decision.permissionDecisionReason).toContain("budget_exceeded");
			expect(authorizes()).toHaveLength(2);
			expect(aboutTx1()).toEqual([]);
			expect(await holdStateFiles()).toEqual([]);
		});

		it.each<[string, number]>([
			["just now", 0],
			["in the future (the clock was set back an hour)", -3_600_000],
			["an hour ago (the clock was set forward)", 3_600_000],
		])(
			"a record a reuse-era plugin wrote, reserved %s with a 300 s life, is still ended: no clock and no stated life is read",
			async (_, ago) => {
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				await writeFile(
					join(stateDir, RECORD),
					JSON.stringify({
						...(await record()),
						reservedAt: Date.now() - ago,
						expiresInMs: 300_000,
					}),
				);
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(again.stderr).toContain("this tool call's earlier hold tx_1 is ended");
				expect(authorizes()).toHaveLength(2);
			},
		);

		it("control: SessionEnd at the deferred exit ends the first hold, and the resume reserves its own", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			await run("session-end.mjs", endInput(), { ...env, ...SESSION_END_BUDGET });
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			await run("post-tool-use.mjs", postInput("tu_1"), env);
			await run("stop.mjs", stopInput(), env);
			expect(authorizes()).toHaveLength(2);
			expect(requests.filter((r) => r.body.transferId === "tx_1").map((r) => r.path)).toEqual([
				expect.stringMatching(/^\/v1\/(release|abort)$/),
			]);
			expect(server.charges.map((c) => c.transferId)).toEqual(["tx_2"]);
			expect(await holdStateFiles()).toEqual([]);
		});
	});

	describe("transcript mode", () => {
		it("providerFigure: absent and null are 0; fractions round UP; refused figures count 0 and are FLAGGED, never a count", async () => {
			const { providerFigure } = (await import(/* @vite-ignore */ TRANSCRIPT_HOOK)) as {
				providerFigure: (v: unknown) => { count: number; refused: boolean; raw: number };
			};
			expect(providerFigure(undefined)).toMatchObject({ count: 0, refused: false });
			expect(providerFigure(null)).toMatchObject({ count: 0, refused: false });
			expect(providerFigure(0)).toMatchObject({ count: 0, refused: false });
			expect(providerFigure(400)).toMatchObject({ count: 400, refused: false });
			expect(providerFigure(400.5)).toMatchObject({ count: 401, refused: false }); // real usage, not a released hold
			expect(providerFigure(100_000_000)).toMatchObject({ count: 100_000_000, refused: false }); // AT the ceiling
			expect(providerFigure(100_000_000.5)).toMatchObject({
				count: 0,
				refused: true,
				raw: 100_000_001,
			});
			expect(providerFigure(1e16)).toMatchObject({
				count: 0,
				refused: true,
				raw: Number.MAX_SAFE_INTEGER,
			});
			for (const bad of [
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				-1,
				"abc",
				"5",
				{},
				[],
				true,
			]) {
				const f = providerFigure(bad);
				expect(f.refused, String(bad)).toBe(true);
				expect(f.count, String(bad)).toBe(0); // the sentinel never enters arithmetic
			}
		});

		it("the ceiling parity: the plugin's per-response ceiling is core's", async () => {
			const { PLAUSIBLE_TOKENS_PER_TIER } = (await import(/* @vite-ignore */ TRANSCRIPT_HOOK)) as {
				PLAUSIBLE_TOKENS_PER_TIER: number;
			};
			const core = await import("../../core/src/ledger/usage.js");
			expect(PLAUSIBLE_TOKENS_PER_TIER).toBe(core.MAX_PLAUSIBLE_TOKENS_PER_TIER);
		});

		it("a response over the ceiling is FLAGGED through the hold: journaled, listed back, settled; the HOLD is ordinary", async () => {
			setCapabilities(["refused"]);
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain([
				...responseEntries("msg_a", SONNET, u(150_000_000, 9)),
				...responseEntries("msg_b", SONNET, u(0, 9)),
			]);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// the authorize hold is sized from COUNTS only: no absurd amount reaches it (no budget denial, no 400)
			expect(Number(authorizes()[0]?.body.estimatedInputTokens)).toBeLessThan(100_000);
			// the pending record carries the flag, not a count
			expect((await record()).refused).toMatchObject({ inputTokens: 150_000_000 });
			expect((await record()).inputTokens).toBe(0);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as {
				inputTokens: number;
				refused?: Record<string, number>;
			};
			expect(body.refused).toMatchObject({ inputTokens: 150_000_000 });
			expect(body.inputTokens).toBe(0); // arithmetic-safe: the refused tier counts 0
		});

		it("1e16 input_tokens in a single response: an ordinary authorize hold, then a flag on the settle", async () => {
			setCapabilities(["refused"]);
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, { ...u(10, 20, 0, 0), input: 1e16 }));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()).toHaveLength(1);
			expect(Number(authorizes()[0]?.body.estimatedInputTokens)).toBeLessThan(100_000);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as {
				refused?: Record<string, number>;
			};
			expect(body.refused?.inputTokens).toBe(Number.MAX_SAFE_INTEGER);
		});

		it("a 1-hour breakdown of 1e16 above the write total is flagged (the clamp cannot hide it)", async () => {
			setCapabilities(["refused"]);
			const server = holdingServer();
			await startServer(server.responder);
			const absurd: Usage = {
				...u(10, 20, 0, 400),
				cacheCreation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e16 },
			};
			await writeMain(responseEntries("msg_a", SONNET, absurd));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as {
				refused?: Record<string, number>;
			};
			expect(body.refused).toHaveProperty("cacheWrite1hTokens");
		});

		it("a bad 5-minute figure counts 0 for the subtraction: the remainder stays at the dearer 1-hour rate, and the call is flagged", async () => {
			setCapabilities(["cache-write-1h", "refused"]);
			const server = holdingServer();
			await startServer(server.responder);
			// 400 written; the breakdown names only a 1-hour part (100) and a 5-minute part that is garbage
			const entries = responseEntries("msg_a", SONNET, {
				...u(10, 20, 0, 400),
				cacheCreation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: "x" as never },
			});
			await writeMain(entries);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as {
				cacheWriteTokens: number;
				cacheWrite1hTokens?: number;
				refused?: Record<string, number>;
			};
			expect(body.refused).toHaveProperty("cacheWriteTokens");
			// the unattributed remainder (400 - 0 - 100 = 300) is counted as 1-hour: 400, never a cheaper-rate split
			expect(body.cacheWrite1hTokens).toBe(400);
		});

		it("a server WITHOUT the refused capability never receives zeroed counts for a refused window: they are withheld (the held estimate settles)", async () => {
			setCapabilities([]); // an older server: it would strip `refused` and price the zeros at the floor
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain([
				...responseEntries("msg_a", SONNET, u(150_000_000, 9)),
				...responseEntries("msg_b", SONNET, u(5, 9)),
			]);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as Record<
				string,
				unknown
			>;
			expect(body).toBeDefined();
			for (const k of [
				"inputTokens",
				"outputTokens",
				"cacheReadTokens",
				"cacheWriteTokens",
				"refused",
			]) {
				expect(body, k).not.toHaveProperty(k);
			}
			expect(body.usageSource).toBe("estimated");
		});

		it("with the capability unknown (the server cannot be asked), a refused window defers instead of settling blind", async () => {
			setCapabilities(null);
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(150_000_000, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(settles().find((x) => x.body.transferId === "tx_1")).toBeUndefined();
			// The decision is taken BEFORE the claim: the hold is still the pending record, never claimed (`.settling`) and
			// never journalled done, and its messages stay unaccounted. A decision after the claim would journal the deferral as
			// done and the usage would be lost for good (the hold then expires uncharged).
			const names = await readdir(stateDir);
			expect(names).toContain(holdFile("tu_1", "tx_1"));
			expect(names.filter((n) => n.endsWith(".settling") || n.endsWith(".done"))).toEqual([]);
			expect((await readCursor()).accounted ?? []).not.toContain("msg_a");
			// A later successful discovery sends them on the next settle.
			setCapabilities(["refused"]);
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body as
				| { refused?: Record<string, number> }
				| undefined;
			expect(body?.refused).toMatchObject({ inputTokens: 150_000_000 });
		});

		it("absent and null tiers are 0 and price normally: nothing is flagged", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 0, 0)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const body = settles().find((x) => x.body.transferId === "tx_1")?.body;
			expect(body).not.toHaveProperty("refused");
			expect(body).toMatchObject({ inputTokens: 10, outputTokens: 20 });
		});

		it("a LEGACY cursor carrying rawMax / rawCacheWrite1hTokens over the ceiling migrates to flags on read", async () => {
			setCapabilities(["refused"]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 0, 0)));
			const legacy = {
				v: 2,
				byteOffset: 0,
				nextSeq: 1,
				partial: {
					msg_a: {
						n: 0,
						model: SONNET,
						synthetic: false,
						complete: true,
						claimed: false,
						inputTokens: 0,
						outputTokens: 20,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						cacheWrite1hTokens: 0,
						rawMax: {
							inputTokens: 150_000_000,
							outputTokens: 0,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
						},
						rawCacheWrite1hTokens: 0,
					},
				},
				accounted: [],
				denied: [],
				assigned: {},
				authorizingAt: {},
				estimateMode: false,
				estimateReason: null,
				lastModel: SONNET,
				unresolved: {},
			};
			await mkdir(join(stateDir, "transcripts"), { recursive: true });
			await writeFile(cursorPath(), JSON.stringify(legacy));
			await run("stop.mjs", stopInput());
			const body = settles()[0]?.body as { refused?: Record<string, number> };
			expect(body.refused).toMatchObject({ inputTokens: 150_000_000 });
		});

		it("no key: an immediate re-fire settles the first hold's window ONCE at its counts, then holds afresh; nothing written off", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			const again = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(again.stderr).toContain("this tool call's earlier hold tx_1 is ended");
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(authorizes()).toHaveLength(2);
			// The fresh hold carries no window: given back or settled at zero, as any empty
			// hold is.
			expect(server.charges.filter((c) => c.inputTokens !== 0)).toEqual([
				{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 },
			]);
			const cursor = await readCursor();
			expect(cursor.accounted).toEqual(["msg_a"]);
			expect(cursor.assigned).toEqual({});
			expect(await holdStateFiles()).toEqual([]);
		});

		it("no key: a re-fire whose settle fails AND whose give-back fails keeps the first hold named: the next fire reserves nothing beside it, and Stop gives it back once, with no class and no second gap", async () => {
			// A job-capable server: a give-back may carry a `releaseClass`, which the server records.
			setCapabilities(["release", "job"]);
			const server = holdingServer();
			let failing = true;
			const giveBack = (r: { path: string; body: Record<string, unknown> }) =>
				(r.path === "/v1/release" || r.path === "/v1/abort") && r.body.transferId === "tx_1";
			await startServer((path, body) => {
				if (failing && body.transferId === "tx_1" && path === "/v1/settle") {
					return { status: 500, json: { error: "internal" } };
				}
				if (
					failing &&
					body.transferId === "tx_1" &&
					(path === "/v1/release" || path === "/v1/abort")
				) {
					return { status: 503, json: { error: "unavailable" } };
				}
				return server.responder(path, body);
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// The re-fire's settle of tx_1 fails, and so does its give-back: tx_1 may still be live.
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(requests.filter(giveBack).map((r) => r.status)).toEqual([503]);
			// Fired again: before the fix nothing named tx_1 any more, and tx_2 was reserved beside it.
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([expect.stringMatching(/\.releasing$/)]);
			// The kept record names its session in its body: the sweep places its gaps by it.
			const [kept] = await holdStateFiles();
			expect(JSON.parse(await readFile(join(stateDir, String(kept)), "utf-8"))).toMatchObject({
				sessionId: SESSION,
				windowJournalled: true,
			});
			// Stop gives tx_1 back, once, and forgets it. Its call ran and its window's outcome is
			// journalled already: the give-back carries NO class (never `unused`, which would claim
			// nothing hides behind it), and Stop writes no second gap about it.
			const tx1Gaps = async () =>
				(await readFile(join(stateDir, "watch.jsonl"), "utf-8").catch(() => ""))
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line) as { kind?: string; transferId?: string })
					.filter((g) => g.kind === "gap" && g.transferId === "tx_1");
			const gapsBefore = (await tx1Gaps()).length;
			failing = false;
			await run("stop.mjs", stopInput());
			expect(requests.filter(giveBack).map((r) => r.status)).toEqual([503, 200]);
			expect(requests.filter(giveBack)[1]?.body).not.toHaveProperty("releaseClass");
			expect(await tx1Gaps()).toHaveLength(gapsBefore);
			expect(await holdStateFiles()).toEqual([]);
			// The call then reserves afresh, and a later Stop never gives tx_1 back again.
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()).toHaveLength(2);
			await run("stop.mjs", stopInput());
			expect(requests.filter(giveBack)).toHaveLength(2);
			// tx_1 was never charged: its window's settle failed unkeyed, so its ids stay claimed.
			expect(server.charges.filter((c) => c.transferId === "tx_1")).toEqual([]);
		});

		it("no key: a hold that may be live is never left unnamed: its settle's claim is removed only once its `.releasing` record is written, and stays its name when that write fails", async () => {
			const server = holdingServer();
			await startServer((path, body) => {
				if (body.transferId === "tx_1" && path === "/v1/settle") {
					return { status: 500, json: { error: "internal" } };
				}
				if (body.transferId === "tx_1" && (path === "/v1/release" || path === "/v1/abort")) {
					return { status: 503, json: { error: "unavailable" } };
				}
				return server.responder(path, body);
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// The `.releasing` record cannot be written: a directory holds its name.
			await mkdir(join(stateDir, RELEASING, "x"), { recursive: true });
			const refire = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(refire.stderr).toContain("its claim is kept instead");
			// The settle's claim is still the hold's name, so the next fire reserves nothing beside it.
			expect(await holdStateFiles()).toContain(SETTLING);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()).toHaveLength(1);
		});

		it("no key: a settle the server REFUSED (400) whose give-back fails and whose `.releasing` record cannot be written drops its claim: its window is carried, and charged, by the next hold", async () => {
			const server = holdingServer();
			await startServer((path, body) => {
				if (body.transferId === "tx_1" && path === "/v1/settle") {
					return { status: 400, json: { error: "invalid settle" } };
				}
				if (body.transferId === "tx_1" && (path === "/v1/release" || path === "/v1/abort")) {
					return { status: 503, json: { error: "unavailable" } };
				}
				return server.responder(path, body);
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await mkdir(join(stateDir, RELEASING, "x"), { recursive: true });
			const refire = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(refire.stderr).toContain("a later call may reserve beside it");
			// Nothing was posted for the refused settle: no claim holds its ids out of new windows.
			expect(await holdStateFiles()).not.toContain(SETTLING);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			expect(authorizes()).toHaveLength(2);
			expect(server.charges.filter((c) => c.inputTokens !== 0)).toEqual([
				{ transferId: "tx_2", inputTokens: 9, outputTokens: 9 },
			]);
		});

		it("no key: an EXPIRED first hold's window is released, and the fresh hold carries it, charged once", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			server.expire("tx_1");
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect((await record()).assignedIds).toEqual(["msg_a"]);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(server.charges.filter((c) => c.inputTokens !== 0)).toEqual([
				{ transferId: "tx_2", inputTokens: 9, outputTokens: 9 },
			]);
			// tx_2 carried the window: Stop had no remainder to authorize.
			expect(authorizes()).toHaveLength(2);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("keyed: an immediate re-fire settles the first hold's window once, under its key", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(authorizes()).toHaveLength(2);
			expect(server.charges).toEqual([
				{ key: keyOf("main", ["msg_a"]), transferId: "tx_1", inputTokens: 5 },
			]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("keyed: a window whose settle fails while its hold stays live is retried at Stop under its key, and the SAME hold is settled again, once by key", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			let failing = true;
			await startServer((path, body) => {
				if (failing && body.transferId === "tx_1" && path === "/v1/settle") {
					return { status: 500, json: { error: "internal" } };
				}
				if (
					failing &&
					body.transferId === "tx_1" &&
					(path === "/v1/release" || path === "/v1/abort")
				) {
					return { status: 503, json: { error: "unavailable" } };
				}
				return server.responder(path, body);
			});
			await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			failing = false;
			await run("stop.mjs", stopInput());
			// The retry's authorize carried the window's key, and the server gave back tx_1: the live
			// hold it holds for that key. Settling it again is the idempotent retry, charged once.
			const forTx1 = authorizes().filter((r) => transferOf(r) === "tx_1");
			expect(forTx1).toHaveLength(2);
			expect(forTx1[1]?.body.idempotencyKey).toBe(forTx1[0]?.body.idempotencyKey);
			expect(settles().map((r) => r.body.transferId)).toEqual(["tx_1", "tx_1"]);
			expect(server.charges).toEqual([
				{ key: keyOf("main", ["msg_a"]), transferId: "tx_1", inputTokens: 5 },
			]);
			expect(secondSettles(requests)).toEqual([]);
		});

		it("keyed: an expired first hold's window is retried under its key at Stop, charged once", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			server.faults.set("tx_1", "404-restarted");
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			const again = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(again.stderr).toContain("hold tx_1 unresolved");
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(server.charges).toEqual([
				{ key: keyOf("main", ["msg_a"]), transferId: "tx_3", inputTokens: 5 },
			]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
		});

		it("enforce mode: the first hold's window is settled once, then the refused resume is DENIED", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			server.refuse();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(server.charges).toEqual([{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 }]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("control: SessionEnd at the deferred exit settles the first hold's window, once", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("session-end.mjs", endInput(), SESSION_END_BUDGET);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			// msg_a is charged once, on tx_1, by SessionEnd. The resume's own hold, tx_2,
			// carries no window and is given back or settled at zero, as any empty hold is.
			expect(server.charges.filter((c) => c.inputTokens !== 0)).toEqual([
				{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 },
			]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(await holdStateFiles()).toEqual([]);
		});
	});

	describe("a resume under ANOTHER server or key: the earlier hold is never touched through the new one", () => {
		// Each record carries the server's URL and a hash of the key that made it. Under
		// another server or key, a settle of the old hold at the new server would answer
		// 404, and the unkeyed path would hand the old window to the fresh hold: the new
		// tenant would pay for the old one's usage. So the record is dropped, nothing about
		// the old hold is sent to the new server, and a window it carried goes unrecorded.
		// A session's settings are pinned, so its server or key changes only when the pin
		// is made again (`repin`): deleted by hand, or swept and the session resumed.
		const env = { UT_CC_USAGE: "estimate" };
		let other: Awaited<ReturnType<typeof otherServer>> | undefined;
		afterEach(() => {
			other?.close();
			other = undefined;
		});

		/** A second server, another tenant: records what it is sent, and advertises `capabilities`. */
		async function otherServer(capabilities: string[]) {
			const seen: Array<{
				method: string;
				path: string;
				auth: string;
				body: Record<string, unknown>;
			}> = [];
			const server = createServer((req, res) => {
				let raw = "";
				req.on("data", (chunk) => {
					raw += chunk;
				});
				req.on("end", () => {
					const path = req.url ?? "";
					seen.push({
						method: req.method ?? "",
						path,
						auth: req.headers.authorization ?? "",
						body: JSON.parse(raw || "{}") as Record<string, unknown>,
					});
					const json =
						path === "/v1/health"
							? { status: "ok", capabilities }
							: path === "/v1/authorize"
								? { transferId: "tx_other", estimatedCost: 1 }
								: path === "/v1/settle"
									? { settled: true }
									: { released: true };
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(json));
				});
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
			const address = server.address();
			const otherPort = typeof address === "object" && address !== null ? address.port : 0;
			return {
				env: { UT_SERVER_URL: `http://127.0.0.1:${otherPort}`, UT_SERVER_KEY: "k2" },
				posts: () => seen.filter((r) => r.method === "POST").map((r) => `${r.path} ${r.auth}`),
				aboutTx1: () => seen.filter((r) => r.body.transferId === "tx_1"),
				close: () => {
					server.closeAllConnections();
					server.close();
				},
			};
		}

		it("estimate: another server and key, with release, gets only the fresh authorize, never a word about the old hold", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			other = await otherServer(["release"]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { ...env, ...other.env });
			expect(again.stderr).toContain("hold tx_1 was made under another server or key");
			expect(again.stderr).toContain("reserved tx_other");
			expect(other.posts()).toEqual(["/v1/authorize Bearer k2"]);
			expect(other.aboutTx1()).toEqual([]);
			// The first server is not told either, and the record now names the new hold and
			// its tenant.
			expect(authorizes()).toHaveLength(1);
			const fresh = await record();
			expect(fresh.transferId).toBe("tx_other");
			expect(fresh.serverUrl).toBe(other.env.UT_SERVER_URL);
			expect(fresh.keyHash).toBe(createHash("sha256").update("k2").digest("hex").slice(0, 16));
		});

		it("transcript: the old hold's window is NOT carried into the new tenant's hold; it goes unrecorded", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			other = await otherServer([]);
			repin();
			await run("pre-tool-use.mjs", preInput("tu_1"), other.env);
			expect(other.aboutTx1()).toEqual([]);
			expect(other.posts()).toEqual(["/v1/authorize Bearer k2"]);
			const fresh = await record();
			expect(fresh.transferId).toBe("tx_other");
			expect(fresh.assignedIds).toEqual([]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(server.charges).toEqual([]);
		});

		it("the same server under another key, with release: nothing about the old hold is sent", async () => {
			setCapabilities(["release"]);
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			repin();
			await run("pre-tool-use.mjs", preInput("tu_1"), { ...env, UT_SERVER_KEY: "k2" });
			expect(aboutTx1()).toEqual([]);
			expect(authorizes()).toHaveLength(2);
		});

		it("a record without a binding (written before the plugin kept one) is treated as another tenant's", async () => {
			setCapabilities(["release"]);
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			const { serverUrl: _url, keyHash: _hash, ...legacy } = await record();
			await writeFile(join(stateDir, RECORD), JSON.stringify(legacy));
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(again.stderr).toContain("hold tx_1 was made under another server or key");
			expect(aboutTx1()).toEqual([]);
			expect(authorizes()).toHaveLength(2);
		});

		it("a LOST claim under another server: the call reserves nothing there, and enforce denies", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			other = await otherServer([]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
				...env,
				...other.env,
				UT_CC_MODE: "enforce",
				NODE_OPTIONS: `--import=${LOSE_CLAIM}`,
			});
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(other.posts()).toEqual([]);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});

		/** The call's record, as a settle cut off before any answer leaves it: `.settling`. */
		async function cutOff({ stale }: { stale: boolean }) {
			await rename(join(stateDir, RECORD), join(stateDir, SETTLING));
			if (stale) {
				const then = new Date(Date.now() - 11 * 60_000);
				await utimes(join(stateDir, SETTLING), then, then);
			}
		}

		it("a STALE `.settling` made under another server and key never reaches this tenant's journal: nothing about it is sent, its keyed window is never parked for a retry here, and goes unrecorded", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			const before = await record();
			expect(before).toHaveProperty("idempotencyKey");
			await cutOff({ stale: true });
			other = await otherServer([...ALL_CAPABILITIES]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), other.env);
			expect(again.stderr).toContain("hold tx_1 was made under another server or key");
			expect(again.stderr).toContain("reserved tx_other");
			expect(other.aboutTx1()).toEqual([]);
			expect(other.posts()).toEqual(["/v1/authorize Bearer k2"]);
			// mutant: abandoned with no gap. Its settle went out unanswered: the call ran, and
			// its charge is unconfirmed, so the gap is written before the record goes.
			expect(again.stderr).toContain("goes unrecorded (recorded as a gap)");
			// It stands for its window, dated by the one rule (lib.mjs `windowStart`): no job label
			// (no job log here), so no start, a gap of every job, never its call's time.
			expect(before.job).toBeUndefined();
			expect(await gaps()).toMatchObject([
				{ kind: "gap", releaseClass: "call-ran", started: null },
			]);
			// Abandoned through its own name; the fresh hold carries no window of the old one.
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_other")]);
			expect((await record()).assignedIds).toEqual([]);
			const cursor = (await readCursor()) as unknown as {
				accounted: string[];
				unresolved: Record<string, unknown>;
			};
			expect(cursor.accounted).toEqual(["msg_a"]);
			expect(cursor.unresolved).toEqual({});
			// A Stop under the new tenant retries nothing of the old one's.
			await run("stop.mjs", stopInput(), other.env);
			expect(other.posts().filter((post) => !post.startsWith("/v1/release"))).toEqual([
				"/v1/authorize Bearer k2",
			]);
			expect(server.charges).toEqual([]);
		});

		it("a STALE `.releasing` claim made under another server or key is abandoned with no gap: its call never ran", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			// Claimed only to be ENDED, as a deferred call's earlier hold is, and left stale.
			await rename(join(stateDir, RECORD), join(stateDir, RELEASING));
			const then = new Date(Date.now() - 11 * 60_000);
			await utimes(join(stateDir, RELEASING), then, then);
			other = await otherServer([]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { ...env, ...other.env });
			expect(again.stderr).toContain("hold tx_1 was made under another server or key");
			expect(again.stderr).toContain("reserved tx_other");
			expect(other.aboutTx1()).toEqual([]);
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_other")]);
			// mutant: a call-ran gap for a call that never ran
			const watch = await readFile(join(stateDir, "watch.jsonl"), "utf-8").catch(() => "");
			expect(watch).toBe("");
		});

		it("a FRESH `.settling` made under another server or key is refused: its settle may be in flight, and nothing about it is sent", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			await cutOff({ stale: false });
			other = await otherServer([]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
				...env,
				...other.env,
				UT_CC_MODE: "enforce",
			});
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(other.posts()).toEqual([]);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});

		it("a STALE `.settling` made under another server or key that another hook abandons first: this call reserves nothing", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			await cutOff({ stale: true });
			other = await otherServer([]);
			repin();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
				...env,
				...other.env,
				UT_CC_MODE: "enforce",
				NODE_OPTIONS: `--import=${LOSE_CLAIM}`,
			});
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(again.stderr).not.toContain("goes unrecorded");
			expect(other.posts()).toEqual([]);
		});
	});

	describe("a first hold another hook ends, or that cannot be ended: no fresh hold beside it", () => {
		it.each<[string, Record<string, string>, boolean]>([
			["estimate, enforce", { UT_CC_USAGE: "estimate", UT_CC_MODE: "enforce" }, false],
			["estimate, watch", { UT_CC_USAGE: "estimate" }, false],
			["transcript, enforce", { UT_CC_MODE: "enforce" }, true],
		])(
			"a LOST claim (%s): another hook claimed the first hold first, so the call reserves nothing",
			async (_, env, transcript) => {
				const server = holdingServer();
				await startServer(server.responder);
				if (transcript) await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
					...env,
					NODE_OPTIONS: `--import=${LOSE_CLAIM}`,
				});
				expect(again.code).toBe(0);
				// Nothing claims this hook ended the hold: another hook did.
				expect(again.stderr).not.toContain("is ended");
				const why = "another hook is ending this tool call's earlier hold tx_1";
				if (env.UT_CC_MODE === "enforce") {
					const decision = JSON.parse(again.stdout).hookSpecificOutput;
					expect(decision.permissionDecision).toBe("deny");
					expect(decision.permissionDecisionReason).toContain(why);
				} else {
					expect(again.stdout).toBe("");
					expect((await gaps())[0]?.reason).toContain(why);
				}
				expect(authorizes()).toHaveLength(1);
				// The record is the other hook's claim; nothing was written beside it.
				expect(await holdStateFiles()).toEqual([transcript ? SETTLING : RELEASING]);
			},
		);

		it.each<[string, Record<string, string>, string | null]>([
			["estimate", { UT_CC_USAGE: "estimate" }, null],
			// The settle's claim fails (`deferred`): refused as a hold that could not be
			// ended, before any settle of it is attempted.
			["transcript", {}, "could not be ended"],
		])(
			"%s mode: a first hold that cannot be ended stops the fresh reserve, and enforce fails closed",
			async (_, usage, reason) => {
				const server = holdingServer();
				await startServer(server.responder);
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				// An enforce session from its first hook: a session's mode is pinned.
				const enforce = { ...usage, UT_CC_MODE: "enforce" };
				await run("pre-tool-use.mjs", preInput("tu_1"), enforce);
				// A directory where the claim renames the record to: it cannot be claimed.
				await mkdir(join(stateDir, usage.UT_CC_USAGE === "estimate" ? RELEASING : SETTLING));
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), enforce);
				expect(again.code).toBe(2);
				expect(again.stderr).toContain("authorization failed closed");
				if (reason !== null) expect(again.stderr).toContain(reason);
				expect(authorizes()).toHaveLength(1);
				expect(server.charges).toEqual([]);
				// tx_1's record is kept, never overwritten by a fresh hold's.
				expect((await readdir(stateDir)).filter((n) => n.endsWith(".json"))).toEqual([RECORD]);
			},
		);
	});

	describe("a `.settling` record of the same call: the call is refused until that settle resolves", () => {
		/** The call's pending record, renamed as a settling hook's claim leaves it. */
		async function claimed() {
			await rename(join(stateDir, RECORD), join(stateDir, SETTLING));
		}
		/** The claim, aged past the journal's staleness rule (`STALE_SETTLING_MS`, 10 min). */
		async function stale() {
			const then = new Date(Date.now() - 11 * 60_000);
			await utimes(join(stateDir, SETTLING), then, then);
		}

		it("watch mode: no second hold, and the gap is recorded", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_USAGE: "estimate" });
			await claimed();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_USAGE: "estimate" });
			expect(again.code).toBe(0);
			expect(again.stdout).toBe("");
			expect(again.stderr).toContain("this call is not metered");
			expect(again.stderr).toContain("tx_1 has a settle that is not resolved yet");
			expect(again.stderr).toContain("recorded as a gap");
			const recorded = await gaps();
			expect(recorded.map((g) => g.kind)).toEqual(["gap"]);
			expect(recorded[0]?.reason).toContain("tx_1 has a settle that is not resolved yet");
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});

		it.each<[string, Record<string, string>]>([
			["enforce mode", { UT_CC_USAGE: "estimate", UT_CC_MODE: "enforce" }],
			[
				"enforce mode with UT_FAIL_OPEN=1 (not an outage)",
				{ UT_CC_USAGE: "estimate", UT_CC_MODE: "enforce", UT_FAIL_OPEN: "1" },
			],
		])(
			"an estimate hold's `.settling` (its settle attempted, or a retire cut off before its unlink): %s DENIES the resume",
			async (_, env) => {
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				await claimed();
				await stale(); // Even stale: the journal cannot decide a record without a window.
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(again.code).toBe(0);
				const decision = JSON.parse(again.stdout).hookSpecificOutput;
				expect(decision.permissionDecision).toBe("deny");
				expect(decision.permissionDecisionReason).toContain(
					"tx_1 has a settle that is not resolved yet",
				);
				expect(authorizes()).toHaveLength(1);
				expect(await holdStateFiles()).toEqual([SETTLING]);
			},
		);

		it("a FRESH transcript `.settling` (its settle may be in flight): enforce DENIES, and the journal leaves it alone", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await claimed();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([SETTLING]);
			expect((await readCursor()).accounted).toEqual([]);
		});

		it("a STALE transcript `.settling`, no key: the journal decides it first (its ids accounted, at most once), then the resume reserves afresh, and a 402 DENIES it", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await claimed();
			await stale();
			server.refuse();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(authorizes()).toHaveLength(2);
			expect(await holdStateFiles()).toEqual([]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(server.charges).toEqual([]);
		});

		it("a STALE transcript `.settling`: the fresh hold's window leaves the old ids out, and carries only what is new", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await claimed();
			await stale();
			await appendMain(responseEntries("msg_b", SONNET, u(4, 4)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
			const fresh = await record();
			expect(fresh.transferId).toBe("tx_2");
			expect(fresh.assignedIds).toEqual(["msg_b"]);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			// msg_a was accounted by the journal and is never posted; msg_b is charged once.
			expect(server.charges).toEqual([{ transferId: "tx_2", inputTokens: 4, outputTokens: 4 }]);
		});

		it("a STALE transcript `.settling`, keyed: parked for a retry under its key, and charged once at Stop", async () => {
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await claimed();
			await stale();
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(server.charges).toEqual([
				{ key: keyOf("main", ["msg_a"]), transferId: "tx_1", inputTokens: 5 },
			]);
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
		});

		it("two hooks resumed together over one STALE record: only the one whose reconcile removed it may reserve; this one is refused", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await claimed();
			await stale();
			// The other hook's reconcile removes the record just before this hook's own runs:
			// the record is gone, but this hook did not decide it.
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
				UT_CC_MODE: "enforce",
				NODE_OPTIONS: `--import=${LOSE_RECONCILE}`,
				UT_CC_TAKEN: join(stateDir, SETTLING),
			});
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("a STALE transcript `.settling` with no window (a retire cut off before its unlink) is decided too, and the resume reserves afresh", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			const first = await record();
			expect(first.usage).toBe("transcript");
			expect(first.assignedIds).toEqual([]);
			await claimed();
			await stale();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			expect(again.stdout).toBe("");
			expect(again.stderr).toContain("reserved tx_2");
			expect(authorizes()).toHaveLength(2);
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
		});

		it("control: a FRESH transcript `.settling` with no window is refused: a retire may still be ending it", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain([]);
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await claimed();
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});

		it("a STALE transcript `.settling` the journal cannot reach (its lock is held): no fresh hold beside it, and enforce DENIES", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await claimed();
			await stale();
			const lock = `${cursorPath()}.lock`;
			await mkdir(lock);
			await writeFile(join(lock, "owner"), "another-hook");
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
			await rm(lock, { recursive: true });
			expect(JSON.parse(again.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
			expect(authorizes()).toHaveLength(1);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});
	});

	describe("each hold has its own files (by transfer): a hook acting on an earlier listing never touches a later hold's", () => {
		/** Every paused hook's resume: each is resumed after its test, even a failed one. */
		const resumes: Array<() => Promise<unknown>> = [];
		afterEach(async () => {
			for (const resume of resumes.splice(0)) await resume();
		});

		/**
		 * Start `hook` and let it run until it is about to claim (`claim`), delete
		 * (`clear`) or publish (`publish`) its first hold record; it waits there until
		 * `resume` (tests/helpers/pause-at.mjs).
		 */
		async function pausedAt(
			hook: string,
			input: Record<string, unknown>,
			at: "claim" | "clear" | "publish",
			env: Record<string, string> = {},
		) {
			const flags = await mkdtemp(join(tmpdir(), "utcc-pause-"));
			const pausedFlag = join(flags, "paused");
			const go = join(flags, "go");
			const running = run(hook, input, {
				...env,
				NODE_OPTIONS: `--import=${PAUSE_AT}`,
				UT_CC_PAUSE: at,
				UT_CC_PAUSED: pausedFlag,
				UT_CC_GO: go,
			});
			const isPaused = () =>
				stat(pausedFlag).then(
					() => true,
					() => false,
				);
			for (let i = 0; i < 500 && !(await isPaused()); i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			const wasPaused = await isPaused();
			const resume = async () => {
				await writeFile(go, "");
				return running;
			};
			resumes.push(resume);
			return { wasPaused, resume };
		}
		/** The transfer ids the pending records store, whatever their names. */
		async function pendingTransfers() {
			const ids: unknown[] = [];
			for (const name of await holdStateFiles()) {
				if (!name.endsWith(".json")) continue;
				ids.push(JSON.parse(await readFile(join(stateDir, name), "utf-8")).transferId);
			}
			return ids;
		}
		/** Each journalled outcome, by the transfer it stores, whatever its file's name. */
		async function outcomes() {
			const found: Record<string, unknown> = {};
			for (const name of await readdir(stateDir)) {
				if (!name.endsWith(".done")) continue;
				const body = JSON.parse(await readFile(join(stateDir, name), "utf-8"));
				found[String(body.transferId)] = body.outcome;
			}
			return found;
		}

		it("the interleave that double-charged: a Stop that listed the first hold before a re-fire settled it finds that hold's own file gone, so the window is charged ONCE and its `settled` is never written over", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// The cursor lock stays held, as a busy hook holds it: nothing is reconciled, so
			// tx_1's journal entry waits on disk while the stale Stop runs.
			const lock = `${cursorPath()}.lock`;
			await mkdir(lock);
			await writeFile(join(lock, "owner"), "another-hook");
			const stop = await pausedAt("stop.mjs", stopInput(), "claim");
			expect(stop.wasPaused).toBe(true);
			const again = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(again.stderr).toContain("this tool call's earlier hold tx_1 is ended");
			expect(await outcomes()).toEqual({ tx_1: "settled" });
			expect(await pendingTransfers()).toEqual(["tx_2"]);
			expect((await stop.resume()).code).toBe(0);
			// The stale Stop re-posted nothing, and wrote nothing over tx_1's `settled`.
			expect(settles().map((r) => r.body.transferId)).toEqual(["tx_1"]);
			expect(await outcomes()).toEqual({ tx_1: "settled" });
			await rm(lock, { recursive: true });
			// The journal then applies `settled`: msg_a is accounted, never released to be
			// charged again.
			await run("stop.mjs", stopInput());
			expect((await readCursor()).accounted).toEqual(["msg_a"]);
			expect(server.charges.filter((c) => c.inputTokens !== 0)).toEqual([
				{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 },
			]);
		});

		it("a Stop that listed the first hold before a re-fire never claims the fresh hold's record: it survives, and each window is charged once", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			const stop = await pausedAt("stop.mjs", stopInput(), "claim");
			expect(stop.wasPaused).toBe(true);
			await appendMain(responseEntries("msg_b", SONNET, u(4, 4)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect((await record()).assignedIds).toEqual(["msg_b"]);
			await stop.resume();
			expect(await pendingTransfers()).toEqual(["tx_2"]);
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
			await run("post-tool-use.mjs", postInput("tu_1"));
			expect(settles().map((r) => r.body.transferId)).toEqual(["tx_1", "tx_2"]);
			expect(server.charges).toEqual([
				{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 },
				{ transferId: "tx_2", inputTokens: 4, outputTokens: 4 },
			]);
		});

		it("estimate: a Stop that listed the first hold before a re-fire never deletes the fresh hold's record", async () => {
			setCapabilities(["release"]);
			const env = { UT_CC_USAGE: "estimate" };
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			// Stop gives tx_1 back, then waits before it deletes tx_1's record.
			const stop = await pausedAt("stop.mjs", stopInput(), "clear", env);
			expect(stop.wasPaused).toBe(true);
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			// tx_1's release answers that the server holds it no more: gone, so the call
			// reserves afresh.
			expect(again.stderr).toContain("reserved tx_2");
			await stop.resume();
			expect(await pendingTransfers()).toEqual(["tx_2"]);
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
			await run("post-tool-use.mjs", postInput("tu_1"), env);
			expect(server.charges.map((c) => c.transferId)).toEqual(["tx_2"]);
		});

		it.each<[string, string[], string]>([
			["with release", ["release"], "/v1/release"],
			["without release (the declared fallback: an abort)", [], "/v1/abort"],
		])(
			"two resumes of one call at once (%s): a second hook reserves while the first is between ending tx_1 and recording tx_2. Two holds, each its own record, nothing overwritten; charged once, and the extra ended at Stop",
			async (_, offered, extraEndedBy) => {
				setCapabilities(offered);
				const env = { UT_CC_USAGE: "estimate" };
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				// The first resume ends tx_1, is granted tx_2, and waits before recording it.
				const first = await pausedAt("pre-tool-use.mjs", preInput("tu_1"), "publish", env);
				expect(first.wasPaused).toBe(true);
				expect(await pendingTransfers()).toEqual([]);
				// The second resume finds no hold at all, and reserves its own.
				const second = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(second.stderr).toContain("reserved tx_3");
				expect((await first.resume()).stderr).toContain("reserved tx_2");
				expect((await pendingTransfers()).sort()).toEqual(["tx_2", "tx_3"]);
				// One execution settles one hold; Stop ends the other.
				await run("post-tool-use.mjs", postInput("tu_1"), env);
				expect(server.charges).toHaveLength(1);
				await run("stop.mjs", stopInput(), env);
				expect(server.charges).toHaveLength(1);
				const settled = server.charges[0]?.transferId;
				const extra = settled === "tx_2" ? "tx_3" : "tx_2";
				expect(requests.filter((r) => r.body.transferId === extra).map((r) => r.path)).toEqual([
					extraEndedBy,
				]);
				expect(await holdStateFiles()).toEqual([]);
			},
		);

		describe("a 1.4.0 record (a per-call name, no binding) present at upgrade is found by its stored ids, and ended once, through its own name", () => {
			const LEGACY = `${SESSION}__main__tu_1.json`;
			/** Turn the call's record into what 1.4.0 wrote: its per-call name, no binding. */
			async function asLegacy() {
				const { serverUrl: _url, keyHash: _hash, ...body } = await record();
				await writeFile(join(stateDir, LEGACY), JSON.stringify(body));
				await rm(join(stateDir, RECORD));
			}

			it("estimate: PostToolUse settles it once", async () => {
				const env = { UT_CC_USAGE: "estimate" };
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				await asLegacy();
				await run("post-tool-use.mjs", postInput("tu_1"), env);
				expect(server.charges.map((c) => c.transferId)).toEqual(["tx_1"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("transcript: Stop settles its window once, and the journal accounts it", async () => {
				const server = holdingServer();
				await startServer(server.responder);
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				await run("pre-tool-use.mjs", preInput("tu_1"));
				await asLegacy();
				await run("stop.mjs", stopInput());
				expect(server.charges).toEqual([{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 }]);
				expect((await readCursor()).accounted).toEqual(["msg_a"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("a re-fire: the record is ended (dropped, its tenant unknown), and the fresh hold gets its own file beside nothing", async () => {
				const env = { UT_CC_USAGE: "estimate" };
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				await asLegacy();
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(again.stderr).toContain("hold tx_1 was made under another server or key");
				expect(again.stderr).toContain("reserved tx_2");
				expect(aboutTx1()).toEqual([]);
				expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
			});
		});

		it.each<[string, Record<string, string>]>([
			["enforce", { UT_CC_MODE: "enforce" }],
			["enforce, UT_FAIL_OPEN=1 (not an outage)", { UT_CC_MODE: "enforce", UT_FAIL_OPEN: "1" }],
			["watch", {}],
		])(
			"a file already at the fresh hold's name is never written over (%s): the hold is given back, and the call refused",
			async (_, mode) => {
				setCapabilities(["release"]);
				const env = { UT_CC_USAGE: "estimate", ...mode };
				const server = holdingServer();
				await startServer(server.responder);
				// Another call's record, under the very name tx_1's record will get.
				const squatter = JSON.stringify({
					gate: 1,
					toolUseId: "tu_other",
					transferId: "tx_other",
					agentId: "main",
				});
				await writeFile(join(stateDir, RECORD), squatter);
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(pre.code).toBe(0);
				const why = "already has this hold's name";
				if (mode.UT_CC_MODE === "enforce") {
					const decision = JSON.parse(pre.stdout).hookSpecificOutput;
					expect(decision.permissionDecision).toBe("deny");
					expect(decision.permissionDecisionReason).toContain(why);
				} else {
					expect(pre.stdout).toBe("");
					expect((await gaps())[0]?.reason).toContain(why);
				}
				// tx_1 was given back, and the file already there is byte for byte as it was.
				expect(aboutTx1().map((r) => r.path)).toEqual(["/v1/release"]);
				expect(await readFile(join(stateDir, RECORD), "utf-8")).toBe(squatter);
				expect(await holdStateFiles()).toEqual([RECORD]);
			},
		);

		it("an outcome is never journalled over a file already at its name: the entry already there is the one the journal applies", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await writeFile(
				join(stateDir, holdFile("tu_1", "tx_1", "done")),
				JSON.stringify({
					agentId: "main",
					transferId: "tx_other",
					assignedIds: ["msg_z"],
					outcome: "settled",
				}),
			);
			const post = await run("post-tool-use.mjs", postInput("tu_1"));
			expect(post.stderr).toContain("could not be journalled");
			expect(server.charges).toEqual([{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 }]);
			// tx_1's outcome stays in flight (`.settling`), for the journal to decide later.
			expect((await readCursor()).accounted).toEqual(["msg_z"]);
			expect(await holdStateFiles()).toEqual([SETTLING]);
		});

		it("a record is read by the ids it stores, never by its name: a `.settling` named for this call but storing another's is not this call's, and the reverse is", async () => {
			const env = { UT_CC_USAGE: "estimate", UT_CC_MODE: "enforce" };
			const server = holdingServer();
			await startServer(server.responder);
			const stored = (toolUseId: string, transferId: string) =>
				JSON.stringify({ gate: 1, toolUseId, transferId, agentId: "main" });
			// Named for tu_1, but it stores another call's ids: tu_1 reserves as usual.
			await writeFile(
				join(stateDir, holdFile("tu_1", "tx_9", "settling")),
				stored("tu_other", "tx_9"),
			);
			const first = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(first.stdout).toBe("");
			expect(first.stderr).toContain("reserved tx_1");
			// Named for another call and another transfer, but it stores tu_2's ids and
			// tx_8: tu_2's settle of tx_8 is in flight.
			await writeFile(
				join(stateDir, holdFile("tu_other", "tx_5", "settling")),
				stored("tu_2", "tx_8"),
			);
			const second = await run("pre-tool-use.mjs", preInput("tu_2"), env);
			const decision = JSON.parse(second.stdout).hookSpecificOutput;
			expect(decision.permissionDecision).toBe("deny");
			expect(decision.permissionDecisionReason).toContain(
				"tx_8 has a settle that is not resolved yet",
			);
			expect(decision.permissionDecisionReason).not.toContain("tx_5");
			expect(authorizes()).toHaveLength(1);
		});

		describe("a state dir on a filesystem without hard links: each publish falls back to an exclusive create", () => {
			const NO_LINKS = join(import.meta.dirname, "helpers", "no-hard-links.mjs");
			const linkless = { NODE_OPTIONS: `--import=${NO_LINKS}` };

			it("estimate: a hold is still recorded, settled once, and nothing is left", async () => {
				const env = { UT_CC_USAGE: "estimate", ...linkless };
				const server = holdingServer();
				await startServer(server.responder);
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(pre.stderr).toContain("reserved tx_1");
				expect(await holdStateFiles()).toEqual([RECORD]);
				await run("post-tool-use.mjs", postInput("tu_1"), env);
				expect(server.charges.map((c) => c.transferId)).toEqual(["tx_1"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("transcript: the window is settled once, and its outcome journalled and applied", async () => {
				const server = holdingServer();
				await startServer(server.responder);
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				await run("pre-tool-use.mjs", preInput("tu_1"), linkless);
				await run("post-tool-use.mjs", postInput("tu_1"), linkless);
				expect(server.charges).toEqual([{ transferId: "tx_1", inputTokens: 9, outputTokens: 9 }]);
				expect((await readCursor()).accounted).toEqual(["msg_a"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("a file already at the fresh hold's name is still never written over", async () => {
				setCapabilities(["release"]);
				await startServer(holdingServer().responder);
				const squatter = JSON.stringify({
					gate: 1,
					toolUseId: "tu_other",
					transferId: "tx_other",
					agentId: "main",
				});
				await writeFile(join(stateDir, RECORD), squatter);
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), {
					UT_CC_USAGE: "estimate",
					UT_CC_MODE: "enforce",
					...linkless,
				});
				expect(JSON.parse(pre.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
				expect(await readFile(join(stateDir, RECORD), "utf-8")).toBe(squatter);
			});
		});

		describe("a server's transferId names a hold's file only as it is: any other id is refused, never sanitized", () => {
			const env = { UT_CC_USAGE: "estimate" };
			/** A server that grants `id` at every authorize, and confirms every release. */
			const granting = (id: unknown) => (path: string) =>
				path === "/v1/authorize"
					? { status: 200, json: { transferId: id, estimatedCost: 1 } }
					: { status: 200, json: { released: true } };
			const releasedIds = () =>
				requests.filter((r) => r.path === "/v1/release").map((r) => r.body.transferId);

			it.each<[string, string]>([
				["a path (`../x`)", "../x"],
				["a dot (`a.b`)", "a.b"],
				["129 characters", "x".repeat(129)],
				["an empty id", ""],
			])(
				"%s: enforce refuses the call, the hold is given back, and nothing is written",
				async (_, id) => {
					setCapabilities(["release"]);
					await startServer(granting(id));
					// The state dir one level down, so that a write outside it would show.
					const root = await mkdtemp(join(tmpdir(), "utcc-tx-root-"));
					const state = join(root, "state");
					const pre = await run("pre-tool-use.mjs", preInput("tu_1"), {
						...env,
						UT_CC_MODE: "enforce",
						UT_CC_STATE_DIR: state,
					});
					expect(pre.code).toBe(2);
					expect(pre.stderr).toContain("authorization failed closed");
					expect(pre.stderr).toContain("its transferId is not a valid id");
					// Given back through `release`, under the id as the server sent it. An empty
					// id names no hold.
					expect(releasedIds()).toEqual(id === "" ? [] : [id]);
					expect((await readdir(root)).filter((name) => name !== "state")).toEqual([]);
					const written = await readdir(state).catch(() => [] as string[]);
					expect(written.filter((name) => /\.(json|settling|done|tmp)$/.test(name))).toEqual([]);
				},
			);

			it("on a server without release, the hold is left to its sweep: never aborted, which counts as a breaker failure", async () => {
				setCapabilities([]);
				await startServer(granting("a.b"));
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), {
					...env,
					UT_CC_MODE: "enforce",
				});
				expect(pre.code).toBe(2);
				expect(pre.stderr).toContain("left to the server's pending-hold sweep");
				expect(requests.map((r) => r.path)).toEqual(["/v1/authorize"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("watch mode: the call goes through unmetered, as a gap", async () => {
				setCapabilities(["release"]);
				await startServer(granting("a.b"));
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(pre.code).toBe(0);
				expect(pre.stdout).toBe("");
				expect((await gaps())[0]?.reason).toContain("its transferId is not a valid id");
				expect(releasedIds()).toEqual(["a.b"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("control: a 128-character id is valid, and names its hold's file as it is", async () => {
				const id = `tx_${"x".repeat(125)}`;
				await startServer(granting(id));
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				expect(await holdStateFiles()).toEqual([holdFile("tu_1", id)]);
			});

			it("PostToolUse: a fresh hold with an invalid id is given back and never recorded; the call's estimate goes unrecorded", async () => {
				setCapabilities(["release"]);
				let granted = 0;
				await startServer((path) => {
					if (path === "/v1/authorize") {
						granted += 1;
						const transferId = granted === 1 ? "tx_1" : "a.b";
						return { status: 200, json: { transferId, estimatedCost: 1 } };
					}
					// tx_1 expired before its settle: the fresh hold the 404 brings is "a.b".
					if (path === "/v1/settle") return notFound;
					return { status: 200, json: { released: true } };
				});
				await run("pre-tool-use.mjs", preInput("tu_1"), env);
				const post = await run("post-tool-use.mjs", postInput("tu_1"), env);
				expect(post.code).toBe(0);
				expect(post.stderr).toContain("its fresh hold's transferId is not a valid id");
				expect(post.stderr).toContain("this call's estimate is not recorded");
				expect(releasedIds()).toEqual(["a.b"]);
				expect(await holdStateFiles()).toEqual([]);
			});

			it("a name too long for the filesystem (ENAMETOOLONG): the hold is given back, and enforce fails closed", async () => {
				setCapabilities(["release"]);
				const server = holdingServer();
				await startServer(server.responder);
				const pre = await run("pre-tool-use.mjs", preInput("t".repeat(300)), {
					...env,
					UT_CC_MODE: "enforce",
				});
				expect(pre.code).toBe(2);
				expect(pre.stderr).toContain("authorization failed closed");
				expect(pre.stderr).toContain("ENAMETOOLONG");
				expect(aboutTx1().map((r) => r.path)).toEqual(["/v1/release"]);
				expect(await holdStateFiles()).toEqual([]);
			});
		});
	});

	describe("a release the server does not confirm: no fresh hold beside a hold that may be live", () => {
		const env = { UT_CC_USAGE: "estimate" };

		it.each<[string, { status: number; json: unknown }, Record<string, string>]>([
			[
				"a 503, enforce",
				{ status: 503, json: { error: "unavailable" } },
				{ UT_CC_MODE: "enforce" },
			],
			[
				"no answer (the connection drops), enforce",
				{ status: 0, json: null },
				{ UT_CC_MODE: "enforce" },
			],
			[
				"a 503, enforce with UT_FAIL_OPEN=1",
				{ status: 503, json: { error: "unavailable" } },
				{ UT_CC_MODE: "enforce", UT_FAIL_OPEN: "1" },
			],
			["a 503, watch", { status: 503, json: { error: "unavailable" } }, {}],
			[
				"a 404 for an unknown ROUTE (an older server, or a proxy), enforce",
				{ status: 404, json: { error: "not_found", reason: "unknown route" } },
				{ UT_CC_MODE: "enforce" },
			],
		])(
			"%s: nothing is reserved, and the hold is kept for Stop to give back",
			async (_, answer, mode) => {
				setCapabilities(["release"]);
				const server = holdingServer();
				let refusing = true;
				await startServer((path, body) =>
					refusing && path === "/v1/release" && body.transferId === "tx_1"
						? answer
						: server.responder(path, body),
				);
				// The session's mode from its first hook: a session's mode is pinned.
				await run("pre-tool-use.mjs", preInput("tu_1"), { ...env, ...mode });
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), { ...env, ...mode });
				expect(again.stderr).toContain("the hold may be live");
				if (mode.UT_CC_MODE === "enforce" && mode.UT_FAIL_OPEN !== "1") {
					// It fails as a failed authorization does: an outage, not a known state.
					expect(again.code).toBe(2);
					expect(again.stderr).toContain("authorization failed closed");
				} else {
					expect(again.code).toBe(0);
					expect(again.stdout).toBe("");
				}
				expect(again.stderr).not.toContain("is ended");
				expect(authorizes()).toHaveLength(1);
				// An estimate hold claimed only to be ended: `.releasing`, which Stop gives back unused.
				expect(await holdStateFiles()).toEqual([RELEASING]);
				// Stop gives it back.
				refusing = false;
				await run("stop.mjs", stopInput(), env);
				expect(aboutTx1().map((r) => r.path)).toEqual(["/v1/release", "/v1/release"]);
				expect(await holdStateFiles()).toEqual([]);
			},
		);

		it.each<[string, { status: number; json: unknown } | null, boolean]>([
			["its release a 503", { status: 503, json: { error: "unavailable" } }, false],
			["its release confirmed", null, true],
		])(
			"transcript: the first window's settle fails (500) and %s: the resume reserves afresh only once the server confirms the hold is gone",
			async (_, release, reserves) => {
				setCapabilities(["release"]);
				const server = holdingServer();
				await startServer((path, body) => {
					if (body.transferId === "tx_1" && path === "/v1/settle") {
						return { status: 500, json: { error: "ledger unavailable" } };
					}
					if (body.transferId === "tx_1" && path === "/v1/release" && release !== null) {
						return release;
					}
					return server.responder(path, body);
				});
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
				const again = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
				if (reserves) {
					expect(again.stdout).toBe("");
					expect(again.stderr).toContain("reserved tx_2");
					expect(authorizes()).toHaveLength(2);
				} else {
					// It fails as a failed authorization does: no fresh hold beside a hold that
					// may be live.
					expect(again.code).toBe(2);
					expect(again.stderr).toContain("the server has not confirmed it is gone");
					expect(authorizes()).toHaveLength(1);
				}
				// Either way the window's outcome is journalled once. Unkeyed, it is `claimed`:
				// its ids are accounted, never posted again.
				expect((await readCursor()).accounted).toEqual(["msg_a"]);
				expect(server.charges).toEqual([]);
			},
		);

		it("a 404 `unknown transferId` to the release: the server holds it no more, so the call reserves afresh", async () => {
			setCapabilities(["release"]);
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			server.expire("tx_1");
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), {
				...env,
				UT_CC_MODE: "enforce",
			});
			expect(again.stdout).toBe("");
			expect(again.stderr).toContain("reserved tx_2");
			expect(aboutTx1().map((r) => [r.path, r.status])).toEqual([["/v1/release", 404]]);
			expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_2")]);
		});
	});

	describe("end to end: the real hooks against a REAL usertrust-server", () => {
		const KEY = "ut_plugin_resume_key";
		const env = { UT_CC_USAGE: "estimate" };

		it("a re-fire RELEASES the first hold and reserves afresh; the real server settles the fresh hold once", async () => {
			const real = setReal(
				createUsertrustServer({
					config: {
						host: "127.0.0.1",
						port: 0,
						stateDir: await mkdtemp(join(tmpdir(), "utcc-tx-srv-")),
						enforcement: "enforce",
						pendingTtlMs: 300_000,
						dryRun: true,
						tenants: [{ id: "t", keyHash: hashKey(KEY), budget: 10_000_000 }],
					},
				}),
			);
			const { port: realPort } = await real.listen();
			await startServer({ forwardTo: `http://127.0.0.1:${realPort}`, key: KEY });
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			// The server states the hold's life (#239). The plugin never reuses a hold, so it
			// keeps only when that life ends (`expiresAt`), past which it sends no settle.
			expect(authorizes()[0]?.response).toHaveProperty("expiresInMs");
			expect(Object.hasOwn(await record(), "expiresInMs")).toBe(false);
			expect(typeof (await record()).expiresAt).toBe("number");
			const again = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			expect(again.stderr).toContain("earlier hold");
			expect(authorizes()).toHaveLength(2);
			// The real server publishes `release` (#238): the first hold is given back through
			// it, answered 200, before the fresh one is asked for, and nothing is aborted.
			expect(releases().map((r) => [r.body.transferId, r.status])).toEqual([
				[transferOf(authorizes()[0]), 200],
			]);
			expect(requests.map((r) => r.path)).toEqual([
				"/v1/authorize",
				"/v1/release",
				"/v1/authorize",
			]);
			expect(aborts()).toEqual([]);
			expect((await run("post-tool-use.mjs", postInput("tu_1"), env)).code).toBe(0);
			expect(settles().map((s) => [s.body.transferId, s.status])).toEqual([
				[transferOf(authorizes()[1]), 200],
			]);
		});
	});

	describe("a record that names another call is no hold of this one (state-file names can collide)", () => {
		const env = { UT_CC_USAGE: "estimate" };
		// Agent `a__b` with tool `c`, and agent `a` with tool `b__c`: one call name, so
		// each file differs only by its transfer, and only the stored ids tell the calls
		// apart.
		const first = () => preInput("c", { agent_id: "a__b" });
		const second = () => preInput("b__c", { agent_id: "a" });
		const SHARED = `${SESSION}__a__b__c.tx_1`;

		it("control: the first call itself, fired again, ends its hold and reserves afresh", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", first(), env);
			const again = await run("pre-tool-use.mjs", first(), env);
			expect(again.stderr).toContain("this tool call's earlier hold tx_1 is ended");
			expect(authorizes()).toHaveLength(2);
		});

		it("pending: the other call reserves its own hold, and never ends the first's", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", first(), env);
			expect(await holdStateFiles()).toEqual([`${SHARED}.json`]);
			const again = await run("pre-tool-use.mjs", second(), env);
			expect(again.stderr).not.toContain("tx_1");
			expect(again.stderr).toContain("reserved tx_2");
			expect(authorizes()).toHaveLength(2);
		});

		it(".settling: the other call reserves its own hold, and is never told the first's is being settled", async () => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", first(), env);
			await rename(join(stateDir, `${SHARED}.json`), join(stateDir, `${SHARED}.settling`));
			const again = await run("pre-tool-use.mjs", second(), env);
			expect(again.stderr).not.toContain("tx_1");
			expect(again.stderr).toContain("reserved tx_2");
			expect(authorizes()).toHaveLength(2);
		});

		// Each half of the identity, on its own. The TOOL id: one agent, tool ids that
		// sanitize alike (`x.y` and `x_y`). The AGENT: one tool id, and two sessions
		// whose names collide with the agents' (`s` with agent `x__y`, and `s__x` with
		// agent `y`): one call name, and only the stored agent tells them apart.
		const sameAgent = (tool: string) => preInput(tool);
		const crossSession = (session: string, agent: string) =>
			preInput("tu_9", { session_id: session, agent_id: agent });
		const toolShared = `${SESSION}__main__x_y.tx_1`;
		const agentShared = "s__x__y__tu_9.tx_1";

		it.each<[string, boolean]>([
			["pending", false],
			[".settling", true],
		])("the tool id alone (%s): `x_y` is no hold of `x.y`", async (_, settling) => {
			const server = holdingServer();
			await startServer(server.responder);
			await run("pre-tool-use.mjs", sameAgent("x.y"), env);
			if (settling) {
				await rename(
					join(stateDir, `${toolShared}.json`),
					join(stateDir, `${toolShared}.settling`),
				);
			}
			const again = await run("pre-tool-use.mjs", sameAgent("x_y"), env);
			expect(again.stderr).not.toContain("tx_1");
			expect(again.stderr).toContain("reserved tx_2");
			expect(authorizes()).toHaveLength(2);
		});

		it.each<[string, boolean]>([
			["pending", false],
			[".settling", true],
		])(
			"the agent alone (%s): agent `y` of session `s__x` has no hold of agent `x__y` of session `s`",
			async (_, settling) => {
				const server = holdingServer();
				await startServer(server.responder);
				await run("pre-tool-use.mjs", crossSession("s", "x__y"), env);
				expect(await holdStateFiles()).toEqual([`${agentShared}.json`]);
				if (settling) {
					await rename(
						join(stateDir, `${agentShared}.json`),
						join(stateDir, `${agentShared}.settling`),
					);
				}
				const again = await run("pre-tool-use.mjs", crossSession("s__x", "y"), env);
				expect(again.stderr).not.toContain("tx_1");
				expect(again.stderr).toContain("reserved tx_2");
				expect(authorizes()).toHaveLength(2);
			},
		);
	});
});

describe("a hook after the server or key changed never ends a hold through the new one", () => {
	// A session's settings are pinned, but the pin can be made again mid-session
	// (`repin`: deleted by hand, or swept and the session resumed), so the server or
	// key can change between the hook that made a hold and the one that ends it, as an
	// edited config file or environment did before pins. Settled, released or retried
	// through the new one, a
	// hold it never made answers 404, the estimate path then charges the call to it on
	// a fresh hold, and an unresolved settle retried under its key there could charge
	// what the old server already did. So such a hold is dropped, nothing about it is
	// sent, and its usage goes unrecorded: an under-count of the old tenant. A record
	// with no binding (from before the plugin kept one) is ended as it always was.
	const estimate = { UT_CC_USAGE: "estimate" };
	const otherKey = { UT_SERVER_KEY: "k2" };
	const aboutTx1 = () => requests.filter((r) => r.body.transferId === "tx_1");
	const notedOther = (stderr: string, what: string) =>
		expect(stderr).toContain(`${what} tx_1 was made under another server or key`);
	/** The watch records written so far. */
	const watched = async () =>
		(await readFile(join(stateDir, "watch.jsonl"), "utf-8").catch(() => ""))
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	/** The one gap a dropped hold leaves: its usage goes unrecorded. */
	const ABANDONED = [
		{
			kind: "gap",
			phase: "abandon",
			transferId: "tx_1",
			reason: "the hold was made under another server or key",
		},
	];

	it("PostToolUse, estimate: the hold is dropped, and nothing about it is sent", async () => {
		await startServer(okResponder);
		await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
		repin();
		const post = await run("post-tool-use.mjs", postInput("tu_1"), { ...estimate, ...otherKey });
		notedOther(post.stderr, "this tool call's hold");
		expect(settles()).toEqual([]);
		expect(authorizes()).toHaveLength(1);
		expect(await holdStateFiles()).toEqual([]);
		expect(await watched()).toMatchObject(ABANDONED);
	});

	it("control: PostToolUse under the same key settles the hold", async () => {
		await startServer(okResponder);
		await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
		await run("post-tool-use.mjs", postInput("tu_1"), estimate);
		expect(settles().map((r) => r.body.transferId)).toEqual(["tx_1"]);
	});

	it("PostToolUse, transcript: the window is never settled through the new key, and goes unrecorded", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		repin();
		const post = await run("post-tool-use.mjs", postInput("tu_1"), otherKey);
		notedOther(post.stderr, "this tool call's hold");
		await run("stop.mjs", stopInput(), otherKey);
		expect(aboutTx1()).toEqual([]);
		expect(settles()).toEqual([]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		expect(await holdStateFiles()).toEqual([]);
	});

	it("Stop: a leftover hold with a window is dropped, nothing sent, its usage unrecorded", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		repin();
		const stop = await run("stop.mjs", stopInput(), otherKey);
		notedOther(stop.stderr, "leftover hold");
		expect(aboutTx1()).toEqual([]);
		expect(settles()).toEqual([]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		expect(await holdStateFiles()).toEqual([]);
		expect(await watched()).toMatchObject(ABANDONED);
	});

	it("Stop: an empty leftover hold is forgotten without a release, which the same key gets (control)", async () => {
		setCapabilities(["release"]);
		await startServer(okResponder);
		await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
		repin();
		const stop = await run("stop.mjs", stopInput(), { ...estimate, ...otherKey });
		notedOther(stop.stderr, "leftover hold");
		expect(aboutTx1()).toEqual([]);
		expect(await holdStateFiles()).toEqual([]);
		expect(await watched()).toMatchObject(ABANDONED);
		repin();
		await run("pre-tool-use.mjs", preInput("tu_2"), estimate);
		await run("stop.mjs", stopInput(), estimate);
		expect(requests.filter((r) => r.path === "/v1/release").map((r) => r.body.transferId)).toEqual([
			"tx_2",
		]);
	});

	it("Stop: an estimate hold left `.settling` (its settle unanswered) is forgotten without a release", async () => {
		setCapabilities(["release"]);
		const lostSettle: Responder = (path, body) =>
			path === "/v1/settle" && body.transferId === "tx_1"
				? { status: 0, json: null }
				: okResponder(path, body);
		await startServer(lostSettle);
		await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
		await run("post-tool-use.mjs", postInput("tu_1"), estimate);
		expect(await holdStateFiles()).toEqual([holdFile("tu_1", "tx_1", "settling")]);
		repin();
		const stop = await run("stop.mjs", stopInput(), { ...estimate, ...otherKey });
		notedOther(stop.stderr, "leftover hold");
		expect(requests.filter((r) => r.path !== "/v1/settle" && r.body.transferId === "tx_1")).toEqual(
			[],
		);
		expect(await holdStateFiles()).toEqual([]);
	});

	it("a record without a binding (from before the plugin kept one) is still given back at Stop, as before", async () => {
		setCapabilities(["release"]);
		await startServer(okResponder);
		await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
		const path = join(stateDir, holdFile("tu_1", "tx_1"));
		const {
			serverUrl: _url,
			keyHash: _hash,
			...legacy
		} = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
		await writeFile(path, JSON.stringify(legacy));
		repin();
		const stop = await run("stop.mjs", stopInput(), { ...estimate, ...otherKey });
		expect(stop.stderr).not.toContain("another server or key");
		expect(requests.filter((r) => r.path === "/v1/release").map((r) => r.body.transferId)).toEqual([
			"tx_1",
		]);
	});

	it("an UNRESOLVED settle parked under the old key is never retried under the new one", async () => {
		setCapabilities(["idempotency-key", "release"]);
		const failingSettle: Responder = (path, body) =>
			path === "/v1/settle"
				? { status: 503, json: { error: "unavailable" } }
				: okResponder(path, body);
		await startServer(failingSettle);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const key = authorizes()[0]?.body.idempotencyKey;
		expect(typeof key).toBe("string");
		await run("post-tool-use.mjs", postInput("tu_1"));
		// Parked as an unresolved vehicle, with the server and key it was authorized under.
		const parked = JSON.parse(await readFile(cursorPath(), "utf-8")) as {
			unresolved: Record<string, { keyHash?: string }>;
		};
		expect(parked.unresolved[key as string]?.keyHash).toBe(
			createHash("sha256").update("k").digest("hex").slice(0, 16),
		);
		repin();
		const stop = await run("stop.mjs", stopInput(), otherKey);
		expect(stop.stderr).toContain("made under another server or key is not retried here");
		expect(authorizes().filter((r) => r.body.idempotencyKey === key)).toHaveLength(1);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		// mutant: the vehicle is dropped with no gap. With no job labels, its start is unknown.
		expect((await watched()).filter((w) => w.phase === "abandon")).toMatchObject([
			{
				kind: "gap",
				reason: "an unresolved settle was made under another server or key",
				started: null,
			},
		]);
		expect(stop.stderr).toContain("its usage goes unrecorded (recorded as a gap)");
	});

	it("a REMAINDER group parked under the old key is never retried under the new one", async () => {
		setCapabilities(["idempotency-key", "release"]);
		const failingSettle: Responder = (path, body) =>
			path === "/v1/settle"
				? { status: 503, json: { error: "unavailable" } }
				: okResponder(path, body);
		await startServer(failingSettle);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		// No hold carried msg_a: Stop posts it as a remainder group, parked under its key
		// before the authorize, and its settle fails, so it stays parked.
		await run("stop.mjs", stopInput());
		const key = authorizes()[0]?.body.idempotencyKey;
		expect(typeof key).toBe("string");
		const parked = JSON.parse(await readFile(cursorPath(), "utf-8")) as {
			unresolved: Record<string, { keyHash?: string }>;
		};
		expect(parked.unresolved[key as string]?.keyHash).toBe(
			createHash("sha256").update("k").digest("hex").slice(0, 16),
		);
		repin();
		const stop = await run("stop.mjs", stopInput(), otherKey);
		expect(stop.stderr).toContain("made under another server or key is not retried here");
		expect(authorizes().filter((r) => r.body.idempotencyKey === key)).toHaveLength(1);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		// mutant: the vehicle is dropped with no gap
		expect((await watched()).filter((w) => w.phase === "abandon")).toMatchObject([
			{ kind: "gap", reason: "an unresolved settle was made under another server or key" },
		]);
	});

	it("control: the same key retries the unresolved settle at Stop", async () => {
		setCapabilities(["idempotency-key", "release"]);
		let failSettle = true;
		const recovering: Responder = (path, body) => {
			if (path === "/v1/settle" && failSettle) {
				failSettle = false;
				return { status: 503, json: { error: "unavailable" } };
			}
			return okResponder(path, body);
		};
		await startServer(recovering);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const key = authorizes()[0]?.body.idempotencyKey;
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(authorizes().filter((r) => r.body.idempotencyKey === key)).toHaveLength(2);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});
});
