// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * One `trust()` client whose calls overlap. Each call saves the running total to `spend-ledger.json`, and two saves could
 * overtake each other: the lower total landed last, and a client started afterwards went on from it, over the budget.
 * On the disk here the first save takes longest, so a save that does not wait for it shows every time, not now and then.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trust } from "../../src/govern.js";
import { createGovernor } from "../../src/headless.js";

const disk = vi.hoisted(() => ({ firstTakes: 0 }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		rename: async (from: string, to: string) => {
			if (disk.firstTakes > 0 && to.endsWith("spend-ledger.json")) {
				const ms = disk.firstTakes;
				disk.firstTakes = 0;
				await new Promise((r) => setTimeout(r, ms));
			}
			return real.rename(from, to);
		},
	};
});
const MODEL = "claude-sonnet-4-6";
const USAGE = { input_tokens: 1000, output_tokens: 400 };
/** What a call of `USAGE` costs. */
const CALL = 90;
const PARAMS = { model: MODEL, max_tokens: 500, messages: [{ role: "user", content: "hi" }] };

async function* chunks() {
	yield {
		type: "message_start",
		message: { id: "m", role: "assistant", model: MODEL, content: [], usage: USAGE },
	};
	yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } };
	yield {
		type: "message_delta",
		delta: { stop_reason: "end_turn" },
		usage: { output_tokens: USAGE.output_tokens },
	};
	yield { type: "message_stop" };
}

/** Answers come 100 ms apart, so of calls made at once the first is being saved before the next one's cost is known. */
let asked = 0;
/** The next save lands after all those of `n` calls made at once, unless they wait for it. */
const slowDisk = (n: number): void => {
	disk.firstTakes = 100 * n + 400;
};
const nextAnswer = () => new Promise((r) => setTimeout(r, 100 * asked++));

const provider = {
	messages: {
		create: async (p: { stream?: boolean }) => {
			await nextAnswer();
			return p.stream === true
				? chunks()
				: {
						id: "m",
						type: "message",
						role: "assistant",
						model: MODEL,
						content: [{ type: "text", text: "ok" }],
						usage: USAGE,
					};
		},
	},
};

interface Client {
	messages: { create(p: object): Promise<{ response: AsyncIterable<unknown> }> };
	governAction(a: object, run: () => Promise<string>): Promise<unknown>;
	destroy(): Promise<void>;
}

let root = "";
const open: { destroy(): Promise<void> }[] = [];
const testLedger = () => ({
	spendPending: async (p: { transferId: string }) => ({ transferId: p.transferId }),
	postPendingSpend: async () => {},
	voidPendingSpend: async () => {},
	destroy: () => {},
});
async function client(budget = 100_000): Promise<Client> {
	const c = (await trust(
		provider as never,
		{ budget, dryRun: false, vaultBase: root, _engine: testLedger() } as never,
	)) as unknown as Client;
	open.push(c);
	return c;
}
const onDisk = (): number =>
	JSON.parse(readFileSync(join(root, ".usertrust", "spend-ledger.json"), "utf8")).budgetSpent;
const call = (c: Client) => c.messages.create(PARAMS);
const act = (c: Client) =>
	c.governAction({ kind: "tool_use", name: "run", cost: 100 }, async () => {
		await nextAnswer();
		return "ok";
	});
const times = (n: number, run: () => Promise<unknown>) =>
	Promise.all(Array.from({ length: n }, run));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "spend-turns-"));
	mkdirSync(join(root, ".usertrust"));
	disk.firstTakes = 0;
	asked = 0;
});
afterEach(async () => {
	for (const c of open.splice(0)) await c.destroy();
	rmSync(root, { recursive: true, force: true });
});

describe("saves that overlap", () => {
	it.each([
		["2 calls at once", 2, call, CALL],
		["10 calls at once", 10, call, CALL],
		["2 actions at once", 2, act, 100],
		["10 actions at once", 10, act, 100],
	] as const)(
		"%s: the file holds what all of them cost",
		async (_name, n, run, each) => {
			const c = await client();
			slowDisk(n);
			await times(n, () => run(c));
			expect(onDisk()).toBe(n * each);
		},
		30_000,
	);

	it("a stream started as soon as the one before it ends", async () => {
		const c = await client();
		slowDisk(2);
		for (let i = 0; i < 2; i++) {
			const { response } = await c.messages.create({ ...PARAMS, stream: true });
			for await (const _ of response) {
				// Read to the end.
			}
		}
		await c.destroy();
		expect(onDisk()).toBe(2 * CALL);
	}, 30_000);

	it("createGovernor(): settlements at once", async () => {
		const gov = await createGovernor({ budget: 100_000, dryRun: true, vaultBase: root });
		open.push(gov);
		slowDisk(5);
		const receipts = await Promise.all(
			Array.from({ length: 5 }, async () => {
				const auth = await gov.authorize({
					model: MODEL,
					estimatedInputTokens: 1000,
					maxOutputTokens: 500,
				});
				return gov.settle(auth, { inputTokens: 1000, outputTokens: 400 });
			}),
		);
		expect(onDisk()).toBe(receipts.reduce((sum, r) => sum + r.cost, 0));
	}, 30_000);

	it("a trust() client and a createGovernor() controller at once", async () => {
		const c = await client();
		const gov = await createGovernor({ budget: 100_000, dryRun: true, vaultBase: root });
		open.push(gov);
		const auth = await gov.authorize({
			model: MODEL,
			estimatedInputTokens: 1000,
			maxOutputTokens: 500,
		});
		slowDisk(1);
		const [, receipt] = await Promise.all([
			act(c),
			gov.settle(auth, { inputTokens: 1000, outputTokens: 400 }),
		]);
		expect(receipt.cost).toBeGreaterThan(0);
		expect(onDisk()).toBe(100 + receipt.cost);
	}, 30_000);
});

describe("the limit after a restart", () => {
	it("counts every call made before it, also those made at once", async () => {
		const BUDGET = 1_000;
		const first = await client(BUDGET);
		slowDisk(5);
		await times(5, () => call(first));
		await first.destroy();

		const second = await client(BUDGET);
		let more = 0;
		let refusal: unknown;
		while (refusal === undefined && more < 20) {
			try {
				await call(second);
				more += 1;
			} catch (err) {
				refusal = err;
			}
		}
		expect((5 + more) * CALL).toBeLessThanOrEqual(BUDGET);
		expect(String(refusal)).toMatch(/budget/i);
		// Not refused for something else: the second client did go on from the first one's total.
		expect(more).toBeGreaterThan(0);
		expect(onDisk()).toBe((5 + more) * CALL);
	}, 30_000);
});
