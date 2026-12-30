// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * HARDEN — DIFFERENTIAL. The core verifier and the zero-dep verify package must
 * return byte-identical verdicts for the same vault. This is the guard the
 * lockstep constraint demands: any future change to canonicalization / hash /
 * chain / .meta format must land in BOTH packages or this test breaks.
 */

import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// Zero-dep verify package, imported by relative path across the workspace.
import {
	verifyVault as pkgVerifyVault,
	verifyVaultReading as pkgVerifyVaultReading,
	verifyVaultWithAnchorsReading as pkgVerifyVaultWithAnchorsReading,
} from "../../../verify/src/index.js";
import {
	buildMerkleTree as pkgBuildMerkleTree,
	generateInclusionProof as pkgGenerateInclusionProof,
	verifyInclusionProof as pkgVerifyInclusionProof,
} from "../../../verify/src/verify.js";
import { canonicalize } from "../../src/audit/canonical.js";
import { createAuditWriter } from "../../src/audit/chain.js";
import {
	buildMerkleTree as coreBuildMerkleTree,
	generateInclusionProof as coreGenerateInclusionProof,
	verifyInclusionProof as coreVerifyInclusionProof,
	type MerkleInclusionProof,
	type MerkleSibling,
} from "../../src/audit/merkle.js";
import {
	verifyVault as coreVerifyVault,
	verifyVaultReading as coreVerifyVaultReading,
	verifyVaultWithAnchorsReading as coreVerifyVaultWithAnchorsReading,
} from "../../src/audit/verify.js";
import { GENESIS_HASH, VAULT_DIR } from "../../src/shared/constants.js";

const dirs: string[] = [];
function makeRoot(prefix: string): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
}

interface Ev {
	kind: string;
	data: Record<string, unknown>;
}

function buildContinuousChain(events: Ev[]): { lines: string[]; hashes: string[] } {
	let previousHash = GENESIS_HASH;
	const lines: string[] = [];
	const hashes: string[] = [];
	for (let i = 0; i < events.length; i++) {
		const ev = events[i] as Ev;
		const event = {
			id: `evt-${i + 1}`,
			timestamp: new Date(Date.now() + i * 1000).toISOString(),
			previousHash,
			kind: ev.kind,
			actor: "sys",
			data: ev.data,
			sequence: i + 1,
		};
		const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
		lines.push(canonicalize({ ...event, hash }));
		hashes.push(hash);
		previousHash = hash;
	}
	return { lines, hashes };
}

/** Assert both verifiers agree, and the shared verdict matches `expectedValid`. */
function assertAgree(vaultPath: string, expectedValid: boolean): void {
	const core = coreVerifyVault(vaultPath);
	const pkg = pkgVerifyVault(vaultPath);
	expect(core.valid).toBe(pkg.valid);
	expect(core.chainLength).toBe(pkg.chainLength);
	// ERROR STRINGS TOO. The parity contract is identical verdicts AND identical
	// errors (AGENTS.md), and comparing only `valid` + `chainLength` let the two
	// implementations diverge in what they SAY while agreeing on the boolean —
	// which for a verifier is most of the product: an auditor acts on the reason,
	// not on the exit code alone.
	expect(core.errors).toEqual(pkg.errors);
	expect(core.valid).toBe(expectedValid);
}

describe("HARDEN: core vs verify pkg produce identical verdicts", () => {
	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	it("1. clean writer-produced vault → both VERIFIED", async () => {
		const root = makeRoot("harden-diff-clean-");
		const w = createAuditWriter(root);
		await w.appendEvent({ kind: "a", actor: "sys", data: { n: 1 } });
		await w.appendEvent({ kind: "b", actor: "sys", data: { n: 2 } });
		w.release();
		assertAgree(join(root, VAULT_DIR), true);
	});

	it("2. tail-truncated (drop last line, keep .meta) → both FAILED", async () => {
		const root = makeRoot("harden-diff-trunc-");
		const w = createAuditWriter(root);
		await w.appendEvent({ kind: "a", actor: "sys", data: { n: 1 } });
		await w.appendEvent({ kind: "b", actor: "sys", data: { n: 2 } });
		await w.appendEvent({ kind: "c", actor: "sys", data: { n: 3 } });
		w.release();
		const logPath = join(root, VAULT_DIR, "audit", "events.jsonl");
		const lines = readFileSync(logPath, "utf-8").trim().split("\n");
		writeFileSync(logPath, `${lines.slice(0, -1).join("\n")}\n`);
		assertAgree(join(root, VAULT_DIR), false);
	});

	it("3. whole-segment-deleted continuous rotation → both FAILED", () => {
		const root = makeRoot("harden-diff-segdel-");
		const auditDir = join(root, VAULT_DIR, "audit");
		mkdirSync(auditDir, { recursive: true });
		const { lines, hashes } = buildContinuousChain([
			{ kind: "a", data: { n: 1 } },
			{ kind: "b", data: { n: 2 } },
			{ kind: "c", data: { n: 3 } },
			{ kind: "d", data: { n: 4 } },
		]);
		writeFileSync(join(auditDir, "events-0001.jsonl"), `${lines.slice(0, 2).join("\n")}\n`);
		writeFileSync(join(auditDir, "events.jsonl"), `${lines.slice(2).join("\n")}\n`);
		writeFileSync(
			join(auditDir, "events.jsonl.meta"),
			JSON.stringify({ lastHash: hashes[3], sequence: 4 }),
		);
		unlinkSync(join(auditDir, "events-0001.jsonl"));
		assertAgree(join(root, VAULT_DIR), false);
	});

	it("4. legit continuous rotation (+.meta) → both VERIFIED", () => {
		const root = makeRoot("harden-diff-rot-");
		const auditDir = join(root, VAULT_DIR, "audit");
		mkdirSync(auditDir, { recursive: true });
		const { lines, hashes } = buildContinuousChain([
			{ kind: "a", data: { n: 1 } },
			{ kind: "b", data: { n: 2 } },
			{ kind: "c", data: { n: 3 } },
			{ kind: "d", data: { n: 4 } },
		]);
		writeFileSync(join(auditDir, "events-0001.jsonl"), `${lines.slice(0, 2).join("\n")}\n`);
		writeFileSync(join(auditDir, "events.jsonl"), `${lines.slice(2).join("\n")}\n`);
		writeFileSync(
			join(auditDir, "events.jsonl.meta"),
			JSON.stringify({ lastHash: hashes[3], sequence: 4 }),
		);
		assertAgree(join(root, VAULT_DIR), true);
	});

	it("5. Buffer/toJSON-bearing vault → both VERIFIED", async () => {
		const root = makeRoot("harden-diff-buffer-");
		const w = createAuditWriter(root);
		await w.appendEvent({ kind: "blob", actor: "sys", data: { blob: Buffer.from("hi"), n: 1 } });
		await w.appendEvent({ kind: "plain", actor: "sys", data: { ok: true } });
		w.release();
		assertAgree(join(root, VAULT_DIR), true);
	});

	it("6. hand-tampered data → both FAILED", async () => {
		const root = makeRoot("harden-diff-tamper-");
		const w = createAuditWriter(root);
		await w.appendEvent({ kind: "a", actor: "sys", data: { n: 1 } });
		await w.appendEvent({ kind: "b", actor: "sys", data: { n: 2 } });
		w.release();
		const logPath = join(root, VAULT_DIR, "audit", "events.jsonl");
		const lines = readFileSync(logPath, "utf-8").trim().split("\n");
		const ev = JSON.parse(lines[0] as string) as { data: Record<string, unknown> };
		ev.data.n = 999;
		lines[0] = JSON.stringify(ev);
		writeFileSync(logPath, `${lines.join("\n")}\n`);
		assertAgree(join(root, VAULT_DIR), false);
	});
});

// ═══════════════════════════════════════════════════════════════
// Inclusion proofs are driven DIRECTLY, not through a vault. No
// vault format carries an attacker-supplied inclusion proof — core
// builds roots, and verify generates its own proof immediately
// before checking it (verify/src/index.ts) — so a forged proof
// smuggled into vault data would have both packages "agree" for a
// reason that has nothing to do with this function.
// ═══════════════════════════════════════════════════════════════

function merkleLeaves(n: number): string[] {
	return Array.from({ length: n }, (_, i) =>
		createHash("sha256").update(`leaf-${i}`).digest("hex"),
	);
}

/**
 * Both implementations must return the same boolean, and neither may throw.
 * Cross-fed as well: core's generator against verify's verifier and back, so
 * a drift in either the generator or the topology derivation surfaces here.
 */
function assertInclusionAgree(
	proof: MerkleInclusionProof,
	root: string,
	treeSize: number,
	expected: boolean,
): void {
	let core: boolean | undefined;
	let pkg: boolean | undefined;
	expect(() => {
		core = coreVerifyInclusionProof(proof, root, treeSize);
	}).not.toThrow();
	expect(() => {
		pkg = pkgVerifyInclusionProof(proof, root, treeSize);
	}).not.toThrow();
	expect(core).toBe(pkg);
	expect(core).toBe(expected);
}

describe("HARDEN: core vs verify pkg agree on I/O FAILURE paths", () => {
	/**
	 * The 13 cases above feed vaults that are READABLE — clean, truncated,
	 * rotated, tampered, hostile-object-bearing. Every one tests divergence in
	 * what the two verifiers make of CONTENT. None tests what they make of a
	 * vault they cannot read at all.
	 *
	 * That gap is not hypothetical: it is exactly how a one-sided edit reached
	 * review. The unreadable-audit-directory fix landed in
	 * `core/src/audit/verify.ts` and not in `verify/src/index.ts`, so the
	 * STANDALONE verifier — the artifact an auditor is pointed at precisely
	 * INSTEAD of trusting the SDK — kept answering `valid: true` on a vault
	 * nobody could open, and this suite stayed green throughout.
	 *
	 * A differential test that only feeds well-formed inputs measures half the
	 * contract. These cases cover the other half.
	 */
	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	it("14. audit dir present but unenumerable → both FAILED, neither claims 0 events", async () => {
		const root = makeRoot("harden-diff-unreadable-");
		const w = createAuditWriter(root);
		await w.appendEvent({ kind: "a", actor: "sys", data: { n: 1 } });
		w.release();

		const vaultPath = join(root, VAULT_DIR);
		const auditDir = join(vaultPath, "audit");
		// Remove the main log so the segment scan is the only way in, then make the
		// directory unlistable. This is the shape that used to verify clean.
		unlinkSync(join(auditDir, "events.jsonl"));
		chmodSync(auditDir, 0o000);
		try {
			// PROBE the precondition — root ignores mode 000 entirely, and a test
			// that cannot establish its own setup must skip rather than assert.
			let readable = true;
			try {
				readdirSync(auditDir);
			} catch {
				readable = false;
			}
			if (readable) return;
			assertAgree(vaultPath, false);
		} finally {
			chmodSync(auditDir, 0o700);
		}
	});

	it("15. audit dir absent entirely → both FAILED and agree", () => {
		const root = makeRoot("harden-diff-noaudit-");
		mkdirSync(join(root, VAULT_DIR), { recursive: true });
		assertAgree(join(root, VAULT_DIR), false);
	});
});

/** {@link buildContinuousChain} with each event's `sequence` given: a chain re-rooted or gapped. */
function buildSequencedChain(sequences: readonly number[]): string[] {
	let previousHash = GENESIS_HASH;
	const lines: string[] = [];
	for (let i = 0; i < sequences.length; i++) {
		const event = {
			id: `evt-${i + 1}`,
			kind: "test.event",
			timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
			previousHash,
			data: { n: i + 1 },
			sequence: sequences[i] as number,
		};
		const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
		lines.push(JSON.stringify({ ...event, hash }));
		previousHash = hash;
	}
	return lines;
}

/** Every field of the two verdicts, compared whole. Returns core's verdict for further checks. */
function assertFullAgree(vaultPath: string): ReturnType<typeof coreVerifyVault> {
	const core = coreVerifyVault(vaultPath);
	const pkg = pkgVerifyVault(vaultPath);
	const pick = (r: typeof core) => ({
		valid: r.valid,
		errors: r.errors,
		chainLength: r.chainLength,
		validHashes: r.validHashes,
		merkleRoot: r.merkleRoot,
		firstEvent: r.firstEvent,
		lastEvent: r.lastEvent,
		unsealedTail: r.unsealedTail,
	});
	expect(pick(core)).toEqual(pick(pkg));
	return core;
}

describe("HARDEN: core vs verify pkg agree on a log whose anchor is behind it, or past it", () => {
	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	const { lines, hashes } = buildContinuousChain(
		[1, 2, 3, 4].map((n) => ({ kind: "test.event", data: { n } })),
	);

	function vaultAnchoredAt(events: number, sequence: number, lastHash: string): string {
		const root = makeRoot("harden-diff-behind-");
		const auditDir = join(root, VAULT_DIR, "audit");
		mkdirSync(auditDir, { recursive: true });
		writeFileSync(join(auditDir, "events.jsonl"), `${lines.slice(0, events).join("\n")}\n`);
		writeFileSync(join(auditDir, "events.jsonl.meta"), JSON.stringify({ lastHash, sequence }));
		return join(root, VAULT_DIR);
	}

	it("one behind, on the hash the last event links to: both not valid, no error, the event named", () => {
		const core = assertFullAgree(vaultAnchoredAt(4, 3, hashes[2] as string));
		expect(core).toMatchObject({
			valid: false,
			errors: [],
			chainLength: 4,
			unsealedTail: { sequence: 4 },
		});
	});

	it("the first event, with the anchor at the start of the chain: the same", () => {
		const core = assertFullAgree(vaultAnchoredAt(1, 0, GENESIS_HASH));
		expect(core).toMatchObject({ valid: false, errors: [], unsealedTail: { sequence: 1 } });
	});

	it.each([
		{ what: "two behind", events: 4, sequence: 2, lastHash: hashes[1] as string },
		{ what: "one behind on another hash", events: 4, sequence: 3, lastHash: hashes[1] as string },
		{ what: "one past the log", events: 3, sequence: 4, lastHash: hashes[3] as string },
	])("$what: both alarm, in the same words", ({ events, sequence, lastHash }) => {
		const core = assertFullAgree(vaultAnchoredAt(events, sequence, lastHash));
		expect(core.valid).toBe(false);
		expect(core.unsealedTail).toBeUndefined();
		expect(core.errors).toEqual([
			`anchor mismatch: expected last hash ${lastHash}, got ${hashes[events - 1]} (tail truncation)`,
			`anchor mismatch: expected ${sequence} event(s), found ${events} (truncation/deletion)`,
		]);
	});
});

describe("HARDEN: core vs verify pkg agree on a log holding a non-object line", () => {
	/**
	 * A line that parses as JSON but is not an object (`42`, `[]`) is not an event. Both verifiers
	 * must report it as its own error and keep the sequence checks running over the events that
	 * remain, and must say so in the same words. Agreement alone is not enough here: the two once
	 * agreed on a verdict that named neither the stray line nor the deletion beside it, so each row
	 * also pins what core says.
	 */
	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	function vaultWith(lines: readonly string[]): string {
		const root = makeRoot("harden-diff-nonobject-");
		const auditDir = join(root, VAULT_DIR, "audit");
		mkdirSync(auditDir, { recursive: true });
		writeFileSync(join(auditDir, "events.jsonl"), `${lines.join("\n")}\n`);
		return join(root, VAULT_DIR);
	}

	function withLine(lines: readonly string[], at: number, extra: string): string[] {
		const out = [...lines];
		out.splice(at, 0, extra);
		return out;
	}

	const rows = ["42", "[]"].flatMap((garbage) => [
		{ garbage, where: "first", at: 0, line: 1 },
		{ garbage, where: "middle", at: 2, line: 3 },
	]);

	it.each(rows)(
		"16. leading deletion + a $garbage line ($where): both name the deletion and the line",
		({ garbage, at, line }) => {
			const lines = withLine(buildSequencedChain([5, 6, 7, 8]), at, garbage);
			const core = assertFullAgree(vaultWith(lines));
			expect(core.valid).toBe(false);
			expect(core.errors.some((e) => e.includes("Sequence starts at 5, expected 1"))).toBe(true);
			expect(core.errors).toContain(`non-object line (events.jsonl:${line})`);
		},
	);

	it.each(rows)(
		"17. sequence gap + a $garbage line ($where): both name the gap and the line",
		({ garbage, at, line }) => {
			const lines = withLine(buildSequencedChain([1, 2, 4, 5]), at, garbage);
			const core = assertFullAgree(vaultWith(lines));
			expect(core.valid).toBe(false);
			expect(core.errors.some((e) => e.includes("Sequence gap: event 4 follows 2"))).toBe(true);
			expect(core.errors).toContain(`non-object line (events.jsonl:${line})`);
		},
	);

	it("18. clean chain + a 42 line in the middle: both report exactly that line", () => {
		const core = assertFullAgree(vaultWith(withLine(buildSequencedChain([1, 2, 3, 4]), 2, "42")));
		expect(core.valid).toBe(false);
		expect(core.errors).toEqual(["non-object line (events.jsonl:3)"]);
		expect(core.chainLength).toBe(4);
	});
});

/** One line per event, linked and hashed. `null` in `sequences` builds one with no sequence. */
function buildMixedChain(sequences: readonly (number | null)[]): string[] {
	let previousHash = GENESIS_HASH;
	const lines: string[] = [];
	for (let i = 0; i < sequences.length; i++) {
		const seq = sequences[i];
		const event: Record<string, unknown> = {
			id: `evt-${i + 1}`,
			kind: "test.event",
			timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
			previousHash,
			data: { n: i + 1 },
		};
		if (typeof seq === "number") event.sequence = seq;
		const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
		lines.push(JSON.stringify({ ...event, hash }));
		previousHash = hash;
	}
	return lines;
}

describe("HARDEN: core vs verify pkg agree on a log where some events have no sequence", () => {
	/**
	 * A mixed log: some events carry a `sequence`, some do not. Both verifiers must name every
	 * event without one as its own error and keep the sequence checks running over the events that
	 * carry one, in the same words. As with the non-object rows, agreement alone is not enough: the
	 * two agreed on a clean verdict that named neither the event nor the deletion beside it, so
	 * each row also pins what core says.
	 */
	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	function vaultWithSegments(segments: Record<string, readonly string[]>): string {
		const root = makeRoot("harden-diff-mixed-");
		const auditDir = join(root, VAULT_DIR, "audit");
		mkdirSync(auditDir, { recursive: true });
		for (const [name, lines] of Object.entries(segments)) {
			writeFileSync(join(auditDir, name), `${lines.join("\n")}\n`);
		}
		return join(root, VAULT_DIR);
	}

	const rotated = buildMixedChain([1, null, 2, 3]);

	const rows: {
		name: string;
		segments: Record<string, readonly string[]>;
		expected: readonly string[];
	}[] = [
		{
			name: "a sequence-less event after sequenced ones",
			segments: { "events.jsonl": buildMixedChain([1, 2, null, 4]) },
			expected: ["event without sequence (events.jsonl:3)"],
		},
		{
			name: "a sequence-less event in a rotated segment",
			segments: { "events-0001.jsonl": rotated.slice(0, 2), "events.jsonl": rotated.slice(2) },
			expected: ["event without sequence (events-0001.jsonl:2)"],
		},
		{
			name: "a gap among the sequenced events",
			segments: { "events.jsonl": buildMixedChain([null, 1, 2, 4, 5]) },
			expected: ["event without sequence (events.jsonl:1)", "Sequence gap: event 4 follows 2"],
		},
		{
			name: "a leading deletion",
			segments: { "events.jsonl": buildMixedChain([5, 6, null, 7]) },
			expected: [
				"event without sequence (events.jsonl:3)",
				"Sequence starts at 5, expected 1 (leading events deleted)",
			],
		},
		{
			name: "a first sequence of 0",
			segments: { "events.jsonl": buildMixedChain([0, 1, 2, null]) },
			expected: ["event without sequence (events.jsonl:4)", "Sequence starts at 0, expected 1"],
		},
		{
			name: "a sequence of 2.5",
			segments: { "events.jsonl": buildMixedChain([1, 2.5, 3, null]) },
			expected: ["event without sequence (events.jsonl:4)", "Sequence gap: event 2.5 follows 1"],
		},
	];

	it.each(rows)("19. $name: both name the same faults", ({ segments, expected }) => {
		const core = assertFullAgree(vaultWithSegments(segments));
		expect(core.valid).toBe(false);
		// One error per line, so a missing message fails with every error the verdict did give.
		for (const fragment of expected) {
			expect(core.errors.join("\n")).toContain(fragment);
		}
	});

	it("20. a log with no sequence at all: both pass it in file order (positive control)", () => {
		const core = assertFullAgree(
			vaultWithSegments({ "events.jsonl": buildMixedChain([null, null, null, null]) }),
		);
		expect(core.errors).toEqual([]);
		expect(core.valid).toBe(true);
		expect(core.chainLength).toBe(4);
	});

	// The events a reading hands back are what the figures are built from: every event of the log,
	// the walked ones by sequence and then the rest in file order, and the same in both packages.
	it("21. both hand back every event of a mixed log, in the same order", () => {
		const chain = buildMixedChain([1, null, 2, null, 3]);
		const vault = vaultWithSegments({
			"events-0001.jsonl": chain.slice(0, 2),
			"events.jsonl": chain.slice(2),
		});
		const core = coreVerifyVaultReading(vault);
		const pkg = pkgVerifyVaultReading(vault);
		expect(core.events).toEqual(pkg.events);
		expect(core.orderedHashes).toEqual(pkg.orderedHashes);
		expect(core.events.map((e) => e.id)).toEqual(["evt-1", "evt-3", "evt-5", "evt-4", "evt-2"]);
		expect(core.orderedHashes).toHaveLength(3);

		const coreAnchored = coreVerifyVaultWithAnchorsReading(vault);
		const pkgAnchored = pkgVerifyVaultWithAnchorsReading(vault);
		expect(coreAnchored.events).toEqual(pkgAnchored.events);
		expect(coreAnchored.events).toEqual(core.events);
	});

	it("22. both hand back every event of a log with no sequence, in file order (positive control)", () => {
		const chain = buildMixedChain([null, null, null, null]);
		const vault = vaultWithSegments({
			"events.jsonl": chain.slice(0, 2),
			"events-0001.jsonl": chain.slice(2),
		});
		const core = coreVerifyVaultReading(vault);
		expect(core.events).toEqual(pkgVerifyVaultReading(vault).events);
		expect(core.events.map((e) => e.id)).toEqual(["evt-1", "evt-2", "evt-3", "evt-4"]);
	});
});

describe("HARDEN: core vs verify pkg agree on inclusion-proof topology", () => {
	it("7. both generators produce proofs both verifiers accept (sizes 1..17)", () => {
		for (let size = 1; size <= 17; size++) {
			const leaves = merkleLeaves(size);
			const coreRoot = coreBuildMerkleTree(leaves).root as string;
			const pkgRoot = pkgBuildMerkleTree(leaves).root as string;
			expect(coreRoot).toBe(pkgRoot);

			for (let i = 0; i < size; i++) {
				assertInclusionAgree(coreGenerateInclusionProof(i, leaves, "seg"), coreRoot, size, true);
				assertInclusionAgree(pkgGenerateInclusionProof(i, leaves, "seg"), coreRoot, size, true);
			}
		}
	});

	it("8. both reject a forged leafIndex on an otherwise-valid fold", () => {
		const leaves = merkleLeaves(8);
		const root = coreBuildMerkleTree(leaves).root as string;
		const proof = coreGenerateInclusionProof(3, leaves, "seg-forged");

		assertInclusionAgree(proof, root, 8, true);
		for (const leafIndex of [0, 1, 2, 4, 5, 6, 7]) {
			assertInclusionAgree({ ...proof, leafIndex }, root, 8, false);
		}
	});

	it("9. both reject the equal-hash position flip", () => {
		const twin = createHash("sha256").update("twin").digest("hex");
		const pair = [twin, twin];
		const root = coreBuildMerkleTree(pair).root as string;
		const proof = coreGenerateInclusionProof(0, pair, "seg-twin");

		assertInclusionAgree(proof, root, 2, true);
		assertInclusionAgree(
			{ ...proof, siblings: [{ hash: proof.siblings[0]?.hash as string, position: "left" }] },
			root,
			2,
			false,
		);
	});

	it("10. both reject malformed proofs identically, neither throws", () => {
		const leaves = merkleLeaves(8);
		const root = coreBuildMerkleTree(leaves).root as string;
		const proof = coreGenerateInclusionProof(3, leaves, "seg-malformed");
		const bad = (v: unknown): MerkleInclusionProof => v as MerkleInclusionProof;

		const cases: MerkleInclusionProof[] = [
			bad({ ...proof, siblings: null }),
			bad({ ...proof, siblings: [...proof.siblings, proof.siblings[0]] }),
			bad({ ...proof, siblings: proof.siblings.slice(0, 1) }),
			bad({ ...proof, siblings: [proof.siblings[0], null, proof.siblings[2]] }),
			bad({ ...proof, siblings: proof.siblings.map((s) => ({ ...s, position: "bogus" })) }),
			bad({ ...proof, siblings: proof.siblings.map(({ position }) => ({ position })) }),
			bad({ ...proof, leafHash: undefined }),
			bad({ ...proof, leafIndex: Number.NaN }),
			bad({ ...proof, leafIndex: -1 }),
			bad({ ...proof, leafIndex: 1.5 }),
		];

		for (const c of cases) {
			assertInclusionAgree(c, root, 8, false);
		}
	});

	it("11. both reject non-safe-integer tree sizes", () => {
		const leaves = merkleLeaves(8);
		const root = coreBuildMerkleTree(leaves).root as string;
		const proof = coreGenerateInclusionProof(3, leaves, "seg-size");

		for (const treeSize of [0, -1, 8.5, Number.POSITIVE_INFINITY, 2 ** 53]) {
			assertInclusionAgree({ ...proof, treeSize }, root, treeSize, false);
		}
	});

	it("12. both reject hostile objects that answer differently on a second read", () => {
		// A fresh fixture per verifier: a one-shot getter is consumed by the
		// first call. Defends the exported contract, not a vault path.
		const leaves = merkleLeaves(4);
		const root = coreBuildMerkleTree(leaves).root as string;
		const source = coreGenerateInclusionProof(0, leaves, "seg-hostile");

		const flippingGetter = (): MerkleInclusionProof => {
			let reads = 0;
			return {
				...source,
				leafIndex: 2,
				siblings: [
					source.siblings[0],
					{
						hash: (source.siblings[1] as MerkleSibling).hash,
						get position(): string {
							reads += 1;
							return reads === 1 ? "left" : "right";
						},
					},
				],
			} as unknown as MerkleInclusionProof;
		};

		const hostileIterator = (): MerkleInclusionProof => {
			const real = source.siblings[1] as MerkleSibling;
			const indexed: unknown[] = [source.siblings[0], { ...real, position: "left" }];
			Object.defineProperty(indexed, Symbol.iterator, {
				value: function* () {
					yield source.siblings[0];
					yield real;
				},
			});
			return { ...source, leafIndex: 2, siblings: indexed } as unknown as MerkleInclusionProof;
		};

		for (const make of [flippingGetter, hostileIterator]) {
			let core: boolean | undefined;
			let pkg: boolean | undefined;
			expect(() => {
				core = coreVerifyInclusionProof(make(), root, 4);
			}).not.toThrow();
			expect(() => {
				pkg = pkgVerifyInclusionProof(make(), root, 4);
			}).not.toThrow();
			expect(core).toBe(pkg);
			expect(core).toBe(false);
		}
	});

	it("13. neither throws on a non-object, throwing-accessor or revoked proof", () => {
		const leaves = merkleLeaves(4);
		const root = coreBuildMerkleTree(leaves).root as string;
		const source = coreGenerateInclusionProof(0, leaves, "seg-hostile-proof");
		const as = (v: unknown): MerkleInclusionProof => v as MerkleInclusionProof;

		const makers: (() => MerkleInclusionProof)[] = [
			() => as(null),
			() => as(undefined),
			() => as(42),
			() => as("proof"),
		];

		for (const field of ["treeSize", "root", "leafIndex", "leafHash", "siblings"]) {
			makers.push(() => {
				const hostile = { ...source };
				Object.defineProperty(hostile, field, {
					get(): never {
						throw new Error(`hostile ${field}`);
					},
				});
				return as(hostile);
			});
		}

		makers.push(() => {
			const throwingIndex: unknown[] = [source.siblings[0], source.siblings[1]];
			Object.defineProperty(throwingIndex, "1", {
				get(): never {
					throw new Error("hostile index");
				},
				configurable: true,
			});
			return as({ ...source, siblings: throwingIndex });
		});

		makers.push(() => {
			const { proxy, revoke } = Proxy.revocable({ ...source }, {});
			revoke();
			return as(proxy);
		});

		for (const make of makers) {
			let core: boolean | undefined;
			let pkg: boolean | undefined;
			expect(() => {
				core = coreVerifyInclusionProof(make(), root, 4);
			}).not.toThrow();
			expect(() => {
				pkg = pkgVerifyInclusionProof(make(), root, 4);
			}).not.toThrow();
			expect(core).toBe(pkg);
			expect(core).toBe(false);
		}
	});
});
