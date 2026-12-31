// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * trust() — Two-Phase Lifecycle Wrapper
 *
 * The convergence point of the usertrust SDK. Wires together:
 *   - LLM client detection (duck typing)
 *   - TigerBeetle ledger (PENDING → POST/VOID)
 *   - SHA-256 hash-chained audit trail
 *   - Policy gate (12-operator rule engine)
 *   - PII detection
 *   - Circuit breaker (per-provider)
 *   - Pattern memory (prompt hashing)
 *   - Proxy mode (remote governance)
 *
 * Failure modes (Spec Section 15):
 *   15.1 — LLM succeeds, POST fails → settled: false, settlement_ambiguous audit
 *   15.2 — LLM fails (retryable) → void pending hold, propagate error
 *   15.3 — Audit write fails after POST → auditDegraded flag, still return response
 *   15.4 — TigerBeetle unreachable → LedgerUnavailableError, do NOT forward
 *
 * Usage:
 * ```ts
 * const client = await trust(new Anthropic(), { dryRun: true, budget: 50_000 });
 * const { response, receipt } = await client.messages.create({ ... });
 * await client.destroy();
 * ```
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { types as utilTypes } from "node:util";
import { CreateTransferStatus } from "tigerbeetle-node";
import {
	type AuditWriter,
	openSharedAuditWriter,
	releaseAuditWriterForTeardown,
} from "./audit/chain.js";
import {
	appendDenialEvent,
	attachDenialAudit,
	classifyPolicyDenial,
	type DenialRecord,
	isGovernanceDenial,
	toDenialRuleRefs,
} from "./audit/denial-events.js";
import { writeReceipt } from "./audit/rotation.js";
import { costCenterUserId } from "./budget/allocation.js";
import { type CostCenterAttribution, getCurrentCostCenter } from "./budget/attribution.js";
import {
	type EnforcedBudgetRegistration,
	registerEnforcedBudget,
} from "./budget/effective-record.js";
import { computeRunway, runwayHours } from "./budget/runway.js";
import {
	detachedArgs,
	googleHttpOptionsAtCallStart,
	guardedGet,
	type MethodBoundary,
	movedClientOptions,
	movedRequestError,
	movedRequestOptions,
	rawClientStandIn,
	refuseWrites,
	transportChangedError,
	transportOptionKeys,
	UNGOVERNED_CALL_KIND,
	ungovernedMethodError,
	unserializableRequestError,
	validateAllowUngoverned,
} from "./default-deny.js";
import { classifyEndpoint, detectClientKind } from "./detect.js";
import { googleClientIsVertexAI, runGovernedAfc } from "./google-afc.js";
import {
	errorClass,
	type GoogleMethod,
	type GooglePipeline,
	type PinnedHttpOptions,
	resolveGooglePipeline,
	snapshotGoogleRequest,
} from "./google-request.js";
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
	costFromRatesUnfloored,
	holdInputRate,
	holdInputTokens,
	holdOutputTokens,
	holdTierRates,
	PRICING_TABLE_VERSION,
	promptTokenCount,
	type RateResolution,
	resolveAppliedRates,
	resolveRates,
	serializeRequest,
	supported1hTokens,
	warnCacheRateMigration,
	warnUnknownModel,
} from "./ledger/pricing.js";
import {
	largerWebSearchReading,
	planWebSearch,
	providerOwnsModel,
	readStreamWebSearches,
	readWebSearches,
	TOOL_FEES_CHARGE_FORMULA,
	type ToolFeeProvider,
	type WebSearchReading,
	webSearchFees,
	webSearchSettleRate,
	withRefusedToolUse,
} from "./ledger/tool-fees.js";
import {
	fromAnthropicUsage,
	fromProviderResponse,
	type ImplausibleChecks,
	implausibleUsageData,
	incompleteReportCost,
	isUsableCount,
	MAX_PLAUSIBLE_TOKENS_PER_TIER,
	mergeImplausible,
	publishableUsageFields,
	sanitizeUsage,
	type UsageTier,
	type UsageWireShape,
	withImplausible,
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
import { detectInjection } from "./policy/injection.js";
import { builtInAborted, detectPII, type PIIDetection, redactPII } from "./policy/pii.js";
import {
	detectContentPII,
	redactContent,
	reportUnlistedFields,
	requestSchema,
	scanContent,
} from "./policy/pii-content.js";
import type { ProxyConnection } from "./proxy.js";
import { CircuitBreakerRegistry } from "./resilience/circuit.js";
import { isRealAbortSignal } from "./shared/abort-signal.js";
import { DEFAULT_BUDGET, LEDGER_HOLD_TIMEOUT_MS, VAULT_DIR } from "./shared/constants.js";
import { mkdirPrivate, PRIVATE_FILE_MODE, securePrivateVault } from "./shared/private-fs.js";
import { inSpendFileTurn, saveBeforeClose } from "./shared/spend-file.js";
import { isPersistableSpend } from "./shared/spend-guard.js";
import { governorVaultBase } from "./shared/vault-base.js";

/** Base URL for receipt verification links (used in proxy mode). */
const VERIFY_URL_BASE = "https://verify.usertrust.dev";

import { createAnomalyDetector } from "./anomaly/detector.js";
import type { AnomalyChunkEvent } from "./anomaly/types.js";
import {
	AnomalyError,
	AuditDegradedError,
	InsufficientBalanceError,
	LedgerUnavailableError,
	PendingEntryNotFoundError,
	PolicyDeniedError,
	SpendLedgerUnreadableError,
	TaskLimitConflictError,
	TaskLimitExceededError,
} from "./shared/errors.js";
import { trustId } from "./shared/ids.js";
import type { PrincipalLedgerTags } from "./shared/principal.js";
import type {
	ActionDescriptor,
	EndpointInfo,
	GovernedActionResult,
	LLMClientKind,
	TrustConfig,
	TrustedResponse,
	TrustReceipt,
} from "./shared/types.js";
import { TrustConfigSchema } from "./shared/types.js";
import {
	type ChunkObservation,
	createGovernedStream,
	type GovernedStream,
	type StreamCompletion,
} from "./streaming.js";

// ── Public types ──

export interface TrustOpts {
	/** Path to usertrust.config.json. Defaults to `.usertrust/usertrust.config.json`. */
	configPath?: string;
	/**
	 * Remote proxy URL.
	 * @deprecated Proxy mode is not yet implemented. Passing this option
	 * will throw an error. Use dryRun mode for testing.
	 */
	proxy?: string;
	/**
	 * API key for the proxy.
	 * @deprecated Proxy mode is not yet implemented.
	 */
	key?: string;
	/** Token budget override. */
	budget?: number;
	/**
	 * Tier override: overrides `tier` in the config file (`"free" | "mini" | "pro" | "mega" | "ultra"`, see
	 * `TrustConfigSchema.tier`). It is the tier policy rules that match on `tier` are evaluated at. Any
	 * other value is refused when the client is built.
	 */
	tier?: string;
	/**
	 * PII enforcement override: overrides `pii` in the config file
	 * (`"redact" | "warn" | "block" | "off"`, see `TrustConfigSchema.pii`). Any
	 * other value is refused by name at construction.
	 *
	 * SECURITY: TRUSTED-OPERATOR input, same boundary as budget/scope — never
	 * derive it from end-user or request data: a request that could choose its
	 * own PII mode could turn `block` off.
	 */
	pii?: TrustConfig["pii"] | undefined;
	/**
	 * This governor's ledger identity — the parent half of the
	 * `(parentUserId, costCenter)` tuple every cost-center envelope account is
	 * derived from. Overrides `parentUserId` in the config file, and is validated
	 * by the same rule at construction (see `TrustConfigSchema.parentUserId`).
	 *
	 * SECURITY: TRUSTED-OPERATOR input, same boundary as budget/customRates —
	 * never derive it from end-user or request data.
	 */
	parentUserId?: string | undefined;
	/**
	 * Operator-declared policy scopes this governor's calls run under.
	 * Overrides `scope` in the config file, and is validated by the same
	 * charset at construction (see `TrustConfigSchema.scope`).
	 *
	 * SECURITY: TRUSTED-OPERATOR input, same boundary as budget/parentUserId —
	 * never derive it from end-user or request data. `scopePatterns` rules
	 * match THIS value; a request-body `scope` is stripped and ignored.
	 */
	scope?: string[] | undefined;
	/**
	 * Dry-run mode — skips TigerBeetle, audit-chain-only.
	 * Also enabled by USERTRUST_DRY_RUN=true env var.
	 */
	dryRun?: boolean;
	/** Vault directory override (default: cwd). */
	vaultBase?: string;
	/**
	 * Explicit endpoint classification override (M2) — wins over config.endpoints
	 * matchers and loopback autodetect. TRUSTED-OPERATOR input, same trust
	 * boundary as budget/customRates: never derive it from end-user or request
	 * data (A10).
	 */
	endpoint?: Partial<EndpointInfo> | undefined;
	/**
	 * SDK methods to let through UNGOVERNED, by the path the refusal names
	 * (`"embeddings.create"`, `"beta.threads.runs.create"`, `"files.upload"`). Every other method
	 * usertrust does not govern and does not list as free is refused (`default-deny.ts`). A
	 * listed method runs on the raw SDK resource with no hold, no budget check, no PII scan and
	 * no cost, and each call appends an `ungoverned_call` event (`{ method, provider }`).
	 * Validated at creation: an array of non-empty strings, none free, none governed, and none
	 * reaching the SDK's raw client.
	 *
	 * SECURITY: TRUSTED-OPERATOR input, same boundary as budget — never derive it from end-user
	 * or request data.
	 */
	allowUngoverned?: string[] | undefined;
	/**
	 * Inject a mock/test engine. When set, used instead of TigerBeetle.
	 * Primarily for testing failure modes.
	 * @internal
	 */
	_engine?: TrustEngine | null;
	/**
	 * Inject a mock/test audit writer. When set, used instead of real audit.
	 * @internal
	 */
	_audit?: AuditWriter;
}

/**
 * Every key `TrustOpts` declares, and no other: the allow-list `trust()` checks
 * its runtime options against (`readOwnOptions`). Typed as a `Record` over
 * `keyof TrustOpts`, so a field added to TrustOpts without a row here, or a row
 * TrustOpts does not declare, fails to compile: the two cannot drift.
 * @internal
 */
export const TRUST_OPTS_KEYS: Readonly<Record<keyof TrustOpts, true>> = {
	configPath: true,
	proxy: true,
	key: true,
	budget: true,
	tier: true,
	pii: true,
	parentUserId: true,
	scope: true,
	dryRun: true,
	vaultBase: true,
	endpoint: true,
	allowUngoverned: true,
	_engine: true,
	_audit: true,
};

/**
 * The config-file settings an option overrides. Every other config setting is
 * read from the file only, and passing it as an option is refused by name.
 */
const CONFIG_OVERRIDE_KEYS = [
	"budget",
	"tier",
	"pii",
	"parentUserId",
	"scope",
] as const satisfies readonly (keyof TrustOpts & keyof TrustConfig)[];

/** Options whose value is one of a closed set the config schema declares. */
const ENUM_OVERRIDE_KEYS = [
	"pii",
] as const satisfies readonly (typeof CONFIG_OVERRIDE_KEYS)[number][];

/**
 * Accepted (no refusal) but never advertised in a refusal's list: `proxy` and
 * `key` are deprecated.
 */
const UNADVERTISED_OPTS = new Set(["proxy", "key"]);

/**
 * The options that override config-file values, ready to spread over the file's
 * contents before `TrustConfigSchema.parse` validates the result. Undefined
 * options are left out, so the file's (or the schema's default) value stands.
 * Only OWN properties are read, the same keys `readOwnOptions` checks, so an
 * inherited value can never be applied without having been checked. Shared by
 * `trust()` and `createGovernor()` so the two cannot override differently.
 * @internal
 */
export function trustConfigOverrides(opts: TrustOpts | undefined): Record<string, unknown> {
	const overrides: Record<string, unknown> = {};
	if (opts === undefined) return overrides;
	for (const key of CONFIG_OVERRIDE_KEYS) {
		const value = Object.hasOwn(opts, key) ? opts[key] : undefined;
		if (value !== undefined) overrides[key] = value;
	}
	return overrides;
}

/** A caller-supplied key or value, quoted for an error message: clipped, control characters escaped. */
function quoteForRefusal(value: unknown): string {
	if (value === null) return "null";
	return typeof value === "string" ? JSON.stringify(value.slice(0, 64)) : `of type ${typeof value}`;
}

/**
 * Whether `proto` is some realm's `Object.prototype`: the root of a plain
 * object's chain. Decided by shape, not by identity with THIS realm's
 * `Object.prototype`, so a plain object made in another realm (`node:vm`, a
 * worker's structured data, an iframe) is not refused for inheriting
 * `toString`. A null-rooted prototype counts as the root only when it also
 * looks like one (its own `constructor` is a function whose `prototype` is it,
 * and it has its own `hasOwnProperty`), because a bare
 * `Object.create(null, { pii: … })` prototype treated as the root would have
 * its keys skipped, and dropped in silence. Read through property descriptors,
 * so no getter runs.
 */
function isRootObjectPrototype(proto: object): boolean {
	if (Object.getPrototypeOf(proto) !== null) return false;
	const ctor = Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
	const hasOwn = Object.getOwnPropertyDescriptor(proto, "hasOwnProperty")?.value;
	return (
		typeof ctor === "function" &&
		Object.getOwnPropertyDescriptor(ctor, "prototype")?.value === proto &&
		typeof hasOwn === "function"
	);
}

/**
 * Every property name the options object inherits from its prototype chain
 * below the root `Object.prototype` of whichever realm made it (`constructor`
 * aside), enumerable or not.
 */
function inheritedOptionNames(opts: object): string[] {
	const names = new Set<string>();
	for (
		let proto: object | null = Object.getPrototypeOf(opts);
		proto !== null && !isRootObjectPrototype(proto);
		proto = Object.getPrototypeOf(proto)
	) {
		for (const name of Object.getOwnPropertyNames(proto)) {
			if (name !== "constructor" && !Object.hasOwn(opts, name)) names.add(name);
		}
	}
	return [...names];
}

/**
 * Check a runtime options object and return the copy `fn` reads from.
 * `misplaced` names options another entry point takes, each with the reason
 * this one refuses it, so the refusal says why rather than "unknown".
 *
 * Refuses, by name, every option `fn` does not declare. TypeScript already
 * rejects an unknown key in an object literal, but a JavaScript caller (or one
 * that spreads an untyped object) gets no such check: before this, an option
 * such as `{ circuitBreaker: … }`, or a misspelt `{ pi: "block" }`, was dropped
 * in silence and the call ran on the config file's values. A `pii` value the
 * schema does not allow is refused here too, by name, rather than as a schema
 * error deep in construction. Thrown before anything is read or created.
 *
 * The check and the reads must see the same keys, or one of them is silent: a
 * key the check skips is dropped, and a key the reads reach through the
 * prototype is applied unchecked. So every own string key is checked,
 * enumerable or not, any key inherited from below `Object.prototype` is
 * refused by name rather than applied, and the caller reads only the returned
 * copy of the own properties (null prototype, each read once, so a getter
 * cannot answer the check and the governor differently).
 *
 * The copy is read through each property's OWN descriptor, never by ordinary
 * property access: a getter runs while the copy is made, and one that deleted a
 * later own property would otherwise let that read resolve through the
 * prototype to a value the check never saw (an own `pii: "block"` shadowing an
 * inherited `"off"`). So a property that vanished while the copy was made, or
 * one a getter added, is refused by name: nothing is applied unchecked.
 * @internal
 */
export function readOwnOptions<O extends object>(
	fn: string,
	opts: O | undefined,
	allowed: Readonly<Record<keyof O, true>>,
	misplaced: Readonly<Record<string, string>> = {},
): O | undefined {
	// Only an omitted (undefined) argument means "no options", as the signature
	// says (`opts?:`); `null` is refused like any other non-object, never read as
	// "use the file's values".
	if (opts === undefined) return undefined;
	if (opts === null || typeof opts !== "object" || Array.isArray(opts)) {
		throw new TypeError(`${fn}: options must be an object, got ${quoteForRefusal(opts)}`);
	}
	const own = Object.getOwnPropertyNames(opts);
	const problems = [
		...own
			.filter((key) => !Object.hasOwn(allowed, key))
			.map((key) =>
				Object.hasOwn(misplaced, key)
					? `option ${quoteForRefusal(key)} ${misplaced[key]}`
					: `unknown option ${quoteForRefusal(key)}${
							Object.hasOwn(TrustConfigSchema.shape, key)
								? " (set it in .usertrust/usertrust.config.json)"
								: ""
						}`,
			),
		...inheritedOptionNames(opts).map(
			(key) =>
				`option ${quoteForRefusal(key)} is inherited from the options object's prototype (pass it as an own property)`,
		),
	];
	if (problems.length > 0) {
		const accepted = Object.keys(allowed)
			.filter((key) => !key.startsWith("_") && !UNADVERTISED_OPTS.has(key))
			.sort();
		throw new TypeError(
			`${fn}: ${problems.join("; ")}. ${fn} accepts only: ${accepted.join(", ")}.`,
		);
	}
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of own) {
		const descriptor = Object.getOwnPropertyDescriptor(opts, key);
		if (descriptor === undefined) {
			throw new TypeError(
				`${fn}: option ${quoteForRefusal(key)} was removed while the options were being read`,
			);
		}
		copy[key] = "value" in descriptor ? descriptor.value : descriptor.get?.call(opts);
	}
	const added = Object.getOwnPropertyNames(opts).filter((key) => !own.includes(key));
	if (added.length > 0) {
		throw new TypeError(
			`${fn}: ${added.map((key) => `option ${quoteForRefusal(key)} was added while the options were being read`).join("; ")}`,
		);
	}
	for (const key of ENUM_OVERRIDE_KEYS) {
		const value = copy[key];
		if (value === undefined) continue;
		const values: readonly string[] = TrustConfigSchema.shape[key].unwrap().options;
		if (typeof value !== "string" || !values.includes(value)) {
			throw new TypeError(
				`${fn}: invalid option ${key} ${quoteForRefusal(value)}: expected one of ${values.map((v) => `"${v}"`).join(", ")}`,
			);
		}
	}
	return copy as O;
}

/** Minimal engine interface for two-phase spend lifecycle. */
export interface TrustEngine {
	/**
	 * Reserve `amount` as a PENDING debit.
	 *
	 * `debitAccountId` is an ALREADY-DERIVED cost-center envelope account: the
	 * derivation stays in the governor, beside the other authorize-time captures,
	 * so `TrustTBClient.deriveCostCenterAccountId` keeps the small, audited
	 * call-site count the "one static" invariant depends on. Omitted → the
	 * session holding wallet, i.e. exactly the pre-envelope behaviour.
	 */
	spendPending(params: {
		transferId: string;
		amount: number;
		debitAccountId?: bigint | undefined;
		/**
		 * The principal's `user_data` tags (`principalLedgerTags`), written on the
		 * PENDING hold. TigerBeetle copies a zero `user_data` on post/void from the
		 * pending transfer, so the settlement inherits them natively. Reporting only:
		 * they never select an account. Omitted → all zero, exactly as before.
		 */
		userData?: PrincipalLedgerTags | undefined;
		/**
		 * The ledger's pending timeout for this hold, in whole seconds: the life the
		 * authorize asked for (`AuthorizeParams.holdTtlMs`). Omitted → `LEDGER_HOLD_TIMEOUT_MS`.
		 */
		timeoutSeconds?: number | undefined;
		/**
		 * The task this hold is made inside (`withTaskLimit`), already ensured on this engine
		 * (`ensureTaskLimit`). The hold becomes a linked pair: the payer leg is the hold above,
		 * unchanged, and the limit leg debits the task's account by the same amount, with the same
		 * timeout. A limit-leg refusal is a TaskLimitExceededError. Omitted: today's single hold.
		 */
		taskLimit?: { key: bigint; rootKey: bigint; taskId: string; limit: number } | undefined;
	}): Promise<{ transferId: string }>;
	/**
	 * Settle a PENDING hold. `actualAmount` is CAPPED at the reserved amount —
	 * TigerBeetle rejects (never caps) a post above the pending transfer — and the
	 * truncation is reported back as `shortfall` for the governor to audit as
	 * `settlement_shortfall`. Omitting `actualAmount` posts the full pending
	 * amount. An engine that returns `void` (injected test engines) is treated as
	 * posted-in-full with zero shortfall.
	 */
	postPendingSpend(
		transferId: string,
		actualAmount?: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: load-bearing — an injected engine declaring `Promise<void>` must stay assignable, and `void` is the only member type that accepts it; `undefined` would reject every one.
	): Promise<{ posted: number; shortfall: number } | void>;
	voidPendingSpend(transferId: string): Promise<void>;
	/** Void all remaining pending transfers on destroy. */
	voidAllPending?(): Promise<void>;
	/**
	 * Read `available` for each account, missing accounts ABSENT from the map — the
	 * batch semantics of `TrustTBClient.lookupBalances`, which this delegates to
	 * verbatim in both factories. It is the governor's ONLY window onto a
	 * cost-center envelope's balance: the TigerBeetle client lives inside the engine
	 * closure, so without this seam the policy gate could not see the envelope it is
	 * about to authorize a spend from, and a settled receipt could not report it.
	 *
	 * REPORTING ONLY — never enforcement. Nothing decides whether money may move
	 * from what this returns; TigerBeetle's atomic rejection of the hold is the
	 * whole enforcement, so a stale read can only under-deny and no check-then-act
	 * enters the money path.
	 *
	 * OPTIONAL only because the interface predates it and an injected test engine
	 * may omit it. BOTH `createTBEngine` factories implement it — an engine that
	 * places an attributed hold and cannot report the envelope it debited is
	 * refused at authorize with `LedgerUnavailableError`, exactly like a read that
	 * threw (A2). Falling back to session-scoped numbers is NOT an option: the
	 * overshoot rule would then clear the call against the holding wallet while the
	 * hold debits the envelope, and the policy record would name a wallet the money
	 * never came from.
	 */
	lookupBalances?(accountIds: bigint[]): Promise<Map<bigint, number>>;
	/**
	 * Give a task its limit on the ledger, or confirm it has it, and return its key. A task id
	 * names one limit: another limit for a known task is TaskLimitConflictError, from this
	 * engine's cache without I/O or from the ledger's own answer. OPTIONAL so injected test engines
	 * stay assignable; both `createTBEngine` factories implement it, and a controller refuses a
	 * call inside a task when its engine lacks it.
	 */
	ensureTaskLimit?(p: {
		namespace: string;
		taskId: string;
		limit: number;
	}): Promise<{ key: bigint }>;
	/**
	 * Read a task's limit, spent and held amounts from its account, or `undefined` when the
	 * account does not exist. REPORTING ONLY, like `lookupBalances`.
	 */
	lookupTaskLimit?(
		key: bigint,
	): Promise<{ limit: number; spent: number; held: number } | undefined>;
	destroy?(): void;
	/**
	 * `destroy()`, asynchronously, made safe for a ledger client the cluster evicted while it
	 * was idle. A governor's teardown calls this when the engine has it, and `destroy()`
	 * otherwise. OPTIONAL because an injected engine may omit it; both `createTBEngine`
	 * factories implement it.
	 */
	close?(): Promise<void>;
}

// ── F5: governed-surface type rewrites ────────────────────────────────────────
// The runtime proxy makes Anthropic `messages.create` / `beta.messages.create`
// resolve to the `{ response, receipt }` envelope, makes `messages.stream` /
// `beta.messages.stream` ASYNC (they authorize before forwarding) with a
// `.receipt` promise hung off the returned MessageStream, and makes
// `messages.parse` / `beta.messages.parse` return the parsed message with a
// settled `.receipt`. These mapped types make the EXPORTED TrustedClient type
// match that runtime contract, so a consumer using the old bare-`Message` or
// sync `const s = client.messages.stream(...)` patterns gets a compile error.
//
// The same envelope rewrite covers the other two providers' governed `create`
// surfaces: OpenAI `chat.completions.create` and (feature-detected)
// `responses.create` via buildOpenAIProxy, and Google `models.generateContent`
// via buildGoogleProxy. Neither is a special case — both route through the same
// interceptCall, and a streaming call on either reaches the GENERIC
// `Symbol.asyncIterator` branch that returns createGovernedStream's wrapper, not
// the Anthropic `stream-helper` graft. Google `models.generateContentStream` takes
// that same generic branch, but its trap unwraps the envelope and resolves to the
// governed stream itself (GovernedStreamMethod), so the SDK call shape survives.
// Everything else on those resources is ungoverned (see detect.ts's boundary block).
// On every provider the runtime refuses it unless it is free or listed in
// `allowUngoverned` (default-deny.ts), and the types leave it untouched: a refused
// method keeps its SDK signature, so a method listed in `allowUngoverned` types as the SDK's
// own. On a Google client the billable methods #326 named (GOOGLE_REFUSED_METHODS) keep
// their tailored runtime hint, and their SDK signature like every other refused method.

/** `stream` becomes `(...args) => Promise<MessageStream & { receipt: Promise<TrustReceipt> }>`. */
type GovernedStreamMethod<F> = F extends (...args: infer A) => infer R
	? (...args: A) => Promise<Awaited<R> & { receipt: Promise<TrustReceipt> }>
	: F;

/** `parse` becomes `(...args) => Promise<ParsedMessage & { receipt: TrustReceipt }>`. */
type GovernedParseMethod<F> = F extends (...args: infer A) => infer R
	? (...args: A) => Promise<Awaited<R> & { receipt: TrustReceipt }>
	: F;

/**
 * The `response` inside a governed `create` envelope. The runtime discriminates
 * on `Symbol.asyncIterator in response` (interceptCall): an iterable provider
 * response is wrapped by `createGovernedStream(...)` and the WRAPPER goes into
 * the envelope — an `AsyncIterable` with a `.receipt` promise, NOT the SDK's
 * raw `Stream` (no `tee()`/`controller`/`toReadableStream()`). On that path the
 * envelope's own `receipt` is the ESTIMATED receipt; the settled one arrives on
 * `response.receipt` — which `GovernedStream` already expresses. Non-iterable
 * responses pass through unchanged. Distributes over the base overload's union,
 * so `Stream<RawMessageStreamEvent> | Message` becomes
 * `GovernedStream<RawMessageStreamEvent> | Message`.
 */
type GovernedResponseOf<T> = T extends AsyncIterable<infer E> ? GovernedStream<E> : T;

/**
 * `create` becomes `(...args) => Promise<{ response, receipt }>`, per overload.
 * The Anthropic SDK declares three `create` overloads (non-streaming, streaming,
 * base); a bare `F extends (...args) => R` conditional infers only the LAST one,
 * which would collapse `create({ stream: true })`'s response to the base union.
 * The cascade matches the overload list positionally (3, then 2, then 1) and
 * rewrites each signature, preserving its response type inside the envelope —
 * matching the runtime, where interceptCall resolves BOTH paths with
 * `{ response, receipt }` (see the `create` trap in buildAnthropicMessagesProxy;
 * on the streaming path `response` is createGovernedStream's wrapper, mapped by
 * GovernedResponseOf above).
 * A single-signature `create` unifies into the 3-pattern as three identical
 * signatures, which resolves identically at every call site. Scoped to the SDK's
 * current 3-overload shape; the real-SDK block in
 * tests/govern/trusted-client-types.test-d.ts is the drift alarm if upstream
 * adds a fourth.
 */
type GovernedCreateMethod<F> = F extends {
	(...args: infer A1): infer R1;
	(...args: infer A2): infer R2;
	(...args: infer A3): infer R3;
}
	? {
			(...args: A1): Promise<{ response: GovernedResponseOf<Awaited<R1>>; receipt: TrustReceipt }>;
			(...args: A2): Promise<{ response: GovernedResponseOf<Awaited<R2>>; receipt: TrustReceipt }>;
			(...args: A3): Promise<{ response: GovernedResponseOf<Awaited<R3>>; receipt: TrustReceipt }>;
		}
	: F extends {
				(...args: infer A1): infer R1;
				(...args: infer A2): infer R2;
			}
		? {
				(
					...args: A1
				): Promise<{ response: GovernedResponseOf<Awaited<R1>>; receipt: TrustReceipt }>;
				(
					...args: A2
				): Promise<{ response: GovernedResponseOf<Awaited<R2>>; receipt: TrustReceipt }>;
			}
		: F extends (...args: infer A) => infer R
			? (...args: A) => Promise<{ response: GovernedResponseOf<Awaited<R>>; receipt: TrustReceipt }>
			: F;

/** Rewrite `create`/`stream`/`parse` on a `messages` resource; leave everything else. */
type GovernedMessages<M> = M extends object
	? Omit<M, "create" | "stream" | "parse"> &
			("create" extends keyof M ? { create: GovernedCreateMethod<M["create"]> } : unknown) &
			("stream" extends keyof M ? { stream: GovernedStreamMethod<M["stream"]> } : unknown) &
			("parse" extends keyof M ? { parse: GovernedParseMethod<M["parse"]> } : unknown)
	: M;

/**
 * A callable member — a GUARD, never a value type. `detectClientKind` keys every
 * provider branch on `typeof x === "function"`, not on the key merely being
 * present, and these types must agree with it exactly. `never[]` parameters put
 * this at the top of the function lattice, so every function matches and every
 * non-function (a string stub, a nested object) does not.
 */
type AnyMethod = (...args: never[]) => unknown;

/**
 * True when `X` is callable. The bracket wrapping is load-bearing: it stops the
 * conditional distributing, so a union answers once for the whole union.
 *
 * This is the NEGATIVE half of the runtime's shape tests, and it needs its own
 * type because TypeScript has no "object but not callable" constraint to write
 * positively. Every namespace the runtime walks is gated on
 * `typeof x === "object"` — `detectClientKind`, `buildOpenAIResponsesProxy` and
 * `buildAnthropicBetaProxy` all do it — and a FUNCTION OBJECT (a callable that
 * also carries properties) answers `"function"` there, not `"object"`. Yet a
 * function object with the right properties satisfies `X extends { create: … }`
 * happily, so the positive structural guard alone selects surfaces the runtime
 * skips entirely.
 */
type IsCallable<X> = [X] extends [AnyMethod] ? true : false;

/**
 * Rewrite `beta.messages` when present; otherwise leave `beta` untouched.
 * Both levels are excluded when callable, mirroring buildAnthropicBetaProxy,
 * which returns undefined — leaving all of `beta` to the default-deny boundary — unless
 * `beta` AND `beta.messages` are both non-callable objects.
 */
type GovernedBeta<B> =
	IsCallable<B> extends true
		? B
		: B extends { messages: infer BM }
			? IsCallable<BM> extends true
				? B
				: Omit<B, "messages"> & { messages: GovernedMessages<BM> }
			: B;

/**
 * Rewrite `create` on an OpenAI `chat.completions` resource. `parse`, `stream`,
 * `runTools`, `retrieve` / `update` / `list` / `delete` and the legacy top-level
 * `completions` are all UNGOVERNED (detect.ts's boundary block) and survive the
 * `Omit` untouched — they never reach interceptCall, and at runtime the default-deny
 * boundary refuses the billable ones (default-deny.ts).
 */
type GovernedChatCompletions<CC> = CC extends { create: infer C extends AnyMethod }
	? Omit<CC, "create"> & { create: GovernedCreateMethod<C> }
	: CC;

/** Rewrite `chat.completions` when present; the rest of `chat` is left alone. */
type GovernedChat<C> = C extends { completions: infer CC }
	? Omit<C, "completions"> & { completions: GovernedChatCompletions<CC> }
	: C;

/**
 * Rewrite ONLY `create` on an OpenAI `responses` resource. The guard is the
 * type-level twin of buildOpenAIResponsesProxy's
 * `typeof responsesObj.create !== "function"` bail-out: on that miss the runtime
 * installs no governed proxy and the WHOLE resource goes to the default-deny boundary,
 * so a non-callable `create` must leave `R` intact rather than rewrite the rest of it.
 * `stream` / `parse` / `retrieve` / `cancel` / `delete` / `compact` are ungoverned.
 */
type GovernedResponses<R> =
	IsCallable<R> extends true
		? R
		: R extends { create: infer C extends AnyMethod }
			? Omit<R, "create"> & { create: GovernedCreateMethod<C> }
			: R;

/**
 * The Google `models` resource. `generateContent` resolves to the `{ response, receipt }`
 * envelope (plus `receipts` when it ran as a governed AFC loop, GovernedGoogleGenerateMethod); `generateContentStream` resolves to the governed stream ITSELF with a
 * `.receipt` promise (the same contract as Anthropic's `messages.stream`, and what
 * buildGoogleProxy's trap returns). Every other member keeps its SDK signature, as on
 * Anthropic and OpenAI: a method the runtime refuses (default-deny.ts) can be listed in
 * `allowUngoverned`, and then returns the SDK's own result.
 * Homomorphic, so a fake or older client without `generateContentStream` gets no
 * phantom member, and `countTokens` / `list` / `get` stay exactly as declared.
 */
type GovernedGoogleModels<G> = G extends { generateContent: AnyMethod }
	? {
			[P in keyof G]: P extends "generateContent"
				? GovernedGoogleGenerateMethod<G[P]>
				: P extends "generateContentStream"
					? GovernedStreamMethod<G[P]>
					: G[P];
		}
	: G;

/**
 * The Google `generateContent` envelope: `{ response, receipt }` like every other create, plus `receipts`, one per model
 * round, present when a callable tool made the call a governed automatic-function-calling loop (google-afc.ts). `receipt`
 * is then the LAST round's, so `receipts` is where a caller sees every charge.
 */
type GovernedGoogleGenerateMethod<F> = F extends (...args: infer A) => infer R
	? (...args: A) => Promise<{
			response: GovernedResponseOf<Awaited<R>>;
			receipt: TrustReceipt;
			receipts?: TrustReceipt[];
		}>
	: F;

// ── Provider selection: the type-level twin of detectClientKind ──
// Each predicate is the full runtime test, both halves: the namespace is a
// NON-CALLABLE object, and the governed method on it is callable. `detect.ts`
// spells this `typeof ns === "object" && typeof ns.method === "function"`.

/** detect.ts's Anthropic test: `messages` a non-callable object, `create` callable. */
type IsAnthropicClient<T> = T extends { messages: infer M }
	? IsCallable<M> extends true
		? false
		: M extends { create: AnyMethod }
			? true
			: false
	: false;

/** detect.ts's OpenAI test — `chat` AND `chat.completions` are both checked for object-ness. */
type IsOpenAIClient<T> = T extends { chat: infer C }
	? IsCallable<C> extends true
		? false
		: C extends { completions: infer CC }
			? IsCallable<CC> extends true
				? false
				: CC extends { create: AnyMethod }
					? true
					: false
			: false
	: false;

/** detect.ts's Google test: `models` a non-callable object, `generateContent` callable. */
type IsGoogleClient<T> = T extends { models: infer G }
	? IsCallable<G> extends true
		? false
		: G extends { generateContent: AnyMethod }
			? true
			: false
	: false;

// ── Namespace re-add parts ──
// Every rewritten namespace is put back through a homomorphic mapped type over a
// key set derived from `keyof T`, never a hand-written `{ ns: … }` intersection.
// Three things that buys, all of which a literal intersection silently breaks:
// a namespace the client does not declare stays ABSENT rather than becoming a
// phantom property for a surface no proxy installs (a duck-typed OpenAI-shaped
// client, or an SDK older than the Responses API, has no `responses` at all); an
// OPTIONAL namespace stays optional, where re-adding it as required,
// or as `X | undefined`, is a different type under `exactOptionalPropertyTypes`
// and breaks assignability for every consumer holding the original client type;
// and `readonly` survives, which real `@google/genai` declares on `models`.

type GovernedMessagesPart<T, K extends keyof T = Extract<keyof T, "messages">> = {
	[P in K]: GovernedMessages<T[P]>;
};
type GovernedBetaPart<T, K extends keyof T = Extract<keyof T, "beta">> = {
	[P in K]: GovernedBeta<T[P]>;
};
type GovernedChatPart<T, K extends keyof T = Extract<keyof T, "chat">> = {
	[P in K]: GovernedChat<T[P]>;
};
type GovernedResponsesPart<T, K extends keyof T = Extract<keyof T, "responses">> = {
	[P in K]: GovernedResponses<T[P]>;
};
type GovernedModelsPart<T, K extends keyof T = Extract<keyof T, "models">> = {
	[P in K]: GovernedGoogleModels<T[P]>;
};
/**
 * `withOptions` returns a client governed by the SAME governor (`boundary.rewrap`), so its type is
 * the governed shape, never the SDK's `this` — which `Omit<T, …>` would otherwise carry through as
 * the RAW client, letting a raw-only member of a governed clone compile and then fail at runtime.
 * Its parameters are the SDK's own. Present only when the client declares it.
 */
type GovernedWithOptionsPart<T, K extends keyof T = Extract<keyof T, "withOptions">> = {
	[P in K]: T[P] extends (...args: infer A) => unknown ? (...args: A) => TrustedClient<T> : T[P];
};

/**
 * Rewrite the governed surfaces of whichever provider `detectClientKind` would
 * pick — and only that provider's. The branches are EXCLUSIVE and ordered exactly
 * as detect.ts:61: Anthropic, else OpenAI (carrying `responses` with it), else
 * Google. A client matching none passes through unchanged; detectClientKind
 * throws on it at runtime.
 * *Prevents:* a hybrid client — an in-house facade exposing both an Anthropic and
 * an OpenAI shape — typed as if both were governed, when `trust()` installs exactly
 * ONE provider proxy and the loser's `create` is never intercepted. A receipt
 * advertised on a surface no proxy wraps is the one lie this type must not tell.
 * That is also why selection runs through the predicates above rather than a bare
 * structural `extends`: a client whose `chat` is a function object is skipped by
 * the runtime and falls through to Google, and the type must fall through with it.
 */
type GovernedShapeOf<T> =
	IsAnthropicClient<T> extends true
		? Omit<T, "messages" | "beta" | "withOptions"> &
				GovernedMessagesPart<T> &
				GovernedBetaPart<T> &
				GovernedWithOptionsPart<T>
		: IsOpenAIClient<T> extends true
			? Omit<T, "chat" | "responses" | "withOptions"> &
					GovernedChatPart<T> &
					GovernedResponsesPart<T> &
					GovernedWithOptionsPart<T>
			: IsGoogleClient<T> extends true
				? Omit<T, "models"> & GovernedModelsPart<T>
				: T;

/**
 * `T extends unknown` is a no-op for a single client type and DISTRIBUTES over a
 * union one. It is required because the predicates above are not naked-`T`
 * conditionals: `IsOpenAIClient<A | B>` would collapse to `boolean` and fail
 * `extends true`, silently returning a union client unrewritten. Distributing
 * first makes each member pick its own provider branch, which is what `trust()`
 * does anyway — it detects one kind per actual client.
 */
type GovernedShape<T> = T extends unknown ? GovernedShapeOf<T> : never;

/** The trusted client: governed client shape (F5) + governance methods. */
export type TrustedClient<T> = GovernedShape<T> & {
	destroy(): Promise<void>;
	governAction<R>(
		action: ActionDescriptor,
		execute: () => Promise<R>,
	): Promise<GovernedActionResult<R>>;
};

// ── Async mutex for budget atomicity ──
// Prevents concurrent interceptCall invocations from racing through
// the budget-check + PENDING hold sequence.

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

// ── M2 unknown-model policy (A5) ──

/** USD value of one usertoken: 1 usertoken = $0.0001 (one basis point of a cent). */
const USERTOKENS_PER_DOLLAR = 10_000;

/**
 * Enforce config.unknownModelPolicy at AUTHORIZE time (A5). Only cloud-scope
 * resolutions can be unknown — local scope always resolves to local rates.
 * "deny" throws before any PENDING hold; "warn" logs once per model string per
 * process via the shared warnUnknownModel helper (receipts carry
 * meter.rateSource "fallback" regardless of warn dedup); "fallback" is silent.
 */
function enforceUnknownModelPolicy(
	model: string,
	resolution: RateResolution,
	config: TrustConfig,
): void {
	if (!resolution.unknown) return;
	if (config.unknownModelPolicy === "deny") {
		throw new PolicyDeniedError(
			`unknown_model: ${model} not in pricing table`,
			'Set pricing: "custom" with a customRates entry for this model in usertrust.config.json, or use a model from the built-in pricing table.',
		);
	}
	if (config.unknownModelPolicy === "warn") {
		warnUnknownModel(model);
	}
}

/**
 * A4: build forward-args for a local openai stream call with
 * stream_options.include_usage merged in. The caller's other stream_options
 * fields survive; an explicit include_usage (true OR false) is respected —
 * only a missing/null value injects. Returns null when no injection applies.
 */
function withInjectedUsageOptions(args: unknown[]): unknown[] | null {
	const params = (args[0] ?? {}) as Record<string, unknown>;
	if (params.stream !== true) return null;
	const rawOptions = params.stream_options;
	// A value that is not an object is the caller's own (wrong) request: it is left as written.
	if (rawOptions != null && (typeof rawOptions !== "object" || Array.isArray(rawOptions))) {
		return null;
	}
	const streamOptions =
		rawOptions != null && typeof rawOptions === "object"
			? (rawOptions as Record<string, unknown>)
			: undefined;
	if (streamOptions?.include_usage != null) return null;
	return [
		{ ...params, stream_options: { ...streamOptions, include_usage: true } },
		...args.slice(1),
	];
}

/**
 * The hosts a cloud chat-completions request may be changed for: each is known to accept
 * `stream_options.include_usage`. Exact hostnames, https only. Other OpenAI-compatible services can
 * reject the field, so one provider at a time is added here, with its own test.
 */
export const USAGE_OPTION_HOSTS: readonly string[] = ["api.openai.com"];

/** Whether `baseURL` names one of USAGE_OPTION_HOSTS exactly (never a suffix, prefix or userinfo trick). */
export function acceptsUsageOption(baseURL: string | undefined): boolean {
	if (baseURL === undefined) return false;
	let url: URL;
	try {
		url = new URL(baseURL);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
	return USAGE_OPTION_HOSTS.includes(url.hostname.toLowerCase());
}

/** Message shapes an OpenAI-compat server emits when it rejects an unknown field. */
const STREAM_OPTIONS_REJECTION_RE =
	/stream_options|include_usage|unrecognized|unknown.{0,20}(field|argument|parameter|option)/i;

/**
 * A4 retry heuristic: does `err` plausibly indicate that the server rejected the
 * injected `stream_options.include_usage`? We only retry-without-injection for
 * these — a blanket retry on ANY error would double the provider call on
 * transient failures (ECONNRESET, timeouts, 5xx) and mask the real root cause,
 * so everything else rethrows the ORIGINAL error immediately. Matches the
 * rejection message on the error, its nested `error.message`, or a cheaply
 * reachable `response` body; or an HTTP-shaped 400/422 status on the error
 * object. Tradeoff: a server that rejects the field with an opaque 500 and no
 * telltale text is NOT retried — acceptable, since include_usage is widely
 * supported and the caller still receives the original error.
 */
function looksLikeStreamOptionsRejection(err: unknown): boolean {
	if (err == null || typeof err !== "object") {
		return err instanceof Error && STREAM_OPTIONS_REJECTION_RE.test(err.message);
	}
	const e = err as Record<string, unknown>;
	const status = e.status ?? e.statusCode;
	if (status === 400 || status === 422) return true;
	const candidates: unknown[] = [e.message, e.body];
	if (err instanceof Error) candidates.push(err.message);
	const nested = e.error;
	if (nested != null && typeof nested === "object") {
		candidates.push((nested as Record<string, unknown>).message);
	}
	const response = e.response;
	if (typeof response === "string") {
		candidates.push(response);
	} else if (response != null && typeof response === "object") {
		const r = response as Record<string, unknown>;
		candidates.push(r.data, r.body);
	}
	return candidates.some((c) => typeof c === "string" && STREAM_OPTIONS_REJECTION_RE.test(c));
}

/**
 * Markers a provider emits when it rejects the CREDENTIAL ITSELF:
 * `authentication_error` (Anthropic and OpenAI error type), `invalid_api_key`
 * (OpenAI code), `invalid x-api-key` (Anthropic message text).
 */
const PROVIDER_AUTH_FAILURE_RE = /authentication_error|invalid_api_key|invalid\s+x-api-key/i;

/**
 * Appended to the provider's OWN message, never substituted for it. It says two
 * things a bare 401 with `interceptCall` in its stack does not: governance ran,
 * and the credential is what failed.
 */
const PROVIDER_AUTH_HINT = " — usertrust is running; set a provider key to complete the call.";

/**
 * FIRST-RUN-A: does `err` say the PROVIDER refused the API key? Used only to
 * append a human-facing hint to the provider's own error (the chain still records
 * the verbatim wire text), so the reader learns that governance ran and the key is
 * what failed.
 *
 * **401 ONLY — never 403.** A 403 is valid-key-but-no-access: model permission, org
 * policy, billing suspension, geo restriction, moderation, or a WAF. "Set a provider
 * key" is the wrong fix for every one of them, and wrong guidance is worse than none.
 * For the same reason an explicit non-401 numeric status is authoritative and ends the
 * check: a 429 or a 5xx carrying auth-shaped text is a rate limit or an outage, and
 * pointing its reader at their key sends them to the wrong fix.
 *
 * The whole body is exception-safe. This runs INSIDE the governor's outer catch, and
 * every property it probes may be a getter or a Proxy trap that throws — a throw here
 * would REPLACE the provider's error with this function's own, which is precisely the
 * failure the hint exists to prevent. Unclassifiable means no hint.
 */
function looksLikeProviderAuthFailure(err: unknown): boolean {
	try {
		if (err == null || typeof err !== "object") {
			return err instanceof Error && PROVIDER_AUTH_FAILURE_RE.test(err.message);
		}
		const e = err as Record<string, unknown>;
		const status = e.status ?? e.statusCode;
		if (typeof status === "number") return status === 401;
		const candidates: unknown[] = [e.message, e.body];
		if (err instanceof Error) candidates.push(err.message);
		const nested = e.error;
		if (nested != null && typeof nested === "object") {
			const n = nested as Record<string, unknown>;
			candidates.push(n.message, n.type, n.code);
		}
		const response = e.response;
		if (typeof response === "string") {
			candidates.push(response);
		} else if (response != null && typeof response === "object") {
			const r = response as Record<string, unknown>;
			candidates.push(r.data, r.body);
		}
		return candidates.some((c) => typeof c === "string" && PROVIDER_AUTH_FAILURE_RE.test(c));
	} catch {
		return false;
	}
}

/**
 * TEST-ONLY alias. `looksLikeProviderAuthFailure` is module-private; nothing
 * re-exports it from an entry point (`index.ts` names its exports individually), so
 * this widens the test surface, not the public API.
 */
export { looksLikeProviderAuthFailure as _looksLikeProviderAuthFailure };

// ── Budget persistence helpers ──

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

/** Returns whether what was `added` is now in the vault; a failure is reported on stderr. */
async function persistSpendLedger(
	vaultBase: string,
	budgetSpent: number,
	added: number,
): Promise<boolean> {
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
		// Clients of one vault share this file, so each adds what IT spent since its last write to what
		// the file holds, and the total never goes down. The caller holds the vault's turn
		// (`inSpendFileTurn`). A file reset meanwhile gets this client's whole count back.
		const total = Math.max((await loadSpendLedger(vaultBase)) + added, budgetSpent);
		// Never persist a value that would brick the vault (see `isPersistableSpend`): the counter stays in memory, loudly.
		if (!isPersistableSpend(total)) {
			process.stderr.write(
				`[usertrust] refusing to persist session spend ${String(total)}: not a representable count; the vault's spend-ledger.json keeps its last value\n`,
			);
			return false;
		}
		const data: SpendLedger = {
			budgetSpent: total,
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
		return true;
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
		return false;
	}
}

// ── Cost-center envelope plumbing ─────────────────────────────────────────────
//
// SHARED WITH `headless.ts`, ON PURPOSE. The helpers below are `export`ed for one
// consumer — `createGovernor()` — and for one reason: both governors must resolve,
// gate on, refuse and report the SAME envelope by the SAME arithmetic. A third
// copy alongside the two `createTBEngine` copies is exactly the drift AGENTS.md
// records as a hazard, and here it would be a MONEY drift: D1's throw, A2's
// pre-gate refusal, A7's unfloored `budget_remaining_after` and D5's label re-wrap
// each decide whether a spend happens and which wallet it names. One copy, one
// answer. Nothing here reaches the package's public API — `index.ts` re-exports by
// name and `dist/govern.js` is not an exported subpath — so this widens the module
// surface, not the product's.

/**
 * What an active `withCostCenter` scope resolves to for THIS governor: the
 * envelope account money moves from, and the label everything human-readable
 * quotes. Derived once per call, at the governor's entry point, and then carried
 * by closure (`trust()`) or on the `Authorization` handle (`createGovernor()`) —
 * see {@link resolveEnvelope}.
 */
export interface ResolvedEnvelope {
	attribution: CostCenterAttribution;
	/** The (parent, costCenter) tuple hash. The only thing money is keyed on. */
	accountId: bigint;
	/** `parent::costCenter` — display and audit only, never an account id. */
	label: string;
}

/**
 * The remedy an exhausted ENVELOPE actually needs.
 *
 * `InsufficientBalanceError`'s default hint ("Increase the budget in trust()
 * options…") is not merely unhelpful here, it is wrong: `trust({ budget })` funds
 * the per-session holding wallet, and an attributed call never debits that wallet.
 * An operator who follows the default advice raises a number that cannot affect the
 * rejection and watches the identical call fail again.
 */
const ENVELOPE_FUNDING_HINT =
	"Fund this cost center with allocateBudget(parent, costCenter, amount) — or reclaim from " +
	"another envelope. Raising the trust()/createGovernor() budget funds the session wallet, " +
	"which an attributed call never debits.";

/**
 * What a Google request's snapshot is made from: the gate's mirror, less a real AbortSignal at
 * `config.abortSignal` (`isRealAbortSignal`), the one transport value the mirror keeps by
 * reference. The signal goes to the transport as it is and is never sent, so its own fields (even
 * a cycle among them) are not the request's. Anything else at that key is the request's, and is
 * serialized like the rest. The mirror itself is untouched: it is what is forwarded.
 */
function snapshotSource(request: unknown): unknown {
	if (request === null || typeof request !== "object") return request ?? {};
	if (utilTypes.isProxy(request)) return request;
	const holder = Object.getOwnPropertyDescriptor(request, "config");
	const config = holder !== undefined && "value" in holder ? holder.value : undefined;
	if (config === null || typeof config !== "object" || utilTypes.isProxy(config)) return request;
	const signal = Object.getOwnPropertyDescriptor(config, "abortSignal");
	if (signal === undefined || !("value" in signal) || !isRealAbortSignal(signal.value)) {
		return request;
	}
	const { abortSignal: _signal, ...rest } = config as Record<string, unknown>;
	return { ...(request as Record<string, unknown>), config: rest };
}

/**
 * Resolve the active scope into the envelope this call will debit, or `undefined`
 * when no scope is active.
 *
 * D1 — an active scope with no governor identity THROWS, at the top of the
 * governor's entry point, before any I/O: no hold, no audit record, no provider
 * call. The alternative — quietly falling back to the session holding wallet — is
 * the failure this whole feature exists to prevent: the caller asked for the spend
 * to come out of a specific envelope, the envelope is never touched, its
 * `getBudgetStatus` keeps reporting a full balance, and every tier keyed on it
 * fails open. Nothing in the system would report that; only the loud throw does.
 */
export function resolveEnvelope(
	attribution: CostCenterAttribution | undefined,
	parentUserId: string | undefined,
): ResolvedEnvelope | undefined {
	if (attribution === undefined) return undefined;
	if (parentUserId === undefined) {
		throw new Error(
			`usertrust: withCostCenter("${attribution.costCenter}") is active but this controller has ` +
				"no parentUserId. A cost-center envelope account is derived from the " +
				"(parentUserId, costCenter) tuple, so an attributed call cannot be routed without " +
				"it — and spending it from the session wallet instead would silently un-enforce the " +
				"envelope. Pass parentUserId to trust()/createGovernor(), or set it in " +
				"usertrust.config.json.",
		);
	}
	return {
		attribution,
		// DERIVE, NEVER LOOK UP (AGENTS.md, Money): the one static, the same one
		// allocation, reclaim, status and budgetContext go through. Never
		// `getAccountId`, never a cache, never a hand-rolled join.
		accountId: TrustTBClient.deriveCostCenterAccountId(parentUserId, attribution.costCenter),
		// Built by the one builder, which also re-validates both halves — cheap,
		// pure, and it keeps the label's injectivity argument in a single place.
		label: costCenterUserId(parentUserId, attribution.costCenter),
	};
}

/**
 * Re-present a ledger rejection of an ATTRIBUTED hold in the caller's own terms.
 *
 * The engine names the envelope by its derived account id, because the
 * `parent::costCenter` label is the governor's and the engine has no parent. An
 * operator reading a 39-digit account id learns nothing actionable, so the governor
 * — which does hold both halves — swaps in the label and the envelope remedy on the
 * way out. The ledger's own `required`/`available` numbers are carried through
 * unchanged: they are the only figures TigerBeetle actually decided on.
 */
export function asEnvelopeBalanceError(
	err: InsufficientBalanceError,
	label: string,
): InsufficientBalanceError {
	return new InsufficientBalanceError(label, err.required, err.available, ENVELOPE_FUNDING_HINT);
}

/**
 * 0..1 share of an envelope still available. Mirrors `budget/context.ts`'s clamp
 * semantics (A5) exactly — `allocated <= 0` is "no headroom" (`0`), never a
 * division by zero, and an over-funded envelope clamps at 1 rather than reporting
 * more than a full budget.
 */
function envelopeFraction(remaining: number, allocated: number): number {
	if (!(allocated > 0)) return 0;
	return Math.min(1, Math.max(0, remaining / allocated));
}

/**
 * The two envelope-scoped POLICY tier fields, from the scope's D4 allocation
 * metadata plus the live balance. Both are explicitly `undefined` when the scope
 * carried no metadata: there is no cost-center registry, so the governor genuinely
 * does not know the envelope's size, and a fabricated number is worse than an
 * absent one (a hard tier then fails closed and fires; a soft tier stays lenient —
 * the documented indeterminate split, unchanged).
 *
 * `spent` is derived from the LIVE balance rather than tracked in process, because
 * the envelope is shared across processes: `allocated − remaining` is what the
 * envelope has actually paid out, the same clamp `getBudgetStatus` and
 * `budgetContext` apply.
 */
export function envelopeTierFields(
	attribution: CostCenterAttribution,
	remaining: number,
	nowMs: number,
): { budgetFractionRemaining: number | undefined; budgetRunwayHours: number | undefined } {
	const { allocated, periodStartMs } = attribution;
	if (allocated === undefined || periodStartMs === undefined) {
		return { budgetFractionRemaining: undefined, budgetRunwayHours: undefined };
	}
	const runway = computeRunway({
		allocated,
		spent: Math.max(0, allocated - remaining),
		periodStartMs,
		periodEndMs: attribution.periodEndMs,
		nowMs,
	});
	const hours = runwayHours(runway, nowMs);
	return {
		budgetFractionRemaining: envelopeFraction(remaining, allocated),
		// `runwayHours` answers `null` for "not projectable"; the POLICY convention
		// for unknown is explicit `undefined` (A6). Two surfaces, two pre-existing
		// conventions — `budget/context.ts` keeps the `null` one. Do not unify them.
		budgetRunwayHours: hours ?? undefined,
	};
}

/**
 * The envelope's live `available` — one batched read, missing account read as `0`
 * (never-allocated and fully-reclaimed are the same observable state, the
 * implicit-zero equivalence `budget/allocation.ts` documents).
 *
 * REPORTS, never decides: TigerBeetle's atomic rejection of the hold is the whole
 * enforcement, so a stale answer can only under-deny and no check-then-act enters
 * the money path. Rejects when the engine cannot answer — the two callers below
 * differ precisely in what they do with that rejection.
 */
async function readEnvelopeBalance(
	engine: TrustEngine,
	envelope: ResolvedEnvelope,
): Promise<number> {
	const read = engine.lookupBalances;
	if (read == null) {
		throw new Error(
			"this TrustEngine cannot read balances (no lookupBalances) — an attributed hold " +
				"would debit an envelope nothing can report on",
		);
	}
	const balances = await read.call(engine, [envelope.accountId]);
	return balances.get(envelope.accountId) ?? 0;
}

/**
 * The authorize-time preflight: the envelope number the policy gate is about to
 * be gated on, or `undefined` when this call places no envelope hold at all —
 * unattributed, dry-run, or a governor with no engine. Those three place no hold
 * anywhere, so there is no envelope truth to be had and nothing for the session
 * numbers to contradict; the gate keeps describing exactly what it did before
 * envelopes existed.
 *
 * A2 (corrected) — an ATTRIBUTED call whose envelope cannot be read is REFUSED
 * here, before the policy gate, with the existing ledger-unavailable
 * classification. It is the one place in this file where a failed *report* stops a
 * call, and the reasoning is specific:
 *
 *  - Falling back to the SESSION numbers is what the first draft did, and it is
 *    unsound: `block-budget-overshoot` would then evaluate the holding wallet
 *    while the hold debits the envelope, and the policy record would say a call
 *    was cleared against a wallet it never touched. Mixed semantics in the one
 *    record an auditor reads.
 *  - Continuing with the fields ABSENT is not "continuing" at all — the hard
 *    `block-budget-overshoot` rule treats an indeterminate `budget_remaining_after`
 *    as fail-closed and denies, so the caller gets a policy denial that names the
 *    wrong cause.
 *  - Refusing costs almost no availability: the preflight and the hold share one
 *    TigerBeetle transport (and the client's own reconnect machinery has already
 *    run underneath), so a read that genuinely failed means the hold was doomed
 *    anyway. What it buys is an honest classification — the ledger is unreachable,
 *    and that is what the caller is told.
 *
 * @throws LedgerUnavailableError when an attributed call's envelope balance cannot
 * be read. No hold is placed and the policy gate is never reached.
 */
export async function preflightEnvelopeRemaining(
	engine: TrustEngine | null,
	isDryRun: boolean,
	envelope: ResolvedEnvelope | undefined,
): Promise<number | undefined> {
	if (envelope === undefined || isDryRun || engine == null) return undefined;
	try {
		return await readEnvelopeBalance(engine, envelope);
	} catch (err) {
		throw new LedgerUnavailableError(
			`cannot read cost-center envelope ${envelope.label} to authorize an attributed call: ` +
				(err instanceof Error ? err.message : String(err)),
		);
	}
}

/**
 * The post-settle snapshot read (D7). Same read, opposite failure policy: it NEVER
 * throws, because it runs after the money committed and a receipt is a report —
 * degrading a report must not unwind or re-decide a settlement. A failure omits
 * the block.
 */
export async function snapshotEnvelopeRemaining(
	engine: TrustEngine | null,
	isDryRun: boolean,
	envelope: ResolvedEnvelope | undefined,
): Promise<number | undefined> {
	if (envelope === undefined || isDryRun || engine == null) return undefined;
	try {
		return await readEnvelopeBalance(engine, envelope);
	} catch {
		return undefined;
	}
}

/**
 * D7 — the post-settle envelope snapshot a settled receipt carries, or `undefined`
 * when the call was unattributed or the read did not answer. Never throws: a
 * receipt is a report, and degrading a report must not unwind money that already
 * committed.
 */
export function envelopeReceiptBudget(
	envelope: ResolvedEnvelope | undefined,
	remaining: number | undefined,
): TrustReceipt["budget"] | undefined {
	if (envelope === undefined || remaining === undefined) return undefined;
	const { costCenter, allocated } = envelope.attribution;
	return {
		costCenter,
		remaining,
		// Omitted rather than guessed when the scope stated no allocation (D4).
		...(allocated === undefined ? {} : { fraction: envelopeFraction(remaining, allocated) }),
	};
}

/**
 * The teardown steps of both governors' `destroy()`, SHARED with `headless.ts`: the drain,
 * the engine's pending-transfer sweep, the audit flush, the audit release, the engine
 * destroy and the proxy destroy, in that order. Each step is awaited in its own try, so a
 * step that throws or rejects never skips the ones after it: a sweep or flush that threw
 * used to leave the TigerBeetle client open (the process then hangs on it) and the audit
 * lock held. Once every step has run, a single failure is rethrown as is and several are
 * thrown together as one `AggregateError`, in step order, so `destroy()` rejects with what
 * it rejected with before, only later. A step that reports its own failure instead of
 * throwing (the release) or swallows it (headless's sweep) is just one more step.
 */
export async function runTeardownSteps(steps: ReadonlyArray<() => unknown>): Promise<void> {
	const errors: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (err) {
			errors.push(err);
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) {
		throw new AggregateError(errors, `${errors.length} teardown steps failed`);
	}
}

/**
 * A caller's action descriptor, read ONCE: each field is read a single time into a plain object
 * the caller cannot reach. `governAction` reads the descriptor before the hold, again after
 * `execute()` and after the settle claim, so a live one could size the hold at one cost and post
 * another (an `execute()` that edits it), or throw from a getter between the settle claim and the
 * POST. The same reason the LLM path serializes its request once. `params` is the caller's own
 * object, by reference: the action runs on it, and redaction copies only the audit record.
 */
function snapshotActionDescriptor(descriptor: ActionDescriptor): ActionDescriptor {
	const { kind, name, cost, params, actor } = descriptor;
	return {
		kind,
		name,
		cost,
		...(params !== undefined ? { params } : {}),
		...(actor !== undefined ? { actor } : {}),
	};
}

// ── trust() ──

export async function trust<T>(client: T, opts?: TrustOpts): Promise<TrustedClient<T>> {
	// 0. An option this function does not declare is refused by name, before anything
	// is read or created: dropping it would run the call on the file's values. From
	// here on `opts` is the checked copy of the caller's OWN properties (data only, so
	// no getter runs again below).
	opts = readOwnOptions("trust()", opts, TRUST_OPTS_KEYS);
	// Then validate the operator's opt-out list, read once from that copy, before anything
	// touches the vault. Its free and governed checks need the client kind; detectClientKind is
	// a pure shape test, run here only when a list was given (it runs again, unchanged, at step 5).
	const rawAllowUngoverned = opts?.allowUngoverned;
	const allowUngoverned = validateAllowUngoverned(
		rawAllowUngoverned,
		rawAllowUngoverned === undefined ? undefined : detectClientKind(client),
	);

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

	// D8: one-time migration warning, evaluated at the config-load path.
	warnCacheRateMigration(config.pricing === "custom" ? config.customRates : undefined);

	const isDryRun = opts?.dryRun ?? process.env.USERTRUST_DRY_RUN === "true";

	// Only accept injected _engine/_audit in test environments.
	// In production, silently ignore them to prevent governance bypass.
	const isTestEnv = process.env.USERTRUST_TEST === "1" || process.env.NODE_ENV === "test";

	// 2. Initialise subsystems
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
	// enforced. mergePolicies is a safe concat — a custom policy file can only ADD
	// deny/warn rules, never remove the budget/overshoot/exhausted guarantees. The
	// gate is deny-wins with no "allow" effect, so appended user rules cannot weaken
	// a default deny.
	const policyRules: GateRule[] = mergePolicies(DEFAULT_RULES, loadedRules);

	const breaker = new CircuitBreakerRegistry({
		failureThreshold: config.circuitBreaker.failureThreshold,
		resetTimeoutMs: config.circuitBreaker.resetTimeout,
	});

	// The request fields outside the PII content schema this governor has already reported.
	const piiUnlistedReported = new Set<string>();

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

	// A client that rewrites every request after governance reads it (Anthropic middleware or a
	// client `fetchOptions` carrying `body`/`method`, Google httpOptions.extraBody) is refused here:
	// after the spend ledger is read, so a corrupt one is refused for what it is, and before the
	// engine is built, so a refusal leaves no native ledger client behind. Every call through such a
	// client would be refused too (`movedRequestOptions`). A client of no known kind is left to
	// step 5, which refuses it as before.
	{
		let clientKind: LLMClientKind | undefined;
		try {
			clientKind = detectClientKind(client);
		} catch {
			clientKind = undefined;
		}
		if (clientKind !== undefined) {
			const clientMoved = movedClientOptions(clientKind, client);
			if (clientMoved.length > 0) throw movedRequestError(clientKind, clientMoved);
		}
	}

	// 4. Engine (injected for tests, real TB client in production, null in dry-run/proxy)
	// _engine injection only accepted in test environments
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

	// 5. Detect client kind (transport) + classify the endpoint (settlement
	// regime, M2). classifyEndpoint runs BESIDE detectClientKind — the endpoint
	// class, not the model string, picks local vs cloud metering (A3: this scope
	// is captured once here and used verbatim at every authorize/settle below).
	const kind: LLMClientKind = detectClientKind(client);
	const endpoint: EndpointInfo = classifyEndpoint(client, config, opts?.endpoint);

	// 6. Track state
	let destroyed = false;
	const budgetMutex = new AsyncMutex(); // Serialise budget-check + hold
	let inFlightCount = 0; // Track in-flight calls for graceful destroy
	let inFlightStreamCount = 0; // Track in-flight streams (consumed after interceptCall returns)
	let inFlightHoldTotal = 0; // Track estimated cost of in-flight pending holds

	// ── Session spend on disk, one writer at a time, over every client of the vault ──
	// As in headless.ts. The live counter is read in this client's turn, never a caller's snapshot.
	// `recordedSpent`: how much of it is in the file; it moves only when a write succeeded.
	const loadedSpent = budgetSpent;
	let recordedSpent = -1;
	async function persistSpend(): Promise<void> {
		await inSpendFileTurn(join(vaultBase, VAULT_DIR), async () => {
			const current = budgetSpent;
			if (current <= recordedSpent) return;
			const added = current - Math.max(recordedSpent, loadedSpent);
			if (await persistSpendLedger(vaultBase, current, added)) recordedSpent = current;
		});
	}

	// Streaming anomaly detector — shared across calls so injection-cascade
	// can track signals across the conversation. Disabled when config.anomaly.enabled=false.
	// M2 seam fix: the injected costCalculator prices spend-velocity with the
	// SAME scoped rates as settlement, using the observed event's
	// model/endpointClass (the detector is shared while the model varies per
	// call). Denominations differ by design: cloud events → DOLLARS against
	// thresholdDollarsPerMin; local events → nominal usertokens against
	// localThresholdUsertokensPerMin, WITHOUT the per-call >=1 settlement floor.
	// Settlement floors per call; the anomaly signal measures flow — so a
	// default {0,0}-rate local stream contributes 0 and can never false-trip
	// spend_velocity (rejected-merge design note, pinned by Task 3 tests).
	// Spec D7: both branches now price all FOUR tiers (event.cumulativeCache*,
	// default 0) via the single unfloored resolution site, `costFromRatesUnfloored`
	// — a cache-read flood is visible at its true rate instead of vanishing
	// behind near-zero fresh input/output.
	const anomalyDetector = createAnomalyDetector(config.anomaly, {
		provider: kind,
		costCalculator: scopedAnomalyCostCalculator(config),
	});

	// Under audit.failClosed, a writer that is ALREADY degraded when a call starts refuses the call
	// before it does anything: no hold, no provider call or action, no spend, no audit append. A
	// handle's degraded state lasts the client's whole life, so such a call was always going to be
	// refused — and the post-settle checks below would refuse it only after its charge had posted.
	// Those checks stay, for a writer that degrades DURING a call. Deliberately, a probe that throws
	// is not read as degraded here: the call proceeds as before and the post-settle check reads the
	// probe again and surfaces its error (the shipped writer's probe is a plain getter).
	function refuseIfAuditDegradedAtStart(refused: string): void {
		if (!config.audit.failClosed) return;
		let degraded: boolean;
		try {
			degraded = audit.isDegraded();
		} catch {
			return;
		}
		if (degraded) {
			throw new AuditDegradedError(
				`this client's audit writer has been degraded since an earlier audit write failed (writeFailures=${audit.getWriteFailures()}), so ${refused} and nothing was charged. Fix the audit directory, then recreate the client`,
			);
		}
	}

	// 7. Two-phase intercept
	/**
	 * The per-call request-option refusal (default-deny.ts `movedRequestOptions`): when `args` carry an
	 * option off the governed list, its denial event is appended and the refusal thrown (the promise
	 * returned rejects with it); otherwise `undefined`. The check itself is synchronous and runs no
	 * caller code; `attribution` is the call's own ALS read.
	 */
	function movedOptionsRefusal(
		args: readonly unknown[],
		thisArg: unknown,
		attribution: ReturnType<typeof getCurrentCostCenter>,
	): Promise<never> | undefined {
		return optionsRefusal(movedRequestOptions(kind, args, thisArg), args, attribution);
	}

	/** The refusal for request options named `moved` (none: `undefined`): its denial event, then the error. */
	function optionsRefusal(
		moved: readonly string[],
		args: readonly unknown[],
		attribution: ReturnType<typeof getCurrentCostCenter>,
	): Promise<never> | undefined {
		if (moved.length === 0) return undefined;
		return entryRefusal(movedRequestError(kind, moved), args, attribution);
	}

	/**
	 * A refusal at a call's entry, before anything is scanned, held or sent: a request option off the
	 * governed list (`optionsRefusal`) or a request that cannot be serialized
	 * (`unserializableRequestError`). One append site for both: its denial event, then the error.
	 */
	function entryRefusal(
		refusal: PolicyDeniedError,
		args: readonly unknown[],
		attribution: ReturnType<typeof getCurrentCostCenter>,
	): Promise<never> {
		const model = ownStringDataProperty(args[0], "model");
		return (async () => {
			await appendDenialEvent({
				audit,
				actor: "local",
				error: refusal,
				record: { denialClass: "policy" },
				fields: {
					...(model !== undefined ? { model } : {}),
					endpointClass: endpoint.class,
					...(attribution !== undefined ? { costCenter: attribution.costCenter } : {}),
				},
			});
			throw refusal;
		})();
	}

	/** The argument lists of Google calls admitted before a destroy(): interceptCall takes them anyway. */
	const admittedArgs = new WeakSet<unknown[]>();
	/** Set when destroy()'s drain deadline passes: no admission licenses a request after it. */
	let admissionsRevoked = false;
	/**
	 * The policy fields a Google call's request gate read beside the request (google-request.ts
	 * `carryPolicyFields`: its top level, values by reference), for each argument list it forwards:
	 * only the policy gate reads them, kept OFF the request, so nothing of them is serialized, held
	 * for or sent.
	 */
	const googlePolicyFields = new WeakMap<unknown[], Record<string | symbol, unknown>>();

	/**
	 * A Google call's admission: ONE record, taken synchronously when its trap is entered, before the
	 * request gate's first await, and counted in flight, so a destroy() that begins while the call is
	 * still behind the gate waits for it. It licenses the call's FIRST provider request only: that
	 * argument list is admitted past a destroy() begun since (interceptCall), and the record is
	 * released as soon as that request has started (interceptCall counts it from there, as it counts
	 * any call on the wire). Every later request of the call (an AFC round) is a new request, and
	 * after destroy() begins it is refused as destroyed. Released on every exit, once; past destroy()'s
	 * drain deadline, revoked: it licenses nothing.
	 */
	function admitGoogleCall(): GoogleAdmission {
		inFlightCount++;
		let released = false;
		let used = false;
		const release = (): void => {
			if (released) return;
			released = true;
			inFlightCount--;
		};
		return {
			forward(args, policy) {
				googlePolicyFields.set(args, policy);
				if (!used && !admissionsRevoked) admittedArgs.add(args);
				used = true;
				return args;
			},
			release,
		};
	}

	/**
	 * A Google trap's first step, run SYNCHRONOUSLY on the caller's own arguments, before the request
	 * gate's dry run reads the request at the SDK's own time: the per-call request-option refusal,
	 * exactly as interceptCall makes it (a request given as a Proxy, an accessor on an option key, an
	 * option off the list), or the `config.httpOptions` call start pins (an own data property, read and
	 * copied now, so a later change to the caller's options cannot reach the SDK).
	 */
	function googleCallStart(
		args: readonly unknown[],
		thisArg: unknown,
	): { refused: Promise<never> } | { pinned: PinnedHttpOptions | undefined } {
		const attribution = getCurrentCostCenter();
		// The option path (config, httpOptions, its keys) is decided by googleHttpOptionsAtCallStart:
		// a Proxy, a data key off the list or an accessor key inside httpOptions refused; an accessor
		// config or httpOptions deferred to the dry run, which refuses the same things in what it
		// reaches past it (and interceptCall checks the mirror again); plain data pinned. Its names
		// replace the per-call option check's for that path; the check's others (a request given as a
		// Proxy, the client's own options) still refuse.
		const atStart = googleHttpOptionsAtCallStart(args[0]);
		const moved = [
			...new Set([
				...movedRequestOptions(kind, args, thisArg).filter((name) => !name.startsWith("config")),
				...("refused" in atStart ? atStart.refused : []),
			]),
		];
		const refused = optionsRefusal(moved, args, attribution);
		if (refused === undefined) {
			return { pinned: "pinned" in atStart ? atStart.pinned : undefined };
		}
		// Counted in flight, like every refusal, so destroy() waits for its audit append.
		inFlightCount++;
		return {
			refused: refused.finally(() => {
				inFlightCount--;
			}),
		};
	}

	async function interceptCall(
		originalFn: (...args: unknown[]) => unknown,
		thisArg: unknown,
		callerArgs: unknown[],
		// A1: which provider surface this call arrived through. "create" is the
		// default request/response (and create-stream) path. "stream-helper" is the
		// Anthropic messages.stream / beta.messages.stream convenience helper, whose
		// forwarded call returns a self-driving MessageStream we settle via
		// NON-CONSUMING emitter events instead of routing through
		// createGovernedStream (A1) — consuming its single-owner async iterator would
		// steal it from the caller. "openai-responses" (Task 3, A6) is the OpenAI
		// Responses API (create, stream and non-stream): it shares the create request/
		// response lifecycle and the generic createGovernedStream streaming path (A7),
		// but MUST NOT receive the chat.completions-only stream_options.include_usage
		// injection (A6) — the surface flag suppresses it below.
		surfaceKind: "create" | "stream-helper" | "openai-responses" = "create",
	): Promise<TrustedResponse<unknown>> {
		if (destroyed && !(admittedArgs.has(callerArgs) && !admissionsRevoked)) {
			throw new Error("TrustedClient has been destroyed");
		}

		refuseIfAuditDegradedAtStart("this call was refused before it reached the provider");

		// What this call forwards: the caller's arguments until the request options are checked,
		// then a copy holding only the governed options (`detachedArgs`), never the caller's object.
		let args = callerArgs;

		// Track in-flight calls so destroy() can wait for them
		inFlightCount++;

		try {
			// ── The ONE AsyncLocalStorage read for this call (ALS discipline) ──
			// Read HERE, at the top of the governor's synchronous entry point, while
			// the CALLER's async context is still the current one, and carried by
			// closure from here on. Every terminal below — the five MessageStream
			// emitter listeners, createGovernedStream's onComplete/onError, the
			// non-stream settle, the outer-catch void — runs LATER, on the SDK's SSE
			// pump tick or the consumer's `for await` tick, in a context this call
			// never owned. `getCurrentCostCenter()` there would silently answer with a
			// later call's scope, or with nothing, and would never fail loudly. Same
			// propagation shape as `rateResolution` ("price once", A3), for the same
			// reason. `budget/attribution.ts` documents the mechanics and its suite
			// pins the emitter-tick hazard as a negative case.
			const attribution = getCurrentCostCenter();
			// ── Request options that would move what is sent past governance ──
			// Read before anything is scanned, held or priced, and without running caller code
			// (default-deny.ts `movedRequestOptions`): every governed method of every provider
			// enters here, so one check covers create, stream and parse alike.
			const refused = movedOptionsRefusal(args, thisArg, attribution);
			if (refused !== undefined) await refused;
			// Google's request reaches here as the request gate's mirror: plain data already holding the
			// governed copy of `config.httpOptions` pinned at call start, so it is not copied again.
			if (kind !== "google") args = detachedArgs(kind, args);
			// ── The request is serialized ONCE, here, and refused if it cannot be ──
			// The parse of that one text is what every later step reads (the 1-hour hold verdict, the
			// PII and injection scans, redaction, the hold estimate) and what is forwarded, so the bytes
			// scanned are the bytes sent: a stateful getter or `toJSON` has nothing left to flip between
			// the scan and the SDK's own serialization. A request that cannot be serialized to a JSON
			// object (a cycle, a BigInt, a hook that throws, a text too long to build) is refused now,
			// before anything is held or sent: the SDK would serialize it on its own, and a hook that
			// throws once and then answers would send what nothing checked.
			// The envelope first, as before this check existed: an attributed call with no
			// parentUserId is refused for that, and no hook of the caller's runs before it.
			const envelope = resolveEnvelope(attribution, config.parentUserId);
			// Google's request is the gate's mirror, which keeps one transport value BY REFERENCE: a
			// real AbortSignal at `config.abortSignal`, handed to the transport as it is and never sent.
			// That signal alone is left out of the check (`snapshotSource`); it is still dispatched.
			const serialized = serializeRequest(
				kind === "google" ? snapshotSource(args[0]) : (args[0] ?? {}),
			);
			if (serialized === null) {
				return await entryRefusal(unserializableRequestError(kind), args, attribution);
			}
			// Spread into every audit record this call emits (A1: an attributed hold
			// must leave an attributed forensic trail on the settle AND the void
			// terminals). Empty when unattributed, so those records stay byte-identical
			// to what they were before envelopes — and one object decides for all of
			// them rather than a dozen conditionals drifting apart.
			const costCenterAudit: { costCenter?: string } =
				envelope === undefined ? {} : { costCenter: envelope.attribution.costCenter };

			// ── SESSION accounting tracks SESSION-WALLET money only ──
			// `budgetSpent` and `inFlightHoldTotal` describe the per-session HOLDING
			// wallet: they gate every unattributed call, they are what
			// `receipt.budgetRemaining` reports, and `persistSpendLedger` carries
			// `budgetSpent` across restarts as the `max(0, budget - budgetSpent)` seed of
			// that wallet. An ATTRIBUTED hold debits the `(parent, costCenter)` envelope
			// and never touches the holding wallet, so counting it here charges the
			// session for money it did not pay: unattributed calls are eventually
			// hard-denied against a wallet TigerBeetle would still have held against, and
			// the shortfall survives the restart. Fail-closed — over-deny, never loss —
			// but silent, which is why it is a bug and not a conservative default.
			// Set at the point the hold actually lands on the envelope, NOT from the
			// scope: a dry-run or engine-less attributed call places no envelope hold at
			// all, so the session numbers stay its only — and honest — accounting,
			// exactly as they are the only numbers its policy gate saw.
			let envelopeDebited = false;
			/** This call's SESSION-wallet share of an amount: all of it, or none. */
			const sessionShare = (amount: number): number => (envelopeDebited ? 0 : amount);
			/** Budget persistence, skipped when the session total did not move. */
			const persistSessionSpend = async (): Promise<void> => {
				if (envelopeDebited) return;
				await persistSpend();
			};

			// What is forwarded is the parse of the one serialization made above (`serialized`).
			// Google is the exception, named: its request is already the mirror (google-request.ts),
			// plain data with no caller hook or getter left in it, but the SDK reads non-JSON
			// members off it (callable tools, by reference), so the mirror itself is forwarded, not
			// the parse of its serialization; Google has no 1-hour tier.
			const originalParams = (args[0] ?? {}) as Record<string, unknown>;
			// The caller's abort signal OBJECT, captured NOW, before any await: a caller that
			// replaces or deletes `options.signal` while the provider call is pending must not
			// change which signal decides whether a stream's throw was their own abort.
			const callerSignal = callerAbortSignal(kind, args);
			const params = (kind !== "google" ? serialized.body : originalParams) as Record<
				string,
				unknown
			>;
			const declares1h = serialized.declares1h;
			const model = (params.model as string) ?? "unknown";
			// P3-PROVIDER-BLINDSPOT: normalize the prompt-bearing payload across
			// providers (Anthropic/OpenAI `messages` + `system`, Google `contents`) so
			// PII/injection scanning, token estimation, redaction, and pattern hashing
			// all see the actual prompt — not an empty `messages` array on Google calls.
			const promptParts = extractPromptParts(params, kind);

			// Per-call audit degradation flag (not sticky across calls)
			let callAuditDegraded = false;
			// What the PII step's content scan found, for the `llm_call` audit record.
			let contentPIIForAudit: PIIDetection | undefined;

			// ── Denial evidence, per invocation ──
			// The throw sites below fill this in; the flow BOUNDARIES read it and
			// append the chain event. It is a mutable record in THIS closure and
			// never a property of the thrown error: non-enumerable would not be
			// enough, because a descriptor read or a symbol key still reaches it,
			// and the caller's own log line is exactly where "no prompt content
			// leaves the process" would die. `policy` is the honest default —
			// every site that means something narrower sets it explicitly.
			const denial: DenialRecord = { denialClass: "policy" };

			// P3-PII-REDACT-EGRESS: `forwardArgs` is what we actually send to the
			// provider. In redact mode it becomes a redacted deep clone so PII never
			// egresses; block mode throws before any egress. Default: forward verbatim.
			let forwardArgs: unknown[] = params === originalParams ? args : [params, ...args.slice(1)];

			// a. Circuit breaker check
			const cb = breaker.get(kind);
			cb.allowRequest();

			// b. Estimate cost (before policy, so cost fields are available in context).
			// M2: rates resolve within the endpoint scope CAPTURED AT AUTHORIZE (A3) —
			// this one resolution prices the hold, both settlement paths, and the
			// receipt's meter provenance. unknownModelPolicy is enforced here, at
			// authorize time, before any PENDING hold (A5).
			const transferId = trustId("tx");
			// The hold covers what the provider bills for: the prompt parts as before, or the WHOLE
			// request body (`estimateBodyTokens`), whichever is larger, so no hold ever shrinks and a
			// field the parts do not walk (a block-form system, tools, Google `contents` and its
			// config, a prompt variable) is held too. Both read the one serialized snapshot, never
			// the live request; on Google the request here is the request gate's mirror, plain data
			// that is exactly what is sent.
			const snapshot = serialized.body;
			const estimatedInputTokens = holdInputTokens(promptParts, snapshot);
			// F1: size the output estimate to the caller's ACTUAL cap, per provider, per candidate
			// (`holdOutputTokens`), read from the snapshot. A capped Google call holds its
			// `maxOutputTokens`, which Google documents as bounding thought tokens too; an uncapped
			// one holds at least the default.
			const maxOutputTokens = holdOutputTokens(
				kind,
				snapshot,
				kind !== "openai" ? "other" : surfaceKind === "openai-responses" ? "responses" : "chat",
			);
			const rateResolution = resolveRates(model, endpoint.class, config);
			// ── Denial boundary 1 of 2: the PRE-MUTEX unknown-model refusal ──
			// Its own boundary because it fires before the budget lock is taken and
			// before the cost estimate exists. Everything else the schema wants —
			// attribution, the transfer id, the endpoint scope, the prompt parts —
			// is already minted here, so only the estimate is absent, and it is
			// absent rather than invented.
			try {
				enforceUnknownModelPolicy(model, rateResolution, config);
			} catch (denialErr) {
				if (isGovernanceDenial(denialErr)) {
					denial.denialClass = "unknown_model";
					await appendDenialEvent({
						audit,
						actor: "local",
						error: denialErr,
						record: denial,
						fields: {
							model,
							endpointClass: endpoint.class,
							transferId,
							promptParts,
							...costCenterAudit,
						},
					});
				}
				throw denialErr;
			}
			// D3: "cold-cache worst case" is false for write premiums — a 1.25x (or
			// operator-set) cache-write rate can exceed an input-priced hold, and the
			// settle-time actual (already cache-aware) would then post
			// `min(actual, held)` and silently under-debit the envelope. Size the
			// ESTIMATED-input half of the hold at the fatter of the two rates; this
			// is a HOLD-sizing adjustment only — the settle-time actual cost still
			// resolves each tier independently via `costFromRates`, never discounted.
			//
			// The 1-HOUR write rate joins the max only when THIS REQUEST can produce
			// 1-hour writes (a `cache_control` block with `ttl: "1h"`): the hold covers
			// the worst case the request can produce, not the worst case any request can,
			// so an ordinary call is held exactly as before and a 1-hour caller is never
			// capped below what it settles at.
			// (Whatever client shape carried the request: an OpenAI-shaped compatibility client
			// can serve a Claude model. A row with no 1-hour tier reserves nothing for the
			// marker, so this needs no provider test.)
			// A per-request prompt tier (`longPrompt`) is held at its DEARER tier: the
			// estimate is a heuristic and can land on the wrong side of the threshold, and a
			// hold below the settle is capped. The two-phase post releases the difference.
			// `holdTierRates` drops the tier, so the spread below cannot re-select it.
			const holdRates = holdTierRates(rateResolution.rates);
			const holdRate = holdInputRate(holdRates, declares1h, rateResolution.rateSource !== "table");
			// A provider's web search fee (`ledger/tool-fees.ts`) applies only to a CLOUD call through an Anthropic
			// client or an OpenAI client's Responses API, for a model that is that provider's OWN: the fee is the
			// model's maker's price, as the token rates are. `searchPlan` is undefined for every other call, which is
			// then neither held nor charged for searches. For a call it applies to, the plan is read from the same
			// snapshot that is sent: what the hold reserves for searches (only when the request declares a web search
			// tool) and the rate a reported search settles at, both fixed here, at authorize, like the token rates (A3).
			const clientProvider: ToolFeeProvider | undefined =
				endpoint.class !== "cloud"
					? undefined
					: kind === "anthropic"
						? "anthropic"
						: kind === "openai" && surfaceKind === "openai-responses"
							? "openai"
							: undefined;
			const searchProvider =
				clientProvider !== undefined && providerOwnsModel(clientProvider, model)
					? clientProvider
					: undefined;
			const searchPlan =
				searchProvider === undefined ? undefined : planWebSearch(searchProvider, model, snapshot);
			// The search reservation is a term of the hold's own sum, so the hold is still rounded once. It is in the
			// HOLD only: the policy gate, the budget and the ledger see it (they all read `estimatedCost`), and
			// `meteredEstimateCost` below, which prices a call that reports no usage, does not.
			const estimatedCost = costFromRates(
				{ ...holdRates, inputPer1k: holdRate },
				estimatedInputTokens,
				maxOutputTokens,
				0,
				0,
				0,
				0,
				searchPlan !== undefined && searchPlan.hold > 0
					? [{ count: searchPlan.hold, ratePer1k: 1000 }]
					: [],
			);
			// FIX (review finding, D3 scope): `estimatedCost` above is the
			// write-premium-INFLATED HOLD — correct for sizing the PENDING
			// reservation (spendPending/proxy.spend/inFlightHoldTotal) and for the
			// policy gate (`estimated_cost`/`budget_remaining_after`, whose
			// documented over-denial trade in D3 depends on the gate seeing the
			// SAME fattened number the ledger actually reserves). It must NEVER
			// become the settled/audited/receipted cost of a call that reports no
			// provider usage — that would price zero cache-write tokens at the
			// cache-write rate. `meteredEstimateCost` is the un-inflated metering
			// estimate (plain `inputPer1k`, unmodified rates) and is the ONLY
			// value the settle-time "no usage reported" fallback may use.
			const meteredEstimateCost = costFromRates(
				rateResolution.rates,
				estimatedInputTokens,
				maxOutputTokens,
			);
			// D5 — the RESOLVED rates this call meters with, published on every
			// record surface below (the estimate-priced stream handle, the stream
			// terminal, the non-stream settle) so a cost can be recomputed from the
			// record alone: `ceil(sum(counts x appliedRates / 1000))`, floored at 1.
			// Resolved ONCE here, from the same authorize-time `rateResolution` A3
			// prices every path with — the published rates and the rates the money
			// used cannot become two different things. This is the D1 resolution, so
			// an absent cache tier appears as `inputPer1k` (what it actually charges),
			// never as a hole an auditor would read as free.
			// A tiered row (`longPrompt`) publishes, on the estimate-priced handle, the tier
			// the ESTIMATE selects (the tier `meteredEstimateCost` was priced at). The
			// settle and the stream terminal re-resolve from the reported usage
			// (`settledAppliedRates`), because the tier is decided per request by its real
			// prompt length. An untiered row resolves to exactly the same object either way.
			const appliedRates = resolveAppliedRates(rateResolution.rates, estimatedInputTokens);

			// Acquire mutex to serialise budget-check + PENDING hold.
			// This prevents concurrent calls from both passing the budget check and
			// overshooting the budget. The attributed-envelope preflight read is taken
			// INSIDE this lock (top of the try below), so a concurrent hold to the same
			// envelope cannot land between the read and the gate — see the note there.
			const releaseBudgetLock = await budgetMutex.acquire();

			// Track the proxy's transferId separately for settle/void
			let proxyTransferId: string | undefined;

			// Track whether the in-flight hold has been released, so
			// the catch handlers below can't double-decrement inFlightHoldTotal
			// (mirrors the guard used in governActionImpl).
			let holdActive = false;
			async function releaseInFlightHold(): Promise<void> {
				if (!holdActive) return;
				holdActive = false;
				const releaseLock = await budgetMutex.acquire();
				// `sessionShare` on BOTH sides: an attributed hold that skipped the
				// increment must skip the matching decrement, or `inFlightHoldTotal`
				// drifts negative and hands the session more headroom than its budget.
				inFlightHoldTotal -= sessionShare(estimatedCost);
				releaseLock();
			}

			// ── Denial boundary 2 of 2: the whole budget-mutex section ──
			// The catch sits OUTSIDE the try/finally that releases the lock, so the
			// append runs with the budget mutex already released. Appending at the
			// throw sites instead would hold the money lock across an fsync, and a
			// denial storm would stall unrelated ALLOWED calls behind it.
			// This boundary ends HERE, before the provider is invoked below: a
			// provider that throws a same-typed error is not a governor decision
			// and must never be audited as one.
			try {
				try {
					// Attributed calls only: ONE batched read of the envelope's live
					// `available`, for the policy numbers below. Taken INSIDE the budget mutex
					// — the same lock that serialises the hold — and BEFORE the gate, so this
					// call's own hold lands only after the read and a CONCURRENT attributed
					// call to the SAME envelope cannot slip its hold between this read and the
					// gate. When the read was OUTSIDE the lock, two such calls both read the
					// pre-hold balance and the second bypassed a hard scarcity tier
					// (`budgetFractionRemaining` / `budgetRunwayHours`) the ledger cannot
					// enforce — TigerBeetle's atomic `debits_must_not_exceed_credits` rejects an
					// OVERSHOOT but never a fractional/runway tier. Serialising the read under
					// the hold's lock makes the gate describe the wallet the hold will debit,
					// exactly as the SESSION path already does (its check reads in-process
					// counters mutated under this same mutex). Cross-process (multi-governor)
					// concurrency still relies on TB atomicity — overshoot only — the same
					// limitation the session path has.
					// A2: a read that FAILS refuses the call outright — the finally below
					// releases the mutex and the ledger-unavailable error propagates before the
					// gate is evaluated or any hold is attempted.
					const envelopeRemaining = await preflightEnvelopeRemaining(engine, isDryRun, envelope);

					// c. Policy gate
					// P1-PARAM-SHADOW: caller `params` are spread FIRST so trusted
					// governance fields (tier/estimated_cost/budget_remaining/
					// budget_remaining_after) CANNOT be shadowed by request-supplied keys.
					// P1-BUDGET-PREFLIGHT: budget_remaining_after is the derived field the
					// single-field gate compares against zero to deny a single overshooting
					// call (the `block-budget-overshoot` default rule).
					//
					// ENVELOPE SCOPING: an ATTRIBUTED call is gated on THE ENVELOPE ITS HOLD
					// WILL DEBIT — `budget_remaining` is that envelope's live ledger
					// `available`, so `block-budget-exhausted` and `block-budget-overshoot`
					// become pre-spend guards on the cost center, ahead of the ledger's own
					// atomic rejection. The gate and the hold therefore always describe the
					// SAME wallet; the case where they could disagree (an unreadable
					// envelope) refused the call above rather than reaching here (A2).
					// `budget_remaining_after` is deliberately UNFLOORED on both paths: it
					// must be allowed to go NEGATIVE, because `block-budget-overshoot` is a
					// non-disableable hard `lt 0` deny and flooring it at zero would
					// structurally disarm that rule on every attributed call.
					// The session numbers still stand for a call that places no hold at all
					// (unattributed, dry-run, no engine) — unchanged, and honest, because
					// nothing debits an envelope on those paths either.
					const sessionRemaining = config.budget - budgetSpent - inFlightHoldTotal;
					const gateRemaining = envelopeRemaining ?? sessionRemaining;
					// P1-BUDGET-TIER-SHADOW: the budget tier fields are trusted-host input,
					// and asserting them here is what stops a request body from supplying its
					// own `budgetFractionRemaining` and satisfying a tier that guards frontier
					// spend. They are now REAL for an attributed call whose scope stated its
					// allocation (D4) — the case this path could not describe before — and
					// stay explicitly `undefined` for every other call, where the honest value
					// is ABSENT: an `exists`-guarded rule then simply does not match, and a
					// hard rule without that guard fires. Never an attacker's number.
					const tierFields =
						envelope !== undefined && envelopeRemaining !== undefined
							? envelopeTierFields(envelope.attribution, envelopeRemaining, Date.now())
							: { budgetFractionRemaining: undefined, budgetRunwayHours: undefined };
					const policyResult = evaluatePolicy(policyRules, {
						// Host-owned PolicyContext fields are stripped BEFORE the spread, not
						// re-asserted after it. The explicit assignments below still say what
						// each trusted field is — but a field someone forgets to re-assert is
						// now simply ABSENT rather than caller-chosen, which is the fail-closed
						// answer. See HOST_CONTROLLED_POLICY_FIELDS for why the hand-maintained
						// list needed a mechanism behind it.
						// Google: the caller's top-level fields beside the request, read once by its request
						// gate and held by reference off the sent request (never sent, serialized or held
						// for); a rule reads below them here, as before. The request's own fields win.
						...sanitizePolicyContext({ ...googlePolicyFields.get(callerArgs), ...params }),
						model,
						tier: config.tier,
						estimated_cost: estimatedCost,
						budget_remaining: gateRemaining,
						budget_remaining_after: gateRemaining - estimatedCost,
						budgetFractionRemaining: tierFields.budgetFractionRemaining,
						budgetRunwayHours: tierFields.budgetRunwayHours,
						// P1-CLOCK-SHADOW: the gate's CLOCK is trusted-host input too.
						// `ruleMatches` evaluates `timeWindows` against
						// `context.timestamp ?? new Date()`, so a request body carrying
						// `{"timestamp": "..."}` would otherwise choose whether a curfew rule
						// fires — walking a call out of a live window, or into a dormant one.
						// Asserted explicitly `undefined` for the same reason as the budget
						// tier fields: absent is the honest value, and absent is what makes
						// the gate read the REAL clock. Time windows are evaluated in LOCAL
						// time by contract (`isWithinTimeWindow` uses getDay/getHours); this
						// changes WHOSE clock the gate reads, never which zone it reads in.
						timestamp: undefined,
						// Structurally un-forgeable: this comes from the caller's own async
						// execution context, which no request body can reach. Asserted after
						// the spread like every other trusted field, `undefined` included.
						cost_center: envelope?.attribution.costCenter,
						// Host-owned, not caller-declared. A request-body `scope`
						// is stripped above; this is the operator's TrustConfig/TrustOpts
						// value, `undefined` included, so a tenant cannot volunteer into
						// a scopePatterns deny the host did not opt into.
						scope: config.scope,
					});
					if (policyResult.decision === "deny") {
						const reason =
							policyResult.reasons.length > 0 ? policyResult.reasons.join("; ") : "Policy denied";
						denial.denialClass = classifyPolicyDenial(policyResult.hardViolations);
						// HARD violations only. A soft warning did not deny anything, and
						// listing it as the cause would name a rule the operator can safely
						// ignore as the reason their call was refused.
						denial.policyRules = toDenialRuleRefs(policyResult.hardViolations);
						if (denial.denialClass === "budget_gate") {
							// The two numbers the gate actually compared — enough to explain a
							// budget refusal without re-deriving anything from the chain.
							denial.budget = { estimatedCost, budgetRemaining: gateRemaining };
						}
						throw new PolicyDeniedError(
							reason,
							derivePolicyHint(policyResult, envelope !== undefined),
						);
					}

					// d. PII check + redact-egress
					if (config.pii !== "off") {
						// Two scans, and block decides on both, so it is never narrower than either.
						// The prompt-field scan reads every string in the prompt fields, control values
						// included. The content scan reads what redaction rewrites, as the SDK sends
						// it: a tool call's JSON arguments decoded, and a Google text part hidden from
						// enumeration that the SDK still sends.
						const piiResult = detectPII(promptParts);
						const contentScan = scanContent(params, requestSchema(params, kind));
						const contentPII = detectContentPII(contentScan);
						contentPIIForAudit = contentPII;
						if ((piiResult.found || contentPII.found) && config.pii === "block") {
							// block mode: throw BEFORE any egress.
							const types = [...new Set([...piiResult.types, ...contentPII.types])];
							denial.denialClass = "pii";
							// TYPE names only — a matched value is the very thing that must
							// not reach the chain, or the DLQ behind it.
							denial.piiTypes = types;
							throw new PolicyDeniedError(
								`PII detected: ${types.join(", ")}`,
								'PII enforcement blocked this call. Use { pii: "warn" } to log instead, or { pii: "redact" } to strip PII before egress.',
							);
						}
						if (config.pii === "redact") {
							// redact mode: forward a copy with each CONTENT value (what the model reads)
							// that holds PII replaced. Every control value (credentials, headers, cache
							// keys, metadata, ids, replayed reasoning) is sent as the caller wrote it. Only
							// the containers on the way to a replaced value are copied; everything else is
							// the caller's own value, by reference, so Google's `config.abortSignal` and
							// callable tools reach the SDK as they were. The caller's original object is
							// never mutated. A field the provider's schema does not name is not rewritten,
							// and is reported by path.
							reportUnlistedFields(kind, contentScan.unlisted, piiUnlistedReported);
							const rewrite = contentPII.found;
							const redactedBody = rewrite
								? (redactContent(params, contentScan) as Record<string, unknown>)
								: params;
							// What the prompt-field scan detects and redaction cannot rewrite without changing
							// the call (a name or an id, an object key, a number in a tool call's JSON
							// arguments, replayed reasoning, a field the schema does not name) is refused
							// as block refuses it, before any egress: redact never sends a value either scan
							// detects.
							const left = piiResult.found
								? detectPII(extractPromptParts(redactedBody, kind))
								: piiResult;
							if (left.found) {
								denial.denialClass = "pii";
								denial.piiTypes = left.types;
								throw new PolicyDeniedError(
									`PII detected: ${left.types.join(", ")}`,
									'PII redaction cannot remove it without changing a value the call needs as written (a name or id, an object key, a number, replayed reasoning). Remove it from the request, or use { pii: "warn" } to send it and log the types.',
								);
							}
							if (rewrite) forwardArgs = [redactedBody, ...args.slice(1)];
						}
						// "warn" mode: continue, no transform (audit copy is redacted later).
					}

					// d2. Injection detection
					if (config.injection !== "off") {
						const injectionResult = detectInjection(promptParts);
						if (injectionResult.detected) {
							if (config.injection === "block") {
								denial.denialClass = "injection";
								denial.injectionPatterns = injectionResult.patterns;
								throw new PolicyDeniedError(
									`Prompt injection detected: ${injectionResult.patterns.join(", ")}`,
									'Injection enforcement blocked this call. Use { injection: "warn" } to log instead of block.',
								);
							}
							// warn: log to audit trail (non-fatal)
							await audit
								.appendEvent({
									kind: "injection_detected",
									actor: "local",
									data: {
										patterns: injectionResult.patterns,
										score: injectionResult.score,
										model,
										// The call this detection belongs to. Injection scanning runs
										// BEFORE the hold, but `transferId` is already minted, so
										// carrying it lets a consumer correlate a detection with its
										// OWN call rather than reconciling aggregate counts — which
										// mis-attributes whenever a detected call is rejected and a
										// different clean call completes.
										transferId,
										...costCenterAudit,
									},
								})
								.catch(() => {});
							// Feed the anomaly detector so cascading injections trip the breaker.
							anomalyDetector.observe({
								kind: "injection",
								patterns: injectionResult.patterns,
							});
						}
					}

					// e. Failure mode 15.4: TigerBeetle / engine unreachable — PENDING hold
					if (proxyConn != null && !isDryRun) {
						try {
							// Capture the proxy's returned transferId
							const proxyResult = await proxyConn.spend({
								model,
								estimatedCost,
								actor: "local",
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
								amount: estimatedCost,
								// Attributed → the envelope pays. Unattributed → the key is
								// OMITTED, not passed as undefined, so the engine's default
								// (the session holding wallet) is reached by exactly the path
								// it was before envelopes existed.
								...(envelope !== undefined ? { debitAccountId: envelope.accountId } : {}),
							});
						} catch (holdErr) {
							// P1-LEDGER-ENFORCE: an over-budget reservation is rejected
							// atomically by the ledger. Surface it as a hard budget DENY —
							// NOT as "ledger unavailable" (which would misreport a budget cap
							// as an outage). This throws out of the budget-section try, runs
							// its finally (releases the budget lock), and propagates without
							// a hold to void — exactly mirroring the policy-deny control flow.
							if (holdErr instanceof InsufficientBalanceError) {
								// An attributed rejection is re-presented in the caller's terms:
								// the `parent::costCenter` label instead of a derived account id,
								// and the remedy that actually funds an envelope.
								throw envelope === undefined
									? holdErr
									: asEnvelopeBalanceError(holdErr, envelope.label);
							}
							// Genuine ledger outage — do NOT forward to provider.
							throw new LedgerUnavailableError(
								holdErr instanceof Error ? holdErr.message : String(holdErr),
							);
						}
						// The hold landed. Record WHICH wallet it debited — every session
						// counter below is conditioned on this one answer.
						envelopeDebited = envelope !== undefined;
					}

					// Track in-flight hold cost for accurate budget calculations — the
					// SESSION wallet's share of it, which is nothing once the envelope paid.
					inFlightHoldTotal += sessionShare(estimatedCost);
					holdActive = true; // Arm the guard
				} finally {
					// Release lock after budget check + hold are complete
					releaseBudgetLock();
				}
			} catch (denialErr) {
				// The lock is already released by the finally above — this is the
				// whole point of the nesting. Non-denials (a ledger outage, a
				// destroyed client) fall through untouched: they either have their
				// own event or are not governance decisions at all.
				if (isGovernanceDenial(denialErr)) {
					await appendDenialEvent({
						audit,
						actor: "local",
						error: denialErr,
						record: denial,
						fields: {
							model,
							endpointClass: endpoint.class,
							transferId,
							estimatedCost,
							promptParts,
							...costCenterAudit,
						},
					});
				}
				throw denialErr;
			}

			// e0. M2 usage injection (A4): for local openai streams, opt in to the
			// server's final usage chunk (Ollama emits /v1 streaming usage ONLY when
			// stream_options.include_usage is set). The merge preserves the caller's
			// other stream_options fields and respects an explicit include_usage.
			// The resulting usage chunk is FORWARDED to the consumer unmodified
			// (transparent middleware). Task 3/A6: the OpenAI Responses API is EXCLUDED
			// — stream_options.include_usage is chat.completions-only; Responses carries
			// usage automatically on the terminal `response.completed` event, and
			// injecting the param would be an unknown field on the Responses request.
			let preInjectionArgs: unknown[] | null = null;
			// A cloud request is changed only for a host that accepts the field (USAGE_OPTION_HOSTS). It
			// is never retried without it: that host accepts it, so a failure is about something else,
			// and the caller's stream must not show the usage chunk they did not ask for.
			let withholdUsageTail = false;
			if (kind === "openai" && surfaceKind !== "openai-responses") {
				if (endpoint.class === "local" && config.local.injectUsageOptions) {
					const injected = withInjectedUsageOptions(forwardArgs);
					if (injected != null) {
						preInjectionArgs = forwardArgs;
						forwardArgs = injected;
					}
				} else if (
					endpoint.class === "cloud" &&
					config.cloud.injectUsageOptions &&
					acceptsUsageOption(endpoint.baseURL)
				) {
					const injected = withInjectedUsageOptions(forwardArgs);
					if (injected != null) {
						forwardArgs = injected;
						withholdUsageTail = true;
					}
				}
			}

			// The stream helper's MessageStream reads the SDK-only `parse` hook off its params
			// (`zodOutputFormat` structured output). The snapshot and the redacted clone are both
			// rebuilt from enumerable data, so neither carries a function: it is given back to
			// whatever object is finally forwarded, ONCE, after every clone is made. A function is
			// not wire data, so the bytes sent stay exactly the bytes scanned.
			if (surfaceKind === "stream-helper") {
				graftParseHooks(originalParams, forwardArgs[0] as Record<string, unknown>);
			}

			// e. Forward to original SDK. P3-PII-REDACT-EGRESS: forwardArgs is the
			// redacted clone in redact mode, or the original args otherwise.
			let settled = true;
			// D4: set only when the engine capped the post at the reserved hold. The
			// stream and non-stream terminals are mutually exclusive for one hold, so
			// they share this the same way they share `settled`.
			let postedCost: number | undefined;
			// D4 event-order buffer for the STREAM terminal: the truncation is learned at
			// POST time but the `settlement_shortfall` event may only be appended AFTER
			// this call's `llm_call`, so it is parked here and drained below.
			let streamShortfall: { posted: number; shortfall: number } | undefined;

			// A2: one idempotent finalize gate per hold. The FIRST terminal signal for
			// this authorization wins and claims the single ledger outcome (settle XOR
			// void); every later signal returns false and MUST NOT mutate the ledger.
			// Every terminal path routes through it: the non-stream settle + its
			// outer-catch void, the stream onComplete/onError closures below, and
			// (Tasks 2/3) any new surface's emitter/iterator/error/abort listeners. A
			// duplicate terminal signal can neither double-settle nor double-void.
			let finalizeState: "pending" | "settled" | "voided" = "pending";
			function finalizeOnce(outcome: "settle" | "void"): boolean {
				if (finalizeState !== "pending") return false;
				finalizeState = outcome === "settle" ? "settled" : "voided";
				return true;
			}

			// Estimate-priced stream receipt (settled:false). Serves as the initial
			// handle returned to the caller AND the idempotent fallback a duplicate
			// stream terminal returns after the hold was already resolved.
			const buildEstimatedStreamReceipt = (): TrustReceipt => {
				const streamEstimateHash = createHash("sha256").update(transferId).digest("hex");
				return {
					transferId,
					cost: estimatedCost,
					budgetRemaining: config.budget - budgetSpent - inFlightHoldTotal,
					auditHash: callAuditDegraded ? "AUDIT_DEGRADED" : streamEstimateHash,
					chainPath: join(VAULT_DIR, "audit"),
					receiptUrl: opts?.proxy != null ? `${VERIFY_URL_BASE}/${transferId}` : null,
					settled: false, // Not settled yet — stream hasn't been consumed
					model,
					provider: kind,
					timestamp: new Date().toISOString(),
					// M2: authorize-time scope, already fixed for the eventual settle (A3).
					endpoint: { class: endpoint.class, runtime: endpoint.runtime },
					// D5: no `usage` — nothing has been reported yet, and this handle's
					// `cost` is the ESTIMATE, which no set of counts reproduces. The
					// rates are published anyway: they are the rates the eventual
					// settle will meter with (A3 fixes them at authorize).
					meter: {
						costBasis: rateResolution.costBasis,
						rateSource: rateResolution.rateSource,
					},
					// P1-2: this handle is the one record surface the caller holds
					// BEFORE the settle writes anything, so it is exactly the object a
					// mutation would travel from. Its own frozen copy.
					pricing: {
						appliedRates: copyAppliedRates(appliedRates),
						tableVersion: PRICING_TABLE_VERSION,
					},
					chargeFormula: CHARGE_FORMULA,
					...(callAuditDegraded ? { auditDegraded: true as const } : {}),
					// Flag proxy stub receipts
					...(proxyConn != null ? { proxyStub: true as const } : {}),
				};
			};

			// Terminal stream settlement (A2 settle branch). Idempotent via
			// finalizeOnce: budget commit + ledger POST + llm_call audit happen AT MOST
			// ONCE per hold. Tasks 2/3 reuse this verbatim — the
			// Anthropic MessageStream 'finalMessage' listener and any new stream surface
			// call it with a StreamCompletion built from final usage. Does NOT touch
			// inFlightStreamCount — the caller (createGovernedStream wiring, or a new
			// surface's listener) owns that counter.
			let streamSettledReceipt: TrustReceipt | undefined;
			const finalizeStreamSettle = async (completion: StreamCompletion): Promise<TrustReceipt> => {
				if (!finalizeOnce("settle")) {
					// A duplicate terminal (e.g. 'finalMessage' after 'end', or a settle
					// racing an abort-void): never mutate the ledger again.
					return streamSettledReceipt ?? buildEstimatedStreamReceipt();
				}

				// Determine cost: use provider usage if reported, else max(estimate, the
				// usable counts). A3: priced with the rate resolution captured at authorize;
				// A11: costFromRates floors at 1 even for 0/0 usage.
				//
				// D5 — ONE sanitized snapshot. `sanitizeUsage` is the single gate the
				// four tiers pass through before they reach either `costFromRates` or
				// (Task 5) record emission, so the money and the record can never derive
				// from different objects, and a non-finite provider count can never
				// reach audit canonicalization. It also enforces the provenance rule:
				// a "provider" label survives only when input AND output are usable
				// counts, so a stream that reported neither cannot be published as
				// provider-sourced.
				const usageSnapshot = withSupported1hTier(
					withImplausible(
						sanitizeUsage({
							inputTokens: completion.usage.inputTokens,
							outputTokens: completion.usage.outputTokens,
							cacheReadTokens: completion.usage.cacheReadTokens,
							cacheWriteTokens: completion.usage.cacheWriteTokens,
							cacheWrite1hTokens: completion.usage.cacheWrite1hTokens,
							source: completion.usageReported ? "provider" : "estimated",
						}),
						completion.implausible,
						completion.implausibleBy,
					),
					rateResolution.rates,
					rateResolution.rateSource !== "table",
				);
				// D5: the record half of the SAME snapshot the cost comes from —
				// present iff provider-sourced, omitted (never zero-filled) otherwise.
				// Govern prices from counts only when provider-sourced: any other settle costs
				// max(metered estimate, its usable counts) and publishes no usage.
				const usageAudit = publishableUsageFields(
					usageSnapshot,
					rateResolution.rates,
					usageSnapshot.source === "provider",
				);
				// A reported count above the per-tier plausibility ceiling is not usage (see
				// MAX_PLAUSIBLE_TOKENS_PER_TIER): the snapshot is "estimated", so the call is charged at the
				// estimate, and the anomaly is reported on stderr and, after the `llm_call` it annotates, on the chain.
				const implausibleData = implausibleUsageData(usageSnapshot, { model, transferId });
				if (implausibleData !== undefined) {
					process.stderr.write(
						`[usertrust] implausible usage for ${transferId}: charged at the estimate, not the reported counts\n`,
					);
				}
				// The rates this call SETTLES at: a tiered row (`longPrompt`) re-resolves its
				// tier from the REPORTED prompt length, the same counts `costFromRates` prices
				// below, so the record reproduces the cost. Without provider usage the cost is
				// the estimate, and so are the rates.
				// Without provider usage (an incomplete report, a stream cut before both sides arrived, or
				// none): at least the un-inflated metering estimate, never the fattened hold (see the
				// `meteredEstimateCost` comment at the hold-sizing site), and never less than the usable
				// counts show (`incompleteReportCost`).
				// The prompt length the counts' tier is chosen from (a `longPrompt` row): a provider-sourced
				// report keeps its own; any other is held to no cheaper a tier than the prompt it was
				// authorized with, since its input may be missing and priced as 0.
				const countsPrompt = promptTokenCount(
					usageSnapshot.inputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
				);
				const countsTierPrompt =
					usageSnapshot.source === "provider"
						? countsPrompt
						: Math.max(countsPrompt, estimatedInputTokens);
				// The web search fee: charged only when a complete provider report priced the call, so a record that
				// carries a fee always carries the counts and rates the rest of its cost adds up from. A stream cut short
				// of that, or one that reports no usage, follows the rules for one and is charged no fee. A count that
				// cannot be used charges nothing and is recorded after the `llm_call`; the tokens are priced as usual.
				const searchReading = searchPlan === undefined ? undefined : completion.webSearch;
				const toolFees =
					searchPlan !== undefined && usageSnapshot.source === "provider"
						? webSearchFees(searchReading, webSearchSettleRate(searchPlan, searchReading))
						: undefined;
				const implausibleRecord = withRefusedToolUse(implausibleData, searchReading, {
					model,
					transferId,
				});
				if (searchReading?.refused !== undefined) {
					process.stderr.write(
						`[usertrust] web search count refused for ${transferId}: no search fee charged\n`,
					);
				}
				const countsCost = costFromRates(
					rateResolution.rates,
					usageSnapshot.inputTokens,
					usageSnapshot.outputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
					usageSnapshot.cacheWrite1hTokens ?? 0,
					countsTierPrompt,
					toolFees,
				);
				const incomplete =
					usageSnapshot.source === "provider"
						? undefined
						: incompleteReportCost(countsCost, meteredEstimateCost);
				const settledAppliedRates =
					incomplete === undefined || incomplete.countsWon
						? resolveAppliedRates(rateResolution.rates, countsTierPrompt)
						: appliedRates;
				const usageSource: "provider" | "estimated" = usageSnapshot.source;
				const streamCost = incomplete === undefined ? countsCost : incomplete.cost;

				// Release in-flight hold and commit budget under mutex.
				// The holdActive guard prevents double-release.
				if (holdActive) {
					holdActive = false;
					const releaseLock = await budgetMutex.acquire();
					inFlightHoldTotal -= sessionShare(estimatedCost);
					budgetSpent += sessionShare(streamCost);
					releaseLock();
				} else {
					// Hold already released — still need to record the spend.
					const releaseLock = await budgetMutex.acquire();
					budgetSpent += sessionShare(streamCost);
					releaseLock();
				}
				// Persist cumulative spend to disk (session spend only — an
				// envelope's burn is the ledger's to report, and writing it here would
				// shrink the next run's holding-wallet seed by money it never paid).
				await persistSessionSpend();
				cb.recordSuccess();

				if (proxyConn != null && !isDryRun) {
					try {
						// Use the proxy's transferId for settlement
						await proxyConn.settle(proxyTransferId ?? transferId, streamCost);
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: "local",
								data: {
									model,
									cost: streamCost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				} else if (engine != null && !isDryRun) {
					try {
						// Post the ACTUAL consumed cost (RECON #3), capped by the engine
						// at the reserved hold; a truncation comes back as `shortfall`.
						const postResult = await engine.postPendingSpend(transferId, streamCost);
						if (postResult != null && postResult.shortfall > 0) {
							postedCost = postResult.posted;
							// EVENT ORDER: captured here, APPENDED after `llm_call` below.
							// `verifyTransaction` resolves a transfer by the FIRST chain event
							// whose `data.transferId` matches, so a shortfall written ahead of
							// its `llm_call` would render this settled call as PENDING with no
							// cost. The correction must annotate the settlement, never precede it.
							streamShortfall = { posted: postResult.posted, shortfall: postResult.shortfall };
						}
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: "local",
								data: {
									model,
									cost: streamCost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				}

				const syntheticHash = createHash("sha256").update(transferId).digest("hex");
				let auditHash = syntheticHash;
				let streamLlmAppended = false;
				try {
					const auditEventData: Record<string, unknown> = {
						model,
						cost: streamCost,
						settled,
						transferId,
						usageSource,
						// D5: the durable record carries the four tiers AND the rates
						// that priced them — the receipt is a return value the caller
						// may drop, the chain event is what an auditor reads.
						...usageAudit,
						// Present only when a fee was charged, and then the formula names it: every other record is
						// the bytes it always was.
						...(toolFees !== undefined ? { toolFees } : {}),
						// P1-1: the chain event keeps its FLAT shape (`data` is
						// documented open in audit-event.v1 and already flattens the
						// receipt's meter as costBasis/rateSource/endpointClass). The
						// relocation was forced by v1's closed `meter` object, which
						// has no counterpart here. P1-2: its own frozen copy.
						appliedRates: copyAppliedRates(settledAppliedRates),
						pricingTableVersion: PRICING_TABLE_VERSION,
						chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
						chunksDelivered: completion.chunksDelivered,
						// M2: metering provenance mirrors the receipt (A3 authorize-time scope).
						endpointClass: endpoint.class,
						costBasis: rateResolution.costBasis,
						rateSource: rateResolution.rateSource,
						...costCenterAudit,
					};
					if (config.pii === "warn" || config.pii === "redact") {
						const pii = auditPII(redactPII(promptParts).detection, contentPIIForAudit);
						if (pii !== undefined) {
							auditEventData.piiDetected = pii.types;
							auditEventData.piiPaths = pii.paths;
						}
					}
					const auditEvent = await audit.appendEvent({
						kind: "llm_call",
						actor: "local",
						data: auditEventData,
					});
					auditHash = auditEvent.hash;
					streamLlmAppended = true;
				} catch {
					callAuditDegraded = true;
				}

				// The implausible-usage report, like the truncation correction below, goes AFTER the `llm_call` it
				// annotates: `verifyTransaction` resolves a transfer by the FIRST event carrying its transferId. Only
				// after a SUCCESSFUL `llm_call` append: otherwise it would become the transfer's first event, and the
				// settlement would resolve to an annotation (or, under failClosed, a refused call would leave one).
				if (implausibleRecord !== undefined && streamLlmAppended) {
					await audit
						.appendEvent({
							kind: "usage_implausible",
							actor: "local",
							data: { ...implausibleRecord, ...costCenterAudit },
						})
						.catch(() => {
							callAuditDegraded = true;
						});
				}

				// D4: the truncation correction, appended AFTER the `llm_call` it
				// annotates (see the capture at the POST above). Still advisory — a chain
				// that cannot take it degrades the receipt and NEVER unwinds a settlement
				// that already committed.
				if (streamShortfall !== undefined) {
					await audit
						.appendEvent({
							kind: "settlement_shortfall",
							actor: "local",
							data: {
								model,
								actual: streamCost,
								posted: streamShortfall.posted,
								shortfall: streamShortfall.shortfall,
								transferId,
								...costCenterAudit,
							},
						})
						.catch(() => {
							callAuditDegraded = true;
						});
				}

				// P3-AUDIT-FAILCLOSED (streaming): chunks were already delivered, so the
				// strongest post-delivery signal is to REJECT `.receipt`. The caller's
				// finally decrements inFlightStreamCount so destroy() never blocks.
				if (config.audit.failClosed && (callAuditDegraded || audit.isDegraded())) {
					throw new AuditDegradedError(
						`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ${transferId}`,
					);
				}

				// D7: the envelope snapshot is read AFTER the POST, so it reports what
				// the cost center actually holds now rather than in-memory arithmetic
				// that drifts the moment another process spends from the same envelope.
				// It observes; it never decides. A read that fails omits the block —
				// this runs after the money committed, and a report must never unwind
				// or re-decide a settlement. It is a POST-SETTLEMENT observation, so it
				// is attached ONLY when `settled` — an ambiguous settlement (POST
				// rejected) may still be pending and be posted or voided later, making
				// the balance transient; we do not even read the ledger for it then.
				const streamBudget = settled
					? envelopeReceiptBudget(
							envelope,
							await snapshotEnvelopeRemaining(engine, isDryRun, envelope),
						)
					: undefined;

				const streamReceipt: TrustReceipt = {
					transferId,
					cost: streamCost,
					budgetRemaining: config.budget - budgetSpent - inFlightHoldTotal,
					auditHash: callAuditDegraded ? "AUDIT_DEGRADED" : auditHash,
					chainPath: join(VAULT_DIR, "audit"),
					receiptUrl: opts?.proxy != null ? `${VERIFY_URL_BASE}/${transferId}` : null,
					settled,
					model,
					provider: kind,
					timestamp: new Date().toISOString(),
					usageSource,
					// D5: present IFF provider-sourced — same snapshot the cost came from.
					...usageAudit,
					...(toolFees !== undefined ? { toolFees } : {}),
					chunksDelivered: completion.chunksDelivered,
					// M2 provenance (A6: computeMs omitted — no compute-time source here).
					endpoint: { class: endpoint.class, runtime: endpoint.runtime },
					meter: {
						costBasis: rateResolution.costBasis,
						rateSource: rateResolution.rateSource,
					},
					// D5: what the rates WERE, beside where they came from — a sibling
					// of `meter`, not a member of it (P1-1). P1-2: its own frozen copy.
					pricing: {
						appliedRates: copyAppliedRates(settledAppliedRates),
						tableVersion: PRICING_TABLE_VERSION,
					},
					chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
					...(postedCost !== undefined ? { postedCost } : {}),
					...(streamBudget !== undefined ? { budget: streamBudget } : {}),
					...(callAuditDegraded ? { auditDegraded: true as const } : {}),
					// Flag proxy stub receipts
					...(proxyConn != null ? { proxyStub: true as const } : {}),
				};
				streamSettledReceipt = streamReceipt;
				return streamReceipt;
			};

			// Terminal stream void (A2 void branch). Idempotent via finalizeOnce:
			// releases the hold and voids the ledger AT MOST ONCE. Tasks 2/3 reuse this
			// for the Anthropic MessageStream 'error'/'abort' listeners and any new
			// stream surface's error path. Does NOT touch inFlightStreamCount.
			const finalizeStreamVoid = async (
				error: unknown,
				partial: StreamCompletion,
			): Promise<void> => {
				if (!finalizeOnce("void")) return;

				// Release in-flight hold under mutex (guarded).
				await releaseInFlightHold();

				cb.recordFailure();

				// Best-effort audit of partial delivery
				audit
					.appendEvent({
						kind: "stream_partial_delivery",
						actor: "local",
						data: {
							transferId,
							model,
							chunksDelivered: partial.chunksDelivered,
							partialInputTokens: partial.usage.inputTokens,
							partialOutputTokens: partial.usage.outputTokens,
							usageReported: partial.usageReported,
							...costCenterAudit,
							error: (() => {
								const raw = error instanceof Error ? error.message : String(error);
								return config.pii === "warn" || config.pii === "redact"
									? (redactPII(raw).data as string).slice(0, 200)
									: raw.slice(0, 200);
							})(),
						},
					})
					.catch(() => {});

				if (proxyConn != null && !isDryRun) {
					// Use the proxy's transferId for void
					proxyConn.void(proxyTransferId ?? transferId).catch(() => {});
				} else if (engine != null && !isDryRun) {
					engine.voidPendingSpend(transferId).catch(() => {});
				}
			};

			// A1: settle an Anthropic MessageStream (messages.stream /
			// beta.messages.stream) via its MULTICAST event emitter, never by consuming
			// its single-owner async iterator (that belongs to the caller). The stream
			// self-drives, so finalMessage/error/abort fire even if the caller never
			// consumes (A4); the TigerBeetle PENDING 300s timeout (see destroy() and
			// createPendingTransfer) is the last-resort backstop for a hold whose
			// terminal event never arrives. finalizeOnce makes the six-mode consumption
			// matrix safe: settle XOR void, exactly one ledger mutation.
			const settleViaMessageStream = (streamObj: unknown): TrustedResponse<unknown> => {
				// The initial handle: estimate-priced, settled:false — identical to the
				// generic stream path. The caller reads the real receipt off `.receipt`.
				const estimatedReceipt = buildEstimatedStreamReceipt();

				const emitter =
					streamObj != null && typeof streamObj === "object"
						? (streamObj as {
								on?: (event: string, listener: (...a: unknown[]) => void) => unknown;
								abort?: () => void;
							})
						: null;

				// This closure OWNS inFlightStreamCount for the stream's lifetime; the
				// finalize* gates never touch it. Release it EXACTLY ONCE no matter how
				// many terminal events fire (finalMessage-then-abort race, error-after-
				// end, …) so destroy() never blocks and the counter never drifts.
				inFlightStreamCount++;
				let streamCountReleased = false;
				const releaseStreamCount = (): void => {
					if (streamCountReleased) return;
					streamCountReleased = true;
					inFlightStreamCount--;
				};

				// `.receipt`: resolves with the settled receipt, rejects on a genuine
				// stream error / failClosed. Built BEFORE the feature-detect branch so BOTH
				// the emitter path and the non-emitter fallback expose a live `.receipt` the
				// caller can await for the settled outcome. F8: governance never SILENTLY
				// swallows a stream failure — a consumer who awaits `.receipt` always sees
				// the error (the pre-attached catch below is a SEPARATE branch: promises are
				// multicast, so it silences the unhandled-rejection ONLY for a fire-and-forget
				// consumer that never awaits `.receipt`, never registers an error handler, and
				// never calls done()/finalMessage() — that narrow gap is documented).
				let receiptResolve!: (r: TrustReceipt) => void;
				let receiptReject!: (e: unknown) => void;
				const receiptPromise = new Promise<TrustReceipt>((res, rej) => {
					receiptResolve = res;
					receiptReject = rej;
				});
				receiptPromise.catch(() => {});

				// Expose `.receipt` on the returned stream object (best-effort — a frozen or
				// non-object stream simply omits it; the terminal events still settle
				// governance).
				const attachReceipt = (): void => {
					if (streamObj == null || typeof streamObj !== "object") return;
					try {
						Object.assign(streamObj as object, { receipt: receiptPromise });
					} catch {
						// non-extensible target — skip
					}
				};

				// A3: a helper that connected is a billable SUCCESS. If the forwarded
				// object is not an event-emitter MessageStream (feature-detect miss / an
				// SDK too old to return one), we cannot tap emitter events — settle at
				// ESTIMATE now so the hold never dangles, resolve `.receipt` from that
				// background settle (mirroring the finalMessage path), and hand the object
				// back raw.
				if (emitter == null || typeof emitter.on !== "function") {
					finalizeStreamSettle({
						usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
						chunksDelivered: 0,
						usageReported: false,
					})
						.then(receiptResolve, receiptReject)
						.finally(releaseStreamCount);
					attachReceipt();
					return { response: streamObj, receipt: estimatedReceipt };
				}

				// Non-consuming chunk accounting: streamEvent is multicast, so tapping it
				// does not steal the caller's iterator. Mirrors the wrapStream tap so
				// partial-void audits and a usage-less finalMessage both carry real
				// numbers, and (best-effort, A1) trips the shared anomaly detector.
				let chunksDelivered = 0;
				let accInput = 0;
				let accOutput = 0;
				// D2/D4: the cache tiers accumulate alongside input/output. They do NOT
				// set accUsageReported on their own — D5 provenance needs input AND
				// output — but they are real billed tokens, so a partial settle carries
				// them.
				let accCacheRead = 0;
				let accCacheWrite = 0;
				let accCacheWrite1h = 0;
				let accUsageReported = false;
				// D5: provider-sourced only once BOTH a usable input (message_start) and a usable output
				// (message_delta) were seen, an explicit 0 included. A consumer that aborts before the
				// message_delta settles the partial below at no less than the estimate.
				let accInputSeen = false;
				let accOutputSeen = false;
				let accImplausible: Partial<Record<UsageTier, number>> | undefined;
				let accImplausibleBy: ImplausibleChecks | undefined;
				const noteImplausible = (reading: {
					implausible?: Partial<Record<UsageTier, number>> | undefined;
					implausibleBy?: ImplausibleChecks | undefined;
				}): void => {
					({ implausible: accImplausible, implausibleBy: accImplausibleBy } = mergeImplausible(
						accImplausible,
						accImplausibleBy,
						reading.implausible,
						reading.implausibleBy,
					));
				};
				// R1: set TRUE before governance calls emitter.abort() on an anomaly trip,
				// so the 'abort' handler can distinguish a governance cutoff (void + breaker
				// failure) from a genuine consumer abort (F9 settle-partial).
				let anomalyAbort = false;
				// The web searches reported so far: the largest reading, never a sum (`largerWebSearchReading`).
				let accWebSearch: WebSearchReading | undefined;
				const partial = (): StreamCompletion => ({
					usage: {
						inputTokens: accInput,
						outputTokens: accOutput,
						cacheReadTokens: accCacheRead,
						cacheWriteTokens: accCacheWrite,
						cacheWrite1hTokens: accCacheWrite1h,
					},
					chunksDelivered,
					usageReported: accUsageReported,
					implausible: accImplausible,
					implausibleBy: accImplausibleBy,
					webSearch: accWebSearch,
				});

				emitter.on("streamEvent", (event: unknown) => {
					chunksDelivered++;
					const tokens = extractAnthropicStreamUsage(event);
					noteImplausible(tokens);
					accWebSearch = largerWebSearchReading(
						accWebSearch,
						readStreamWebSearches("anthropic", event),
					);
					let deltaTokens = 0;
					if (tokens.inputTokens > accInput) {
						deltaTokens += tokens.inputTokens - accInput;
						accInput = tokens.inputTokens;
					}
					if (tokens.outputTokens > accOutput) {
						deltaTokens += tokens.outputTokens - accOutput;
						accOutput = tokens.outputTokens;
					}
					if (tokens.inputReported === true) accInputSeen = true;
					if (tokens.outputReported === true) accOutputSeen = true;
					accUsageReported = accInputSeen && accOutputSeen;
					// D7: cache-tier deltas count toward deltaTokens too — a cache-heavy
					// chunk with near-zero fresh input/output must not read as idle.
					if (tokens.cacheReadTokens > accCacheRead) {
						deltaTokens += tokens.cacheReadTokens - accCacheRead;
						accCacheRead = tokens.cacheReadTokens;
					}
					if (tokens.cacheWriteTokens > accCacheWrite) {
						deltaTokens += tokens.cacheWriteTokens - accCacheWrite;
						accCacheWrite = tokens.cacheWriteTokens;
					}
					// A subset of the write total: it only rises with it.
					if (tokens.cacheWrite1hTokens > accCacheWrite1h) {
						accCacheWrite1h = tokens.cacheWrite1hTokens;
					}
					if (!config.anomaly.enabled) return;
					anomalyDetector.observe({
						kind: "chunk",
						deltaTokens,
						cumulativeInputTokens: accInput,
						cumulativeOutputTokens: accOutput,
						cumulativeCacheReadTokens: accCacheRead,
						cumulativeCacheWriteTokens: accCacheWrite,
						cumulativeCacheWrite1hTokens: accCacheWrite1h,
						// M2: stamp the per-call scope so the SHARED detector prices this
						// event with the same scoped rates as settlement.
						model,
						endpointClass: endpoint.class,
					});
					const verdict = anomalyDetector.check();
					if (verdict.tripped) {
						audit
							.appendEvent({
								kind: "anomaly_detected",
								actor: "local",
								data: {
									anomalyKind: verdict.kind,
									message: verdict.message,
									metric: verdict.metric,
									threshold: verdict.threshold,
									model,
									transferId,
									provider: kind,
									...costCenterAudit,
								},
							})
							.catch(() => {});
						// A1 best-effort mid-stream cutoff (full parity deferred). R1: flag
						// this as a GOVERNANCE abort BEFORE aborting so the 'abort' handler
						// VOIDs + records a breaker failure — same ledger + breaker outcome as
						// the generic createGovernedStream anomaly path (which throws
						// AnomalyError → finalizeStreamVoid). finalizeOnce keeps it safe if a
						// finalMessage is already in flight.
						anomalyAbort = true;
						if (typeof emitter.abort === "function") emitter.abort();
					}
				});

				emitter.on("finalMessage", (msg: unknown) => {
					// A3: usage-extraction failure after a successful stream never voids. F3: MERGE
					// per-field — a finalMessage that carries only one field (or null for the other)
					// keeps the counter accumulated from streamEvent for the MISSING field, rather than
					// zeroing it. Reported (priced from the counts) only when each of input and output
					// was usable in one source or the other; otherwise the merged counts settle as an
					// incomplete report, at no less than the estimate.
					const finalUsage = readFinalMessageUsage(msg);
					noteImplausible(finalUsage);
					const inputSeen = finalUsage.inputTokens !== undefined || accInputSeen;
					const outputSeen = finalUsage.outputTokens !== undefined || accOutputSeen;
					const completion: StreamCompletion = {
						usage: {
							inputTokens: finalUsage.inputTokens ?? accInput,
							outputTokens: finalUsage.outputTokens ?? accOutput,
							cacheReadTokens: finalUsage.cacheReadTokens ?? accCacheRead,
							cacheWriteTokens: finalUsage.cacheWriteTokens ?? accCacheWrite,
							cacheWrite1hTokens: finalUsage.cacheWrite1hTokens ?? accCacheWrite1h,
						},
						chunksDelivered,
						usageReported: inputSeen && outputSeen,
						implausible: accImplausible,
						implausibleBy: accImplausibleBy,
						// The final message repeats the count the events carried: the larger stands, once.
						webSearch: largerWebSearchReading(accWebSearch, readWebSearches("anthropic", msg)),
					};
					finalizeStreamSettle(completion)
						.then(receiptResolve, receiptReject)
						.finally(releaseStreamCount);
				});

				const voidVia = (error: unknown): void => {
					// finalizeStreamVoid claims finalizeOnce("void") SYNCHRONOUSLY at its
					// top, so finalizeState reflects the outcome the moment it returns.
					finalizeStreamVoid(error, partial()).finally(releaseStreamCount);
					// Only surface the void on `.receipt` when THIS terminal actually won
					// the gate. A late abort after a settle is a ledger no-op (finalizeOnce
					// already granted "settle") — it must not reject a receipt the settle
					// path will resolve, even though that settle's async is still in flight.
					if (finalizeState === "voided") receiptReject(error);
				};

				// F9: a consumer-initiated abort surfaces as the SDK's 'abort' event
				// (APIUserAbortError), distinct from the provider-failure 'error' event. It
				// is an early EXIT, not a failure: settle at the PARTIAL accumulated usage
				// (mirroring the generic governed-stream break-out-of-for-await path) instead
				// of voiding, and never record a circuit-breaker failure — a caller who
				// aborts N streams must not trip the breaker. finalizeStreamSettle records
				// success. The `pending` guard makes a LATE abort after a real terminal a
				// clean no-op: without it the no-op settle would resolve `.receipt` with a
				// stale estimate, racing (and beating) the winning terminal's async settle.
				const settlePartialVia = (): void => {
					if (finalizeState !== "pending") return;
					finalizeStreamSettle(partial())
						.then(receiptResolve, receiptReject)
						.finally(releaseStreamCount);
				};

				emitter.on("error", (err: unknown) => voidVia(err ?? new Error("stream error")));
				// R1: a GOVERNANCE anomaly cutoff (anomalyAbort) is a provider-side FAILURE —
				// void the hold + record a breaker failure, matching the generic path. A
				// genuine consumer abort is an early exit — settle the partial usage (F9).
				emitter.on("abort", (err: unknown) => {
					if (anomalyAbort) {
						voidVia(err ?? new Error("anomaly cutoff"));
					} else {
						settlePartialVia();
					}
				});

				// F6: the real MessageStream emits NO 'finalMessage' on a clean SSE close
				// that lacks a message_stop (receivedMessages stays empty → _emitFinal emits
				// nothing) — only 'end' fires. Without an 'end' catch-all the PENDING hold
				// would dangle until the TigerBeetle 300s timeout. When 'end' is the SOLE
				// terminal (gate still pending) settle as an incomplete report so the hold releases:
				// at no less than the estimate, nor than what the streamEvent tap accumulated. On
				// every other terminal ('end' always fires last, after the winning settle/
				// void) the guard makes this a no-op that must NOT touch `.receipt`.
				emitter.on("end", () => {
					if (finalizeState !== "pending") return;
					// An absurd count seen on a streamEvent is not forgotten when only `end` arrives.
					finalizeStreamSettle({ ...partial(), usageReported: false })
						.then(receiptResolve, receiptReject)
						.finally(releaseStreamCount);
				});

				attachReceipt();

				return { response: streamObj, receipt: estimatedReceipt };
			};

			// FIRST-RUN-A: the exact value the PROVIDER threw, for this invocation only.
			// The outer catch below is reached by far more than the provider call —
			// policy hooks, the audit writer, the ledger, and the proxy connection all
			// throw through it — so the auth hint is gated on object IDENTITY with this
			// local rather than on classifying whatever happens to arrive. A PROXY 401
			// must never be answered with "set a provider key".
			let providerError: unknown;
			try {
				let response: unknown;
				try {
					response = await (originalFn as (...a: unknown[]) => unknown).apply(thisArg, forwardArgs);
				} catch (callErr) {
					// A4: some OpenAI-compat servers reject unknown stream_options. When
					// WE injected them AND the error plausibly says so (message/HTTP-status
					// heuristic), retry ONCE without the injection; the retried stream
					// simply settles on the estimate if no usage tail arrives (A7). Any
					// other error — transient network failures, unrelated 5xx — rethrows
					// the ORIGINAL immediately rather than duplicating compute and masking
					// the root cause.
					providerError = callErr;
					if (preInjectionArgs == null || !looksLikeStreamOptionsRejection(callErr)) {
						throw callErr;
					}
					try {
						response = await (originalFn as (...a: unknown[]) => unknown).apply(
							thisArg,
							preInjectionArgs,
						);
					} catch (retryErr) {
						// The retry is the provider call that actually reached the caller;
						// its error is the one the hint may describe, not the first one.
						providerError = retryErr;
						throw retryErr;
					}
				}

				// A1: Anthropic messages.stream / beta.messages.stream helper. The
				// forwarded call returned a MessageStream (event-emitter + AsyncIterable)
				// owned by the CALLER. Settle via its multicast emitter — this branch
				// runs BEFORE the generic Symbol.asyncIterator path because a
				// MessageStream matches that check too but must NEVER be routed through
				// createGovernedStream (that would steal the caller's single async
				// iterator, A1). A synchronous throw from stream() (bad params, connect
				// failure before the object is returned) never reaches here — it lands in
				// the outer catch, which voids the still-PENDING hold once.
				if (surfaceKind === "stream-helper") {
					return settleViaMessageStream(response);
				}

				// e2. Streaming detection: if response is an async iterable, wrap with
				// token accumulation. Settlement and audit happen when the stream ends.
				if (
					response != null &&
					typeof response === "object" &&
					Symbol.asyncIterator in (response as Record<symbol, unknown>)
				) {
					const stream = response as AsyncIterable<unknown>;
					const governedStream = createGovernedStream(
						stream,
						kind,
						async (completion: StreamCompletion): Promise<TrustReceipt> => {
							// A2: route the createGovernedStream terminal through the shared
							// idempotent settle gate. The finally decrements the stream counter on
							// BOTH the receipt return and the failClosed throw.
							try {
								return await finalizeStreamSettle(completion);
							} finally {
								inFlightStreamCount--;
							}
						},
						async (error: unknown, partial: StreamCompletion) => {
							// A2: route the createGovernedStream error terminal through the shared
							// idempotent void gate. The finally decrements the stream counter exactly
							// as the success path does.
							try {
								await finalizeStreamVoid(error, partial);
							} finally {
								inFlightStreamCount--;
							}
						},
						// onChunk: streaming anomaly detector hook. Observe each chunk;
						// if a signal trips, throw AnomalyError to abort the stream.
						// The thrown error propagates through wrapStream's onError above
						// → existing VOID flow runs → upstream caller sees AnomalyError.
						(obs: ChunkObservation) => {
							if (!config.anomaly.enabled) return;
							anomalyDetector.observe({
								kind: "chunk",
								deltaTokens: obs.deltaTokens,
								cumulativeInputTokens: obs.cumulativeInputTokens,
								cumulativeOutputTokens: obs.cumulativeOutputTokens,
								cumulativeCacheReadTokens: obs.cumulativeCacheReadTokens,
								cumulativeCacheWriteTokens: obs.cumulativeCacheWriteTokens,
								cumulativeCacheWrite1hTokens: obs.cumulativeCacheWrite1hTokens,
								// M2: stamp the per-call scope so the SHARED detector prices
								// this event with the same scoped rates as settlement.
								model,
								endpointClass: endpoint.class,
							});
							const verdict = anomalyDetector.check();
							if (verdict.tripped) {
								// Append hash-chained anomaly_detected audit event.
								// Best-effort: do not block the abort if audit fails.
								audit
									.appendEvent({
										kind: "anomaly_detected",
										actor: "local",
										data: {
											anomalyKind: verdict.kind,
											message: verdict.message,
											metric: verdict.metric,
											threshold: verdict.threshold,
											model,
											transferId,
											provider: kind,
											...costCenterAudit,
										},
									})
									.catch(() => {});
								throw new AnomalyError(
									verdict.kind,
									verdict.message,
									verdict.metric,
									verdict.threshold,
								);
							}
						},
						// Under audit.failClosed a settlement can run (post, or fail its POST
						// ambiguously) and then refuse (AuditDegradedError): that refusal, and only
						// that one, also ends the caller's iteration (on a normal end or a break;
						// a throw from the caller's loop body wins over it), so a caller who catches
						// the loop without awaiting `.receipt` still hears of it. Any other
						// settlement error rejects `.receipt` alone.
						{
							surfaceAuditRefusal: config.audit.failClosed,
							...(withholdUsageTail ? { withholdUsageTail: true } : {}),
							// The caller's own abort signal for THIS call: an abort settles the usage
							// delivered so far (an early stop), it does not void (callerAbortSignal).
							// Read through the BUILT-IN getter: an own `aborted` property or getter on
							// the signal (caller code) can neither hide a real abort nor throw past it.
							...(callerSignal !== undefined
								? { callerAborted: () => builtInAborted(callerSignal) === true }
								: {}),
						},
					);

					// For streaming responses, settlement has NOT happened yet.
					// The initial handle carries settled:false at the estimate — the real
					// settlement status lands on governedStream.receipt after consumption.
					const estimatedReceipt = buildEstimatedStreamReceipt();

					inFlightStreamCount++;
					return { response: governedStream, receipt: estimatedReceipt };
				}

				// f. Compute actual cost from response usage. A3: priced with the rate
				// resolution captured at authorize. costFromRates clamps NaN/negative
				// counts (A7) and floors at 1 even for 0/0 provider usage (A11).
				//
				// D2/D4/D5: the response is read into ONE sanitized four-tier snapshot.
				// Three things changed here:
				//   - the cache tiers are priced instead of being silently dropped
				//     (Anthropic reports them disjoint, so they were billed at ZERO);
				//   - Google's ROOT `usageMetadata` is read at all — the old
				//     `"usage" in response` test is FALSE for every real Gemini
				//     response, so every Gemini call settled at the estimate;
				//   - the estimate is no longer substituted for a missing provider
				//     count while still claiming `usageSource: "provider"`. D5: provider
				//     provenance requires provider-reported input AND output; anything
				//     less settles at no less than the estimate and is LABELLED estimated.
				const usageShape: UsageWireShape =
					kind === "google"
						? "gemini"
						: kind === "anthropic"
							? "anthropic"
							: surfaceKind === "openai-responses"
								? "openai-responses"
								: "openai-completions";
				const usageSnapshot = withSupported1hTier(
					fromProviderResponse(response, usageShape),
					rateResolution.rates,
					rateResolution.rateSource !== "table",
				);
				const usageSource: "provider" | "estimated" = usageSnapshot.source;
				// D5: the record half of the SAME snapshot the cost comes from. Nothing
				// below re-reads `response.usage` — one read, one object, two uses.
				// Govern prices from counts only when provider-sourced: any other settle costs
				// max(metered estimate, its usable counts) and publishes no usage.
				const usageAudit = publishableUsageFields(
					usageSnapshot,
					rateResolution.rates,
					usageSnapshot.source === "provider",
				);
				// A reported count above the per-tier plausibility ceiling is not usage (see
				// MAX_PLAUSIBLE_TOKENS_PER_TIER): the snapshot is "estimated", so the call is charged at the
				// estimate, and the anomaly is reported on stderr and, after the `llm_call` it annotates, on the chain.
				const implausibleData = implausibleUsageData(usageSnapshot, { model, transferId });
				if (implausibleData !== undefined) {
					process.stderr.write(
						`[usertrust] implausible usage for ${transferId}: charged at the estimate, not the reported counts\n`,
					);
				}
				// Without provider usage (an incomplete report, or none): at least the un-inflated metering
				// estimate, never the fattened hold (see the `meteredEstimateCost` comment at the hold-sizing
				// site), and never less than the usable counts show (`incompleteReportCost`).
				// The prompt length the counts' tier is chosen from (a `longPrompt` row): a provider-sourced
				// report keeps its own; any other is held to no cheaper a tier than the prompt it was
				// authorized with, since its input may be missing and priced as 0.
				const countsPrompt = promptTokenCount(
					usageSnapshot.inputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
				);
				const countsTierPrompt =
					usageSnapshot.source === "provider"
						? countsPrompt
						: Math.max(countsPrompt, estimatedInputTokens);
				// The web search fee, by the same rule as the stream settle: only a complete provider report is charged
				// one, and a count that cannot be used charges nothing and is recorded after the `llm_call`.
				const searchReading =
					searchProvider === undefined ? undefined : readWebSearches(searchProvider, response);
				const toolFees =
					searchPlan !== undefined && usageSnapshot.source === "provider"
						? webSearchFees(searchReading, webSearchSettleRate(searchPlan, searchReading))
						: undefined;
				const implausibleRecord = withRefusedToolUse(implausibleData, searchReading, {
					model,
					transferId,
				});
				if (searchReading?.refused !== undefined) {
					process.stderr.write(
						`[usertrust] web search count refused for ${transferId}: no search fee charged\n`,
					);
				}
				const countsCost = costFromRates(
					rateResolution.rates,
					usageSnapshot.inputTokens,
					usageSnapshot.outputTokens,
					usageSnapshot.cacheReadTokens,
					usageSnapshot.cacheWriteTokens,
					usageSnapshot.cacheWrite1hTokens ?? 0,
					countsTierPrompt,
					toolFees,
				);
				const incomplete =
					usageSnapshot.source === "provider"
						? undefined
						: incompleteReportCost(countsCost, meteredEstimateCost);
				// The rates this call SETTLES at: a tiered row (`longPrompt`) re-resolves its
				// tier from the REPORTED prompt length, the same counts `costFromRates` prices
				// below, so the record reproduces the cost. When the estimate set the cost, so
				// do its rates.
				const settledAppliedRates =
					incomplete === undefined || incomplete.countsWon
						? resolveAppliedRates(rateResolution.rates, countsTierPrompt)
						: appliedRates;
				const actualCost = incomplete === undefined ? countsCost : incomplete.cost;

				// h. Audit the llm_call FIRST (P3-AUDIT-FAILCLOSED). The settlement-
				// defining event is written BEFORE the irreversible budget commit and
				// POST, so a fail-closed deployment never settles an unaudited spend.
				// The event carries settled:true optimistically; a later POST failure
				// appends the settlement_ambiguous correction and flips receipt.settled.
				const syntheticHash = createHash("sha256").update(transferId).digest("hex");
				let auditHash = syntheticHash;
				let llmAuditFailed = false;
				try {
					const auditData: Record<string, unknown> = {
						model,
						cost: actualCost,
						settled: true,
						transferId,
						usageSource,
						// D5: the durable record — four tiers (iff provider-sourced) and
						// the rates that priced them, so the chain event alone is
						// enough to reprice the call.
						...usageAudit,
						// Present only when a fee was charged (see the stream terminal above).
						...(toolFees !== undefined ? { toolFees } : {}),
						// P1-1: flat here by design (see the stream terminal above).
						// P1-2: its own frozen copy.
						appliedRates: copyAppliedRates(settledAppliedRates),
						pricingTableVersion: PRICING_TABLE_VERSION,
						chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
						// M2: metering provenance mirrors the receipt (A3 authorize-time scope).
						endpointClass: endpoint.class,
						costBasis: rateResolution.costBasis,
						rateSource: rateResolution.rateSource,
						...costCenterAudit,
					};
					if (config.pii === "warn" || config.pii === "redact") {
						const pii = auditPII(redactPII(promptParts).detection, contentPIIForAudit);
						if (pii !== undefined) {
							auditData.piiDetected = pii.types;
							auditData.piiPaths = pii.paths;
						}
					}
					const auditEvent = await audit.appendEvent({
						kind: "llm_call",
						actor: "local",
						data: auditData,
					});
					auditHash = auditEvent.hash;
				} catch {
					// Failure mode 15.3: Audit degraded — mark + warn.
					llmAuditFailed = true;
					callAuditDegraded = true;
					process.stderr.write(
						`[usertrust] audit degraded: failed to write llm_call event for ${transferId}\n`,
					);
				}

				// The implausible-usage report goes AFTER the `llm_call` it annotates (the first event carrying a
				// transferId is how `verifyTransaction` finds the settlement). Advisory: a chain that cannot take it
				// degrades the receipt and never unwinds the call.
				// Only after a SUCCESSFUL `llm_call` append, for the reason given at the stream site.
				if (implausibleRecord !== undefined && !llmAuditFailed) {
					await audit
						.appendEvent({
							kind: "usage_implausible",
							actor: "local",
							data: { ...implausibleRecord, ...costCenterAudit },
						})
						.catch(() => {
							callAuditDegraded = true;
						});
				}

				// P3-AUDIT-FAILCLOSED: under failClosed a failed llm_call audit ABORTS the
				// call before any money moves. Throwing here routes to the outer catch,
				// which VOIDs the hold (once) and never POSTs — the internal ledger holds
				// no unaudited spend, and the caller is told the call failed.
				if (config.audit.failClosed && llmAuditFailed) {
					throw new AuditDegradedError(
						`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ${transferId}`,
					);
				}

				// A2: claim the single settle outcome for this hold BEFORE money moves.
				// Always granted here (no other terminal path runs for a non-stream call);
				// the claim exists so a post-commit throw routes to the outer catch WITHOUT
				// double-voiding an already-settled hold.
				finalizeOnce("settle");

				// Release in-flight hold and commit budget under mutex — money moves only
				// AFTER the spend is audited. Mark hold released before the commit
				// so a later throw cannot double-decrement inFlightHoldTotal via the catch.
				if (holdActive) {
					holdActive = false;
					const releaseLock = await budgetMutex.acquire();
					inFlightHoldTotal -= sessionShare(estimatedCost);
					budgetSpent += sessionShare(actualCost);
					releaseLock();
				}
				// Persist cumulative spend to disk (session spend only).
				await persistSessionSpend();

				// g. Circuit breaker: record success
				cb.recordSuccess();

				// g2. Failure mode 15.1: POST fails after LLM success
				if (engine != null && !isDryRun) {
					try {
						// Post the ACTUAL consumed cost (RECON #3), capped by the engine
						// at the reserved hold; a truncation comes back as `shortfall`.
						const postResult = await engine.postPendingSpend(transferId, actualCost);
						if (postResult != null && postResult.shortfall > 0) {
							postedCost = postResult.posted;
							await audit
								.appendEvent({
									kind: "settlement_shortfall",
									actor: "local",
									data: {
										model,
										actual: actualCost,
										posted: postResult.posted,
										shortfall: postResult.shortfall,
										transferId,
										...costCenterAudit,
									},
								})
								.catch(() => {
									callAuditDegraded = true;
								});
						}
					} catch (postErr) {
						// POST failed — LLM call succeeded but settlement is ambiguous
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: "local",
								data: {
									model,
									cost: actualCost,
									transferId,
									error: postErr instanceof Error ? postErr.message : String(postErr),
									...costCenterAudit,
								},
							})
							.catch(() => {
								// Audit also degraded — nothing more we can do
								callAuditDegraded = true;
							});
					}
				}

				// g3. Proxy settlement
				if (proxyConn != null && !isDryRun) {
					try {
						// Use the proxy's transferId for settlement
						await proxyConn.settle(proxyTransferId ?? transferId, actualCost);
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor: "local",
								data: {
									model,
									cost: actualCost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				}

				// P3-AUDIT-FAILCLOSED belt-and-suspenders: if ANY audit write during this
				// call degraded the writer (including best-effort advisory writes), refuse
				// to report success under failClosed so the caller cannot silently proceed.
				if (config.audit.failClosed && (callAuditDegraded || audit.isDegraded())) {
					throw new AuditDegradedError(
						`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ${transferId}`,
					);
				}

				// i. Daily-rotated audit receipt (non-blocking)
				if (config.audit.rotation !== "none") {
					writeReceipt(
						vaultPath,
						{
							kind: "llm_call",
							subsystem: "trust",
							actor: "local",
							data: { model, cost: actualCost, settled, transferId, ...costCenterAudit },
						},
						config.audit.indexLimit,
					);
				}

				// i2. Pattern memory
				if (config.patterns.enabled) {
					const promptHash = createHash("sha256").update(JSON.stringify(promptParts)).digest("hex");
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

				const budgetRemaining = config.budget - budgetSpent - inFlightHoldTotal;
				// D7 (see the streaming settle above for the full rationale): a
				// post-settle observation of the envelope, omitted when it cannot be read
				// AND when the settlement is ambiguous — a settled:false receipt must not
				// carry a snapshot the contract defines as post-settlement.
				const settledBudget = settled
					? envelopeReceiptBudget(
							envelope,
							await snapshotEnvelopeRemaining(engine, isDryRun, envelope),
						)
					: undefined;

				const receipt: TrustReceipt = {
					transferId,
					cost: actualCost,
					budgetRemaining,
					auditHash: callAuditDegraded ? "AUDIT_DEGRADED" : auditHash,
					chainPath: join(VAULT_DIR, "audit"),
					receiptUrl: opts?.proxy != null ? `${VERIFY_URL_BASE}/${transferId}` : null,
					settled,
					model,
					provider: kind,
					timestamp: new Date().toISOString(),
					usageSource,
					// D5: present IFF provider-sourced — same snapshot the cost came from.
					...usageAudit,
					...(toolFees !== undefined ? { toolFees } : {}),
					// M2 provenance (A6: computeMs omitted — no compute-time source here).
					endpoint: { class: endpoint.class, runtime: endpoint.runtime },
					meter: {
						costBasis: rateResolution.costBasis,
						rateSource: rateResolution.rateSource,
					},
					// D5: what the rates WERE, beside where they came from — a sibling
					// of `meter`, not a member of it (P1-1). P1-2: its own frozen copy.
					pricing: {
						appliedRates: copyAppliedRates(settledAppliedRates),
						tableVersion: PRICING_TABLE_VERSION,
					},
					chargeFormula: toolFees !== undefined ? TOOL_FEES_CHARGE_FORMULA : CHARGE_FORMULA,
					...(postedCost !== undefined ? { postedCost } : {}),
					...(settledBudget !== undefined ? { budget: settledBudget } : {}),
					...(callAuditDegraded ? { auditDegraded: true as const } : {}),
					// Flag proxy stub receipts
					...(proxyConn != null ? { proxyStub: true as const } : {}),
				};

				return { response, receipt };
			} catch (err) {
				// Release in-flight hold under mutex (non-streaming failure)
				// Use the guarded release — this is a no-op if the
				// success path already released the hold, preventing
				// inFlightHoldTotal from drifting negative on post-commit throws.
				await releaseInFlightHold();

				// j. Circuit breaker: record failure
				cb.recordFailure();

				// j2/j3. VOID the pending hold — but ONLY if this hold has not already
				// claimed a settle outcome (A2). A pre-commit throw (provider/transport
				// error, PII/policy deny, failClosed-before-commit) reaches here with the
				// hold still PENDING → finalizeOnce("void") is granted and the ledger is
				// voided. A post-commit throw (failClosed belt-and-suspenders) already
				// settled the spend → the claim is refused and no spurious void is issued
				// against an already-posted transfer.
				if (finalizeOnce("void")) {
					// Failure mode 15.2: LLM fails — VOID the pending hold
					if (engine != null && !isDryRun) {
						try {
							await engine.voidPendingSpend(transferId);
						} catch {
							// Best-effort void — log and continue
						}
					}

					// Proxy void
					if (proxyConn != null && !isDryRun) {
						try {
							// Use the proxy's transferId for void
							await proxyConn.void(proxyTransferId ?? transferId);
						} catch {
							// Best-effort void
						}
					}
				}

				// k. Audit the failure
				// FIRST-RUN-A: strip any hint a PREVIOUS pass appended to THIS SAME
				// instance. The hint mutates the caller's own error object, and an SDK
				// that caches its auth error (or a caller retrying with what it caught)
				// can send the same instance through twice. Without this, the second
				// pass would serialize the already-hinted message and the chain would
				// record usertrust's prose as the provider's wire text — the audit trail
				// attributing words to the provider it never sent.
				// Stripping here makes "the chain records verbatim" hold BY CONSTRUCTION
				// rather than by the ordering of two statements 50 lines apart, which is
				// the only version of the property that survives a future edit.
				const wireText = String(err).replaceAll(PROVIDER_AUTH_HINT, "");
				await audit
					.appendEvent({
						kind: "llm_call_failed",
						actor: "local",
						data: {
							model,
							error:
								config.pii === "warn" || config.pii === "redact"
									? (redactPII(wireText).data as string).slice(0, 200)
									: wireText,
							transferId,
							...costCenterAudit,
						},
					})
					.catch(() => {
						callAuditDegraded = true;
					});

				// l. Pattern memory: record failure
				if (config.patterns.enabled) {
					const promptHash = createHash("sha256").update(JSON.stringify(promptParts)).digest("hex");
					await recordPattern(
						{
							promptHash,
							model,
							cost: 0,
							success: false,
						},
						join(vaultPath, VAULT_DIR),
					).catch(() => {});
				}

				// FIRST-RUN-A: name usertrust as HEALTHY when the provider refused the
				// key. `dryRun` skips the ledger, not the provider, so the quickstart's
				// first failure is a raw 401 whose stack names `interceptCall` — it reads
				// as a usertrust fault when governance in fact did its whole job.
				//
				// Three things this must NOT do, each load-bearing:
				//   1. It APPENDS to the original instance. No wrap, no `cause`, no
				//      prototype change — consumers key retry logic on
				//      `instanceof Anthropic.AuthenticationError` and `err.status === 401`,
				//      and `envelope-threading.test.ts` pins same-object identity for the
				//      denial path for the same reason.
				//   2. It runs AFTER the `llm_call_failed` append above, so the chain
				//      records the provider's verbatim wire text and only the
				//      human-facing message carries our prose.
				//   3. It only augments the object the PROVIDER threw. Everything else
				//      reaching this catch — a proxy 401, a policy hook, the audit
				//      writer, the ledger — keeps its own message.
				//
				// The GUARD is inside the try, not just the mutation: `instanceof` runs a
				// prototype lookup a hostile error can trap, and `message` may be frozen
				// or getter-only. Adding a cosmetic hint must never convert a provider
				// error into a different throw — silence here is correct, because the
				// original propagates either way. Same reasoning as the classifier's own
				// catch, applied one level out.
				try {
					if (err === providerError && err instanceof Error && looksLikeProviderAuthFailure(err)) {
						// Idempotent: the same instance can pass through twice (an SDK that
						// caches its auth error, a caller retrying with what it caught).
						if (!err.message.includes(PROVIDER_AUTH_HINT)) {
							err.message += PROVIDER_AUTH_HINT;
						}
					}
				} catch {
					// Unhintable. The provider's error is what matters and it is untouched.
				}

				throw err;
			}
		} finally {
			// Decrement in-flight count so destroy() knows when it's safe
			inFlightCount--;
		}
	}

	// 7b. Action governance — simplified pipeline for non-LLM actions
	async function governActionImpl<R>(
		descriptor: ActionDescriptor,
		execute: () => Promise<R>,
	): Promise<GovernedActionResult<R>> {
		if (destroyed) {
			throw new Error("TrustedClient has been destroyed");
		}

		// Every read below is of this snapshot, never of the caller's live descriptor.
		const action = snapshotActionDescriptor(descriptor);

		// Validate cost to prevent budget inflation via negative values
		if (!Number.isFinite(action.cost) || action.cost < 0) {
			throw new Error(
				`action.cost must be a non-negative finite number, got ${String(action.cost)}`,
			);
		}

		// Again: a getter the snapshot read can have called destroy() since the first check.
		if (destroyed) {
			throw new Error("TrustedClient has been destroyed");
		}

		refuseIfAuditDegradedAtStart("this action was refused before it ran");

		inFlightCount++;
		let callAuditDegraded = false;

		try {
			// governAction is its OWN governor entry point — a caller invokes it
			// directly, synchronously, from inside its own `withCostCenter` scope — so
			// it takes its own single ALS read here and carries the capture through
			// its terminals, exactly as `interceptCall` does. See the ALS-discipline
			// note there for why a later read would be wrong.
			const attribution = getCurrentCostCenter();
			const envelope = resolveEnvelope(attribution, config.parentUserId);
			const costCenterAudit: { costCenter?: string } =
				envelope === undefined ? {} : { costCenter: envelope.attribution.costCenter };

			// Session accounting is SESSION-WALLET-only here for exactly the reasons the
			// LLM path documents at length — an attributed action's hold debits the
			// envelope, so charging the session for it over-denies later unattributed
			// traffic and persists that shortfall across restarts.
			let envelopeDebited = false;
			const sessionShare = (amount: number): number => (envelopeDebited ? 0 : amount);
			const persistSessionSpend = async (): Promise<void> => {
				if (envelopeDebited) return;
				await persistSpend();
			};

			const actor = action.actor ?? "local";
			const transferId = trustId("tx");

			// Per-invocation denial evidence — see the identical record on the LLM
			// path for why this is a closure local and never an error property.
			const denial: DenialRecord = { denialClass: "policy" };

			// a. Circuit breaker check (keyed by action kind)
			const cb = breaker.get(action.kind as unknown as LLMClientKind);
			cb.allowRequest();

			// b. Acquire mutex for budget atomicity. The attributed-envelope preflight
			// read is taken INSIDE this lock (top of the try below) so a concurrent hold
			// to the same envelope cannot land between the read and the gate — see there.
			const releaseBudgetLock = await budgetMutex.acquire();
			let proxyTransferId: string | undefined;

			// ── Denial boundary: the whole budget-mutex section ──
			// Catch OUTSIDE the lock-releasing finally, and ending lexically before
			// `execute()` below — an action callback that throws a same-typed error
			// is the CALLER's failure, not a governance decision. See the LLM path
			// for the full rationale.
			try {
				try {
					// Attributed only: ONE batched read of the envelope's live `available`,
					// taken INSIDE the budget mutex and BEFORE the gate, so this action's own
					// hold lands only after the read and a CONCURRENT attributed action on the
					// SAME envelope cannot slip its hold between the read and the gate. Outside
					// the lock, both would read the pre-hold balance and the second would bypass
					// a hard scarcity tier (`budgetFractionRemaining` / `budgetRunwayHours`) the
					// ledger cannot enforce — TB rejects an OVERSHOOT, never a fractional/runway
					// tier. Same in-mutex serialisation the SESSION path already has;
					// cross-process concurrency still relies on TB atomicity (overshoot only).
					// A2: a read that FAILS refuses the action — the finally below releases the
					// mutex and the error propagates before the gate or any hold.
					const envelopeRemaining = await preflightEnvelopeRemaining(engine, isDryRun, envelope);

					// c. Policy gate — action fields available in context
					// Caller params spread FIRST so governance fields cannot be shadowed.
					// P1-BUDGET-PREFLIGHT: budget_remaining_after is the derived field the
					// block-budget-overshoot default rule compares against zero (a HARD rule
					// that fails CLOSED if the governor omits it — so it MUST be supplied),
					// and it is UNFLOORED here for the same reason as on the LLM path: it has
					// to be able to go negative or that rule can never fire.
					// ENVELOPE SCOPING: identical to the LLM path — an attributed action is
					// gated on the envelope its hold will debit, never on the session wallet.
					const sessionRemaining = config.budget - budgetSpent - inFlightHoldTotal;
					const gateRemaining = envelopeRemaining ?? sessionRemaining;
					const tierFields =
						envelope !== undefined && envelopeRemaining !== undefined
							? envelopeTierFields(envelope.attribution, envelopeRemaining, Date.now())
							: { budgetFractionRemaining: undefined, budgetRunwayHours: undefined };
					const policyResult = evaluatePolicy(policyRules, {
						// Stripped before the spread — see the LLM path above.
						...sanitizePolicyContext(action.params),
						action_kind: action.kind,
						action_name: action.name,
						estimated_cost: action.cost,
						budget_remaining: gateRemaining,
						budget_remaining_after: gateRemaining - action.cost,
						tier: config.tier,
						// P1-BUDGET-TIER-SHADOW: trusted-host input, asserted after the spread
						// so `action.params` cannot inject a budget tier's own inputs. REAL for
						// an attributed action whose scope stated its allocation (D4), and
						// explicitly `undefined` otherwise — never a caller's number. See the
						// same assertion on the LLM path above.
						budgetFractionRemaining: tierFields.budgetFractionRemaining,
						budgetRunwayHours: tierFields.budgetRunwayHours,
						// P1-CLOCK-SHADOW: same assertion, same reason as the LLM path above —
						// `action.params` must not be able to pick the time a `timeWindows`
						// rule is evaluated at. Explicit `undefined` sends the gate back to the
						// real clock, which it reads in LOCAL time by contract.
						timestamp: undefined,
						// Structurally un-forgeable: it comes from this call's own async
						// execution context, which `action.params` cannot reach.
						cost_center: envelope?.attribution.costCenter,
						// Same host assertion as the LLM path — `action.params.scope`
						// must not satisfy a scopePatterns rule the operator did not declare.
						scope: config.scope,
					});
					if (policyResult.decision === "deny") {
						const reason =
							policyResult.reasons.length > 0 ? policyResult.reasons.join("; ") : "Policy denied";
						denial.denialClass = classifyPolicyDenial(policyResult.hardViolations);
						denial.policyRules = toDenialRuleRefs(policyResult.hardViolations);
						if (denial.denialClass === "budget_gate") {
							denial.budget = { estimatedCost: action.cost, budgetRemaining: gateRemaining };
						}
						throw new PolicyDeniedError(
							reason,
							derivePolicyHint(policyResult, envelope !== undefined),
						);
					}

					// d. PII check on action params
					if (config.pii !== "off" && action.params != null) {
						const piiResult = detectPII(action.params);
						if (piiResult.found && config.pii === "block") {
							denial.denialClass = "pii";
							denial.piiTypes = piiResult.types;
							throw new PolicyDeniedError(
								`PII detected in action params: ${piiResult.types.join(", ")}`,
								'PII enforcement blocked this action. Use { pii: "warn" } to log instead of block; on governed actions { pii: "redact" } redacts only the audit copy — the action itself runs on the original input.',
							);
						}
					}

					// d2. Injection detection on action params
					if (config.injection !== "off" && action.params != null) {
						const injectionResult = detectInjection(action.params);
						if (injectionResult.detected) {
							if (config.injection === "block") {
								denial.denialClass = "injection";
								denial.injectionPatterns = injectionResult.patterns;
								throw new PolicyDeniedError(
									`Injection detected in action params: ${injectionResult.patterns.join(", ")}`,
									'Injection enforcement blocked this call. Use { injection: "warn" } to log instead of block.',
								);
							}
							// warn: log to audit trail (non-fatal)
							await audit
								.appendEvent({
									kind: "injection_detected",
									actor: action.actor ?? "local",
									data: {
										patterns: injectionResult.patterns,
										score: injectionResult.score,
										actionName: action.name,
										actionKind: action.kind,
										// The call this detection belongs to. Injection scanning runs
										// BEFORE the hold, but `transferId` is already minted, so
										// carrying it lets a consumer correlate a detection with its
										// OWN call rather than reconciling aggregate counts — which
										// mis-attributes whenever a detected call is rejected and a
										// different clean call completes.
										transferId,
										...costCenterAudit,
									},
								})
								.catch(() => {});
						}
					}

					// e. PENDING hold
					if (proxyConn != null && !isDryRun) {
						try {
							const proxyResult = await proxyConn.spend({
								model: action.name,
								estimatedCost: action.cost,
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
								amount: action.cost,
								// Attributed → the envelope pays. Unattributed → the key is
								// OMITTED, not passed as undefined, so the engine's default (the
								// session holding wallet) is reached by exactly the path it was
								// before envelopes existed.
								...(envelope !== undefined ? { debitAccountId: envelope.accountId } : {}),
							});
						} catch (holdErr) {
							// P1-LEDGER-ENFORCE: over-budget reservation → hard budget DENY,
							// not a ledger-outage misreport.
							if (holdErr instanceof InsufficientBalanceError) {
								// An attributed rejection is re-presented in the caller's terms:
								// the `parent::costCenter` label instead of a derived account id,
								// and the remedy that actually funds an envelope.
								throw envelope === undefined
									? holdErr
									: asEnvelopeBalanceError(holdErr, envelope.label);
							}
							throw new LedgerUnavailableError(
								holdErr instanceof Error ? holdErr.message : String(holdErr),
							);
						}
						// The hold landed — record which wallet it debited.
						envelopeDebited = envelope !== undefined;
					}

					inFlightHoldTotal += sessionShare(action.cost);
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
							actionKind: action.kind,
							actionName: action.name,
							transferId,
							estimatedCost: action.cost,
							...costCenterAudit,
						},
					});
				}
				throw denialErr;
			}

			// f. Execute the action
			// Guard against double-decrement of inFlightHoldTotal
			let holdReleased = false;
			async function releaseHoldAndCommit(cost?: number): Promise<void> {
				if (!holdReleased) {
					holdReleased = true;
					const releaseLock = await budgetMutex.acquire();
					// `sessionShare` on both sides: skipping the increment obliges us to
					// skip the decrement, or the counter drifts negative.
					inFlightHoldTotal -= sessionShare(action.cost);
					if (cost !== undefined) {
						budgetSpent += sessionShare(cost);
					}
					releaseLock();
				}
			}

			// A2, as on the LLM path: one finalize gate per hold, so it is settled XOR
			// voided. A post-settle throw (the failClosed belt below) reaches the catch
			// with the settle already claimed, and the catch must not void a hold whose
			// commit and POST have run.
			let finalizeState: "pending" | "settled" | "voided" = "pending";
			function finalizeOnce(outcome: "settle" | "void"): boolean {
				if (finalizeState !== "pending") return false;
				finalizeState = outcome === "settle" ? "settled" : "voided";
				return true;
			}

			try {
				const result = await execute();

				// i. Prepare params for audit — redact PII if configured.
				let auditParams: Record<string, unknown> | undefined;
				if (action.params != null) {
					if (config.pii === "warn" || config.pii === "redact") {
						const redacted = redactPII(action.params);
						auditParams = redacted.data as Record<string, unknown>;
					} else {
						auditParams = action.params;
					}
				}

				// i2. Audit the action FIRST (P3-AUDIT-FAILCLOSED). The settlement-
				// defining event precedes the budget commit + POST, so a fail-closed
				// deployment never settles an unaudited action. settled:true is
				// optimistic; a later POST failure appends settlement_ambiguous.
				const syntheticHash = createHash("sha256").update(transferId).digest("hex");
				let auditHash = syntheticHash;
				let actionAuditFailed = false;
				try {
					const auditEvent = await audit.appendEvent({
						kind: action.kind,
						actor,
						data: {
							actionName: action.name,
							cost: action.cost,
							settled: true,
							transferId,
							...costCenterAudit,
							...(auditParams != null ? { params: auditParams } : {}),
						},
					});
					auditHash = auditEvent.hash;
				} catch {
					// Failure mode 15.3: Audit degraded — mark + warn.
					actionAuditFailed = true;
					callAuditDegraded = true;
					process.stderr.write(
						`[usertrust] audit degraded: failed to write ${action.kind} event for ${transferId}\n`,
					);
				}

				// P3-AUDIT-FAILCLOSED: under failClosed a failed action audit ABORTS the
				// call before any money moves — the outer catch VOIDs the hold (once) and
				// never POSTs.
				if (config.audit.failClosed && actionAuditFailed) {
					throw new AuditDegradedError(
						`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ${transferId}`,
					);
				}

				// A2: claim the single settle outcome for this hold BEFORE money moves.
				// Always granted here (no other terminal path runs for an action); the
				// claim exists so a post-commit throw routes to the outer catch WITHOUT
				// voiding an already-settled hold. Nothing between this claim and the POST
				// below may throw: a throw there would leave the hold neither posted nor
				// voided. action-finalize-gate.test.ts pins it.
				finalizeOnce("settle");

				// Release in-flight hold and commit budget under mutex — money moves only
				// AFTER the action is audited.
				await releaseHoldAndCommit(action.cost);
				await persistSessionSpend();

				// g. Circuit breaker: record success
				cb.recordSuccess();

				// h. POST settlement
				let settled = true;
				if (engine != null && !isDryRun) {
					try {
						// Post the ACTUAL cost (RECON #3).
						await engine.postPendingSpend(transferId, action.cost);
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor,
								data: {
									actionKind: action.kind,
									actionName: action.name,
									cost: action.cost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				}

				if (proxyConn != null && !isDryRun) {
					try {
						await proxyConn.settle(proxyTransferId ?? transferId, action.cost);
					} catch (postErr) {
						settled = false;
						await audit
							.appendEvent({
								kind: "settlement_ambiguous",
								actor,
								data: {
									actionKind: action.kind,
									actionName: action.name,
									cost: action.cost,
									transferId,
									error:
										postErr instanceof Error
											? postErr.message.slice(0, 200)
											: String(postErr).slice(0, 200),
									...costCenterAudit,
								},
							})
							.catch(() => {
								callAuditDegraded = true;
							});
					}
				}

				// P3-AUDIT-FAILCLOSED belt-and-suspenders: refuse to report success if any
				// audit write during this call degraded the writer under failClosed.
				if (config.audit.failClosed && (callAuditDegraded || audit.isDegraded())) {
					throw new AuditDegradedError(
						`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ${transferId}`,
					);
				}

				// j. Daily-rotated receipt
				if (config.audit.rotation !== "none") {
					writeReceipt(
						vaultPath,
						{
							kind: action.kind,
							subsystem: "trust",
							actor,
							data: {
								actionName: action.name,
								cost: action.cost,
								settled,
								transferId,
								...costCenterAudit,
								...(auditParams != null ? { params: auditParams } : {}),
							},
						},
						config.audit.indexLimit,
					);
				}

				const budgetRemaining = config.budget - budgetSpent - inFlightHoldTotal;
				// D7 (see the LLM path for the full rationale): a post-settle observation
				// of the envelope, omitted when it cannot be read AND when the settlement
				// is ambiguous. It reports; it never re-decides a settlement that already
				// committed, and it is never attached to a settled:false receipt.
				const actionBudget = settled
					? envelopeReceiptBudget(
							envelope,
							await snapshotEnvelopeRemaining(engine, isDryRun, envelope),
						)
					: undefined;

				const receipt: TrustReceipt = {
					transferId,
					cost: action.cost,
					budgetRemaining,
					auditHash: callAuditDegraded ? "AUDIT_DEGRADED" : auditHash,
					chainPath: join(VAULT_DIR, "audit"),
					receiptUrl: opts?.proxy != null ? `${VERIFY_URL_BASE}/${transferId}` : null,
					settled,
					model: action.name,
					provider: action.kind,
					timestamp: new Date().toISOString(),
					actionKind: action.kind,
					...(actionBudget !== undefined ? { budget: actionBudget } : {}),
					...(callAuditDegraded ? { auditDegraded: true as const } : {}),
					...(proxyConn != null ? { proxyStub: true as const } : {}),
				};

				return { result, receipt };
			} catch (err) {
				// Release in-flight hold (guard prevents double-decrement)
				await releaseHoldAndCommit();

				// Circuit breaker: record failure
				cb.recordFailure();

				// VOID the pending hold — but ONLY if this hold has not already claimed a
				// settle outcome (A2). A pre-commit throw (the action threw, the failClosed
				// abort on a failed action audit) reaches here with the hold still PENDING
				// and is voided once. A post-commit throw (the failClosed belt) has already
				// settled: no void is sent against a posted transfer.
				if (finalizeOnce("void")) {
					if (engine != null && !isDryRun) {
						try {
							await engine.voidPendingSpend(transferId);
						} catch {
							// Best-effort void
						}
					}

					if (proxyConn != null && !isDryRun) {
						try {
							await proxyConn.void(proxyTransferId ?? transferId);
						} catch {
							// Best-effort void
						}
					}
				}

				// Audit the failure
				await audit
					.appendEvent({
						kind: `${action.kind}_failed`,
						actor,
						data: {
							actionName: action.name,
							error: (() => {
								const raw = err instanceof Error ? err.message : String(err);
								return config.pii === "warn" || config.pii === "redact"
									? (redactPII(raw).data as string).slice(0, 200)
									: raw.slice(0, 200);
							})(),
							transferId,
							...costCenterAudit,
						},
					})
					.catch(() => {
						callAuditDegraded = true;
					});

				throw err;
			}
		} finally {
			inFlightCount--;
		}
	}

	// 7b. Refusal of an ungoverned provider method: ONE audited path for every provider —
	// the default-deny boundary (default-deny.ts) and the Google AFC refusals
	// (google-afc.ts). It is a
	// governor decision, so it goes through the SAME denial boundary as every other
	// pre-provider refusal: `appendDenialEvent` writes the `policy_denied` event (the method
	// path as `actionName`) and attaches its hash to the error, whose contract is flat across
	// `audit.failClosed` (a failed append marks it `auditDegraded`; the typed denial still
	// reaches the caller). No mutex is taken and no provider is called, so there is nothing
	// for the boundary to sit outside of or before. Async, because the append is: the
	// stand-in rejects rather than throws — a sync SDK method (a stream or runner helper)
	// included — and is counted in-flight so destroy() waits for the append before releasing
	// the writer. The error defaults to `ungovernedMethodError`, or, for a Google method
	// GOOGLE_REFUSED_METHODS names, `ungovernedGoogleMethodError` (its tailored hint).
	//
	//
	// It STARTS with the degraded-audit preflight, for every provider (the same start as
	// interceptCall): destroyed, then, under audit.failClosed with a writer already degraded,
	// an AuditDegradedError before attribution, any read of `args` or any append. No gate runs,
	// so there is no denial to record. (The Google traps also run it before their AFC gate, so a
	// pre-degraded client evaluates no gate at all.)
	async function refuseUngovernedMethod(
		path: string,
		args: unknown[],
		error?: PolicyDeniedError,
	): Promise<never> {
		preflightRefusal();
		// The ALS read happens here, synchronously, in the caller's own context (see the
		// ALS-discipline note in interceptCall). Only the LABEL is carried: a refusal debits no
		// envelope, so it has no use for the envelope account and must not trade the refusal for
		// resolveEnvelope's no-parentUserId error.
		const attribution = getCurrentCostCenter();
		inFlightCount++;
		try {
			// The model label is read without running caller code: an OWN DATA property
			// that holds a string, or nothing. A `model` getter that throws (or a Proxy trap)
			// must not turn the refusal into its own error and skip the denial record.
			const model = ownStringDataProperty(args[0], "model");
			const denial =
				error ??
				(kind === "google" && GOOGLE_HINTED_PATHS.has(path)
					? ungovernedGoogleMethodError(path)
					: ungovernedMethodError(kind, path));
			await appendDenialEvent({
				audit,
				actor: "local",
				error: denial,
				record: { denialClass: "policy" },
				fields: {
					...(model !== undefined ? { model } : {}),
					actionName: path,
					endpointClass: endpoint.class,
					...(attribution !== undefined ? { costCenter: attribution.costCenter } : {}),
				},
			});
			throw denial;
		} finally {
			inFlightCount--;
		}
	}

	// The start every refusal and every Google entry point shares, in interceptCall's order:
	// destroyed, then the pre-degraded audit refusal. refuseUngovernedMethod runs it first, for
	// every provider; the Google traps also run it BEFORE their AFC gate, so a pre-degraded
	// client evaluates no gate at all (the gate's snapshot and verdict read the caller's params,
	// and its refusal would attempt an append).
	function preflightRefusal(): void {
		if (destroyed) {
			throw new Error("TrustedClient has been destroyed");
		}
		refuseIfAuditDegradedAtStart("this call was refused before it reached the provider");
	}

	// 7c. An `allowUngoverned` call: the operator chose to run this method unmetered, so it runs on
	// its raw SDK resource with no hold and no budget check, and leaves an `ungoverned_call` event
	// (`{ method, provider }`, no usage, no cost) so the chain still shows it happened.
	// The append follows the advisory-write rules: without `audit.failClosed` it is best-effort
	// and never blocks the call — a failed write is counted by the writer, dead-lettered and
	// warned about there — and the SDK's return value comes back unchanged (an APIPromise stays
	// one; a sync helper stays sync). Under `audit.failClosed` the call is refused, before the SDK
	// is reached, when the append failed or the writer is degraded: the event is the only record
	// of this spend, so the rule that aborts a governed call whose `llm_call` failed applies. The
	// append is awaited first there, so the call always returns a Promise of the SDK's result: a
	// method that is synchronous in the SDK (`chat.completions.stream`) returns a Promise of its
	// value, and a thenable value is ADOPTED: `beta.messages.toolRunner` resolves to the runner's final
	// result, not the runner object.
	function callUngovernedMethod(
		path: string,
		fn: (...fnArgs: unknown[]) => unknown,
		thisArg: object,
		args: unknown[],
	): unknown {
		if (destroyed) {
			return Promise.reject(new Error("TrustedClient has been destroyed"));
		}
		// Under failClosed, a writer already degraded refuses the call BEFORE the append: a writer
		// whose disk has recovered could otherwise record an ungoverned_call that is then refused and
		// never runs. A no-op without failClosed.
		try {
			refuseIfAuditDegradedAtStart(
				"this ungoverned call was refused before it reached the provider",
			);
		} catch (err) {
			return Promise.reject(err);
		}
		const attribution = getCurrentCostCenter();
		inFlightCount++;
		const appended = audit
			.appendEvent({
				kind: UNGOVERNED_CALL_KIND,
				actor: "local",
				data: {
					method: path,
					provider: kind,
					...(attribution !== undefined ? { costCenter: attribution.costCenter } : {}),
				},
			})
			.then(
				() => true,
				() => false,
			)
			.finally(() => {
				inFlightCount--;
			});
		if (!config.audit.failClosed) {
			return fn.apply(thisArg, args);
		}
		return appended.then((ok) => {
			if (!ok || audit.isDegraded()) {
				throw new AuditDegradedError(
					`audit unavailable (writeFailures=${audit.getWriteFailures()}) for ungoverned call ${path}`,
				);
			}
			return fn.apply(thisArg, args);
		});
	}

	// 8. Safety net: clean up on process exit if destroy() was never called
	let beforeExitHandler: (() => void) | null = null;

	// 9. Build Proxy based on client kind
	function createClientProxy(): TrustedClient<T> {
		const destroyFn = async (): Promise<void> => {
			if (destroyed) return;
			destroyed = true;
			// This governor's budget stays on the vault's record until the step below that releases
			// it, after the drain: a call that settles while destroy() drains is still enforced by
			// it, and may be the governor's first append, which takes the vault's lock and publishes
			// the record (budget/effective-record.ts).

			// Wait up to 5 seconds for in-flight calls to complete.
			// After the deadline, proceed with teardown anyway.
			const deadline = Date.now() + 5_000;
			while ((inFlightCount > 0 || inFlightStreamCount > 0) && Date.now() < deadline) {
				await new Promise<void>((r) => setTimeout(r, 50));
			}
			// What is left admitted now licenses no request: a Google call still behind its gate past
			// the deadline is refused as destroyed when it reaches interceptCall.
			admissionsRevoked = true;

			// Every step runs, whatever an earlier one throws; destroy() rejects with what a step
			// threw only once the last has run, so the TigerBeetle client is always closed, and the
			// budget's registration always released.
			await runTeardownSteps([
				// Remove beforeExit safety net
				() => {
					if (beforeExitHandler != null) {
						process.removeListener("beforeExit", beforeExitHandler);
						beforeExitHandler = null;
					}
				},
				// The last save failed and no call came after it to make up for it.
				async () => {
					if (budgetSpent > Math.max(recordedSpent, loadedSpent))
						await saveBeforeClose(persistSpend);
				},
				// Void any remaining pending transfers (best-effort).
				// TigerBeetle auto-voids pending transfers after 300s, but
				// explicit voiding releases holds immediately.
				async () => {
					if (engine != null && typeof engine.voidAllPending === "function") {
						await engine.voidAllPending();
					}
				},
				// Flush audit writes
				() => audit.flush(),
				// Drop this governor's budget from the vault's record (never throws), once its last
				// append has landed and BEFORE the audit lock is released: the record is republished
				// for the governors still live only while this process holds the lock. It waits on the
				// audit flush (an unbounded mutex wait), as the lock release after it does, so a hung
				// flush keeps a destroyed governor on the record exactly as long as destroy() hangs.
				() => enforcedBudget?.release(),
				// Release the audit lock. destroy() never REJECTS for a lock left behind: callers
				// call it without await or catch, and an unhandled rejection kills the process. The
				// teardown reports it as a USERTRUST_AUDIT_LOCK_LEFT warning instead.
				() => releaseAuditWriterForTeardown(audit),
				// Destroy the engine if connected and the proxy connection if active.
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

		// Default-deny on every provider. One boundary for the whole tree, `withOptions` clients
		// included, so they share this governor: its budget, audit writer and engine.
		const build = kind === "anthropic" ? buildAnthropicProxy : buildOpenAIProxy;
		const boundary: MethodBoundary = {
			provider: kind,
			refuse: refuseUngovernedMethod,
			allowUngoverned,
			callUngoverned: callUngovernedMethod,
			rewrap(fresh: unknown, options: unknown): unknown {
				if (fresh == null || typeof fresh !== "object") return fresh;
				// Every governed call meters for the endpoint captured at creation (A3), and the
				// boundary trusts the transport it wrapped. A withOptions() client that changes either
				// (a transport key, or an endpoint that classifies differently) is refused rather than
				// mis-metered or sent through a fetch nothing here has seen.
				const changed = transportOptionKeys(kind, options);
				const moved = classifyEndpoint(fresh, config, opts?.endpoint);
				if (
					changed.length > 0 ||
					moved.class !== endpoint.class ||
					moved.runtime !== endpoint.runtime ||
					moved.baseURL !== endpoint.baseURL
				) {
					return rawClientStandIn(
						fresh,
						"withOptions",
						boundary,
						() => transportChangedError(kind, changed),
						`withOptions\u0000${changed.join(",")}`,
						// Still a TrustedClient of the SAME governor: destroy() ends both clients, and
						// governAction runs the caller's own action under the shared budget and audit (it
						// sends nothing through the refused transport).
						{ destroy: destroyFn, governAction: governActionImpl },
					);
				}
				return build(fresh, interceptCall, destroyFn, governActionImpl, boundary);
			},
			resources: new Map(),
			standIns: new Map(),
			methods: new Map(),
			readOnly: new WeakMap(),
		};
		if (kind === "google") {
			return buildGoogleProxy(
				client,
				interceptCall,
				destroyFn,
				governActionImpl,
				boundary,
				preflightRefusal,
				googleCallStart,
				admitGoogleCall,
				(names, args) =>
					optionsRefusal(names, args, getCurrentCostCenter()) ??
					Promise.reject(new Error("no request option to refuse")),
			);
		}
		return build(client, interceptCall, destroyFn, governActionImpl, boundary);
	}

	const governedClient = createClientProxy();

	beforeExitHandler = (): void => {
		if (!destroyed) {
			governedClient.destroy().catch(() => {});
		}
	};
	process.on("beforeExit", beforeExitHandler);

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

	return governedClient;
}

// ── Provider-aware prompt extraction (P3-PROVIDER-BLINDSPOT) ──

/**
 * Normalize the prompt-bearing payload across providers so PII/injection scanning
 * and token estimation cover ALL shapes, not just Anthropic/OpenAI `messages`:
 *   - Anthropic/OpenAI: `params.messages` (+ Anthropic top-level `system` string)
 *   - Google:           `params.contents` (the prompt lives here, not `messages`)
 *
 * Without this, a Google `generateContent({ model, contents })` call has an empty
 * `messages` array, so every PII/injection scan sees nothing and PII egresses.
 */
/**
 * Give a request SNAPSHOT back the SDK-only `parse` function on its structured-output format.
 * The Anthropic stream helper reads `output_config.format.parse` (beta: `output_format.parse`)
 * from the params to build `parsed_output`; a JSON snapshot has dropped it, and the stream would
 * then return `parsed_output: null`. A function is not wire data, so grafting it (non-enumerable,
 * read once) leaves the serialization, and so the bytes sent, exactly as scanned.
 */
function graftParseHooks(
	original: Record<string, unknown>,
	snapshot: Record<string, unknown>,
): void {
	const graft = (from: unknown, to: unknown): void => {
		if (from === null || typeof from !== "object" || to === null || typeof to !== "object") return;
		// The forwarded object IS the caller's (nothing was cloned): never touch it.
		if (from === to) return;
		try {
			const parse = (from as { parse?: unknown }).parse;
			if (typeof parse === "function") {
				// Bound to the ORIGINAL format: the SDK calls `format.parse(...)`, and a parser that
				// keeps private or non-enumerable state would otherwise run against this snapshot.
				Object.defineProperty(to, "parse", {
					value: (parse as (...a: unknown[]) => unknown).bind(from),
					enumerable: false,
					configurable: true,
				});
			}
		} catch {
			// A getter that throws on `parse` leaves the snapshot without it: the stream then
			// returns the raw message, which is what a request without the hook gets.
		}
	};
	try {
		const oc = original.output_config as { format?: unknown } | null | undefined;
		const sc = snapshot.output_config as { format?: unknown } | null | undefined;
		graft(oc?.format, sc?.format);
		graft(original.output_format, snapshot.output_format);
	} catch {
		// Unreadable original: nothing to graft.
	}
}

/**
 * Normalize the prompt-bearing payload across providers into a flat parts array
 * that PII/injection scanning, token estimation, redaction, and pattern hashing
 * all consume. Exported for the A8 byte-exact regression test (kept internal to
 * the package — not re-exported from index.ts).
 *
 * Branch order is load-bearing (A8): the OpenAI Responses branch is shape-
 * discriminated (`kind === "openai"` AND no `messages` key) and placed so it can
 * NEVER preempt the chat.completions / Anthropic `messages` branch — every
 * chat.completions or Anthropic call carries `messages` and skips it, so existing
 * extraction stays byte-unchanged.
 */
/**
 * The PII an `llm_call` audit event records: the prompt-field scan's types and paths (paths from
 * the prompt parts), then those the content scan adds (paths from the request root), so a hit only
 * the content scan sees (a value written with JSON escapes in a tool call's arguments, a Google
 * text part hidden from enumeration) is recorded too. `undefined` when neither found any.
 */
function auditPII(
	prompt: PIIDetection,
	content: PIIDetection | undefined,
): { types: string[]; paths: string[] } | undefined {
	if (!prompt.found && content?.found !== true) return undefined;
	const types = new Set(prompt.types);
	const paths = new Set(prompt.paths);
	if (content?.found === true) {
		for (const type of content.types) types.add(type);
		for (const path of content.paths) paths.add(path);
	}
	return { types: [...types], paths: [...paths] };
}

export function extractPromptParts(
	params: Record<string, unknown>,
	kind: LLMClientKind,
): unknown[] {
	if (kind === "google") {
		const contents = params.contents;
		if (Array.isArray(contents)) return contents;
		return contents != null ? [contents] : [];
	}

	// A8: OpenAI Responses API uses `input`/`instructions`, not `messages`. Wrap the
	// input so BOTH the token estimator (which walks a message's `content`) and the
	// recursive PII/injection scanners (which deep-walk every string) cover it,
	// whether `input` is a plain string, a message array, or a content-part array.
	if (kind === "openai" && params.messages === undefined) {
		const parts: unknown[] = [];
		const input = params.input;
		if (typeof input === "string") {
			parts.push({ role: "user", content: input });
		} else if (Array.isArray(input)) {
			parts.push({ role: "user", content: input });
		} else if (input != null && typeof input === "object") {
			parts.push({ role: "user", content: [input] });
		}
		if (typeof params.instructions === "string") {
			parts.push({ role: "system", content: params.instructions });
		}
		return parts;
	}

	const messages = params.messages;
	const parts: unknown[] = Array.isArray(messages) ? [...messages] : [];
	if (typeof params.system === "string") {
		parts.push({ role: "system", content: params.system });
	}
	return parts;
}

/**
 * The anomaly detector's cost calculator for one governor: prices a running token total
 * with the SAME scoped rate resolution settlement uses, all tiers, unfloored (spec D7).
 * A reported 1-hour share counts only for rates that have a 1-hour tier
 * (`supported1hTokens`), exactly as `withSupported1hTier` decides it at settlement, so
 * the velocity signal cannot price a share the ledger will not charge. Exported so that
 * is testable without driving a stream.
 */
export function scopedAnomalyCostCalculator(
	config: TrustConfig,
): (model: string, inputTokens: number, outputTokens: number, event?: AnomalyChunkEvent) => number {
	return (calcModel, inputTokens, outputTokens, event) => {
		const scope = event?.endpointClass ?? "cloud";
		const resolution = resolveRates(event?.model ?? calcModel, scope, config);
		const usertokens = costFromRatesUnfloored(
			resolution.rates,
			inputTokens,
			outputTokens,
			event?.cumulativeCacheReadTokens ?? 0,
			event?.cumulativeCacheWriteTokens ?? 0,
			supported1hTokens(
				resolution.rates,
				resolution.rateSource !== "table",
				event?.cumulativeCacheWrite1hTokens ?? 0,
			),
		);
		return scope === "local" ? usertokens : usertokens / USERTOKENS_PER_DOLLAR;
	};
}

// ── Anthropic MessageStream helpers (Task 2, A1/A3) ──

/**
 * A1/A3: read provider usage off an Anthropic final Message (the `finalMessage`
 * event payload). Each field is returned PER-FIELD: a finite, non-negative count
 * when present, else `undefined` (so the caller can fall back to the counter it
 * accumulated from streamEvent for THAT field, rather than zeroing it — F3).
 * `reported` is true when at least one field carried a real number; when false the
 * caller settles at ESTIMATE rather than voiding a billable success (A3).
 */
function readFinalMessageUsage(msg: unknown): {
	inputTokens: number | undefined;
	outputTokens: number | undefined;
	cacheReadTokens: number | undefined;
	cacheWriteTokens: number | undefined;
	/** The 1-hour share of the write tier; undefined whenever the write tier is. */
	cacheWrite1hTokens: number | undefined;
	reported: boolean;
	/** Tiers over the plausibility ceiling (the extractor zeroes them; the settle must still hear of them). */
	implausible?: Partial<Record<UsageTier, number>> | undefined;
	/** Which check put each tier in `implausible`. */
	implausibleBy?: ImplausibleChecks | undefined;
} {
	if (msg != null && typeof msg === "object") {
		const usage = (msg as Record<string, unknown>).usage;
		if (usage != null && typeof usage === "object") {
			const u = usage as Record<string, unknown>;
			const isUsableCount = (value: unknown): value is number =>
				typeof value === "number" && Number.isFinite(value) && value >= 0;
			const inTok = isUsableCount(u.input_tokens) ? u.input_tokens : undefined;
			const outTok = isUsableCount(u.output_tokens) ? u.output_tokens : undefined;
			// D2/D4: the cache tiers come from the ONE Anthropic extractor, which also
			// folds the nested `cache_creation` TTL breakdown into the write tier.
			//
			// F3 applies PER TIER, and per tier separately: a finalMessage that names
			// only the read counter must not zero an accumulated WRITE counter. Each
			// tier is therefore reported only when the payload actually carries a
			// USABLE value for one of its fields (same discipline as inTok/outTok
			// above) — not merely when the key is present. A `null`/NaN counter is
			// present-but-unusable, and gating on presence alone would zero an
			// accumulated tier the streamEvent tap already billed (understatement).
			// When a tier is not usable it stays `undefined` and the caller keeps
			// what the streamEvent tap accumulated.
			const cacheTiers = fromAnthropicUsage(u);
			const readUsable = isUsableCount(u.cache_read_input_tokens);
			const breakdownRaw = u.cache_creation;
			const breakdown =
				breakdownRaw != null && typeof breakdownRaw === "object"
					? (breakdownRaw as Record<string, unknown>)
					: undefined;
			const breakdownUsable =
				breakdown != null &&
				(isUsableCount(breakdown.ephemeral_5m_input_tokens) ||
					isUsableCount(breakdown.ephemeral_1h_input_tokens));
			const writeUsable = isUsableCount(u.cache_creation_input_tokens) || breakdownUsable;
			const oneHourUsable = breakdown != null && isUsableCount(breakdown.ephemeral_1h_input_tokens);
			if (inTok !== undefined || outTok !== undefined) {
				return {
					inputTokens: inTok,
					outputTokens: outTok,
					cacheReadTokens: readUsable ? cacheTiers.cacheReadTokens : undefined,
					cacheWriteTokens: writeUsable ? cacheTiers.cacheWriteTokens : undefined,
					// The 1-hour share is reported only when the breakdown's own 1-hour field is usable. A
					// finalMessage that carries just the flat write total says nothing about the
					// split, and answering 0 would overwrite the share the streamEvent tap accumulated.
					cacheWrite1hTokens:
						oneHourUsable || (cacheTiers.cacheWrite1hTokens ?? 0) > 0
							? (cacheTiers.cacheWrite1hTokens ?? 0)
							: undefined,
					reported: true,
					implausible: cacheTiers.implausible,
					implausibleBy: cacheTiers.implausibleBy,
				};
			}
			// No usable headline counts: not reported (that is decided from input and output seen), but each
			// usable cache tier is returned exactly as the branch above returns it, so a finalMessage that
			// carries only cache counts still reaches the settle, where an incomplete report costs
			// max(estimate, its counts). An absurd tier's reading is kept in `implausible`, so it is not lost.
			return {
				inputTokens: undefined,
				outputTokens: undefined,
				cacheReadTokens: readUsable ? cacheTiers.cacheReadTokens : undefined,
				cacheWriteTokens: writeUsable ? cacheTiers.cacheWriteTokens : undefined,
				cacheWrite1hTokens:
					oneHourUsable || (cacheTiers.cacheWrite1hTokens ?? 0) > 0
						? (cacheTiers.cacheWrite1hTokens ?? 0)
						: undefined,
				reported: false,
				implausible: cacheTiers.implausible,
				implausibleBy: cacheTiers.implausibleBy,
			};
		}
	}
	return {
		inputTokens: undefined,
		outputTokens: undefined,
		cacheReadTokens: undefined,
		cacheWriteTokens: undefined,
		cacheWrite1hTokens: undefined,
		reported: false,
	};
}

/**
 * A1: incremental token extraction from a raw Anthropic stream event, for the
 * non-consuming messages.stream tap. Kept local to govern.ts (Task 2 does not
 * touch streaming.ts); mirrors streaming.ts extractAnthropicTokens — message_start
 * carries input_tokens, message_delta carries cumulative output_tokens.
 */
function extractAnthropicStreamUsage(event: unknown): {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	cacheWrite1hTokens: number;
	implausible?: Partial<Record<UsageTier, number>> | undefined;
	implausibleBy?: ImplausibleChecks | undefined;
	/** The event carried a usable input count (message_start), an explicit 0 included. */
	inputReported?: boolean;
	/** The event carried a usable output count (message_delta), an explicit 0 included. */
	outputReported?: boolean;
} {
	const none = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
	};
	if (event == null || typeof event !== "object") return none;
	const c = event as Record<string, unknown>;
	if (c.type === "message_start" && c.message != null && typeof c.message === "object") {
		const msg = c.message as Record<string, unknown>;
		if (msg.usage != null && typeof msg.usage === "object") {
			const usage = msg.usage as Record<string, unknown>;
			const inTok = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
			// D2: the SDK's three input counters are DISJOINT — the cache tiers are
			// pure addition, never subtracted out of input_tokens.
			const tiers = fromAnthropicUsage(usage);
			// A count above the plausibility ceiling is reported (sticky) and contributes ZERO here, so the anomaly
			// detector observes no figure the settle refuses to price.
			const inAbsurd = Number.isFinite(inTok) && inTok > MAX_PLAUSIBLE_TOKENS_PER_TIER;
			return {
				inputTokens: inTok > 0 && !inAbsurd ? inTok : 0,
				inputReported: isUsableCount(usage.input_tokens),
				outputTokens: 0,
				cacheReadTokens: tiers.cacheReadTokens,
				cacheWriteTokens: tiers.cacheWriteTokens,
				cacheWrite1hTokens: tiers.cacheWrite1hTokens ?? 0,
				implausible: inAbsurd ? { ...tiers.implausible, inputTokens: inTok } : tiers.implausible,
				implausibleBy: tiers.implausibleBy,
			};
		}
	}
	if (c.type === "message_delta" && c.usage != null && typeof c.usage === "object") {
		const usage = c.usage as Record<string, unknown>;
		const outTok = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
		const tiers = fromAnthropicUsage(usage);
		const outAbsurd = Number.isFinite(outTok) && outTok > MAX_PLAUSIBLE_TOKENS_PER_TIER;
		return {
			inputTokens: 0,
			outputTokens: outTok > 0 && !outAbsurd ? outTok : 0,
			outputReported: isUsableCount(usage.output_tokens),
			cacheReadTokens: tiers.cacheReadTokens,
			cacheWriteTokens: tiers.cacheWriteTokens,
			cacheWrite1hTokens: tiers.cacheWrite1hTokens ?? 0,
			implausible: outAbsurd ? { ...tiers.implausible, outputTokens: outTok } : tiers.implausible,
			implausibleBy: tiers.implausibleBy,
		};
	}
	return none;
}

// ── TigerBeetle engine factory ──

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
 * P1-LEDGER-ENFORCE: the holding account is created with
 * `debits_must_not_exceed_credits` and FUNDED with `seedBudget` usertokens, so a
 * pending debit (hold) whose cumulative amount would exceed the remaining budget
 * is REJECTED atomically by TigerBeetle. That rejection is surfaced as an
 * {@link InsufficientBalanceError}, which the governor re-throws as a hard budget
 * DENY (never as a ledger outage). The prior escrow account had no enforcing flag
 * and no funding, so `spendPending` could never reject an over-budget hold.
 *
 * NOTE (cross-domain): RECON #3 designates `createLedgerEngine` /
 * `createFundedBudgetWallet` (LEDGER-owned, in `ledger/engine.ts`) as the eventual
 * home for this factory. Those symbols do not yet exist on disk, so this
 * GOVERN-local factory implements the same funded-enforcing contract using the
 * existing `TrustTBClient` primitives. When LEDGER ships `createLedgerEngine`,
 * this factory is a drop-in replacement (identical `TrustEngine` shape).
 *
 * LOCKSTEP: `headless.ts` carries a duplicate of this factory and every change
 * here belongs there verbatim (AGENTS.md, Known drift). `tests/harden/
 * engine-factory-parity.test.ts` compares the two as source text and fails on a
 * one-sided edit.
 *
 * @internal Exported (below, on its own line) for that seam's tests only —
 * `index.ts` does not re-export it, so it is not part of the published API. The
 * headless copy is deliberately NOT exported: `usertrust/headless` IS a package
 * entry point, and a test-only export there would ship an engine factory to
 * consumers.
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

		// Void all remaining pending transfers on destroy.
		// Best-effort — TigerBeetle auto-voids after 300s regardless.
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
					// Best-effort — ignore individual void failures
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

// The export sits on its own line on purpose: `export async function …` runs the
// declaration to 101 columns, Biome wraps it, and the wrapped signature no longer
// matches headless.ts's copy — which the parity suite compares as source text.
export { createTBEngine };

/** An own DATA property of `obj`, without running an accessor or a Proxy trap. */
function ownDataProperty(obj: unknown, key: string): unknown {
	if (obj == null || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
	if (utilTypes.isProxy(obj)) return undefined;
	try {
		const d = Object.getOwnPropertyDescriptor(obj, key);
		return d !== undefined && "value" in d ? d.value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The caller's OWN abort signal for one provider call, where each SDK takes it:
 *   - Google (`@google/genai`): `params.config.abortSignal` (GenerateContentConfig). On a
 *     governed Google call `args[0]` is the AFC snapshot, whose `config` is our copy and
 *     carries the caller's signal object unchanged.
 *   - OpenAI and Anthropic: the per-request options, the SECOND argument, `{ signal }`
 *     (`RequestOptions.signal` in both SDKs).
 * Read as own data properties only (no getter runs, no Proxy is consulted), and counted
 * only when it is a real AbortSignal; anything else is "no signal", and a throw then
 * voids as before. A signal handed to the SDK CLIENT's constructor, or a client-wide
 * fetch wrapper, is not per call and is not seen here.
 */
function callerAbortSignal(kind: LLMClientKind, args: unknown[]): AbortSignal | undefined {
	const signal =
		kind === "google"
			? ownDataProperty(ownDataProperty(args[0], "config"), "abortSignal")
			: ownDataProperty(args[1], "signal");
	return signal instanceof AbortSignal ? signal : undefined;
}

// ── Proxy builders ──
// Each builder intercepts only the governed calls. On every provider every other name
// goes to the default-deny boundary (`guardedGet`, default-deny.ts), which refuses the SDK
// methods usertrust does not govern.

type InterceptFn = (
	originalFn: (...args: unknown[]) => unknown,
	thisArg: unknown,
	args: unknown[],
	surfaceKind?: "create" | "stream-helper" | "openai-responses",
) => Promise<TrustedResponse<unknown>>;

type GovernActionFn = <R>(
	action: ActionDescriptor,
	execute: () => Promise<R>,
) => Promise<GovernedActionResult<R>>;

/**
 * F4: mirror the Anthropic SDK's `parseMessage` / `parseBetaMessage` transform for a
 * governed `messages.parse()` / `beta.messages.parse()`. The SDK's `parse()` is
 * `this.create(params).then((m) => parseMessage(m, params))` — routed through our
 * proxy, `this.create` is the GOVERNED create, which returns a `{ response, receipt }`
 * wrapper the SDK parser crashes on (`wrapper.content` is undefined) AFTER the spend
 * has already settled. So the proxy runs the governed create itself and applies the
 * transform to the raw Message here.
 *
 * Faithful to the SDK for the modern `parsed_output` API: each `text` block gains a
 * NON-ENUMERABLE `parsed_output` (parsed via the caller-provided
 * `output_config.format.parse` when structured outputs are requested, else `JSON.parse`,
 * else null), and the message carries the first text block's `parsed_output` at the top
 * level. Reads the deprecated beta `output_format` too, so ONE transform covers the
 * stable and beta surfaces (stable params simply lack `output_format`). A structured
 * parse failure throws, matching the SDK. The deprecated per-block `parsed` getter is
 * intentionally not reproduced (superseded by `parsed_output`).
 */
function applyAnthropicParseTransform(message: unknown, params: unknown): unknown {
	if (message == null || typeof message !== "object") return message;
	const p = (params ?? {}) as Record<string, unknown>;
	const outputConfig = p.output_config as { format?: unknown } | null | undefined;
	const format = (p.output_format ?? outputConfig?.format) as
		| { type?: unknown; parse?: unknown }
		| null
		| undefined;
	const hasSchema = format != null && typeof format === "object" && format.type === "json_schema";
	const parseText = (text: string): unknown => {
		if (!hasSchema) return null;
		try {
			return typeof format?.parse === "function"
				? (format.parse as (c: string) => unknown)(text)
				: JSON.parse(text);
		} catch (err) {
			throw new Error(`Failed to parse structured output: ${err}`);
		}
	};

	const msg = message as Record<string, unknown>;
	let firstParsed: unknown = null;
	const content = Array.isArray(msg.content)
		? msg.content.map((block) => {
				if (
					block != null &&
					typeof block === "object" &&
					(block as { type?: unknown }).type === "text"
				) {
					const parsed = parseText(String((block as { text?: unknown }).text ?? ""));
					if (firstParsed === null) firstParsed = parsed;
					const parsedBlock = { ...(block as Record<string, unknown>) };
					Object.defineProperty(parsedBlock, "parsed_output", {
						value: parsed,
						enumerable: false,
					});
					return parsedBlock;
				}
				return block;
			})
		: msg.content;

	return { ...msg, content, parsed_output: firstParsed };
}

/**
 * A1/A5: build a governed proxy over an Anthropic `messages` resource (stable or
 * beta — both share the create/stream shape). `create` routes through
 * interceptCall (surface "create"). `stream`, when present as a function (A5
 * feature-detect), routes through interceptCall (surface "stream-helper") bound to
 * the RAW `messages` target (A5) so the helper's internal
 * `messages.create({stream:true}).withResponse()` runs against the un-proxied
 * create and never re-enters the governed create trap. The governed `stream` is
 * async (it authorizes before forwarding), so callers `await` the handle, then use
 * `.on()` / `.finalMessage()` / `.abort()` / `.receipt`. `parse`, when present (A5
 * feature-detect), routes its create through governance and applies the SDK parse
 * transform (F4). Everything else (countTokens, batches, toolRunner, …) goes to the
 * default-deny boundary at `path` ("messages" or "beta.messages").
 */
function buildAnthropicMessagesProxy(
	messages: Record<string, unknown>,
	intercept: InterceptFn,
	path: string,
	boundary: MethodBoundary,
): Record<string, unknown> {
	const originalCreate = messages.create as (...args: unknown[]) => unknown;
	// A5: feature-detect `stream` as a FUNCTION before wrapping it — an older SDK
	// without the helper leaves it absent, and the name goes to the boundary.
	const originalStream =
		typeof messages.stream === "function"
			? (messages.stream as (...args: unknown[]) => unknown)
			: undefined;
	// A5/F4: feature-detect `parse` the same way — absent on older SDKs.
	const hasParse = typeof messages.parse === "function";

	return new Proxy(messages, {
		get(target, prop, receiver) {
			if (prop === "create") {
				return (...args: unknown[]) => intercept(originalCreate, target, args);
			}
			if (prop === "stream" && originalStream !== undefined) {
				return async (...args: unknown[]) => {
					const { response } = await intercept(originalStream, target, args, "stream-helper");
					return response;
				};
			}
			if (prop === "parse" && hasParse) {
				// F4: run the governed create ONCE, then apply the SDK parse transform to
				// the settled Message and hand back the parsed Message (SDK-shaped) with
				// the settlement receipt attached.
				return async (...args: unknown[]) => {
					const { response, receipt } = await intercept(originalCreate, target, args);
					const parsed = applyAnthropicParseTransform(response, args[0]);
					if (parsed != null && typeof parsed === "object") {
						try {
							Object.defineProperty(parsed, "receipt", {
								value: receipt,
								enumerable: true,
								configurable: true,
							});
						} catch {
							// non-extensible parsed object — skip
						}
					}
					return parsed;
				};
			}
			return guardedGet(target, prop, receiver, path, boundary);
		},
		...refuseWrites(path),
	});
}

/**
 * A5: build a governed proxy over `client.beta` when it exposes a create-shaped
 * `beta.messages`. Returns undefined on any miss (no beta, non-object beta, a beta
 * getter that throws, or a beta.messages without a create function) so the caller
 * falls back to the default-deny boundary for all of `beta` and NOTHING throws at
 * wrap time (duck-typed clients may lack `beta`). create, stream, and parse on beta.messages
 * are governed; every other `beta` method goes to the boundary.
 */
function buildAnthropicBetaProxy(
	original: Record<string, unknown>,
	intercept: InterceptFn,
	boundary: MethodBoundary,
): Record<string, unknown> | undefined {
	let beta: unknown;
	try {
		beta = original.beta;
	} catch {
		return undefined;
	}
	if (beta == null || typeof beta !== "object") return undefined;
	const betaObj = beta as Record<string, unknown>;
	const betaMessages = betaObj.messages;
	if (
		betaMessages == null ||
		typeof betaMessages !== "object" ||
		typeof (betaMessages as Record<string, unknown>).create !== "function"
	) {
		return undefined;
	}
	const betaMessagesProxy = buildAnthropicMessagesProxy(
		betaMessages as Record<string, unknown>,
		intercept,
		"beta.messages",
		boundary,
	);
	return new Proxy(betaObj, {
		get(target, prop, receiver) {
			if (prop === "messages") return betaMessagesProxy;
			return guardedGet(target, prop, receiver, "beta", boundary);
		},
		...refuseWrites("beta"),
	});
}

/**
 * The client-level `withOptions` trap shared by the Anthropic and OpenAI builders. The SDK's
 * `withOptions` returns a NEW raw client (`new this.constructor(...)`); `boundary.rewrap` gives
 * it a governed proxy over the same governor, so it is governed exactly like this one — unless the
 * options change where or how calls are sent (`transportOptionKeys`), when every call through the
 * new client is refused. Returns
 * undefined when the client has no `withOptions` (an older or duck-typed client), and the name
 * then goes to the boundary like any other.
 */
function governedWithOptions(target: object, boundary: MethodBoundary): unknown {
	const withOptions: unknown = Reflect.get(target, "withOptions", target);
	if (typeof withOptions !== "function") return undefined;
	return (...args: unknown[]) =>
		boundary.rewrap((withOptions as (...a: unknown[]) => unknown).apply(target, args), args[0]);
}

function buildAnthropicProxy<T>(
	client: T,
	intercept: InterceptFn,
	destroy: () => Promise<void>,
	governAction: GovernActionFn,
	boundary: MethodBoundary,
): TrustedClient<T> {
	const original = client as Record<string, unknown>;
	const messages = original.messages as Record<string, unknown>;

	// Stable messages: governed `create` + (feature-detected) `stream`.
	const messagesProxy = buildAnthropicMessagesProxy(messages, intercept, "messages", boundary);

	// beta.messages.create/stream/parse — governed identically when present (A5); a
	// client without `beta.messages` yields undefined and `beta` goes to the boundary.
	const betaProxy = buildAnthropicBetaProxy(original, intercept, boundary);
	const withOptions = governedWithOptions(original, boundary);

	const clientProxy = new Proxy(original, {
		get(target, prop, receiver) {
			if (prop === "messages") return messagesProxy;
			if (prop === "beta" && betaProxy !== undefined) return betaProxy;
			if (prop === "destroy") return destroy;
			if (prop === "governAction") return governAction;
			if (prop === "withOptions" && withOptions !== undefined) return withOptions;
			return guardedGet(target, prop, receiver, "", boundary);
		},
		...refuseWrites(""),
	});

	return clientProxy as TrustedClient<T>;
}

/**
 * Task 3 (A5): build a governed proxy over `client.responses` when the OpenAI SDK
 * exposes a create-shaped Responses API. Returns undefined on any miss (no
 * `responses`, non-object `responses`, a getter that throws, or a `responses`
 * without a `create` function) so the caller falls back to raw Reflect.get and
 * NOTHING throws at wrap time — a duck-typed OpenAI-shaped client (or an SDK below the
 * `openai >=7.4.0` peer floor) may have no Responses API, and must keep working untouched.
 *
 * `responses.create` routes through interceptCall on the SEPARATE "openai-responses"
 * surface (A6: no stream_options.include_usage injection; A7: streaming still flows
 * through the generic createGovernedStream path). `this` binds to the RAW `responses`
 * object. Everything else (retrieve / cancel / delete / parse / stream / …) goes to the
 * default-deny boundary at "responses".
 */
function buildOpenAIResponsesProxy(
	original: Record<string, unknown>,
	intercept: InterceptFn,
	boundary: MethodBoundary,
): Record<string, unknown> | undefined {
	let responses: unknown;
	try {
		responses = original.responses;
	} catch {
		return undefined;
	}
	if (responses == null || typeof responses !== "object") return undefined;
	const responsesObj = responses as Record<string, unknown>;
	if (typeof responsesObj.create !== "function") return undefined;
	const originalCreate = responsesObj.create as (...args: unknown[]) => unknown;

	return new Proxy(responsesObj, {
		get(target, prop, receiver) {
			if (prop === "create") {
				return (...args: unknown[]) => intercept(originalCreate, target, args, "openai-responses");
			}
			return guardedGet(target, prop, receiver, "responses", boundary);
		},
		...refuseWrites("responses"),
	});
}

function buildOpenAIProxy<T>(
	client: T,
	intercept: InterceptFn,
	destroy: () => Promise<void>,
	governAction: GovernActionFn,
	boundary: MethodBoundary,
): TrustedClient<T> {
	const original = client as Record<string, unknown>;
	const chat = original.chat as Record<string, unknown>;
	const completions = chat.completions as Record<string, unknown>;
	const originalCreate = completions.create as (...args: unknown[]) => unknown;

	const completionsProxy = new Proxy(completions, {
		get(target, prop, receiver) {
			if (prop === "create") {
				return (...args: unknown[]) => intercept(originalCreate, target, args);
			}
			return guardedGet(target, prop, receiver, "chat.completions", boundary);
		},
		...refuseWrites("chat.completions"),
	});

	const chatProxy = new Proxy(chat, {
		get(target, prop, receiver) {
			if (prop === "completions") return completionsProxy;
			return guardedGet(target, prop, receiver, "chat", boundary);
		},
		...refuseWrites("chat"),
	});

	// responses.create — governed when present (A5); an older client without the
	// Responses API yields undefined and `responses` goes to the boundary.
	const responsesProxy = buildOpenAIResponsesProxy(original, intercept, boundary);
	const withOptions = governedWithOptions(original, boundary);

	const clientProxy = new Proxy(original, {
		get(target, prop, receiver) {
			if (prop === "chat") return chatProxy;
			if (prop === "responses" && responsesProxy !== undefined) return responsesProxy;
			if (prop === "destroy") return destroy;
			if (prop === "governAction") return governAction;
			if (prop === "withOptions" && withOptions !== undefined) return withOptions;
			return guardedGet(target, prop, receiver, "", boundary);
		},
		...refuseWrites(""),
	});

	return clientProxy as TrustedClient<T>;
}

/**
 * The billable Google methods whose refusal carries a tailored hint, by namespace. A HINT
 * table only: the refusal itself is the default-deny boundary's (default-deny.ts), which
 * refuses every method that is not governed, free or listed in `allowUngoverned`, these
 * included. Each one sends a request Google bills (generation, embedding, tuning, cache
 * storage, file-search indexing), and the hint points at governAction() on the unwrapped
 * client. `chats.create` is here because the `Chat` it returns drives the SDK's RAW
 * `models` (bound when the client was constructed), so every `sendMessage` /
 * `sendMessageStream` would bypass the governed proxy.
 *
 * Exported for the tests, which assert one refusal per entry. The types do not mirror it:
 * a refused method keeps its SDK signature, so a listed one types as the SDK's own.
 */
export const GOOGLE_REFUSED_METHODS = {
	models: [
		"embedContent",
		"generateImages",
		"editImage",
		"upscaleImage",
		"generateVideos",
		"recontextImage",
		"segmentImage",
	],
	chats: ["create"],
	live: ["connect"],
	"live.music": ["connect"],
	batches: ["create", "createEmbeddings"],
	interactions: ["create"],
	tunings: ["tune"],
	caches: ["create", "update"],
	fileSearchStores: ["uploadToFileSearchStore", "importFile"],
} as const satisfies Record<string, readonly string[]>;

const GOOGLE_GOVERNED_METHODS = "models.generateContent and models.generateContentStream";

/** GOOGLE_REFUSED_METHODS as full paths: the refusals that carry the tailored hint. */
const GOOGLE_HINTED_PATHS: ReadonlySet<string> = new Set(
	Object.entries(GOOGLE_REFUSED_METHODS).flatMap(([ns, methods]) =>
		methods.map((m) => `${ns}.${m}`),
	),
);

/** The refusal a governed client answers a GOOGLE_REFUSED_METHODS call with. */
function ungovernedGoogleMethodError(path: string): PolicyDeniedError {
	return new PolicyDeniedError(
		`ungoverned_method: ${path} is not governed on a Google client`,
		`usertrust governs ${GOOGLE_GOVERNED_METHODS} on a Google client, and refuses this method rather than let it run unmetered. To make this call anyway, run it on the original (unwrapped) client inside governAction() with a cost estimate.`,
	);
}

/** `obj[key]` when it is an OWN DATA property holding a string; never runs an accessor or a trap. */
function ownStringDataProperty(obj: unknown, key: string): string | undefined {
	if (obj == null || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
	if (utilTypes.isProxy(obj)) return undefined; // its descriptor trap is caller code
	try {
		const d = Object.getOwnPropertyDescriptor(obj, key);
		return d !== undefined && "value" in d && typeof d.value === "string" ? d.value : undefined;
	} catch {
		return undefined; // defensive: no label, the refusal still lands
	}
}

/**
 * The gate both Google traps run before `intercept` (after the audit preflight). The SDK's own
 * pipeline runs over the caller's `args[0]` (google-request.ts: the capture, then the mirror and its
 * per-call self-check), and decides:
 *   - the SDK rejects the request locally (incompatible tools, missing contents, a caller getter that
 *     throws): `sdkError`, the SDK's own error, raised after a refusal is audited;
 *   - the mirror cannot reproduce what the SDK sends: refused, "can't tell";
 *   - `generateContentStream` that the SDK would run as an AFC loop: refused (a streamed loop is not
 *     metered round by round yet);
 *   - otherwise `args[0]` becomes the mirror, plain data the SDK has not yet seen, and
 *     `runAfcLoop` is the SDK's own AFC decision for `generateContent`.
 * No SDK pipeline (no installed `@google/genai` whose `Models` passes the probe): refused.
 */
async function googleRequestGate(
	args: unknown[],
	method: GoogleMethod,
	pipeline: () => Promise<GooglePipeline | undefined>,
	pinned?: PinnedHttpOptions,
): Promise<
	| { refusal: PolicyDeniedError }
	| { optionRefused: string[] }
	| { sdkError: unknown; denial: PolicyDeniedError }
	| { runAfcLoop: boolean; policy: Record<string | symbol, unknown> }
> {
	const resolved = await pipeline();
	if (resolved === undefined) {
		return {
			refusal: new PolicyDeniedError(
				`ungoverned_method: models.${method} refused: @google/genai could not be loaded beside usertrust, or its request pipeline is not one usertrust recognises (install @google/genai, in the supported version range, as a direct dependency next to usertrust, and keep both external to your bundle)`,
				"usertrust governs a Google request by running the installed @google/genai's own request pipeline over it, without sending, so what it checks is what the SDK sends; it loads that SDK from its own install location (a client's own models class is never run). Install @google/genai as a direct dependency beside usertrust, and mark both external in your bundler (esbuild, webpack and the like).",
			),
		};
	}
	const snap = await snapshotGoogleRequest(resolved, method, args[0], pinned);
	switch (snap.kind) {
		case "sdkError":
			return {
				sdkError: snap.error,
				denial: new PolicyDeniedError(
					// the error's class only: its message may carry the caller's content (a getter can throw
					// anything), and the audit record is persisted; the error itself is rethrown as it is
					`ungoverned_method: models.${method} was rejected by the SDK before any request (${errorClass(snap.error)})`,
					"The SDK's own request pipeline threw for this request, as it would without usertrust; nothing was held, sent or charged. The SDK's error is what the call throws.",
				),
			};
		case "afcStream":
			return {
				refusal: new PolicyDeniedError(
					`ungoverned_method: models.${method} with automatic function calling is not governed yet`,
					"With a callable tool, the SDK streams one provider round after another inside this call, and usertrust does not yet meter a streamed loop round by round (models.generateContent with automatic function calling is metered per round). Use models.generateContent, set config.automaticFunctionCalling.disable: true and run the tool calls yourself, or make the call on the original (unwrapped) client inside governAction() with a cost estimate.",
				),
			};
		case "optionRefused":
			return { optionRefused: snap.names };
		case "refuse":
			return {
				refusal: new PolicyDeniedError(
					`ungoverned_method: models.${method} could not be checked for automatic function calling (${snap.reason})`,
					"usertrust sends a plain-data copy of the request that the SDK's own pipeline reads exactly as it reads yours, and checks that per call. For this request it could not: an object the SDK both reads field by field and serializes through toJSON, a cycle, a getter that answered the SDK differently on two reads in a way that changes what is sent, or a property definition by the SDK. Pass plain data.",
				),
			};
	}
	if (args.length > 0) args[0] = snap.params;
	return { runAfcLoop: snap.afcRan, policy: snap.policy };
}

/**
 * A local SDK rejection: audited as a refusal carrying the SDK's message, then the SDK's own error,
 * which carries the denial's correlation handle (`auditEventHash` / `auditDegraded`), attached to
 * that same error object as on every other denial.
 */
async function refuseWithSdkError(
	refuse: MethodBoundary["refuse"],
	path: string,
	args: unknown[],
	gate: { sdkError: unknown; denial: PolicyDeniedError },
): Promise<never> {
	try {
		await refuse(path, args, gate.denial);
	} catch (err) {
		if (err !== gate.denial) throw err; // destroyed, or a pre-degraded audit: that error wins
	}
	const sdkError = gate.sdkError;
	// never on a Proxy: defining the fields would run the caller's trap
	if (
		sdkError !== null &&
		(typeof sdkError === "object" || typeof sdkError === "function") &&
		!utilTypes.isProxy(sdkError)
	) {
		try {
			attachDenialAudit(sdkError, {
				auditEventHash: gate.denial.auditEventHash,
				auditDegraded: gate.denial.auditDegraded,
			});
		} catch {
			// a frozen error cannot carry it; the SDK's error is still what the call throws
		}
	}
	throw sdkError;
}

/**
 * Google: `models.generateContent` and `models.generateContentStream` route through
 * interceptCall. The stream's SDK result (a Promise of an AsyncGenerator of
 * `GenerateContentResponse` chunks) takes the generic `Symbol.asyncIterator` branch:
 * createGovernedStream wraps it, `usageMetadata` is read from each chunk as a
 * replace-with-latest snapshot (streaming.ts, via the same `fromGeminiUsage` the
 * non-stream settle uses), and the hold settles when the stream ends. Like the
 * Anthropic `messages.stream` helper, the governed `generateContentStream` resolves to
 * the stream itself (an async generator yielding the SDK's chunks unchanged) with the
 * settled `.receipt` promise on it, so `for await (const c of await
 * models.generateContentStream(p))` keeps its SDK shape. Every other name, on `models`
 * and off the client at any depth, goes to the default-deny boundary (`guardedGet`,
 * default-deny.ts): free methods run on the raw namespace, `allowUngoverned` methods run
 * there audited, and everything else is refused through `refuse`.
 */
/** A Google call's admission (see trust()'s `admitGoogleCall`). */
interface GoogleAdmission {
	/** One argument list the call forwards, with the policy fields its gate read; the first is admitted. */
	forward(args: unknown[], policy: Record<string | symbol, unknown>): unknown[];
	release(): void;
}

function buildGoogleProxy<T>(
	client: T,
	intercept: InterceptFn,
	destroy: () => Promise<void>,
	governAction: GovernActionFn,
	boundary: MethodBoundary,
	preflight: () => void,
	callStart: (
		args: readonly unknown[],
		thisArg: unknown,
	) => { refused: Promise<never> } | { pinned: PinnedHttpOptions | undefined },
	admit: () => GoogleAdmission,
	refuseOptions: (names: string[], args: unknown[]) => Promise<never>,
): TrustedClient<T> {
	const original = client as Record<string, unknown>;
	const models = original.models as Record<string, unknown>;
	const originalGenerate = models.generateContent as (...args: unknown[]) => unknown;
	// Feature-detected like the other optional surfaces: a client without the method
	// leaves the name to the boundary.
	const originalGenerateStream =
		typeof models.generateContentStream === "function"
			? (models.generateContentStream as (...args: unknown[]) => unknown)
			: undefined;
	const refuse = boundary.refuse;
	// The backend the SDK serializes each request for, read ONCE from the raw client (never
	// through a proxy).
	const vertexAI = googleClientIsVertexAI(original);
	// The SDK pipeline governed requests run through, resolved once, on the first call (so
	// trust() stays synchronous).
	let pipeline: Promise<GooglePipeline | undefined> | undefined;
	const googlePipeline = () => {
		pipeline ??= resolveGooglePipeline(original, vertexAI);
		return pipeline;
	};

	const modelsProxy = new Proxy(models, {
		get(target, prop, receiver) {
			if (prop === "generateContent") {
				return async (...args: unknown[]) => {
					preflight(); // destroyed / pre-degraded audit: before any gate evaluation
					// Admitted NOW, before the gate's first await: a destroy() called right after this call
					// started waits for it, as it waits for any call already in flight.
					const admission = admit();
					try {
						// Request options, on the caller's own arguments, before anything reads the request.
						const start = callStart(args, target);
						if ("refused" in start) return await start.refused;
						// ── Request gate (args[0] becomes the mirror: what is forwarded is what was checked) ──
						const gate = await googleRequestGate(
							args,
							"generateContent",
							googlePipeline,
							start.pinned,
						);
						if ("optionRefused" in gate) return await refuseOptions(gate.optionRefused, args);
						if ("sdkError" in gate) {
							return await refuseWithSdkError(refuse, "models.generateContent", args, gate);
						}
						if ("refusal" in gate) {
							return await refuse("models.generateContent", args, gate.refusal);
						}
						if (gate.runAfcLoop) {
							// The SDK would loop internally and only the last round would be metered: run
							// the loop here instead, ON THE MIRROR, each round its own governed call (see
							// google-afc.ts). What decides and what is sent are one reading: the verdict is
							// the dry run's (its capture of the caller's request, with the call-start
							// httpOptions), and every round, like the single-call forward, is built from
							// the send tree, `args[0]` after the gate. Nothing reads the caller's object
							// after the gate.
							return await runGovernedAfc(args[0] as Record<string, unknown>, (roundParams) => {
								const round = intercept(
									originalGenerate,
									target,
									admission.forward([roundParams, ...args.slice(1)], gate.policy),
								);
								admission.release(); // the first round has started: interceptCall counts it
								return round;
							});
						}
						// ── end AFC gate ──
						const sent = intercept(originalGenerate, target, admission.forward(args, gate.policy));
						admission.release(); // the request has started: interceptCall counts it
						return await sent;
					} finally {
						admission.release();
					}
				};
			}
			if (prop === "generateContentStream" && originalGenerateStream !== undefined) {
				return async (...args: unknown[]) => {
					preflight(); // destroyed / pre-degraded audit: before any gate evaluation
					const admission = admit(); // before the gate's first await (see generateContent)
					try {
						// Request options, on the caller's own arguments, before anything reads the request.
						const start = callStart(args, target);
						if ("refused" in start) return await start.refused;
						// ── Request gate: a streamed AFC loop is refused until it is metered per round ──
						// (args[0] becomes the mirror: what is forwarded is what was checked)
						const gate = await googleRequestGate(
							args,
							"generateContentStream",
							googlePipeline,
							start.pinned,
						);
						if ("optionRefused" in gate) return await refuseOptions(gate.optionRefused, args);
						if ("sdkError" in gate) {
							return await refuseWithSdkError(refuse, "models.generateContentStream", args, gate);
						}
						if ("refusal" in gate) {
							return await refuse("models.generateContentStream", args, gate.refusal);
						}
						// ── end AFC gate ──
						const sent = intercept(
							originalGenerateStream,
							target,
							admission.forward(args, gate.policy),
						);
						admission.release(); // the request has started: interceptCall counts it
						const { response } = await sent;
						return response;
					} finally {
						admission.release();
					}
				};
			}
			return guardedGet(target, prop, receiver, "models", boundary);
		},
		...refuseWrites("models"),
	});

	const clientProxy = new Proxy(original, {
		get(target, prop, receiver) {
			if (prop === "models") return modelsProxy;
			if (prop === "destroy") return destroy;
			if (prop === "governAction") return governAction;
			return guardedGet(target, prop, receiver, "", boundary);
		},
		...refuseWrites(""),
	});

	return clientProxy as TrustedClient<T>;
}
