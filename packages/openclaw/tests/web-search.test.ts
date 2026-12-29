// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Web searches through the openclaw integration: the count a provider's own chunk reports is passed to the settle,
 * once, and a search tool the request shows is stated at authorize.
 *
 * The host's own events carry no search count, so a stream of them settles with the parameters it always had.
 */

import type { AuthorizeParams, Governor, SettleParams } from "usertrust";
import { describe, expect, it, vi } from "vitest";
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
const openaiCompleted = (searches: unknown) =>
	raw({
		type: "response.completed",
		response: { output: [], tool_usage: { web_search: { num_requests: searches } } },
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
