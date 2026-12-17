// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import { isVaultFacts, loadVaultFacts } from "../src/app/boot/load-vault-facts.js";
import type { VaultFacts } from "../src/shared/api.js";

const GOOD: VaultFacts = {
	events: 52_835,
	chainValid: true,
	firstEventAt: "2026-10-01T00:00:00.000Z",
	vaultId: "2f1c0a9e-0000-4000-8000-000000000000",
	checkpointCount: 2,
	firstCheckpoint: { seq: 1, treeSize: 10, at: "2026-10-02T00:00:00.000Z" },
	newestCheckpoint: { seq: 2, treeSize: 20, at: "2026-10-03T00:00:00.000Z" },
	checkpointSample: [
		{ seq: 1, treeSize: 10, at: "2026-10-02T00:00:00.000Z" },
		{ seq: 2, treeSize: 20, at: "2026-10-03T00:00:00.000Z" },
	],
	mirrorUnreadable: 0,
	mirrorContradictions: 0,
	mirrorAhead: false,
	verifyPass: null,
};

const answer =
	(status: number, body: unknown): typeof fetch =>
	async () =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

describe("isVaultFacts", () => {
	it("accepts the server's answer, with and without a checkpoint", () => {
		expect(isVaultFacts(GOOD)).toBe(true);
		expect(
			isVaultFacts({
				...GOOD,
				vaultId: null,
				firstCheckpoint: null,
				newestCheckpoint: null,
				checkpointSample: [],
			}),
		).toBe(true);
	});

	it("refuses a wrong type in any field", () => {
		for (const bad of [
			null,
			[],
			"x",
			{ ...GOOD, events: -1 },
			{ ...GOOD, events: 1.5 },
			{ ...GOOD, chainValid: "yes" },
			{ ...GOOD, checkpointSample: [{ seq: 1 }] },
			{ ...GOOD, firstCheckpoint: { seq: "1", treeSize: 1, at: "t" } },
			{ ...GOOD, mirrorUnreadable: undefined },
			{ ...GOOD, mirrorContradictions: undefined },
			{ ...GOOD, mirrorAhead: undefined },
			{ ...GOOD, mirrorAhead: "no" },
		]) {
			expect(isVaultFacts(bad)).toBe(false);
		}
	});
});

describe("loadVaultFacts", () => {
	it("returns the facts on a 200 with the right shape", async () => {
		expect(await loadVaultFacts(answer(200, GOOD), 1000)).toEqual(GOOD);
	});

	it("is null on a status other than 200, a body that is not JSON, or one of the wrong shape", async () => {
		expect(await loadVaultFacts(answer(500, { error: "vault facts failed" }), 1000)).toBeNull();
		expect(await loadVaultFacts(answer(200, "not json"), 1000)).toBeNull();
		expect(await loadVaultFacts(answer(200, { events: 3 }), 1000)).toBeNull();
	});

	it("is null when the network fails", async () => {
		const down: typeof fetch = async () => {
			throw new TypeError("failed to fetch");
		};
		expect(await loadVaultFacts(down, 1000)).toBeNull();
	});

	it("is null when no answer comes in time, and aborts the request", async () => {
		let aborted = false;
		const hang: typeof fetch = (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new DOMException("aborted", "AbortError"));
				});
			});
		expect(await loadVaultFacts(hang, 30)).toBeNull();
		expect(aborted).toBe(true);
	});

	it("asks for the one route, uncached", async () => {
		let seen: { url: string; cache: RequestCache | undefined } | null = null;
		const spy: typeof fetch = async (url, init) => {
			seen = { url: String(url), cache: init?.cache };
			return new Response(JSON.stringify(GOOD), { status: 200 });
		};
		await loadVaultFacts(spy, 1000);
		expect(seen).toEqual({ url: "/api/vault-facts", cache: "no-store" });
	});
});
