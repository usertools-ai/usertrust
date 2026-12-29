// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Web searches through the openclaw integration: the count a provider's own chunk reports is passed to the settle,
 * once, and a search tool the request shows is stated at authorize.
 *
 * The host's own events carry no search count, so a stream of them settles with the parameters it always had.
 */

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthorizeParams, Governor, SettleParams } from "usertrust";
import { createGovernor, trust } from "usertrust";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	asEngine,
	create,
	dataOf,
	destroy,
	makeCappingEngine,
	makeRecordingAudit,
	openaiClient,
} from "../../core/tests/govern/search-fee-fakes.js";
import { wrapCompleteWithGovernance, wrapStreamWithGovernance } from "../src/stream-governor.js";
import { createAccumulator } from "../src/token-extractor.js";
import type { Context, StreamEvent } from "../src/types.js";
import {
	doneEvent,
	makeAssistantMessage,
	makeContext,
	makeModel,
	makeUsage,
	startEvent,
	streamOf,
	textDelta,
} from "./host-fixtures.js";

/** A provider's own chunk, handed through by a host that does not normalize it. */
const raw = (chunk: Record<string, unknown>): StreamEvent => chunk as unknown as StreamEvent;
const anthropicStart = (searches: unknown) =>
	raw({
		type: "message_start",
		message: { usage: { input_tokens: 10, server_tool_use: { web_search_requests: searches } } },
	});
const anthropicDelta = (searches: unknown) =>
	raw({
		type: "message_delta",
		usage: { output_tokens: 5, server_tool_use: { web_search_requests: searches } },
	});
const openaiCompleted = (searches: unknown, tools?: unknown[]) =>
	raw({
		type: "response.completed",
		response: {
			output: [],
			...(tools === undefined ? {} : { tools }),
			tool_usage: { web_search: { num_requests: searches } },
		},
	});

function accumulate(events: StreamEvent[]) {
	const accumulator = createAccumulator();
	for (const event of events) accumulator.update(event);
	return accumulator.result();
}

describe("the accumulator reads a provider chunk's web search count", () => {
	it("a cumulative count is the largest reading, never a sum", () => {
		const usage = accumulate([
			anthropicStart(0),
			anthropicDelta(1),
			anthropicDelta(2),
			anthropicDelta(3),
			doneEvent(makeUsage(100, 50)),
		]);
		expect(usage.webSearches).toEqual({ count: 3, source: "provider" });
	});

	it("a repeated count is counted once", () => {
		expect(
			accumulate([anthropicDelta(3), anthropicDelta(3), anthropicDelta(3)]).webSearches,
		).toEqual({
			count: 3,
			source: "provider",
		});
		expect(accumulate([openaiCompleted(2), openaiCompleted(2)]).webSearches).toEqual({
			count: 2,
			source: "provider",
		});
	});

	it("a later, smaller reading does not lower it", () => {
		expect(accumulate([anthropicDelta(3), anthropicDelta(1)]).webSearches?.count).toBe(3);
	});

	it("a count that cannot be used stays refused, whatever follows", () => {
		const usage = accumulate([anthropicDelta(20_000), anthropicDelta(3)]);
		expect(usage.webSearches?.refused).toBe(20_000);
		expect(usage.webSearches?.count).toBe(0);
	});

	it("the host's own events report none, and the result is the one they always gave", () => {
		const usage = accumulate([startEvent(), textDelta("Hi"), doneEvent(makeUsage(100, 50))]);
		expect(usage).not.toHaveProperty("webSearches");
		expect(usage).toEqual({
			inputTokens: 100,
			outputTokens: 50,
			chunksDelivered: 3,
			usageReported: true,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	});
});

/** A governor that records what it is asked, and answers as a dry run would. */
function recordingGovernor() {
	const authorized: AuthorizeParams[] = [];
	const settled: (SettleParams | undefined)[] = [];
	const governor = {
		budgetRemaining: () => 1_000_000,
		authorize: vi.fn(async (params: AuthorizeParams) => {
			authorized.push(params);
			return { transferId: "tx_1", estimatedCost: 100, model: params.model, createdAt: "now" };
		}),
		settle: vi.fn(async (_auth: unknown, params?: SettleParams) => {
			settled.push(params);
			return { transferId: "tx_1", cost: 1, budgetRemaining: 999_999, settled: true };
		}),
		abort: vi.fn(async () => {}),
	} as unknown as Governor;
	return { governor, authorized, settled };
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
	for await (const _event of stream) {
	}
}

describe("a governed stream settles with the searches its chunks reported", () => {
	it("passes the largest reading to the settle, once", async () => {
		const { governor, settled } = recordingGovernor();
		const events = [
			startEvent(),
			anthropicStart(0),
			anthropicDelta(2),
			anthropicDelta(3),
			doneEvent(makeUsage(100, 50)),
		];
		await drain(
			await wrapStreamWithGovernance(streamOf(events), governor)(makeModel(), makeContext()),
		);
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({
			inputTokens: 100,
			outputTokens: 50,
			webSearches: 3,
			webSearchSource: "provider",
		});
	});

	it("passes on the search tool the response lists, the dearer when it lists both", async () => {
		const settledWith = async (chunk: StreamEvent) => {
			const { governor, settled } = recordingGovernor();
			const events = [startEvent(), chunk, doneEvent(makeUsage(100, 50))];
			await drain(
				await wrapStreamWithGovernance(streamOf(events), governor)(
					{ ...makeModel(), id: "gpt-4o" },
					makeContext(),
				),
			);
			return settled[0];
		};
		expect(await settledWith(openaiCompleted(3, [{ type: "web_search" }]))).toMatchObject({
			webSearches: 3,
			webSearchSource: "provider",
			webSearchTool: "web_search",
		});
		expect(
			await settledWith(
				openaiCompleted(3, [{ type: "web_search" }, { type: "web_search_preview" }]),
			),
		).toMatchObject({ webSearches: 3, webSearchTool: "web_search_preview" });
		// A response that lists no search tool, and one that is Anthropic's, name none.
		for (const chunk of [
			openaiCompleted(3),
			openaiCompleted(3, [{ type: "function", name: "lookup" }]),
			anthropicDelta(3),
		]) {
			const settle = await settledWith(chunk);
			expect(settle).toMatchObject({ webSearches: 3 });
			expect(settle).not.toHaveProperty("webSearchTool");
		}
		// No searches, or a count that cannot be used: nothing is named.
		expect(await settledWith(openaiCompleted(0, [{ type: "web_search" }]))).not.toHaveProperty(
			"webSearchTool",
		);
		expect(await settledWith(openaiCompleted(20_000, [{ type: "web_search" }]))).not.toHaveProperty(
			"webSearchTool",
		);
	});

	it("a refused reading reaches the governor as a figure it refuses and records", async () => {
		for (const [reported, sent] of [
			[20_000, 20_000],
			[2.5, 2.5],
			[-4, -1],
			["3", -1],
		] as const) {
			const { governor, settled } = recordingGovernor();
			const events = [anthropicDelta(reported), anthropicDelta(3), doneEvent(makeUsage(100, 50))];
			await drain(
				await wrapStreamWithGovernance(streamOf(events), governor)(makeModel(), makeContext()),
			);
			expect(settled[0]?.webSearches, String(reported)).toBe(sent);
		}
	});

	it("a stream of the host's own events settles with the parameters it always had", async () => {
		const { governor, settled, authorized } = recordingGovernor();
		const events = [startEvent(), textDelta("Hi"), doneEvent(makeUsage(100, 50))];
		await drain(
			await wrapStreamWithGovernance(streamOf(events), governor)(makeModel(), makeContext()),
		);
		expect(settled[0]).toEqual({
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			chunksDelivered: 3,
			usageSource: "provider",
		});
		expect(authorized[0]).not.toHaveProperty("webSearch");
		// A count of zero says nothing more than no count.
		const zero = recordingGovernor();
		await drain(
			await wrapStreamWithGovernance(
				streamOf([anthropicDelta(0), doneEvent(makeUsage(100, 50))]),
				zero.governor,
			)(makeModel(), makeContext()),
		);
		expect(zero.settled[0]).not.toHaveProperty("webSearches");
		expect(zero.settled[0]).not.toHaveProperty("webSearchSource");
	});
});

describe("a request that shows a web search tool states it at authorize", () => {
	const withTools = (tools: unknown[]): Context => ({ ...makeContext(), tools: tools as never });
	const authorizeOf = async (modelId: string, context: Context) => {
		const { governor, authorized } = recordingGovernor();
		const events = [startEvent(), doneEvent(makeUsage(100, 50))];
		await drain(
			await wrapStreamWithGovernance(streamOf(events), governor)(
				{ ...makeModel(), id: modelId },
				context,
			),
		);
		return authorized[0];
	};

	it("Anthropic's tool, with its own cap", async () => {
		const tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
		expect((await authorizeOf("claude-sonnet-4-6", withTools(tools)))?.webSearch).toEqual({
			maxSearches: 5,
		});
		const uncapped = [{ type: "web_search_20250305", name: "web_search" }];
		expect((await authorizeOf("claude-sonnet-4-6", withTools(uncapped)))?.webSearch).toEqual({});
	});

	it("OpenAI's two tools, each by its name", async () => {
		expect((await authorizeOf("gpt-4o", withTools([{ type: "web_search" }])))?.webSearch).toEqual({
			tool: "web_search",
		});
		expect(
			(await authorizeOf("gpt-4o", withTools([{ type: "web_search_preview" }])))?.webSearch,
		).toEqual({ tool: "web_search_preview" });
		// Both in one request: the dearer one is stated.
		expect(
			(
				await authorizeOf(
					"gpt-4o",
					withTools([{ type: "web_search" }, { type: "web_search_preview" }]),
				)
			)?.webSearch,
		).toEqual({ tool: "web_search_preview" });
	});

	it("function tools, another maker's model and another provider's tool state nothing", async () => {
		const fn = { name: "web_search", description: "search", parameters: {} };
		expect(await authorizeOf("claude-sonnet-4-6", withTools([fn]))).not.toHaveProperty("webSearch");
		expect(await authorizeOf("claude-sonnet-4-6", makeContext())).not.toHaveProperty("webSearch");
		const anthropicTool = [{ type: "web_search_20250305", name: "web_search" }];
		expect(await authorizeOf("gemini-2.5-pro", withTools(anthropicTool))).not.toHaveProperty(
			"webSearch",
		);
		expect(await authorizeOf("gpt-4o", withTools(anthropicTool))).not.toHaveProperty("webSearch");
		expect(
			await authorizeOf("claude-sonnet-4-6", withTools([{ type: "web_fetch_20250910" }])),
		).not.toHaveProperty("webSearch");
	});

	it("a completed call states it too, and settles with no count of its own", async () => {
		const { governor, authorized, settled } = recordingGovernor();
		const complete = vi.fn(async () => makeAssistantMessage(makeUsage(100, 50)));
		await wrapCompleteWithGovernance(complete as never, governor)(
			{ ...makeModel(), id: "claude-sonnet-4-6" },
			withTools([{ type: "web_search_20250305", name: "web_search", max_uses: 2 }]),
		);
		expect(authorized[0]?.webSearch).toEqual({ maxSearches: 2 });
		expect(settled[0]).toMatchObject({ inputTokens: 100, outputTokens: 50 });
		expect(settled[0]).not.toHaveProperty("webSearches");
	});
});

describe("a search tool that only the response lists, through a real controller", () => {
	let dir: string;
	beforeEach(() => {
		// A directory of its own for each test, left in the system's temporary folder.
		dir = mkdtempSync(join(tmpdir(), "openclaw-search-"));
		process.env.USERTRUST_TEST = "1";
	});
	afterEach(() => {
		process.env.USERTRUST_TEST = "";
	});

	const vault = (name: string) => {
		const base = join(dir, name);
		mkdirSync(join(base, ".usertrust"), { recursive: true });
		return base;
	};
	/** One governed stream by gpt-4o: what its `llm_call` record says it cost. */
	async function throughOpenclaw(name: string, chunks: StreamEvent[]) {
		const audit = makeRecordingAudit();
		const governor = await createGovernor({
			budget: 10_000_000,
			vaultBase: vault(name),
			_engine: asEngine(makeCappingEngine()),
			_audit: audit,
		});
		const events = [startEvent(), ...chunks, doneEvent(makeUsage(1200, 340))];
		await drain(
			await wrapStreamWithGovernance(streamOf(events), governor)(
				{ ...makeModel(), id: "gpt-4o" },
				makeContext(),
			),
		);
		await governor.destroy();
		return dataOf(audit, "llm_call")[0] ?? {};
	}
	/** The same response, not streamed, through `trust()`. */
	async function throughTrust(name: string, response: Record<string, unknown>) {
		const audit = makeRecordingAudit();
		const governed = await trust(
			openaiClient({
				response: { ...response, usage: { input_tokens: 1200, output_tokens: 340 } },
			}).client,
			{
				budget: 10_000_000,
				vaultBase: vault(name),
				_engine: asEngine(makeCappingEngine()),
				_audit: audit,
			},
		);
		await create(governed, ["responses"], { model: "gpt-4o", input: "Hi", max_output_tokens: 64 });
		await destroy(governed);
		return dataOf(audit, "llm_call")[0] ?? {};
	}
	const money = (data: Record<string, unknown>) => ({
		cost: data.cost,
		toolFees: data.toolFees,
		chargeFormula: data.chargeFormula,
	});
	const searched = (tools: unknown[]) => ({
		output: [],
		tools,
		tool_usage: { web_search: { num_requests: 3 } },
	});

	it("three searches by gpt-4o with `web_search` from a stored prompt cost 300, as through trust()", async () => {
		const response = searched([{ type: "web_search" }]);
		const plain = await throughOpenclaw("plain", []);
		const viaOpenclaw = await throughOpenclaw("oc", [
			raw({ type: "response.completed", response }),
		]);
		expect(viaOpenclaw.toolFees).toEqual([
			{ tool: "web_search", count: 3, ratePer1k: 100_000, source: "provider" },
		]);
		expect((viaOpenclaw.cost as number) - (plain.cost as number)).toBe(300);
		expect(money(viaOpenclaw)).toEqual(money(await throughTrust("trust", response)));
	});

	it("a response that lists both tools is charged as trust() charges it, at the dearer rate", async () => {
		const response = searched([{ type: "web_search" }, { type: "web_search_preview" }]);
		const viaOpenclaw = await throughOpenclaw("oc", [
			raw({ type: "response.completed", response }),
		]);
		expect(viaOpenclaw.toolFees).toEqual([
			{ tool: "web_search", count: 3, ratePer1k: 250_000, source: "provider" },
		]);
		expect(money(viaOpenclaw)).toEqual(money(await throughTrust("trust", response)));
	});
});
