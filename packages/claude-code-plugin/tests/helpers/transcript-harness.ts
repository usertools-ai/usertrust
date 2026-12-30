// What transcript.test.ts and transcript-resume.test.ts share: the fake and real servers, the
// transcript writers, the hook runner's settings and the per-test setup.
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { UsertrustServer } from "../../../server/src/server.js";
import { forgetPins, runHook } from "./run-hook.js";

export const HOOKS = join(import.meta.dirname, "..", "..", "hooks");
export const SESSION = "11111111-2222-4333-8444-555555555555";
export const SONNET = "claude-sonnet-4-6";
export const HAIKU = "claude-haiku-4-5";

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	/** The write TOTAL (5-minute + 1-hour). */
	cacheWrite: number;
	/** The 1-HOUR share of `cacheWrite`, a subset of it; omitted = 0. */
	cacheWrite1h?: number;
	/** Replace the `cache_creation` breakdown wholesale (a PARTIAL breakdown, for the tests that need one). */
	cacheCreation?: Record<string, number>;
	/** The response's `server_tool_use.web_search_requests`, as written; omitted = the response says nothing. */
	webSearches?: unknown;
}

export interface Recorded {
	path: string;
	body: Record<string, unknown>;
	status: number;
	response: unknown;
	/** When the request ARRIVED (its body read, before any delay or forward): one shared counter. */
	arrivalSeq: number;
	/** When its answer was DECIDED (where it is logged): the same counter. */
	responseSeq: number;
	/** Whether the answer reached the client: not when it had hung up, nor when the answer is lost (status 0). */
	delivered: boolean;
}

export interface Cursor {
	v: number;
	byteOffset: number;
	partial: Record<string, unknown>;
	accounted: string[];
	denied: string[];
	assigned: Record<string, string>;
	estimateMode: boolean;
	lastModel: string | null;
}

export let stateDir: string;
export let projectDir: string;
export let mainTranscript: string;
export let fake: Server | undefined;
export let real: UsertrustServer | undefined;
export let port: number;
export let requests: Recorded[];

/**
 * Every settle of a transferId past the number it may have when it was SENT: ONE, but for the
 * standard idempotent retry. A delivered reissue of the hold under the SAME idempotency key that
 * returned it before raises its allowance by one, and only when every settle it was allowed has
 * already arrived (an outstanding settle attempt): the retry settles again once per reissue. So
 * two hooks that authorize under one key before either settles are allowed ONE settle between them,
 * and their double settle is reported. Order is read from the server's own stamps, never from the log's order
 * (which is completion order): a settle counts when it ARRIVED (`arrivalSeq`), and a reissue
 * raises the allowance only when it was ANSWERED (`responseSeq`), since the plugin cannot know the
 * hold came back before then. So a settle sent before its reissue was answered is reported, as are
 * an unkeyed repeat, a hold returned under different keys, and one a key never returned again.
 * The order is the fake server's, not the hook's: a settle racing a reissue's answer inside the
 * server is ordered by when it arrived there, not by what the hook had observed when it sent it.
 */
export function secondSettles(log: Recorded[]): string[] {
	type Event =
		| { at: number; kind: "returned"; key: string; transferId: string }
		| { at: number; kind: "settle"; transferId: string };
	const events: Event[] = [];
	for (const r of log) {
		// Only an answer the client RECEIVED can return the hold to it: a reissue whose client had
		// hung up gave the plugin nothing to settle again.
		if (r.path === "/v1/authorize" && r.status === 200 && r.delivered) {
			const key = r.body.idempotencyKey;
			const transferId = (r.response as { transferId?: unknown } | null)?.transferId;
			if (typeof key === "string" && typeof transferId === "string") {
				events.push({ at: r.responseSeq, kind: "returned", key, transferId });
			}
		} else if (r.path === "/v1/settle") {
			events.push({ at: r.arrivalSeq, kind: "settle", transferId: String(r.body.transferId) });
		}
	}
	events.sort((a, b) => a.at - b.at);
	const allowed = new Map<string, number>();
	const returned = new Map<string, Map<string, number>>();
	const settled = new Map<string, number>();
	const over: string[] = [];
	for (const e of events) {
		if (e.kind === "returned") {
			const byHold = returned.get(e.key) ?? new Map<string, number>();
			const before = byHold.get(e.transferId) ?? 0;
			byHold.set(e.transferId, before + 1);
			returned.set(e.key, byHold);
			// A reissue (this key returned the hold before) grants one more settle, for the settle it
			// retries: only while every settle the hold was allowed has been attempted, so two
			// authorizes ahead of any settle grant nothing between them.
			const allowance = allowed.get(e.transferId) ?? 1;
			if (before > 0 && (settled.get(e.transferId) ?? 0) >= allowance) {
				allowed.set(e.transferId, allowance + 1);
			}
		} else {
			const n = (settled.get(e.transferId) ?? 0) + 1;
			settled.set(e.transferId, n);
			if (n > (allowed.get(e.transferId) ?? 1)) over.push(e.transferId);
		}
	}
	return over;
}
export let delayMs: number;
/** One counter for the fake server's arrival and response stamps (`Recorded`), never reset: only order matters. */
export let serverSeq = 0;
/** What the fake server's /v1/health publishes: none, an older server, unless a test says. Null: health fails. */
export let capabilities: string[] | null;
/** The next N /v1/health probes fail (503) before it answers `capabilities`: a TRANSIENT failure. */
export let healthFailures = 0;

export type Responder = (
	path: string,
	body: Record<string, unknown>,
) => { status: number; json: unknown };

export let nextTransfer = 0;
export const okResponder: Responder = (path) => {
	if (path === "/v1/authorize") {
		nextTransfer += 1;
		return { status: 200, json: { transferId: `tx_${nextTransfer}`, estimatedCost: 1 } };
	}
	return { status: 200, json: { settled: true, aborted: true } };
};

/** A recording server: a fixed responder, or a pass-through to a real usertrust-server. */
export function startServer(
	responder: Responder | { forwardTo: string; key: string },
): Promise<void> {
	return new Promise((resolve) => {
		fake = createServer((req, res) => {
			if (req.method === "GET" && req.url === "/v1/health") {
				// What the server honours: answered, never logged.
				void health(responder).then(({ status, json }) => {
					res.writeHead(status, { "content-type": "application/json" });
					res.end(JSON.stringify(json));
				});
				return;
			}
			// Bound to THIS test's log: a delayed answer must not land in the next test's.
			const log = requests;
			const delay = delayMs;
			let raw = "";
			req.on("data", (c) => {
				raw += c;
			});
			req.on("end", async () => {
				// Stamped before any await: the order requests reached the server.
				const arrivalSeq = ++serverSeq;
				const path = req.url ?? "";
				const body = JSON.parse(raw || "{}") as Record<string, unknown>;
				if (delay > 0) await new Promise((r) => setTimeout(r, delay));
				// An answer that outlived its test: the next test has its own log and its
				// own transfer ids (`nextTransfer`), which this responder must not touch.
				if (log !== requests) {
					res.destroy();
					return;
				}
				let out: { status: number; json: unknown };
				if (typeof responder === "function") {
					out = responder(path, body);
				} else {
					const r = await fetch(`${responder.forwardTo}${path}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${responder.key}`,
						},
						body: raw,
					});
					out = { status: r.status, json: await r.json() };
				}
				log.push({
					path,
					body,
					status: out.status,
					response: out.json,
					arrivalSeq,
					responseSeq: ++serverSeq,
					delivered: !res.destroyed && out.status !== 0,
				});
				if (res.destroyed) return;
				// Status 0: the request was processed, and its answer is lost.
				if (out.status === 0) {
					res.destroy();
					return;
				}
				res.writeHead(out.status, { "content-type": "application/json" });
				res.end(JSON.stringify(out.json));
			});
		});
		fake.listen(0, "127.0.0.1", () => {
			const address = fake?.address();
			port = typeof address === "object" && address !== null ? address.port : 0;
			resolve();
		});
	});
}

export async function health(
	responder: Responder | { forwardTo: string; key: string },
): Promise<{ status: number; json: unknown }> {
	if (typeof responder === "function") {
		if (healthFailures > 0) {
			healthFailures -= 1;
			return { status: 503, json: { error: "unavailable" } };
		}
		return capabilities === null
			? { status: 503, json: { error: "unavailable" } }
			: { status: 200, json: { status: "ok", capabilities } };
	}
	const r = await fetch(`${responder.forwardTo}/v1/health`);
	return { status: r.status, json: await r.json() };
}

/**
 * Make the session's pin again from the settings its next hook runs with, as a pin
 * deleted by hand (or swept, then resumed) is. A pinned session sees its server, key
 * or mode change no other way.
 */
export const repin = () => forgetPins({ UT_CC_STATE_DIR: stateDir });

export function run(
	name: string,
	input: Record<string, unknown>,
	env: Record<string, string> = {},
) {
	return runHook(join(HOOKS, name), input, {
		UT_CC_STATE_DIR: stateDir,
		UT_SERVER_URL: `http://127.0.0.1:${port}`,
		UT_SERVER_KEY: "k",
		...env,
	});
}

/** The entries one API response writes: partial stream entries, then the final one. */
export function responseEntries(
	id: string,
	model: string,
	u: Usage,
	extra: Record<string, unknown> = {},
	options: { partials?: number; complete?: boolean; text?: string; toolUse?: string } = {},
): string[] {
	const lines: string[] = [];
	const partials = options.partials ?? 2;
	// `toolUse`: the response issued that tool call (its `tool_use` block, by the call's id).
	const content =
		options.toolUse === undefined
			? [{ type: "text", text: options.text ?? "synthetic" }]
			: [{ type: "tool_use", id: options.toolUse, name: "Bash", input: { command: "ls" } }];
	const usage = (output: number) => ({
		input_tokens: u.input,
		cache_creation_input_tokens: u.cacheWrite,
		cache_read_input_tokens: u.cacheRead,
		output_tokens: output,
		cache_creation: u.cacheCreation ?? {
			ephemeral_5m_input_tokens: u.cacheWrite - (u.cacheWrite1h ?? 0),
			ephemeral_1h_input_tokens: u.cacheWrite1h ?? 0,
		},
		...(u.webSearches === undefined
			? {}
			: { server_tool_use: { web_search_requests: u.webSearches, web_fetch_requests: 0 } }),
		service_tier: "standard",
	});
	for (let i = 0; i < partials; i += 1) {
		lines.push(
			JSON.stringify({
				type: "assistant",
				sessionId: SESSION,
				uuid: `${id}-p${i}`,
				...extra,
				message: {
					id,
					model,
					role: "assistant",
					type: "message",
					stop_reason: null,
					content,
					usage: usage(Math.max(1, Math.floor((u.output * (i + 1)) / (partials + 2)))),
				},
			}),
		);
	}
	if (options.complete !== false) {
		lines.push(
			JSON.stringify({
				type: "assistant",
				sessionId: SESSION,
				uuid: `${id}-final`,
				...extra,
				message: {
					id,
					model,
					role: "assistant",
					type: "message",
					stop_reason: "end_turn",
					content,
					usage: { ...usage(u.output), iterations: [{ type: "message" }] },
				},
			}),
		);
	}
	return lines;
}

export const userLine = JSON.stringify({
	type: "user",
	sessionId: SESSION,
	message: { role: "user", content: "synthetic" },
});

export async function writeMain(lines: string[]) {
	await writeFile(mainTranscript, `${[userLine, ...lines].join("\n")}\n`);
}

export async function appendMain(lines: string[]) {
	await appendFile(mainTranscript, `${lines.join("\n")}\n`);
}

/**
 * The main transcript with `count` lines of `bytes` NULs each before `lines` — a
 * SPARSE file: the NULs are holes, so a long transcript costs no real I/O.
 */
export async function writeSparseMain(count: number, bytes: number, lines: string[]) {
	const handle = await open(mainTranscript, "w");
	try {
		const head = `${userLine}\n`;
		await handle.write(head, 0);
		let position = head.length;
		for (let i = 0; i < count; i += 1) {
			position += bytes - 1;
			await handle.write("\n", position);
			position += 1;
		}
		await handle.write(`${lines.join("\n")}\n`, position);
	} finally {
		await handle.close();
	}
}

export async function writeSubagent(agentId: string, agentType: string | null, lines: string[]) {
	const dir = join(projectDir, SESSION, "subagents");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, `agent-${agentId}.jsonl`), `${lines.join("\n")}\n`);
	if (agentType !== null) {
		await writeFile(
			join(dir, `agent-${agentId}.meta.json`),
			JSON.stringify({ agentType, description: "synthetic", toolUseId: "tu_spawn", spawnDepth: 1 }),
		);
	}
}

/** The run directory of a Workflow tool's agents, as Claude Code 2.1.319 names it (measured). */
export const WF = "wf_0123abcd-456";

/**
 * A Workflow tool's agent, written where Claude Code writes it: one level below subagents/, under
 * subagents/workflows/<wf_id>/, its meta file beside it with agentType "workflow-subagent".
 */
export async function writeWorkflowAgent(agentId: string, lines: string[], wf = WF) {
	const dir = join(projectDir, SESSION, "subagents", "workflows", wf);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, `agent-${agentId}.jsonl`), `${lines.join("\n")}\n`);
	await writeFile(
		join(dir, `agent-${agentId}.meta.json`),
		JSON.stringify({
			agentType: "workflow-subagent",
			isBuiltIn: true,
			workflowPhase: "Read",
			spawnDepth: 1,
		}),
	);
	await writeFile(join(dir, "journal.jsonl"), `${JSON.stringify({ type: "launched" })}\n`);
}

export function sub(agentId: string) {
	return { agentId, isSidechain: true };
}

export const u = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

// A variable specifier: the hook is plain .mjs with no declaration file, and a literal import would add a new typed error.
export const TRANSCRIPT_HOOK = "../hooks/transcript.mjs";

export const settles = () => requests.filter((r) => r.path === "/v1/settle");
export const authorizes = () => requests.filter((r) => r.path === "/v1/authorize");
export const aborts = () => requests.filter((r) => r.path === "/v1/abort");
export const transferOf = (r: Recorded | undefined) =>
	(r?.response as { transferId?: string } | undefined)?.transferId;

export const cursorPath = (agentId = "main") =>
	join(stateDir, "transcripts", `${SESSION}__${agentId}.json`);
export async function readCursor(agentId = "main"): Promise<Cursor> {
	return JSON.parse(await readFile(cursorPath(agentId), "utf-8")) as Cursor;
}
/** Pending-hold files (live), excluding the transcripts dir. */
export async function holdFiles() {
	// `watch.jsonl` is the plugin's watch log (a give-back of a hold whose call ran writes a gap
	// record there), not a hold.
	// `capabilities` holds the server's remembered answer (lib.mjs `rememberCapabilities`), not a hold.
	return (await readdir(stateDir))
		.filter((n) => n !== "transcripts" && n !== "watch.jsonl" && n !== "capabilities")
		.sort();
}

export async function setUp() {
	stateDir = await mkdtemp(join(tmpdir(), "utcc-tx-state-"));
	projectDir = await mkdtemp(join(tmpdir(), "utcc-tx-proj-"));
	mainTranscript = join(projectDir, `${SESSION}.jsonl`);
	requests = [];
	nextTransfer = 0;
	delayMs = 0;
	capabilities = [];
	healthFailures = 0;
}
export async function tearDown() {
	// The invariant a settle's 404 rests on (post-tool-use.mjs `settleEstimateHold`):
	// across every path these tests drive — estimate, transcript window, remainder,
	// retries, faults — the plugin never sends a second settle for any transferId, but
	// for the one idempotent retry (`secondSettles`).
	expect(secondSettles(requests), "a transferId was settled twice").toEqual([]);
	fake?.closeAllConnections();
	fake?.close();
	fake = undefined;
	await real?.close();
	real = undefined;
}

export const stopInput = () => ({ session_id: SESSION, transcript_path: mainTranscript });
export const preInput = (toolUseId: string, extra: Record<string, unknown> = {}) => ({
	...stopInput(),
	tool_name: "Bash",
	tool_use_id: toolUseId,
	tool_input: { command: "ls" },
	...extra,
});
export const postInput = (toolUseId: string, extra: Record<string, unknown> = {}) => ({
	...stopInput(),
	tool_use_id: toolUseId,
	tool_response: "eight ch",
	...extra,
});

/** C0 (ESC, BEL), DEL and C1 (CSI) — anything a terminal could act on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control chars is the point
export const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
export const HOSTILE = "\u001b[2J\u001b]0;pwned\u0007\u007f\u009b";

/**
 * A hold's file name (lib.mjs `holdFilePath`): by its call (the tool_use_id, or the
 * transferId when the host sends none) AND its transfer.
 */
export function holdFile(call: string, transferId: string, kind = "json", agentId = "main") {
	return `${SESSION}__${agentId}__${call}.${transferId}.${kind}`;
}

/** Every hold-state file left: pending (`.json`) and settle-attempted (`.settling`). */
export async function holdStateFiles() {
	return (await readdir(stateDir)).filter(
		(n) => n.endsWith(".json") || n.endsWith(".settling") || n.endsWith(".releasing"),
	);
}

/** JSON.stringify({command:"ls"}) is 16 chars → 4 estimated tokens; the output hold is 4096. */
export const TOOL_INPUT_ESTIMATE = 4;
export const TOOL_OUTPUT_HOLD = 4096;

export const ALL_CAPABILITIES = [
	"release",
	"idempotency-key",
	"principal",
	"settlement-unrecoverable",
];

/** The key a vehicle of these message ids is authorized under (pinned: a change orphans parked retries). */
export function keyOf(agentId: string, ids: string[]): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([SESSION, agentId, [...ids].sort()]))
		.digest("hex");
	return `cc:${digest.slice(0, 48)}`;
}

export type SettleFault =
	| "post-then-500"
	| "500-before-post"
	| "post-then-lost"
	| "404-restarted"
	| "settled-false"
	| "409-duplicate"
	| "400";

/**
 * A fake that keeps usertrust #205's contract for keys: a replayed authorize of a
 * key with a live hold gets THAT hold back; a key whose charge stands is 409
 * `already_settled`, at authorize and at a second settle. `charges` is the ledger:
 * one entry per posted key. Faults apply to the next settle of the named hold.
 */
export function keyedServer() {
	const holds = new Map<string, { key: string | undefined }>();
	const live = new Map<string, string>();
	const charged = new Set<string>();
	const charges: Array<{ key: string | undefined; transferId: string; inputTokens: unknown }> = [];
	const faults = new Map<string, SettleFault>();
	/** Set: every authorize answers this status, and nothing is held. */
	const authorizeFault: { status: number | null } = { status: null };
	let next = 0;
	const responder: Responder = (path, body) => {
		const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined;
		if (path === "/v1/authorize") {
			if (authorizeFault.status !== null) {
				return { status: authorizeFault.status, json: { error: "unavailable" } };
			}
			if (key !== undefined && charged.has(key)) {
				return { status: 409, json: { error: "already_settled", reason: "already charged" } };
			}
			const replay = key === undefined ? undefined : live.get(key);
			if (replay !== undefined)
				return {
					status: 200,
					json: { transferId: replay, estimatedCost: 1, expiresInMs: 300_000 },
				};
			next += 1;
			const transferId = `tx_${next}`;
			holds.set(transferId, { key });
			if (key !== undefined) live.set(key, transferId);
			return { status: 200, json: { transferId, estimatedCost: 1, expiresInMs: 300_000 } };
		}
		const transferId = String(body.transferId);
		const hold = holds.get(transferId);
		if (path === "/v1/settle") {
			const fault = faults.get(transferId);
			faults.delete(transferId);
			if (fault === "404-restarted") {
				// The server restarted: it holds nothing, and remembers no live key.
				holds.clear();
				live.clear();
				return { status: 404, json: { error: "not_found" } };
			}
			if (hold === undefined) return { status: 404, json: { error: "not_found" } };
			if (fault === "500-before-post") return { status: 500, json: { error: "internal" } };
			if (fault === "400") return { status: 400, json: { error: "bad_request" } };
			holds.delete(transferId);
			if (hold.key !== undefined) live.delete(hold.key);
			if (fault === "settled-false") {
				// The ledger post is ambiguous: the hold is spent, and nothing is known.
				return { status: 200, json: { settled: false, transferId } };
			}
			if (fault === "409-duplicate" && hold.key !== undefined) charged.add(hold.key);
			if (hold.key !== undefined && charged.has(hold.key)) {
				return { status: 409, json: { error: "already_settled", reason: "duplicate" } };
			}
			if (hold.key !== undefined) charged.add(hold.key);
			charges.push({ key: hold.key, transferId, inputTokens: body.inputTokens });
			if (fault === "post-then-500") return { status: 500, json: { error: "internal" } };
			if (fault === "post-then-lost") return { status: 0, json: null };
			return { status: 200, json: { settled: true, transferId } };
		}
		// /v1/release, /v1/abort
		holds.delete(transferId);
		if (hold?.key !== undefined) live.delete(hold.key);
		return { status: 200, json: { released: true } };
	};
	return { responder, charges, charged, faults, authorizeFault };
}

export interface CursorV2 extends Cursor {
	unresolved: Record<string, { ids: string[]; inputTokens: number }>;
}

export const releases = () => requests.filter((r) => r.path === "/v1/release");

// An importer reads these bindings live and cannot assign them.
export function setStateDir<T extends typeof stateDir>(value: T): T {
	stateDir = value;
	return value;
}
export function setReal<T extends typeof real>(value: T): T {
	real = value;
	return value;
}
export function setPort<T extends typeof port>(value: T): T {
	port = value;
	return value;
}
export function setRequests<T extends typeof requests>(value: T): T {
	requests = value;
	return value;
}
export function setDelayMs<T extends typeof delayMs>(value: T): T {
	delayMs = value;
	return value;
}
export function setCapabilities<T extends typeof capabilities>(value: T): T {
	capabilities = value;
	return value;
}
export function setHealthFailures<T extends typeof healthFailures>(value: T): T {
	healthFailures = value;
	return value;
}
export function setNextTransfer<T extends typeof nextTransfer>(value: T): T {
	nextTransfer = value;
	return value;
}
