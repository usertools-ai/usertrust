// Real-usage settlement from Claude Code's session transcripts.
//
// Every transcript here is SYNTHETIC: written by this file in the measured
// shape (one JSONL per agent; subagents under <session>/subagents/ with a
// meta.json carrying agentType; one API response spread over several entries
// sharing message.id, only the final one carrying stop_reason; a provider
// usage block with disjoint input / cache-read / cache-write / output counts).
// No real transcript content is used or copied.
//
// The mechanism under test: the PreToolUse hold is the settlement vehicle. It
// is assigned the agent's new complete messages (one model's worth) and
// PostToolUse SETTLES it at their counts — no abort on the normal path. What no
// hold picked up is posted by Stop/SubagentStop, one authorize→settle per model.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFile,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { costFromRates, getModelRates } from "usertrust";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveCacheWriteRate } from "../../core/src/ledger/pricing.js";
import { hashKey } from "../../server/src/config.js";
import { createUsertrustServer } from "../../server/src/server.js";
import { passwdHomeFor } from "./helpers/run-hook.js";
import {
	ALL_CAPABILITIES,
	aborts,
	appendMain,
	authorizes,
	CONTROL,
	type CursorV2,
	cursorPath,
	fake,
	HAIKU,
	HOOKS,
	HOSTILE,
	holdFile,
	holdFiles,
	holdStateFiles,
	keyedServer,
	keyOf,
	mainTranscript,
	nextTransfer,
	okResponder,
	port,
	postInput,
	preInput,
	projectDir,
	type Recorded,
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
	setDelayMs,
	setHealthFailures,
	setNextTransfer,
	setPort,
	setReal,
	setRequests,
	setStateDir,
	settles,
	setUp,
	startServer,
	stateDir,
	stopInput,
	sub,
	TOOL_INPUT_ESTIMATE,
	TOOL_OUTPUT_HOLD,
	tearDown,
	transferOf,
	type Usage,
	u,
	userLine,
	writeMain,
	writeSparseMain,
	writeSubagent,
} from "./helpers/transcript-harness.js";

beforeEach(setUp);
afterEach(tearDown);

describe("the no-second-settle invariant (`secondSettles`), on logs built by hand", () => {
	// Stamped in array order unless a row says otherwise: arrived and answered at its own place.
	let seq = 0;
	const stamps = (at?: { arrival: number; response: number }) => {
		if (at !== undefined) return { arrivalSeq: at.arrival, responseSeq: at.response };
		seq += 1;
		return { arrivalSeq: seq, responseSeq: seq };
	};
	const authorize = (
		key: string | undefined,
		transferId: string,
		status = 200,
		at?: { arrival: number; response: number },
		delivered = true,
	): Recorded => ({
		path: "/v1/authorize",
		body: key === undefined ? {} : { idempotencyKey: key },
		status,
		response: status === 200 ? { transferId } : { error: "internal" },
		...stamps(at),
		delivered,
	});
	const settle = (transferId: string, at?: { arrival: number; response: number }): Recorded => ({
		path: "/v1/settle",
		body: { transferId },
		status: 200,
		response: { settled: true },
		...stamps(at),
		delivered: true,
	});
	it("an unkeyed second settle of a hold is reported", () => {
		expect(secondSettles([authorize(undefined, "tx_1"), settle("tx_1"), settle("tx_1")])).toEqual([
			"tx_1",
		]);
	});
	it("a hold two authorizes under the SAME key returned may be settled again", () => {
		const log = [authorize("k1", "tx_1"), settle("tx_1"), authorize("k1", "tx_1"), settle("tx_1")];
		expect(secondSettles(log)).toEqual([]);
	});
	it("…but once per reissue: a THIRD settle after one reissue is reported", () => {
		const log = [
			authorize("k1", "tx_1"),
			settle("tx_1"),
			authorize("k1", "tx_1"),
			settle("tx_1"),
			settle("tx_1"),
		];
		expect(secondSettles(log)).toEqual(["tx_1"]);
	});
	it("a LATER reissue does not excuse an EARLIER second settle", () => {
		const log = [authorize("k1", "tx_1"), settle("tx_1"), settle("tx_1"), authorize("k1", "tx_1")];
		expect(secondSettles(log)).toEqual(["tx_1"]);
	});
	it("a settle SENT before its reissue was ANSWERED is reported, though it was answered after", () => {
		// The log is in completion order: the reissue (answered at 8) is logged before the second
		// settle (arrived at 6, delayed, answered at 9). The second settle went out before the
		// plugin could know the hold came back, so it is a second settle.
		const log = [
			authorize("k1", "tx_1", 200, { arrival: 1, response: 2 }),
			settle("tx_1", { arrival: 3, response: 4 }),
			authorize("k1", "tx_1", 200, { arrival: 5, response: 8 }),
			settle("tx_1", { arrival: 6, response: 9 }),
		];
		expect(secondSettles(log)).toEqual(["tx_1"]);
		// The same calls, the settle sent after the reissue was answered: the standard retry.
		const retry = [
			authorize("k1", "tx_1", 200, { arrival: 1, response: 2 }),
			settle("tx_1", { arrival: 3, response: 4 }),
			authorize("k1", "tx_1", 200, { arrival: 5, response: 8 }),
			settle("tx_1", { arrival: 9, response: 10 }),
		];
		expect(secondSettles(retry)).toEqual([]);
	});
	it("a reissue whose answer never reached the client (it had hung up) does not excuse a later second settle", () => {
		const log = [
			authorize("k1", "tx_1"),
			settle("tx_1"),
			authorize("k1", "tx_1", 200, undefined, false),
			settle("tx_1"),
		];
		expect(secondSettles(log)).toEqual(["tx_1"]);
	});
	it("two authorizes under one key BEFORE either settles allow one settle between them: their double settle is reported", () => {
		const concurrent = [
			authorize("k1", "tx_1"),
			authorize("k1", "tx_1"),
			settle("tx_1"),
			settle("tx_1"),
		];
		expect(secondSettles(concurrent)).toEqual(["tx_1"]);
		// The sequential retry, a settle between the two authorizes, still passes.
		const retry = [
			authorize("k1", "tx_1"),
			settle("tx_1"),
			authorize("k1", "tx_1"),
			settle("tx_1"),
		];
		expect(secondSettles(retry)).toEqual([]);
	});
	it("a hold returned under two DIFFERENT keys is reported, as is one the same key never returned again", () => {
		expect(
			secondSettles([
				authorize("k1", "tx_1"),
				authorize("k2", "tx_1"),
				settle("tx_1"),
				settle("tx_1"),
			]),
		).toEqual(["tx_1"]);
		expect(
			secondSettles([
				authorize("k1", "tx_1"),
				authorize("k1", "tx_2"),
				settle("tx_1"),
				settle("tx_1"),
			]),
		).toEqual(["tx_1"]);
	});
	it("a failed authorize under the key does not count as returning the hold", () => {
		const log = [
			authorize("k1", "tx_1"),
			authorize("k1", "tx_1", 500),
			settle("tx_1"),
			settle("tx_1"),
		];
		expect(secondSettles(log)).toEqual(["tx_1"]);
	});
});

describe("the normal path — the hold is the settlement vehicle", () => {
	it("PreToolUse assigns the window; PostToolUse settles THAT hold at its exact counts, no abort", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(10, 200, 5000, 300)));
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.code).toBe(0);
		// Watch (the default) lets the call through with no permission decision.
		expect(pre.stdout).toBe("");
		const auth = authorizes()[0];
		expect(auth?.body).toMatchObject({
			model: SONNET,
			// The window PLUS the tool estimate, as one sum: this (older) server prices
			// every estimated input token at its higher input/cache-write rate.
			estimatedInputTokens: 10 + 5000 + 300 + TOOL_INPUT_ESTIMATE,
			maxOutputTokens: 200 + TOOL_OUTPUT_HOLD,
			params: {
				hook: "PreToolUse",
				tool_name: "Bash",
				usageOrigin: "transcript",
				agent_id: "main",
				agent_type: "main",
				messages: 1,
			},
			actor: `claude-code:${SESSION}:main:main`,
			// The tool input is still sent for the PII scan.
			messages: [{ role: "user", content: '{"command":"ls"}' }],
		});
		expect(auth?.body).not.toHaveProperty("estimatedCacheReadTokens");
		expect(auth?.body).not.toHaveProperty("estimatedCacheWriteTokens");
		expect((await readCursor()).assigned).toEqual({ msg_a: "tx_1" });

		const post = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post.code).toBe(0);
		expect(requests.map((r) => r.path)).toEqual(["/v1/authorize", "/v1/settle"]);
		expect(settles()[0]?.body).toEqual({
			transferId: "tx_1",
			inputTokens: 10,
			outputTokens: 200,
			cacheReadTokens: 5000,
			cacheWriteTokens: 300,
			usageSource: "provider",
		});
		expect(await holdFiles()).toEqual([]);
		const cursor = await readCursor();
		expect(cursor.accounted).toEqual(["msg_a"]);
		expect(cursor.assigned).toEqual({});
		// Nothing is left for Stop: no remainder, no leftover hold.
		await run("stop.mjs", stopInput());
		expect(requests).toHaveLength(2);
	});

	it("a hold is sized at each tier's own rate where the server can (477 for the real-server window), and never under the real cost where it can't", async () => {
		// The real-server test's first window: 150 in, 82 000 cache read, 2 000 cache
		// write, 1 000 out. Priced as usertrust prices a hold — the estimated input at
		// the higher of the input and cache-write rates, each cache tier given apart at
		// its own (the `authorize-cache-tiers` contract, #231) — at today's Sonnet rates.
		const rates = getModelRates(SONNET);
		const holdRates = {
			...rates,
			inputPer1k: Math.max(rates.inputPer1k, effectiveCacheWriteRate(rates)),
		};
		// The window's part of a hold: the fields, less the tool call's own estimate.
		const windowHold = (body: Record<string, unknown>) =>
			costFromRates(
				holdRates,
				Number(body.estimatedInputTokens) - TOOL_INPUT_ESTIMATE,
				Number(body.maxOutputTokens) - TOOL_OUTPUT_HOLD,
				Number(body.estimatedCacheReadTokens ?? 0),
				Number(body.estimatedCacheWriteTokens ?? 0),
			);
		const realCost = costFromRates(rates, 150, 1_000, 82_000, 2_000);
		expect(realCost).toBe(476);
		const window = [
			...responseEntries("msg_a", SONNET, u(120, 800, 40_000, 2_000)),
			...responseEntries("msg_b", SONNET, u(30, 200, 42_000, 0)),
		];
		const remainder = responseEntries("msg_c", SONNET, u(5, 60, 44_000, 1_000));

		setCapabilities(["authorize-cache-tiers"]);
		await startServer(okResponder);
		await writeMain(window);
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await appendMain(remainder);
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		const [tiered, tieredRemainder] = authorizes().map((a) => a.body);
		expect(tiered).toMatchObject({
			estimatedInputTokens: 150 + TOOL_INPUT_ESTIMATE,
			estimatedCacheReadTokens: 82_000,
			estimatedCacheWriteTokens: 2_000,
			maxOutputTokens: 1_000 + TOOL_OUTPUT_HOLD,
		});
		// The server side's own hand count for this window, at each tier's rate.
		expect(windowHold(tiered as Record<string, unknown>)).toBe(477);
		expect(tieredRemainder).toMatchObject({
			estimatedInputTokens: 5,
			estimatedCacheReadTokens: 44_000,
			estimatedCacheWriteTokens: 1_000,
			maxOutputTokens: 60,
		});

		// A server without the capability would strip the tiers and hold too little:
		// one sum, priced at the higher rate — never under the real cost, never doubled.
		fake?.closeAllConnections();
		fake?.close();
		setCapabilities([]);
		setRequests([]);
		await rm(join(stateDir, "transcripts"), { recursive: true, force: true });
		repin();
		await startServer(okResponder);
		await writeMain(window);
		await run("pre-tool-use.mjs", preInput("tu_2"));
		const plain = authorizes()[0]?.body as Record<string, unknown>;
		expect(plain).not.toHaveProperty("estimatedCacheReadTokens");
		expect(plain.estimatedInputTokens).toBe(150 + 82_000 + 2_000 + TOOL_INPUT_ESTIMATE);
		// (Doubling the cache writes, as before, held 3 381.)
		expect(windowHold(plain)).toBe(3_306);
		expect(windowHold(plain)).toBeGreaterThanOrEqual(realCost);
	});

	describe("a window of several responses says how many it sums", () => {
		it("sends `responses` for a multi-message settle and omits it for a single one", async () => {
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, u(10, 20, 0, 0)),
				...responseEntries("msg_b", SONNET, u(10, 20, 0, 0)),
			]);
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({ responses: 2 });
		});

		it("a single response carries no `responses` key", async () => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 0, 0)));
			await run("stop.mjs", stopInput());
			expect(settles()[0]?.body).not.toHaveProperty("responses");
			expect(settles()[0]?.body).not.toHaveProperty("refused");
		});
	});

	describe("the 1-hour share of the cache-write tier (#203)", () => {
		const oneHour = (): Usage => ({ ...u(10, 20, 3_000, 400), cacheWrite1h: 150 });

		it("a server that advertises `cache-write-1h` gets the share, as a SUBSET of the write total", async () => {
			setCapabilities(["cache-write-1h"]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, oneHour()));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({
				cacheWriteTokens: 400,
				cacheWrite1hTokens: 150,
			});
		});

		it("an older server (no `cache-write-1h`) never gets the share: it would strip the key and bill 1-hour writes at the 5-minute rate", async () => {
			setCapabilities([]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, oneHour()));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			const body = settles()[0]?.body as Record<string, unknown>;
			expect(body.cacheWriteTokens).toBe(400); // the total is still sent
			expect(body).not.toHaveProperty("cacheWrite1hTokens");
		});

		it("a server whose capabilities stay UNKNOWN is not an older server: a settle with a 1-hour share is deferred, not billed at the 5-minute rate", async () => {
			setCapabilities(null);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, oneHour()));
			await run("stop.mjs", stopInput());
			// Nothing was authorized or settled: the messages stay unposted for a later settle point.
			expect(authorizes()).toHaveLength(0);
			expect(settles()).toHaveLength(0);
			// A group with NO 1-hour share (another model: groups are per model) does not need
			// the capability and still settles.
			await appendMain(responseEntries("msg_b", HAIKU, u(5, 6, 700, 80)));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({ cacheWriteTokens: 80 });
			expect(settles()[0]?.body).not.toHaveProperty("cacheWrite1hTokens");
		});

		it("a WINDOWED hold whose settle finds the capabilities unknown is left unsettled, never billed at the 5-minute rate", async () => {
			setCapabilities(null);
			await startServer(okResponder);
			// The hold carries msg_a, whose 1-hour share is already known when the hold is placed.
			await writeMain(responseEntries("msg_a", SONNET, oneHour()));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			// Sending only the flat total would price those 1-hour tokens at the 5-minute rate for good.
			expect(settles().filter((s) => s.body.inputTokens !== 0)).toHaveLength(0);
			// The hold's pending record was not claimed or journalled: once the server answers, a
			// later settle point still carries the usage, with its 1-hour share.
			setCapabilities(["cache-write-1h"]);
			await run("stop.mjs", stopInput());
			expect(settles().filter((s) => s.body.cacheWrite1hTokens === 150)).toHaveLength(1);
		});

		it("a TRANSIENT health failure is retried once, and the share then goes to a server that prices it", async () => {
			setCapabilities(["cache-write-1h"]);
			setHealthFailures(1); // the first probe fails; the retry answers
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, oneHour()));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({ cacheWriteTokens: 400, cacheWrite1hTokens: 150 });
		});

		it("a PARTIAL breakdown (one TTL named) counts the unattributed remainder as 1-hour, as core does", async () => {
			setCapabilities(["cache-write-1h"]);
			await startServer(okResponder);
			await writeMain(
				responseEntries("msg_a", SONNET, {
					...u(10, 20, 3_000, 1_000),
					cacheCreation: { ephemeral_5m_input_tokens: 600 },
				}),
			);
			await run("stop.mjs", stopInput());
			expect(settles()[0]?.body).toMatchObject({
				cacheWriteTokens: 1_000,
				cacheWrite1hTokens: 400,
			});
		});

		it("a message with no 1-hour writes sends no share, even to a server that prices it", async () => {
			setCapabilities(["cache-write-1h"]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 3_000, 400)));
			await run("stop.mjs", stopInput());
			expect(settles()[0]?.body).not.toHaveProperty("cacheWrite1hTokens");
		});
	});

	describe("the web searches a response reports", () => {
		const searching = (count: unknown): Usage => ({ ...u(10, 20, 3_000, 400), webSearches: count });
		const FEES = "web-search-fees";

		it("a server that lists `web-search-fees` gets the count once, however many entries repeat it", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			// One response is written as three entries, each stating the same count.
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({
				inputTokens: 10,
				outputTokens: 20,
				webSearches: 3,
			});
			expect(settles()[0]?.body).not.toHaveProperty("webSearchSource");
			// Read again from the start of an entry already counted: still three.
			await appendMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
		});

		it("a count that rises between the entries of one response is its largest, never their sum", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, searching(1), {}, { complete: false }),
				...responseEntries("msg_a", SONNET, searching(2), {}, { partials: 0 }),
			]);
			await run("stop.mjs", stopInput());
			expect(settles()[0]?.body).toMatchObject({ webSearches: 2 });
		});

		it("a settle of several responses sends the sum of theirs", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, searching(3)),
				...responseEntries("msg_b", SONNET, u(10, 20, 0, 0)),
				...responseEntries("msg_c", SONNET, searching(2)),
			]);
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).toMatchObject({ responses: 3, webSearches: 5 });
		});

		it("an older server never gets the count: its settle is the one of a response with no searches", async () => {
			setCapabilities([]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			await appendMain(responseEntries("msg_b", SONNET, u(10, 20, 3_000, 400)));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(2);
			const [withSearches, without] = settles().map((s) => ({ ...s.body, transferId: "" }));
			expect(JSON.stringify(withSearches)).toBe(JSON.stringify(without));
			expect(withSearches).not.toHaveProperty("webSearches");
			const [first, second] = authorizes().map((a) => ({ ...a.body, idempotencyKey: "" }));
			expect(JSON.stringify(first)).toBe(JSON.stringify(second));
		});

		it("a response with no searches sends no count, even to a server that lists the capability", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, u(10, 20, 3_000, 400)),
				...responseEntries("msg_b", HAIKU, searching(0)),
			]);
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(2);
			for (const settle of settles()) expect(settle.body).not.toHaveProperty("webSearches");
			for (const authorize of authorizes()) expect(authorize.body).not.toHaveProperty("webSearch");
		});

		/** The hold each settle was sent to, by the authorize that issued it. */
		const statedFor = (settle: Recorded) =>
			authorizes().find(
				(a) =>
					(a.response as { transferId?: unknown } | null)?.transferId === settle.body.transferId,
			)?.body.webSearch;

		it("the authorize states the count its settle will send, and is otherwise the one of a response with none", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			await appendMain(responseEntries("msg_b", SONNET, u(10, 20, 3_000, 400)));
			await run("stop.mjs", stopInput());
			const [first, second] = authorizes().map((a) => ({ ...a.body, idempotencyKey: "" }));
			const { webSearch: stated, ...rest } = first as Record<string, unknown>;
			expect(stated).toEqual({ maxSearches: 3 });
			expect(settles()[0]?.body.webSearches).toBe(3);
			expect(second).not.toHaveProperty("webSearch");
			expect(JSON.stringify(rest)).toBe(JSON.stringify(second));
		});

		it("a sum above one response's bound is held and sent as the sum of that many responses", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, searching(6_000)),
				...responseEntries("msg_b", SONNET, searching(6_000)),
			]);
			await run("stop.mjs", stopInput());
			expect(authorizes()[0]?.body.webSearch).toEqual({ maxSearches: 12_000 });
			expect(settles()[0]?.body).toMatchObject({ webSearches: 12_000, responses: 2 });
		});

		it("a settle of several responses is held for the sum it sends", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, searching(3)),
				...responseEntries("msg_b", SONNET, searching(2)),
			]);
			await run("stop.mjs", stopInput());
			expect(authorizes()[0]?.body.webSearch).toEqual({ maxSearches: 5 });
			expect(settles()[0]?.body.webSearches).toBe(5);
		});

		it("a response that arrives between a hold's authorize and its settle is held and settled on its own", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// A later line of the response the hold carries, and a new response: neither changes the hold's count.
			await appendMain([
				...responseEntries("msg_a", SONNET, searching(9), {}, { partials: 0 }),
				...responseEntries("msg_b", SONNET, searching(2)),
			]);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const searched = settles().filter((s) => s.body.webSearches !== undefined);
			expect(searched.map((s) => s.body.webSearches)).toEqual([3, 2]);
			for (const settle of searched) {
				expect(statedFor(settle)).toEqual({ maxSearches: settle.body.webSearches });
			}
			expect(authorizes().filter((a) => a.body.webSearch !== undefined)).toHaveLength(2);
		});

		it("a hold the server sized before it listed the capability is settled with the count all the same", async () => {
			// The key's hold is the one its FIRST authorize sized: a server that honours keys hands it back to a replay.
			setCapabilities([...ALL_CAPABILITIES]);
			const server = keyedServer();
			server.faults.set("tx_1", "500-before-post");
			await startServer((path, body) =>
				path === "/v1/release" || path === "/v1/abort"
					? { status: 500, json: { error: "internal" } }
					: server.responder(path, body),
			);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			expect(authorizes()[0]?.body).not.toHaveProperty("webSearch");
			expect(settles()[0]?.body).not.toHaveProperty("webSearches");
			setCapabilities([...ALL_CAPABILITIES, FEES]);
			await run("stop.mjs", stopInput());
			const replay = authorizes().at(-1);
			expect(replay?.body.idempotencyKey).toBe(keyOf("main", ["msg_a"]));
			expect(replay?.body.webSearch).toEqual({ maxSearches: 3 });
			// The hold handed back is the first one, which reserved nothing for searches.
			expect(replay?.response).toMatchObject({ transferId: "tx_1" });
			expect(settles().at(-1)?.body).toMatchObject({ transferId: "tx_1", webSearches: 3 });
			expect(server.charges).toHaveLength(1);
		});

		it("against a REAL usertrust-server: the hold covers the fee, and the fee is on the receipt", async () => {
			const KEY = "ut_plugin_search_key";
			const serverState = await mkdtemp(join(tmpdir(), "utcc-search-srv-"));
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
			await startServer({ forwardTo: `http://127.0.0.1:${realPort}`, key: KEY });
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			await appendMain(responseEntries("msg_b", SONNET, u(10, 20, 3_000, 400)));
			await run("stop.mjs", stopInput());
			const holds = authorizes().map(
				(a) => (a.response as { estimatedCost: number }).estimatedCost,
			);
			const receipts = settles().map(
				(s) => s.response as { cost: number; toolFees?: unknown; chargeFormula: string },
			);
			expect(settles().map((s) => s.status)).toEqual([200, 200]);
			// Three searches at 100 usertokens each, in the hold and in the cost.
			expect((holds[0] ?? 0) - (holds[1] ?? 0)).toBe(300);
			expect((receipts[0]?.cost ?? 0) - (receipts[1]?.cost ?? 0)).toBe(300);
			expect(receipts[0]?.toolFees).toEqual([
				{ tool: "web_search", count: 3, ratePer1k: 100_000, source: "provider" },
			]);
			expect(receipts[0]?.chargeFormula).toBe("exact-ceil-1+tool-fees");
			expect(receipts[1]).not.toHaveProperty("toolFees");
			// The hold is at least the cost: nothing of the fee is left to a capped post.
			expect(holds[0]).toBeGreaterThanOrEqual(receipts[0]?.cost ?? Number.POSITIVE_INFINITY);
			// Two responses of 6,000 searches in one settle: the bound is per response, so all 12,000 are held and charged.
			await appendMain([
				...responseEntries("msg_c", SONNET, searching(6_000)),
				...responseEntries("msg_d", SONNET, searching(6_000)),
			]);
			await run("stop.mjs", stopInput());
			expect(authorizes()[2]?.body.webSearch).toEqual({ maxSearches: 12_000 });
			expect(settles()[2]?.body).toMatchObject({ webSearches: 12_000, responses: 2 });
			expect(settles()[2]?.status).toBe(200);
			const summed = settles()[2]?.response as {
				cost: number;
				postedCost?: number;
				toolFees?: unknown;
			};
			expect(summed.toolFees).toEqual([
				{ tool: "web_search", count: 12_000, ratePer1k: 100_000, source: "provider" },
			]);
			expect(summed).not.toHaveProperty("postedCost");
			expect(
				authorizes().map((a) => (a.response as { estimatedCost: number }).estimatedCost)[2],
			).toBeGreaterThanOrEqual(summed.cost);
			await real.close();
			setReal(undefined);
		});

		it.each([[-1], [2.5], [10_001], [1e300], ["3"], [null], [{ count: 3 }]])(
			"a count that cannot be used (%j) is never sent, and the tokens still settle",
			async (count) => {
				setCapabilities([FEES]);
				await startServer(okResponder);
				await writeMain(responseEntries("msg_a", SONNET, searching(count)));
				await run("stop.mjs", stopInput());
				expect(settles()).toHaveLength(1);
				expect(settles()[0]?.body).toMatchObject({ inputTokens: 10, outputTokens: 20 });
				expect(settles()[0]?.body).not.toHaveProperty("webSearches");
				expect(authorizes()[0]?.body).not.toHaveProperty("webSearch");
			},
		);

		it("a server whose capabilities stay UNKNOWN is not an older server: a settle with searches is deferred", async () => {
			setCapabilities(null);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			// Decided before any hold is placed: nothing is authorized, so nothing has to be given back.
			expect(requests.filter((r) => r.path !== "/v1/health")).toHaveLength(0);
			expect(settles()).toHaveLength(0);
			// A group with no searches does not need the capability and still settles.
			await appendMain(responseEntries("msg_b", HAIKU, u(5, 6, 700, 80)));
			await run("stop.mjs", stopInput());
			expect(settles()).toHaveLength(1);
			expect(settles()[0]?.body).not.toHaveProperty("webSearches");
			setCapabilities([FEES]);
			await run("stop.mjs", stopInput());
			expect(settles().filter((s) => s.body.webSearches === 3)).toHaveLength(1);
		});

		it("a WINDOWED hold carries the count to its own settle", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()[0]?.body.webSearch).toEqual({ maxSearches: 3 });
			expect(authorizes()[0]?.body).not.toHaveProperty("webSearches");
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			expect(settles().filter((s) => s.body.webSearches === 3)).toHaveLength(1);
			expect(settles().filter((s) => s.body.webSearches !== undefined)).toHaveLength(1);
		});

		it("a WINDOWED hold whose settle finds the capabilities unknown is left unsettled, with its count", async () => {
			setCapabilities(null);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			// The server could not be asked, so the hold states no searches.
			expect(authorizes()).toHaveLength(1);
			expect(authorizes()[0]?.body).not.toHaveProperty("webSearch");
			await run("post-tool-use.mjs", postInput("tu_1"));
			expect(settles().filter((s) => s.body.inputTokens !== 0)).toHaveLength(0);
			setCapabilities([FEES]);
			await run("stop.mjs", stopInput());
			// The count goes with the settle whatever the hold reserved: the server charges from the count.
			const sent = settles().filter((s) => s.body.webSearches === 3);
			expect(sent).toHaveLength(1);
			expect(statedFor(sent[0] as Recorded)).toBeUndefined();
		});

		it("a response with no searches is stored as it was: no count is written for it", async () => {
			setCapabilities([FEES]);
			await startServer(okResponder);
			await writeMain([
				...responseEntries("msg_a", SONNET, u(10, 20), {}, { complete: false }),
				...responseEntries("msg_b", SONNET, searching(0), {}, { complete: false }),
				...responseEntries("msg_c", SONNET, searching(4), {}, { complete: false }),
			]);
			await run("stop.mjs", stopInput());
			// Read back and written again: what was stored is what is stored.
			await run("stop.mjs", stopInput());
			const partial = (await readCursor()).partial as Record<string, Record<string, unknown>>;
			expect(partial.msg_a).not.toHaveProperty("webSearches");
			expect(partial.msg_b).not.toHaveProperty("webSearches");
			expect(partial.msg_c?.webSearches).toBe(4);
		});

		it("a settle that did not post is retried as itself, with the same count, and charged once", async () => {
			setCapabilities([...ALL_CAPABILITIES, FEES]);
			const server = keyedServer();
			server.faults.set("tx_1", "500-before-post");
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("stop.mjs", stopInput());
			const parked = (await readCursor()) as CursorV2;
			expect(parked.unresolved).toEqual({
				[keyOf("main", ["msg_a"])]: expect.objectContaining({ ids: ["msg_a"], webSearches: 3 }),
			});
			await run("stop.mjs", stopInput());
			await run("stop.mjs", stopInput());
			expect(settles().length).toBeGreaterThanOrEqual(2);
			for (const settle of settles()) expect(settle.body.webSearches).toBe(3);
			// The retry authorizes under the same key, for the same count.
			expect(authorizes().length).toBeGreaterThanOrEqual(2);
			for (const authorize of authorizes()) {
				expect(authorize.body.idempotencyKey).toBe(keyOf("main", ["msg_a"]));
				expect(authorize.body.webSearch).toEqual({ maxSearches: 3 });
			}
			expect(server.charges).toHaveLength(1);
			expect(((await readCursor()) as CursorV2).unresolved).toEqual({});
		});

		it("a WINDOWED hold whose settle did not post is retried with the same count, and charged once", async () => {
			setCapabilities([...ALL_CAPABILITIES, FEES]);
			const server = keyedServer();
			server.faults.set("tx_1", "500-before-post");
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, searching(3)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await run("post-tool-use.mjs", postInput("tu_1"));
			const parked = (await readCursor()) as CursorV2;
			expect(parked.unresolved).toEqual({
				[keyOf("main", ["msg_a"])]: expect.objectContaining({ ids: ["msg_a"], webSearches: 3 }),
			});
			await run("stop.mjs", stopInput());
			await run("stop.mjs", stopInput());
			expect(settles().length).toBeGreaterThanOrEqual(2);
			for (const settle of settles()) expect(settle.body.webSearches).toBe(3);
			for (const authorize of authorizes()) {
				expect(authorize.body.webSearch).toEqual({ maxSearches: 3 });
			}
			expect(server.charges).toHaveLength(1);
		});
	});

	it.each([
		["an older server (no `authorize-cache-tiers`)", []],
		["a server whose capabilities are unknown", null],
	] as const)(
		"%s never gets the cache tiers apart: it would strip them and hold too little",
		async (_server, published) => {
			setCapabilities(published === null ? null : [...published]);
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 3_000, 400)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			await appendMain(responseEntries("msg_b", SONNET, u(5, 6, 700, 80)));
			await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			const carried = authorizes().filter(
				(a) => (a.body.params as { usageOrigin?: string }).usageOrigin === "transcript",
			);
			expect(carried.map((a) => a.body.estimatedInputTokens)).toEqual([
				10 + 3_000 + 400 + TOOL_INPUT_ESTIMATE,
				5 + 700 + 80,
			]);
			for (const a of carried) {
				expect(a.body).not.toHaveProperty("estimatedCacheReadTokens");
				expect(a.body).not.toHaveProperty("estimatedCacheWriteTokens");
			}
		},
	);

	it("parallel tool calls: one hold gets the window, the rest settle at zero — 0 aborts in 5", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(7, 70, 700, 0)));
		const ids = ["tu_0", "tu_1", "tu_2", "tu_3", "tu_4"];
		const pres = await Promise.all(ids.map((id) => run("pre-tool-use.mjs", preInput(id))));
		expect(pres.map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
		const windows = authorizes().filter(
			(a) => (a.body.params as { usageOrigin?: string }).usageOrigin === "transcript",
		);
		expect(windows).toHaveLength(1);
		const posts = await Promise.all(ids.map((id) => run("post-tool-use.mjs", postInput(id))));
		expect(posts.map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
		expect(aborts()).toHaveLength(0);
		expect(settles()).toHaveLength(5);
		const real = settles().filter((s) => s.body.inputTokens !== 0);
		expect(real).toHaveLength(1);
		expect(real[0]?.body).toMatchObject({
			transferId: transferOf(windows[0]),
			inputTokens: 7,
			outputTokens: 70,
			cacheReadTokens: 700,
		});
		for (const s of settles().filter((x) => x.body.inputTokens === 0)) {
			expect(s.body).toMatchObject({ outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
		}
		await run("stop.mjs", stopInput());
		expect(settles()).toHaveLength(5);
		expect(aborts()).toHaveLength(0);
	});

	it("the window is ONE model's messages; another model's wait for the remainder", async () => {
		await startServer(okResponder);
		await writeMain([
			...responseEntries("msg_a", SONNET, u(1, 1)),
			...responseEntries("msg_h", HAIKU, u(2, 2)),
			...responseEntries("msg_b", SONNET, u(3, 3)),
		]);
		await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(authorizes()[0]?.body).toMatchObject({
			model: SONNET,
			params: { messages: 2 },
			maxOutputTokens: 1 + 3 + TOOL_OUTPUT_HOLD,
		});
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(settles()[0]?.body).toMatchObject({ transferId: "tx_1", inputTokens: 4 });
		await run("stop.mjs", stopInput());
		expect(authorizes()[1]?.body.model).toBe(HAIKU);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([4, 2]);
	});

	it("a subagent's window is attributed to its own id and type", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await writeSubagent("a1", "Explore", responseEntries("msg_s", HAIKU, u(2, 2), sub("a1")));
		await run("pre-tool-use.mjs", preInput("tu_s", { agent_id: "a1", agent_type: "ignored" }));
		expect(authorizes()[0]?.body).toMatchObject({
			model: HAIKU,
			actor: `claude-code:${SESSION}:Explore:a1`,
			params: { agent_id: "a1", agent_type: "Explore", messages: 1 },
		});
		await run("post-tool-use.mjs", postInput("tu_s", { agent_id: "a1" }));
		expect(settles()[0]?.body).toMatchObject({ transferId: "tx_1", inputTokens: 2 });
	});
});

describe("the remainder and leftover holds", () => {
	it("Stop posts the remainder per model — incl. a final answer — and SETTLES a leftover hold with ids", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 10, 100, 0)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		// The tool was interrupted: no PostToolUse. The model went on.
		await appendMain([
			...responseEntries("msg_b", SONNET, u(2, 20, 200, 0)),
			...responseEntries("msg_c", HAIKU, u(3, 30, 0, 300)),
			// The final answer: no tool call, so no hold ever sees it.
			...responseEntries("msg_d", SONNET, u(4, 40, 400, 0)),
		]);
		const stop = await run("stop.mjs", stopInput());
		expect(stop.code).toBe(0);
		expect(aborts()).toHaveLength(0);
		const remainder = authorizes().slice(1);
		expect(
			remainder.map((a) => [a.body.model, (a.body.params as { messages: number }).messages]),
		).toEqual([
			[SONNET, 2],
			[HAIKU, 1],
		]);
		const byTransfer = (r: Recorded | undefined) =>
			settles().find((s) => s.body.transferId === transferOf(r))?.body;
		expect(byTransfer(remainder[0])).toMatchObject({
			inputTokens: 6,
			outputTokens: 60,
			cacheReadTokens: 600,
		});
		expect(byTransfer(remainder[1])).toMatchObject({ inputTokens: 3, cacheWriteTokens: 300 });
		// The interrupted tool's hold is settled with ITS window (msg_a), not aborted.
		expect(settles().find((s) => s.body.transferId === "tx_1")?.body).toMatchObject({
			inputTokens: 1,
			outputTokens: 10,
			cacheReadTokens: 100,
			usageSource: "provider",
		});
		expect(settles()).toHaveLength(3);
		expect(await holdFiles()).toEqual([]);
		expect((await readCursor()).accounted.sort()).toEqual(["msg_a", "msg_b", "msg_c", "msg_d"]);
	});

	it("Stop aborts a leftover hold that has no assigned usage", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1), {}, { complete: false }));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		// Nothing complete yet: the hold is the tool estimate alone, as before.
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "transcript",
		});
		expect(authorizes()[0]?.body.actor).toBe(`claude-code:${SESSION}`);
		await run("stop.mjs", stopInput());
		expect(settles()).toHaveLength(0);
		expect(aborts().map((a) => a.body.transferId)).toEqual(["tx_1"]);
		expect(await holdFiles()).toEqual([]);
	});

	it("a window that fails to authorize is released, and the remainder posts it", async () => {
		let denyPre = true;
		await startServer((path, body) => {
			if (
				path === "/v1/authorize" &&
				denyPre &&
				(body.params as { hook: string }).hook === "PreToolUse"
			) {
				return { status: 503, json: { error: "unavailable" } };
			}
			return okResponder(path, body);
		});
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"), { UT_CC_MODE: "enforce" });
		expect(pre.code).toBe(2);
		expect((await readCursor()).assigned).toEqual({});
		denyPre = false;
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([5]);
	});
});

describe("failure handling — at most once", () => {
	it("a remainder authorize answering 402 marks the ids DENIED; they are never retried", async () => {
		await startServer((path, body) =>
			path === "/v1/authorize"
				? { status: 402, json: { error: "budget_exceeded", reason: "need 9, have 1" } }
				: okResponder(path, body),
		);
		await writeMain(responseEntries("msg_a", SONNET, u(11, 22, 33, 44)));
		const stop = await run("stop.mjs", stopInput());
		expect(stop.code).toBe(0);
		expect(stop.stderr).toContain("NOT recorded");
		expect(stop.stderr).toContain("input 11, output 22, cache read 33, cache write 44");
		expect(settles()).toHaveLength(0);
		expect((await readCursor()).denied).toEqual(["msg_a"]);
		await run("stop.mjs", stopInput());
		expect(requests).toHaveLength(1);
	});

	it("settle 500 then abort 200: the ids stay claimed and are never re-posted", async () => {
		let failSettle = true;
		await startServer((path, body) => {
			if (path === "/v1/settle" && failSettle) return { status: 500, json: { error: "internal" } };
			return okResponder(path, body);
		});
		await writeMain(responseEntries("msg_a", SONNET, u(3, 4)));
		await run("stop.mjs", stopInput());
		expect(requests.map((r) => [r.path, r.status])).toEqual([
			["/v1/authorize", 200],
			["/v1/settle", 500],
			["/v1/abort", 200],
		]);
		failSettle = false;
		await run("stop.mjs", stopInput());
		expect(requests).toHaveLength(3);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("settle 404: the ids are released and re-posted at the next settle point", async () => {
		let failSettle = true;
		await startServer((path, body) => {
			if (path === "/v1/settle" && failSettle) return { status: 404, json: { error: "not_found" } };
			return okResponder(path, body);
		});
		await writeMain(responseEntries("msg_a", SONNET, u(3, 4)));
		await run("stop.mjs", stopInput());
		expect(requests.map((r) => r.path)).toEqual(["/v1/authorize", "/v1/settle", "/v1/abort"]);
		failSettle = false;
		await run("stop.mjs", stopInput());
		const ok = settles().filter((s) => s.status === 200);
		expect(ok.map((s) => [s.body.inputTokens, s.body.outputTokens])).toEqual([[3, 4]]);
	});

	describe("a PostToolUse settle answered 409: one settle is ever sent for a hold, and nothing is charged twice", () => {
		/** The hold's settle answers `answer`; every other call succeeds. */
		const withAnswer = async (answer: { status: number; json: unknown }) => {
			await startServer((path, body) => {
				if (path === "/v1/settle" && body.transferId === "tx_1") return answer;
				return okResponder(path, body);
			});
			await writeMain(responseEntries("msg_a", SONNET, u(8, 8)));
			await run("pre-tool-use.mjs", preInput("tu_1"));
			const post = await run("post-tool-use.mjs", postInput("tu_1"));
			await run("stop.mjs", stopInput());
			return post;
		};
		it.each([
			[
				"hold_active",
				"a hold the server still holds (a sweep's release the server could not wait out)",
			],
			["settle_in_progress", "another settle for the id still running"],
		])(
			"409 %s (%s): claimed, ONE settle sent, never re-sent (the plugin's at-most-once rule)",
			async (error) => {
				const post = await withAnswer({ status: 409, json: { error, transferId: "tx_1" } });
				expect(settles().filter((s) => s.body.transferId === "tx_1")).toHaveLength(1);
				expect(post.stderr).toContain("claimed");
				expect(settles().filter((s) => s.status === 200)).toHaveLength(0);
			},
		);
		it("409 already_settled: the charge stands, so it is settled, not claimed and not re-charged", async () => {
			const post = await withAnswer({
				status: 409,
				json: { error: "already_settled", transferId: "tx_1" },
			});
			expect(settles().filter((s) => s.body.transferId === "tx_1")).toHaveLength(1);
			expect(post.stderr).not.toContain("claimed");
			expect(settles().filter((s) => s.status === 200)).toHaveLength(0);
		});
		it("410 settlement_unrecoverable: the hold is gone, so the window is settled once on a fresh hold at Stop", async () => {
			await withAnswer({
				status: 410,
				json: { error: "settlement_unrecoverable", recorded: true },
			});
			expect(
				settles()
					.filter((s) => s.status === 200)
					.map((s) => s.body.inputTokens),
			).toEqual([8]);
		});
	});

	it("a PostToolUse settle 404 releases the window to the remainder; a 500 keeps it claimed", async () => {
		let settleStatus = 404;
		await startServer((path, body) => {
			if (path === "/v1/settle" && body.transferId === "tx_1") {
				return { status: settleStatus, json: { error: "x" } };
			}
			return okResponder(path, body);
		});
		await writeMain(responseEntries("msg_a", SONNET, u(8, 8)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect((await readCursor()).assigned).toEqual({});
		await run("stop.mjs", stopInput());
		expect(
			settles()
				.filter((s) => s.status === 200)
				.map((s) => s.body.inputTokens),
		).toEqual([8]);

		// Same again, but the hold's settle answers 500: never retried.
		setStateDir(await mkdtemp(join(tmpdir(), "utcc-tx-state-")));
		setRequests([]);
		setNextTransfer(0);
		settleStatus = 500;
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post.stderr).toContain("claimed");
		expect(aborts().map((a) => a.body.transferId)).toEqual(["tx_1"]);
		await run("stop.mjs", stopInput());
		expect(settles().filter((s) => s.status === 200)).toHaveLength(0);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});
});

describe("estimate mode and the cursor", () => {
	it("STICKY: unreadable at PreToolUse → estimate; readable later → still estimate, never real", async () => {
		await startServer(okResponder);
		// No transcript file yet.
		const pre1 = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre1.code).toBe(0);
		expect(pre1.stderr).toContain("ESTIMATE");
		const post1 = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post1.stderr).toContain("settling at the ESTIMATE — transcript unreadable (ENOENT)");
		expect((await readCursor()).estimateMode).toBe(true);
		// The transcript appears, with usage that the estimate already stood for.
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9, 9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		expect(settles()).toHaveLength(2);
		for (const s of settles()) {
			expect(s.body).toMatchObject({
				inputTokens: TOOL_INPUT_ESTIMATE,
				outputTokens: 3,
				usageSource: "estimated",
			});
		}
		// The first hold could read no transcript: `unknown`. The second names the model of the
		// transcript it can read now, though it still settles at the estimate.
		expect(authorizes().map((a) => a.body.params)).toEqual([
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "transcript" },
		]);
		expect((await readCursor()).accounted).toEqual([]);
	});

	it("NO transcript path: the estimate is made sticky FIRST — a later hook that has the path never posts that agent's usage", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		const { transcript_path: _path, ...noPath } = preInput("tu_1");
		const pre = await run("pre-tool-use.mjs", noPath);
		const { transcript_path: _post, ...noPathPost } = postInput("tu_1");
		await run("post-tool-use.mjs", noPathPost);
		// Later hooks DO name the transcript: its usage was already settled at the estimate.
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["estimated", TOOL_INPUT_ESTIMATE],
			["estimated", TOOL_INPUT_ESTIMATE],
		]);
		// The first hold names no transcript: `unknown`. The later one names the model of the
		// transcript it is given, and still settles at the estimate.
		expect(authorizes().map((a) => a.body.params)).toEqual([
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "transcript" },
		]);
		expect(pre.stderr).toContain("no transcript path; this agent now settles at the ESTIMATE");
	});

	it("a sticky agent whose lock another hook HOLDS still settles at the estimate, and posts no transcript usage", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		// Sticky by a hook that named no transcript: only the marker records it, no cursor.
		const { transcript_path: _path, ...noPath } = preInput("tu_1");
		await run("pre-tool-use.mjs", noPath);
		const { transcript_path: _post, ...noPathPost } = postInput("tu_1");
		await run("post-tool-use.mjs", noPathPost);
		// Another hook holds the agent's lock for the whole next tool call: the marker
		// is read before the lock is tried, so the busy lock changes nothing.
		const lock = `${cursorPath()}.lock`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "another-hook");
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await rm(lock, { recursive: true, force: true });
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["estimated", TOOL_INPUT_ESTIMATE],
			["estimated", TOOL_INPUT_ESTIMATE],
		]);
		// The first hold names no transcript: `unknown`. The later one names the model of the
		// transcript it is given, and still settles at the estimate.
		expect(authorizes().map((a) => a.body.params)).toEqual([
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
			{ hook: "PreToolUse", tool_name: "Bash", modelSource: "transcript" },
		]);
	});

	it.each([
		["its directory cannot be made", "estimate"],
		["its name is taken by something that does not read back", `estimate/${SESSION}__main`],
	])(
		"estimate mode that cannot be RECORDED (%s) settles nothing at the estimate: the hold is given back",
		async (_why, dangling) => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
			// A dangling symlink: it reads as absent, and no marker can be written there.
			await mkdir(join(stateDir, "transcripts", "estimate"), { recursive: true, mode: 0o700 });
			await rm(join(stateDir, "transcripts", dangling), { recursive: true, force: true });
			await symlink(join(stateDir, "nowhere", "at-all"), join(stateDir, "transcripts", dangling));
			const { transcript_path: _path, ...noPath } = preInput("tu_1");
			const pre = await run("pre-tool-use.mjs", noPath);
			const { transcript_path: _post, ...noPathPost } = postInput("tu_1");
			await run("post-tool-use.mjs", noPathPost);
			// Settled at the estimate, this hold's usage could be posted again for real.
			expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
				["provider", 0],
			]);
			expect(pre.stderr).toContain("estimate mode could not be recorded");
			expect(pre.stderr).toContain("given back");
		},
	);

	it("a recorded estimate mode that cannot be READ posts nothing and settles nothing at the estimate", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		// Not a file: the marker can be neither read nor ruled out.
		await mkdir(join(stateDir, "transcripts", "estimate", `${SESSION}__main`), {
			recursive: true,
			mode: 0o700,
		});
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["provider", 0],
		]);
		expect(pre.stderr).toContain("estimate marker unreadable");
	});

	it("a cursor that records estimate mode without its marker gets one: losing the cursor later changes nothing", async () => {
		await startServer(okResponder);
		// Sticky the old way: in the cursor only.
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		await writeFile(
			cursorPath(),
			JSON.stringify({
				v: 2,
				byteOffset: 0,
				nextSeq: 0,
				partial: {},
				accounted: [],
				denied: [],
				assigned: {},
				authorizingAt: {},
				estimateMode: true,
				estimateReason: "transcript unreadable (EACCES)",
				lastModel: null,
				unresolved: {},
			}),
		);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await rm(cursorPath());
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.usageSource)).toEqual(["estimated"]);
	});

	it("estimate mode recorded while a hook waits for the lock: once it holds the lock, it posts nothing", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		// Another hook records this agent's estimate mode just as this one takes the
		// lock: after its first check, before anything it could post.
		const marker = join(stateDir, "transcripts", "estimate", `${SESSION}__main`);
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"), {
			NODE_OPTIONS: `--import=${join(import.meta.dirname, "helpers", "crash-at.mjs")}`,
			UT_CC_CRASH: "create|1|after",
			UT_CC_CRASH_ACTION: `write ${marker}`,
		});
		expect(pre.code).toBe(0);
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.usageSource)).toEqual(["estimated"]);
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "transcript",
		});
	});

	it("NO transcript path while another hook holds the agent's lock: nothing is recorded, the hold is given back", async () => {
		await startServer(okResponder);
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		await mkdir(`${cursorPath()}.lock`);
		await writeFile(join(`${cursorPath()}.lock`, "owner"), "another-hook");
		const { transcript_path: _path, ...noPath } = preInput("tu_1");
		const pre = await run("pre-tool-use.mjs", noPath);
		const { transcript_path: _post, ...noPathPost } = postInput("tu_1");
		await run("post-tool-use.mjs", noPathPost);
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["provider", 0],
		]);
		expect(pre.stderr).toContain("another hook holds the agent's lock");
		await expect(readdir(join(stateDir, "transcripts", "estimate"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("a STICKY agent stays sticky when its cursor is lost: the estimate marker lives outside the cursor", async () => {
		await startServer(okResponder);
		// No transcript file yet: sticky at the first hook.
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect((await readCursor()).estimateMode).toBe(true);
		await rm(cursorPath());
		// The transcript appears, holding the usage the estimate already stood for.
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.usageSource)).toEqual(["estimated", "estimated"]);
		expect(settles().map((s) => s.body.inputTokens)).not.toContain(9);
	});

	it("a CORRUPT cursor posts nothing and is left byte-identical", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		await mkdir(join(stateDir, "transcripts"), { mode: 0o700 });
		const corrupt = '{"v":1,"byteOffset":"not a number"';
		await writeFile(cursorPath(), corrupt);
		const stop = await run("stop.mjs", stopInput());
		expect(stop.code).toBe(0);
		expect(stop.stderr).toContain("corrupt");
		expect(requests).toEqual([]);
		// PreToolUse still governs the tool, with no window; its hold is given back
		// (an older server: settled at zero), never settled at the estimate.
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.stderr).toContain("corrupt");
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "transcript",
		});
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["provider", 0],
		]);
		expect(await readFile(cursorPath(), "utf-8")).toBe(corrupt);
	});

	it.each([
		[
			"a state dir writable by others",
			async () => {
				await mkdir(join(stateDir, "transcripts"));
				await chmod(join(stateDir, "transcripts"), 0o777);
			},
			() => chmod(join(stateDir, "transcripts"), 0o700),
		],
		[
			"a corrupt cursor",
			async () => {
				await mkdir(join(stateDir, "transcripts"), { mode: 0o700 });
				await writeFile(cursorPath(), "{");
			},
			() => rm(cursorPath()),
		],
		[
			"a corrupt cursor, seen while another hook holds its lock",
			async () => {
				await mkdir(join(stateDir, "transcripts"), { mode: 0o700 });
				await writeFile(cursorPath(), "{");
				await mkdir(`${cursorPath()}.lock`);
				await writeFile(join(`${cursorPath()}.lock`, "owner"), "another-hook");
			},
			async () => {
				await rm(`${cursorPath()}.lock`, { recursive: true });
				await rm(cursorPath());
			},
		],
	])(
		"%s, repaired later in the session: the usage is posted ONCE — the tool's hold was given back, not settled at the estimate",
		async (_cause, breakState, repair) => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
			await breakState();
			const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(pre.code).toBe(0);
			await run("post-tool-use.mjs", postInput("tu_1"));
			await repair();
			await run("stop.mjs", stopInput());
			// The hold back at zero (an older server), then msg_a at its real counts.
			// Settled at the estimate as well, msg_a's usage would be charged twice.
			expect(
				settles().map((s) => [s.body.usageSource, s.body.inputTokens, s.body.outputTokens]),
			).toEqual([
				["provider", 0, 0],
				["provider", 5, 5],
			]);
			expect(pre.stderr).toContain("given back");
		},
	);

	it("a cursor of an unknown version is corrupt too, not empty", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		await mkdir(join(stateDir, "transcripts"), { mode: 0o700 });
		const old = JSON.stringify({ accounted: [] });
		await writeFile(cursorPath(), old);
		await run("stop.mjs", stopInput());
		expect(requests).toEqual([]);
		expect(await readFile(cursorPath(), "utf-8")).toBe(old);
	});
});

describe("idempotency and concurrency", () => {
	it("a re-run settles nothing; a new message settles only itself", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 2, 3, 4)));
		await run("stop.mjs", stopInput());
		await run("stop.mjs", stopInput());
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "nobody" });
		expect(settles()).toHaveLength(1);
		await appendMain(responseEntries("msg_b", SONNET, u(5, 6, 7, 8)));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([1, 5]);
	});

	it("concurrent settle points never post the same message twice", async () => {
		await startServer(okResponder);
		await writeMain(
			Array.from({ length: 20 }, (_, i) => responseEntries(`msg_${i}`, SONNET, u(1, 1))).flat(),
		);
		await Promise.all(Array.from({ length: 6 }, () => run("stop.mjs", stopInput())));
		await run("stop.mjs", stopInput());
		const total = settles().reduce((sum, s) => sum + Number(s.body.inputTokens), 0);
		expect(total).toBe(20);
	});

	it("a live lock means busy; a STALE lock is reclaimed", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(2, 2)));
		await mkdir(join(stateDir, "transcripts"), { mode: 0o700 });
		const lock = `${cursorPath()}.lock`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "another-hook");
		const busy = await run("stop.mjs", stopInput());
		expect(busy.stderr).toContain("lock");
		expect(requests).toEqual([]);
		// The holder crashed two minutes ago.
		const old = new Date(Date.now() - 120_000);
		await utimes(lock, old, old);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([2]);
		// Reclaimed, then released: no lock and no stale leftovers remain.
		expect((await readdir(join(stateDir, "transcripts"))).sort()).toEqual([
			`${SESSION}__main.json`,
			"claims",
			"since",
			"since-session",
		]);
	});

	it("a stale lock is reclaimed ONCE: a late reclaimer never removes its replacement, and two at once never both win", async () => {
		// The interleavings need one process (tests/helpers/lock-probe.mjs): whole
		// hook processes cannot be made to hit them.
		const dir = await mkdtemp(join(tmpdir(), "utcc-tx-lock-"));
		const { stdout } = await promisify(execFile)(process.execPath, [
			join(import.meta.dirname, "helpers", "lock-probe.mjs"),
			dir,
		]);
		expect(JSON.parse(stdout)).toEqual({
			first: true,
			late: false,
			ownerAfterLate: "A",
			// One holder: the second reclaimer waits out the first's mutex, then finds
			// the lock no longer the one it judged stale.
			won: [true, false],
			ownerAfterRace: "B",
		});
	});
});

describe("hardening", () => {
	it("a server slower than the per-call timeout: every hook exits 0 in < 12 s, the breaker opens, and no id is lost", async () => {
		// Past every call's timeout: 5 s, and the authorize's 6.5 s (AUTHORIZE_TIMEOUT_MS, lib.mjs).
		setDelayMs(7_000);
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		await writeSubagent("a1", "Plan", responseEntries("msg_s", SONNET, u(2, 2), sub("a1")));
		// A zero-usage transcript hold, so PostToolUse has a settle to time out on.
		await writeFile(
			join(stateDir, `${SESSION}__main__tu_z.json`),
			JSON.stringify({
				toolUseId: "tu_z",
				transferId: "tx_z",
				agentId: "main",
				usage: "transcript",
				holdModel: SONNET,
				assignedIds: [],
			}),
		);
		const hooks: Array<[string, Record<string, unknown>, Record<string, string>]> = [
			["pre-tool-use.mjs", preInput("tu_1"), { UT_FAIL_OPEN: "1" }],
			["pre-tool-use.mjs", preInput("tu_2", { agent_id: "a1" }), { UT_FAIL_OPEN: "1" }],
			["post-tool-use.mjs", postInput("tu_z"), {}],
			["subagent-stop.mjs", { ...stopInput(), agent_id: "a1" }, {}],
			["stop.mjs", stopInput(), {}],
		];
		for (const [hook, input, env] of hooks) {
			const started = Date.now();
			const result = await run(hook, input, env);
			expect(result.code, hook).toBe(0);
			expect(Date.now() - started, hook).toBeLessThan(12_000);
		}
		for (const agent of ["main", "a1"]) {
			const cursor = await readCursor(agent);
			expect(cursor.accounted, agent).toEqual([]);
			expect(cursor.assigned, agent).toEqual({});
		}
		// Its routes timed out while /v1/health answered, which clears nothing: the breaker opened,
		// and the hooks after it left the server alone. The messages wait, deferred, not lost.
		const breaker = join(
			passwdHomeFor({ UT_CC_STATE_DIR: stateDir }),
			".local",
			"state",
			"usertrust",
			"breaker",
			`${createHash("sha256").update(`http://127.0.0.1:${port}`).digest("hex").slice(0, 16)}.json`,
		);
		expect(typeof JSON.parse(await readFile(breaker, "utf-8")).openUntil).toBe("number");
		// Once the server answers again and the breaker's minute is over, both messages post.
		await writeFile(
			breaker,
			JSON.stringify({ openUntil: Date.now() - 1, openedAt: Date.now() - 61_000, timeouts: [] }),
			{ mode: 0o600 },
		);
		setDelayMs(0);
		await run("stop.mjs", stopInput());
		expect(
			requests
				.filter((r) => r.path === "/v1/settle" && r.status === 200 && r.body.inputTokens !== 0)
				.map((r) => r.body.inputTokens)
				.sort(),
		).toEqual([1, 2]);
	}, 60_000);

	it("a delayed answer that outlives its test never reaches the responder: the next test's transfer ids stay its own", async () => {
		let answered = 0;
		setDelayMs(300);
		await startServer((path, body) => {
			answered += 1;
			return okResponder(path, body);
		});
		// A request still waiting out its delay when its test ends...
		const late = fetch(`http://127.0.0.1:${port}/v1/authorize`, {
			method: "POST",
			body: "{}",
		}).catch(() => null);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// ...and what the next test's beforeEach does meanwhile: a new log, ids from 1.
		setRequests([]);
		setNextTransfer(0);
		setDelayMs(0);
		await late;
		expect(answered).toBe(0);
		expect(nextTransfer).toBe(0);
		expect(requests).toEqual([]);
	});

	it("a state dir writable by others is not trusted: nothing is posted, nothing settled at the estimate", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
		const dir = join(stateDir, "transcripts");
		await mkdir(dir);
		await chmod(dir, 0o777);
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.code).toBe(0);
		expect(pre.stderr).toContain("writable by group or others");
		// The session's model-switch record cannot be trusted here, nor its absence: a switch to a
		// dearer model may be hidden, so the newest response's model is not taken (`unknown`).
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "unknown",
		});
		await run("post-tool-use.mjs", postInput("tu_1"));
		const stop = await run("stop.mjs", stopInput());
		expect(stop.stderr).toContain("writable by group or others");
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["provider", 0],
		]);
		expect(await readdir(dir)).toEqual([]);
	});

	it("an agent_id that would escape the subagents dir reads nothing", async () => {
		await startServer(okResponder);
		await writeMain([]);
		// Where a naive join of `agent-${id}.jsonl` would land for this id.
		const evil = "x/../../escape";
		await mkdir(join(projectDir, SESSION), { recursive: true });
		await writeFile(
			join(projectDir, SESSION, "escape.jsonl"),
			`${responseEntries("msg_e", SONNET, u(9, 9)).join("\n")}\n`,
		);
		const stop = await run("subagent-stop.mjs", { ...stopInput(), agent_id: evil });
		expect(stop.code).toBe(0);
		expect(requests).toEqual([]);
		await run("pre-tool-use.mjs", preInput("tu_1", { agent_id: evil }));
		expect(authorizes()[0]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "unknown",
		});
		expect(await readdir(join(stateDir, "transcripts")).catch(() => [])).toEqual([]);
	});

	it("per-id MAX: an appended <synthetic> zero entry with the same id neither lowers nor exempts it", async () => {
		await startServer(okResponder);
		await writeMain([
			...responseEntries("msg_a", SONNET, u(12, 34, 56, 78)),
			JSON.stringify({
				type: "assistant",
				sessionId: SESSION,
				message: {
					id: "msg_a",
					model: "<synthetic>",
					stop_reason: "stop_sequence",
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				},
			}),
		]);
		await run("stop.mjs", stopInput());
		expect(authorizes()[0]?.body.model).toBe(SONNET);
		expect(settles()[0]?.body).toMatchObject({
			inputTokens: 12,
			outputTokens: 34,
			cacheReadTokens: 56,
			cacheWriteTokens: 78,
		});
	});

	it("the <synthetic> exemption needs ALL-zero usage, not just the first entry's model", async () => {
		await startServer(okResponder);
		await writeMain([
			// First seen as a zero-usage <synthetic> entry, still incomplete.
			JSON.stringify({
				type: "assistant",
				message: {
					id: "msg_x",
					model: "<synthetic>",
					stop_reason: null,
					usage: { input_tokens: 0 },
				},
			}),
			...responseEntries("msg_x", SONNET, u(6, 6), {}, { partials: 0 }),
		]);
		await run("stop.mjs", stopInput());
		expect(authorizes()[0]?.body.model).toBe(SONNET);
		expect(settles()[0]?.body).toMatchObject({ inputTokens: 6, outputTokens: 6 });
	});

	it("a message first seen as <synthetic>, or with no model, is priced under the REAL model a later entry names — window and remainder, across hooks", async () => {
		await startServer(okResponder);
		const placeholder = (id: string, model?: string) =>
			JSON.stringify({
				type: "assistant",
				message: { id, model, stop_reason: null, usage: { input_tokens: 0 } },
			});
		// One hook sees only the placeholders: nothing is complete, nothing is posted.
		await writeMain([placeholder("msg_x", "<synthetic>"), placeholder("msg_y")]);
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect((await readCursor()).partial).toMatchObject({
			msg_x: { model: "<synthetic>", synthetic: true },
			msg_y: { model: "unknown", synthetic: false },
		});
		// A later hook reads the real entries: the window is SONNET's, the remainder HAIKU's.
		await appendMain([
			...responseEntries("msg_x", SONNET, u(6, 6), {}, { partials: 0 }),
			...responseEntries("msg_y", HAIKU, u(7, 7), {}, { partials: 0 }),
		]);
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		// The authorizes that carried messages: model, and how many.
		const carried = authorizes()
			.map((a) => [a.body.model, (a.body.params as { messages?: number }).messages])
			.filter(([, messages]) => messages !== undefined);
		expect(carried).toEqual([
			[SONNET, 1],
			[HAIKU, 1],
		]);
		expect(
			settles()
				.filter((s) => s.body.inputTokens !== 0)
				.map((s) => s.body.inputTokens),
		).toEqual([6, 7]);
	});

	it("the model id is sent EXACTLY as the transcript wrote it: pricing looks it up verbatim", async () => {
		await startServer(okResponder);
		const LOCAL = "llama3.3:70b";
		const VERTEX = "claude-sonnet-4@20250514";
		const ROUTED = "meta-llama/Llama-3.3-70B-Instruct";
		await writeMain([
			...responseEntries("msg_a", LOCAL, u(3, 3)),
			...responseEntries("msg_b", VERTEX, u(4, 4)),
			...responseEntries("msg_c", ROUTED, u(5, 5)),
		]);
		// The window (msg_a), then the remainder per model (msg_b, msg_c) — each
		// read back from the cursor the earlier hook saved.
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		// A tool-only hold is authorized at the agent's last model.
		await run("pre-tool-use.mjs", preInput("tu_2"));
		expect(authorizes().map((a) => a.body.model)).toEqual([LOCAL, VERTEX, ROUTED, ROUTED]);
		expect((await readCursor()).lastModel).toBe(ROUTED);
	});

	it("a model id that is not printable text is sent as `unknown` — never rewritten into another id", async () => {
		await startServer(okResponder);
		await writeMain([
			...responseEntries("msg_a", "claude-sonnet-4-6\u001b[2K", u(3, 3)),
			...responseEntries("msg_b", `m${"x".repeat(256)}`, u(4, 4)),
		]);
		await run("stop.mjs", stopInput());
		expect(authorizes().map((a) => a.body.model)).toEqual(["unknown"]);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([7]);
	});

	it("never prices Claude Code's synthetic placeholder messages", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_s", "<synthetic>", u(0, 0), {}, { partials: 0 }));
		await run("stop.mjs", stopInput());
		expect(requests).toEqual([]);
		expect((await readCursor()).accounted).toEqual(["msg_s"]);
	});

	it("incremental read: only past the last newline; a truncated file is re-read from 0", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		await run("stop.mjs", stopInput());
		const size = (await readFile(mainTranscript)).length;
		expect((await readCursor()).byteOffset).toBe(size);
		// Half a line: not consumed.
		const [line] = responseEntries("msg_b", SONNET, u(2, 2), {}, { partials: 0 });
		await appendFile(mainTranscript, line?.slice(0, 40) ?? "");
		await run("stop.mjs", stopInput());
		expect((await readCursor()).byteOffset).toBe(size);
		await appendFile(mainTranscript, `${line?.slice(40)}\n`);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([1, 2]);
		// Replaced by a SHORTER file: re-read from 0; accounted ids are not re-posted.
		const shorter = [
			...responseEntries("msg_a", SONNET, u(1, 1), {}, { partials: 0 }),
			...responseEntries("msg_c", SONNET, u(3, 3), {}, { partials: 0 }),
		];
		await writeFile(mainTranscript, `${shorter.join("\n")}\n`);
		expect((await readFile(mainTranscript)).length).toBeLessThan(size);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([1, 2, 3]);
	});

	it("a long unread tail is read in bounded steps: each hook reads on from where the last stopped", async () => {
		await startServer(okResponder);
		await writeSparseMain(70, 1 << 20, responseEntries("msg_a", SONNET, u(5, 5)));
		await run("stop.mjs", stopInput());
		// The first hook stopped at the first line end 64 MiB in: msg_a is unread.
		expect(settles()).toEqual([]);
		expect((await readCursor()).byteOffset).toBe(userLine.length + 1 + 64 * (1 << 20));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([5]);
		expect((await readCursor()).byteOffset).toBe((await stat(mainTranscript)).size);
	});

	it("a line over 16 MiB is skipped unread, with a note; the lines after it are read", async () => {
		await startServer(okResponder);
		await writeSparseMain(1, 17 << 20, responseEntries("msg_a", SONNET, u(5, 5)));
		const stop = await run("stop.mjs", stopInput());
		expect(stop.stderr).toContain("skipped 1 transcript line(s) over 16 MiB, unread");
		expect(settles().map((s) => s.body.inputTokens)).toEqual([5]);
	});

	it("leaves a message that is still streaming for the next settle point", async () => {
		await startServer(okResponder);
		await writeMain([
			...responseEntries("msg_a", SONNET, u(1, 10)),
			...responseEntries("msg_b", SONNET, u(2, 99), {}, { complete: false }),
		]);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.outputTokens)).toEqual([10]);
		// msg_b completes later; only it is settled, at its FINAL output.
		await appendMain(responseEntries("msg_b", SONNET, u(2, 99), {}, { partials: 0 }));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.outputTokens)).toEqual([10, 99]);
	});
});

describe("the final response, written after Stop — SessionEnd and a bounded wait", () => {
	const endInput = () => ({
		...stopInput(),
		hook_event_name: "SessionEnd",
		reason: "prompt_input_exit",
	});
	// SessionEnd's budget is Claude Code's (lib.mjs `sessionEndBudgetMs`). These
	// tests always set it, so a value in the runner's own environment cannot change
	// them: unset (the 1.5 s default) unless a test gives it more.
	const DEFAULT_BUDGET = { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "" };
	const end = (env: Record<string, string> = DEFAULT_BUDGET) =>
		run("session-end.mjs", endInput(), env);
	const STOP_GAVE_UP = "the turn's final response was not in the transcript by the end of the wait";

	it("hooks.json registers SessionEnd, beside the five hooks before it", async () => {
		const hooks = JSON.parse(await readFile(join(HOOKS, "hooks.json"), "utf-8")) as {
			hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number }> }>>;
		};
		// SessionStart announces the mode (see mode.test.ts).
		expect(Object.keys(hooks.hooks).sort()).toEqual(
			["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStop"].sort(),
		);
		const sessionEnd = hooks.hooks.SessionEnd?.[0]?.hooks[0];
		expect(sessionEnd?.command).toContain('hooks/launch.mjs" session-end');
		// Its own timeout does not raise Claude Code's SessionEnd budget. It bounds the
		// hook once CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS has raised that, so it must
		// not cut into the most the plugin uses of it (10 s).
		expect(sessionEnd?.timeout).toBeGreaterThanOrEqual(10);
	});

	it("a final answer the transcript did not yet hold at Stop is posted at SessionEnd — once, within the default budget", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		await run("stop.mjs", stopInput());
		// The last turn's answer reaches the transcript only after Stop has run: no
		// later turn will ever pick it up.
		await appendMain(responseEntries("msg_final", SONNET, u(7, 7), {}, { text: "all done" }));
		const ended = await end();
		expect(ended.code).toBe(0);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3, 7]);
		// Nothing is posted twice: not by another SessionEnd, nor by a Stop.
		await end();
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3, 7]);
	});

	it("Stop waits — boundedly — for the final response its input names, and posts it itself", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		await run("stop.mjs", stopInput());
		const stop = run("stop.mjs", { ...stopInput(), last_assistant_message: "all done" });
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await appendMain(responseEntries("msg_final", SONNET, u(7, 7), {}, { text: "all done" }));
		const stopped = await stop;
		expect(stopped.code).toBe(0);
		expect(stopped.stderr).not.toContain(STOP_GAVE_UP);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3, 7]);
		// SessionEnd then finds nothing new: no second post.
		await end();
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3, 7]);
	});

	it("the wait is bounded: a final response that never arrives costs Stop about 2 s, then it goes on — and says so", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		const started = Date.now();
		const stop = await run("stop.mjs", { ...stopInput(), last_assistant_message: "never written" });
		const took = Date.now() - started;
		expect(stop.code).toBe(0);
		expect(took).toBeGreaterThanOrEqual(1_900);
		expect(took).toBeLessThan(8_000);
		expect(stop.stderr).toContain(STOP_GAVE_UP);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3]);
	});

	it("SubagentStop waits for the subagent's final response the same way", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await writeSubagent("a1", "Plan", responseEntries("msg_s1", SONNET, u(2, 2), sub("a1")));
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "a1" });
		const stop = run("subagent-stop.mjs", {
			...stopInput(),
			agent_id: "a1",
			last_assistant_message: "plan ready",
		});
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await appendFile(
			join(projectDir, SESSION, "subagents", "agent-a1.jsonl"),
			`${responseEntries("msg_s2", SONNET, u(5, 5), sub("a1"), { text: "plan ready" }).join("\n")}\n`,
		);
		const stopped = await stop;
		expect(stopped.code).toBe(0);
		expect(stopped.stderr).not.toContain("final response was not in");
		expect(settles().map((s) => s.body.inputTokens)).toEqual([2, 5]);
	});

	it("SubagentStop says so when the subagent's final response never arrives", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await writeSubagent("a1", "Plan", responseEntries("msg_s1", SONNET, u(2, 2), sub("a1")));
		const stop = await run("subagent-stop.mjs", {
			...stopInput(),
			agent_id: "a1",
			last_assistant_message: "never written",
		});
		expect(stop.code).toBe(0);
		expect(stop.stderr).toContain(
			"a1's final response was not in its transcript by the end of the wait",
		);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([2]);
	});

	it("SessionEnd waits, within its budget, for a lock a finishing Stop still holds", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		const lock = `${cursorPath()}.lock`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "a-finishing-stop");
		const released = new Promise((resolve) =>
			setTimeout(() => void rm(lock, { recursive: true, force: true }).then(resolve), 800),
		);
		// A budget raised to 10 s: a fifth of it outlasts the 800 ms hold.
		const ended = await end({ CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "10000" });
		await released;
		expect(ended.code).toBe(0);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3]);
	});

	it("…but only a fifth of its budget: under the default, a lock held longer is left to the next Stop", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		const lock = `${cursorPath()}.lock`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "a-finishing-stop");
		const released = new Promise((resolve) =>
			setTimeout(() => void rm(lock, { recursive: true, force: true }).then(resolve), 1_500),
		);
		const started = Date.now();
		const ended = await end();
		const took = Date.now() - started;
		expect(ended.code).toBe(0);
		// Not the 3 s it used to wait: the budget is 1.5 s in all.
		expect(took).toBeLessThan(2_500);
		expect(ended.stderr).toContain("a concurrent hook holds this agent's lock");
		expect(settles()).toEqual([]);
		await released;
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3]);
	});

	it("SessionEnd keeps to its budget: against a server too slow for it, it gives up cleanly — and CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS gives it the time", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(3, 3)));
		await run("stop.mjs", stopInput());
		await appendMain(responseEntries("msg_final", SONNET, u(7, 7), {}, { text: "all done" }));
		// Every authorize and settle now takes 500 ms: more than a call may take
		// within 1.5 s, which holds a probe, an authorize, a settle and a reserve.
		setDelayMs(500);
		const started = Date.now();
		const tight = await end();
		const took = Date.now() - started;
		expect(tight.code).toBe(0);
		expect(took).toBeLessThan(2_500);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3]);
		// The same session, with the budget the variable gives: posted, once.
		const roomy = await end({ CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "6000" });
		expect(roomy.code).toBe(0);
		expect(settles().map((s) => s.body.inputTokens)).toEqual([3, 7]);
	});
});

// `make(n)` builds an input of size `n` and gives what reads it, and reading twice
// that input takes at most three times as long: a linear reader takes about twice,
// a quadratic one about four. `n` doubles (up to 64 times) until one read takes
// 25 ms. Both inputs are then built, read once, and kept, so each size is timed
// with the same heap. A sample makes the same number of reads at both sizes,
// enough for a sample at `n` to take 50 ms, so a garbage collection's pause is a
// small part of it. Samples alternate between the sizes, so a slow moment slows
// both, and each time is the least of five. A ratio over three is measured again
// from both inputs built anew, and only a second over three fails: a moment's load
// seldom slows both, and a quadratic reader is over three each time. Each
// measurement taken again is printed, marked `[linear-confirm]`. A ratio, unlike a
// time limit, holds on a slow runner and under coverage.
function expectLinear(name: string, make: (n: number) => () => unknown, n: number): void {
	const timed = (read: () => unknown, reads: number): number => {
		const started = performance.now();
		for (let i = 0; i < reads; i++) read();
		return performance.now() - started;
	};
	let size = n;
	let read = make(size);
	read();
	let one = timed(read, 1);
	while (one < 25 && size < n * 64) {
		size *= 2;
		read = make(size);
		read();
		one = timed(read, 1);
	}
	const large = make(2 * size);
	large();
	let reads = Math.max(1, Math.ceil(50 / Math.max(one, 0.01)));
	while (timed(read, reads) < 50) reads *= 2;
	const ratio = (small: () => unknown, big: () => unknown): [number, string] => {
		let once = Number.POSITIVE_INFINITY;
		let twice = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 5; i++) {
			once = Math.min(once, timed(small, reads));
			twice = Math.min(twice, timed(big, reads));
		}
		const times = `${once.toFixed(1)} ms at ${size}, ${twice.toFixed(1)} ms at ${2 * size}, ${reads} reads a sample`;
		return [twice / once, `${(twice / once).toFixed(2)} (${times})`];
	};
	const [first, firstTimes] = ratio(read, large);
	if (first <= 3) return;
	const small = make(size);
	small();
	const big = make(2 * size);
	big();
	const [second, times] = ratio(small, big);
	console.log(`[linear-confirm] ${name}: ${firstTimes}, then ${times}`);
	expect(second, `${name}: ${firstTimes}, then ${times}`).toBeLessThanOrEqual(3);
}

describe("the remainder's grouping by model", () => {
	// A long outage's claimed-but-unposted backlog: one model, a few of another.
	const backlogOf = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			id: `msg_${i}`,
			model: i % 1_000 === 999 ? HAIKU : SONNET,
		}));

	it("groups a 50,000-message backlog in order, within a fifth of SessionEnd's 1.5 s budget", async () => {
		// @ts-expect-error TS7016: the hooks are plain .mjs, without type declarations.
		const { groupByModel } = await import("../hooks/transcript.mjs");
		const backlog = backlogOf(50_000);
		// The remainder is grouped in SessionEnd, whose budget is 1.5 s by default
		// (session-end.mjs). This is a budget, not a claim about growth: a grouping
		// that is linear but slow passes the ratio below and still spends the budget.
		// The hook groups the backlog once, so the first grouping is the one timed. It
		// takes a few milliseconds, under coverage too, about a hundredth of this bound.
		const started = performance.now();
		const groups = groupByModel(backlog) as Map<string, Array<{ id: string }>>;
		const took = performance.now() - started;
		expect(took, `grouped 50,000 in ${took.toFixed(1)} ms`).toBeLessThan(300);
		expect([...groups.keys()]).toEqual([SONNET, HAIKU]);
		expect(groups.get(SONNET)?.length).toBe(49_950);
		expect(groups.get(SONNET)?.[1_000]?.id).toBe("msg_1001");
		const haiku = groups.get(HAIKU)?.map((m) => m.id) ?? [];
		expect(haiku.slice(0, 2)).toEqual(["msg_999", "msg_1999"]);
	});

	it("is linear: twice the backlog takes at most three times as long", async () => {
		// @ts-expect-error TS7016: the hooks are plain .mjs, without type declarations.
		const { groupByModel } = await import("../hooks/transcript.mjs");
		// Appending in place is linear. Copying a model's array for every message, as
		// the remainder once did, is quadratic, and took seconds at 50,000 messages:
		// every settle point would spend its budget here before posting anything.
		// One grouping takes a few milliseconds, so the size stops at its cap: 128,000
		// against 256,000. At 320,000 against 640,000 this linear code measured up to
		// 3.2 times as long, most likely as the larger backlog outgrows the caches.
		expectLinear(
			"groupByModel",
			(n) => {
				const backlog = backlogOf(n);
				return () => groupByModel(backlog);
			},
			2_000,
		);
	}, 60_000);
});

describe("per-subagent attribution", () => {
	it("Stop splits the ledger into main and each subagent, tagged with id and type", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_m", SONNET, u(1, 1)));
		await writeSubagent("a1", "Explore", responseEntries("msg_s1", HAIKU, u(2, 2), sub("a1")));
		await writeSubagent(
			"a2",
			"general-purpose",
			responseEntries("msg_s2", SONNET, u(3, 3), sub("a2")),
		);
		await run("stop.mjs", stopInput());
		const tags = authorizes()
			.map((a) => `${(a.body.params as { agent_type: string }).agent_type}:${a.body.actor}`)
			.sort();
		expect(tags).toEqual([
			`Explore:claude-code:${SESSION}:Explore:a1`,
			`general-purpose:claude-code:${SESSION}:general-purpose:a2`,
			`main:claude-code:${SESSION}:main:main`,
		]);
		// No content leaves the machine on a remainder settle.
		for (const a of authorizes()) expect(a.body.messages).toBeUndefined();
	});

	it("SubagentStop settles ONLY the stopping subagent, and Stop does not repeat it", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_m", SONNET, u(1, 1)));
		await writeSubagent("a1", null, responseEntries("msg_s1", SONNET, u(2, 2), sub("a1")));
		await writeSubagent("a2", "Plan", responseEntries("msg_s2", SONNET, u(3, 3), sub("a2")));
		await run("subagent-stop.mjs", { ...stopInput(), agent_id: "a1", agent_type: "Explore" });
		expect(authorizes().map((a) => a.body.actor)).toEqual([`claude-code:${SESSION}:Explore:a1`]);
		await run("stop.mjs", stopInput());
		expect(
			settles()
				.map((s) => s.body.inputTokens)
				.sort(),
		).toEqual([1, 2, 3]);
	});
});

describe("estimate holds", () => {
	async function seedHold(agentId: string, toolUseId: string, transferId: string) {
		await writeFile(
			join(stateDir, `${SESSION}__${agentId}__${toolUseId}.json`),
			JSON.stringify({ toolUseId, transferId, agentId, estimatedInputTokens: 4 }),
		);
	}

	describe("a settle that cannot reach its hold: a clean 404 is charged once afresh; anything ambiguous never is", () => {
		const env = { UT_CC_USAGE: "estimate" };
		const notFound = { status: 404, json: { error: "not_found", reason: "unknown transferId" } };
		/** A ledger: an authorize mints tx_N; `fault` answers the FIRST settle of tx_1, posted or not. */
		function ledger(
			fault:
				| "expired"
				| "posted-then-lost"
				| "posted-then-500"
				| "unposted-500"
				| "settled-false"
				| "409-in-progress"
				| "409-hold-active"
				| "429-rate-limited",
		) {
			const charged: string[] = [];
			const responder: Responder = (path, body) => {
				if (path === "/v1/authorize") {
					setNextTransfer(nextTransfer + 1);
					return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
				}
				const id = String(body.transferId);
				if (path === "/v1/settle") {
					if (id === "tx_1" && fault === "expired") return notFound;
					if (id === "tx_1" && fault === "unposted-500")
						return { status: 500, json: { error: "internal" } };
					// A newer server's transient settle answers: nothing settled, nothing recorded.
					if (id === "tx_1" && fault === "409-in-progress")
						return { status: 409, json: { error: "settle_in_progress", transferId: id } };
					if (id === "tx_1" && fault === "409-hold-active")
						return { status: 409, json: { error: "hold_active", transferId: id } };
					if (id === "tx_1" && fault === "429-rate-limited")
						return { status: 429, json: { error: "rate_limited" } };
					charged.push(id);
					if (id === "tx_1" && fault === "posted-then-lost") return { status: 0, json: null };
					if (id === "tx_1" && fault === "posted-then-500")
						return { status: 500, json: { error: "internal" } };
					if (id === "tx_1" && fault === "settled-false")
						return { status: 200, json: { settled: false, transferId: id } };
					return { status: 200, json: { settled: true, transferId: id } };
				}
				return { status: 200, json: { released: true, aborted: true } };
			};
			return { responder, charged };
		}
		const play = async () => {
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			const post = await run("post-tool-use.mjs", postInput("tu_1", { tool_name: "Bash" }), env);
			await run("stop.mjs", stopInput(), env);
			return post;
		};

		it("a 404 `unknown transferId` (the hold expired at a permission prompt) is charged exactly once, on a fresh hold", async () => {
			const { responder, charged } = ledger("expired");
			await startServer(responder);
			const post = await play();
			expect(requests.map((r) => [r.path, r.body.transferId ?? null, r.status])).toEqual([
				["/v1/authorize", null, 200],
				["/v1/settle", "tx_1", 404],
				["/v1/authorize", null, 200],
				["/v1/settle", "tx_2", 200],
			]);
			// The replacement is authorized at the expired hold's model: its transcript's newest.
			expect(authorizes()[1]?.body).toMatchObject({
				model: SONNET,
				estimatedInputTokens: TOOL_INPUT_ESTIMATE,
				maxOutputTokens: TOOL_OUTPUT_HOLD,
				params: { hook: "PostToolUse", tool_name: "Bash", replaces: "tx_1" },
				actor: `claude-code:${SESSION}`,
			});
			expect(settles()[1]?.body).toEqual({
				transferId: "tx_2",
				inputTokens: 4,
				outputTokens: 3,
				usageSource: "estimated",
			});
			expect(charged).toEqual(["tx_2"]);
			expect(post.stderr).toContain("charging this call once on tx_2");
			expect(await holdFiles()).toEqual([]);
		});

		for (const [fault, what] of [
			["posted-then-lost", "posted, its answer lost (no answer, a timeout)"],
			["posted-then-500", "posted, then answered 500"],
			["unposted-500", "not posted, answered 500"],
			["settled-false", "answered settled: false"],
			["409-in-progress", "answered 409 settle_in_progress (another settle owns the id)"],
			["409-hold-active", "answered 409 hold_active (the hold is still held)"],
			["429-rate-limited", "answered 429 rate_limited (nothing recorded)"],
		] as const) {
			it(`a settle ${what} is never re-authorized and never settled again — charged at most once`, async () => {
				const { responder, charged } = ledger(fault);
				await startServer(responder);
				await play();
				expect(authorizes()).toHaveLength(1);
				expect(settles().map((s) => s.body.transferId)).toEqual(["tx_1"]);
				expect(charged.length).toBeLessThanOrEqual(1);
				// Left settle-attempted (.settling) by PostToolUse, then given back at Stop —
				// released, never settled — and forgotten: no hold file outlives the session.
				const givenBack = requests.filter(
					(r) =>
						(r.path === "/v1/release" || r.path === "/v1/abort") && r.body.transferId === "tx_1",
				);
				expect(givenBack).toHaveLength(fault === "settled-false" ? 0 : 1);
				expect(await holdStateFiles()).toEqual([]);
			});
		}

		it("its diagnostics never carry a control character from the server's transferIds: an id carrying one is refused, never echoed", async () => {
			let minted = 0;
			await startServer((path) => {
				if (path === "/v1/authorize") {
					minted += 1;
					// tx_1 is a valid id; every later one carries control characters.
					const transferId = minted === 1 ? "tx_1" : `tx_${minted}${HOSTILE}`;
					return { status: 200, json: { transferId, estimatedCost: 1 } };
				}
				// tx_1 expired before its settle, so PostToolUse asks for a fresh hold.
				if (path === "/v1/settle") return notFound;
				return { status: 200, json: { released: true } };
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
			const post = await run("post-tool-use.mjs", postInput("tu_1", { tool_name: "Bash" }), env);
			expect(post.stderr).toContain("its fresh hold's transferId is not a valid id");
			const next = await run("pre-tool-use.mjs", preInput("tu_2"), env);
			expect(next.stderr).toContain("its transferId is not a valid id");
			expect(`${pre.stderr}${post.stderr}${next.stderr}`).not.toMatch(CONTROL);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("a host that sends no tool_use_id: a hold whose settle went unanswered is never taken again — each call charged once, at ITS OWN usage", async () => {
			// Like the server: a settle posts a pending hold and forgets it; one it does
			// not know is a 404. tx_1's settle posts, and its answer is lost.
			const pending = new Set<string>();
			const charged: Array<{ id: string; inputTokens: unknown; outputTokens: unknown }> = [];
			await startServer((path, body) => {
				if (path === "/v1/authorize") {
					setNextTransfer(nextTransfer + 1);
					pending.add(`tx_${nextTransfer}`);
					return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
				}
				const id = String(body.transferId);
				if (!pending.delete(id)) return notFound;
				if (path === "/v1/settle") {
					charged.push({ id, inputTokens: body.inputTokens, outputTokens: body.outputTokens });
					return id === "tx_1"
						? { status: 0, json: null }
						: { status: 200, json: { settled: true, transferId: id } };
				}
				return { status: 200, json: { released: true, aborted: true } };
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			const command = (k: number) => "x".repeat(40 * k);
			const response = (k: number) => "y".repeat(100 * k);
			const tokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));
			for (const k of [1, 2, 3]) {
				await run(
					"pre-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_input: { command: command(k) } },
					env,
				);
				await run(
					"post-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_response: response(k) },
					env,
				);
			}
			await run("stop.mjs", stopInput(), env);
			expect(authorizes()).toHaveLength(3);
			expect(charged).toEqual(
				[1, 2, 3].map((k) => ({
					id: `tx_${k}`,
					inputTokens: tokens(JSON.stringify({ command: command(k) })),
					outputTokens: tokens(JSON.stringify(response(k))),
				})),
			);
			// tx_1 was given back at Stop (a 404: it posted), never settled again.
			expect(requests.filter((r) => r.body.transferId === "tx_1").map((r) => r.path)).toEqual([
				"/v1/settle",
				expect.stringMatching(/^\/v1\/(release|abort)$/),
			]);
			expect(await holdStateFiles()).toEqual([]);
		});

		/**
		 * A hold file as an earlier release wrote it: no `gate` mark (or `mark`, when a
		 * test gives one), an input estimate of 5 000, and older than any hold the test
		 * records, so it heads the queue.
		 */
		async function seedLegacyHold(transferId: string, toolUseId: string | null, mark?: unknown) {
			const path = join(stateDir, `${SESSION}__main__${toolUseId ?? transferId}.json`);
			await writeFile(
				path,
				JSON.stringify({
					...(mark === undefined ? {} : { gate: mark }),
					toolUseId,
					transferId,
					agentId: "main",
					estimatedInputTokens: 5000,
				}),
			);
			const minuteAgo = new Date(Date.now() - 60_000);
			await utimes(path, minuteAgo, minuteAgo);
		}

		for (const [mark, what] of [
			[undefined, "no mark"],
			[2, "gate: 2, a later format"],
		] as const) {
			for (const calls of [1, 2]) {
				it(`after an upgrade, with no tool_use_id: an earlier release's POSTED hold (${what}) is never paired, settled again or re-authorized; ${calls} call(s), each charged once at its OWN estimate`, async () => {
					// The earlier release settled tx_L. The settle POSTED and its answer was
					// lost, so that release kept the .json. The server has forgotten tx_L, so
					// any settle or release of it answers 404.
					const pending = new Set<string>();
					const charged: Array<{ id: string; inputTokens: unknown; outputTokens: unknown }> = [];
					await startServer((path, body) => {
						if (path === "/v1/authorize") {
							setNextTransfer(nextTransfer + 1);
							pending.add(`tx_${nextTransfer}`);
							return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
						}
						const id = String(body.transferId);
						if (!pending.delete(id)) return notFound;
						if (path === "/v1/settle") {
							charged.push({ id, inputTokens: body.inputTokens, outputTokens: body.outputTokens });
							return { status: 200, json: { settled: true, transferId: id } };
						}
						return { status: 200, json: { released: true, aborted: true } };
					});
					await seedLegacyHold("tx_L", null, mark);
					await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
					const command = (k: number) => "x".repeat(40 * k);
					const response = (k: number) => "y".repeat(100 * k);
					const tokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));
					for (let k = 1; k <= calls; k += 1) {
						await run(
							"pre-tool-use.mjs",
							{ ...stopInput(), tool_name: "Bash", tool_input: { command: command(k) } },
							env,
						);
						await run(
							"post-tool-use.mjs",
							{ ...stopInput(), tool_name: "Bash", tool_response: response(k) },
							env,
						);
					}
					await run("stop.mjs", stopInput(), env);
					// One charge per call, each at that call's own input and output estimates:
					// the legacy 5 000 is never billed, and no input estimate is billed twice.
					expect(charged).toEqual(
						Array.from({ length: calls }, (_, i) => ({
							id: `tx_${i + 1}`,
							inputTokens: tokens(JSON.stringify({ command: command(i + 1) })),
							outputTokens: tokens(JSON.stringify(response(i + 1))),
						})),
					);
					expect(authorizes()).toHaveLength(calls);
					// tx_L is never settled again, only given back at Stop (that 404 is fine).
					expect(requests.filter((r) => r.body.transferId === "tx_L").map((r) => r.path)).toEqual([
						expect.stringMatching(/^\/v1\/(release|abort)$/),
					]);
					expect(await holdStateFiles()).toEqual([]);
				});
			}
		}

		for (const [mark, what, reauthorized] of [
			[1, "gate: 1, this release's mark", true],
			[undefined, "no mark", false],
			[2, "gate: 2, a later format", false],
			["1", 'gate: "1", malformed', false],
			[true, "gate: true, malformed", false],
		] as const) {
			it(`a matched hold (${what}) whose settle answers 404 is ${reauthorized ? "re-authorized once: the expired-hold recovery" : "never re-authorized, only given back at Stop"}`, async () => {
				// A hold its own PreToolUse recorded, settled by its own PostToolUse: the
				// 404 says the server no longer has it. Only this release's mark makes that
				// 404 mean "expired, never posted".
				const charged: string[] = [];
				await startServer((path, body) => {
					if (path === "/v1/authorize") {
						setNextTransfer(nextTransfer + 1);
						return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
					}
					const id = String(body.transferId);
					if (id === "tx_L") return notFound;
					if (path === "/v1/settle") charged.push(id);
					return { status: 200, json: { settled: true, released: true, transferId: id } };
				});
				await seedLegacyHold("tx_L", "tu_L", mark);
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				const post = await run("post-tool-use.mjs", postInput("tu_L", { tool_name: "Bash" }), env);
				await run("stop.mjs", stopInput(), env);
				expect(authorizes()).toHaveLength(reauthorized ? 1 : 0);
				expect(settles().map((s) => s.body.transferId)).toEqual(
					reauthorized ? ["tx_L", "tx_1"] : ["tx_L"],
				);
				expect(charged).toEqual(reauthorized ? ["tx_1"] : []);
				if (reauthorized) {
					expect(post.stderr).toContain("charging this call once on tx_1");
				} else {
					expect(post.stderr).toContain("may have been charged already");
					expect(requests.filter((r) => r.body.transferId === "tx_L").map((r) => r.path)).toEqual([
						"/v1/settle",
						expect.stringMatching(/^\/v1\/(release|abort)$/),
					]);
				}
				expect(await holdStateFiles()).toEqual([]);
			});
		}

		it("the fresh hold is settle-attempted from birth: a later FIFO pick never takes it, even when its settle went unanswered", async () => {
			// No tool_use_id. Call 1's hold expired (404); its fresh hold tx_2 posts, and
			// that answer is lost. Call 2's PostToolUse must take call 2's own hold.
			const pending = new Set<string>();
			const charged: string[] = [];
			await startServer((path, body) => {
				if (path === "/v1/authorize") {
					setNextTransfer(nextTransfer + 1);
					if (nextTransfer !== 1) pending.add(`tx_${nextTransfer}`);
					return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
				}
				const id = String(body.transferId);
				if (!pending.delete(id)) return notFound;
				if (path === "/v1/settle") {
					charged.push(id);
					return id === "tx_2"
						? { status: 0, json: null }
						: { status: 200, json: { settled: true, transferId: id } };
				}
				return { status: 200, json: { released: true, aborted: true } };
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			for (const k of [1, 2]) {
				await run(
					"pre-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_input: { command: "ls" } },
					env,
				);
				await run(
					"post-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_response: `r${k}` },
					env,
				);
				if (k === 1) {
					// The fresh hold carries the gate's mark from the write that created it.
					const fresh = join(stateDir, holdFile("tx_2", "tx_2", "settling"));
					expect(JSON.parse(await readFile(fresh, "utf-8"))).toMatchObject({
						gate: 1,
						transferId: "tx_2",
					});
				}
			}
			await run("stop.mjs", stopInput(), env);
			// tx_1 expired; tx_2 (call 1's fresh hold) posted once; tx_3 is call 2's.
			expect(charged).toEqual(["tx_2", "tx_3"]);
			expect(authorizes()).toHaveLength(3);
			expect(await holdStateFiles()).toEqual([]);
		});

		it("a settle that succeeds never re-authorizes", async () => {
			await startServer(okResponder);
			await play();
			expect(requests.map((r) => r.path)).toEqual(["/v1/authorize", "/v1/settle"]);
		});

		it("the expired-hold chain stays inside the hook's budget: each of its requests is capped at the time left", async () => {
			// Every answer but /v1/health takes 4.3 s. Uncapped (5 s each), the settle's
			// 404, the fresh authorize and the fresh settle would all be answered, ~13 s
			// in: past the 10 s budget, close to Claude Code's 15 s kill. Capped, the
			// fresh authorize gets what is left less its settle's share, and is given up.
			const pending = new Set<string>();
			const charged: string[] = [];
			await startServer((path, body) => {
				if (path === "/v1/authorize") {
					setNextTransfer(nextTransfer + 1);
					if (nextTransfer !== 1) pending.add(`tx_${nextTransfer}`);
					return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
				}
				const id = String(body.transferId);
				if (!pending.delete(id)) return notFound;
				if (path === "/v1/settle") {
					charged.push(id);
					return { status: 200, json: { settled: true, transferId: id } };
				}
				return { status: 200, json: { released: true, aborted: true } };
			});
			await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
			await run("pre-tool-use.mjs", preInput("tu_1"), env);
			setDelayMs(4_300);
			const started = Date.now();
			const post = await run("post-tool-use.mjs", postInput("tu_1", { tool_name: "Bash" }), env);
			const elapsed = Date.now() - started;
			setDelayMs(0);
			await run("stop.mjs", stopInput(), env);
			expect(post.code).toBe(0);
			// The 10 s budget, plus node's start and exit.
			expect(elapsed).toBeLessThan(11_750);
			// The fresh authorize is capped to leave its settle room (1.5 s of the budget), so with
			// 4.3 s answers it is given up before it is granted: no fresh hold is ever left with no time
			// to settle it. The call ran, and nothing charges it: the call-ran gap, said once.
			expect(post.stderr).toContain("its fresh hold was not granted");
			expect(post.stderr).not.toContain("charging this call once on");
			expect(post.stderr).not.toContain("settle failed (non-blocking)");
			expect(charged).toEqual([]);
			expect(await holdStateFiles()).toEqual([]);
		}, 30_000);

		/** How the give-back of an unrecorded hold is answered: confirmed, refused or never. */
		const GIVE_BACK_ANSWERS = [
			["200", "confirmed (200)"],
			["500", "refused (500)"],
			["throw", "unanswered (the connection drops)"],
		] as const;
		const giveBackAnswer = (answer: (typeof GIVE_BACK_ANSWERS)[number][0]) =>
			answer === "200"
				? { status: 200, json: { released: true, aborted: true } }
				: answer === "500"
					? { status: 500, json: { error: "internal", reason: "ledger unavailable" } }
					: { status: 0, json: null };

		for (const [answer, what] of GIVE_BACK_ANSWERS) {
			it(`a fresh hold whose record cannot be written is given back at once, and its note says only what the give-back confirmed: ${what}`, async () => {
				// No tool_use_id, so the fresh hold's file is named by its own transferId. A
				// directory squats on that name, so the record's write fails, as on a full disk.
				const pending = new Set<string>();
				const charged: string[] = [];
				await startServer((path, body) => {
					if (path === "/v1/authorize") {
						setNextTransfer(nextTransfer + 1);
						if (nextTransfer !== 1) pending.add(`tx_${nextTransfer}`);
						return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
					}
					const id = String(body.transferId);
					if (path !== "/v1/settle" && id === "tx_2") return giveBackAnswer(answer);
					if (!pending.delete(id)) return notFound;
					if (path === "/v1/settle") {
						charged.push(id);
						return { status: 200, json: { settled: true, transferId: id } };
					}
					return { status: 200, json: { released: true, aborted: true } };
				});
				const squat = holdFile("tx_2", "tx_2", "settling");
				await mkdir(join(stateDir, squat, "x"), { recursive: true });
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				await run(
					"pre-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_input: { command: "ls" } },
					env,
				);
				const post = await run(
					"post-tool-use.mjs",
					{ ...stopInput(), tool_name: "Bash", tool_response: "eight ch" },
					env,
				);
				await run("stop.mjs", stopInput(), env);
				expect(post.code).toBe(0);
				expect(post.stderr).toContain("its fresh hold tx_2 could not be recorded");
				expect(post.stderr).toContain("this call's estimate is not recorded");
				// The note says "given back" only when the server confirmed it.
				if (answer === "200") {
					expect(post.stderr).toContain("tx_2 was given back");
					expect(post.stderr).not.toMatch(/was refused|could not be given back/);
				} else {
					expect(post.stderr).not.toContain("was given back");
					expect(post.stderr).toContain("tx_2 is left to the server's TTL sweep");
					expect(post.stderr).toContain(
						answer === "500"
							? "abort tx_2 was refused (500: ledger unavailable)"
							: "hold tx_2 could not be given back",
					);
				}
				// tx_2 was authorized, never settled, and given back exactly once: its
				// reservation is not left held until the server's TTL sweep unless the server
				// refused, or never answered, that one give-back.
				expect(requests.filter((r) => r.body.transferId === "tx_2").map((r) => r.path)).toEqual([
					expect.stringMatching(/^\/v1\/(release|abort)$/),
				]);
				// This call's estimate goes unrecorded: an under-count, never a second charge.
				expect(charged).toEqual([]);
				// tx_1's 404 said it is gone: one settle, and it is not given back afterwards.
				expect(requests.filter((r) => r.body.transferId === "tx_1").map((r) => r.path)).toEqual([
					"/v1/settle",
				]);
				// Nothing is left but the squatter: no hold, no claim, no partial write.
				// (The watch log holds the gap this unrecorded call leaves: it is not a hold.)
				expect(
					(await readdir(stateDir)).filter((n) => n !== "transcripts" && n !== "watch.jsonl"),
				).toEqual([squat]);
			});
		}

		for (const [answer, what] of GIVE_BACK_ANSWERS) {
			it(`PreToolUse: a hold whose record cannot be written is given back, and nothing claims more than the give-back confirmed: ${what}`, async () => {
				const charged: string[] = [];
				await startServer((path, body) => {
					if (path === "/v1/authorize") {
						setNextTransfer(nextTransfer + 1);
						return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
					}
					if (path === "/v1/settle") {
						charged.push(String(body.transferId));
						return { status: 200, json: { settled: true, transferId: body.transferId } };
					}
					return giveBackAnswer(answer);
				});
				// A directory squats on the hold's file name, so its record's write fails.
				const squat = holdFile("tu_1", "tx_1");
				await mkdir(join(stateDir, squat, "x"), { recursive: true });
				await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
				// Watch, the default: the call proceeds with no decision, as a gap.
				expect(pre.code).toBe(0);
				expect(pre.stdout).toBe("");
				expect(pre.stderr).toContain("this call is not metered");
				expect(pre.stderr).not.toContain("was given back");
				if (answer === "200") {
					expect(pre.stderr).not.toMatch(/was refused|could not be given back/);
				} else {
					expect(pre.stderr).toContain(
						answer === "500"
							? "abort tx_1 was refused (500: ledger unavailable)"
							: "hold tx_1 could not be given back",
					);
				}
				expect(requests.filter((r) => r.body.transferId === "tx_1").map((r) => r.path)).toEqual([
					expect.stringMatching(/^\/v1\/(release|abort)$/),
				]);
				expect(charged).toEqual([]);
			});
		}
	});

	describe("an estimate hold's .settling in the transcript journal (it carries no ids)", () => {
		const marker = () => join(stateDir, `${SESSION}__main__tu_est.settling`);
		const writeMarker = () =>
			writeFile(
				marker(),
				JSON.stringify({
					toolUseId: "tu_est",
					transferId: "tx_est",
					agentId: "main",
					estimatedInputTokens: 4,
				}),
			);

		it("fresh, it is never live for transcript ids, and the journal leaves it alone", async () => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
			await writeMarker();
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()[0]?.body.params).toMatchObject({
				usageOrigin: "transcript",
				messages: 1,
			});
			expect(await readdir(stateDir)).toContain(`${SESSION}__main__tu_est.settling`);
		});

		it("stale (past the server's hold TTL twice over), the journal clears it, and no id is affected", async () => {
			await startServer(okResponder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
			await writeMarker();
			const old = new Date(Date.now() - 11 * 60_000);
			await utimes(marker(), old, old);
			await run("pre-tool-use.mjs", preInput("tu_1"));
			expect(authorizes()[0]?.body.params).toMatchObject({
				usageOrigin: "transcript",
				messages: 1,
			});
			expect(await readdir(stateDir)).not.toContain(`${SESSION}__main__tu_est.settling`);
		});
	});

	it("Stop posts the remainder, then aborts an estimate hold that is left", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		await seedHold("main", "tu_left", "tx_left");
		await run("stop.mjs", stopInput());
		expect(requests.map((r) => r.path)).toEqual(["/v1/authorize", "/v1/settle", "/v1/abort"]);
		expect(requests[2]?.body.transferId).toBe("tx_left");
		expect(await holdFiles()).toEqual([]);
	});

	it("UT_CC_USAGE=estimate reproduces the original estimate behaviour exactly", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		const env = { UT_CC_USAGE: "estimate" };
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"), env);
		expect(pre.code).toBe(0);
		expect(authorizes()[0]?.body).toEqual({
			model: SONNET,
			estimatedInputTokens: TOOL_INPUT_ESTIMATE,
			maxOutputTokens: TOOL_OUTPUT_HOLD,
			params: { hook: "PreToolUse", tool_name: "Bash", modelSource: "transcript" },
			actor: `claude-code:${SESSION}`,
			messages: [{ role: "user", content: '{"command":"ls"}' }],
		});
		expect(JSON.parse(await readFile(join(stateDir, holdFile("tu_1", "tx_1")), "utf-8"))).toEqual({
			gate: 1,
			toolUseId: "tu_1",
			transferId: "tx_1",
			agentId: "main",
			sessionId: SESSION,
			estimatedInputTokens: 4,
			// The model it was authorized at: the transcript's newest response's (its id only).
			holdModel: SONNET,
			// When the call was received: kept on every hold, whatever the server honours.
			startedAt: expect.any(String),
			serverUrl: `http://127.0.0.1:${port}`,
			keyHash: createHash("sha256").update("k").digest("hex").slice(0, 16),
		});
		const post = await run("post-tool-use.mjs", postInput("tu_1"), env);
		expect(post.stderr).toBe("");
		await run("stop.mjs", stopInput(), env);
		expect(requests.map((r) => r.path)).toEqual(["/v1/authorize", "/v1/settle"]);
		expect(settles()[0]?.body).toEqual({
			transferId: "tx_1",
			inputTokens: 4,
			outputTokens: 3,
			usageSource: "estimated",
		});
		// The transcript is never read, and no cursor made: the state holds only the
		// record that this agent settles at the estimate, written before it did. The
		// one stderr line is watch mode's (the default) reason for letting the call
		// through, which lands in Claude Code's debug log; there is no other note.
		expect(pre.stderr).toBe("usertrust: reserved tx_1 (1 ut)\n");
		// `session-models`: the hold read the transcript's newest model id (only that), and marked
		// this agent as having read a response (transcript.mjs `holdModelFor`).
		expect((await readdir(join(stateDir, "transcripts"))).sort()).toEqual([
			"estimate",
			"session-models",
			"since",
			"since-session",
		]);
		expect(
			await readFile(join(stateDir, "transcripts", "estimate", `${SESSION}__main`), "utf-8"),
		).toBe("UT_CC_USAGE=estimate");
	});

	it("a session settled under UT_CC_USAGE=estimate, resumed in transcript mode, posts nothing from it", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(9, 9)));
		const env = { UT_CC_USAGE: "estimate" };
		await run("pre-tool-use.mjs", preInput("tu_1"), env);
		await run("post-tool-use.mjs", postInput("tu_1"), env);
		// Resumed without the setting: the estimate already stood for msg_a.
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["estimated", TOOL_INPUT_ESTIMATE],
			["estimated", TOOL_INPUT_ESTIMATE],
		]);
	});

	it("an estimate settle whose receipt says settled: false says the usage may be unrecorded", async () => {
		await startServer((path, body) =>
			path === "/v1/settle" ? { status: 200, json: { settled: false } } : okResponder(path, body),
		);
		const env = { UT_CC_USAGE: "estimate" };
		await run("pre-tool-use.mjs", preInput("tu_1"), env);
		const post = await run("post-tool-use.mjs", postInput("tu_1"), env);
		expect(post.stderr).toContain("may be unrecorded");
		// The hold is spent: its file goes, as on any 200.
		expect(await holdFiles()).toEqual([]);
	});

	it("a dead server never blocks or throws out of a settle point", async () => {
		setPort(1); // nothing listens here
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		for (const hook of ["post-tool-use.mjs", "stop.mjs", "subagent-stop.mjs"]) {
			const result = await run(hook, { ...stopInput(), agent_id: "main", tool_use_id: "tu_1" });
			expect(result.code).toBe(0);
		}
		// Nothing was posted, so nothing is claimed.
		expect((await readCursor()).accounted).toEqual([]);
	});
});

describe("with a server that honours keys, principal and release (usertrust #205)", () => {
	beforeEach(() => {
		setCapabilities([...ALL_CAPABILITIES]);
	});

	it("a window's authorize carries its vehicle key and the principal; a settle carries neither", async () => {
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(10, 20, 30, 40)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(authorizes()[0]?.body).toMatchObject({
			idempotencyKey: keyOf("main", ["msg_a"]),
			principal: { id: "main", type: "main", origin: `claude-code:${SESSION}` },
		});
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(settles()[0]?.body).not.toHaveProperty("idempotencyKey");
		expect(settles()[0]?.body).not.toHaveProperty("principal");
		// The remainder is keyed by ITS ids, and names its agent too.
		await appendMain(responseEntries("msg_b", SONNET, u(1, 2)));
		await writeSubagent("a1", "Explore", responseEntries("msg_s", HAIKU, u(3, 4), sub("a1")));
		await run("stop.mjs", stopInput());
		const remainder = authorizes().slice(1);
		expect(remainder.map((a) => a.body.idempotencyKey).sort()).toEqual(
			[keyOf("main", ["msg_b"]), keyOf("a1", ["msg_s"])].sort(),
		);
		expect(remainder.find((a) => a.body.model === HAIKU)?.body.principal).toEqual({
			id: "a1",
			type: "Explore",
			origin: `claude-code:${SESSION}`,
		});
		expect(server.charges.map((c) => c.inputTokens).sort()).toEqual([1, 10, 3].sort());
	});

	describe("UT_CC_UNIT / UT_CC_ROLE: attribution inside the principal", () => {
		const origin = `claude-code:${SESSION}`;
		const attribution = { UT_CC_UNIT: "platform", UT_CC_ROLE: "release-engineer" };

		it("ride INSIDE the principal on every authorize — a window's, and the remainders' at SubagentStop, Stop and SessionEnd — never as params", async () => {
			const server = keyedServer();
			await startServer(server.responder);
			await writeMain(responseEntries("msg_a", SONNET, u(10, 20)));
			expect((await run("pre-tool-use.mjs", preInput("tu_1"), attribution)).code).toBe(0);
			await run("post-tool-use.mjs", postInput("tu_1"), attribution);
			await writeSubagent("a1", "Explore", responseEntries("msg_s", HAIKU, u(3, 4), sub("a1")));
			await run("subagent-stop.mjs", { ...stopInput(), agent_id: "a1" }, attribution);
			// A final answer with no tool call after it: no hold carries it, so Stop posts it.
			await appendMain(responseEntries("msg_b", SONNET, u(1, 2)));
			await run("stop.mjs", stopInput(), attribution);
			// The last turn's answer, written after Stop: SessionEnd posts it.
			await appendMain(responseEntries("msg_c", SONNET, u(3, 4)));
			await run(
				"session-end.mjs",
				{ ...stopInput(), hook_event_name: "SessionEnd", reason: "prompt_input_exit" },
				attribution,
			);
			expect(authorizes().map((a) => [a.body.params, a.body.principal])).toEqual([
				[
					{
						hook: "PreToolUse",
						tool_name: "Bash",
						usageOrigin: "transcript",
						agent_id: "main",
						agent_type: "main",
						messages: 1,
						modelSource: "transcript",
					},
					{ id: "main", type: "main", origin, unit: "platform", role: "release-engineer" },
				],
				[
					{
						hook: "SubagentStop",
						usageOrigin: "transcript",
						agent_id: "a1",
						agent_type: "Explore",
						messages: 1,
					},
					{ id: "a1", type: "Explore", origin, unit: "platform", role: "release-engineer" },
				],
				[
					{
						hook: "Stop",
						usageOrigin: "transcript",
						agent_id: "main",
						agent_type: "main",
						messages: 1,
					},
					{ id: "main", type: "main", origin, unit: "platform", role: "release-engineer" },
				],
				[
					{
						hook: "SessionEnd",
						usageOrigin: "transcript",
						agent_id: "main",
						agent_type: "main",
						messages: 1,
					},
					{ id: "main", type: "main", origin, unit: "platform", role: "release-engineer" },
				],
			]);
		});

		it("a value that is empty, too long or has a character outside [A-Za-z0-9._:-] is left out, with a note — never sent, nor forced into shape", async () => {
			const server = keyedServer();
			await startServer(server.responder);
			// A principal rides on every transcript-mode authorize, window or not.
			await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
			for (const [unit, why] of [
				["release engineer", "a character outside that set"],
				["", "it is empty"],
				["u".repeat(129), "129 characters long"],
				["plat\nform", "a character outside that set"],
			] as const) {
				// Each value is another setting, pinned again.
				repin();
				const pre = await run("pre-tool-use.mjs", preInput("tu_1"), {
					UT_CC_UNIT: unit,
					UT_CC_ROLE: "release-engineer",
				});
				expect(pre.code, JSON.stringify(unit)).toBe(0);
				expect(authorizes().at(-1)?.body.principal, JSON.stringify(unit)).toEqual({
					id: "main",
					type: "main",
					origin,
					role: "release-engineer",
				});
				expect(pre.stderr, JSON.stringify(unit)).toContain("UT_CC_UNIT is not sent");
				expect(pre.stderr, JSON.stringify(unit)).toContain(why);
				expect(pre.stderr).not.toContain("UT_CC_ROLE");
				await run("post-tool-use.mjs", postInput("tu_1"));
			}
		});

		it("on the estimate path (no transcript): the same gate, the same principal shape", async () => {
			await startServer(keyedServer().responder);
			const estimate = { ...attribution, UT_CC_USAGE: "estimate" };
			await run("pre-tool-use.mjs", preInput("tu_1"), estimate);
			await run(
				"pre-tool-use.mjs",
				preInput("tu_2", { agent_id: "a1", agent_type: "Explore" }),
				estimate,
			);
			await run("pre-tool-use.mjs", preInput("tu_3", { agent_id: "a2" }), estimate);
			const attributed = { origin, unit: "platform", role: "release-engineer" };
			expect(authorizes().map((a) => [a.body.params, a.body.principal])).toEqual([
				[
					{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
					{ id: "main", type: "main", ...attributed },
				],
				[
					{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
					{ id: "a1", type: "Explore", ...attributed },
				],
				[
					{ hook: "PreToolUse", tool_name: "Bash", modelSource: "unknown" },
					{ id: "a2", type: "subagent", ...attributed },
				],
			]);
		});

		it("while transcript state is unavailable: the same gate, the same principal shape", async () => {
			await startServer(keyedServer().responder);
			await writeMain(responseEntries("msg_a", SONNET, u(5, 5)));
			const dir = join(stateDir, "transcripts");
			await mkdir(dir);
			await chmod(dir, 0o777);
			const pre = await run("pre-tool-use.mjs", preInput("tu_1"), attribution);
			expect(pre.stderr).toContain("writable by group or others");
			// No trusted model-switch record either: `unknown` (transcript.mjs `holdModelFor`).
			expect(authorizes()[0]?.body.params).toEqual({
				hook: "PreToolUse",
				tool_name: "Bash",
				modelSource: "unknown",
			});
			expect(authorizes()[0]?.body.principal).toEqual({
				id: "main",
				type: "main",
				origin,
				unit: "platform",
				role: "release-engineer",
			});
		});

		it("no principal — so no unit or role anywhere — on a server that does not advertise it, on either path", async () => {
			setCapabilities(["release", "idempotency-key"]);
			await startServer(keyedServer().responder);
			await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
			await run("pre-tool-use.mjs", preInput("tu_1"), attribution);
			await run("post-tool-use.mjs", postInput("tu_1"), attribution);
			await appendMain(responseEntries("msg_b", SONNET, u(2, 2)));
			await run("stop.mjs", stopInput(), attribution);
			await run("pre-tool-use.mjs", preInput("tu_2"), { ...attribution, UT_CC_USAGE: "estimate" });
			expect(authorizes()).toHaveLength(3);
			for (const a of authorizes()) {
				expect(a.body).not.toHaveProperty("principal");
				expect(JSON.stringify(a.body)).not.toContain("platform");
				expect(JSON.stringify(a.body)).not.toContain("release-engineer");
			}
		});
	});

	it("an older server gets neither: no key, no principal, no release", async () => {
		setCapabilities([]);
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("pre-tool-use.mjs", preInput("tu_2"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_2"));
		for (const a of authorizes()) {
			expect(a.body).not.toHaveProperty("idempotencyKey");
			expect(a.body).not.toHaveProperty("principal");
		}
		// The empty hold is settled at zero, as before: that server cannot release.
		expect(releases()).toHaveLength(0);
		expect(settles()).toHaveLength(2);
	});

	it("parallel tool calls: one window is settled, the empty holds are RELEASED — no 1-unit settles, no aborts", async () => {
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(7, 70, 700, 0)));
		const ids = ["tu_0", "tu_1", "tu_2", "tu_3", "tu_4"];
		await Promise.all(ids.map((id) => run("pre-tool-use.mjs", preInput(id))));
		await Promise.all(ids.map((id) => run("post-tool-use.mjs", postInput(id))));
		expect(settles()).toHaveLength(1);
		expect(settles()[0]?.body).toMatchObject({ inputTokens: 7, outputTokens: 70 });
		expect(releases()).toHaveLength(4);
		expect(aborts()).toHaveLength(0);
		expect(server.charges).toHaveLength(1);
	});

	it("a settle that POSTED but answered 500 is unresolved, and its retry finds the charge: posted once", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "post-then-500");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post.stderr).toContain("unresolved");
		expect(post.stderr).toContain("NOT recorded yet");
		// Given back for hygiene, never aborted: the retry authorizes afresh.
		expect(releases().map((r) => r.body.transferId)).toEqual(["tx_1"]);
		expect(aborts()).toHaveLength(0);
		const parked = (await readCursor()) as CursorV2;
		expect(parked.accounted).toEqual([]);
		expect(parked.unresolved).toEqual({
			[keyOf("main", ["msg_a"])]: expect.objectContaining({ ids: ["msg_a"], inputTokens: 5 }),
		});

		await run("stop.mjs", stopInput());
		expect(authorizes().at(-1)?.body.idempotencyKey).toBe(keyOf("main", ["msg_a"]));
		expect(authorizes().at(-1)?.status).toBe(409);
		expect(server.charges).toHaveLength(1);
		const done = (await readCursor()) as CursorV2;
		expect(done.unresolved).toEqual({});
		expect(done.accounted).toEqual(["msg_a"]);
		// Resolved for good: a later Stop sends nothing.
		const before = requests.length;
		await run("stop.mjs", stopInput());
		expect(requests).toHaveLength(before);
	});

	it("a settle that failed BEFORE posting: given back, then charged once under its key by the retry", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "500-before-post");
		await startServer(server.responder);
		// A model id a path-safe rewrite would change: the retried vehicle keeps it exactly.
		const LOCAL = "llama3.3:70b";
		await writeMain(responseEntries("msg_a", LOCAL, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(server.charges).toHaveLength(0);
		expect(releases().map((r) => r.body.transferId)).toEqual(["tx_1"]);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.transferId, s.status])).toEqual([
			["tx_1", 500],
			["tx_2", 200],
		]);
		expect(authorizes().map((a) => a.body.model)).toEqual([LOCAL, LOCAL]);
		expect(server.charges).toEqual([
			{ key: keyOf("main", ["msg_a"]), transferId: "tx_2", inputTokens: 5 },
		]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a settle whose answer is LOST is retried, and charges once", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "post-then-lost");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(Object.keys(((await readCursor()) as CursorV2).unresolved)).toHaveLength(1);
		await run("stop.mjs", stopInput());
		expect(server.charges).toHaveLength(1);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a keyed settle answering 404 (the server restarted) is retried under its key: one fresh hold, one charge", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "404-restarted");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(server.charges).toEqual([
			{ key: keyOf("main", ["msg_a"]), transferId: "tx_2", inputTokens: 5 },
		]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a 200 whose receipt says settled: false is unresolved too, and charged once by the retry", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "settled-false");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		expect(Object.keys(((await readCursor()) as CursorV2).unresolved)).toEqual([
			keyOf("main", ["msg_a"]),
		]);
		await run("stop.mjs", stopInput());
		expect(server.charges).toEqual([
			{ key: keyOf("main", ["msg_a"]), transferId: "tx_2", inputTokens: 5 },
		]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a settle answering 409 already_settled is settled at once: the key's charge stands", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "409-duplicate");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post.stderr).toBe("");
		const cursor = (await readCursor()) as CursorV2;
		expect(cursor.accounted).toEqual(["msg_a"]);
		expect(cursor.unresolved).toEqual({});
		await run("stop.mjs", stopInput());
		expect(authorizes()).toHaveLength(1);
	});

	it("a retry that fails — authorize 503, or settle 400 — stays unresolved: never released, never re-keyed", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "500-before-post");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		const key = keyOf("main", ["msg_a"]);
		server.authorizeFault.status = 503;
		await run("stop.mjs", stopInput());
		expect(Object.keys(((await readCursor()) as CursorV2).unresolved)).toEqual([key]);
		// It answers again, and rejects the retry's settle.
		server.authorizeFault.status = null;
		server.faults.set("tx_2", "400");
		await run("stop.mjs", stopInput());
		expect(settles().map((r) => [r.body.transferId, r.status])).toEqual([
			["tx_1", 500],
			["tx_2", 400],
		]);
		const parked = (await readCursor()) as CursorV2;
		expect(Object.keys(parked.unresolved)).toEqual([key]);
		expect(parked.accounted).toEqual([]);
		// Never folded into a remainder under another key; charged once when it can be.
		for (const a of authorizes()) expect(a.body.idempotencyKey).toBe(key);
		await run("stop.mjs", stopInput());
		expect(server.charges).toHaveLength(1);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a window's key is the SORTED ids' key, whatever order the transcript lists them in", async () => {
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain([
			...responseEntries("msg_z", SONNET, u(1, 1)),
			...responseEntries("msg_y", SONNET, u(2, 2)),
		]);
		await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(authorizes()[0]?.body.idempotencyKey).toBe(keyOf("main", ["msg_y", "msg_z"]));
		expect(keyOf("main", ["msg_z", "msg_y"])).toBe(keyOf("main", ["msg_y", "msg_z"]));
	});

	it("a hook that died mid-settle under a key: the stale settle is retried, not lost", async () => {
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		// The hook renamed the hold to .settling, then died before any answer.
		const live = join(stateDir, holdFile("tu_1", "tx_1"));
		const settling = join(stateDir, holdFile("tu_1", "tx_1", "settling"));
		await writeFile(settling, await readFile(live, "utf-8"));
		await rm(live);
		const old = new Date(Date.now() - 11 * 60_000);
		await utimes(settling, old, old);
		await run("stop.mjs", stopInput());
		expect(server.charges).toEqual([
			{ key: keyOf("main", ["msg_a"]), transferId: "tx_1", inputTokens: 5 },
		]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		expect(await holdFiles()).toEqual([]);
	});

	it("an unresolved settle waits for a server that honours keys: never retried without one", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "post-then-500");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		// Downgraded: a key sent now would be stripped, and a retry could post twice.
		setCapabilities([]);
		const stop = await run("stop.mjs", stopInput());
		expect(stop.stderr).toContain("wait for a server that honours idempotency keys");
		expect(authorizes()).toHaveLength(1);
		expect(Object.keys(((await readCursor()) as CursorV2).unresolved)).toHaveLength(1);
		setCapabilities([...ALL_CAPABILITIES]);
		await run("stop.mjs", stopInput());
		expect(server.charges).toHaveLength(1);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("an unresolved vehicle is never folded into a new window: new messages get their own key", async () => {
		const server = keyedServer();
		server.faults.set("tx_1", "post-then-500");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await appendMain(responseEntries("msg_b", SONNET, u(7, 8)));
		await run("pre-tool-use.mjs", preInput("tu_2"));
		expect(authorizes().at(-1)?.body).toMatchObject({
			idempotencyKey: keyOf("main", ["msg_b"]),
			params: { messages: 1 },
		});
		await run("post-tool-use.mjs", postInput("tu_2"));
		await run("stop.mjs", stopInput());
		expect(server.charges.map((c) => c.inputTokens).sort()).toEqual([5, 7]);
		expect(((await readCursor()).accounted as string[]).sort()).toEqual(["msg_a", "msg_b"]);
	});

	it("PreToolUse: a window whose key is already charged is accounted, and the tool is held alone", async () => {
		const server = keyedServer();
		server.charged.add(keyOf("main", ["msg_a"]));
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.code).toBe(0);
		expect(pre.stdout).toBe("");
		expect(authorizes().map((a) => a.status)).toEqual([409, 200]);
		expect(authorizes()[1]?.body).not.toHaveProperty("idempotencyKey");
		expect(authorizes()[1]?.body.params).toEqual({
			hook: "PreToolUse",
			tool_name: "Bash",
			modelSource: "transcript",
		});
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(settles()).toHaveLength(0);
		expect(releases().map((r) => r.body.transferId)).toEqual(["tx_1"]);
	});

	it("Stop RELEASES a leftover hold without usage — not a failure, no abort", async () => {
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(1, 1), {}, { complete: false }));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(aborts()).toHaveLength(0);
		expect(releases().map((r) => r.body)).toEqual([
			{ transferId: "tx_1", reason: "session ended with unsettled hold" },
		]);
	});
});

describe("state that is lost, slow or unwritable", () => {
	it("history written before this state was first made is never posted (an upgrade, a resumed session); what follows is", async () => {
		await startServer(okResponder);
		// Settled by the estimate plugin a minute ago, perhaps: from before this state.
		const before = new Date(Date.now() - 60_000).toISOString();
		await writeMain(responseEntries("msg_old", SONNET, u(9, 9), { timestamp: before }));
		await run("stop.mjs", stopInput());
		expect(settles()).toEqual([]);
		const since = Date.parse(await readFile(join(stateDir, "transcripts", "since"), "utf-8"));
		expect(since).toBeGreaterThan(Date.parse(before));
		// Written after it, if only just: posted, once.
		const after = new Date(since + 1).toISOString();
		await appendMain(responseEntries("msg_new", SONNET, u(4, 4), { timestamp: after }));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([4]);
		// Fixed once made: a later hook reads the same time.
		expect(Date.parse(await readFile(join(stateDir, "transcripts", "since"), "utf-8"))).toBe(since);
	});

	it("a DELETED state dir no longer re-posts its history: the first-run time is made again, past it", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await run("stop.mjs", stopInput());
		const since = Date.parse(await readFile(join(stateDir, "transcripts", "since"), "utf-8"));
		const at = new Date(since + 1).toISOString();
		await appendMain(responseEntries("msg_a", SONNET, u(6, 6), { timestamp: at }));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([6]);
		await rm(join(stateDir, "transcripts"), { recursive: true });
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([6]);
	});

	it("a first-run time that cannot be read posts nothing and settles nothing at the estimate", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(6, 6)));
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		await writeFile(join(stateDir, "transcripts", "since"), "not a time");
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		await run("post-tool-use.mjs", postInput("tu_1"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.usageSource, s.body.inputTokens])).toEqual([
			["provider", 0],
		]);
		expect(pre.stderr).toContain("first-run time unreadable");
	});

	it("a REMOVED cursor re-posts nothing: this agent's claims say what it already posted", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		await run("stop.mjs", stopInput());
		await rm(cursorPath());
		await appendMain(responseEntries("msg_b", SONNET, u(5, 5)));
		const stop = await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([4, 5]);
		expect((await readCursor()).accounted.sort()).toEqual(["msg_a", "msg_b"]);
		expect(stop.stderr).toContain(
			"1 transcript message(s) were claimed by this agent before its cursor",
		);
	});

	it("a claim made by a hook that died before saving is never posted: nothing can say it was not", async () => {
		await startServer(okResponder);
		await writeMain([]);
		await run("stop.mjs", stopInput());
		// The state a hook killed right after claiming msg_a leaves: the claim names
		// this agent, and the cursor has no record of it.
		await appendMain(responseEntries("msg_a", SONNET, u(4, 4)));
		const digest = createHash("sha256").update("msg_a").digest("hex");
		const claims = join(stateDir, "transcripts", "claims");
		await mkdir(join(claims, digest.slice(0, 2)), { recursive: true, mode: 0o700 });
		await writeFile(join(claims, digest.slice(0, 2), digest.slice(2)), `${SESSION}/main`);
		const stop = await run("stop.mjs", stopInput());
		// At most once: an under-count, said on stderr, never a second charge.
		expect(settles()).toEqual([]);
		expect(stop.stderr).toContain("or by a hook that died before saving");
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a message re-read after its id left the cursor's history is never posted again: its claim already exists", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(6, 6)));
		await run("stop.mjs", stopInput());
		// Ten thousand ids later msg_a has left `accounted`, and the transcript is
		// replaced by a shorter file holding it: read again from 0.
		const cursor = await readCursor();
		await writeFile(cursorPath(), JSON.stringify({ ...cursor, accounted: [] }));
		await writeFile(
			mainTranscript,
			`${responseEntries("msg_a", SONNET, u(6, 6), {}, { partials: 0 }).join("\n")}\n`,
		);
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([6]);
	});

	it("H4: a lost cursor's recovered claim INTENT never re-posts a message already charged", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(7, 9)));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => [s.body.inputTokens, s.body.outputTokens])).toEqual([[7, 9]]);
		// The cursor is lost, and the hook that re-read the history recorded its intent
		// to claim msg_a, then deferred it (out of time) or died: the state that leaves.
		const lost = {
			v: 2,
			byteOffset: (await readFile(mainTranscript)).length,
			nextSeq: 1,
			partial: {
				msg_a: {
					n: 0,
					model: SONNET,
					synthetic: false,
					complete: true,
					claimed: false,
					claiming: true,
					inputTokens: 7,
					outputTokens: 9,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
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
		await writeFile(cursorPath(), JSON.stringify(lost));
		const again = await run("stop.mjs", stopInput());
		// The claim on msg_a is this agent's, but not this cursor's: never posted again.
		expect(settles().map((s) => [s.body.inputTokens, s.body.outputTokens])).toEqual([[7, 9]]);
		expect(again.stderr).toContain("before its cursor was removed or reset");
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("a message whose claim cannot be made is NOT posted, says so, and posts once it can", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		await mkdir(join(stateDir, "transcripts"), { recursive: true, mode: 0o700 });
		// Not a directory: every claim under it fails.
		await writeFile(join(stateDir, "transcripts", "claims"), "");
		const stop = await run("stop.mjs", stopInput());
		expect(stop.stderr).toContain("could not be claimed");
		expect(stop.stderr).toContain("NOT posted");
		expect(settles()).toHaveLength(0);
		await rm(join(stateDir, "transcripts", "claims"));
		await run("stop.mjs", stopInput());
		expect(settles().map((s) => s.body.inputTokens)).toEqual([4]);
	});

	it("an unkeyed 200 whose receipt says settled: false is claimed, and says the usage may be unrecorded", async () => {
		await startServer((path, body) =>
			path === "/v1/settle" ? { status: 200, json: { settled: false } } : okResponder(path, body),
		);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		const post = await run("post-tool-use.mjs", postInput("tu_1"));
		expect(post.stderr).toContain("claimed");
		expect(post.stderr).toContain("may be unrecorded");
		// The hold is spent: nothing to give back.
		expect(aborts()).toHaveLength(0);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});

	it("capabilities UNKNOWN (health fails): no key, no principal — and the hook says so", async () => {
		setCapabilities(null);
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		const pre = await run("pre-tool-use.mjs", preInput("tu_1"));
		expect(pre.code).toBe(0);
		expect(pre.stderr).toContain("capabilities are unknown");
		expect(authorizes()[0]?.body).not.toHaveProperty("idempotencyKey");
		expect(authorizes()[0]?.body).not.toHaveProperty("principal");
	});

	it("a settling hold's age is the settle's, not the hold's: a long tool never reads as a dead settle", async () => {
		setCapabilities([...ALL_CAPABILITIES]);
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		// The tool ran for 11 minutes.
		const hold = join(stateDir, holdFile("tu_1", "tx_1"));
		const old = new Date(Date.now() - 11 * 60_000);
		await utimes(hold, old, old);
		setDelayMs(1_500);
		const posting = run("post-tool-use.mjs", postInput("tu_1"));
		const settling = join(stateDir, holdFile("tu_1", "tx_1", "settling"));
		let age = Number.NaN;
		for (let i = 0; i < 100 && Number.isNaN(age); i += 1) {
			age = await stat(settling).then(
				(info) => Date.now() - info.mtimeMs,
				() => Number.NaN,
			);
			if (Number.isNaN(age)) await new Promise((r) => setTimeout(r, 20));
		}
		expect(age).toBeLessThan(60_000);
		expect((await posting).code).toBe(0);
	});

	it("a keyed remainder is parked as unresolved BEFORE its call: a hook killed mid-call leaves it to be retried", async () => {
		setCapabilities([...ALL_CAPABILITIES]);
		const server = keyedServer();
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		setDelayMs(1_500);
		const stopping = run("stop.mjs", stopInput());
		let parked: string[] = [];
		for (let i = 0; i < 100 && parked.length === 0; i += 1) {
			parked = await readFile(cursorPath(), "utf-8").then(
				(text) => Object.keys((JSON.parse(text) as CursorV2).unresolved ?? {}),
				() => [],
			);
			if (parked.length === 0) await new Promise((r) => setTimeout(r, 20));
		}
		expect(parked).toEqual([keyOf("main", ["msg_a"])]);
		await stopping;
		// And once the call returns, the vehicle is done.
		expect(((await readCursor()) as CursorV2).unresolved).toEqual({});
		expect(server.charges).toHaveLength(1);
	});

	it("Stop settles a leftover hold FIRST, so an unresolved one is retried by that same Stop", async () => {
		setCapabilities([...ALL_CAPABILITIES]);
		const server = keyedServer();
		server.faults.set("tx_1", "post-then-500");
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(4, 4)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		// The tool was interrupted: no PostToolUse. One Stop settles and resolves it.
		await run("stop.mjs", stopInput());
		expect(server.charges).toHaveLength(1);
		const cursor = (await readCursor()) as CursorV2;
		expect(cursor.unresolved).toEqual({});
		expect(cursor.accounted).toEqual(["msg_a"]);
	});

	it("an already-settled window is accounted at once, and never posted", async () => {
		setCapabilities([...ALL_CAPABILITIES]);
		const server = keyedServer();
		server.charged.add(keyOf("main", ["msg_a"]));
		await startServer(server.responder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		await run("pre-tool-use.mjs", preInput("tu_1"));
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
		await run("stop.mjs", stopInput());
		expect(server.charges).toEqual([]);
		expect(settles().map((s) => s.body.inputTokens)).not.toContain(5);
	});

	it("a binding whose outcome nothing recorded — 'authorizing', its hook gone — is never posted again", async () => {
		await startServer(okResponder);
		await writeMain(responseEntries("msg_a", SONNET, u(5, 6)));
		// What a PreToolUse killed after binding its window leaves: the claim, and
		// the window "authorizing" in the cursor. Its authorize may have gone out,
		// and nothing recorded what came back.
		const digest = createHash("sha256").update("msg_a").digest("hex");
		const claims = join(stateDir, "transcripts", "claims", digest.slice(0, 2));
		await mkdir(claims, { recursive: true, mode: 0o700 });
		await writeFile(join(claims, digest.slice(2)), `${SESSION}/main`);
		await writeFile(
			cursorPath(),
			JSON.stringify({
				v: 2,
				byteOffset: (await readFile(mainTranscript)).length,
				nextSeq: 1,
				partial: {
					msg_a: {
						n: 0,
						model: SONNET,
						synthetic: false,
						complete: true,
						claimed: true,
						inputTokens: 5,
						outputTokens: 6,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				},
				accounted: [],
				denied: [],
				assigned: { msg_a: "authorizing" },
				estimateMode: false,
				estimateReason: null,
				lastModel: SONNET,
				unresolved: {},
			}),
		);
		await run("stop.mjs", stopInput());
		// At most once: possibly posted, so never posted again — an under-count.
		expect(settles()).toEqual([]);
		expect((await readCursor()).accounted).toEqual(["msg_a"]);
	});
});
