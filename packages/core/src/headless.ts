// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * headless.ts — Headless Governance API
 *
 * A two-phase lifecycle API (authorize → settle/abort) for governing
 * LLM calls WITHOUT requiring a provider SDK client instance.
 *
 * This is the integration surface for non-SDK environments like OpenClaw
 * (which uses pi-ai streaming) or any system that makes raw LLM calls.
 *
 * Usage:
 * ```ts
 * import { createGovernor } from "usertrust/headless";
 *
 * const governor = await createGovernor({ dryRun: true, budget: 100_000 });
 *
 * const auth = await governor.authorize({
 *   model: "claude-sonnet-4-6",
 *   estimatedInputTokens: 500,
 *   maxOutputTokens: 4096,
 * });
 *
 * try {
 *   // ... make the LLM call, accumulate usage ...
 *   const receipt = await governor.settle(auth, {
 *     inputTokens: actualInput,
 *     outputTokens: actualOutput,
 *   });
 * } catch (err) {
 *   await governor.abort(auth, err);
 *   throw err;
 * }
 *
 * await governor.destroy();
 * ```
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CreateTransferStatus } from "tigerbeetle-node";
import {
	type AuditWriter,
	openSharedAuditWriter,
	readDurableEventHash,
	releaseAuditWriterForTeardown,
} from "./audit/chain.js";
import {
	appendDenialEvent,
	classifyPolicyDenial,
	type DenialRecord,
	isGovernanceDenial,
	toDenialRuleRefs,
} from "./audit/denial-events.js";
import { writeReceipt } from "./audit/rotation.js";
import { getCurrentCostCenter } from "./budget/attribution.js";
// The money math and the validation doors are IMPORTED from `budget/context.ts`,
// never re-implemented: `budgetContext()` below is a second reader of the same
// ledger balances, and a private clamp/runway copy here would let the pull-side
// report and the standalone `budgetContext` disagree about the same envelope.
import {
	assertDistinctValidCostCenters,
	assertEnvelopeCap,
	type EnvelopeDescriptor,
	type EnvelopeStatus,
	envelopeStatusFrom,
} from "./budget/context.js";
import {
	type EnforcedBudgetRegistration,
	registerEnforcedBudget,
} from "./budget/effective-record.js";
// The cost-center envelope helpers are SHARED with `govern.ts`, not copied from
// it (see the block comment above `ResolvedEnvelope` there). D1's throw, A2's
// pre-gate refusal, A7's unfloored arithmetic and D5's label re-wrap all decide
// whether a spend happens and which wallet it names — a second copy here would be
// a money drift the type checker could never catch. `createTBEngine` below stays
// duplicated because that predates this PR and has its own parity test; nothing
// says the next shared thing has to repeat the mistake.
import {
	asEnvelopeBalanceError,
	envelopeReceiptBudget,
	envelopeTierFields,
	preflightEnvelopeRemaining,
	type ResolvedEnvelope,
	readOwnOptions,
	resolveEnvelope,
	runTeardownSteps,
	snapshotEnvelopeRemaining,
	TRUST_OPTS_KEYS,
	type TrustEngine,
	type TrustOpts,
	trustConfigOverrides,
} from "./govern.js";
import {
	LEDGER_TASK_LIMITS,
	TaskLimitLegError,
	TBTransferError,
	TransferIdRetiredError,
	TrustTBClient,
	XFER_SPEND,
	XFER_TASK_LIMIT_GRANT,
} from "./ledger/client.js";
import { CHARGE_FORMULA } from "./ledger/exact.js";
import { preflightLedger } from "./ledger/preflight.js";
import {
	copyAppliedRates,
	costFromRates,
	estimateCost,
	estimateInputTokens,
	holdCacheWriteRate,
	holdInputRate,
	holdTierRates,
	PRICING_TABLE_VERSION,
	promptTokenCount,
	resolveAppliedRates,
	resolveRates,
	warnCacheRateMigration,
	warnUnknownModel,
} from "./ledger/pricing.js";
import {
	planStatedWebSearch,
	statedWebSearches,
	TOOL_FEES_CHARGE_FORMULA,
	type WebSearchPlan,
	webSearchFees,
	webSearchProviderOf,
	webSearchSettleRate,
	withRefusedToolUse,
} from "./ledger/tool-fees.js";
import {
	implausibleUsageData,
	incompleteReportCost,
	inputOutputUsable,
	MAX_AGGREGATED_RESPONSES,
	materializeMaxima,
	materializeRefused,
	publishableUsageFields,
	sanitizeUsage,
	withSupported1hTier,
} from "./ledger/usage.js";
import { recordPattern } from "./memory/patterns.js";
import { DEFAULT_RULES, mergePolicies } from "./policy/default-rules.js";
import {
	derivePolicyHint,
	evaluatePolicy,
	type GateRule,
	loadPolicies,
	sanitizePolicyContext,
} from "./policy/gate.js";
import { detectPII } from "./policy/pii.js";
import type { ProxyConnection } from "./proxy.js";
import { CircuitBreakerRegistry } from "./resilience/circuit.js";
import {
	DEFAULT_BUDGET,
	DEFAULT_MAX_HOLD_TTL_MS,
	LEDGER_HOLD_TIMEOUT_MS,
	VAULT_DIR,
} from "./shared/constants.js";
import {
	InsufficientBalanceError,
	LedgerUnavailableError,
	PendingEntryNotFoundError,
	PolicyDeniedError,
	SpendLedgerUnreadableError,
	TaskLimitConflictError,
	TaskLimitExceededError,
	UnheldSettlementRateLimitedError,
} from "./shared/errors.js";
import { trustId } from "./shared/ids.js";
import {
	captureJob,
	captureUsageTo,
	type JobCapture,
	type JobType,
	type ReleaseClass,
	releaseClassRefusal,
	type TypeSource,
	usageTimeRefusal,
} from "./shared/job.js";
import {
	capturePrincipal,
	type Principal,
	type PrincipalLedgerTags,
	principalLedgerTags,
} from "./shared/principal.js";
import { mkdirPrivate, PRIVATE_FILE_MODE, securePrivateVault } from "./shared/private-fs.js";
import { isPersistableSpend } from "./shared/spend-guard.js";
import type { EndpointInfo, TrustConfig, TrustReceipt } from "./shared/types.js";
import { TrustConfigSchema } from "./shared/types.js";
import { governorVaultBase } from "./shared/vault-base.js";

// ── Public types ──

// Re-exported so an integration typing a `budgetContext()` call has both shapes at
// the SAME entry point as the `Governor` it calls — `usertrust/headless` is a
// package entry point in its own right, and a plugin should not have to reach into
// the root export for the argument type of a method it can already see here.
export type { EnvelopeDescriptor, EnvelopeStatus } from "./budget/context.js";
// The wire's ISO-8601 UTC rule for `usageFrom`/`usageTo`, shared for the reason above.
// `JOB_TYPES`/`TYPE_SOURCES` are the closed lists `AuthorizeParams.jobType`/`typeSource` accept;
// an integration that offers a choice, or validates one before sending, reads them here.
export {
	JOB_TYPES,
	type JobType,
	jobTypeRefusal,
	RELEASE_CLASSES,
	type ReleaseClass,
	TYPE_SOURCES,
	type TypeSource,
	typeSourceRefusal,
	usageTimeRefusal,
} from "./shared/job.js";
// Same reason for the principal: an integration that passes `principal` to
// `authorize()` gets its type, its field rule and its ledger tags from the entry
// point it already imports — the tags are what a `query_transfers` roll-up filters on.
export type { Principal, PrincipalLedgerTags } from "./shared/principal.js";
export { principalFieldRefusal, principalLedgerTags } from "./shared/principal.js";

/**
 * Options for createGovernor(): TrustOpts plus a governor-wide default
 * endpoint scope (M2 local-model governance).
 *
 * `allowUngoverned` is NOT inherited: it opts SDK methods out of a wrapped
 * client's default-deny boundary, and a governor wraps no client. Passed anyway
 * (from JavaScript, or through a value typed as TrustOpts), createGovernor()
 * refuses it by name.
 *
 * The envelope identity `parentUserId` is INHERITED from TrustOpts — one field
 * and one validation rule across both governors, so a cost center derives the
 * same account whichever one holds the client. Host-owned policy `scope` is
 * inherited the same way — `scopePatterns` match that value, never request
 * content.
 */
export interface GovernorOpts extends Omit<TrustOpts, "allowUngoverned"> {
	/**
	 * Governor-wide default endpoint scope for rate resolution. Applies to every
	 * authorize() call that does not carry its own per-call `endpoint` override
	 * (A3). Omitted → cloud scope (`{ class: "cloud", runtime: "unknown" }`),
	 * which preserves pre-M2 metering exactly.
	 *
	 * SECURITY (A10): endpoint scope is a TRUSTED-OPERATOR decision — never wire
	 * it to end-user/request input. It sits on the same trust boundary as
	 * budget/customRates: whoever sets it already controls billing entirely.
	 */
	endpoint?: Partial<EndpointInfo> | undefined;
	/**
	 * The longest life an authorize may ask its hold for (`AuthorizeParams.holdTtlMs`),
	 * in ms: a request above it is clamped to it. An integer no less than
	 * `LEDGER_HOLD_TIMEOUT_MS` (the life every hold has by default); anything else is a
	 * `RangeError` at creation. Default `DEFAULT_MAX_HOLD_TTL_MS` (one hour). A longer
	 * one keeps a hold whose call never reports back reserved for longer.
	 */
	maxHoldTtlMs?: number | undefined;
	/**
	 * Whether the governor installs its own process-exit safety net: a one-time `beforeExit`,
	 * `SIGTERM` and `SIGINT` listener that calls `destroy()`. Default `true`, so a program that
	 * never calls `destroy()` still voids its pending holds when it is stopped.
	 *
	 * Set it to `false` when the host process owns shutdown and calls `destroy()` itself. Two
	 * owners race: the safety net's `destroy()` starts first, and a host that then calls
	 * `process.exit()` after its own shutdown work can end the process before that teardown
	 * has voided and recorded the pending holds. `usertrust-server` sets it to `false`; its
	 * command line owns the signals.
	 */
	installSignalHandlers?: boolean | undefined;
	/**
	 * How long destroy() waits for terminals still working (settles, and aborts and
	 * releases in flight) before it sweeps. Default 5 000 ms. For tests: ignored outside a
	 * test environment.
	 * @internal
	 */
	_destroyDrainMs?: number;
}

/**
 * The TrustOpts fields createGovernor() does not take, each with the reason its
 * refusal gives. Keyed by exactly the fields GovernorOpts omits, so omitting
 * another one without a reason fails to compile.
 */
const TRUST_ONLY_OPTS: Readonly<Record<Exclude<keyof TrustOpts, keyof GovernorOpts>, string>> = {
	allowUngoverned: "applies to trust()-wrapped clients only",
};

/**
 * Every key `GovernorOpts` declares: `TrustOpts`'s minus the trust()-only ones,
 * plus its own. A `Record` over `keyof GovernorOpts`, so the list and the
 * interface cannot drift.
 */
const { allowUngoverned: _trustOnly, ...GOVERNOR_TRUST_OPTS_KEYS } = TRUST_OPTS_KEYS;
const GOVERNOR_OPTS_KEYS: Readonly<Record<keyof GovernorOpts, true>> = {
	...GOVERNOR_TRUST_OPTS_KEYS,
	maxHoldTtlMs: true,
	installSignalHandlers: true,
	_destroyDrainMs: true,
};

/** Handle returned by authorize(), passed to settle() or abort(). */
export interface Authorization {
	transferId: string;
	estimatedCost: number;
	model: string;
	/** The proxy's transferId when in proxy mode. */
	proxyTransferId?: string | undefined;
	/** @internal Timestamp when authorization was created. */
	createdAt: number;
	/**
	 * @internal Endpoint scope captured at authorize (A3). settle()/abort() use
	 * THIS scope — never a later governor-level value. Always the NORMALIZED
	 * full shape (normalizeEndpoint output), unlike the Partial caller inputs.
	 */
	endpoint?: EndpointInfo | undefined;
	/**
	 * The cost-center this call's PENDING hold debits, captured from the
	 * `withCostCenter` scope that was active when `authorize()` was called. Absent
	 * for an unattributed call, which debits the session holding wallet exactly as
	 * it did before envelopes existed.
	 *
	 * REPORTING ONLY, and the governor does not read it back. Writing to it
	 * re-routes nothing and relabels nothing: the hold is already placed by the time
	 * a caller sees this handle, and `settle()`/`abort()` take the attribution from
	 * the governor's own internal capture keyed by `transferId` — see
	 * {@link AuthorizationCapture}, which is where the resolved envelope lives too.
	 *
	 * A plain string on purpose. The resolved envelope's `accountId` is a bigint,
	 * which `JSON.stringify` cannot serialize, so it is kept OFF this public handle
	 * and only on the internal capture — an attributed handle stays JSON-serializable
	 * for an integration that logs or transports it, exactly like an unattributed one.
	 * `settle()`/`abort()` never need the account from here anyway.
	 */
	costCenter?: string | undefined;
	/**
	 * The job this hold is labelled with, for REPORTING: a copy of the frozen authorize
	 * capture. The property is writable, but assigning to it changes only this handle: the
	 * governor never reads it back, and its records come from its own capture. Absent for an
	 * unlabelled call.
	 */
	job?: string | undefined;
	/**
	 * The job's TYPE and who declared it, for REPORTING: copied from the authorize capture and
	 * never read back by the governor, exactly like `job` (a caller editing the handle changes
	 * no record). A declaration, not evidence. Absent for an untyped call.
	 */
	jobType?: JobType | undefined;
	typeSource?: TypeSource | undefined;
	/**
	 * The ledger's pending timeout this call's hold was reserved with, in ms
	 * (`LEDGER_HOLD_TIMEOUT_MS`): TigerBeetle expires the hold on its own that long
	 * after creating it. Absent when no ledger hold was made (dry run). A DURATION,
	 * never a clock reading, so it means the same wherever the handle is logged or
	 * sent. usertrust-server derives each hold's remaining life from it.
	 */
	holdTimeoutMs?: number | undefined;
}

/**
 * @internal The governor's OWN per-call record, keyed by `transferId` in
 * `activeAuths` — never the caller's `Authorization` object.
 *
 * Everything here is decided at authorize, inside the governor, and is
 * unreachable from caller code afterwards. That is the whole point: an audit
 * record must come from the authorize-time capture, never from caller input
 * (AGENTS.md, Audit), and the caller holds a live reference to the handle for the
 * entire authorize→settle window.
 */
interface AuthorizationCapture {
	readonly proxyTransferId: string | undefined;
	/** The actor read ONCE at authorize; every terminal record names this, never "local". */
	readonly actor: string;
	/** The frozen principal captured at authorize, or `undefined` when none was given. */
	readonly principal: Principal | undefined;
	/**
	 * The frozen job labels captured at authorize (`job`, `jobType`, `typeSource`,
	 * `jobState`, `usageFrom`);
	 * `{}` for an unlabelled call. Every record this hold produces spreads it, so
	 * release and TTL expiry carry the hold's job and usage start too.
	 */
	readonly jobAudit: JobCapture;
	/** The scope's cost center, or `undefined` for an unattributed call. */
	readonly costCenter: string | undefined;
	/**
	 * The frozen envelope the hold debited, or `undefined` when unattributed. Its
	 * `accountId` is a bigint, which is the second reason it lives HERE and never on
	 * the public `Authorization`: keeping it off the handle leaves that handle
	 * JSON-serializable, and the governor never needs the account from
	 * caller-reachable state anyway.
	 *
	 * WHY THE GOVERNOR READS THIS, NEVER THE HANDLE. `trust()` carries attribution by
	 * closure because its terminals are closures; `createGovernor()` has none —
	 * `settle()`/`abort()` are separate calls that routinely run on a different task,
	 * after the `withCostCenter` scope has exited, so there is NO AsyncLocalStorage
	 * context to read at settle time and a `getCurrentCostCenter()` call there would
	 * answer with a later, unrelated call's scope or with nothing at all, silently.
	 * And the handle is the caller's own object: reading an envelope back off it would
	 * let a caller relabel the settle/abort audit record and the receipt's budget
	 * block between the two phases — and, because `snapshotEnvelopeRemaining` reads
	 * whatever account the envelope names, put an arbitrary account's balance on the
	 * receipt. So this immutable capture, keyed by `transferId`, is the single source
	 * of settle-time attribution.
	 */
	readonly envelope: ResolvedEnvelope | undefined;
	/**
	 * Whether this hold moved the SESSION wallet's accounting
	 * (`inFlightHoldTotal`, and `budgetSpent` on settle). False exactly when the
	 * hold debited a cost-center envelope instead. Recorded here rather than
	 * re-derived at settle so the release can never be asymmetric with the
	 * increment — a decrement without its matching increment drives
	 * `inFlightHoldTotal` negative and hands the session more headroom than its
	 * budget.
	 */
	readonly sessionAccounted: boolean;
	/**
	 * The UN-INFLATED metering estimate (plain `inputPer1k`, unmodified rates),
	 * captured at authorize time — never the write-premium-fattened hold
	 * (`Authorization.estimatedCost`). `settle()`'s "no usage reported"
	 * fallback reads THIS, so a call that never reports cache-write tokens is
	 * never charged, audited, or receipted at the cache-write rate. Internal
	 * only, deliberately off the public `Authorization` handle — see the
	 * `meteredEstimate` comment at the authorize-time computation.
	 */
	readonly meteredEstimate: number;
	/**
	 * The prompt length (`promptTokenCount` of the estimated input and cache tiers) that
	 * `meteredEstimate` was priced at. A tiered row (`longPrompt`) that settles on the
	 * estimate publishes the tier THIS selected, so its rates match its cost.
	 */
	readonly meteredEstimatePromptTokens: number;
	/**
	 * What the call's web searches cost (`ledger/tool-fees.ts`), fixed at authorize from the model, the endpoint
	 * and what the caller stated in `AuthorizeParams.webSearch`: the rate a reported search settles at.
	 * `undefined` for a call no search fee applies to (a local endpoint, or a model that is neither Anthropic's nor
	 * OpenAI's own): its settle charges none and records none, whatever count it states.
	 */
	readonly searchPlan: WebSearchPlan | undefined;
}

/** Parameters for authorizing an LLM call. */
export interface AuthorizeParams {
	/** Model identifier (e.g., "claude-sonnet-4-6"). */
	model: string;
	/** Estimated input token count. If omitted, estimated from messages. */
	estimatedInputTokens?: number | undefined;
	/** Max output tokens for cost estimation. Defaults to 4096. */
	maxOutputTokens?: number | undefined;
	/**
	 * Estimated cache-READ prompt tokens, priced at the model's resolved
	 * `cacheReadPer1k` — the same resolution settle uses (an absent rate falls back
	 * to `inputPer1k`, never to free). With the two cache tiers given,
	 * `estimatedInputTokens` should be the FRESH input only. Omitted → 0, which sizes
	 * the hold exactly as before this field existed. A non-negative integer; anything
	 * else is a `TypeError` before any I/O.
	 */
	estimatedCacheReadTokens?: number | undefined;
	/**
	 * Estimated cache-WRITE (creation) prompt tokens, priced at the model's resolved
	 * `cacheWritePer1k`. Same rules as `estimatedCacheReadTokens`.
	 */
	estimatedCacheWriteTokens?: number | undefined;
	/** Messages array for PII detection and input token estimation. */
	messages?: unknown[] | undefined;
	/** Additional parameters for policy evaluation. */
	params?: Record<string, unknown> | undefined;
	/**
	 * Actor identity, recorded as sent on every audit record this call emits —
	 * denials, `llm_call`, the failure and settlement terminals, and the rotated
	 * receipt. Captured at authorize, so settle/abort never re-read it. Defaults to
	 * "local".
	 */
	actor?: string | undefined;
	/**
	 * Who the work is for — agent `id`/`type`, business `unit`, `role` (see
	 * {@link Principal}). Validated and frozen at authorize, before any I/O: an
	 * invalid field throws a `TypeError`. Recorded on the same audit records as
	 * `actor`, and written as `user_data` tags on the call's ledger transfers
	 * (`principalLedgerTags`). Reporting only: it never selects the account that
	 * pays and never enters the policy gate — that is `withCostCenter`'s job.
	 */
	principal?: Principal | undefined;
	/**
	 * Which job the work is for (see `shared/job.ts`). A label, never a payer: it
	 * selects no account, enters no policy context and prices nothing. Validated by
	 * the principal's field rule and captured once, before any I/O.
	 */
	job?: string | undefined;
	/**
	 * Which KIND of work the job was (`JOB_TYPES`), and who declared it (`TYPE_SOURCES`).
	 * Same standing as `job`: a label, never a payer, validated and captured once, before
	 * any I/O. A type needs a `job` (a type labels a job); `typeSource` needs a `jobType`;
	 * `jobState: "invalid"` excludes both. A violation is a `TypeError`. A SETTLE carries
	 * neither: the type is fixed by this capture, and no later params can relabel the hold.
	 */
	jobType?: JobType | undefined;
	typeSource?: TypeSource | undefined;
	/** `"invalid"` when the caller's job state could not be trusted; exclusive with `job`. */
	jobState?: "invalid" | undefined;
	/** When the usage this hold covers began (ISO-8601 UTC); inherited by release and expiry records. */
	usageFrom?: string | undefined;
	/**
	 * How long the hold should live, in ms: a call expected to run longer than the default
	 * (`LEDGER_HOLD_TIMEOUT_MS`, five minutes) asks for its hold to outlive it, so its budget
	 * stays reserved until it settles. It is the ledger's own pending timeout (TigerBeetle's
	 * per-transfer `timeout`), clamped to [`LEDGER_HOLD_TIMEOUT_MS`, the governor's
	 * `maxHoldTtlMs`] and rounded up to whole seconds; the handle's `holdTimeoutMs` says what
	 * was used. Omitted → the default. A positive integer; anything else is a `TypeError`
	 * before any I/O.
	 */
	holdTtlMs?: number | undefined;
	/**
	 * The request declares a provider web search tool. The hold then reserves the fee for its searches, on top of
	 * the tokens: `maxSearches` (the request's own cap: Anthropic's `max_uses`, OpenAI's `max_tool_calls`) times the
	 * rate, or a flat 1,000 usertokens ($0.10) when it states no cap that can be used (a whole number of at least
	 * 1). `tool` is OpenAI's tool type, which sets the rate; left out, an OpenAI call is held and settled at the
	 * dearer of the two. Anthropic has one tool and one rate. Omitted: the hold is what it was, and a search the
	 * settle reports is still charged, from a hold that reserved nothing for it.
	 *
	 * The fee follows the model's maker, read from the model id (a `claude-` id, or one of OpenAI's own), and
	 * applies at a cloud endpoint only: for any other call this field reserves nothing. Read once, at authorize.
	 * Nothing in it is refused.
	 */
	webSearch?:
		| {
				tool?: "web_search" | "web_search_preview" | undefined;
				maxSearches?: number | undefined;
		  }
		| undefined;
	/**
	 * Per-call endpoint scope override — wins over the governor-wide default
	 * (A3). The effective scope is captured on the Authorization and governs
	 * settle()/abort() and the receipt's endpoint/meter fields.
	 *
	 * SECURITY (A10): trusted-operator input only — never derive from
	 * end-user/request data. Partial: omitted fields normalize (class →
	 * "cloud", runtime → "unknown") — fail-expensive.
	 */
	endpoint?: Partial<EndpointInfo> | undefined;
}

/**
 * Parameters for settling an authorized call.
 *
 * The four token fields are the DISJOINT tiers of spec D2: `inputTokens` is
 * FRESH input only, with cached reads and cache writes reported separately.
 * Callers that normalize their own provider usage (openclaw does) must not
 * leave cache tokens inside `inputTokens` — they would then price at
 * `inputPer1k` instead of the cache rates, which overstates reads by ~10x.
 *
 * Supplying `inputTokens` AND `outputTokens` as usable counts makes the report
 * COMPLETE: the cost is metered from the counts supplied, and an omitted cache
 * tier is 0. Anything less (one of them omitted or unusable, cache tiers alone,
 * or nothing) costs max(the pre-call metering estimate, the usable counts),
 * is labelled `"estimated"`, and publishes no `usage`. Report an explicit 0 for
 * a count that is genuinely zero.
 */
export interface SettleParams {
	/**
	 * Actual FRESH input tokens consumed (cache tiers excluded). With `outputTokens`, what
	 * makes a report COMPLETE: only a settle that reports both as usable counts (an explicit
	 * 0 counts) is priced from its counts. One that reports only some of input and output, or
	 * cache tiers alone, costs max(the metered pre-call estimate, its usable counts), is
	 * labelled `"estimated"`, and publishes no `usage`. Report an explicit 0 for a count that is
	 * genuinely zero.
	 */
	inputTokens?: number | undefined;
	/** Actual output tokens consumed, including provider-billed thinking tokens. See `inputTokens`. */
	outputTokens?: number | undefined;
	/**
	 * Cache-hit prompt tokens (D5). Priced at the model's resolved
	 * `cacheReadPer1k`; when the model publishes none, at `inputPer1k` (D1 —
	 * absence is never free).
	 */
	cacheReadTokens?: number | undefined;
	/** Cache-creation prompt tokens (D5). Priced at the resolved `cacheWritePer1k`. */
	cacheWriteTokens?: number | undefined;
	/**
	 * The 1-HOUR share of `cacheWriteTokens` (Anthropic's `ephemeral_1h` TTL). A SUBSET
	 * of the write total, never added to it: `cacheWriteTokens` stays the TOTAL written
	 * and this says how much of it was the 1-hour kind, priced at the resolved
	 * `cacheWrite1hPer1k` (the 5-minute remainder at `cacheWritePer1k`). Clamped to the
	 * write total. Sent ALONE (no write total, no other count) it is not usage: the settle
	 * meters at the pre-call estimate like any settle with no counts. Omitted → 0, so an old
	 * client's settle is metered exactly as before.
	 */
	cacheWrite1hTokens?: number | undefined;
	/**
	 * How many provider responses these counts SUM (default 1). The plausibility ceiling
	 * (`MAX_PLAUSIBLE_TOKENS_PER_TIER`) holds per response, so a caller that settles a window of responses
	 * as one aggregate says so and the per-tier bound scales with it (capped at `MAX_AGGREGATED_RESPONSES`).
	 */
	responses?: number | undefined;
	/**
	 * With `responses`: the LARGEST single-response count per tier among the responses these counts sum. The server holds
	 * each to the unscaled ceiling, so one absurd response cannot hide inside a large window. Omitted: the aggregate
	 * check alone.
	 */
	maxima?:
		| {
				inputTokens?: number | undefined;
				outputTokens?: number | undefined;
				cacheReadTokens?: number | undefined;
				cacheWriteTokens?: number | undefined;
				cacheWrite1hTokens?: number | undefined;
		  }
		| undefined;
	/**
	 * Tiers the caller REFUSED to state as a count (a figure that was invalid, or above its own per-response ceiling),
	 * as a FLAG per tier (the value is the raw figure when representable). Counts above stay arithmetic-safe; any flagged
	 * tier makes the settle charge the estimate and record the anomaly.
	 */
	refused?:
		| {
				inputTokens?: number | undefined;
				outputTokens?: number | undefined;
				cacheReadTokens?: number | undefined;
				cacheWriteTokens?: number | undefined;
				cacheWrite1hTokens?: number | undefined;
		  }
		| undefined;
	/**
	 * The billable web searches the provider reports for the call: Anthropic's
	 * `usage.server_tool_use.web_search_requests`, or the `tool_usage.web_search.num_requests` of OpenAI's Responses
	 * API. A provider's count in a stream is a running total: state the LAST (largest) one, never a sum. Each search
	 * is charged the provider's fee as one more term of the call's cost, and the receipt lists it in `toolFees`.
	 *
	 * Charged only when a complete report (`inputTokens` and `outputTokens`) prices the call, at a cloud endpoint,
	 * for a model that is Anthropic's or OpenAI's own. A count that is not a whole number from 0 to 10,000, or to
	 * 10,000 x `responses` when the settle sums several, charges no fee and is recorded on a `usage_implausible`
	 * event; it never throws, and the tokens are priced as usual.
	 * Omitted: no fee, and the record is what it was. Do not state the searches of OpenAI's Chat Completions search
	 * models here: OpenAI publishes no per-search fee for them.
	 */
	webSearches?: number | undefined;
	/**
	 * Where `webSearches` came from: `"provider"` (the default) is the provider's own count; `"counted"` says the
	 * caller counted the response's completed search items because the provider reported none. Recorded with the fee.
	 */
	webSearchSource?: "provider" | "counted" | undefined;
	/**
	 * The OpenAI web search tool the response itself lists among its `tools` (a Response repeats the tools it ran
	 * with, a stored prompt's included): `"web_search"` or `"web_search_preview"`, the preview one when it lists
	 * both. It sets the rate of `webSearches` only for a call whose `authorize()` named no `webSearch.tool`: a tool
	 * named there wins. With neither, the searches are charged at the dearest rate for the model. Any other value
	 * is ignored. Anthropic has one tool and one rate, so it changes nothing there.
	 */
	webSearchTool?: "web_search" | "web_search_preview" | undefined;
	/** Number of streaming chunks delivered (for streaming calls). */
	chunksDelivered?: number | undefined;
	/**
	 * Whether usage came from the provider or the caller's estimate.
	 *
	 * Headless trusts this label — it is an operator boundary, and the caller is
	 * the only party that knows where its counts came from (D5). What is NOT
	 * trusted is a count: a `"provider"` label over an incomplete report (an
	 * `inputTokens` or `outputTokens` absent, non-finite, negative or non-numeric)
	 * still yields `usageSource: "estimated"` and NO `usage` record, because a
	 * published four-tier record containing a fabricated zero is the one thing D5
	 * forbids outright.
	 */
	usageSource?: "provider" | "estimated" | undefined;
	/**
	 * Wall-clock compute duration in milliseconds (local runtimes report it,
	 * e.g. Ollama eval_duration). Flows to receipt.meter.computeMs. Non-finite
	 * or negative values are dropped (A6: the field is then omitted entirely).
	 */
	computeMs?: number | undefined;
	/**
	 * When the usage this settle covers ended (ISO-8601 UTC), recorded verbatim on the
	 * settle's records. Not a pricing input. The job and the usage START are NOT settle
	 * fields: both are the authorize capture's.
	 */
	usageTo?: string | undefined;
}

/** Headless governance engine for non-SDK integrations. */
export interface Governor {
	/**
	 * Phase 1: Authorize an LLM call.
	 * Checks budget, evaluates policy, creates PENDING hold.
	 * Returns an Authorization handle for settle() or abort().
	 *
	 * Call it INSIDE a `withCostCenter(cc, fn)` scope to charge the call to that
	 * cost-center envelope: the hold debits the `(parentUserId, cc)` wallet, the
	 * policy gate is evaluated against THAT envelope's live balance, and the
	 * attribution is captured on the returned handle. Attribution is read here and
	 * only here — see {@link AuthorizationCapture}.
	 */
	authorize(params: AuthorizeParams): Promise<Authorization>;

	/**
	 * Phase 2a: Settle a successful call.
	 * POSTs the pending hold, writes audit event, returns receipt.
	 *
	 * Safe to call from anywhere, including a different task with no
	 * `withCostCenter` scope active: attribution comes from the handle, never from
	 * the ambient scope at settle time.
	 */
	settle(auth: Authorization, params?: SettleParams): Promise<TrustReceipt>;

	/**
	 * Phase 2b: Abort a failed call.
	 * VOIDs the pending hold, writes failure audit.
	 *
	 * Attribution comes from the handle here too — see settle().
	 *
	 * Answers `{ aborted: true }` only when THIS call ended the hold, and
	 * `{ aborted: false }` when the governor no longer held it (a settle owns it, or it
	 * was already settled, aborted or released) or `destroy()` has taken the remaining
	 * holds (it ends them itself), as `release()` does. A void
	 * the ledger refused still ends the hold here and is named in `voidError`, a fixed
	 * code, never the error's text.
	 */
	abort(auth: Authorization, error?: unknown): Promise<AbortOutcome>;

	/**
	 * Phase 2c: Give back a hold that did not fail: a reservation the caller no longer
	 * needs, or one an integration ends itself (an expired hold, a shutdown). VOIDs the
	 * pending hold and writes a neutral `hold_released` record. It is NOT a
	 * circuit-breaker failure, and not a success either: give-backs can neither open the
	 * breaker nor close one that real failures opened. `abort()` keeps its meaning, a
	 * call that failed.
	 *
	 * Answers `{ released: true }` only when THIS call ended the hold, and
	 * `{ released: false }` when the governor no longer held it (its settle is mid-POST,
	 * or it was already settled, aborted or released) or `destroy()` has taken the
	 * remaining holds (it ends them itself). A void the ledger
	 * refused still ends the hold here (its accounting is released, and the ledger's
	 * pending timeout returns the funds) and is named in `voidError`: a fixed code for
	 * its cause, never the error's text. A hold the ledger had already expired is
	 * released cleanly.
	 *
	 * `reason` is caller text, recorded through {@link sanitizeReleaseReason}.
	 */
	release(
		auth: Authorization,
		reason?: string,
		opts?: { releaseClass?: ReleaseClass | undefined },
	): Promise<ReleaseOutcome>;

	/**
	 * A settle arrived for a hold this governor no longer has (a TTL sweep released it, the
	 * process restarted, or it was already settled): real provider spend the ledger will
	 * never charge. This makes it a RECORD instead of silence, and nothing else.
	 *
	 * It is a record ONLY. It never reserves, posts, voids or re-opens anything, touches no
	 * budget counter and no hold map, and prices nothing (it has no model or rates to price
	 * with, so the record carries the caller's reported usage, not a cost). The charge, if
	 * the caller wants one, is a fresh `authorize()` and `settle()`.
	 *
	 * `{ outcome: "held" }` when this governor still has the hold: nothing is recorded, settle
	 * that hold. Otherwise it appends `settlement_unrecoverable` and answers
	 * `{ outcome: "unrecoverable", recorded: true }`. An EXACT retry (same id, same usage) of
	 * one of the last {@link UNHELD_RECORD_MEMORY} records answers `recorded: false` with no
	 * second record; past that memory it is recorded again, a duplicate record and never a lost
	 * one. A failed append is thrown, never swallowed: no money is at stake here, so the caller
	 * must learn the spend is not on the chain and retry.
	 */
	recordUnheldSettlement(params: UnheldSettlementParams): Promise<UnheldSettlementOutcome>;

	/**
	 * Graceful shutdown — voids all pending holds, records each one, flushes audit.
	 *
	 * Safe to call more than once, and from more than one place: every call returns the SAME
	 * teardown, so a later caller's promise settles only when the first caller's void and
	 * records have landed (and rejects with what that teardown threw). A caller that must not
	 * exit before the holds are recorded can therefore always await it.
	 */
	destroy(): Promise<void>;

	/**
	 * The pull-side scarcity read across this governor's own envelopes — what an
	 * integration puts in front of the model so it can spend like it knows what
	 * things cost. Batched: exactly ONE ledger round trip for the whole array,
	 * answered in descriptor order.
	 *
	 * REPORTING ONLY (A8). Nothing here gates, delays, or decides a spend, and
	 * the numbers are snapshots that can race a concurrent settlement — the same
	 * observational contract `budget/context.ts` documents at length.
	 *
	 * TWO LAYERS, deliberately not the same layer:
	 *  - Pre-I/O validation THROWS — the `MAX_ENVELOPES` cap, the
	 *    per-descriptor cost-center door and duplicate rejection are caller/config
	 *    bugs, and answering `[]` would hide a misconfiguration forever.
	 *  - Every READ failure is quiet: dryRun, no engine, an engine without
	 *    `lookupBalances`, a rejected lookup, or a governor with no
	 *    `parentUserId` all answer `[]`.
	 *
	 * `envelopes` is CALLER TRUTH for reporting only. There is no cost-center
	 * registry, so `allocated` and the period bounds come from the caller's own
	 * bookkeeping — a descriptor neither creates nor funds an envelope
	 * (`allocateBudget` does).
	 *
	 * @throws Error when `envelopes.length` exceeds the cap, a `costCenter` fails
	 * validation, or two descriptors name the same one — all before any ledger I/O.
	 */
	budgetContext(envelopes: EnvelopeDescriptor[]): Promise<EnvelopeStatus[]>;

	/** Estimate cost in usertokens for a model call. */
	estimateCost(model: string, inputTokens: number, outputTokens: number): number;

	/** Estimate input token count from a messages array. */
	estimateInputTokens(messages: unknown[]): number;

	/** Current budget remaining (budget - spent - in-flight holds). */
	budgetRemaining(): number;

	/** The loaded configuration. */
	readonly config: Readonly<TrustConfig>;
}

/** What `Governor.abort()` did: see there. */
export type AbortOutcome =
	{ readonly aborted: true; readonly voidError?: string } | { readonly aborted: false };

/** What `Governor.release()` did: see there. */
export type ReleaseOutcome =
	{ readonly released: true; readonly voidError?: string } | { readonly released: false };

/** What a settle for a hold this governor no longer has is: see `Governor.recordUnheldSettlement()`. */
export interface UnheldSettlementParams {
	/** The hold's id, as the caller knew it. Recorded only as its SHA-256. */
	transferId: string;
	inputTokens?: number | undefined;
	outputTokens?: number | undefined;
	cacheReadTokens?: number | undefined;
	cacheWriteTokens?: number | undefined;
	cacheWrite1hTokens?: number | undefined;
	/** Tiers the caller refused to state as a count (see `SettleParams.refused`): recorded as flags, never as zero usage. */
	refused?:
		| {
				inputTokens?: number | undefined;
				outputTokens?: number | undefined;
				cacheReadTokens?: number | undefined;
				cacheWriteTokens?: number | undefined;
				cacheWrite1hTokens?: number | undefined;
		  }
		| undefined;
	/**
	 * The web searches the caller reported (see `SettleParams.webSearches`): recorded as stated when it is a count
	 * that can be used, with `webSearchSource` when that is `"counted"`. Never priced: this record carries no cost.
	 */
	webSearches?: number | undefined;
	webSearchSource?: "provider" | "counted" | undefined;
	chunksDelivered?: number | undefined;
	usageSource?: "provider" | "estimated" | undefined;
	computeMs?: number | undefined;
	usageTo?: string | undefined;
	principal?: Principal | undefined;
}

/**
 * What `Governor.recordUnheldSettlement()` did. `held`: this governor still has the hold, so
 * nothing was recorded and the caller should settle it. `unrecoverable`: no hold here; the
 * settle is on the chain (`recorded: true`) or an exact retry of one already there
 * (`recorded: false`).
 */
export type UnheldSettlementOutcome =
	| { readonly outcome: "held"; readonly transferId: string }
	| {
			readonly outcome: "unrecoverable";
			readonly recorded: boolean;
			/** The event IS on the chain, but the writer reported a failure after it (its sidecar write). */
			readonly auditDegraded?: true;
	  };

/** Remembered `settlement_unrecoverable` records, so an exact retry is not recorded twice. */
export const UNHELD_RECORD_MEMORY = 10_000;
/** At most this many NEW records per window per governor; past it `recordUnheldSettlement` throws. */
export const UNHELD_RECORD_BURST = 1_000;
export const UNHELD_RECORD_WINDOW_MS = 60_000;

/** The longest `hold_released` reason the chain records, in characters (code points). */
const RELEASE_REASON_MAX = 200;

/**
 * The reason a `hold_released` record carries. It is caller text (a client's
 * `/v1/release` body, say) and lands on the audit chain, which a verifier later
 * prints at an auditor's terminal. So every control character is stripped (C0, DEL
 * and C1), and only then is it clipped: sanitize first, clip second (AGENTS.md), so a
 * run of controls can neither survive the clip nor eat into the 200 characters a real
 * reason gets. Iterating a string yields code points, so the clip never splits a
 * surrogate pair. Stripped rather than substituted, because this is a stored record,
 * not a terminal render: a `?` would read as part of the reason.
 *
 * Non-string input (an untyped caller) and a reason that strips to nothing both
 * record the default, so the record always says something true.
 *
 * Exported so an integration that echoes the reason elsewhere (usertrust-server's
 * `released` event) sends exactly what the chain recorded, never a second rule.
 */
export function sanitizeReleaseReason(reason: unknown): string {
	if (typeof reason !== "string") return "released";
	let out = "";
	let kept = 0;
	for (const ch of reason) {
		const code = ch.codePointAt(0) as number;
		const safe = code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? "" : ch;
		if (safe === "") continue;
		out += safe;
		kept += 1;
		if (kept === RELEASE_REASON_MAX) break;
	}
	return out === "" ? "released" : out;
}

/**
 * The fixed code a release whose engine void failed records and answers, named by
 * its cause: the ledger's own status name for a transfer it refused,
 * `no_pending_entry` when the engine held no record of the hold, and otherwise
 * `ledger_unavailable` (the ledger could not be asked, say). Never the error's text,
 * which can carry a ledger address or a path.
 */
function releaseVoidError(err: unknown): string {
	if (err instanceof PendingEntryNotFoundError) return "no_pending_entry";
	if (err instanceof TBTransferError) {
		const name = CreateTransferStatus[err.code];
		return typeof name === "string" ? name : "ledger_rejected";
	}
	return "ledger_unavailable";
}

// ── Verify URL base ──

const VERIFY_URL_BASE = "https://verify.usertrust.dev";

// ── M2 endpoint scope helpers ──

/**
 * Normalize a (possibly partial, e.g. untyped-JS-caller) endpoint shape into a
 * full EndpointInfo. Missing class defaults to "cloud" — the fail-EXPENSIVE
 * safe default — and missing runtime to "unknown".
 */
function normalizeEndpoint(endpoint: Partial<EndpointInfo> | undefined): EndpointInfo {
	return {
		class: endpoint?.class ?? "cloud",
		runtime: endpoint?.runtime ?? "unknown",
		...(endpoint?.baseURL !== undefined ? { baseURL: endpoint.baseURL } : {}),
	};
}

// ── Async mutex (same as govern.ts) ──

class AsyncMutex {
	private queue: Promise<void> = Promise.resolve();

	async acquire(): Promise<() => void> {
		let release: (() => void) | undefined;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const prev = this.queue;
		this.queue = next;
		await prev;
		return release as () => void;
	}
}

// ── Budget persistence (same as govern.ts) ──

interface SpendLedger {
	budgetSpent: number;
	updatedAt: string;
}

async function loadSpendLedger(vaultBase: string): Promise<number> {
	const ledgerPath = join(vaultBase, VAULT_DIR, "spend-ledger.json");
	let raw: string;
	try {
		raw = await readFile(ledgerPath, "utf-8");
	} catch (err) {
		// ENOENT is the ONE honest zero: no ledger means nothing has been spent,
		// which is exactly true on a first run. Every OTHER read failure (EACCES,
		// EIO, EISDIR) means a ledger that exists and could not be read, and
		// answering that with zero is not a conservative default — it re-grants the
		// whole budget in-process AND re-seeds the TigerBeetle enforcing wallet with
		// it, because the seed is `max(0, budget - budgetSpent)`. Absent and
		// unreadable are different facts and must not share an answer.
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
		throw new SpendLedgerUnreadableError(
			`${ledgerPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new SpendLedgerUnreadableError(`${ledgerPath}: not valid JSON`);
	}

	if (
		parsed == null ||
		typeof parsed !== "object" ||
		!("budgetSpent" in parsed) ||
		typeof (parsed as SpendLedger).budgetSpent !== "number"
	) {
		throw new SpendLedgerUnreadableError(`${ledgerPath}: no numeric "budgetSpent" field`);
	}

	const value = (parsed as SpendLedger).budgetSpent;
	// A negative or non-finite cumulative spend is not a smaller number than we
	// expected — it is a file we cannot reason about, and rounding it to zero is
	// the same re-grant as an unreadable one.
	if (!Number.isFinite(value) || value < 0) {
		throw new SpendLedgerUnreadableError(`${ledgerPath}: budgetSpent is ${value}`);
	}
	return value;
}

async function persistSpendLedger(vaultBase: string, budgetSpent: number): Promise<void> {
	// Never persist a value that would brick the vault (see `isPersistableSpend`): the counter stays in memory, loudly.
	if (!isPersistableSpend(budgetSpent)) {
		process.stderr.write(
			`[usertrust] refusing to persist session spend ${String(budgetSpent)}: not a representable count; the vault's spend-ledger.json keeps its last value\n`,
		);
		return;
	}
	const dir = join(vaultBase, VAULT_DIR);
	const ledgerPath = join(dir, "spend-ledger.json");
	// Hardening (RECON #4): UNIQUE tmp path per write. A fixed
	// `spend-ledger.json.tmp` lets two concurrent writers clobber each other's
	// staging file, so a half-written record can be renamed into place. A pid +
	// uuid suffix isolates every writer's staging file.
	const tmpPath = join(dir, `spend-ledger.json.${process.pid}.${randomUUID()}.tmp`);
	try {
		// Ensure vault dir exists
		if (!existsSync(dir)) {
			mkdirPrivate(dir);
		}
		// MONOTONIC guard (RECON #4): cumulative spend must never regress on disk.
		// A stale/racing writer carrying a lower budgetSpent must not "un-spend"
		// money that another writer (a concurrent settle, another process, or a
		// prior run) already recorded. Skip the write if the persisted value is
		// already >= ours.
		const existing = await loadSpendLedger(vaultBase);
		if (existing > budgetSpent) {
			return;
		}
		const data: SpendLedger = {
			budgetSpent,
			updatedAt: new Date().toISOString(),
		};
		// Atomic write: write UNIQUE tmp, FSYNC it, then rename over the target.
		// The rename was already atomic, so no ordinary crash or restart could tear
		// the target — but without the fsync, a power loss can make the rename
		// durable while the bytes it points at are not, leaving a zero-length or
		// partially-zeroed ledger. That file then reads as unreadable rather than
		// as a smaller number, which loadSpendLedger now refuses rather than
		// silently treating as zero spend. Durability here is what keeps that
		// refusal rare instead of routine.
		const handle = await open(tmpPath, "w", PRIVATE_FILE_MODE);
		try {
			await handle.writeFile(JSON.stringify(data), "utf-8");
			// FSYNC FAILURE IS NOT WRITE FAILURE. `sync()` is unsupported on some
			// filesystems (EINVAL/ENOTSUP) and can fail transiently on others, and
			// letting it escape sent the whole write into the outer catch — which
			// unlinks the staging file and returns as if the spend had persisted.
			// On a platform without fsync that silently discarded EVERY ledger
			// write, and a first write discarded that way leaves NO ledger at all,
			// which the loader correctly reads as zero and re-grants the whole
			// budget. A durable-but-unsynced ledger is strictly better than none:
			// degrade, record it, and still rename.
			try {
				await handle.sync();
			} catch (syncErr) {
				process.stderr.write(
					`[usertrust] spend ledger not fsynced (${syncErr instanceof Error ? syncErr.message : String(syncErr)}) — the record is written but a power loss may lose it\n`,
				);
			}
		} finally {
			await handle.close();
		}
		await rename(tmpPath, ledgerPath);
		// Fsync the DIRECTORY so the rename itself survives a power loss. Best
		// effort: some platforms and filesystems refuse an O_RDONLY directory
		// fsync, and failing the write over that would be worse than the residual
		// risk it protects against.
		try {
			const dirHandle = await open(dir, "r");
			try {
				await dirHandle.sync();
			} finally {
				await dirHandle.close();
			}
		} catch (dirErr) {
			// DISTINGUISH unsupported from failed. A blanket catch here read EIO,
			// ENOSPC and EACCES as "this platform has no directory fsync" and
			// reported success — so a real durability failure left the rename
			// non-durable in silence, and a crash could restore an older ledger, or
			// none at all on a first write, which reseeds a LARGER budget. Same
			// conflation as the read path this branch exists to fix: "cannot" and
			// "did not" are different facts.
			const code = (dirErr as NodeJS.ErrnoException)?.code;
			const unsupported =
				code === "EINVAL" || code === "ENOTSUP" || code === "EPERM" || code === "EBADF";
			if (!unsupported) {
				process.stderr.write(
					`[usertrust] spend ledger directory not fsynced (${dirErr instanceof Error ? dirErr.message : String(dirErr)}) — the rename may not survive a power loss\n`,
				);
			}
		}
	} catch (err) {
		// Still best-effort — a settled call must not fail over ledger persistence,
		// because the money has already moved. But SILENT is the part that was
		// wrong: cleaning up and returning made a lost cumulative-spend write
		// indistinguishable from a successful one, and the loss is invisible until
		// the next startup seeds a budget that is too large. The operator gets a
		// line on stderr, matching how audit degradation is already surfaced.
		process.stderr.write(
			`[usertrust] spend ledger write FAILED (${err instanceof Error ? err.message : String(err)}) — cumulative spend ${budgetSpent} was not persisted; the next start may under-count prior spend\n`,
		);
		await unlink(tmpPath).catch(() => {});
	}
}

// ── TigerBeetle engine factory (mirrors govern.ts) ──

/** TigerBeetle codes that mean "this debit would exceed the account's credits". */
function isTBInsufficientBalance(err: unknown): boolean {
	if (!(err instanceof TBTransferError)) return false;
	return (
		err.code === CreateTransferStatus.exceeds_credits ||
		err.code === CreateTransferStatus.overflows_debits ||
		err.code === CreateTransferStatus.overflows_debits_pending
	);
}

/** TigerBeetle's answer when the account being debited does not exist at all. */
function isTBDebitAccountNotFound(err: unknown): boolean {
	if (!(err instanceof TBTransferError)) return false;
	return err.code === CreateTransferStatus.debit_account_not_found;
}

/**
 * A linked pair's limit leg was refused: name the TASK, never the payer. A balance refusal
 * (`exceeds_credits` and the overflow codes) is TaskLimitExceededError, with what is left of the
 * task re-read AFTER the refusal: it REPORTS rather than decides (the ledger's atomic refusal is
 * the whole enforcement), and a failed read reports 0. A missing task account is the same state as
 * a spent limit, so it is TaskLimitExceededError with nothing available (the factory re-ensures
 * once before it gets here). Anything else is not the task's answer and is rethrown as it came.
 *
 * Kept identical in govern.ts and headless.ts (engine-factory-parity.test.ts).
 */
async function classifyTaskLegRejection(
	err: unknown,
	task: { taskId: string; limit: number },
	amount: number,
	readAvailable: () => Promise<number>,
): Promise<never> {
	if (err instanceof TaskLimitLegError) {
		if (isTBInsufficientBalance(err)) {
			let available = 0;
			try {
				available = await readAvailable();
			} catch {
				// Reporting only: a failed read must not mask the task's refusal.
			}
			throw new TaskLimitExceededError(task.taskId, task.limit, amount, available);
		}
		if (isTBDebitAccountNotFound(err)) {
			throw new TaskLimitExceededError(task.taskId, task.limit, amount, 0);
		}
	}
	throw err;
}

/**
 * Create a balance-enforcing TrustEngine backed by a real TigerBeetle client.
 *
 * P1-LEDGER-ENFORCE (RECON #3): the holding account is created with
 * `debits_must_not_exceed_credits` and FUNDED with `seedBudget` usertokens, so a
 * pending debit (hold) whose cumulative amount would exceed the remaining budget
 * is REJECTED atomically by TigerBeetle. That rejection is surfaced as an
 * {@link InsufficientBalanceError}, which the governor re-throws as a hard budget
 * DENY (never as a ledger outage).
 *
 * NOTE (cross-domain): RECON #3 designates `createLedgerEngine` /
 * `createFundedBudgetWallet` (LEDGER-owned, in `ledger/engine.ts`) as the eventual
 * home for this factory. Those symbols do not yet exist on disk, so this
 * HEADLESS-local factory implements the same funded-enforcing contract using the
 * existing `TrustTBClient` primitives — identical to the GOVERN-local factory in
 * `govern.ts`. When LEDGER ships `createLedgerEngine`, BOTH `trust()` and
 * `createGovernor()` should switch to it in lockstep.
 *
 * LOCKSTEP: this is a duplicate of `govern.ts`'s factory and every change there
 * belongs here verbatim (AGENTS.md, Known drift). `tests/harden/
 * engine-factory-parity.test.ts` compares the two as source text and fails on a
 * one-sided edit. It stays UNEXPORTED — `usertrust/headless` is a package entry
 * point, so exporting it would ship an engine factory to consumers; the seam
 * tests drive `govern.ts`'s copy by name and this one through `createGovernor()`.
 */
async function createTBEngine(config: TrustConfig, seedBudget: number): Promise<TrustEngine> {
	const tbAddresses = config.tigerbeetle.addresses;
	const tbClusterId = BigInt(config.tigerbeetle.clusterId);

	// No ledger listening: say so in milliseconds, before any native client exists (it would retry forever).
	await preflightLedger(tbAddresses, { clusterId: config.tigerbeetle.clusterId });
	const tbClient = new TrustTBClient({
		addresses: tbAddresses,
		clusterId: tbClusterId,
	});
	// Something listening but not answering as a usertrust ledger: stop at the deadline (this client is closed).
	await tbClient.connectDeadline(config.tigerbeetle.connectTimeoutMs);

	// Treasury (unconstrained) funds a per-session enforcing holding wallet.
	await tbClient.createTreasury();
	const treasury = tbClient.getTreasuryId();

	// Enforcing holding wallet (debits_must_not_exceed_credits), funded with the
	// remaining session budget so cumulative pending debits cannot exceed it.
	// A FRESH account id per session prevents double-funding a deterministic
	// account across restarts (which would inflate the TB-enforced budget).
	const holdingId = await tbClient.createFundedBudgetWallet(seedBudget);

	// Pending transfer mapping (trustId string -> TB id + the reserved amount).
	// heldAmount is what postPendingSpend caps against: TigerBeetle REJECTS a post
	// above the pending amount (exceeds_pending_transfer_amount) — it never caps —
	// so the truncation must happen here, where the reserve is known (spec D1).
	// A hold made inside a task is a linked pair: `limitTbId` is its limit leg, settled and voided
	// with the payer leg as one request.
	const pendingMap = new Map<string, { tbId: bigint; heldAmount: number; limitTbId?: bigint }>();

	// The tasks this engine has ensured, by task key in hex: the limit each was given, and what a
	// re-ensure needs. A hold inside a task is refused unless its task was ensured here first.
	const ensuredTasks = new Map<string, { namespace: string; taskId: string; limit: number }>();

	/**
	 * Give a task its limit on the ledger, or confirm it has it. STRICTLY IN SEQUENCE, each step
	 * awaited before the next is sent: the operator, then the task's account, then the grant. A
	 * grant sent before both accounts exist is refused with `credit_account_not_found` or
	 * `debit_account_not_found`, which RETIRE its id (TigerBeetle answers `id_already_failed` to it
	 * from then on), and the grant's id is derived from the task: that task could never get its
	 * limit. Every id is derived, so a second process, or a restart, replays the same three and
	 * the ledger answers `exists`.
	 */
	async function ensureTask(p: {
		namespace: string;
		taskId: string;
		limit: number;
	}): Promise<{ key: bigint }> {
		const key = TrustTBClient.deriveTaskLimitAccountId(p.namespace, p.taskId);
		const keyHex = key.toString(16).padStart(32, "0");
		const known = ensuredTasks.get(keyHex);
		if (known !== undefined) {
			// Known here: the answer needs no I/O, and another limit is refused as the ledger would.
			if (known.limit !== p.limit) {
				throw new TaskLimitConflictError(p.taskId, p.limit, known.limit);
			}
			return { key };
		}
		const operator = await tbClient.createTaskLimitOperator(p.namespace);
		await tbClient.createTaskLimitAccount(p.namespace, p.taskId);
		const grantId = TrustTBClient.deriveTransferId(keyHex, "limit");
		try {
			await tbClient.immediateTransfer({
				ledger: LEDGER_TASK_LIMITS,
				transferId: grantId,
				debitAccountId: operator,
				creditAccountId: key,
				amount: p.limit,
				code: XFER_TASK_LIMIT_GRANT,
				userData128: key,
			});
		} catch (err) {
			// The grant already exists with another amount: the task has another limit.
			if (
				err instanceof TBTransferError &&
				err.code === CreateTransferStatus.exists_with_different_amount
			) {
				let existing: number | undefined;
				try {
					const stored = await tbClient.lookupTransfer(grantId);
					if (stored !== null) existing = Number(stored.amount);
				} catch {
					// Reporting only: the conflict stands without the figure.
				}
				throw new TaskLimitConflictError(p.taskId, p.limit, existing);
			}
			if (err instanceof TransferIdRetiredError) {
				throw new Error(
					`Task ${p.taskId} cannot be given a limit: its grant was refused once and its id is retired; run the work under a new task id`,
				);
			}
			throw err;
		}
		ensuredTasks.set(keyHex, { namespace: p.namespace, taskId: p.taskId, limit: p.limit });
		return { key };
	}

	/**
	 * Hold `amount` on the payer and on the task's limit as one linked pair. The payer leg is
	 * exactly the hold made outside a task (same account, code, timeout and user data). A limit-leg
	 * refusal is classified as the task's; a payer-leg refusal is rethrown for the caller's own
	 * classification, unchanged. A missing task account under a warm cache (the ledger was reset)
	 * is re-ensured ONCE and the hold tried once more.
	 */
	async function holdTaskPair(
		params: {
			amount: number;
			userData?: PrincipalLedgerTags | undefined;
			timeoutSeconds?: number | undefined;
		},
		debitAccountId: bigint,
		task: { key: bigint; rootKey: bigint; taskId: string; limit: number },
	): Promise<{ payerId: bigint; limitId: bigint }> {
		const keyHex = task.key.toString(16).padStart(32, "0");
		const ensured = ensuredTasks.get(keyHex);
		if (ensured === undefined) {
			throw new Error(
				`A hold inside task ${task.taskId} reached the ledger before the task's limit was set: refused`,
			);
		}
		const submit = () =>
			tbClient.createLinkedPendingPair({
				amount: params.amount,
				timeoutSeconds: params.timeoutSeconds ?? LEDGER_HOLD_TIMEOUT_MS / 1000,
				payer: {
					debitAccountId,
					creditAccountId: treasury,
					code: XFER_SPEND,
					...(params.userData !== undefined
						? {
								userData128: params.userData.userData128,
								userData64: params.userData.userData64,
								userData32: params.userData.userData32,
							}
						: {}),
				},
				limit: {
					debitAccountId: task.key,
					creditAccountId: TrustTBClient.deriveTaskLimitOperatorId(ensured.namespace),
					userData128: task.rootKey,
				},
			});
		const readAvailable = async () => (await tbClient.lookupBalance(task.key)).available;
		try {
			return await submit();
		} catch (err) {
			if (!(err instanceof TaskLimitLegError) || !isTBDebitAccountNotFound(err)) {
				return await classifyTaskLegRejection(err, task, params.amount, readAvailable);
			}
		}
		ensuredTasks.delete(keyHex);
		await ensureTask(ensured);
		try {
			return await submit();
		} catch (err) {
			return await classifyTaskLegRejection(err, task, params.amount, readAvailable);
		}
	}

	return {
		async spendPending(params: {
			transferId: string;
			amount: number;
			debitAccountId?: bigint | undefined;
			userData?: PrincipalLedgerTags | undefined;
			timeoutSeconds?: number | undefined;
			taskLimit?: { key: bigint; rootKey: bigint; taskId: string; limit: number } | undefined;
		}): Promise<{ transferId: string }> {
			// An ATTRIBUTED hold names its own debit account — the cost-center
			// envelope the governor derived at authorize. Unattributed holds keep
			// debiting the session holding wallet, unchanged.
			const debitAccountId = params.debitAccountId ?? holdingId;
			try {
				if (params.taskLimit !== undefined) {
					const ids = await holdTaskPair(params, debitAccountId, params.taskLimit);
					pendingMap.set(params.transferId, {
						tbId: ids.payerId,
						limitTbId: ids.limitId,
						heldAmount: params.amount,
					});
					return { transferId: params.transferId };
				}
				const tbTransferId = await tbClient.createPendingTransfer({
					debitAccountId,
					creditAccountId: treasury,
					amount: params.amount,
					code: XFER_SPEND,
					// Named, not the client's default: the ledger expires the hold at this
					// timeout, and a headless handle publishes it (`holdTimeoutMs`).
					timeoutSeconds: params.timeoutSeconds ?? LEDGER_HOLD_TIMEOUT_MS / 1000,
					// The principal's roll-up tags ride the hold; post/void inherit them.
					...(params.userData !== undefined
						? {
								userData128: params.userData.userData128,
								userData64: params.userData.userData64,
								userData32: params.userData.userData32,
							}
						: {}),
				});
				pendingMap.set(params.transferId, { tbId: tbTransferId, heldAmount: params.amount });
				return { transferId: params.transferId };
			} catch (err) {
				// The task's answer FIRST: a TaskLimitLegError is a TBTransferError, so the payer
				// checks below would otherwise report a task's refusal as the budget's.
				if (err instanceof TaskLimitExceededError || err instanceof TaskLimitLegError) throw err;
				// Over-budget reservation → TB rejects the pending debit. Surface as a
				// budget error so the governor reports a hard DENY, not an outage.
				if (isTBInsufficientBalance(err)) {
					// An ATTRIBUTED hold is rejected by the ENVELOPE's own
					// `debits_must_not_exceed_credits`, so the envelope is the account that
					// has to be named. Reporting `trust:hold` and the session seed names an
					// account the hold never touched and prints an `available` that is
					// routinely GREATER than `required` — a 999-usertoken estimate against a
					// 10-usertoken envelope under a governor seeded at 100000 reads as an SDK
					// bug rather than an exhausted cost center, and names no envelope for the
					// operator to top up.
					// The balance is re-read AFTER the rejection, so it REPORTS rather than
					// decides: TigerBeetle's atomic rejection remains the whole enforcement
					// and no check-then-act enters the money path (budget/allocation.ts does
					// exactly this on its own rejection path). A failed read reports 0 rather
					// than fabricating headroom, and never changes the classification.
					if (params.debitAccountId !== undefined) {
						let available = 0;
						try {
							available = (await tbClient.lookupBalance(params.debitAccountId)).available;
						} catch {
							// Reporting only — a failed read must not mask the budget DENY.
						}
						throw new InsufficientBalanceError(
							`envelope:${params.debitAccountId}`,
							params.amount,
							available,
						);
					}
					// UNATTRIBUTED holds keep today's answer exactly, down to adding no
					// ledger round trip: the seed is a number this factory already holds.
					throw new InsufficientBalanceError("trust:hold", params.amount, seedBudget);
				}
				// A never-allocated envelope has no account at all, and TB answers
				// `debit_account_not_found`. For an ENVELOPE that is a budget answer,
				// not an outage: no account and a zero balance are the same state
				// (budget/allocation.ts reads a missing cost-center account as zero,
				// because never-allocated and fully-reclaimed are indistinguishable).
				// Classifying it as a ledger outage would tell the caller the ledger
				// is down when the truth is "this envelope has no funds" — and would
				// let a retry loop hammer a spend that can never succeed.
				// The envelope is named by its derived account id: the label
				// `parent::costCenter` lives in the governor, never here.
				// UNATTRIBUTED holds keep today's classification exactly. The session
				// wallet is one THIS factory created moments ago, so its absence
				// really is an outage.
				if (params.debitAccountId !== undefined && isTBDebitAccountNotFound(err)) {
					throw new InsufficientBalanceError(`envelope:${params.debitAccountId}`, params.amount, 0);
				}
				throw err;
			}
		},

		/**
		 * Delegate verbatim to the client's batch read. MF1: this four-line
		 * delegation is the whole reason the governor can see an envelope at all.
		 * Implementing it only on mocks — which the first cut of the threading did —
		 * leaves every unit test green while PRODUCTION ships attributed calls with
		 * no envelope-scoped policy numbers and no receipt snapshot: the same
		 * mock-shadows-production shape AGENTS.md records for the dead budget API.
		 * A test drives the preflight through THIS factory for that reason.
		 */
		async lookupBalances(accountIds: bigint[]): Promise<Map<bigint, number>> {
			return await tbClient.lookupBalances(accountIds);
		},

		async ensureTaskLimit(p: {
			namespace: string;
			taskId: string;
			limit: number;
		}): Promise<{ key: bigint }> {
			return await ensureTask(p);
		},

		async lookupTaskLimit(
			key: bigint,
		): Promise<{ limit: number; spent: number; held: number } | undefined> {
			const [account] = await tbClient.lookupAccounts([key]);
			if (account === undefined) return undefined;
			return {
				limit: Number(account.credits_posted),
				spent: Number(account.debits_posted),
				held: Number(account.debits_pending),
			};
		},

		async postPendingSpend(
			transferId: string,
			actualAmount?: number,
			// biome-ignore lint/suspicious/noConfusingVoidType: matches the TrustEngine interface, where `void` is load-bearing (see the declaration in govern.ts).
		): Promise<{ posted: number; shortfall: number } | void> {
			const entry = pendingMap.get(transferId);
			if (entry === undefined) {
				throw new Error(`No pending transfer found for ${transferId}`);
			}
			// Post at most the RESERVED amount; the truncation (shortfall) is
			// returned for the governor to audit. Omitting actualAmount still posts
			// the full pending amount (amount_max), unchanged.
			const posted =
				actualAmount != null ? Math.min(actualAmount, entry.heldAmount) : entry.heldAmount;
			if (entry.limitTbId !== undefined) {
				// Both legs at one CONCRETE amount, never amount_max: the pair's replay check compares
				// the amount it sent with the one stored. The task's leg is capped at the hold like the
				// payer's, so a call that cost more than its hold adds only the hold to the task's spent:
				// the excess is the shortfall the caller records, and the task's spent leaves it out.
				await tbClient.postLinkedPair(entry.tbId, entry.limitTbId, posted);
			} else {
				await tbClient.postTransfer(entry.tbId, actualAmount != null ? posted : undefined);
			}
			pendingMap.delete(transferId);
			return { posted, shortfall: actualAmount != null ? actualAmount - posted : 0 };
		},

		async voidPendingSpend(transferId: string): Promise<void> {
			const entry = pendingMap.get(transferId);
			if (entry === undefined) {
				throw new PendingEntryNotFoundError(transferId);
			}
			try {
				if (entry.limitTbId !== undefined) {
					await tbClient.voidLinkedPair(entry.tbId, entry.limitTbId);
				} else {
					await tbClient.voidTransfer(entry.tbId);
				}
			} catch (err) {
				// The ledger already ended this hold at its pending timeout and returned its
				// funds, which is what the void was for: like `exists`, that outcome stands.
				// Thrown, it left this entry behind, one per expired hold, until destroy().
				const expired =
					err instanceof TBTransferError &&
					err.code === CreateTransferStatus.pending_transfer_expired;
				if (!expired) throw err;
			}
			pendingMap.delete(transferId);
		},

		async voidAllPending(): Promise<void> {
			const entries = [...pendingMap.entries()];
			for (const [trustIdKey, entry] of entries) {
				try {
					if (entry.limitTbId !== undefined) {
						await tbClient.voidLinkedPair(entry.tbId, entry.limitTbId);
					} else {
						await tbClient.voidTransfer(entry.tbId);
					}
				} catch {
					// Best-effort
				}
				pendingMap.delete(trustIdKey);
			}
		},

		destroy(): void {
			tbClient.destroy();
		},

		// What a governor's teardown calls: destroy(), after asking the client whether the
		// cluster evicted it while it was idle (TrustTBClient.close()).
		async close(): Promise<void> {
			await tbClient.close();
		},
	};
}

// ── createGovernor() ──

/**
 * Create a headless governance engine for non-SDK integrations.
 *
 * Unlike `trust()` which wraps a provider SDK client, `createGovernor()`
 * returns a standalone engine with an explicit authorize/settle/abort
 * lifecycle. This is designed for systems like OpenClaw that make raw
 * LLM calls via streaming libraries (pi-ai) rather than SDK clients.
 */
/**
 * An optional per-tier token estimate from `AuthorizeParams`: omitted is 0;
 * otherwise a non-negative safe integer, or a `TypeError` naming the field.
 */
/**
 * The ledger timeout, in ms, of a hold asked to live `requested` ms (`AuthorizeParams.holdTtlMs`):
 * clamped to [`LEDGER_HOLD_TIMEOUT_MS`, `maxMs`], in whole seconds. Absent → the default.
 */
function holdLifeMs(requested: unknown, maxMs: number): number {
	if (requested === undefined) return LEDGER_HOLD_TIMEOUT_MS;
	if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0) {
		throw new TypeError("holdTtlMs must be a positive integer");
	}
	const clamped = Math.min(Math.max(requested, LEDGER_HOLD_TIMEOUT_MS), maxMs);
	return Math.ceil(clamped / 1000) * 1000;
}

function estimateTier(value: unknown, field: string): number {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new TypeError(`${field} must be a non-negative integer`);
	}
	return value;
}

export async function createGovernor(opts?: GovernorOpts): Promise<Governor> {
	// 0. An option this function does not declare is refused by name, before anything
	// is read or created (see readOwnOptions; same rule as trust()). From here on
	// `opts` is the checked copy of the caller's OWN properties.
	opts = readOwnOptions("createGovernor()", opts, GOVERNOR_OPTS_KEYS, TRUST_ONLY_OPTS);

	// 1. Load config
	// Where the kernel resolves it: a `..` base is never folded lexically (see vault-base.ts). Then absolute,
	// so every vault file this client touches is in the vault it was created for, whatever the working
	// directory becomes later (its audit writer is fixed at creation too). With no `..` left, resolve() only
	// prefixes the working directory and drops `.` segments; it has nothing to fold.
	const vaultBase = resolve(governorVaultBase(opts?.vaultBase ?? process.cwd()));
	// The vault is owner-only: an absent one is created here, exclusively, and one an earlier
	// version left group/world-readable is closed; one another user owns is refused (see
	// securePrivateVault). This runs before ANYTHING under the vault is read, the config
	// included: a foreign vault's files are never parsed, and a FIFO planted in one never blocks.
	securePrivateVault(join(vaultBase, VAULT_DIR), { create: true });
	const configPath = opts?.configPath ?? join(vaultBase, VAULT_DIR, "usertrust.config.json");

	let config: TrustConfig;
	if (existsSync(configPath)) {
		const raw: unknown = JSON.parse(await readFile(configPath, "utf-8"));
		config = TrustConfigSchema.parse({
			...(raw as Record<string, unknown>),
			...trustConfigOverrides(opts),
		});
	} else {
		config = TrustConfigSchema.parse({ budget: DEFAULT_BUDGET, ...trustConfigOverrides(opts) });
	}

	const customRates = config.pricing === "custom" ? config.customRates : undefined;
	// D8: one-time migration warning, evaluated at the config-load path.
	warnCacheRateMigration(customRates);
	// M2: governor-wide default endpoint scope; per-call AuthorizeParams.endpoint
	// overrides it (A3). Defaults to cloud — pre-M2 metering exactly.
	const defaultEndpoint = normalizeEndpoint(opts?.endpoint);
	const isDryRun = opts?.dryRun ?? process.env.USERTRUST_DRY_RUN === "true";
	const isTestEnv = process.env.USERTRUST_TEST === "1" || process.env.NODE_ENV === "test";
	const destroyDrainMs = (isTestEnv ? opts?._destroyDrainMs : undefined) ?? 5_000;
	const installSignalHandlers = opts?.installSignalHandlers ?? true;
	if (typeof installSignalHandlers !== "boolean") {
		throw new TypeError("createGovernor(): installSignalHandlers must be true or false");
	}
	const askedMaxHoldTtlMs = opts?.maxHoldTtlMs ?? DEFAULT_MAX_HOLD_TTL_MS;
	// TigerBeetle's `Transfer.timeout` is a u32 count of seconds: a longer ceiling fails at the ledger.
	const ledgerMaxMs = 4_294_967_295_000;
	if (
		!Number.isSafeInteger(askedMaxHoldTtlMs) ||
		askedMaxHoldTtlMs < LEDGER_HOLD_TIMEOUT_MS ||
		askedMaxHoldTtlMs > ledgerMaxMs
	) {
		throw new RangeError(
			`createGovernor(): maxHoldTtlMs must be an integer from ${LEDGER_HOLD_TIMEOUT_MS} to ${ledgerMaxMs}`,
		);
	}
	// In whole seconds, rounded DOWN: the ledger's timeout is in seconds, and a life rounded up to
	// one (`holdLifeMs`) must never exceed the ceiling.
	const maxHoldTtlMs = Math.floor(askedMaxHoldTtlMs / 1000) * 1000;

	// 2. Initialize subsystems
	const vaultPath = vaultBase;
	// This governor's budget on its vault's record (budget/effective-record.ts); set once it has started. Its first
	// successful append means this process holds the vault's writer lock, which is when the record may be replaced.
	let enforcedBudget: EnforcedBudgetRegistration | undefined;
	const audit: AuditWriter =
		(isTestEnv ? opts?._audit : undefined) ??
		openSharedAuditWriter(vaultPath, { onAppended: () => enforcedBudget?.appended() });

	const policiesPath = join(vaultPath, VAULT_DIR, config.policies);
	// No `existsSync` preflight: it answers false for a file inside a directory
	// it cannot traverse, which would report an unreadable policy as an absent
	// one — silently replacing custom rules with the built-in defaults.
	// `loadPolicies` distinguishes ENOENT (legitimately absent) from every other
	// read failure (refused), so it must be called unconditionally.
	const loadedRules = loadPolicies(policiesPath);
	// P1-CUSTOM-POLICY-REPLACES (RECON #2): platform DEFAULT_RULES are ALWAYS
	// enforced (parity with trust()). mergePolicies is a safe concat — a custom
	// policy file can only ADD deny/warn rules, never remove the
	// budget/overshoot/exhausted guarantees. Before this, headless dropped the
	// defaults entirely when no policies file existed, so authorize() granted
	// unbounded spend with no budget gate at all.
	const policyRules: GateRule[] = mergePolicies(DEFAULT_RULES, loadedRules);

	const breaker = new CircuitBreakerRegistry({
		failureThreshold: config.circuitBreaker.failureThreshold,
		resetTimeoutMs: config.circuitBreaker.resetTimeout,
	});

	// 3. Proxy mode removed — throw early with clear error
	if (opts?.proxy) {
		throw new Error(
			"usertrust: proxy mode is not yet implemented. " +
				"Use dryRun mode for testing, or connect a real TigerBeetle instance for production.",
		);
	}
	// proxyConn is always null now — proxy mode throws above.
	// Cast keeps dead code paths type-safe for future re-enablement.
	const proxyConn = null as ProxyConnection | null;

	// Restore cumulative spend from disk BEFORE building the engine so the
	// enforcing holding account can be seeded with the REMAINING budget.
	let budgetSpent = await loadSpendLedger(vaultBase);

	// 4. Engine
	let engine: TrustEngine | null;
	if (isTestEnv && opts?._engine !== undefined) {
		engine = opts._engine;
	} else if (!isDryRun && proxyConn == null) {
		try {
			// P1-LEDGER-ENFORCE (RECON #3): seed the enforcing holding account with the
			// remaining budget so TigerBeetle atomically REJECTS an over-budget hold.
			engine = await createTBEngine(config, Math.max(0, config.budget - budgetSpent));
		} catch (err) {
			// preflight and the connect deadline already say what is wrong and how to fix it.
			if (err instanceof LedgerUnavailableError) throw err;
			throw new LedgerUnavailableError(
				err instanceof Error ? err.message : String(err),
				config.tigerbeetle.addresses.join(","),
			);
		}
	} else {
		engine = null;
	}

	// 5. State
	let destroyed = false;
	// The teardown destroy() started, shared by every caller (set by the first call).
	let destroying: Promise<void> | undefined;
	// Set by destroy() in the same synchronous step that takes every remaining hold, at its
	// deadline. From then on settle(), abort() and release() refuse at entry, before any
	// claim. Not `destroyed`, which is set when destroy() BEGINS: while it drains, a terminal
	// still runs and is waited for (a settle carries a charge for a call that ran).
	let sweeping = false;
	const budgetMutex = new AsyncMutex();
	let inFlightHoldTotal = 0;
	// Keyed by transferId, holding the GOVERNOR's capture — not the caller's handle.
	const activeAuths = new Map<string, AuthorizationCapture>();
	// Claimed-but-never-POSTed. settle() deletes from activeAuths FIRST
	// so a concurrent settle cannot double-POST. Pre-POST work (metering) is still
	// sync today, but if it throws the hold is PENDING — this set is that cleanup
	// path. Populated at claim; cleared the moment settle finishes the POST
	// section (success, throw, or dry-run skip). A transport-ambiguous POST is
	// NOT left here: TB may have committed, so abort must not void and session
	// spend is counted fail-closed (next run seeds `max(0, budget − budgetSpent)`).
	const unpostedHolds = new Map<string, AuthorizationCapture>();
	// Holds a settle() attempt OWNS: from its synchronous claim until it returns.
	// abort() and release() are silent no-ops for these (no void, no breaker call, no
	// record): everything settle reads after its claim is caller input, and a getter
	// there can call them on the very hold being settled. A settle that throws before
	// its POST leaves this set with its hold still in `unpostedHolds`, voidable again.
	// destroy() waits for this set to drain before voidAllPending(), matching
	// trust()'s 5s in-flight wait — never void a hold a settle is still working on.
	const settling = new Set<string>();
	// `recordUnheldSettlement`: the keys of the last UNHELD_RECORD_MEMORY records (FIFO), and the
	// appends still in flight, so an identical retry never lands twice.
	// key -> whether the record's write was DEGRADED (on the chain, but the writer reported a failure).
	const unheldRecorded = new Map<string, boolean>();
	const unheldInFlight = new Map<string, Promise<{ degraded: boolean }>>();
	const unheldWindow: number[] = []; // performance.now() of each record in the current window
	// Holds an abort() or release() has CLAIMED and not yet recorded: parked on the
	// budget lock or on its ledger void, and in neither map. destroy() waits for these
	// as it does for `settling`, so a parked terminal lands its own void before the sweep.
	// A terminal leaves here in the same synchronous step that calls `appendEvent`, and
	// the writer queues an append when it is CALLED (its mutex's `acquire()` swaps the
	// queue before its first await; chain.test.ts pins this), so that record lands
	// before destroy()'s `flush()` and `release()`. One still here at destroy()'s
	// deadline is taken out and recorded by destroy() itself (the capture is kept for
	// its actor), and that terminal, finding itself gone, writes no second record.
	// A terminal in flight, with the release class it was given (if any): destroy() records the
	// hold it takes from here, and that record must carry what the release stated.
	const inFlight = new Map<string, AuthorizationCapture & { releaseClass?: ReleaseClass }>();

	// Finding-2 (RECON #4): serialized, monotonic spend-ledger persistence.
	// budgetSpent only ever increases (settle adds actualCost >= 0; authorize and
	// abort never mutate it). Persisting OUTSIDE the budget mutex means two
	// concurrent settles can race the read-check-write inside persistSpendLedger:
	// a settle carrying a LOWER cumulative can rename its file AFTER a settle
	// carrying a HIGHER one, regressing the on-disk total and silently
	// under-counting spend on restart (→ overspend). Serializing persistence on a
	// dedicated mutex and refusing to write a value that does not exceed the last
	// value we persisted closes that same-instance race atomically. The disk-read
	// guard + unique tmp inside persistSpendLedger remain as the cross-instance /
	// prior-run defence.
	const persistMutex = new AsyncMutex();
	let lastPersistedSpent = budgetSpent;
	async function persistSpend(): Promise<void> {
		const release = await persistMutex.acquire();
		try {
			// Read the LIVE cumulative under the persist mutex — never a stale
			// snapshot captured at an earlier call site.
			const current = budgetSpent;
			if (current <= lastPersistedSpent) return;
			lastPersistedSpent = current;
			await persistSpendLedger(vaultBase, current);
		} finally {
			release();
		}
	}

	// 6. Governor implementation
	/**
	 * The one teardown destroy() runs: the drain, the records for every hold the governor still has,
	 * the sweep, the flush and the close. destroy() starts it once and hands every caller the same
	 * promise (see `destroying`).
	 */
	const tearDown = async (): Promise<void> => {
		destroyed = true;
		// This governor's budget stays on the vault's record until the teardown step that
		// releases it, after the drain and the records below: a call that settles while
		// destroy() drains, or a hold destroy() records, is still this governor's, and may be
		// its first append, which takes the vault's lock and publishes the record
		// (budget/effective-record.ts).

		// Never void a hold a terminal is still working on: a settle's POST, or an abort
		// or release parked on the budget lock or its own void. ONE deadline for both
		// (trust()'s 5 s bound), never one per set. A terminal that starts while this
		// drains (a settle, an abort, a release) runs as before and is waited for too; they
		// refuse only from the claim below (`sweeping`).
		const deadline = Date.now() + destroyDrainMs;
		while (
			(settling.size > 0 || inFlight.size > 0 || unheldInFlight.size > 0) &&
			Date.now() < deadline
		) {
			await new Promise<void>((r) => setTimeout(r, 50));
		}

		// At the deadline, destroy() takes every hold that is still the governor's, in ONE
		// synchronous step, before its first await: no terminal can claim one of them
		// while destroy() records another, and every terminal called from here on refuses
		// at entry (`sweeping`), before any claim.
		//  - An abort or release still in flight has not recorded its hold, and its own
		//    record would land after the writer closes below. Taken out of `inFlight`, it
		//    writes none (see abort()); its record is destroy()'s.
		//  - Every hold still held: still active, or handed back by a settle that threw
		//    before its POST. A settle still posting is in neither map (it leaves
		//    `unpostedHolds` before its POST, its first await), and neither is a
		//    transport-ambiguous POST, which already has its record (`settlement_ambiguous`).
		const stillInFlight = [...inFlight];
		inFlight.clear();
		sweeping = true;
		const leftovers = [...activeAuths, ...unpostedHolds];
		activeAuths.clear();
		unpostedHolds.clear();

		// Every step runs, whatever an earlier one throws (shared with trust()); destroy()
		// rejects with what a step threw only once the last has run, so the TigerBeetle client
		// is always closed.
		await runTeardownSteps([
			async () => {
				// A terminal still in flight: its void is its own, or the engine sweep's below
				// (which also reaches this hold: its engine entry goes only when its own void
				// returns), and the ledger takes one of the two: one mutation either way. The record
				// says only what destroy() knows, that the void had not completed. It names no
				// `voidError`: there was no outcome yet. The terminal still answers its caller from
				// its own void.
				for (const [txId, capture] of stillInFlight) {
					await audit
						.appendEvent({
							kind: "hold_released",
							actor: capture.actor,
							data: {
								transferId: txId,
								reason: "governor destroyed (terminal still in flight: its void had not completed)",
								source: "headless",
								...(capture.releaseClass === undefined
									? {}
									: { releaseClass: capture.releaseClass }),
								...(capture.costCenter === undefined ? {} : { costCenter: capture.costCenter }),
								...(capture.principal === undefined ? {} : { principal: capture.principal }),
								...capture.jobAudit,
							},
						})
						.catch(() => {});
				}

				// Every hold still held: voided and recorded, so destroy() ends no hold without a
				// record.
				for (const [txId, capture] of leftovers) {
					let voidError: string | undefined;
					if (proxyConn != null && !isDryRun) {
						try {
							await proxyConn.void(capture.proxyTransferId ?? txId);
						} catch {
							voidError = "proxy_void_failed";
						}
					} else if (engine != null && !isDryRun) {
						try {
							await engine.voidPendingSpend(txId);
						} catch (err) {
							voidError = releaseVoidError(err);
						}
					}
					// The capture carries no model (#205), so this record names none.
					await audit
						.appendEvent({
							kind: "hold_released",
							actor: capture.actor,
							data: {
								transferId: txId,
								reason: "governor destroyed",
								source: "headless",
								...(voidError === undefined ? {} : { voidError }),
								...(capture.costCenter === undefined ? {} : { costCenter: capture.costCenter }),
								...(capture.principal === undefined ? {} : { principal: capture.principal }),
								...capture.jobAudit,
							},
						})
						.catch(() => {});
				}
			},
			// Same sweep trust() runs, best-effort, and it writes no
			// record. What it can still find has one already: a settle whose POST threw
			// (`settlement_ambiguous`; a void of a transfer TB did post fails closed in the
			// catch), an abort or release whose own void failed (its record names the
			// `voidError`, though this sweep may yet return the funds), a terminal still in
			// flight above (recorded there), and a settle still posting past the deadline (its
			// own records). Then close the client: a voidAllPending throw must not skip
			// destroy() and hang the process on the open TigerBeetle socket.
			async () => {
				if (engine != null && typeof engine.voidAllPending === "function") {
					try {
						await engine.voidAllPending();
					} catch {
						// Best-effort — TigerBeetle auto-voids pending transfers after 300s.
					}
				}
			},
			// Flush audit, then release its lock. destroy() never REJECTS for a lock left
			// behind: callers call it without await or catch, and an unhandled rejection kills
			// the process. The teardown reports it as a USERTRUST_AUDIT_LOCK_LEFT warning instead.
			() => audit.flush(),
			// Drop this governor's budget from the vault's record (never throws), once its last
			// append has landed and BEFORE the audit lock is released: the record is republished
			// for the governors still live only while this process holds the lock. It waits on the
			// audit flush (an unbounded mutex wait), as the lock release after it does, so a hung
			// flush keeps a destroyed governor on the record exactly as long as destroy() hangs.
			() => enforcedBudget?.release(),
			() => releaseAuditWriterForTeardown(audit),
			// Destroy the engine and the proxy.
			// close() where the engine has it: the TigerBeetle client's destroy() aborts the process
			// on a client the cluster evicted while it was idle, and close() asks it first. An
			// injected engine without it is destroyed as before.
			async () => {
				if (engine == null) return;
				if (typeof engine.close === "function") await engine.close();
				else if (typeof engine.destroy === "function") engine.destroy();
			},
			() => {
				if (proxyConn != null) proxyConn.destroy();
			},
		]);
	};

	const governor: Governor = {
		config,

		async authorize(params: AuthorizeParams): Promise<Authorization> {
			if (destroyed) {
				throw new Error("Governor has been destroyed");
			}

			// ── The ONE AsyncLocalStorage read for this call (ALS discipline) ──
			// Read HERE, at the top of the governor's synchronous entry point, while
			// the CALLER's async context — the one `withCostCenter` opened — is still
			// current, and carried on the Authorization handle from here on. This
			// governor has NO closure spanning authorize→settle, so the handle is what
			// a closure is on the `trust()` path: `settle()` and `abort()` are separate
			// calls that routinely run after the scope has already exited, and a store
			// read there would answer with a later, unrelated call's scope or with
			// nothing — silently, never loudly. `budget/attribution.ts` documents the
			// mechanics and pins that hazard as a negative case.
			// D1 lives inside `resolveEnvelope`: an active scope with no `parentUserId`
			// throws right here — before the circuit breaker, before rate resolution,
			// before the mutex, before any I/O at all.
			const attribution = getCurrentCostCenter();
			const envelope = resolveEnvelope(attribution, config.parentUserId);

			const model = params.model;
			const actor = params.actor ?? "local";
			// Read ONCE, rebuilt and frozen, before any I/O: an invalid principal is a
			// TypeError here, and nothing the caller does to its object afterwards can
			// reach a record or the ledger tags.
			const principal = capturePrincipal(params.principal);
			const principalAudit: { principal?: Principal } =
				principal === undefined ? {} : { principal };
			// The job labels, read ONCE and frozen like the principal: a TypeError here is
			// before any I/O, and every record below spreads this one capture.
			const jobAudit = captureJob({
				job: params.job,
				jobType: params.jobType,
				typeSource: params.typeSource,
				jobState: params.jobState,
				usageFrom: params.usageFrom,
			});
			// Per-tier estimates, read ONCE and validated before any I/O, like the
			// principal: a hold sized from a NaN or a negative count would either reach
			// the ledger as garbage or silently reserve less than the call can cost.
			const estCacheReadTokens = estimateTier(
				params.estimatedCacheReadTokens,
				"estimatedCacheReadTokens",
			);
			const estCacheWriteTokens = estimateTier(
				params.estimatedCacheWriteTokens,
				"estimatedCacheWriteTokens",
			);
			// The hold's life, validated before any I/O like the tiers above.
			const holdTimeoutMs = holdLifeMs(params.holdTtlMs, maxHoldTtlMs);
			// What the caller states about the request's web search tool, read ONCE like the estimates above. Nothing
			// in it is refused: a cap that cannot be used reserves the flat amount, as for a request `trust()` reads.
			const statedSearch = params.webSearch;
			const messages = params.messages ?? [];

			// Per-invocation denial evidence, filled by the throw sites and read by
			// the boundaries below. A closure local, never an error property — see
			// `govern.ts` for the full rationale.
			const denial: DenialRecord = { denialClass: "policy" };
			const costCenterAudit: { costCenter?: string } =
				envelope === undefined ? {} : { costCenter: envelope.attribution.costCenter };

			// Circuit breaker — key on "headless" since we don't have a client kind
			const cb = breaker.get("headless" as never);
			cb.allowRequest();

			// M2: effective endpoint scope — per-call override wins over the
			// governor-wide default (A3). Captured on the Authorization below so
			// settle() meters with the AUTHORIZE-time scope.
			const endpoint =
				params.endpoint !== undefined ? normalizeEndpoint(params.endpoint) : defaultEndpoint;

			// Scope-aware rate resolution. resolveRates never throws;
			// unknownModelPolicy is enforced HERE, at authorize time. `unknown` is
			// only ever true for cloud scope — local misses resolve to
			// "local-default" by definition (A5), so local calls never deny/warn.
			const rateInfo = resolveRates(model, endpoint.class, config);
			if (rateInfo.unknown) {
				if (config.unknownModelPolicy === "deny") {
					// ── Denial boundary 1 of 2: the PRE-MUTEX unknown-model refusal ──
					// No transfer id yet — it is minted below — so the event carries
					// only what genuinely exists. The `promptHash` here is THIS spec's
					// `sha256-json-v1` over the prompt parts; the headless pattern
					// memory's `sha256(transferId)` is a different thing entirely and
					// is never substituted for it.
					denial.denialClass = "unknown_model";
					const unknownModelDenial = new PolicyDeniedError(
						`unknown_model: ${model} not in pricing table`,
						'Set pricing: "custom" with a customRates entry for this model in usertrust.config.json, or use a model from the built-in pricing table.',
					);
					await appendDenialEvent({
						audit,
						actor,
						error: unknownModelDenial,
						record: denial,
						fields: {
							model,
							endpointClass: endpoint.class,
							promptParts: messages,
							...costCenterAudit,
							...principalAudit,
							...jobAudit,
						},
					});
					throw unknownModelDenial;
				}
				if (config.unknownModelPolicy === "warn") {
					// Shared once-per-process helper — identical wording to trust() (F5).
					warnUnknownModel(model);
				}
			}

			// Estimate cost
			const transferId = trustId("tx");
			const estInputTokens = params.estimatedInputTokens ?? estimateInputTokens(messages);
			const maxOutputTokens = params.maxOutputTokens ?? 4096;
			// The two cache tiers were already read ONCE and validated at the top of
			// authorize (`estCacheReadTokens` / `estCacheWriteTokens`); omitted is 0.
			// D3: size the ESTIMATED-input half of the hold at
			// max(inputPer1k, effective cacheWritePer1k) — see the identical
			// govern.ts hold-sizing comment for the full rationale. Settle-time
			// actual cost is unaffected; this only widens the PENDING reservation.
			// A headless authorize runs BEFORE the call and cannot see the request's cache
			// TTLs, so it reserves the worst case: the input leg at the dearest of input,
			// 5-minute write and 1-hour write, and any stated write estimate at the dearer
			// of the two write rates. (trust() reads the request and reserves the 1-hour
			// rate only when the request declares a 1-hour TTL.) Consequence, declared in
			// the CHANGELOG: holds on headless Anthropic calls run about 60% fatter on the
			// input leg than a 5-minute-only reserve.
			// A per-request prompt tier (`longPrompt`) is held at its DEARER tier: the input
			// estimate can land on the wrong side of the threshold, and a hold below the settle
			// is capped. The two-phase post releases the difference. `holdTierRates` drops the
			// tier, so the spread below cannot re-select it.
			const holdRates = holdTierRates(rateInfo.rates);
			const holdRate = holdInputRate(holdRates, true, rateInfo.rateSource !== "table");
			// Per-tier hold: each cache tier at ITS OWN rate, resolved from the
			// UN-inflated rates exactly as settle resolves them (`resolveAppliedRates`).
			// Only the FRESH-input estimate keeps the D3 write premium — it is the half
			// of the estimate that cannot know which of its tokens the provider will
			// write to cache. Resolving the cache tiers first matters: a model with no
			// published cache-read rate falls back to `inputPer1k`, and that must be the
			// REAL input rate here, not the inflated hold rate. Tiers omitted → 0, so an
			// old client's hold is exactly what it was.
			const appliedForHold = resolveAppliedRates(holdRates);
			// A provider's web search fee (`ledger/tool-fees.ts`) applies only to a CLOUD call for a model that is
			// Anthropic's or OpenAI's OWN. This governor has no client to tell the provider from, so the model's maker
			// is read from its id. `searchPlan` is undefined for every other call, which is then neither held nor
			// charged for searches. It is fixed here and kept on the capture: the rate a reported search settles at,
			// and what the hold reserves for searches, which is nothing unless the caller stated a search tool.
			const searchProvider = endpoint.class === "cloud" ? webSearchProviderOf(model) : undefined;
			const searchPlan =
				searchProvider === undefined
					? undefined
					: planStatedWebSearch(searchProvider, model, statedSearch);
			// The search reservation is a term of the hold's own sum, so the hold is still rounded once. It is in the
			// HOLD only: the policy gate, the budget and the ledger see it (they all read `estCost`), and
			// `meteredEstimate` below, which prices a settle that reports no usage, does not.
			const estCost = costFromRates(
				{
					...holdRates,
					cacheReadPer1k: appliedForHold.cacheReadPer1k,
					cacheWritePer1k: holdCacheWriteRate(holdRates, rateInfo.rateSource !== "table"),
					inputPer1k: holdRate,
				},
				estInputTokens,
				maxOutputTokens,
				estCacheReadTokens,
				estCacheWriteTokens,
				0,
				0,
				searchPlan !== undefined && searchPlan.hold > 0
					? [{ count: searchPlan.hold, ratePer1k: 1000 }]
					: [],
			);
			// FIX (review finding, D3 scope): `estCost` above is the
			// write-premium-INFLATED HOLD — correct for the PENDING reservation
			// (spendPending/proxy.spend/inFlightHoldTotal) and for the policy gate
			// (`estimated_cost`/`budget_remaining_after`, whose documented
			// over-denial trade in D3 depends on the gate seeing the SAME
			// fattened number the ledger actually reserves) and for the public
			// `Authorization.estimatedCost` field it is reported on. It must NEVER
			// become the settled/audited/receipted cost of a call whose settle()
			// reports no token usage — that would price zero cache-write tokens at
			// the cache-write rate. `meteredEstimate` is the un-inflated metering
			// estimate (plain `inputPer1k`, unmodified rates), carried on the
			// internal capture (never the public handle) and is the ONLY value
			// settle()'s "no usage reported" fallback may use.
			const meteredEstimate = costFromRates(
				rateInfo.rates,
				estInputTokens,
				maxOutputTokens,
				estCacheReadTokens,
				estCacheWriteTokens,
			);

			// Acquire mutex for budget atomicity. The attributed-envelope
			// preflight read is taken INSIDE this lock (top of the try below) so a
			// concurrent hold to the same envelope cannot land between the read and the
			// gate — see the note there.
			const releaseBudgetLock = await budgetMutex.acquire();
			let proxyTransferId: string | undefined;
			// Set below, at the point the hold actually lands on the envelope wallet.
			// Deliberately NOT `envelope !== undefined`: a dry-run or engine-less
			// attributed call places no envelope hold at all, so the session numbers
			// remain the only — and the honest — accounting for it, exactly as they are
			// the only numbers its policy gate saw.
			let envelopeDebited = false;
			// Set once the ledger hold lands: its pending timeout, for the handle.
			let ledgerHoldTimeoutMs: number | undefined;

			// ── Denial boundary 2 of 2: the whole budget-mutex section ──
			// Catch OUTSIDE the lock-releasing finally, so the append never holds
			// the money lock across an fsync. See `govern.ts` for the full
			// rationale; this governor's boundary has no provider call after it,
			// because `authorize()` never contacts one.
			try {
				try {
					// Attributed calls only: ONE batched read of the envelope's live
					// `available`, for the policy numbers below. Taken INSIDE the budget mutex
					// — the same lock that serialises the hold — and BEFORE the gate, so this
					// call's own hold lands only after the read and a CONCURRENT attributed
					// authorize on the SAME envelope cannot slip its hold between this read and
					// the gate. When the read was OUTSIDE the lock, both read the pre-hold
					// balance and the second bypassed a hard scarcity tier
					// (`budgetFractionRemaining` / `budgetRunwayHours`) the ledger cannot
					// enforce — TigerBeetle rejects an OVERSHOOT, never a fractional/runway
					// tier. Serialising the read under the hold's lock makes the gate describe
					// the wallet the hold will debit, exactly as the SESSION path already does.
					// Cross-process (multi-governor) concurrency still relies on TB atomicity —
					// overshoot only — the same limitation the session path has. The full
					// rationale lives with the helper in `govern.ts`.
					// A2: a read that FAILS refuses the call outright — the finally below
					// releases the mutex and the ledger-unavailable error propagates before the
					// gate is evaluated or any hold is attempted; gating on the SESSION wallet
					// while the hold debits the ENVELOPE would clear the call against a wallet
					// the money never came from, in the one record an auditor reads.
					const envelopeRemaining = await preflightEnvelopeRemaining(engine, isDryRun, envelope);

					// Policy gate — caller params spread FIRST so trusted governance
					// fields (tier/estimated_cost/budget_remaining/budget_remaining_after)
					// CANNOT be shadowed by attacker-controlled params.
					// P1-BUDGET-PREFLIGHT (RECON #1): budget_remaining_after is the derived
					// field the block-budget-overshoot default rule compares against zero to
					// deny a single overshooting call PRE-spend. As a HARD rule it fails
					// CLOSED if omitted, so it MUST be supplied on every evaluation.
					//
					// ENVELOPE SCOPING (identical to `trust()`'s two sites — the three-site
					// re-assertion table in AGENTS.md is a set, not three independent
					// choices): an ATTRIBUTED call is gated on THE ENVELOPE ITS HOLD WILL
					// DEBIT. `budget_remaining` is that envelope's live ledger `available`,
					// so `block-budget-exhausted` and `block-budget-overshoot` become
					// pre-spend guards on the cost center, ahead of the ledger's own atomic
					// rejection, and the gate and the hold always describe the SAME wallet —
					// the case where they could disagree (an unreadable envelope) refused the
					// call above rather than reaching here (A2).
					// `budget_remaining_after` is deliberately UNFLOORED on both paths (A7):
					// it must be allowed to go NEGATIVE, because `block-budget-overshoot` is
					// a non-disableable hard `lt 0` deny and flooring it at zero would
					// structurally disarm that rule on every attributed call.
					// The session numbers still stand for a call that places no envelope hold
					// at all — unattributed, dry-run, or no engine — which is honest, because
					// nothing debits an envelope on those paths either.
					const sessionRemaining = config.budget - budgetSpent - inFlightHoldTotal;
					const gateRemaining = envelopeRemaining ?? sessionRemaining;
					// P1-BUDGET-TIER-SHADOW: the budget tier fields are trusted-host input,
					// and asserting them here is what stops `params.params` from supplying
					// its own `budgetFractionRemaining` and satisfying a tier that guards
					// frontier spend. They are now REAL for an attributed call whose scope
					// stated its allocation (D4) — the case this governor could not describe
					// before — and stay explicitly `undefined` for every other call, where
					// the honest value is ABSENT: an `exists`-guarded rule then simply does
					// not match, and a hard rule without that guard fires. Never an
					// attacker's number.
					const tierFields =
						envelope !== undefined && envelopeRemaining !== undefined
							? envelopeTierFields(envelope.attribution, envelopeRemaining, Date.now())
							: { budgetFractionRemaining: undefined, budgetRunwayHours: undefined };
					const policyResult = evaluatePolicy(policyRules, {
						// Stripped before the spread. This site has the widest blast radius:
						// packages/server wraps it, so `params.params` arrives in an HTTP
						// request body from a remote tenant.
						...sanitizePolicyContext(params.params),
						model,
						tier: config.tier,
						estimated_cost: estCost,
						budget_remaining: gateRemaining,
						budget_remaining_after: gateRemaining - estCost,
						budgetFractionRemaining: tierFields.budgetFractionRemaining,
						budgetRunwayHours: tierFields.budgetRunwayHours,
						// P1-CLOCK-SHADOW: the third re-assertion site, same assertion and same
						// reason as govern.ts — `params.params` must not be able to pick the
						// time a `timeWindows` rule is evaluated at. Explicit `undefined` sends
						// the gate back to the real clock, which it reads in LOCAL time by
						// contract.
						timestamp: undefined,
						// Structurally un-forgeable: this comes from the caller's own async
						// execution context, which no request body can reach. Asserted after
						// the spread like every other trusted field, `undefined` included.
						cost_center: envelope?.attribution.costCenter,
						// Host-owned. This site has the widest blast radius —
						// packages/server wraps it, so `params.params.scope` arrives in an
						// HTTP body from a remote tenant. Assert the operator's config/opts
						// value, `undefined` included.
						scope: config.scope,
					});
					if (policyResult.decision === "deny") {
						const reason =
							policyResult.reasons.length > 0 ? policyResult.reasons.join("; ") : "Policy denied";
						denial.denialClass = classifyPolicyDenial(policyResult.hardViolations);
						denial.policyRules = toDenialRuleRefs(policyResult.hardViolations);
						if (denial.denialClass === "budget_gate") {
							denial.budget = { estimatedCost: estCost, budgetRemaining: gateRemaining };
						}
						throw new PolicyDeniedError(
							reason,
							derivePolicyHint(policyResult, envelope !== undefined),
						);
					}

					// PII check
					if (config.pii !== "off" && messages.length > 0) {
						const piiResult = detectPII(messages);
						if (piiResult.found && config.pii === "block") {
							denial.denialClass = "pii";
							denial.piiTypes = piiResult.types;
							throw new PolicyDeniedError(
								`PII detected: ${piiResult.types.join(", ")}`,
								'PII enforcement blocked this call. Use { pii: "warn" } to log instead of block; the headless controller does not redact egress — redaction is the integrating host\'s responsibility.',
							);
						}
					}

					// PENDING hold
					if (proxyConn != null && !isDryRun) {
						try {
							const proxyResult = await proxyConn.spend({
								model,
								estimatedCost: estCost,
								actor,
							});
							proxyTransferId = proxyResult.transferId;
						} catch (holdErr) {
							throw new LedgerUnavailableError(
								holdErr instanceof Error ? holdErr.message : String(holdErr),
							);
						}
					} else if (engine != null && !isDryRun) {
						try {
							await engine.spendPending({
								transferId,
								amount: estCost,
								// Attributed → the envelope pays. Unattributed → the key is
								// OMITTED, not passed as undefined, so the engine's default (the
								// session holding wallet) is reached by exactly the path it was
								// before envelopes existed.
								...(envelope !== undefined ? { debitAccountId: envelope.accountId } : {}),
								// Roll-up tags only; an untagged call omits the key, so its hold
								// is created exactly as before.
								...(principal !== undefined ? { userData: principalLedgerTags(principal) } : {}),
								timeoutSeconds: holdTimeoutMs / 1000,
							});
						} catch (holdErr) {
							// P1-LEDGER-ENFORCE: an over-budget reservation is rejected
							// atomically by the ledger. Surface it as a hard budget DENY —
							// NOT as "ledger unavailable" (which would misreport a budget cap
							// as an outage).
							if (holdErr instanceof InsufficientBalanceError) {
								// An attributed rejection is re-presented in the caller's terms:
								// the `parent::costCenter` label instead of a derived account id,
								// and the remedy that actually funds an envelope. Unattributed
								// rejections rethrow the SAME object — nothing on that path moved.
								throw envelope === undefined
									? holdErr
									: asEnvelopeBalanceError(holdErr, envelope.label);
							}
							// Genuine ledger outage — do NOT forward to provider.
							throw new LedgerUnavailableError(
								holdErr instanceof Error ? holdErr.message : String(holdErr),
							);
						}
						// The hold landed. Record WHICH wallet it debited, for the session
						// accounting below and for the release on settle/abort.
						envelopeDebited = envelope !== undefined;
						ledgerHoldTimeoutMs = holdTimeoutMs;
					}

					// SESSION accounting tracks SESSION-WALLET money only. An attributed hold
					// debits the `(parentUserId, costCenter)` envelope, so counting it here
					// would reserve session headroom against money the session wallet never
					// pays — every later unattributed call gated on a smaller number than the
					// wallet actually holds, and (via `budgetSpent` on settle) that shortfall
					// persisted into the next run's holding-wallet seed. The envelope's own
					// `debits_must_not_exceed_credits` is what bounds an attributed call, and
					// the policy gate above is already scoped to it.
					if (!envelopeDebited) {
						inFlightHoldTotal += estCost;
					}
				} finally {
					releaseBudgetLock();
				}
			} catch (denialErr) {
				if (isGovernanceDenial(denialErr)) {
					await appendDenialEvent({
						audit,
						actor,
						error: denialErr,
						record: denial,
						fields: {
							model,
							endpointClass: endpoint.class,
							transferId,
							estimatedCost: estCost,
							promptParts: messages,
							...costCenterAudit,
							...principalAudit,
							...jobAudit,
						},
					});
				}
				throw denialErr;
			}

			// ONE capture, frozen, shared by the handle and the governor's own record.
			// Frozen so an in-place edit of the object the caller can see fails loudly
			// instead of looking like it worked; `attribution` is rebuilt frozen rather
			// than trusted to have arrived that way, so the guarantee is local to this
			// file.
			const captured: ResolvedEnvelope | undefined =
				envelope === undefined
					? undefined
					: Object.freeze({
							attribution: Object.freeze({ ...envelope.attribution }),
							accountId: envelope.accountId,
							label: envelope.label,
						});

			const auth: Authorization = {
				transferId,
				estimatedCost: estCost,
				model,
				proxyTransferId,
				createdAt: Date.now(),
				endpoint,
				...(ledgerHoldTimeoutMs !== undefined ? { holdTimeoutMs: ledgerHoldTimeoutMs } : {}),
				// Spread-omitted so an unattributed handle keeps exactly the shape it had
				// before envelopes (exactOptionalPropertyTypes: writing
				// `costCenter: undefined` is a DIFFERENT type from omitting the key).
				// Reporting only — the governor reads the capture below, never this. ONLY
				// the serializable cost-center string rides the handle; the resolved
				// envelope (bigint account id) stays on the internal capture, so an
				// attributed handle is still `JSON.stringify`-able for a caller that logs
				// or transports it.
				...(captured !== undefined ? { costCenter: captured.attribution.costCenter } : {}),
				...(jobAudit.job !== undefined ? { job: jobAudit.job } : {}),
				...(jobAudit.jobType !== undefined ? { jobType: jobAudit.jobType } : {}),
				...(jobAudit.typeSource !== undefined ? { typeSource: jobAudit.typeSource } : {}),
			};
			// destroy() may have begun while this call awaited (the budget lock, the policy,
			// the reserve). It claims every hold registered before it, and a hold registered
			// after would outlive the governor: a terminal could end it after the audit
			// writer is released. So it is never registered, and the call fails as one made
			// after destroy() does. Nothing awaits between this check and the registration
			// below.
			//  - Its session accounting is given back, under the budget lock as abort() and
			//    release() give theirs back: a settle destroy() is still draining reads it for
			//    its receipt.
			//  - Its reservation is NOT voided here. This void would be work destroy() does not
			//    wait for, and destroy() may already have closed the ledger client; a void then
			//    rebuilds a client that nothing destroys (#249). The ledger's pending timeout
			//    releases it within 300 s of its reserve (`LEDGER_HOLD_TIMEOUT_MS`), unless the
			//    engine sweep, which voids every reservation that landed before it, did first.
			//  - No record: a granted authorize writes none, and this one never became a hold
			//    the governor owned.
			if (destroyed) {
				if (!envelopeDebited) {
					const releaseLock = await budgetMutex.acquire();
					try {
						inFlightHoldTotal -= estCost;
					} finally {
						releaseLock();
					}
				}
				throw new Error("Governor has been destroyed");
			}
			// The GOVERNOR's record. Keyed by transferId and unreachable from caller
			// code, so `settle()`/`abort()` can never be handed a different cost center
			// than the one the hold was placed against.
			activeAuths.set(
				transferId,
				Object.freeze({
					proxyTransferId,
					actor,
					principal,
					jobAudit,
					costCenter: captured?.attribution.costCenter,
					envelope: captured,
					sessionAccounted: !envelopeDebited,
					meteredEstimate,
					meteredEstimatePromptTokens: promptTokenCount(
						estInputTokens,
						estCacheReadTokens,
						estCacheWriteTokens,
					),
					searchPlan,
				}),
			);
			return auth;
		},

		async settle(auth: Authorization, params?: SettleParams): Promise<TrustReceipt> {
			// The handle's id, read ONCE and FIRST: a getter on it runs here, before any state
			// changes, and every claim, lookup and record below uses this one value.
			const transferId = auth.transferId;
			// Refused once destroy() has taken the remaining holds (see `sweeping`). NOT while
			// it drains: a settle carries a charge for a call that ran, and destroy() waits for
			// it, so refusing it there would void that call's cost.
			if (sweeping) {
				throw new Error("Governor has been destroyed");
			}
			// Caller input, read ONCE and FIRST: every SettleParams field, into a plain
			// local, before this call claims anything. A getter runs here, before any state
			// changes: one that throws leaves the hold untouched (live, still settleable),
			// and one that ends the hold itself (release, abort) is the first terminal, so
			// the claim below refuses this settle. Nothing below re-reads `params`.
			const input = {
				inputTokens: params?.inputTokens,
				outputTokens: params?.outputTokens,
				cacheReadTokens: params?.cacheReadTokens,
				cacheWriteTokens: params?.cacheWriteTokens,
				cacheWrite1hTokens: params?.cacheWrite1hTokens,
				responses: params?.responses,
				// Each tier read by name, once, BEFORE the claim below: a getter that throws changes nothing, and the
				// governor never touches the caller's object again.
				maxima: materializeMaxima(params?.maxima),
				// A refused tier is kept whatever its value (presence is the flag), never dropped like an unusable maximum.
				refused: materializeRefused(params?.refused),
				webSearches: params?.webSearches,
				webSearchSource: params?.webSearchSource,
				webSearchTool: params?.webSearchTool,
				usageSource: params?.usageSource,
				chunksDelivered: params?.chunksDelivered,
				computeMs: params?.computeMs,
				usageTo: params?.usageTo,
			};
			// One `get` where there used to be `has` + a read off the caller's object:
			// the presence check and the attribution now come from the same internal
			// record, so liveness and provenance cannot disagree. Semantics are
			// unchanged — the first terminal claims the entry, every later one is
			// refused.
			// Validated BEFORE the claim, like the reads above: a bad `usageTo` changes nothing.
			const usageToAudit = captureUsageTo(input.usageTo);
			const capture = activeAuths.get(transferId);
			if (capture === undefined) {
				throw new Error(`Authorization ${transferId} is not active (already settled or aborted)`);
			}
			// A window that ends before it began is refused BEFORE the claim (the hold stays
			// settleable), for a direct caller as for the HTTP server: only the capture knows the
			// usage start, so only here can every caller be held to it.
			if (
				usageToAudit.usageTo !== undefined &&
				capture.jobAudit.usageFrom !== undefined &&
				Date.parse(capture.jobAudit.usageFrom) > Date.parse(usageToAudit.usageTo)
			) {
				throw new TypeError("usageTo must not be before the hold's usageFrom");
			}
			activeAuths.delete(transferId);
			// Claimed. Still PENDING. Pre-POST throw leaves the id here so
			// abort()/destroy() can void a hold that never reached POST. The id
			// leaves this set when POST begins and is never put back after a POST
			// attempt — success or transport-ambiguous.
			unpostedHolds.set(transferId, capture);
			// And OWNED, synchronously, from this claim (AGENTS.md: exactly one ledger
			// mutation per hold, claimed synchronously). Everything below reads caller
			// input, the SettleParams fields and the handle's, and any of it can be a
			// getter that calls release() or abort() on this very hold. Marked
			// `settling`, they stay out until this attempt is over: posted, or failed
			// before its POST, when the `finally` hands the hold back.
			settling.add(transferId);
			try {
				const model = auth.model;
				let callAuditDegraded = false;

				// A1 — forensic continuity: an attributed hold leaves an attributed record
				// on every terminal, so this spreads onto BOTH `settlement_ambiguous`
				// records, the `llm_call` event and the rotated receipt below. It comes from
				// the GOVERNOR'S CAPTURE — never from a store read, never from `params`, and
				// never from the handle: by the time settle runs there is usually no
				// `withCostCenter` scope at all, and everything the caller can reach
				// (`auth`, `SettleParams`) is caller input that must not be able to relabel a
				// spend after the fact. Unattributed calls spread an empty object, so those
				// payloads stay byte-identical to what they were before envelopes.
				const costCenterAudit: { costCenter?: string } =
					capture.costCenter === undefined ? {} : { costCenter: capture.costCenter };
				// The same discipline for WHO: the actor and principal captured at
				// authorize, never the caller's handle or `SettleParams`. No principal →
				// no key, so an untagged call's records keep their shape.
				const principalAudit: { principal?: Principal } =
					capture.principal === undefined ? {} : { principal: capture.principal };
				// And for WHICH JOB: the authorize capture's labels (and its usage start), plus
				// this settle's `usageTo`. Never a job from `SettleParams`.
				const jobAudit = { ...capture.jobAudit, ...usageToAudit };

				// A3: settlement meters with the endpoint scope CAPTURED AT AUTHORIZE —
				// SettleParams carries no endpoint field by design.
				const endpoint = auth.endpoint ?? defaultEndpoint;
				const rateInfo = resolveRates(model, endpoint.class, config);

				// D5 — the caller's object was read ONCE, into `input`, at entry. The
				// presence check below and the counts that get priced and recorded then
				// come from that read, so a caller whose `SettleParams` is a live object (a proxy,
				// a getter over a running accumulator) cannot have "reported?" answered
				// off one value and the money computed off another.
				const reportedCounts = {
					inputTokens: input.inputTokens,
					outputTokens: input.outputTokens,
					cacheReadTokens: input.cacheReadTokens,
					cacheWriteTokens: input.cacheWriteTokens,
					cacheWrite1hTokens: input.cacheWrite1hTokens,
				};
				const responses = input.responses;
				const maxima = input.maxima;
				const refused = input.refused;
				// A COMPLETE report: input and output both present and usable counts, judged on the caller's
				// own values before any default below fills a missing one (an explicit 0 is usable). Only a
				// complete report is priced from its counts. An incomplete one (one side absent or unusable,
				// or cache tiers alone) is labelled "estimated" and costs max(metered estimate, its usable
				// counts) (`incompleteReportCost`): a caller that leaves out a count that is genuinely zero
				// must report it as 0. Cache counts alone are never discarded (D4: they are real billable
				// tokens); the max() keeps them. Absent CACHE tiers stay 0, as D5 states for providers.
				const complete = inputOutputUsable(reportedCounts);

				// D5 — THE ONE SNAPSHOT. Both the cost below and the `usage` record on
				// the chain event and the receipt derive from THIS object; nothing
				// downstream re-reads `params`. A count left out enters it as 0, so an
				// incomplete report's usable counts can still be priced against the
				// estimate. `sanitizeUsage` then clamps every count to a finite integer >= 0
				// — the reason a NaN from a caller's arithmetic cannot reach audit
				// canonicalization, which throws on non-finite.
				const candidate = {
					inputTokens: reportedCounts.inputTokens ?? 0,
					outputTokens: reportedCounts.outputTokens ?? 0,
					cacheReadTokens: reportedCounts.cacheReadTokens ?? 0,
					cacheWriteTokens: reportedCounts.cacheWriteTokens ?? 0,
					cacheWrite1hTokens: reportedCounts.cacheWrite1hTokens ?? 0,
					source: complete ? (input.usageSource ?? "provider") : "estimated",
				} as const;
				const usageSnapshot = withSupported1hTier(
					sanitizeUsage(candidate, { responses, maxima, refused }),
					rateInfo.rates,
					rateInfo.rateSource !== "table",
				);
				// An implausible count (above the per-tier ceiling) is not usage: it is charged at the estimate, like a
				// report of no counts, and the anomaly is a chain event. Without this the figure reached the session counter and
				// the persisted ledger and refused every later call.
				// These counts price the call exactly when the report is complete and plausible, whatever the
				// caller's label: a caller's complete counts labelled "estimated" price it too.
				const pricedFromCounts = complete && usageSnapshot.implausible === undefined;
				// Published exactly when these counts priced the call, so the record reproduces its cost
				// (`usageSource` stays the label). Never for an incomplete report, even when its counts
				// show more than the estimate: the 0 its missing side is priced at is fabricated, and a
				// record with a fabricated 0 is what D5 forbids.
				const usageAudit = publishableUsageFields(usageSnapshot, rateInfo.rates, pricedFromCounts);
				const implausibleData = implausibleUsageData(usageSnapshot, {
					model,
					transferId,
					responses,
				});
				if (implausibleData !== undefined) {
					process.stderr.write(
						`[usertrust] implausible usage for ${transferId}: charged at the estimate, not the reported counts\n`,
					);
				}

				// Determine actual cost. The counts' own cost, over the one snapshot (a missing side 0):
				// the cost itself when they priced the call, else the floor an incomplete report is held
				// to beside the un-inflated metering estimate (never the fattened hold carried on
				// `auth.estimatedCost`; see the `meteredEstimate` comment on `AuthorizationCapture`).
				// The prompt length the counts' tier is chosen from (a `longPrompt` row). A complete report
				// keeps its own. An incomplete one, whose input may be missing and priced as 0, is held to
				// no cheaper a tier than the prompt it was authorized with.
				const countsPrompt = promptTokenCount(
					usageSnapshot.inputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
				);
				const countsTierPrompt = pricedFromCounts
					? countsPrompt
					: Math.max(countsPrompt, capture.meteredEstimatePromptTokens);
				// The web search fee, by `trust()`'s rule: charged only when a complete report's counts priced the call, so
				// a record that carries a fee always carries the counts and rates the rest of its cost adds up from. The
				// plan is the AUTHORIZE capture's; a call it is undefined for states its count to no effect. A count that
				// cannot be used charges nothing and is recorded after the `llm_call`; the tokens are priced as usual.
				const searchReading =
					capture.searchPlan === undefined
						? undefined
						: statedWebSearches(
								input.webSearches,
								input.webSearchSource,
								responses,
								input.webSearchTool,
							);
				const toolFees =
					capture.searchPlan !== undefined && pricedFromCounts
						? webSearchFees(searchReading, webSearchSettleRate(capture.searchPlan, searchReading))
						: undefined;
				const implausibleRecord = withRefusedToolUse(implausibleData, searchReading, {
					model,
					transferId,
					responses,
				});
				if (searchReading?.refused !== undefined) {
					process.stderr.write(
						`[usertrust] web search count refused for ${transferId}: no search fee charged\n`,
					);
				}
				const countsCost = costFromRates(
					rateInfo.rates,
					usageSnapshot.inputTokens,
					usageSnapshot.outputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
					usageSnapshot.cacheWrite1hTokens ?? 0,
					countsTierPrompt,
					toolFees,
				);
				const incomplete = pricedFromCounts
					? undefined
					: incompleteReportCost(countsCost, capture.meteredEstimate);
				const actualCost = incomplete === undefined ? countsCost : incomplete.cost;
				// Whether the cost came from these counts, for the tier the applied rates publish.
				const costFromCounts = incomplete === undefined || incomplete.countsWon;
				const usageSource: "provider" | "estimated" = usageSnapshot.source;

				// D5 — the rates the money was computed with, published so the record is
				// self-sufficient: `ceil(sum(counts x appliedRates / 1000))` floored at 1
				// reproduces `cost` exactly. RESOLVED rates, so the D1 cache fallback is
				// visible as the number it actually charges rather than as a hole.
				// A tiered row (`longPrompt`) publishes the tier it SETTLED at: from the reported
				// prompt length when the counts set the cost, else from the estimate the cost came from.
				const appliedRates = resolveAppliedRates(
					rateInfo.rates,
					costFromCounts ? countsTierPrompt : capture.meteredEstimatePromptTokens,
				);

				// SESSION accounting waits until after the POST attempt below. A
				// pre-POST throw must not increment: the hold is still PENDING and
				// abort/destroy will void it. A transport-ambiguous POST MUST
				// increment (fail-closed): TB may have committed after retries, and
				// treating that as unspent reseeds the next run too large.

				// Circuit breaker: success
				const cb = breaker.get("headless" as never);
				cb.recordSuccess();

				// POST settlement
				let settled = true;
				// True only once the ledger (or proxy) ANSWERED the post: a dry run never sets it, so a record can tell a
				// real post from a settle that moved no money.
				let ledgerPosted = false;
				// What the ledger actually POSTED, known the moment it answered and so before the `llm_call` is appended. The
				// call record carries it, so a reader can tell a capped post from a full one from that record alone: the
				// `settlement_shortfall` is appended AFTER the call and can be late, lost to a crash, or dead-lettered.
				let ledgerPostedAmount: number | undefined;
				// D4: set only when the engine capped the post at the reserved hold.
				let postedCost: number | undefined;
				// D4 event-order buffer: the truncation is learned at POST time but the
				// `settlement_shortfall` event may only be appended AFTER this call's
				// `llm_call`, so it is parked here and drained below.
				let shortfallRecord: { posted: number; shortfall: number } | undefined;
				// Leave the pre-POST cleanup set BEFORE the await. A transport-ambiguous
				// POST must not remain abort-voidable, and deleting after `settling`
				// drops would open a window where abort voids a hold mid-commit.
				unpostedHolds.delete(transferId);
				if (proxyConn != null && !isDryRun) {
					try {
						await proxyConn.settle(auth.proxyTransferId ?? transferId, actualCost);
						ledgerPosted = true;
						// NO posted amount on this path: `settle` resolves void, so the client never learns whether the server
						// capped the post at its hold. Assuming the metered cost would report a cap as a full, exact post. The
						// record stays an upper bound until the server reports what it posted (a wire change).
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: capture.actor,
								data: {
									model,
									cost: actualCost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
									...principalAudit,
									...jobAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				} else if (engine != null && !isDryRun) {
					try {
						// Post the ACTUAL consumed cost (RECON #3), capped by the engine at
						// the reserved hold; a truncation comes back as `shortfall`.
						const postResult = await engine.postPendingSpend(transferId, actualCost);
						ledgerPosted = true;
						// Only what the engine REPORTS. A custom engine whose post resolves void gives no evidence of a full post,
						// so nothing is recorded and the call stays an upper bound; the built-in engines always return `posted`.
						if (
							postResult != null &&
							Number.isFinite(postResult.posted) &&
							postResult.posted >= 0
						) {
							ledgerPostedAmount = postResult.posted;
						}
						if (postResult != null && postResult.shortfall > 0) {
							postedCost = postResult.posted;
							// EVENT ORDER: captured here, APPENDED after `llm_call` below.
							// `verifyTransaction` resolves a transfer by the FIRST chain event whose
							// `data.transferId` matches, so a shortfall written ahead of its
							// `llm_call` would render this settled call as PENDING with no cost. The
							// correction must annotate the settlement, never precede it.
							shortfallRecord = { posted: postResult.posted, shortfall: postResult.shortfall };
						}
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: capture.actor,
								data: {
									model,
									cost: actualCost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
									...principalAudit,
									...jobAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				}

				// SESSION accounting, skipped in full when the ENVELOPE paid: this hold was
				// never counted into `inFlightHoldTotal`, so releasing it here would drive
				// that counter negative, and `budgetSpent` must not absorb envelope money it
				// would then persist into the next run's holding-wallet seed. The flag is the
				// authorize-time record, so the release can never be asymmetric with the
				// increment. Counted after a POST *attempt*, not only a confirmed success:
				// a transport-ambiguous POST is treated as spent (fail-closed) so the next
				// run cannot reseed as if the money never moved.
				if (capture.sessionAccounted) {
					// Acquire mutex for budget atomicity — prevents concurrent
					// settle() calls from corrupting inFlightHoldTotal or budgetSpent.
					const releaseLock = await budgetMutex.acquire();
					try {
						inFlightHoldTotal -= auth.estimatedCost;
						// The METERED cost, even when the ledger posted less (`postedCost`): the budget enforces what the
						// customer pays the provider. The plausibility ceiling and the persist guard keep one absurd figure
						// from bricking the vault; the shortfall event records the gap to the ledger.
						budgetSpent += actualCost;
					} finally {
						releaseLock();
					}
					// Finding-2 (RECON #4): serialized monotonic persist — never regresses.
					await persistSpend();
				}

				// Audit event
				const syntheticHash = createHash("sha256").update(transferId).digest("hex");
				let auditHash = syntheticHash;
				let llmAppended = false;
				try {
					const auditEvent = await audit.appendEvent({
						kind: "llm_call",
						actor: capture.actor,
						data: {
							model,
							cost: actualCost,
							settled,
							transferId,
							usageSource,
							// D5: the durable record. The receipt is a return value the
							// caller may drop on the floor; THIS is what an auditor reads,
							// so the four tiers and the rates that priced them belong here
							// too — a chain event that cannot be repriced is a number to
							// trust, not a reconciliation surface. Mirrors the receipt
							// exactly: same snapshot, same resolution.
							...usageAudit,
							// Present only when a fee was charged, and then the formula names it: every other record is
							// the bytes it always was.
							...(toolFees !== undefined ? { toolFees } : {}),
							// P1-1: the chain event keeps its FLAT shape — audit-event.v1
							// documents `data` as open and it already flattens the receipt's
							// meter. The receipt-side relocation was forced by receipt.v1's
							// CLOSED `meter` object, which has no counterpart here.
							// P1-2: its own frozen copy.
							appliedRates: copyAppliedRates(appliedRates),
							pricingTableVersion: PRICING_TABLE_VERSION,
							chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
							...(input.chunksDelivered != null ? { chunksDelivered: input.chunksDelivered } : {}),
							source: "headless",
							// The denomination, on the record: a local call is NOMINAL units, and a reader must not
							// have to guess it. Additive, like `ledgerPosted`.
							costBasis: rateInfo.costBasis,
							endpointClass: endpoint.class,
							...(ledgerPosted ? { ledgerPosted: true } : {}),
							// The posted amount the ledger REPORTED, equal to `cost` for a full post and lower for a capped one.
							// Absent when the settle path reported none (proxy mode, a custom engine resolving void), a dry run,
							// and records from before this field: such a record cannot say which it was. Additive.
							...(ledgerPosted && ledgerPostedAmount !== undefined
								? { postedAmount: ledgerPostedAmount }
								: {}),
							...costCenterAudit,
							...principalAudit,
							...jobAudit,
						},
					});
					auditHash = auditEvent.hash;
					llmAppended = true;
				} catch {
					callAuditDegraded = true;
				}

				// The implausible-usage report, like the truncation correction below, is appended AFTER the `llm_call` it
				// annotates: `verifyTransaction` resolves a transfer by the FIRST event carrying its transferId, so a report
				// written ahead of its `llm_call` would render the settled call as PENDING with no cost. Only after a
				// SUCCESSFUL append, for the same reason: a failed `llm_call` must not leave the annotation as the first event.
				if (implausibleRecord !== undefined && llmAppended) {
					await audit
						.appendEvent({
							kind: "usage_implausible",
							actor: capture.actor,
							data: { ...implausibleRecord, ...costCenterAudit, ...principalAudit, ...jobAudit },
						})
						.catch(() => {
							callAuditDegraded = true;
						});
				}

				// D4: the truncation correction, appended AFTER the `llm_call` it annotates
				// (see the capture at the POST above). Still advisory — a chain that cannot
				// take it degrades the receipt and NEVER unwinds a settlement that already
				// committed.
				if (shortfallRecord !== undefined) {
					await audit
						.appendEvent({
							kind: "settlement_shortfall",
							actor: capture.actor,
							data: {
								model,
								actual: actualCost,
								posted: shortfallRecord.posted,
								shortfall: shortfallRecord.shortfall,
								transferId,
								...costCenterAudit,
								...principalAudit,
								...jobAudit,
							},
						})
						.catch(() => {
							callAuditDegraded = true;
						});
				}

				// Daily-rotated receipt
				if (config.audit.rotation !== "none") {
					writeReceipt(
						vaultPath,
						{
							kind: "llm_call",
							subsystem: "headless",
							actor: capture.actor,
							data: {
								model,
								cost: actualCost,
								settled,
								transferId,
								...costCenterAudit,
								...principalAudit,
								...jobAudit,
							},
						},
						config.audit.indexLimit,
					);
				}

				// Pattern memory
				if (config.patterns.enabled) {
					const promptHash = createHash("sha256").update(transferId).digest("hex");
					await recordPattern(
						{
							promptHash,
							model,
							cost: actualCost,
							success: true,
						},
						join(vaultPath, VAULT_DIR),
					).catch(() => {});
				}

				// D7: the envelope snapshot is read AFTER the POST, so it reports what the
				// cost center actually holds now rather than in-memory arithmetic that
				// drifts the moment another process spends from the same envelope. It
				// observes; it never decides. A read that fails OMITS the block — this runs
				// after the money committed, and a report must never unwind or re-decide a
				// settlement. Both arguments come from the governor's capture, which is why
				// a settle running outside every `withCostCenter` scope — the normal case for
				// this governor — still names the right envelope, and why a caller cannot
				// point this read at an account their call never touched. It is a
				// POST-SETTLEMENT observation, so it is attached ONLY when `settled` — an
				// ambiguous settlement (POST rejected) leaves the transfer possibly still
				// pending, so the balance is transient; we do not even read the ledger then.
				const settledBudget = settled
					? envelopeReceiptBudget(
							capture.envelope,
							await snapshotEnvelopeRemaining(engine, isDryRun, capture.envelope),
						)
					: undefined;

				const receipt: TrustReceipt = {
					transferId,
					cost: actualCost,
					budgetRemaining: config.budget - budgetSpent - inFlightHoldTotal,
					auditHash,
					chainPath: join(VAULT_DIR, "audit"),
					receiptUrl: opts?.proxy != null ? `${VERIFY_URL_BASE}/${transferId}` : null,
					settled,
					model,
					provider: "headless",
					timestamp: new Date().toISOString(),
					usageSource,
					// D5: present exactly when a complete report's counts priced the call (see
					// `usageAudit`): the same snapshot the cost came from.
					...usageAudit,
					...(toolFees !== undefined ? { toolFees } : {}),
					// M2: endpoint classification + metering provenance (A6: computeMs is
					// OMITTED, never undefined, when absent/invalid).
					endpoint: { class: endpoint.class, runtime: endpoint.runtime },
					meter: {
						costBasis: rateInfo.costBasis,
						rateSource: rateInfo.rateSource,
						...(input.computeMs != null && Number.isFinite(input.computeMs) && input.computeMs >= 0
							? { computeMs: input.computeMs }
							: {}),
					},
					// D5: what the rates WERE, beside where they came from. Only this makes
					// a custom/local-model cost independently recomputable. A SIBLING of
					// `meter`, not a member of it — receipt.v1 closed `meter` to additions
					// (P1-1). P1-2: its own frozen copy.
					pricing: {
						appliedRates: copyAppliedRates(appliedRates),
						tableVersion: PRICING_TABLE_VERSION,
					},
					chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
					...(input.chunksDelivered != null ? { chunksDelivered: input.chunksDelivered } : {}),
					...(postedCost !== undefined ? { postedCost } : {}),
					...(settledBudget !== undefined ? { budget: settledBudget } : {}),
					...(callAuditDegraded ? { auditDegraded: true as const } : {}),
					...(proxyConn != null ? { proxyStub: true as const } : {}),
				};

				return receipt;
			} finally {
				settling.delete(transferId);
			}
		},

		async abort(auth: Authorization, error?: unknown): Promise<AbortOutcome> {
			// The handle's id, read ONCE and FIRST (see settle()).
			const transferId = auth.transferId;
			// Refused once destroy() has taken the remaining holds (see `sweeping`): the hold is
			// destroy()'s to end, and it voids and records it. Before any claim: no void, no
			// record. While destroy() drains, an abort runs as before and is waited for.
			if (sweeping) {
				return { aborted: false };
			}
			// Same lookup as settle, and the same reason: liveness and attribution come
			// from one internal record. Still idempotent-silent, unlike settle.
			// A settle owns this hold (from its claim to its end; see `settling`):
			// first terminal is settle. A concurrent abort must not void (TB may be
			// committing) and must not recordFailure / llm_call_failed — that would
			// trip the provider circuit for a call that is settling, not failing.
			if (settling.has(transferId)) {
				return { aborted: false };
			}
			// A settle that threw BEFORE POST has already claimed the
			// auth (deleted from activeAuths) but left the transfer PENDING.
			// Look there first, then in the claimed-but-never-POSTed set. A miss
			// in both is already posted, voided, or a transport-ambiguous POST
			// (counted fail-closed, already wrote settlement_ambiguous + llm_call)
			// — a cleanup abort must not throw, double-void, or look like an LLM
			// failure.
			let capture = activeAuths.get(transferId);
			if (capture !== undefined) {
				activeAuths.delete(transferId);
			} else {
				capture = unpostedHolds.get(transferId);
				if (capture === undefined) {
					return { aborted: false };
				}
				unpostedHolds.delete(transferId);
			}
			// Claimed, and in flight until its record starts: destroy() waits for it (see
			// `inFlight`). No second `settling` check here: nothing above awaits and settle()
			// marks its hold at its own claim, so it could never be true, and a return here
			// would orphan the claimed hold. No return from here on skips the void.
			inFlight.set(transferId, capture);
			try {
				// Only the session wallet's own in-flight exposure is released here; an
				// attributed hold never added to it (see authorize), and the VOID below is
				// what returns the envelope's funds.
				if (capture.sessionAccounted) {
					// Acquire mutex for budget atomicity
					const releaseLock = await budgetMutex.acquire();
					try {
						inFlightHoldTotal -= auth.estimatedCost;
					} finally {
						releaseLock();
					}
				}

				// Circuit breaker: failure
				const cb = breaker.get("headless" as never);
				cb.recordFailure();

				// VOID the pending hold. A failed void is named, never thrown: the hold's
				// accounting is released above, and the ledger's timeout returns its funds.
				let voidError: string | undefined;
				if (proxyConn != null && !isDryRun) {
					try {
						await proxyConn.void(auth.proxyTransferId ?? transferId);
					} catch {
						voidError = "proxy_void_failed";
					}
				} else if (engine != null && !isDryRun) {
					try {
						await engine.voidPendingSpend(transferId);
					} catch (err) {
						voidError = releaseVoidError(err);
					}
				}

				const outcome: AbortOutcome =
					voidError === undefined ? { aborted: true } : { aborted: true, voidError };

				// Audit the failure.
				// A1: an attributed hold leaves an attributed record on the VOID terminal
				// too — forensic continuity, so an auditor reconstructing a cost center's
				// history sees the calls that were held against it and released, not only
				// the ones that settled. Read from the capture, like settle: abort commonly
				// runs from a `catch` block outside the `withCostCenter` scope entirely, and
				// the handle it is handed there is caller-owned.
				// Out of `inFlight` in the same step as the append. Already gone means
				// destroy() reached its deadline first and recorded this hold: no second record.
				if (!inFlight.delete(transferId)) return outcome;
				await audit
					.appendEvent({
						kind: "llm_call_failed",
						actor: capture.actor,
						data: {
							model: auth.model,
							transferId,
							error:
								error instanceof Error
									? error.message.slice(0, 200)
									: error != null
										? String(error).slice(0, 200)
										: "aborted",
							source: "headless",
							...(voidError === undefined ? {} : { voidError }),
							...(capture.costCenter === undefined ? {} : { costCenter: capture.costCenter }),
							...(capture.principal === undefined ? {} : { principal: capture.principal }),
							...capture.jobAudit,
						},
					})
					.catch(() => {});
				return outcome;
			} finally {
				inFlight.delete(transferId);
			}
		},

		async release(
			auth: Authorization,
			reason?: string,
			opts?: { releaseClass?: ReleaseClass | undefined },
		): Promise<ReleaseOutcome> {
			// The handle's id, read ONCE and FIRST (see settle()).
			const transferId = auth.transferId;
			// So is the release class (a closed set): an invalid one is refused before any claim.
			const releaseClass = opts?.releaseClass;
			const classRefusal = releaseClassRefusal(releaseClass);
			if (classRefusal !== undefined) throw new TypeError(classRefusal);
			// Refused once destroy() has taken the remaining holds, before any claim, as abort() is.
			if (sweeping) {
				return { released: false };
			}
			// abort()'s claim discipline, step for step and for the same reasons: a hold a
			// settle owns (see `settling`) belongs to settle; a hold whose settle failed
			// before its POST is releasable again; a miss in both is already resolved. Only
			// the terminal's MEANING differs, and this one says whether it ended the hold.
			if (settling.has(transferId)) {
				return { released: false };
			}
			let capture = activeAuths.get(transferId);
			if (capture !== undefined) {
				activeAuths.delete(transferId);
			} else {
				capture = unpostedHolds.get(transferId);
				if (capture === undefined) {
					return { released: false };
				}
				unpostedHolds.delete(transferId);
			}
			// Claimed, and in flight until its record starts (see abort()).
			inFlight.set(transferId, releaseClass === undefined ? capture : { ...capture, releaseClass });
			try {
				// Exactly what abort() gives back, the same way: only the session wallet's own
				// in-flight exposure. An attributed hold never added to it.
				if (capture.sessionAccounted) {
					const releaseLock = await budgetMutex.acquire();
					try {
						inFlightHoldTotal -= auth.estimatedCost;
					} finally {
						releaseLock();
					}
				}

				// No circuit-breaker call, deliberately: a give-back is neither a failure nor a
				// success (see the interface).

				// VOID the pending hold. A hold the ledger already expired is done (the engine
				// says so). Any other refusal is recorded, never thrown: the hold's accounting
				// is released above, and the ledger's pending timeout returns its funds.
				let voidError: string | undefined;
				if (proxyConn != null && !isDryRun) {
					try {
						await proxyConn.void(capture.proxyTransferId ?? transferId);
					} catch {
						// A proxy's failure carries no cause this governor can read, an expiry
						// included. (Proxy mode is removed: `proxyConn` is always null.)
						voidError = "proxy_void_failed";
					}
				} else if (engine != null && !isDryRun) {
					try {
						await engine.voidPendingSpend(transferId);
					} catch (err) {
						voidError = releaseVoidError(err);
					}
				}

				const outcome: ReleaseOutcome =
					voidError === undefined ? { released: true } : { released: true, voidError };

				// A neutral terminal record (#204): what ended the hold and why, attributed
				// from the capture like every other terminal. Out of `inFlight` in the same
				// step as the append (see abort()).
				if (!inFlight.delete(transferId)) return outcome;
				await audit
					.appendEvent({
						kind: "hold_released",
						actor: capture.actor,
						data: {
							model: auth.model,
							transferId,
							reason: sanitizeReleaseReason(reason),
							source: "headless",
							...(releaseClass === undefined ? {} : { releaseClass }),
							...(voidError === undefined ? {} : { voidError }),
							...(capture.costCenter === undefined ? {} : { costCenter: capture.costCenter }),
							...(capture.principal === undefined ? {} : { principal: capture.principal }),
							...capture.jobAudit,
						},
					})
					.catch(() => {});
				return outcome;
			} finally {
				inFlight.delete(transferId);
			}
		},

		async recordUnheldSettlement(params: UnheldSettlementParams): Promise<UnheldSettlementOutcome> {
			// Caller input, read ONCE and FIRST, into plain locals (a getter runs here and nowhere else).
			const transferId = params.transferId;
			if (typeof transferId !== "string" || transferId.length === 0 || transferId.length > 256) {
				throw new TypeError(
					"recordUnheldSettlement: transferId must be a non-empty string (max 256)",
				);
			}
			const count = (v: unknown): number | undefined =>
				typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
			const counts = {
				inputTokens: count(params.inputTokens),
				outputTokens: count(params.outputTokens),
				cacheReadTokens: count(params.cacheReadTokens),
				cacheWriteTokens: count(params.cacheWriteTokens),
				cacheWrite1hTokens: count(params.cacheWrite1hTokens),
				chunksDelivered: count(params.chunksDelivered),
			};
			// Every remaining field is read ONCE into a local and validated from that local: a getter
			// that answers differently on a second read cannot get unchecked text onto the chain.
			const refusedTiers = materializeRefused(params.refused);
			// The search count, by the settle's own rule (`statedWebSearches`): one that cannot be used is left out, as
			// an unusable token count is above. Recorded, never priced. This record does not say how many responses its
			// counts sum, so the count is held to the most any settle can state.
			const searches = statedWebSearches(
				params.webSearches,
				params.webSearchSource,
				MAX_AGGREGATED_RESPONSES,
			);
			const rawComputeMs: unknown = params.computeMs;
			const computeMs =
				typeof rawComputeMs === "number" && Number.isFinite(rawComputeMs) && rawComputeMs >= 0
					? rawComputeMs
					: undefined;
			const rawUsageSource: unknown = params.usageSource;
			const usageSource =
				rawUsageSource === "provider" || rawUsageSource === "estimated"
					? rawUsageSource
					: undefined;
			// The settle path's own rule: an ISO-8601 UTC instant or nothing (an unusable one is dropped).
			const rawUsageTo: unknown = params.usageTo;
			const usageTo =
				typeof rawUsageTo === "string" && usageTimeRefusal(rawUsageTo) === undefined
					? rawUsageTo
					: undefined;
			const principal = capturePrincipal(params.principal);
			if (destroyed || sweeping) throw new Error("Governor has been destroyed");
			// A hold this governor still has is NOT unrecoverable: settle it. Includes one a settle,
			// abort or release is working on right now.
			if (
				activeAuths.has(transferId) ||
				unpostedHolds.has(transferId) ||
				settling.has(transferId) ||
				inFlight.has(transferId)
			) {
				return { outcome: "held", transferId };
			}
			const usage = Object.fromEntries(Object.entries(counts).filter(([, v]) => v !== undefined));
			const data = {
				transferIdHash: createHash("sha256").update(transferId).digest("hex"),
				reason: "no hold for this transferId: swept, restarted or already settled",
				source: "headless",
				...(Object.keys(usage).length === 0 ? {} : { usage }),
				...(searches === undefined || searches.refused !== undefined
					? {}
					: {
							webSearches: searches.count,
							...(searches.source === "counted" ? { webSearchSource: searches.source } : {}),
						}),
				// A refused tier is NOT zero usage: it is recorded as a flag with the raw figure when representable.
				...(refusedTiers === undefined || Object.keys(refusedTiers).length === 0
					? {}
					: { refused: refusedTiers }),
				...(usageSource === undefined ? {} : { usageSource }),
				...(computeMs === undefined ? {} : { computeMs }),
				...(usageTo === undefined ? {} : { usageTo }),
				...(principal === undefined ? {} : { principal }),
			};
			const key = createHash("sha256").update(JSON.stringify(data)).digest("hex");
			const first = unheldInFlight.get(key);
			if (first !== undefined) {
				// An identical retry while the first is still being appended shares its outcome (a
				// failure included): it never answers `recorded: false` for a record not yet on the chain.
				// ... and its degraded flag: a sharer is told the write it shared was degraded.
				const shared = await first;
				return shared.degraded
					? { outcome: "unrecoverable", recorded: false, auditDegraded: true }
					: { outcome: "unrecoverable", recorded: false };
			}
			const earlierDegraded = unheldRecorded.get(key);
			if (earlierDegraded !== undefined) {
				return earlierDegraded
					? { outcome: "unrecoverable", recorded: false, auditDegraded: true }
					: { outcome: "unrecoverable", recorded: false };
			}
			// Each record is an fsync'd append: bound them per window so a client minting unknown ids
			// cannot grow the chain without limit. Refused, never dropped: the caller sees it.
			const now = performance.now();
			while (
				unheldWindow.length > 0 &&
				now - (unheldWindow[0] as number) >= UNHELD_RECORD_WINDOW_MS
			) {
				unheldWindow.shift();
			}
			if (unheldWindow.length >= UNHELD_RECORD_BURST) {
				throw new UnheldSettlementRateLimitedError(
					UNHELD_RECORD_WINDOW_MS - (now - (unheldWindow[0] as number)),
				);
			}
			unheldWindow.push(now);
			// A rejected append has not necessarily written nothing: the writer fsyncs the event, THEN its
			// sidecar, and records the event's hash on a rejection that came after the event was durable.
			// Then the record IS on the chain: it counts as recorded, and the retry must not write it a
			// second time. (Sharers of an in-flight append see the same outcome.)
			// The rejection is still a DEGRADED write (the sidecar failed), and the caller is told so: a
			// record that is on the chain but whose writer reported a failure is not the same answer as a
			// clean one.
			const append: Promise<{ degraded: boolean }> = audit
				.appendEvent({ kind: "settlement_unrecoverable", actor: "local", data })
				.then(
					() => ({ degraded: false }),
					(err: unknown) => {
						if (readDurableEventHash(err) === undefined) throw err;
						return { degraded: true };
					},
				);
			unheldInFlight.set(key, append);
			let degraded: boolean;
			try {
				degraded = (await append).degraded;
			} finally {
				unheldInFlight.delete(key);
			}
			unheldRecorded.set(key, degraded);
			if (unheldRecorded.size > UNHELD_RECORD_MEMORY) {
				const oldest = unheldRecorded.keys().next().value;
				if (oldest !== undefined) unheldRecorded.delete(oldest);
			}
			return degraded
				? { outcome: "unrecoverable", recorded: true, auditDegraded: true }
				: { outcome: "unrecoverable", recorded: true };
		},

		destroy(): Promise<void> {
			// Idempotent by promise, not by flag: a second caller (the server's pool, after a signal
			// handler already began this teardown) waits for the SAME teardown, so the void and the
			// records it writes have landed when this resolves. A bare return here let a caller treat a
			// teardown that had only begun as finished, and the process exit under it.
			destroying ??= tearDown();
			return destroying;
		},

		/**
		 * REPORTING ONLY, and the failure policy is the whole design (A8).
		 *
		 * This is the MIRROR of `snapshotEnvelopeRemaining`: same read, never throws,
		 * because nothing downstream decides anything from it. It is deliberately the
		 * OPPOSITE of `preflightEnvelopeRemaining` (A2), which REFUSES an attributed
		 * authorize when the same read fails — there the number feeds the policy gate,
		 * so degrading it would clear a call against a wallet the money never came
		 * from. Here the number goes into a scarcity hint a model reads; an
		 * unreachable ledger must cost the caller a paragraph of prose, never a
		 * denied or delayed call. DO NOT UNIFY THE TWO.
		 *
		 * Only the awaited `lookupBalances` is inside the catch. The pre-I/O doors
		 * above it are caller bugs and throw, and the `envelopeStatusFrom` mapping
		 * below it stays OUTSIDE — a non-finite `periodStartMs` propagates exactly as
		 * it does from core `budgetContext`, rather than collapsing every envelope's
		 * report into an empty array the caller cannot diagnose.
		 */
		async budgetContext(envelopes: EnvelopeDescriptor[]): Promise<EnvelopeStatus[]> {
			// Cheapest door first, and the only one that needs no ledger identity.
			assertEnvelopeCap(envelopes);

			// No parentUserId ⇒ no envelope account is derivable. Unlike `authorize()`'s
			// D1 throw, nothing is about to spend here, so there is nothing to refuse:
			// a governor with no ledger identity simply has no envelopes to report on.
			// It also has to be settled BEFORE the per-descriptor door, which validates
			// each cost center against a parent.
			const parentUserId = config.parentUserId;
			if (parentUserId === undefined) return [];

			assertDistinctValidCostCenters(parentUserId, envelopes);

			// dryRun has no engine at all; an injected engine may predate `lookupBalances`.
			if (isDryRun || engine == null || engine.lookupBalances === undefined) return [];

			// ONE clock read for the whole batch, so two envelopes in one response never
			// disagree about "now" — the same rule core `budgetContext` follows.
			const clock = Date.now();
			const accountIds = envelopes.map((envelope) =>
				TrustTBClient.deriveCostCenterAccountId(parentUserId, envelope.costCenter),
			);

			let balances: Map<bigint, number>;
			try {
				balances = await engine.lookupBalances(accountIds);
			} catch {
				return [];
			}

			// An id the ledger omitted reads as 0 — never-allocated and fully-reclaimed
			// are the same observable state.
			return envelopes.map((envelope, i) =>
				envelopeStatusFrom(envelope, balances.get(accountIds[i] as bigint) ?? 0, clock),
			);
		},

		estimateCost(model: string, inputTokens: number, outputTokens: number): number {
			return estimateCost(model, inputTokens, outputTokens, customRates);
		},

		estimateInputTokens(messages: unknown[]): number {
			return estimateInputTokens(messages);
		},

		budgetRemaining(): number {
			return config.budget - budgetSpent - inFlightHoldTotal;
		},
	};

	// Safety net: clean up on process exit (use once to avoid listener accumulation). Off when the
	// host owns shutdown (`installSignalHandlers: false`): two owners of one signal race, and the
	// loser's exit can cut the winner's teardown short.
	if (installSignalHandlers) {
		const cleanupHandler = (): void => {
			if (!destroyed) {
				governor.destroy().catch(() => {});
			}
		};
		process.once("beforeExit", cleanupHandler);
		process.once("SIGTERM", cleanupHandler);
		process.once("SIGINT", cleanupHandler);
	}

	// The budget this governor ENFORCES, recorded for vault readers (the ledger UI, inspect, health, report): they see
	// only the vault, and the budget may have come from opts, a config file outside it, or the default. Registered LAST,
	// once the governor is fully initialised: a start that fails later (an invalid policy) enforces nothing and must not
	// replace the record of a governor that is running. Published here, at the start: a vault with no record (a new one,
	// or one only an earlier release wrote) gets this governor's budget now, not at its first call. An existing record
	// is replaced only while this process holds the vault's writer lock (from the first successful append), so a process
	// that never gets the lock never overwrites the holder's record.
	// Advisory: it never throws, and a failed write removes any earlier record rather than leave a stale one.
	enforcedBudget = registerEnforcedBudget(join(vaultBase, VAULT_DIR), config.budget, () =>
		audit.lockOwner?.(),
	);

	return governor;
}
