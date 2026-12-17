// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { createHash } from "node:crypto";
import type { TrustReceipt } from "usertrust";
import { InsufficientBalanceError } from "usertrust";
import type {
	AbortOutcome,
	Authorization,
	AuthorizeParams,
	EnvelopeStatus,
	Governor,
	ReleaseOutcome,
	SettleParams,
	UnheldSettlementOutcome,
	UnheldSettlementParams,
} from "usertrust/headless";
import type { PolicyDecider } from "./composite.js";
import { CompositeEvaluator } from "./composite.js";

/**
 * Test and demo helper, not for production use. An in-memory Governor with real
 * two-phase semantics (hold/settle/void against a budget) and no TigerBeetle and no
 * disk. In production, use `createGovernor()` from `usertrust/headless`.
 * Cost model: 1 token = 1 usertoken.
 */
export function createMockGovernor(opts: { budget?: number } = {}): { governor: Governor } {
	let budget = opts.budget ?? 10_000;
	let seq = 0;
	const holds = new Map<string, Authorization>();

	const governor: Governor = {
		async authorize(params: AuthorizeParams): Promise<Authorization> {
			const estimatedCost = (params.estimatedInputTokens ?? 100) + (params.maxOutputTokens ?? 4096);
			if (estimatedCost > budget) {
				throw new InsufficientBalanceError("mock", estimatedCost, budget);
			}
			seq += 1;
			const auth: Authorization = {
				transferId: `tx_mock_${seq}`,
				estimatedCost,
				model: params.model,
				createdAt: Date.now(),
			};
			budget -= estimatedCost;
			holds.set(auth.transferId, auth);
			return auth;
		},
		async settle(auth: Authorization, params?: SettleParams): Promise<TrustReceipt> {
			holds.delete(auth.transferId);
			// ALL FOUR disjoint tiers (spec D4 row 7 / review PR-85 P2-6). The mock's
			// cost model is "1 token = 1 usertoken", and since the ACS token counters
			// went four-tier, `CompositeEvaluator.budgetsEnvelope().token_count` sums
			// all four. Charging input+output only made the demo's receipt disagree
			// with the demo's own envelope, and sent a cache-only settle (both of
			// those zero) down the `actual > 0` fallback to bill the entire hold.
			const actual =
				(params?.inputTokens ?? 0) +
				(params?.outputTokens ?? 0) +
				(params?.cacheReadTokens ?? 0) +
				(params?.cacheWriteTokens ?? 0);
			const cost = actual > 0 ? actual : auth.estimatedCost;
			budget += auth.estimatedCost - cost;
			return {
				transferId: auth.transferId,
				cost,
				budgetRemaining: budget,
				auditHash: createHash("sha256").update(auth.transferId).digest("hex"),
				chainPath: "mock://chain",
				receiptUrl: null,
				settled: true,
				model: auth.model,
				provider: "mock",
				timestamp: new Date().toISOString(),
			};
		},
		async abort(auth: Authorization): Promise<AbortOutcome> {
			if (!holds.delete(auth.transferId)) return { aborted: false };
			budget += auth.estimatedCost;
			return { aborted: true };
		},
		// The mock has no breaker and no chain, so a release returns the hold exactly as an
		// abort does; the difference between the two lives in the real governor. Each says
		// whether it ended the hold, as the real one does.
		async release(auth: Authorization): Promise<ReleaseOutcome> {
			if (!holds.delete(auth.transferId)) return { released: false };
			budget += auth.estimatedCost;
			return { released: true };
		},
		// The mock has no chain, so an unheld settle has nowhere to be recorded; it answers as the
		// real governor does for a hold it never had.
		async recordUnheldSettlement(params: UnheldSettlementParams): Promise<UnheldSettlementOutcome> {
			if (holds.has(params.transferId)) return { outcome: "held", transferId: params.transferId };
			return { outcome: "unrecoverable", recorded: true };
		},
		async destroy(): Promise<void> {
			for (const auth of holds.values()) {
				budget += auth.estimatedCost;
			}
			holds.clear();
		},
		estimateCost(_model: string, inputTokens: number, outputTokens: number): number {
			return inputTokens + outputTokens;
		},
		estimateInputTokens(messages: unknown[]): number {
			return Math.ceil(JSON.stringify(messages).length / 4);
		},
		budgetRemaining(): number {
			return budget;
		},
		/**
		 * No ledger and no `parentUserId`, so there are no envelopes to report on —
		 * the same empty answer the real governor gives for a dry-run or identity-less
		 * one. Faking scarcity numbers here would put a demo's invented percentages in
		 * front of a model as though they came from TigerBeetle.
		 */
		async budgetContext(): Promise<EnvelopeStatus[]> {
			return [];
		},
		// biome-ignore lint/suspicious/noExplicitAny: mock config, never read by the adapter
		config: {} as any,
	};
	return { governor };
}

/**
 * Test and demo helper, not for production use. Denies actions whose kind is listed and
 * allows everything else.
 */
export function mockPolicyDecider(denyKinds: string[]): PolicyDecider {
	return (action) =>
		denyKinds.includes(action.kind)
			? { decision: "deny", reason: `demo_policy:kind_${action.kind}_denied` }
			: { decision: "allow" };
}

export interface DemoStep {
	label: string;
	decision: string;
	reason?: string | undefined;
	budgetRemaining: number;
}

/**
 * Test and demo helper, not for production use. An infrastructure-free demo of the
 * composite contract: allow+settle, a policy deny that provably consumes no reservation,
 * then budget exhaustion.
 */
export async function runDemo(): Promise<DemoStep[]> {
	const { governor } = createMockGovernor({ budget: 60 });
	const evaluator = new CompositeEvaluator({
		policy: mockPolicyDecider(["exfiltrate"]),
		governor,
	});
	const transcript: DemoStep[] = [];

	const allowed = await evaluator.evaluate({
		kind: "tool_call",
		model: "mock-1",
		estimatedInputTokens: 20,
		maxOutputTokens: 20,
	});
	await evaluator.settle(allowed, { inputTokens: 20, outputTokens: 10 });
	transcript.push({
		label: "governed tool call settles at actual usage",
		decision: allowed.verdict.decision,
		budgetRemaining: governor.budgetRemaining(),
	});

	const denied = await evaluator.evaluate({
		kind: "exfiltrate",
		model: "mock-1",
		estimatedInputTokens: 5,
		maxOutputTokens: 5,
	});
	transcript.push({
		label: "policy deny consumes no reservation",
		decision: denied.verdict.decision,
		reason: denied.verdict.reason,
		budgetRemaining: governor.budgetRemaining(),
	});

	const broke = await evaluator.evaluate({
		kind: "tool_call",
		model: "mock-1",
		estimatedInputTokens: 500,
		maxOutputTokens: 500,
	});
	transcript.push({
		label: "reservation failure denies with ACS budget reason",
		decision: broke.verdict.decision,
		reason: broke.verdict.reason,
		budgetRemaining: governor.budgetRemaining(),
	});

	return transcript;
}
