// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Flatten persisted audit events into the stable row shape the table and
 * dashboard consume. The `data` payload is schemaless — every per-kind
 * extraction lives HERE, defensively, and nowhere else.
 */

import type { ChainIntegrity, PersistedAuditEvent } from "usertrust";
import type { TransferStatus } from "usertrust-verify";

export type RowIntegrity = "verified" | "after-break";

/** A record's token counts, one per pricing tier, under core's names. */
export interface TierCounts {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

/** The rate applied to each tier, in usertokens per 1,000 tokens, under core's names. */
export interface TierRates {
	inputPer1k: number;
	outputPer1k: number;
	cacheReadPer1k: number;
	cacheWritePer1k: number;
}

export interface LedgerRow {
	seq: number | null;
	/**
	 * The event's position: its index in the ordered list the chain is verified over (the one a chain break's index
	 * points into), across the whole vault, not the rows held. An unparseable line takes none; `seq` plays no part.
	 */
	pos: number;
	id: string;
	ts: string;
	kind: string;
	actor: string;
	source?: string;
	model?: string;
	provider?: string;
	/** The provider the record itself names (`data.provider`), when it carries one: what `providerOf` trusts first. */
	providerRecorded?: string;
	costUt?: number;
	costUsd?: number;
	settled?: boolean;
	error?: string;
	transferId?: string;
	usageSource?: "provider" | "estimated";
	/** The job the record belongs to, when it carries one. */
	job?: string;
	/**
	 * What KIND of work the job was, as DECLARED when it was authorized (see `JOB_TYPE_CAVEAT`). One of
	 * `JOB_TYPES`, or `UNRECOGNIZED` for a value outside that list. Absent on a record that carries none.
	 */
	jobType?: string;
	/** Who declared the type: one of `TYPE_SOURCES`, or `UNRECOGNIZED`. Absent when the record carries none. */
	typeSource?: string;
	/**
	 * The row's status, set by the SERVER from its transfer's verdict (`transferVerdict` in usertrust-verify, the one
	 * classification `usertrust-verify --tx` prints). Absent only on a row built without one; `statusOf` then falls
	 * back to the kind's class.
	 */
	status?: RowStatus;
	/**
	 * What the charge was priced from, as the record carries it: each key is present only when the record holds a
	 * usable number for it. A count the record does not carry is ABSENT, never 0; a recorded 0 is kept.
	 */
	usage?: Partial<TierCounts>;
	/** The rate applied to each tier, on the same rule as `usage`. */
	appliedRates?: Partial<TierRates>;
	/**
	 * The share of `usage.cacheWriteTokens` written with a 1-hour lifetime, and the rate it was priced at. The rest
	 * of the write count is priced at `appliedRates.cacheWritePer1k`. Present whenever the record carries one, and
	 * absent only when it carries none. Each field is present only when the record holds a usable number for it, so
	 * a share recorded without a usable count or rate is on the row with that field missing (at worst as `{}`):
	 * the write then cannot be priced, and is never taken for a plain 5-minute write.
	 */
	cacheWrite1h?: { tokens?: number; ratePer1k?: number };
	/**
	 * The provider tool fees in the cost, as the record carries them: for each, the tool, how many uses were charged,
	 * the usertoken rate per 1,000 uses and where the count came from. Present whenever the record carries the field,
	 * and absent only when it carries none, on the rule of `cacheWrite1h`: each member is present only when the record
	 * holds a usable value for it, so a fee that cannot be read is on the row with members missing (at worst one `{}`)
	 * and the cost then cannot be added up. A tool or a count source this page does not know is left out, never kept
	 * as text.
	 */
	toolFees?: ToolFeeRow[];
	/** The version of the pricing table the applied rates came from. */
	pricingTableVersion?: string;
	/**
	 * The arithmetic the cost was added up with, as the record names it: `exact-ceil-1` (the true ceiling of the true
	 * sum), `exact-ceil-1+tool-fees` (the same, with each of `toolFees` as one more term of the sum) or `float-ceil-0`
	 * (the float fold every record written before exact charges used). Absent means the record names none, which is
	 * the float fold.
	 */
	chargeFormula?: string;
	hash: string;
	previousHash: string;
	integrity: RowIntegrity;
}

/**
 * The closed list of job types core accepts (`JOB_TYPES`) and of who may declare one (`TYPE_SOURCES`). Mirrored here
 * because the browser bundle cannot import core at runtime; `tests/job-type.test.ts` fails when either list drifts.
 */
export const JOB_TYPES = [
	"feature",
	"bugfix",
	"review",
	"test",
	"docs",
	"ops",
	"research",
	"other",
] as const;
export const TYPE_SOURCES = ["explicit", "agent"] as const;

/** A record with no job type: written before typed jobs, or by a caller that declared none. */
export const UNTYPED = "untyped";
/** A job type or source outside the closed lists: shown as found, never dropped, never counted as a listed type. */
export const UNRECOGNIZED = "unrecognized";

/**
 * Wherever a job-type total or a job type is shown, it carries this: a type is what the caller DECLARED when it
 * authorized the job. usertrust cannot tell a person from an agent, and an agent-declared type can be wrong or chosen
 * by a prompt. It selects no account, enters no policy and prices nothing.
 */
export const JOB_TYPE_CAVEAT = "declared by the caller, not checked";

/** The row's job type bucket: its declared type, or `untyped`. */
export function jobTypeOf(row: Pick<LedgerRow, "jobType">): string {
	return row.jobType ?? UNTYPED;
}

/** Who declared the row's type: `explicit`, `agent`, `unrecognized`, or `untyped` for a record with no type. */
export function typeSourceOf(row: Pick<LedgerRow, "jobType" | "typeSource">): string {
	return row.typeSource ?? (row.jobType === undefined ? UNTYPED : "not stated");
}

function closed(value: unknown, list: readonly string[]): string | undefined {
	const v = str(value);
	if (v === undefined) return undefined;
	return list.includes(v) ? v : UNRECOGNIZED;
}

/** Core's fixed rate (`ledger/pricing.ts`): 1 usertoken is $0.0001. */
export const UT_TO_USD = 0.0001;

/** Mirrors packages/verify/src/receipt.ts (verify stays zero-dep). */
export function detectProvider(model: string): string {
	if (model.startsWith("claude")) return "anthropic";
	if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3")) return "openai";
	if (model.startsWith("gemini")) return "google";
	if (model.startsWith("command")) return "cohere";
	if (model.startsWith("mistral") || model.startsWith("mixtral")) return "mistral";
	if (model.startsWith("grok")) return "xai";
	return "unknown";
}

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}
function num(v: unknown): number | undefined {
	return typeof v === "number" ? v : undefined;
}
/** One entry of `LedgerRow.toolFees`. */
export interface ToolFeeRow {
	tool?: "web_search";
	count?: number;
	ratePer1k?: number;
	source?: "provider" | "counted";
}

/** More fee entries than any record carries: a longer list is one fee that cannot be read, never read entry by entry. */
const MAX_TOOL_FEES = 8;

/** A record's `toolFees` as a row carries it (see `LedgerRow.toolFees`): a value that is no usable list is `[{}]`. */
function toolFeesOf(value: unknown): ToolFeeRow[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOL_FEES) return [{}];
	return value.map((entry: unknown) => {
		const fee: ToolFeeRow = {
			...amounts(entry, ["count"], true),
			...amounts(entry, ["ratePer1k"], false),
		};
		if (typeof entry !== "object" || entry === null) return fee;
		const { tool, source } = entry as Record<string, unknown>;
		if (tool === "web_search") fee.tool = tool;
		if (source === "provider" || source === "counted") fee.source = source;
		return fee;
	});
}

function bool(v: unknown): boolean | undefined {
	return typeof v === "boolean" ? v : undefined;
}

/**
 * A recorded amount: a finite number >= 0, and a whole one where it counts tokens. Anything else is not an amount,
 * and its reader leaves the field out: nothing is ever filled in as 0.
 */
export function amountOf(value: unknown, whole: boolean): number | undefined {
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		(!whole || Number.isInteger(value))
		? value
		: undefined;
}

const COUNT_KEYS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
] as const satisfies readonly (keyof TierCounts)[];
const RATE_KEYS = [
	"inputPer1k",
	"outputPer1k",
	"cacheReadPer1k",
	"cacheWritePer1k",
] as const satisfies readonly (keyof TierRates)[];

/** The named keys of a recorded block that hold an amount, or nothing when the block holds none. */
function amounts<K extends string>(
	block: unknown,
	keys: readonly K[],
	whole: boolean,
): Partial<Record<K, number>> | undefined {
	if (typeof block !== "object" || block === null) return undefined;
	const kept: Partial<Record<K, number>> = {};
	for (const key of keys) {
		const amount = amountOf((block as Record<string, unknown>)[key], whole);
		if (amount !== undefined) kept[key] = amount;
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * The fields of a record a breakdown key reads and its spend rule counts. Both `toLedgerRows` and the server's
 * whole-vault totals derive them HERE, so a record has one set of key fields whichever way it is read. A field the
 * record does not carry is ABSENT, not present as `undefined` (`exactOptionalPropertyTypes` makes the two differ).
 */
export type SpendFacts = Pick<
	LedgerRow,
	"ts" | "kind" | "actor" | "model" | "provider" | "providerRecorded" | "jobType" | "costUt"
>;

export function spendFactsOf(e: PersistedAuditEvent): SpendFacts {
	const facts: SpendFacts = { ts: e.timestamp, kind: e.kind, actor: e.actor };
	const model = str(e.data.model);
	if (model !== undefined) {
		facts.model = model;
		facts.provider = detectProvider(model);
	}
	const costUt = num(e.data.cost);
	if (costUt !== undefined) facts.costUt = costUt;
	const providerRecorded = str(e.data.provider);
	if (providerRecorded !== undefined) facts.providerRecorded = providerRecorded;
	const jobType = closed(e.data.jobType, JOB_TYPES);
	if (jobType !== undefined) facts.jobType = jobType;
	return facts;
}

/**
 * `verdictOf` gives an event's TRANSFER verdict (the server builds it over every event of the transfer, with
 * usertrust-verify's `transferVerdict`). Without it, a row whose kind carries a transfer's outcome is "unknown":
 * this module never guesses an outcome from one row's fields. `firstPos` is the position of `events[0]` (`pos`), which
 * only the caller knows: the rows held can start anywhere in the vault, so it has no default.
 */
export function toLedgerRows(
	events: PersistedAuditEvent[],
	integrity: ChainIntegrity,
	verdictOf: ((e: PersistedAuditEvent) => TransferStatus | undefined) | undefined,
	firstPos: number,
): LedgerRow[] {
	return events.map((e, i) => {
		const facts = spendFactsOf(e);
		const usageSource =
			e.data.usageSource === "provider" || e.data.usageSource === "estimated"
				? e.data.usageSource
				: undefined;
		const row: LedgerRow = {
			seq: typeof e.sequence === "number" ? e.sequence : null,
			pos: firstPos + i,
			id: e.id,
			ts: facts.ts,
			kind: facts.kind,
			actor: facts.actor,
			hash: e.hash,
			previousHash: e.previousHash,
			integrity:
				integrity.breakIndex !== null && i >= integrity.breakIndex ? "after-break" : "verified",
		};
		const source = str(e.data.source);
		if (source !== undefined) row.source = source;
		if (facts.model !== undefined) row.model = facts.model;
		if (facts.provider !== undefined) row.provider = facts.provider;
		if (facts.costUt !== undefined) {
			row.costUt = facts.costUt;
			row.costUsd = facts.costUt * UT_TO_USD;
		}
		if (facts.providerRecorded !== undefined) row.providerRecorded = facts.providerRecorded;
		const settled = bool(e.data.settled);
		if (settled !== undefined) row.settled = settled;
		const error = str(e.data.error);
		if (error !== undefined) row.error = error;
		const transferId = str(e.data.transferId);
		if (transferId !== undefined) row.transferId = transferId;
		if (usageSource !== undefined) row.usageSource = usageSource;
		const job = str(e.data.job);
		if (job !== undefined) row.job = job;
		if (facts.jobType !== undefined) row.jobType = facts.jobType;
		const typeSource = closed(e.data.typeSource, TYPE_SOURCES);
		if (typeSource !== undefined) row.typeSource = typeSource;
		row.status = statusFor(e.kind, e.data, verdictOf?.(e));
		const usage = amounts(e.data.usage, COUNT_KEYS, true);
		if (usage !== undefined) row.usage = usage;
		const appliedRates = amounts(e.data.appliedRates, RATE_KEYS, false);
		if (appliedRates !== undefined) row.appliedRates = appliedRates;
		// Kept whenever the record carries one, usable or not: dropping an unusable one would leave a row that looks
		// like a plain 5-minute write, and a charge that looks complete at the wrong rate. A recorded null is carried
		// too: only a record with no such field has no 1-hour write.
		const write1h = e.data.cacheWrite1h;
		if (write1h !== undefined) {
			row.cacheWrite1h = {
				...amounts(write1h, ["tokens"], true),
				...amounts(write1h, ["ratePer1k"], false),
			};
		}
		// Kept whenever the record carries the field, on the same ground: a fee dropped here would leave a charge that
		// looks complete without it.
		if (e.data.toolFees !== undefined) row.toolFees = toolFeesOf(e.data.toolFees);
		const pricingTableVersion = str(e.data.pricingTableVersion);
		if (pricingTableVersion !== undefined && pricingTableVersion !== "") {
			row.pricingTableVersion = pricingTableVersion;
		}
		// Present when the record names one, whatever it says: `chargeOf` decides what a name it does not know means.
		// A value that is not a string is kept as a name no formula has, so `chargeOf` reads it as unknown: it is never
		// coerced (`String(["exact-ceil-1"])` would read as the exact formula, and `String({toString: 1})` throws).
		// An empty string is a name too (no formula is called ""), so it gets a marker: left empty it would export as an
		// empty CSV cell, the same as a record that names none (which is `float-ceil-0`).
		if (e.data.chargeFormula !== undefined)
			row.chargeFormula =
				typeof e.data.chargeFormula !== "string"
					? "(not a string)"
					: e.data.chargeFormula === ""
						? "(empty)"
						: e.data.chargeFormula.slice(0, 40);
		return row;
	});
}

// ── Status ──

/**
 * A row's status. Every status has a reachable input on today's vaults:
 * - settled, ambiguous, failed, denied, released, unrecoverable: the TRANSFER's verdict (usertrust-verify's
 *   `transferVerdict`), shown on every row that carries the transfer's outcome. `ambiguous` covers the audit-first
 *   path's OPTIMISTIC `settled: true` written before the POST: its later `settlement_ambiguous` downgrades the
 *   transfer, so a per-row reading of `settled` showed it as settled. `unrecoverable` is a money state of its own: the
 *   call ran and was recorded, and was NOT charged.
 * - ungoverned: a call let through `trust({ allowUngoverned })`, unmetered.
 * - info: a record that annotates or detects, and carries no outcome.
 * - unknown: anything else, including a transfer with no terminal yet. There is no "pending": no producer writes a
 *   hold-placed event, so a hold that is genuinely open has no record to show.
 */
export type RowStatus =
	| "settled"
	| "ambiguous"
	| "failed"
	| "denied"
	| "released"
	| "unrecoverable"
	| "ungoverned"
	| "info"
	| "unknown";

export type KindClass = "outcome" | "info" | "ungoverned";

/**
 * Every kind a producer writes to `events.jsonl`, by class. A kind not listed here is "unknown", unless it ends in
 * `_failed` or carries `settled` (the dynamic action kinds, which `governAction` names after the caller's action):
 * those carry a transfer's outcome.
 */
export const KIND_CLASS: Readonly<Record<string, KindClass>> = {
	// A transfer's outcome.
	llm_call: "outcome",
	llm_call_failed: "outcome",
	stream_partial_delivery: "outcome",
	settlement_ambiguous: "outcome",
	settlement_unrecoverable: "outcome",
	policy_denied: "outcome",
	ledger_rejected: "outcome",
	hold_released: "outcome",
	tool_use: "outcome",
	file_access: "outcome",
	shell_command: "outcome",
	api_request: "outcome",
	// Annotations and detections: no outcome of their own.
	settlement_shortfall: "info",
	usage_implausible: "info",
	injection_detected: "info",
	anomaly_detected: "info",
	budget_allocated: "info",
	budget_reclaimed: "info",
	"audit.quarantine.torn_tail": "info",
	credential_added: "info",
	credential_removed: "info",
	credential_rotated: "info",
	credential_access: "info",
	credential_denied: "info",
	// An unmetered call.
	ungoverned_call: "ungoverned",
};

export function kindClass(kind: string, data: Record<string, unknown>): KindClass | "unknown" {
	// OWN properties only: an action kind is the caller's text, and `KIND_CLASS["constructor"]` is a function.
	if (Object.hasOwn(KIND_CLASS, kind)) return KIND_CLASS[kind] as KindClass;
	if (kind.endsWith("_failed") || typeof data.settled === "boolean") return "outcome";
	return "unknown";
}

/** A transfer verdict's row status. A transfer with no terminal yet is unknown, never "pending". */
export const VERDICT_STATUS: Readonly<Record<TransferStatus, RowStatus>> = {
	SETTLED: "settled",
	AMBIGUOUS: "ambiguous",
	FAILED: "failed",
	DENIED: "denied",
	RELEASED: "released",
	UNRECOVERABLE: "unrecoverable",
	PENDING: "unknown",
};

export function statusFor(
	kind: string,
	data: Record<string, unknown>,
	verdict: TransferStatus | undefined,
): RowStatus {
	const cls = kindClass(kind, data);
	if (cls === "outcome") return verdict === undefined ? "unknown" : VERDICT_STATUS[verdict];
	return cls;
}

export function statusOf(row: LedgerRow): RowStatus {
	return row.status ?? statusFor(row.kind, {}, undefined);
}
