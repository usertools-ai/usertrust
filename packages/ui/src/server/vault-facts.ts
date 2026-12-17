// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `GET /api/vault-facts`: the facts the boot and the medals draw from, read from this machine's vault and nothing else.
 * The chain's size and verdict come from the state the server already holds; the checkpoints come from the vault-local
 * anchor mirror (`audit/anchors/anchors.jsonl`), read here with `usertrust-verify`'s own reader. The mirror is a cache:
 * it is READ, never verified (the desk has no pinned key, and trust never comes from the vault under audit), so what
 * these facts support is "on this machine".
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AnchorRecord, dedupeAnchorSet, parseAnchorsContent } from "usertrust-verify";
import type { CheckpointFact, VaultFacts } from "../shared/api.js";
import { MAX_WAVES, sampleEvenly } from "../shared/boot-plan.js";
import type { LedgerState } from "./state.js";

/** The mirror, boiled down: what `VaultFacts` needs, without the thousands of records a long-lived vault holds. */
export interface CheckpointDigest {
	vaultId: string | null;
	count: number;
	first: CheckpointFact | null;
	newest: CheckpointFact | null;
	sample: CheckpointFact[];
	unreadable: number;
	/** How many ways the mirror contradicts itself (see `digestCheckpoints`); 0 for a consistent mirror. */
	contradictions: number;
}

const NONE: CheckpointDigest = {
	vaultId: null,
	count: 0,
	first: null,
	newest: null,
	sample: [],
	unreadable: 0,
	contradictions: 0,
};

/** A mirror that is there and cannot be read as a file: one unreadable part, nothing counted. */
const UNREADABLE: CheckpointDigest = { ...NONE, unreadable: 1 };

/**
 * Digests the mirror's parsed records: ordered by number, one per number, with the vault id of the first. It also counts
 * the ways the mirror contradicts itself, by the checks `usertrust verify` makes on a mirror without any key: records of
 * more than one vault; two records at one number whose committed content differs (a repeat that differs only in its
 * time or signature is a benign twin); a number skipped; a tree size that falls as the number rises. A consistent
 * mirror has none. Exported for the test; the reader below adds the file and the cache.
 */
export function digestCheckpoints(
	records: readonly AnchorRecord[],
	unreadable: number,
): CheckpointDigest {
	const dedup = dedupeAnchorSet(records);
	const unique = dedup.unique;
	let contradictions = dedup.mismatchReasons.length;
	if (new Set(records.map((r) => r.vaultId)).size > 1) contradictions += 1;
	for (let i = 1; i < unique.length; i++) {
		const prev = unique[i - 1] as AnchorRecord;
		const r = unique[i] as AnchorRecord;
		if (r.anchorSeq !== prev.anchorSeq + 1) contradictions += 1;
		if (r.treeSize < prev.treeSize) contradictions += 1;
	}
	const all: CheckpointFact[] = unique.map((r) => ({
		seq: r.anchorSeq,
		treeSize: r.treeSize,
		at: r.timestamp,
	}));
	return {
		vaultId: unique[0]?.vaultId ?? null,
		count: all.length,
		first: all[0] ?? null,
		newest: all[all.length - 1] ?? null,
		sample: sampleEvenly(all, MAX_WAVES),
		unreadable,
		contradictions,
	};
}

/**
 * A reader of the mirror that reads the file again only when it changed: the page asks on every load, and a long-lived
 * vault's mirror can be megabytes. The file is opened without blocking and without following a link, and only a regular
 * file is read (a pipe or a device left at that path would otherwise hold the server). A mirror that is absent is an
 * empty digest; one that is there and cannot be read is an "unreadable" digest, and a failed read is never kept: the
 * next ask tries again. The change stamp covers the file's identity as well as its size and times, so a replacement of
 * the same size and time is read too.
 */
export function createCheckpointReader(vaultPath: string): () => CheckpointDigest {
	const path = join(vaultPath, "audit", "anchors", "anchors.jsonl");
	let stamp: string | undefined;
	let digest: CheckpointDigest = NONE;
	return () => {
		let fd: number | undefined;
		try {
			fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
			const st = fstatSync(fd, { bigint: true });
			if (!st.isFile()) {
				stamp = undefined;
				return UNREADABLE;
			}
			const now = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
			if (now !== stamp) {
				const { records, errors } = parseAnchorsContent(readFileSync(fd, "utf-8"));
				digest = digestCheckpoints(records, errors.length);
				stamp = now;
			}
			return digest;
		} catch (err) {
			stamp = undefined;
			return (err as NodeJS.ErrnoException).code === "ENOENT" ? NONE : UNREADABLE;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	};
}

/** The facts for the state the server holds now and the mirror's digest. */
export function vaultFactsOf(state: LedgerState, checkpoints: CheckpointDigest): VaultFacts {
	const chain = state.summary.chain;
	return {
		events: chain.events,
		chainValid: chain.valid,
		firstEventAt: state.positions.length > 0 ? state.positions.tsAt(0) : null,
		vaultId: checkpoints.vaultId,
		checkpointCount: checkpoints.count,
		firstCheckpoint: checkpoints.first,
		newestCheckpoint: checkpoints.newest,
		checkpointSample: checkpoints.sample,
		mirrorUnreadable: checkpoints.unreadable,
		mirrorContradictions: checkpoints.contradictions,
	};
}
