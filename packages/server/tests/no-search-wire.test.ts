// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A client that states nothing about web searches gets the answers, and leaves the chain records, it got before the
 * server knew of them.
 *
 * `fixtures/no-search-wire.json` was written by the server before `webSearch` and `webSearches` existed, serving the
 * requests below: each answer's status and body, and every chain event they left, as JSON text, with only the per-run
 * values (ids, times, hashes, a hold's remaining life) replaced. This test sends the same requests and requires the
 * same text, key order included.
 */

import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRICING_TABLE_VERSION, readLedgerEvents } from "usertrust";
import { afterEach, describe, expect, it } from "vitest";
import { hashKey } from "../src/config.js";
import { createUsertrustServer, type UsertrustServer } from "../src/server.js";

const KEY = "ut_no_search_key";
const FIXTURE = join(import.meta.dirname, "fixtures", "no-search-wire.json");
const AUTHORIZE = { model: "claude-sonnet-4-6", estimatedInputTokens: 1200, maxOutputTokens: 400 };
const USAGE = { inputTokens: 1200, outputTokens: 340, usageSource: "provider" };

let server: UsertrustServer | undefined;
afterEach(async () => {
	await server?.close();
	server = undefined;
});

/** The per-run values of an answer or a record, replaced so two runs give the same text. */
function stable(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, v) => {
			if (key === "transferId") return "<transfer>";
			if (key === "transferIdHash" || key === "auditHash") return "<hash>";
			if (key === "timestamp" || key === "createdAt") return "<time>";
			if (key === "expiresInMs") return "<life>";
			// The table in use, by its version: that moves with every price change. Any other value stays and fails.
			if ((key === "tableVersion" || key === "pricingTableVersion") && v === PRICING_TABLE_VERSION)
				return "<table>";
			return v;
		}),
	);
}

describe("a client that states no web search gets the answers it always got", () => {
	it("the authorize, settle and retry answers and the chain events are the recorded text", async () => {
		const stateDir = await mkdtemp(join(tmpdir(), "utsrv-no-search-"));
		server = createUsertrustServer({
			config: {
				host: "127.0.0.1",
				port: 0,
				stateDir,
				enforcement: "enforce",
				pendingTtlMs: 300_000,
				dryRun: true,
				tenants: [{ id: "acme", keyHash: hashKey(KEY), budget: 1_000_000 }],
			},
		});
		const { port } = await server.listen();
		const post = async (path: string, body: unknown) => {
			const res = await fetch(`http://127.0.0.1:${port}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
				body: JSON.stringify(body),
			});
			return { status: res.status, body: (await res.json()) as Record<string, unknown> };
		};

		const authorize = await post("/v1/authorize", AUTHORIZE);
		const transferId = authorize.body.transferId as string;
		const settle = await post("/v1/settle", { transferId, ...USAGE, cacheReadTokens: 9000 });
		const retry = await post("/v1/settle", { transferId, ...USAGE, cacheReadTokens: 9000 });
		const gone = await post("/v1/settle", { transferId: "tx_never_held", ...USAGE });
		const estimated = await post("/v1/authorize", { ...AUTHORIZE, model: "gpt-4o" });
		const noUsage = await post("/v1/settle", { transferId: estimated.body.transferId });

		await server.close();
		server = undefined;
		const events = (
			readLedgerEvents(join(stateDir, "acme", ".usertrust")) as Array<{
				kind: string;
				actor: string;
				data: Record<string, unknown>;
			}>
		).map((e) => ({ kind: e.kind, actor: e.actor, data: e.data }));

		const records = stable({ authorize, settle, retry, gone, estimated, noUsage, events });
		expect(`${JSON.stringify(records, null, "\t")}\n`).toBe(readFileSync(FIXTURE, "utf-8"));
	});
});
