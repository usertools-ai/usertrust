// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/** One Anthropic call costs the same whether its reply is streamed or not. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { trust } from "../../src/govern.js";
import type { TrustReceipt } from "../../src/shared/types.js";

const MODEL = "claude-sonnet-5";

const USAGE = {
	input_tokens: 2,
	cache_creation_input_tokens: 1_703,
	cache_read_input_tokens: 418_007,
	cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_703 },
	output_tokens: 500,
	output_tokens_details: { thinking_tokens: 120 },
	service_tier: "standard",
};

const MESSAGE = {
	id: "msg_1",
	type: "message",
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	model: MODEL,
	stop_reason: "end_turn",
	usage: USAGE,
};

async function* events() {
	yield { type: "message_start", message: { ...MESSAGE, content: [], stop_reason: null } };
	yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } };
	yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: USAGE };
	yield { type: "message_stop" };
}

const client = () => ({
	messages: {
		create: async (params: { stream?: boolean; [key: string]: unknown }): Promise<unknown> =>
			params.stream === true ? events() : MESSAGE,
	},
});

const REQUEST = {
	model: MODEL,
	max_tokens: 1_000,
	messages: [{ role: "user", content: "hi" }],
};

describe("cache tokens on a non-streamed Anthropic reply", () => {
	let vaultBase: string;
	beforeEach(() => {
		vaultBase = mkdtempSync(join(tmpdir(), "reply-cache-"));
	});
	afterEach(() => {
		rmSync(vaultBase, { recursive: true, force: true });
	});

	it("are on the receipt, at the same cost as the streamed call", async () => {
		const governed = await trust(client(), { dryRun: true, budget: 1_000_000, vaultBase });

		const { response: streamed } = (await governed.messages.create({
			...REQUEST,
			stream: true,
		})) as { response: AsyncIterable<unknown> & { receipt: Promise<TrustReceipt> } };
		for await (const _event of streamed) {
			// read to the end, so the call settles
		}
		const streamedReceipt = await streamed.receipt;

		const { receipt } = (await governed.messages.create(REQUEST)) as { receipt: TrustReceipt };
		await governed.destroy();

		expect(receipt.usageSource).toBe("provider");
		expect(receipt.usage).toEqual({
			inputTokens: 2,
			outputTokens: 500,
			cacheReadTokens: 418_007,
			cacheWriteTokens: 1_703,
		});
		expect(receipt.cacheWrite1h).toEqual({ tokens: 1_703, ratePer1k: 40 });
		// 2 x 20 + 500 x 100 + 418,007 x 2 + 1,703 x 40 = 954,174, / 1000 -> 955.
		expect(receipt.cost).toBe(955);
		expect(streamedReceipt.usage).toEqual(receipt.usage);
		expect(streamedReceipt.cost).toBe(receipt.cost);
	});
});
