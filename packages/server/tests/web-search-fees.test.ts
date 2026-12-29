// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `web-search-fees`: an authorize states the request's web search tool, a settle states the provider's count, and
 * the fee is charged by the controller's rule and written to the chain.
 *
 * Read back from `events.jsonl`: a server that accepts the fields and drops them would still answer 200.
 *
 * Sonnet is 30 in / 150 out per 1,000 tokens and one search is 100 usertokens, so 1,200 in + 340 out is 87 and three
 * searches are 300. The hold of 1,200 in (at the 1-hour write rate, 60) + 400 out is 132.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLedgerEvents } from "usertrust";
import { afterEach, describe, expect, it } from "vitest";
import { hashKey } from "../src/config.js";
import { createUsertrustServer, type UsertrustServer } from "../src/server.js";
import { AuthorizeRequestSchema, SettleRequestSchema } from "../src/wire.js";

const KEY = "ut_search_key";
const AUTHORIZE = { model: "claude-sonnet-4-6", estimatedInputTokens: 1200, maxOutputTokens: 400 };
const USAGE = { inputTokens: 1200, outputTokens: 340, usageSource: "provider" };
const FEES = "exact-ceil-1+tool-fees";

const fee = (count: number, ratePer1k: number, source = "provider") => [
	{ tool: "web_search", count, ratePer1k, source },
];

let server: UsertrustServer | undefined;
afterEach(async () => {
	await server?.close();
	server = undefined;
});

async function start(budget = 1_000_000): Promise<{ base: string; stateDir: string }> {
	const stateDir = await mkdtemp(join(tmpdir(), "utsrv-search-"));
	server = createUsertrustServer({
		config: {
			host: "127.0.0.1",
			port: 0,
			stateDir,
			enforcement: "enforce",
			pendingTtlMs: 300_000,
			dryRun: true,
			tenants: [{ id: "acme", keyHash: hashKey(KEY), budget }],
		},
	});
	const { port } = await server.listen();
	return { base: `http://127.0.0.1:${port}`, stateDir };
}

async function post(base: string, path: string, body: unknown) {
	const res = await fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
		body: JSON.stringify(body),
	});
	return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function chain(stateDir: string) {
	await server?.close();
	server = undefined;
	return readLedgerEvents(join(stateDir, "acme", ".usertrust")) as Array<{
		kind: string;
		data: Record<string, unknown>;
	}>;
}

describe("the `web-search-fees` capability", () => {
	it("is advertised on /v1/health", async () => {
		const { base } = await start();
		const health = (await (await fetch(`${base}/v1/health`)).json()) as { capabilities: string[] };
		expect(health.capabilities).toContain("web-search-fees");
	});
});

describe("an authorize that states a web search tool", () => {
	it("is held for its searches: cap x rate, or a flat 1,000", async () => {
		const { base } = await start();
		const plain = await post(base, "/v1/authorize", AUTHORIZE);
		expect(plain.json.estimatedCost).toBe(132);
		const capped = await post(base, "/v1/authorize", {
			...AUTHORIZE,
			webSearch: { maxSearches: 5 },
		});
		expect(capped.status).toBe(200);
		expect(capped.json.estimatedCost).toBe(632);
		const uncapped = await post(base, "/v1/authorize", { ...AUTHORIZE, webSearch: {} });
		expect(uncapped.json.estimatedCost).toBe(1132);
		// A cap that cannot be used is the controller's to answer, with the flat amount: it is not a bad request.
		for (const maxSearches of [0, -1, 2.5]) {
			const flat = await post(base, "/v1/authorize", { ...AUTHORIZE, webSearch: { maxSearches } });
			expect(flat.status, String(maxSearches)).toBe(200);
			expect(flat.json.estimatedCost, String(maxSearches)).toBe(1132);
		}
	});

	it("an OpenAI model is held at the rate of the tool stated", async () => {
		const { base } = await start();
		const gpt4o = { ...AUTHORIZE, model: "gpt-4o" };
		const plain = (await post(base, "/v1/authorize", gpt4o)).json.estimatedCost as number;
		const held = async (webSearch: unknown) =>
			(await post(base, "/v1/authorize", { ...gpt4o, webSearch })).json.estimatedCost;
		expect(await held({ tool: "web_search", maxSearches: 4 })).toBe(plain + 400);
		expect(await held({ tool: "web_search_preview", maxSearches: 4 })).toBe(plain + 1000);
		expect(await held({ maxSearches: 4 })).toBe(plain + 1000);
	});

	it("a malformed statement is a 400 before any hold", async () => {
		const { base, stateDir } = await start();
		for (const webSearch of ["yes", 5, [], { tool: "file_search" }, { maxSearches: "5" }, null]) {
			const res = await post(base, "/v1/authorize", { ...AUTHORIZE, webSearch });
			expect(res.status, JSON.stringify(webSearch)).toBe(400);
			expect(res.json.error).toBe("bad_request");
		}
		expect(await chain(stateDir)).toEqual([]);
	});
});

describe("a settle that states the provider's search count", () => {
	it("is charged the fee, on the answer and on the chain", async () => {
		const { base, stateDir } = await start();
		const auth = await post(base, "/v1/authorize", { ...AUTHORIZE, webSearch: { maxSearches: 5 } });
		const transferId = auth.json.transferId as string;
		const settled = await post(base, "/v1/settle", { transferId, ...USAGE, webSearches: 3 });
		expect(settled.status).toBe(200);
		expect(settled.json.cost).toBe(387);
		expect(settled.json.toolFees).toEqual(fee(3, 100_000));
		expect(settled.json.chargeFormula).toBe(FEES);
		expect(settled.json.budgetRemaining).toBe(1_000_000 - 387);
		const events = await chain(stateDir);
		expect(events.map((e) => e.kind)).toEqual(["llm_call"]);
		expect(events[0]?.data).toMatchObject({
			cost: 387,
			toolFees: fee(3, 100_000),
			chargeFormula: FEES,
		});
	});

	it("records where the count came from", async () => {
		const { base } = await start();
		const auth = await post(base, "/v1/authorize", AUTHORIZE);
		const settled = await post(base, "/v1/settle", {
			transferId: auth.json.transferId,
			...USAGE,
			webSearches: 2,
			webSearchSource: "counted",
		});
		expect(settled.json.toolFees).toEqual(fee(2, 100_000, "counted"));
		const bad = await post(base, "/v1/authorize", AUTHORIZE);
		const refused = await post(base, "/v1/settle", {
			transferId: bad.json.transferId,
			...USAGE,
			webSearches: 2,
			webSearchSource: "guessed",
		});
		expect(refused.status).toBe(400);
	});

	it("a count that cannot be used settles the tokens, charges no fee and is recorded", async () => {
		for (const webSearches of [-1, 2.5, 10_001, 1e300]) {
			const { base, stateDir } = await start();
			const auth = await post(base, "/v1/authorize", AUTHORIZE);
			const transferId = auth.json.transferId as string;
			const settled = await post(base, "/v1/settle", { transferId, ...USAGE, webSearches });
			expect(settled.status, String(webSearches)).toBe(200);
			expect(settled.json.cost, String(webSearches)).toBe(87);
			expect(settled.json.toolFees, String(webSearches)).toBeUndefined();
			expect(settled.json.chargeFormula).toBe("exact-ceil-1");
			const events = await chain(stateDir);
			expect(events.map((e) => e.kind)).toEqual(["llm_call", "usage_implausible"]);
			expect(events[0]?.data).not.toHaveProperty("toolFees");
			expect(events[1]?.data).toMatchObject({
				toolUses: { web_search: Math.max(webSearches, 0) },
				ceilingToolUsesPerResponse: 10_000,
				toolFee: "none",
			});
		}
	});

	it("a settle that sums two responses of 6,000 searches charges 12,000, and one response of 12,000 is refused", async () => {
		const { base, stateDir } = await start(10_000_000);
		const authorize = { ...AUTHORIZE, webSearch: { maxSearches: 12_000 } };
		const two = await post(base, "/v1/authorize", authorize);
		expect((two.json.estimatedCost as number) - 132).toBe(1_200_000);
		const summed = await post(base, "/v1/settle", {
			transferId: two.json.transferId,
			...USAGE,
			responses: 2,
			webSearches: 12_000,
		});
		expect(summed.status).toBe(200);
		expect(summed.json.cost).toBe(87 + 1_200_000);
		expect(summed.json).not.toHaveProperty("postedCost");
		expect(summed.json.toolFees).toEqual(fee(12_000, 100_000));
		const one = await post(base, "/v1/authorize", authorize);
		const single = await post(base, "/v1/settle", {
			transferId: one.json.transferId,
			...USAGE,
			webSearches: 12_000,
		});
		expect(single.status).toBe(200);
		expect(single.json.cost).toBe(87);
		expect(single.json.toolFees).toBeUndefined();
		const events = await chain(stateDir);
		expect(events.map((e) => e.kind)).toEqual(["llm_call", "llm_call", "usage_implausible"]);
		expect(events[2]?.data).toMatchObject({
			toolUses: { web_search: 12_000 },
			ceilingToolUsesPerResponse: 10_000,
		});
		expect(events[2]?.data).not.toHaveProperty("ceilingToolUses");
	});

	it("a `responses` the server cannot use is a 400: it never widens the bound", async () => {
		const { base } = await start();
		const auth = await post(base, "/v1/authorize", AUTHORIZE);
		for (const responses of [0, -2, 2.5, 1_000_001, "2"]) {
			const refused = await post(base, "/v1/settle", {
				transferId: auth.json.transferId,
				...USAGE,
				responses,
				webSearches: 12_000,
			});
			expect(refused.status, String(responses)).toBe(400);
		}
	});

	it("a settle names the tool the response lists, for a call whose authorize named none", async () => {
		const { base } = await start();
		const gpt4o = { ...AUTHORIZE, model: "gpt-4o" };
		const settle = async (authorize: Record<string, unknown>, fields: Record<string, unknown>) => {
			const auth = await post(base, "/v1/authorize", authorize);
			return post(base, "/v1/settle", {
				transferId: auth.json.transferId,
				...USAGE,
				webSearches: 3,
				...fields,
			});
		};
		const none = await settle(gpt4o, {});
		expect(none.json.toolFees).toEqual(fee(3, 250_000));
		const listed = await settle(gpt4o, { webSearchTool: "web_search" });
		expect(listed.status).toBe(200);
		expect(listed.json.toolFees).toEqual(fee(3, 100_000));
		expect((none.json.cost as number) - (listed.json.cost as number)).toBe(450);
		// The tool named at authorize wins.
		const named = await settle(
			{ ...gpt4o, webSearch: { tool: "web_search_preview" } },
			{ webSearchTool: "web_search" },
		);
		expect(named.json.toolFees).toEqual(fee(3, 250_000));
		// An authorize that states a search without its tool names none.
		const unnamed = await settle(
			{ ...gpt4o, webSearch: { maxSearches: 4 } },
			{ webSearchTool: "web_search" },
		);
		expect(unnamed.json.toolFees).toEqual(fee(3, 100_000));
	});

	it("a tool that is not one of the two is a 400 that leaves the hold to be settled", async () => {
		const { base } = await start();
		const auth = await post(base, "/v1/authorize", { ...AUTHORIZE, model: "gpt-4o" });
		const transferId = auth.json.transferId;
		for (const webSearchTool of ["web_search_20250305", "", 7, null]) {
			const refused = await post(base, "/v1/settle", {
				transferId,
				...USAGE,
				webSearches: 3,
				webSearchTool,
			});
			expect(refused.status, String(webSearchTool)).toBe(400);
		}
		const settled = await post(base, "/v1/settle", {
			transferId,
			...USAGE,
			webSearches: 3,
			webSearchTool: "web_search",
		});
		expect(settled.status).toBe(200);
		expect(settled.json.toolFees).toEqual(fee(3, 100_000));
	});

	it("a count of the wrong type is a 400 that leaves the hold to be settled", async () => {
		const { base } = await start();
		const auth = await post(base, "/v1/authorize", AUTHORIZE);
		const transferId = auth.json.transferId as string;
		for (const webSearches of ["3", null, [3], { count: 3 }, true]) {
			const res = await post(base, "/v1/settle", { transferId, ...USAGE, webSearches });
			expect(res.status, JSON.stringify(webSearches)).toBe(400);
		}
		const settled = await post(base, "/v1/settle", { transferId, ...USAGE });
		expect(settled.status).toBe(200);
		expect(settled.json.cost).toBe(87);
	});

	it("a retried settle is told the charge stands and charges nothing more", async () => {
		const { base, stateDir } = await start();
		const auth = await post(base, "/v1/authorize", { ...AUTHORIZE, webSearch: { maxSearches: 5 } });
		const body = { transferId: auth.json.transferId, ...USAGE, webSearches: 3 };
		const first = await post(base, "/v1/settle", body);
		const retry = await post(base, "/v1/settle", body);
		const larger = await post(base, "/v1/settle", { ...body, webSearches: 5 });
		expect(first.json.cost).toBe(387);
		expect(retry.status).toBe(409);
		expect(retry.json.error).toBe("already_settled");
		expect(larger.status).toBe(409);
		// The budget after one charge: a third authorize is held from what one settle left.
		const next = await post(base, "/v1/authorize", AUTHORIZE);
		const after = await post(base, "/v1/settle", { transferId: next.json.transferId, ...USAGE });
		expect(after.json.budgetRemaining).toBe(1_000_000 - 387 - 87);
		const events = await chain(stateDir);
		expect(events.filter((e) => e.kind === "llm_call")).toHaveLength(2);
		expect(events.filter((e) => e.data.toolFees !== undefined)).toHaveLength(1);
	});

	it("another maker's model is charged no fee", async () => {
		const { base, stateDir } = await start();
		const gemini = { ...AUTHORIZE, model: "gemini-2.5-pro" };
		const plain = await post(base, "/v1/authorize", gemini);
		const plainSettled = await post(base, "/v1/settle", {
			transferId: plain.json.transferId,
			...USAGE,
		});
		const auth = await post(base, "/v1/authorize", { ...gemini, webSearch: { maxSearches: 5 } });
		expect(auth.json.estimatedCost).toBe(plain.json.estimatedCost);
		const settled = await post(base, "/v1/settle", {
			transferId: auth.json.transferId,
			...USAGE,
			webSearches: 3,
		});
		expect(settled.json.cost).toBe(plainSettled.json.cost);
		expect(settled.json.toolFees).toBeUndefined();
		const events = await chain(stateDir);
		expect(events.map((e) => e.kind)).toEqual(["llm_call", "llm_call"]);
	});

	it("a settle for a hold that is gone records the count and charges nothing", async () => {
		const { base, stateDir } = await start();
		const body = {
			transferId: "tx_never_held",
			...USAGE,
			webSearches: 3,
			webSearchSource: "counted",
		};
		const gone = await post(base, "/v1/settle", body);
		expect(gone.status).toBe(410);
		expect(gone.json.recorded).toBe(true);
		const again = await post(base, "/v1/settle", body);
		expect(again.status).toBe(410);
		const events = await chain(stateDir);
		expect(events.map((e) => e.kind)).toEqual(["settlement_unrecoverable"]);
		expect(events[0]?.data).toMatchObject({ webSearches: 3, webSearchSource: "counted" });
		expect(events[0]?.data).not.toHaveProperty("cost");
	});
});

describe("a server that does not know the fields", () => {
	// The request schemas strip a key they do not know: that is what an older server does with `webSearch` and
	// `webSearches`, and why a client sends them only to a server that lists the capability.
	it("a key the schemas do not know is dropped, and the request is otherwise read as it was", () => {
		const authorize = AuthorizeRequestSchema.parse({ ...AUTHORIZE, webSearchLater: { n: 1 } });
		expect(authorize).toEqual(AUTHORIZE);
		const settle = SettleRequestSchema.parse({ transferId: "tx_1", ...USAGE, webSearchesLater: 3 });
		expect(settle).toEqual({ transferId: "tx_1", ...USAGE });
	});

	it("the fields themselves are kept, as stated", () => {
		const webSearch = { tool: "web_search_preview", maxSearches: 4 };
		expect(AuthorizeRequestSchema.parse({ ...AUTHORIZE, webSearch }).webSearch).toEqual(webSearch);
		const settle = SettleRequestSchema.parse({
			transferId: "tx_1",
			webSearches: 3,
			webSearchSource: "counted",
		});
		expect(settle).toMatchObject({ webSearches: 3, webSearchSource: "counted" });
	});
});
