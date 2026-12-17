// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { UiServer } from "../src/server/server.js";
import { digestCheckpoints } from "../src/server/vault-facts.js";
import type { VaultFacts } from "../src/shared/api.js";
import { MAX_WAVES } from "../src/shared/boot-plan.js";
import { earnedMedals, mirrorProblem } from "../src/shared/medals.js";
import { useVaultServer } from "./helpers/vault-server.js";

const VAULT_ID = "8f3a1c2e-0b7d-4e55-9a10-6c1d2e3f4a5b";
const HEX = "a".repeat(64);

/** A well-formed mirror line (the shape `usertrust-verify` accepts; its signature is not checked by the desk). */
function record(seq: number, treeSize: number, timestamp: string, vaultId = VAULT_ID) {
	return {
		v: 1,
		vaultId,
		anchorSeq: seq,
		prevAnchorHash: HEX,
		treeSize,
		lastHash: HEX,
		merkleRoot: HEX,
		timestamp,
		keyId: `sha256:${HEX}`,
		sig: "c2ln",
	};
}

describe("GET /api/vault-facts", () => {
	const vault = useVaultServer();
	const { start, seed, tamper, dir } = vault;

	const base = (): string => `http://127.0.0.1:${(vault.ui as UiServer).port}`;

	async function facts(): Promise<{ status: number; body: VaultFacts; headers: Headers }> {
		const res = await fetch(`${base()}/api/vault-facts`);
		return { status: res.status, body: (await res.json()) as VaultFacts, headers: res.headers };
	}

	function writeMirror(lines: readonly unknown[], mtimeSeconds?: number): void {
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		const path = join(folder, "anchors.jsonl");
		writeFileSync(
			path,
			`${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`,
		);
		if (mtimeSeconds !== undefined) utimesSync(path, mtimeSeconds, mtimeSeconds);
	}

	it("reports a chained vault with no checkpoint: one medal, no vault id, one wave-plan worth of facts", async () => {
		await seed(5);
		await start();
		const { status, body, headers } = await facts();
		expect(status).toBe(200);
		expect(headers.get("cache-control")).toBe("no-store");
		expect(body).toMatchObject({
			events: 5,
			chainValid: true,
			vaultId: null,
			checkpointCount: 0,
			firstCheckpoint: null,
			newestCheckpoint: null,
			checkpointSample: [],
			mirrorUnreadable: 0,
		});
		expect(Number.isFinite(Date.parse(body.firstEventAt as string))).toBe(true);
		expect(earnedMedals(body).map((m) => m.id)).toEqual(["chained"]);
	});

	it("reports an empty vault: no events, no first time, no medal", async () => {
		await start();
		const { body } = await facts();
		expect(body).toMatchObject({ events: 0, firstEventAt: null, checkpointCount: 0 });
		expect(earnedMedals(body)).toEqual([]);
	});

	it("reads the checkpoints from the mirror: the vault id, the first, the newest, and a bounded sample", async () => {
		await seed(8);
		writeMirror(
			[
				record(2, 6, "2026-11-03T16:00:00.000Z"),
				record(1, 3, "2026-11-03T15:00:00.000Z"),
				record(3, 8, "2026-11-03T17:00:00.000Z"),
			],
			1_000,
		);
		await start();
		const { body } = await facts();
		expect(body.vaultId).toBe(VAULT_ID);
		expect(body.checkpointCount).toBe(3);
		expect(body.firstCheckpoint).toEqual({ seq: 1, treeSize: 3, at: "2026-11-03T15:00:00.000Z" });
		expect(body.newestCheckpoint).toEqual({ seq: 3, treeSize: 8, at: "2026-11-03T17:00:00.000Z" });
		expect(body.checkpointSample.map((c) => c.seq)).toEqual([1, 2, 3]);
		expect(earnedMedals(body).map((m) => m.id)).toEqual(["chained", "anchored"]);
	});

	it("counts the mirror lines it cannot read, and a damaged mirror earns no Anchored medal", async () => {
		await seed(3);
		writeMirror([record(1, 2, "2026-11-03T15:00:00.000Z"), "{not json", { v: 2 }], 1_000);
		await start();
		const { body } = await facts();
		expect(body.checkpointCount).toBe(1);
		expect(body.mirrorUnreadable).toBe(2);
		expect(earnedMedals(body).map((m) => m.id)).toEqual(["chained"]);
		expect(mirrorProblem(body)).not.toBeNull();
	});

	it("re-reads the mirror when it changes, so a checkpoint written while the desk is open shows", async () => {
		await seed(4);
		await start();
		expect((await facts()).body.checkpointCount).toBe(0);
		writeMirror([record(1, 2, "2026-11-03T15:00:00.000Z")], 1_000);
		expect((await facts()).body.checkpointCount).toBe(1);
		writeMirror(
			[record(1, 2, "2026-11-03T15:00:00.000Z"), record(2, 4, "2026-11-03T16:00:00.000Z")],
			2_000,
		);
		expect((await facts()).body.newestCheckpoint?.seq).toBe(2);
	});

	it("earns no medal for a chain that does not verify", async () => {
		await seed(4);
		writeMirror([record(1, 2, "2026-11-03T15:00:00.000Z")], 1_000);
		tamper(1);
		await start();
		const { body } = await facts();
		expect(body.chainValid).toBe(false);
		expect(earnedMedals(body)).toEqual([]);
	});

	it("takes GET only: another method is a 405 naming GET", async () => {
		await start();
		for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
			const res = await fetch(`${base()}/api/vault-facts`, { method });
			expect(res.status).toBe(405);
			expect(res.headers.get("allow")).toBe("GET");
		}
	});
});

describe("digestCheckpoints", () => {
	const rec = (seq: number, treeSize: number, vaultId = VAULT_ID) =>
		record(seq, treeSize, "2026-11-03T15:00:00.000Z", vaultId);

	it("is empty for no record", () => {
		expect(digestCheckpoints([], 0)).toEqual({
			vaultId: null,
			count: 0,
			first: null,
			newest: null,
			sample: [],
			unreadable: 0,
		});
	});

	it("orders by number, keeps the first line of a repeated number, and takes the id from the first checkpoint", () => {
		const d = digestCheckpoints([rec(2, 20, "bbbb"), rec(1, 10, "aaaa"), rec(1, 99, "cccc")], 0);
		expect(d.count).toBe(2);
		expect(d.vaultId).toBe("aaaa");
		expect(d.first).toMatchObject({ seq: 1, treeSize: 10 });
		expect(d.newest).toMatchObject({ seq: 2, treeSize: 20 });
	});

	it("never samples more than MAX_WAVES from a long mirror, first and newest kept", () => {
		const many = Array.from({ length: 5000 }, (_, i) => rec(i + 1, (i + 1) * 1000));
		const d = digestCheckpoints(many, 0);
		expect(d.count).toBe(5000);
		expect(d.sample.length).toBe(MAX_WAVES);
		expect(d.sample[0]?.seq).toBe(1);
		expect(d.sample[d.sample.length - 1]?.seq).toBe(5000);
	});
});
