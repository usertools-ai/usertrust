// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AnchorRecord,
	anchorPayloadHash,
	buildMerkleTree,
	GENESIS_HASH,
	verifyVaultReading,
	verifyVaultWithAnchors,
} from "usertrust-verify";
import { afterEach, describe, expect, it } from "vitest";
import type { UiServer } from "../src/server/server.js";
import { loadSeam, loadState } from "../src/server/state.js";
import { __tailTestSeam } from "../src/server/tail.js";
import { digestCheckpoints, vaultFactsOf } from "../src/server/vault-facts.js";
import type { VaultFacts } from "../src/shared/api.js";
import { MAX_WAVES } from "../src/shared/boot-plan.js";
import { earnedMedals, mirrorProblem } from "../src/shared/medals.js";
import { useVaultServer } from "./helpers/vault-server.js";

const VAULT_ID = "8f3a1c2e-0b7d-4e55-9a10-6c1d2e3f4a5b";
const HEX = "a".repeat(64);

/** A well-formed mirror line (the shape `usertrust-verify` accepts; its signature is not checked by the desk). */
function record(seq: number, treeSize: number, timestamp: string, vaultId = VAULT_ID) {
	return {
		v: 1 as const,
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

/**
 * Fills in what a real mirror carries and the fixtures leave as the placeholder: record 1 holds the genesis value, every
 * later one the payload hash of the record before it (any twin's will do), and a tree size has one Merkle root. A value
 * a test sets itself (anything but the placeholder) is kept, so a damaged mirror is one field away from a good one.
 * Order in the file is kept; the links follow the order of the numbers.
 */
function linked<T extends object>(lines: readonly T[]): T[] {
	const recs = lines as unknown as AnchorRecord[];
	const out = recs.map((r) => ({ ...r })) as {
		-readonly [K in keyof AnchorRecord]: AnchorRecord[K];
	}[];
	const order = recs
		.map((_, i) => i)
		.sort((a, b) => (recs[a]?.anchorSeq ?? 0) - (recs[b]?.anchorSeq ?? 0) || a - b);
	let survivor: AnchorRecord | undefined;
	let groupPrev: AnchorRecord | undefined;
	let groupSeq: number | undefined;
	for (const i of order) {
		const r = out[i] as (typeof out)[number];
		const isFirstOfGroup = r.anchorSeq !== groupSeq;
		if (isFirstOfGroup) {
			groupPrev = survivor;
			groupSeq = r.anchorSeq;
		}
		if (r.prevAnchorHash === HEX) {
			r.prevAnchorHash =
				r.anchorSeq === 1 ? GENESIS_HASH : groupPrev ? anchorPayloadHash(groupPrev) : HEX;
		}
		if (r.merkleRoot === HEX) {
			r.merkleRoot = createHash("sha256").update(`root:${r.treeSize}`).digest("hex");
		}
		if (isFirstOfGroup) survivor = r;
	}
	return out as unknown as T[];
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
		const isRecord = (l: unknown): boolean =>
			typeof l === "object" && l !== null && "anchorSeq" in l;
		const linkedRecords = linked(lines.filter(isRecord) as object[]);
		let next = 0;
		const written = lines.map((l) => (isRecord(l) ? linkedRecords[next++] : l));
		writeFileSync(
			path,
			`${written.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`,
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
			mirrorContradictions: 0,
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

	it("earns no Anchored medal from a mirror that contradicts itself, or reaches past the chain", async () => {
		await seed(6);
		writeMirror(
			[record(1, 3, "2026-11-03T15:00:00.000Z"), record(2, 5, "2026-11-03T16:00:00.000Z", "other")],
			1_000,
		);
		await start();
		const mixed = (await facts()).body;
		expect(mixed.mirrorContradictions).toBeGreaterThan(0);
		expect(earnedMedals(mixed).map((m) => m.id)).toEqual(["chained"]);
		writeMirror(
			[record(1, 3, "2026-11-03T15:00:00.000Z"), record(1, 4, "2026-11-03T15:00:00.000Z")],
			2_000,
		);
		expect((await facts()).body.mirrorContradictions).toBeGreaterThan(0);
		writeMirror(
			[record(1, 5, "2026-11-03T15:00:00.000Z"), record(2, 4, "2026-11-03T16:00:00.000Z")],
			3_000,
		);
		expect((await facts()).body.mirrorContradictions).toBeGreaterThan(0);
		writeMirror(
			[record(1, 3, "2026-11-03T15:00:00.000Z"), record(2, 99, "2026-11-03T16:00:00.000Z")],
			4_000,
		);
		const past = (await facts()).body;
		expect(past.mirrorContradictions).toBe(0);
		expect(earnedMedals(past).map((m) => m.id)).toEqual(["chained"]);
		expect(mirrorProblem(past)).not.toBeNull();
		writeMirror(
			[record(1, 3, "2026-11-03T15:00:00.000Z"), record(2, 6, "2026-11-03T16:00:00.000Z")],
			5_000,
		);
		expect(earnedMedals((await facts()).body).map((m) => m.id)).toEqual(["chained", "anchored"]);
	});

	it.skipIf(process.platform === "win32")(
		"takes a pipe at the mirror's path as unreadable and does not wait on it",
		async () => {
			await seed(3);
			const folder = join(dir.vaultPath, "audit", "anchors");
			mkdirSync(folder, { recursive: true });
			execFileSync("mkfifo", [join(folder, "anchors.jsonl")]);
			await start();
			const { body } = await facts();
			expect(body.mirrorUnreadable).toBe(1);
			expect(body.checkpointCount).toBe(0);
			expect(earnedMedals(body).map((m) => m.id)).toEqual(["chained"]);
		},
	);

	it("takes a failure other than 'not there' as unreadable, not as no mirror", async () => {
		await seed(3);
		mkdirSync(join(dir.vaultPath, "audit"), { recursive: true });
		writeFileSync(join(dir.vaultPath, "audit", "anchors"), "a file where the folder should be");
		await start();
		const { body } = await facts();
		expect(body.mirrorUnreadable).toBe(1);
		expect(mirrorProblem(body)).not.toBeNull();
	});

	it("never keeps a failed read: the next ask reads the mirror that replaced it", async () => {
		await seed(4);
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		const path = join(folder, "anchors.jsonl");
		mkdirSync(path);
		await start();
		expect((await facts()).body.mirrorUnreadable).toBe(1);
		renameSync(path, join(folder, "moved-aside"));
		writeMirror([record(1, 2, "2026-11-03T15:00:00.000Z")], 1_000);
		const { body } = await facts();
		expect(body.mirrorUnreadable).toBe(0);
		expect(body.checkpointCount).toBe(1);
	});

	it("reads a replacement of the same size and the same modified time", async () => {
		await seed(6);
		writeMirror([record(1, 3, "2026-11-03T15:00:00.000Z")], 1_000);
		await start();
		expect((await facts()).body.firstCheckpoint?.treeSize).toBe(3);
		const path = join(dir.vaultPath, "audit", "anchors", "anchors.jsonl");
		renameSync(path, join(dir.vaultPath, "audit", "anchors", "moved-aside"));
		writeMirror([record(1, 4, "2026-11-03T15:00:00.000Z")], 1_000);
		expect((await facts()).body.firstCheckpoint?.treeSize).toBe(4);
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
	const digest = (records: readonly object[]) =>
		digestCheckpoints(linked(records) as unknown as AnchorRecord[], 0);

	it("is empty for no record", () => {
		expect(digestCheckpoints([], 0)).toEqual({
			vaultId: null,
			count: 0,
			first: null,
			newest: null,
			sample: [],
			unreadable: 0,
			contradictions: 0,
		});
	});

	it("orders by number and takes the id from the first checkpoint, with nothing to contradict", () => {
		const d = digest([rec(3, 30), rec(1, 10), rec(2, 20)]);
		expect(d.count).toBe(3);
		expect(d.vaultId).toBe(VAULT_ID);
		expect(d.first).toMatchObject({ seq: 1, treeSize: 10 });
		expect(d.newest).toMatchObject({ seq: 3, treeSize: 30 });
		expect(d.contradictions).toBe(0);
	});

	it("takes a repeat that differs only in its time as a benign twin, and a repeat that differs in content as a contradiction", () => {
		const twin = { ...rec(1, 10), timestamp: "2026-11-03T15:00:05.000Z", sig: "ZGlmZg==" };
		expect(digest([rec(1, 10), twin])).toMatchObject({ count: 1, contradictions: 0 });
		expect(digest([rec(1, 10), rec(1, 99)])).toMatchObject({ count: 1 });
		expect(digest([rec(1, 10), rec(1, 99)]).contradictions).toBeGreaterThan(0);
	});

	it("counts records of more than one vault, a skipped number, and a tree size that falls", () => {
		expect(digest([rec(1, 10), rec(2, 20, "other")]).contradictions).toBeGreaterThan(0);
		expect(digest([rec(1, 10), rec(3, 30)]).contradictions).toBeGreaterThan(0);
		expect(digest([rec(1, 30), rec(2, 20)]).contradictions).toBeGreaterThan(0);
		expect(digest([rec(1, 10), rec(2, 20), rec(3, 20)]).contradictions).toBe(0);
	});

	it("counts two neighbours at one tree size that differ in their last hash, and names no vault when there are two", () => {
		expect(
			digest([rec(1, 10), { ...rec(2, 10), lastHash: "b".repeat(64) }]).contradictions,
		).toBeGreaterThan(0);
		expect(digest([rec(1, 10), rec(2, 20, "other")]).vaultId).toBeNull();
		// Two vaults at one number: de-duplication keeps one of the two, and the id still counts both.
		expect(digest([rec(1, 10), rec(1, 10, "other")]).vaultId).toBeNull();
		expect(digest([rec(1, 10), rec(2, 20)]).vaultId).toBe(VAULT_ID);
	});

	it("counts a first record that does not carry the genesis link", () => {
		expect(
			digest([{ ...rec(1, 10), prevAnchorHash: "b".repeat(64) }]).contradictions,
		).toBeGreaterThan(0);
		expect(digest([rec(1, 10)]).contradictions).toBe(0);
	});

	it("counts a record that does not link to the one before it, and accepts the link to either twin", () => {
		expect(
			digest([rec(1, 10), { ...rec(2, 20), prevAnchorHash: "b".repeat(64) }]).contradictions,
		).toBeGreaterThan(0);
		// The successor links to the later twin (the one that differs only in time and signature): still consistent.
		const first = linked([rec(1, 10)])[0] as AnchorRecord;
		const twin = { ...first, timestamp: "2026-11-03T15:00:05.000Z", sig: "ZGlmZg==" };
		const second = { ...rec(2, 20), prevAnchorHash: anchorPayloadHash(twin) };
		expect(
			digestCheckpoints(
				[
					first,
					twin,
					...linked([second]).map((r) => ({ ...r, prevAnchorHash: anchorPayloadHash(twin) })),
				],
				0,
			).contradictions,
		).toBe(0);
	});

	it("counts two neighbours at one tree size that hold different roots, and not the same root", () => {
		expect(
			digest([rec(1, 10), { ...rec(2, 10), merkleRoot: "c".repeat(64) }]).contradictions,
		).toBeGreaterThan(0);
		expect(digest([rec(1, 10), rec(2, 10)]).contradictions).toBe(0);
	});

	it("does not call a partial history that starts above 1 a contradiction", () => {
		expect(digest([rec(5, 50), rec(6, 60)]).contradictions).toBe(0);
	});

	it("never samples more than MAX_WAVES from a long mirror, first and newest kept", () => {
		const many = linked(Array.from({ length: 5000 }, (_, i) => rec(i + 1, (i + 1) * 1000)));
		const d = digestCheckpoints(many, 0);
		expect(d.count).toBe(5000);
		expect(d.sample.length).toBe(MAX_WAVES);
		expect(d.sample[0]?.seq).toBe(1);
		expect(d.sample[d.sample.length - 1]?.seq).toBe(5000);
		expect(d.contradictions).toBe(0);
	});
});

/**
 * The digest runs verify's own mirror checks, and this holds it to them: the same vault and the same mirror go through
 * `verifyVaultWithAnchors` (verify's whole verdict, with a key that signed nothing) and through the route, and a mirror
 * is a contradiction to the route exactly when verify calls it a mismatch. The fixtures are consistent with the chain
 * (real roots and heads), so what differs is only what each case damages.
 */
describe("the mirror checks agree with usertrust verify", () => {
	const vault = useVaultServer();
	const { start, seed, dir } = vault;
	const trust = {
		rootPem: generateKeyPairSync("ed25519")
			.publicKey.export({ type: "spki", format: "pem" })
			.toString(),
	};
	const TS = "2026-11-03T15:00:00.000Z";
	const ZERO = "b".repeat(64);

	async function setup(): Promise<(seq: number, size: number, extra?: object) => object> {
		await seed(6);
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		return (seq, size, extra = {}) => ({
			...record(seq, size, TS),
			lastHash: hashes[size - 1],
			merkleRoot: buildMerkleTree(hashes.slice(0, size)).root,
			...extra,
		});
	}
	function put(lines: readonly object[]): void {
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${linked(lines)
				.map((l) => JSON.stringify(l))
				.join("\n")}\n`,
		);
	}
	async function bothVerdicts(): Promise<{ verify: boolean; route: boolean }> {
		const verdict = verifyVaultWithAnchors(dir.vaultPath, { trust });
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		return {
			verify: verdict.anchorState === "ANCHOR_MISMATCH",
			route: body.mirrorContradictions > 0,
		};
	}

	const cases: {
		name: string;
		damaged: boolean;
		make: (m: (seq: number, size: number, extra?: object) => object) => object[];
	}[] = [
		{ name: "one checkpoint", damaged: false, make: (m) => [m(1, 3)] },
		{
			name: "a linked run with growing sizes",
			damaged: false,
			make: (m) => [m(1, 2), m(2, 4), m(3, 6)],
		},
		{
			name: "two neighbours at one size and one root",
			damaged: false,
			make: (m) => [m(1, 4), m(2, 4)],
		},
		{
			name: "a benign twin",
			damaged: false,
			make: (m) => [
				m(1, 3),
				{ ...m(1, 3), timestamp: "2026-11-03T15:00:09.000Z", sig: "ZGlmZg==" },
			],
		},
		{ name: "a partial history that starts at 3", damaged: false, make: (m) => [m(3, 4), m(4, 6)] },
		{
			name: "the first record is not linked to genesis",
			damaged: true,
			make: (m) => [m(1, 3, { prevAnchorHash: ZERO })],
		},
		{
			name: "a record that does not link to its predecessor",
			damaged: true,
			make: (m) => [m(1, 2), m(2, 4, { prevAnchorHash: ZERO })],
		},
		{ name: "a skipped number", damaged: true, make: (m) => [m(1, 2), m(3, 4)] },
		{ name: "a tree size that falls", damaged: true, make: (m) => [m(1, 4), m(2, 2)] },
		{
			name: "two neighbours at one size with different roots",
			damaged: true,
			make: (m) => [m(1, 4), m(2, 4, { merkleRoot: "c".repeat(64) })],
		},
		{
			name: "records of two vaults",
			damaged: true,
			make: (m) => [m(1, 2), m(2, 4, { vaultId: "other" })],
		},
		{ name: "a repeat that differs in content", damaged: true, make: (m) => [m(1, 3), m(1, 4)] },
	];

	for (const c of cases) {
		it(`${c.name}: the route and verify give the same verdict`, async () => {
			const m = await setup();
			put(c.make(m));
			await start();
			const { verify, route } = await bothVerdicts();
			expect(verify).toBe(c.damaged);
			expect(route).toBe(c.damaged);
		});
	}

	it("does not judge a root or head that disagrees with the chain, which verify does and needs the events for", async () => {
		const m = await setup();
		put([m(1, 3, { merkleRoot: "c".repeat(64) })]);
		await start();
		const { verify, route } = await bothVerdicts();
		expect(verify).toBe(true);
		expect(route).toBe(false);
	});
});

describe("a checkpoint written after the state was cached", () => {
	const vault = useVaultServer();
	const { start, seed, tamper, dir } = vault;
	const original = { ...__tailTestSeam };
	class Silent extends EventEmitter {
		close(): void {}
	}
	afterEach(() => Object.assign(__tailTestSeam, original));

	it("reads the new events once before judging, so a healthy vault shows no contradiction", async () => {
		// The watcher never fires and the backstop is an hour away: only the route can bring the state up to date.
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await seed(3);
		await start();
		await seed(3);
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		const at = (seq: number, size: number) => ({
			...record(seq, size, "2026-11-03T15:00:00.000Z"),
			lastHash: hashes[size - 1],
			merkleRoot: buildMerkleTree(hashes.slice(0, size)).root,
		});
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		// The first checkpoint is inside the state the server held; the newest is not.
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${linked([at(1, 2), at(2, 6)])
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
		);
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		expect(body.events).toBe(6);
		expect(mirrorProblem(body)).toBeNull();
		expect(earnedMedals(body).map((x) => x.id)).toContain("anchored");
	});

	it("still reads a mirror that is ahead of the chain after the refresh as ahead", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await seed(3);
		await start();
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(linked([record(1, 99, "2026-11-03T15:00:00.000Z")])[0])}\n`,
		);
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		expect(mirrorProblem(body)).not.toBeNull();
		expect(earnedMedals(body).map((x) => x.id)).not.toContain("anchored");
	});

	it("reads a segment that arrives after a request already saw its checkpoint", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await start();
		await seed(3);
		const audit = join(dir.vaultPath, "audit");
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		// The events are not in the vault yet: they are held outside it while the checkpoint is written first.
		const held = join(dir.tempDir, "held.jsonl");
		renameSync(join(audit, "events.jsonl"), held);
		renameSync(join(audit, "events.jsonl.meta"), join(dir.tempDir, "held.meta"));
		const folder = join(audit, "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(
				linked([
					{
						...record(1, 3, "2026-11-03T15:00:00.000Z"),
						lastHash: hashes[2],
						merkleRoot: buildMerkleTree(hashes.slice(0, 3)).root,
					},
				])[0],
			)}\n`,
		);
		const url = `http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`;
		// A request in between: the checkpoint covers events the server cannot find, and says so.
		const between = (await (await fetch(url)).json()) as VaultFacts;
		expect(between.events).toBe(0);
		expect(mirrorProblem(between)).not.toBeNull();
		// Then the rotated segment arrives, and nothing else changes: the next request sees it.
		renameSync(held, join(audit, "events.0001.jsonl"));
		const after = (await (await fetch(url)).json()) as VaultFacts;
		expect(after.events).toBe(3);
		expect(mirrorProblem(after)).toBeNull();
		expect(earnedMedals(after).map((x) => x.id)).toContain("anchored");
	});

	it("does not extend the old state onto a replaced audit directory that keeps the live log", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await seed(3);
		await start();
		// The directory is replaced by another that holds the same log file (same inode, rotated segments gone), then one
		// event is appended and a checkpoint covering it is written: the mirror is ahead of the cached state.
		const audit = join(dir.vaultPath, "audit");
		renameSync(join(audit, "events.jsonl"), join(dir.vaultPath, "events.keep"));
		renameSync(audit, join(dir.vaultPath, "audit.old"));
		mkdirSync(audit);
		renameSync(join(dir.vaultPath, "events.keep"), join(audit, "events.jsonl"));
		await seed(1);
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		const folder = join(audit, "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(
				linked([
					{
						...record(1, 4, "2026-11-03T15:00:00.000Z"),
						lastHash: hashes[3],
						merkleRoot: buildMerkleTree(hashes.slice(0, 4)).root,
					},
				])[0],
			)}\n`,
		);
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		expect(body.chainValid).toBe(false);
		expect(earnedMedals(body).map((x) => x.id)).not.toContain("anchored");
	});

	it("reads the whole vault once per change: repeated requests on a mirror that stays ahead cause no further reload", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await seed(3);
		// A chain that does not verify, so the mirror stays ahead after its reload.
		tamper(1);
		await start();
		// Each pass of a full load calls the seam once (a consistent load is one pass), so its calls count the reloads.
		let loads = 0;
		loadSeam.afterDescriptor = () => {
			loads += 1;
		};
		const folder = join(dir.vaultPath, "audit", "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(linked([record(1, 99, "2026-11-03T15:00:00.000Z")])[0])}\n`,
		);
		const base = `http://127.0.0.1:${(vault.ui as UiServer).port}`;
		for (let i = 0; i < 4; i++) {
			const body = (await (await fetch(`${base}/api/vault-facts`)).json()) as VaultFacts;
			expect(mirrorProblem(body)).not.toBeNull();
		}
		expect(loads).toBe(1);
		// A change to the log is a new reason to read once more, and a segment arriving is another, and then no more.
		await seed(1);
		for (let i = 0; i < 3; i++) await fetch(`${base}/api/vault-facts`);
		expect(loads).toBe(2);
		writeFileSync(join(dir.vaultPath, "audit", "events.0001.jsonl"), "");
		for (let i = 0; i < 3; i++) await fetch(`${base}/api/vault-facts`);
		expect(loads).toBe(3);
	});

	it("reads a segment that arrives beside a live log that holds later events and does not change", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await seed(6);
		const audit = join(dir.vaultPath, "audit");
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		// The first three events become the segment; the live log keeps the last three. The segment is held outside the
		// vault until it is its turn, so the server starts on a vault that holds only events 4-6.
		const all = readFileSync(join(audit, "events.jsonl"), "utf-8").split("\n").filter(Boolean);
		const segment = join(dir.tempDir, "segment.jsonl");
		writeFileSync(segment, `${all.slice(0, 3).join("\n")}\n`);
		writeFileSync(join(audit, "events.jsonl"), `${all.slice(3).join("\n")}\n`);
		await start();
		const folder = join(audit, "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(
				linked([
					{
						...record(1, 6, "2026-11-03T15:00:00.000Z"),
						lastHash: hashes[5],
						merkleRoot: buildMerkleTree(hashes.slice(0, 6)).root,
					},
				])[0],
			)}\n`,
		);
		const url = `http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`;
		// A request before the segment is here: the checkpoint covers events the server cannot find, and says so.
		const between = (await (await fetch(url)).json()) as VaultFacts;
		expect(mirrorProblem(between)).not.toBeNull();
		expect(earnedMedals(between).map((x) => x.id)).not.toContain("anchored");
		// The segment arrives and the live log does not change at all.
		renameSync(segment, join(audit, "events.0001.jsonl"));
		const after = (await (await fetch(url)).json()) as VaultFacts;
		expect(after.events).toBe(6);
		expect(mirrorProblem(after)).toBeNull();
		expect(earnedMedals(after).map((x) => x.id)).toContain("anchored");
	});

	it("reads a vault whose events arrive only in a rotated segment, with no live log and no anchor file", async () => {
		__tailTestSeam.watch = (() => new Silent()) as unknown as typeof __tailTestSeam.watch;
		__tailTestSeam.backstopMs = 3_600_000;
		await start();
		// The state holds no events. Then a segment arrives with its checkpoint, and nothing else changes.
		await seed(3);
		const audit = join(dir.vaultPath, "audit");
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		renameSync(join(audit, "events.jsonl"), join(audit, "events.0001.jsonl"));
		renameSync(join(audit, "events.jsonl.meta"), join(dir.tempDir, "meta.keep"));
		const folder = join(audit, "anchors");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "anchors.jsonl"),
			`${JSON.stringify(
				linked([
					{
						...record(1, 3, "2026-11-03T15:00:00.000Z"),
						lastHash: hashes[2],
						merkleRoot: buildMerkleTree(hashes.slice(0, 3)).root,
					},
				])[0],
			)}\n`,
		);
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		expect(body.events).toBe(3);
		expect(mirrorProblem(body)).toBeNull();
		expect(earnedMedals(body).map((x) => x.id)).toContain("anchored");
	});
});

describe("a read the loader gave up on", () => {
	const vault = useVaultServer();
	const { seed, dir } = vault;
	afterEach(() => {
		loadSeam.afterDescriptor = undefined;
	});

	it("is not a verified chain: neither Chained nor Anchored is awarded on it", async () => {
		await seed(3);
		const mirror = digestCheckpoints(
			linked([record(1, 2, "2026-11-03T15:00:00.000Z")]) as unknown as AnchorRecord[],
			0,
		);
		// Control: an ordinary load is verified and earns both.
		const ordinary = loadState(dir.vaultPath);
		expect(ordinary.verified).toBe(true);
		expect(earnedMedals(vaultFactsOf(ordinary, mirror)).map((m) => m.id)).toEqual([
			"chained",
			"anchored",
		]);
		// The log changes under every pass of the load, so every pass is inconsistent and the retries run out.
		const log = join(dir.vaultPath, "audit", "events.jsonl");
		let pass = 0;
		loadSeam.afterDescriptor = () => {
			pass += 1;
			utimesSync(
				log,
				new Date(1_700_000_000_000 + pass * 1000),
				new Date(1_700_000_000_000 + pass * 1000),
			);
		};
		const gaveUp = loadState(dir.vaultPath);
		expect(gaveUp.verified).toBe(false);
		expect(gaveUp.loadSucceeded).toBe(false);
		const facts = vaultFactsOf(gaveUp, mirror);
		expect(facts.chainValid).toBe(false);
		expect(earnedMedals(facts)).toEqual([]);
	});
});
