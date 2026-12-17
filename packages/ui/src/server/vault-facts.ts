// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `GET /api/vault-facts`: the facts the boot and the medals draw from, read from this machine's vault and nothing else.
 * The chain's size and verdict come from the state the server already holds; the checkpoints come from the vault-local
 * anchor mirror (`audit/anchors/anchors.jsonl`), read here with `usertrust-verify`'s own reader. The mirror is a cache:
 * it is READ, never verified (the desk has no pinned key, and trust never comes from the vault under audit), so what
 * these facts support is "on this machine".
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { readAnchorMirror } from "usertrust-verify";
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
}

const NONE: CheckpointDigest = {
	vaultId: null,
	count: 0,
	first: null,
	newest: null,
	sample: [],
	unreadable: 0,
};

/**
 * Digests the mirror's text-parsed records: ordered by number, one per number (the first line wins), and the vault id
 * of the first. Exported for the test; the reader below adds the file and the cache.
 */
export function digestCheckpoints(
	records: readonly { anchorSeq: number; treeSize: number; timestamp: string; vaultId: string }[],
	unreadable: number,
): CheckpointDigest {
	const bySeq = new Map<number, CheckpointFact>();
	let vaultId: string | null = null;
	const sorted = [...records].sort((a, b) => a.anchorSeq - b.anchorSeq);
	for (const r of sorted) {
		if (bySeq.has(r.anchorSeq)) continue;
		bySeq.set(r.anchorSeq, { seq: r.anchorSeq, treeSize: r.treeSize, at: r.timestamp });
		vaultId ??= r.vaultId;
	}
	const all = [...bySeq.values()];
	return {
		vaultId,
		count: all.length,
		first: all[0] ?? null,
		newest: all[all.length - 1] ?? null,
		sample: sampleEvenly(all, MAX_WAVES),
		unreadable,
	};
}

/**
 * A reader of the mirror that reads the file again only when it changed (its size or modified time): the page asks on
 * every load, and a long-lived vault's mirror can be megabytes. A mirror that is absent, or cannot be read, is an empty
 * digest, never a throw.
 */
export function createCheckpointReader(vaultPath: string): () => CheckpointDigest {
	const path = join(vaultPath, "audit", "anchors", "anchors.jsonl");
	let stamp: string | undefined;
	let digest: CheckpointDigest = NONE;
	return () => {
		let now: string | undefined;
		try {
			const st = statSync(path, { bigint: true });
			now = `${st.size}:${st.mtimeNs}`;
		} catch {
			now = undefined;
		}
		if (now === undefined) {
			stamp = undefined;
			digest = NONE;
			return digest;
		}
		if (now !== stamp) {
			const { records, errors } = readAnchorMirror(vaultPath);
			digest = digestCheckpoints(records, errors.length);
			stamp = now;
		}
		return digest;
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
	};
}
