// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The request for the vault's facts (`GET /api/vault-facts`) that the boot is drawn from. A plain function of a `fetch`
 * and a timeout, so it can be tested without a browser, and it never throws: anything but a good answer in time is
 * `null`, and the boot simply does not run (a boot with no facts would draw something the vault did not say).
 */

import type { CheckpointFact, VaultFacts, VerifyPassFact } from "../../shared/api.js";

function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isCount = (v: unknown): v is number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function isCheckpoint(v: unknown): v is CheckpointFact {
	return isObject(v) && isCount(v.seq) && isCount(v.treeSize) && typeof v.at === "string";
}

function isVerifyPass(v: unknown): v is VerifyPassFact {
	return isObject(v) && typeof v.at === "string" && isCount(v.events) && v.events >= 1;
}

/** True when `v` has the shape of a `VaultFacts`. */
export function isVaultFacts(v: unknown): v is VaultFacts {
	if (!isObject(v)) return false;
	return (
		isCount(v.events) &&
		typeof v.chainValid === "boolean" &&
		(v.firstEventAt === null || typeof v.firstEventAt === "string") &&
		(v.vaultId === null || typeof v.vaultId === "string") &&
		isCount(v.checkpointCount) &&
		(v.firstCheckpoint === null || isCheckpoint(v.firstCheckpoint)) &&
		(v.newestCheckpoint === null || isCheckpoint(v.newestCheckpoint)) &&
		Array.isArray(v.checkpointSample) &&
		v.checkpointSample.every(isCheckpoint) &&
		isCount(v.mirrorUnreadable) &&
		isCount(v.mirrorContradictions) &&
		typeof v.mirrorAhead === "boolean" &&
		(v.verifyPass === null || isVerifyPass(v.verifyPass))
	);
}

/** Read the facts, or `null` on a network error, a status other than 200, a body of the wrong shape, or no answer in time. */
export async function loadVaultFacts(
	fetchFn: typeof fetch,
	timeoutMs: number,
): Promise<VaultFacts | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchFn("/api/vault-facts", { cache: "no-store", signal: controller.signal });
		if (res.status !== 200) return null;
		const body: unknown = await res.json();
		return isVaultFacts(body) ? body : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
