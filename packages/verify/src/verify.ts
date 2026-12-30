// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Audit Chain Verifier + Merkle Proofs — Zero-dependency standalone
 *
 * INTENTIONAL DUPLICATION: This is a zero-dep copy for the usertrust-verify
 * package. Do NOT import from usertrust. Only uses Node built-ins.
 *
 * Provides:
 * - verifyChain() — linear hash chain verification
 * - Merkle tree building, inclusion proofs, consistency proofs
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { judgeTail, readLogSnapshot } from "./anchor-relation.js";
import { canonicalize } from "./canonical.js";
import { GENESIS_HASH } from "./constants.js";

// ── Chain Verification ──

export interface ChainVerificationResult {
	valid: boolean;
	eventsVerified: number;
	errors: string[];
	skipped: number;
	latestHash: string;
	verifiedAt: string;
	/**
	 * Present only when record `sequence`, the last one, is on the chain and the head anchor still
	 * names the record before it: a writer is between its two steps, or stopped there. `valid` is
	 * then false and `errors` is empty. It is not a pass, and it is not a failure that was found.
	 */
	unsealedTail?: { sequence: number };
}

interface AuditEvent {
	id: string;
	hash: string;
	previousHash: string;
	[key: string]: unknown;
}

interface Anchor {
	lastHash: string;
	sequence: number;
}

/**
 * Read the `.meta` head anchor sidecar. Fail-closed:
 *  - absent → `null` (unanchored / legacy vault; allowed)
 *  - present but unparseable or missing `lastHash`/`sequence` → `{ corrupt: true }`
 */
export function readAnchor(metaPath: string): Anchor | { corrupt: true } | null {
	if (!existsSync(metaPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
		if (typeof parsed.lastHash === "string" && typeof parsed.sequence === "number") {
			return { lastHash: parsed.lastHash, sequence: parsed.sequence };
		}
		return { corrupt: true };
	} catch {
		return { corrupt: true };
	}
}

export function verifyChain(logPath: string): ChainVerificationResult {
	return (
		verifyChainOnce(logPath, false) ?? (verifyChainOnce(logPath, true) as ChainVerificationResult)
	);
}

/** One reading. Null (never on the `last` one) when the log changed under it other than by appends. */
function verifyChainOnce(logPath: string, last: boolean): ChainVerificationResult | null {
	const errors: string[] = [];

	const anchorRaw = readAnchor(`${logPath}.meta`);
	let anchor: Anchor | null = null;
	if (anchorRaw !== null) {
		if ("corrupt" in anchorRaw) {
			errors.push("Audit anchor (.meta) present but corrupt");
		} else {
			anchor = anchorRaw;
		}
	}

	const snapshot = existsSync(logPath) ? readLogSnapshot(logPath) : null;
	const content = snapshot === null ? "" : snapshot.text.trim();
	if (content === "") {
		if (anchor && anchor.sequence > 0) {
			errors.push(`Audit log missing/empty but anchor records ${anchor.sequence} event(s)`);
		}
		return {
			valid: errors.length === 0,
			eventsVerified: 0,
			errors,
			skipped: 0,
			latestHash: GENESIS_HASH,
			verifiedAt: new Date().toISOString(),
		};
	}

	const lines = content.split("\n").filter((l) => l.trim());
	let expectedPreviousHash = GENESIS_HASH;
	let latestHash = GENESIS_HASH;
	let skipped = 0;
	const hashes: string[] = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;

		let event: AuditEvent;
		try {
			event = JSON.parse(line) as AuditEvent;
		} catch (_parseErr) {
			errors.push(
				JSON.stringify({
					line: i + 1,
					error: "malformed JSON",
					raw: line.substring(0, 100),
				}),
			);
			// Do NOT reset expectedPreviousHash — skip the corrupt line
			// so subsequent intact events can still verify against the chain
			skipped++;
			continue;
		}

		// A line that parses but is not a JSON object is skipped like a malformed one. `null`
		// threw on its first field read; a number, string, boolean or array was hashed as an
		// object it is not, and its missing hash became the link the next event was checked against.
		if (event === null || typeof event !== "object" || Array.isArray(event)) {
			errors.push(
				JSON.stringify({
					line: i + 1,
					error: "non-object line",
					raw: line.substring(0, 100),
				}),
			);
			skipped++;
			continue;
		}

		if (event.previousHash !== expectedPreviousHash) {
			errors.push(
				`Event ${i + 1} (${event.id}): previousHash mismatch. ` +
					`Expected ${expectedPreviousHash}, got ${event.previousHash}`,
			);
		}

		const { hash: storedHash, ...eventWithoutHash } = event;
		const canonical = canonicalize(eventWithoutHash);
		const computedHash = createHash("sha256").update(canonical).digest("hex");

		if (storedHash !== computedHash) {
			errors.push(
				`Event ${i + 1} (${event.id}): hash mismatch. ` +
					`Expected ${computedHash}, got ${storedHash}`,
			);
		}

		expectedPreviousHash = storedHash;
		latestHash = storedHash;
		hashes.push(storedHash);
	}

	// A chain with an error of its own is not a clean tail: the anchor's lines are listed with it.
	const tail =
		anchor && errors.length === 0
			? judgeTail({
					anchor,
					hashes,
					genesisHash: GENESIS_HASH,
					sequences: "unchecked",
					logPath,
					snapshot,
					lastIsInLog: true,
					rereadAnchor: () => readAnchor(`${logPath}.meta`),
				})
			: "alarm";
	if (tail === "changed" && !last) return null;
	const unsealed = tail === "unsealed";

	if (anchor && tail !== "sealed" && !unsealed) {
		if (latestHash !== anchor.lastHash) {
			errors.push(
				`anchor mismatch: expected last hash ${anchor.lastHash}, got ${latestHash} (tail truncation)`,
			);
		}
		if (lines.length !== anchor.sequence) {
			errors.push(
				`anchor mismatch: expected ${anchor.sequence} event(s), found ${lines.length} (truncation/deletion)`,
			);
		}
	}

	return {
		valid: errors.length === 0 && !unsealed,
		eventsVerified: lines.length,
		errors,
		skipped,
		latestHash,
		verifiedAt: new Date().toISOString(),
		...(unsealed ? { unsealedTail: { sequence: lines.length } } : {}),
	};
}

// ── Merkle Tree ──

const LEAF_PREFIX = Buffer.from([0x00]);
const INTERNAL_PREFIX = Buffer.from([0x01]);

export interface MerkleSibling {
	readonly hash: string;
	readonly position: "left" | "right";
}

export interface MerkleInclusionProof {
	readonly version: 1;
	readonly leafHash: string;
	readonly leafIndex: number;
	readonly treeSize: number;
	readonly root: string;
	readonly siblings: readonly MerkleSibling[];
	readonly segmentId: string;
}

export interface MerkleConsistencyProof {
	readonly firstSize: number;
	readonly secondSize: number;
	readonly firstRoot: string;
	readonly secondRoot: string;
	readonly proof: readonly string[];
}

export function hashLeaf(data: string): string {
	const dataBuffer = Buffer.from(data, "hex");
	return createHash("sha256").update(LEAF_PREFIX).update(dataBuffer).digest("hex");
}

export function hashInternal(left: string, right: string): string {
	const leftBuffer = Buffer.from(left, "hex");
	const rightBuffer = Buffer.from(right, "hex");
	return createHash("sha256")
		.update(INTERNAL_PREFIX)
		.update(leftBuffer)
		.update(rightBuffer)
		.digest("hex");
}

export function buildMerkleTree(leaves: string[]): {
	root: string | undefined;
	layers: string[][];
} {
	if (leaves.length === 0) {
		return { root: undefined, layers: [[]] };
	}

	let currentLayer: string[] = leaves.map((leaf) => hashLeaf(leaf));
	const layers: string[][] = [currentLayer];

	while (currentLayer.length > 1) {
		const nextLayer: string[] = [];
		for (let i = 0; i < currentLayer.length; i += 2) {
			const left = currentLayer[i] as string;
			if (i + 1 < currentLayer.length) {
				const right = currentLayer[i + 1] as string;
				nextLayer.push(hashInternal(left, right));
			} else {
				nextLayer.push(left);
			}
		}
		currentLayer = nextLayer;
		layers.push(currentLayer);
	}

	return { root: currentLayer[0], layers };
}

export function generateInclusionProof(
	leafIndex: number,
	leaves: string[],
	segmentId: string,
): MerkleInclusionProof {
	if (leafIndex < 0 || leafIndex >= leaves.length) {
		throw new RangeError(`leafIndex ${leafIndex} out of bounds for ${leaves.length} leaves`);
	}

	const { root, layers } = buildMerkleTree(leaves);

	if (root === undefined) {
		throw new Error("Cannot generate proof for empty tree");
	}

	const siblings: MerkleSibling[] = [];
	let currentIndex = leafIndex;

	for (let level = 0; level < layers.length - 1; level++) {
		const layer = layers[level] as string[];
		const layerSize = layer.length;

		if (currentIndex === layerSize - 1 && layerSize % 2 === 1) {
			currentIndex = Math.floor(currentIndex / 2);
			continue;
		}

		if (currentIndex % 2 === 0) {
			siblings.push({
				hash: layer[currentIndex + 1] as string,
				position: "right",
			});
		} else {
			siblings.push({
				hash: layer[currentIndex - 1] as string,
				position: "left",
			});
		}

		currentIndex = Math.floor(currentIndex / 2);
	}

	const leafHash = leaves[leafIndex] as string;

	return {
		version: 1,
		leafHash,
		leafIndex,
		treeSize: leaves.length,
		root,
		segmentId,
		siblings,
	};
}

/**
 * Derive the sibling orientation a proof for `leafIndex` in a tree of
 * `treeSize` leaves MUST have, level by level, under this tree's
 * odd-node-PROMOTION variant of RFC 6962 (see buildMerkleTree).
 *
 * Returns null when (leafIndex, treeSize) cannot describe a real position.
 * `Number.isSafeInteger` rather than `Number.isInteger`: 2**53 passes the
 * latter, and a non-finite size never leaves the loop — ceil(Infinity / 2)
 * is Infinity.
 *
 * A promoted node has NO sibling at its level, so the path is shorter than
 * ceil(log2(treeSize)) — deriving the length arithmetically instead of
 * walking the levels gets every promotion-shaped tree wrong.
 */
function expectedPathTopology(leafIndex: number, treeSize: number): ("left" | "right")[] | null {
	if (!Number.isSafeInteger(leafIndex) || !Number.isSafeInteger(treeSize)) {
		return null;
	}

	if (leafIndex < 0 || leafIndex >= treeSize) {
		return null;
	}

	const positions: ("left" | "right")[] = [];
	let index = leafIndex;
	let levelSize = treeSize;

	while (levelSize > 1) {
		const promoted = index === levelSize - 1 && levelSize % 2 === 1;
		if (!promoted) {
			positions.push(index % 2 === 0 ? "right" : "left");
		}
		index = Math.floor(index / 2);
		levelSize = Math.ceil(levelSize / 2);
	}

	return positions;
}

/**
 * Verify an inclusion proof against a published root and tree size.
 *
 * Pure function — no I/O, only crypto.createHash.
 *
 * The fold alone proves only that SOME path of these siblings reaches the
 * root; it says nothing about WHERE the leaf sits. The topology check below
 * is what binds the proof to its claimed position: without it a forged
 * `leafIndex` rides an otherwise-valid fold unchallenged, and — where two
 * sibling hashes are equal — flipping a sibling's side refolds to the very
 * same root, so no amount of hashing can catch it.
 *
 * Positions are matched STRICTLY against the derived orientation. The fold
 * treats every non-"left" value as "right", so an unvalidated "position"
 * field is a free right-hand step.
 *
 * The proof is untrusted input: every structural defect returns false, and
 * this function never throws.
 *
 * Every field of the proof is read EXACTLY ONCE, into a local, and the fold
 * walks only those locals and the DERIVED orientation.
 * *Prevents:* a hostile in-memory object — a `get position()` that answers
 * differently on its second read, or an array with an overridden
 * `Symbol.iterator` — passing validation on one path and then folding a
 * different one. Validating a value and re-reading it to use it is the
 * check-then-use gap; a genuine leaf-0 proof verified at a forged leafIndex
 * of 2 through exactly that gap. Unreachable through JSON-parsed input, but
 * this is an exported function whose contract is "untrusted input", so the
 * contract has to hold against objects the caller built by hand.
 *
 * The `proof` argument itself is part of that contract: it is guarded for
 * object-ness, and the extraction below is wrapped so a throwing accessor or
 * a revoked proxy answers `false` like any other structural defect. The catch
 * spans ONLY the reads — never the hashing — so it can never turn a genuine
 * crypto fault into a silent verdict.
 */
export function verifyInclusionProof(
	proof: MerkleInclusionProof,
	publishedRoot: string,
	publishedTreeSize: number,
): boolean {
	const candidate: unknown = proof;
	if (typeof candidate !== "object" || candidate === null) {
		return false;
	}

	let treeSize: number;
	let root: string;
	let leafIndex: number;
	let leafHash: unknown;
	let siblings: unknown;
	try {
		treeSize = proof.treeSize;
		root = proof.root;
		leafIndex = proof.leafIndex;
		leafHash = proof.leafHash;
		siblings = proof.siblings;
	} catch {
		return false;
	}

	if (treeSize !== publishedTreeSize) {
		return false;
	}

	if (root !== publishedRoot) {
		return false;
	}

	const expected = expectedPathTopology(leafIndex, treeSize);
	if (expected === null) {
		return false;
	}

	if (typeof leafHash !== "string") {
		return false;
	}

	if (!Array.isArray(siblings) || siblings.length !== expected.length) {
		return false;
	}

	// Materialize the checked hashes; nothing below re-reads `proof`. These are
	// extraction reads too — an index or accessor on a hand-built array can
	// throw — so they carry the same catch, and it still stops short of the
	// hashing.
	const path: string[] = [];
	try {
		for (const [level, expectedPosition] of expected.entries()) {
			const sibling = siblings[level] as Partial<MerkleSibling> | null | undefined;
			if (typeof sibling !== "object" || sibling === null) {
				return false;
			}
			const hash = sibling.hash;
			if (typeof hash !== "string") {
				return false;
			}
			if (sibling.position !== expectedPosition) {
				return false;
			}
			path.push(hash);
		}
	} catch {
		return false;
	}

	let currentHash = hashLeaf(leafHash);

	// Orientation comes from `expected`, never from the sibling: it was already
	// proven equal, and re-reading it is what the gap above was made of.
	for (const [level, expectedPosition] of expected.entries()) {
		const hash = path[level] as string;
		currentHash =
			expectedPosition === "left"
				? hashInternal(hash, currentHash)
				: hashInternal(currentHash, hash);
	}

	return currentHash === root;
}

function largestPowerOf2LessThan(n: number): number {
	if (n <= 1) return 0;
	let k = 1;
	while (k * 2 < n) {
		k *= 2;
	}
	return k;
}

function isPowerOf2(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

function subproof(
	m: number,
	n: number,
	leaves: string[],
	proof: string[],
	startFromOld: boolean,
): void {
	if (m === n) {
		if (!startFromOld) {
			const { root } = buildMerkleTree(leaves.slice(0, n));
			if (root !== undefined) {
				proof.push(root);
			}
		}
		return;
	}

	const k = largestPowerOf2LessThan(n);

	if (m <= k) {
		subproof(m, k, leaves, proof, startFromOld);
		const { root } = buildMerkleTree(leaves.slice(k, n));
		if (root !== undefined) {
			proof.push(root);
		}
	} else {
		subproof(m - k, n - k, leaves.slice(k), proof, false);
		const { root } = buildMerkleTree(leaves.slice(0, k));
		if (root !== undefined) {
			proof.push(root);
		}
	}
}

export function generateConsistencyProof(
	firstSize: number,
	secondSize: number,
	leaves: string[],
): MerkleConsistencyProof {
	if (firstSize < 1 || firstSize > secondSize) {
		throw new RangeError(`Invalid sizes: firstSize=${firstSize}, secondSize=${secondSize}`);
	}
	if (secondSize > leaves.length) {
		throw new RangeError(`secondSize ${secondSize} exceeds available leaves ${leaves.length}`);
	}

	const firstTree = buildMerkleTree(leaves.slice(0, firstSize));
	const secondTree = buildMerkleTree(leaves.slice(0, secondSize));

	if (firstSize === secondSize) {
		return {
			firstSize,
			secondSize,
			firstRoot: firstTree.root as string,
			secondRoot: secondTree.root as string,
			proof: [],
		};
	}

	const proof: string[] = [];
	const secondLeaves = leaves.slice(0, secondSize);
	subproof(firstSize, secondSize, secondLeaves, proof, true);

	return {
		firstSize,
		secondSize,
		firstRoot: firstTree.root as string,
		secondRoot: secondTree.root as string,
		proof,
	};
}

export function verifyConsistencyProof(proof: MerkleConsistencyProof): boolean {
	if (proof.firstSize < 1 || proof.firstSize > proof.secondSize) {
		return false;
	}

	if (proof.firstSize === proof.secondSize) {
		return proof.proof.length === 0 && proof.firstRoot === proof.secondRoot;
	}

	if (proof.proof.length === 0) {
		return false;
	}

	const { firstRoot, secondRoot } = recomputeRoots(
		proof.firstSize,
		proof.secondSize,
		proof.proof,
		proof.firstRoot,
	);

	return firstRoot === proof.firstRoot && secondRoot === proof.secondRoot;
}

function recomputeRoots(
	firstSize: number,
	secondSize: number,
	proofNodes: readonly string[],
	claimedFirstRoot: string,
): { firstRoot: string; secondRoot: string } {
	let idx = 0;

	function consume(): string | undefined {
		if (idx >= proofNodes.length) return undefined;
		return proofNodes[idx++];
	}

	type StackEntry = { hash: string; side: "left" | "right" | "both" };
	const stack: StackEntry[] = [];

	function collect(m: number, n: number, isOld: boolean): void {
		if (m === n) {
			if (!isOld) {
				const node = consume();
				if (node !== undefined) {
					stack.push({ hash: node, side: "both" });
				}
			}
			return;
		}

		const k = largestPowerOf2LessThan(n);

		if (m <= k) {
			collect(m, k, isOld);
			const node = consume();
			if (node !== undefined) {
				stack.push({ hash: node, side: "right" });
			}
		} else {
			collect(m - k, n - k, false);
			const node = consume();
			if (node !== undefined) {
				stack.push({ hash: node, side: "left" });
			}
		}
	}

	collect(firstSize, secondSize, true);

	if (stack.length === 0) return { firstRoot: "", secondRoot: "" };

	let fr: string;
	let sr: string;
	let startIdx: number;

	if (isPowerOf2(firstSize)) {
		fr = claimedFirstRoot;
		sr = claimedFirstRoot;
		startIdx = 0;
	} else {
		fr = (stack[0] as StackEntry).hash;
		sr = (stack[0] as StackEntry).hash;
		startIdx = 1;
	}

	for (let i = startIdx; i < stack.length; i++) {
		const entry = stack[i] as StackEntry;
		if (entry.side === "right") {
			sr = hashInternal(sr, entry.hash);
		} else {
			fr = hashInternal(entry.hash, fr);
			sr = hashInternal(entry.hash, sr);
		}
	}

	return { firstRoot: fr, secondRoot: sr };
}
