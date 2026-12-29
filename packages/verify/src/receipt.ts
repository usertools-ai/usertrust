// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Terminal receipt renderer for single-transaction verification.
 * Renders a thermal-printer-style receipt using box-drawing characters.
 *
 * ZERO DEPENDENCIES — Node built-ins only.
 */

import type { TransferStatus } from "./verdict.js";

// ── Types ──

export interface TransactionEvent {
	readonly id: string;
	readonly timestamp: string;
	readonly previousHash: string;
	readonly kind: string;
	readonly actor: string;
	readonly data: {
		readonly model?: string;
		readonly cost?: number;
		readonly settled?: boolean;
		readonly error?: string;
		/** The anomaly detector's reason — `anomaly_detected` writes `message`, not `error`. */
		readonly message?: string;
		/** Why a hold was given back — `hold_released` writes `reason`. */
		readonly reason?: string;
		/** The fixed code of a ledger void that failed (`hold_released`, `llm_call_failed`). */
		readonly voidError?: string;
		readonly transferId?: string | undefined;
		/**
		 * `settlement_unrecoverable` stores the SHA-256 of its transferId, never the id: the id of an
		 * unknown hold is caller text. `--tx` hashes the queried id and matches this.
		 */
		readonly transferIdHash?: string | undefined;
	};
	readonly sequence?: number | undefined;
	readonly hash: string;
}

export interface ReceiptData {
	readonly event: TransactionEvent;
	readonly chainLength: number;
	readonly merkleRoot: string;
	readonly merkleVerified: boolean;
	readonly chainVerified: boolean;
	/**
	 * @deprecated Not printed. It is the running total of every `llm_call` cost up to the event, and the receipt
	 * printed it as "Spend" beside ONE transaction, so a 1,144 UT call read 9,535 UT, the vault's spend. A receipt
	 * prints its own transaction's cost (`event.data.cost`). Optional, so a caller that still passes it compiles.
	 */
	readonly cumulativeSpend?: number | undefined;
	readonly verifiedAt: Date;
	/**
	 * Honest Merkle-row label. "INCLUSION VERIFIED" may ONLY be passed when
	 * the proof was checked against a verified EXTERNAL anchor root — never
	 * from a root recomputed out of the same events (the retired F1 path).
	 * Absent → the truthful unanchored default is rendered.
	 */
	readonly merkleLabel?: string | undefined;
	/**
	 * The DETECTOR's reason, carried across terminal selection.
	 *
	 * When an anomaly cutoff succeeds, the selected event is
	 * `stream_partial_delivery`, whose `error` is whatever the SDK's abort
	 * produced — "Request was aborted" — not the detector's own message. Ranking
	 * the terminal above the detection is right for STATUS and wrong for REASON,
	 * so the correlated detection message rides alongside rather than being lost.
	 */
	readonly detectionReason?: string | undefined;
	/**
	 * The event is on file but outside the checked chain: it has no sequence in a log where other
	 * events have one, so the walk left it out and it has no leaf. The Position row says so instead
	 * of printing a position, which would name a place in the chain the event does not hold.
	 */
	readonly outsideCheckedChain?: true | undefined;
}

// ── Formatting helpers ──

// The product name is lowercase, always: the header printed it letter-spaced in capitals.
const PRODUCT_NAME = "u s e r t r u s t";

const WIDTH = 45; // internal content width (between │ borders)

/** The verdict of a receipt whose chain checks out but is not anchored: intact, not verified. */
export const CHAIN_INTACT = "CHAIN INTACT, NOT ANCHORED";

function pad(text: string, width: number = WIDTH): string {
	if (text.length >= width) return text.slice(0, width);
	return text + " ".repeat(width - text.length);
}

function center(text: string, width: number = WIDTH): string {
	if (text.length >= width) return text.slice(0, width);
	const left = Math.floor((width - text.length) / 2);
	const right = width - text.length - left;
	return " ".repeat(left) + text + " ".repeat(right);
}

function line(left: string, right: string, width: number = WIDTH): string {
	const gap = width - left.length - right.length;
	if (gap < 1) return `${left} ${right}`.slice(0, width);
	return left + " ".repeat(gap) + right;
}

function dotted(label: string, value: string, width: number = WIDTH): string {
	const minDots = 2;
	const gap = width - label.length - value.length;
	if (gap < minDots + 2) return line(label, value, width);
	return `${label} ${".".repeat(gap - 2)} ${value}`;
}

function row(content: string): string {
	return `│${pad(content)}│`;
}

function divider(ch = "─"): string {
	return `│  ${ch.repeat(WIDTH - 4)}  │`;
}

function blank(): string {
	return row(" ".repeat(WIDTH));
}

function top(): string {
	return `┌${"─".repeat(WIDTH)}┐`;
}

function bottom(): string {
	return `└${"─".repeat(WIDTH)}┘`;
}

// ── Date formatting ──

// UTC, and it says so (`YYYY-MM-DD HH:MM:SSZ`). The receipt printed the verifying machine's local time with no
// zone, so one instant read differently on every auditor's machine. An unreadable timestamp prints as such:
// `toISOString` throws on it, and the timestamp is the audited vault's text.
function formatUtc(d: Date): string {
	if (Number.isNaN(d.getTime())) return "unreadable time";
	return `${d.toISOString().slice(0, 19).replace("T", " ")}Z`;
}

// ── USD conversion ──
// 1 UT = $0.0001 (one basis point of a cent), so 4 dp is exact. Rounding to 2 dp above a cent printed a
// $0.1144 call as $0.11.
const UT_TO_USD = 0.0001;

function formatUsd(ut: number): string {
	return `$${(ut * UT_TO_USD).toFixed(4)}`;
}

// ── Word wrap ──

function wordWrap(text: string, maxWidth: number): string[] {
	const result: string[] = [];
	const words = text.split(/\s+/);
	let current = "";

	for (const word of words) {
		if (current.length === 0) {
			current = word;
		} else if (current.length + 1 + word.length <= maxWidth) {
			current += ` ${word}`;
		} else {
			result.push(current);
			current = word;
		}
		// Handle words longer than maxWidth — hard break them
		while (current.length > maxWidth) {
			result.push(current.slice(0, maxWidth));
			current = current.slice(maxWidth);
		}
	}
	if (current.length > 0) {
		result.push(current);
	}
	return result.length > 0 ? result : [""];
}

// ── Terminal safety ──

/**
 * Scrub control characters out of an untrusted string before it is printed.
 *
 * EVERY string on this receipt comes out of `events.jsonl` — a file owned by
 * the party under audit — and lands on the terminal of the auditor running
 * `usertrust-verify --tx`. An escape sequence in any of them repaints the
 * screen the verdict is printed on, which forges a passing verification: the
 * entire product of a verification tool. `model` is the sharpest edge, because
 * the unknown-model denial copies a CALLER-SUPPLIED model string into the
 * event's `error` text, so it reaches here through two fields at once.
 *
 * This is the STRONGER of the repo's two sanitizer variants — the `forDisplay`
 * shape from `core/src/cli/budget.ts`, not the six-copy
 * `/[\x00-\x1f\x7f]/g` strip. It also covers C1 (0x80–0x9f), which holds the
 * 8-bit CSI and OSC introducers the narrower regex misses, and it SUBSTITUTES
 * rather than deletes so a scrubbed byte stays visible as evidence instead of
 * silently closing up. Duplicated rather than imported because this package is
 * the independent zero-dependency verifier and may not import from core; see
 * the sanitizer inventory in AGENTS.md, which forbids consolidating these onto
 * the weaker variant.
 *
 * EXPORTED (CLI spec §6, AGENTS.md's terminal-sanitization rule): `receipt`
 * mode reports untrusted document text — keyIds, snapshot version strings,
 * failure details, receipt IDs — to the same terminal, and needs the same
 * defense. Exporting this beats writing a third copy of it.
 */
/**
 * Characters that REORDER or HIDE text without printing a glyph: Unicode's format-character category (General_Category
 * Cf). It holds the zero-width spaces and joiners, the LRM/RLM and Arabic letter marks, the bidi embeddings, overrides
 * and isolates, the word joiner and invisible operators, the deprecated format controls, the Mongolian vowel
 * separator, the BOM and the tag characters. A vault string carrying one could reorder the verdict line or hide part
 * of it in an auditor's terminal. The class is tested by its Unicode PROPERTY, not a hand list: a hand list of ranges
 * missed nine of its members. The zero-width joiner is replaced too, so an emoji sequence shows as its parts joined by
 * `?`; this is an audit verifier's display, and a joiner is a format character like the rest.
 */
const FORMAT_CHARACTER = /^\p{Cf}$/u;

/**
 * LINE SEPARATOR (0x2028) and PARAGRAPH SEPARATOR (0x2029) are category Zl and Zp, so neither the control test nor
 * `\p{Cf}` holds them, yet a terminal or a paste target that honours them starts a new line there. A vault string
 * carrying one could break a printed receipt's row and forge a line under it. Compared by code point so this source
 * carries no invisible character.
 */
function isLineSeparator(code: number): boolean {
	return code === 0x2028 || code === 0x2029;
}

function isInvisibleFormat(ch: string): boolean {
	return isLineSeparator(ch.codePointAt(0) as number) || FORMAT_CHARACTER.test(ch);
}

export function forDisplay(raw: string): string {
	let out = "";
	for (const ch of raw) {
		const code = ch.codePointAt(0) as number;
		// The control test stays in its own conditional: that exact shape is what the sanitizer inventory counts.
		out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? "?" : isInvisibleFormat(ch) ? "?" : ch;
	}
	return out;
}

/**
 * `forDisplay`, then a clip to `max` CODE POINTS — sanitize first, clip after (AGENTS.md's terminal-sanitization
 * rule). Clipping the raw string by UTF-16 code units first could cut a surrogate pair in half and print a lone
 * surrogate; counting code points after sanitizing never splits a character.
 */
export function clipForDisplay(raw: string, max: number): string {
	return [...forDisplay(raw)].slice(0, max).join("");
}

// ── Hash formatting ──

function truncHash(hash: string, len = 8): string {
	if (hash.length <= len * 2 + 3) return hash;
	return `${hash.slice(0, len)}...${hash.slice(-len)}`;
}

// ── Provider detection ──

function detectProvider(model: string): string {
	if (model.startsWith("claude")) return "anthropic";
	if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3")) return "openai";
	if (model.startsWith("gemini")) return "google";
	if (model.startsWith("command")) return "cohere";
	if (model.startsWith("mistral") || model.startsWith("mixtral")) return "mistral";
	if (model.startsWith("grok")) return "xai";
	return "unknown";
}

// ── Status ──

/**
 * A governance denial writes a chain event carrying a `transferId`, so
 * `verifyTransaction` selects it by id like any other event. Without DENIED,
 * the renderer falls through to the `settled !== true` default and prints
 * PENDING for a call that was REFUSED and will never settle — a receipt
 * asserting the opposite of what the chain records.
 */
const DENIAL_KINDS = new Set(["policy_denied", "ledger_rejected"]);

/**
 * `anomaly_detected` is a DETECTION, not a terminal outcome — and this is the
 * distinction the first cut of this change got wrong.
 *
 * The governor appends it and only THEN calls `emitter.abort()`, which is
 * best-effort and may not exist on the provider's stream object. So at the moment
 * this event is written, three futures are still open: the abort wins and the
 * hold is voided; the abort is unavailable and the call settles normally; or the
 * terminal append itself fails. Verification can also run while the call is still
 * in flight.
 *
 * Rendering ABORTED from this event alone asserted the first of those three.
 * That replaced an honestly-uncertain label with a confidently-wrong one: for an
 * un-abortable stream it declared a call stopped while its hold was still pending
 * and could still post, and suppressed the spend lines while doing it. PENDING
 * was under-informative; ABORTED was false, on the artifact a third party is told
 * to trust instead of us.
 *
 * So there is deliberately NO ABORTED status here. No producer records that the
 * void won — `finalizeOnce("void")` leaves no event — so the evidence required to
 * claim a terminal abort does not exist on the chain. What this change does
 * instead is SURFACE the anomaly without asserting an outcome: the status stays
 * PENDING, and the reason is printed so an auditor sees that the breaker fired
 * and can go look. If an explicit abort-outcome event is added later, an ABORTED
 * arm becomes derivable — from terminal evidence rather than from a detection.
 *
 * The other half of the original problem is real and is fixed at the selection
 * layer in `index.ts`: when a terminal DOES exist for the transfer, it outranks
 * this event, so a call that settled renders SETTLED with its spend.
 */
const DETECTION_KINDS = new Set(["anomaly_detected"]);

/**
 * A hold given back with nothing charged and nothing failed: a client's release, a
 * TTL sweep, a shutdown. It carries no `settled` field, so without this arm it read
 * PENDING forever, for a hold that can never settle.
 */
export const RELEASE_KINDS = new Set(["hold_released"]);

/**
 * A settle for a hold the server no longer held: usage that was NOT charged. It carries no `settled`
 * field and no transferId (only its hash), so without this arm it read PENDING for a spend that is lost.
 */
export const UNRECOVERABLE_KINDS = new Set(["settlement_unrecoverable"]);

/** The status ONE record carries on its own; a transfer's verdict picks the record first (`verdict.ts`). */
export function eventStatus(event: TransactionEvent): TransferStatus {
	if (DENIAL_KINDS.has(event.kind)) return "DENIED";
	// `stream_partial_delivery` is a FAILURE TERMINAL (AGENTS.md): the hold was
	// voided and nothing settled. It is the record that proves a cutoff actually
	// took effect, so a call the breaker stopped resolves here rather than sitting
	// at PENDING forever. Its own `error` carries the reason, so the anomaly's
	// message is not lost by preferring it over the detection.
	// AMBIGUOUS, not SETTLED and not FAILED. The provider call succeeded and the
	// POST did not, so the money may or may not have moved — and the whole point
	// of this receipt is that it does not guess. Rendering it as either of the
	// confident answers would be the verifier picking a side it has no evidence
	// for.
	if (event.kind === "settlement_ambiguous") return "AMBIGUOUS";
	if (event.kind === "stream_partial_delivery") return "FAILED";
	if (event.kind === "llm_call_failed") return "FAILED";
	// An action's `<kind>_failed` (`governAction`'s catch) is a failure terminal too: the selection layer already
	// counted it as one (`firstTerminalOf`), but its status fell through to PENDING here.
	if (event.kind.endsWith("_failed")) return "FAILED";
	if (RELEASE_KINDS.has(event.kind)) return "RELEASED";
	if (UNRECOVERABLE_KINDS.has(event.kind)) return "UNRECOVERABLE";
	if (event.data.settled === true) return "SETTLED";
	return "PENDING";
}

// ── Metering rows ──

const ABSENT = "not in receipt";
const INVALID = "invalid";
/** A settled `llm_call` event keeps these keys (core: `govern.ts` auditData); an older or non-LLM receipt has none. */
const record = (v: unknown): Record<string, unknown> | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: undefined;
const count = (v: unknown): string | undefined =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
const rate = (v: unknown): string | undefined =>
	typeof v === "number" && Number.isFinite(v) && v >= 0 ? String(v) : undefined;
const token = (v: unknown, re: RegExp): string | undefined =>
	typeof v === "string" && re.test(v) ? v : undefined;

/** The `chargeFormula` of a record whose cost includes provider tool fees (core: `ledger/tool-fees.ts`). */
const TOOL_FEES_FORMULA = "exact-ceil-1+tool-fees";
/**
 * The formulas whose rule is printed: the two a cost with no fee was added up with (an absent field is the older one),
 * and the one with fees. Any other value is a formula this version does not know, and it prints no rule for it.
 */
const KNOWN_FORMULAS: ReadonlySet<unknown> = new Set([
	undefined,
	"float-ceil-0",
	"exact-ceil-1",
	TOOL_FEES_FORMULA,
]);
/** More fee entries than any record carries: a longer list prints as invalid, never row by row. */
const MAX_FEE_ROWS = 8;

/**
 * The rows of a record's `toolFees`: for a web search fee, the count, the usertoken rate per 1,000 searches and where
 * the count came from. Its term of the Spend is count x rate / 1000. Read like every other row: a missing member is
 * "not in receipt", a wrong-typed one "invalid", and the name of a tool this version does not know is never printed.
 */
function feeRows(d: Record<string, unknown>): Array<[string, string]> {
	const fees = d.toolFees;
	if (fees === undefined)
		return d.chargeFormula === TOOL_FEES_FORMULA ? [["Tool fees", ABSENT]] : [];
	if (!Array.isArray(fees) || fees.length === 0 || fees.length > MAX_FEE_ROWS) {
		return [["Tool fees", INVALID]];
	}
	const out: Array<[string, string]> = [];
	for (const entry of fees) {
		const fee = record(entry);
		if (fee === undefined) return [["Tool fees", INVALID]];
		if (fee.tool !== "web_search") {
			out.push(["Tool fee", "unknown tool"]);
			continue;
		}
		out.push(["Web searches", count(fee.count) ?? (fee.count === undefined ? ABSENT : INVALID)]);
		out.push([
			"Rate search /1k",
			rate(fee.ratePer1k) ?? (fee.ratePer1k === undefined ? ABSENT : INVALID),
		]);
		out.push([
			"Search count from",
			fee.source === undefined ? ABSENT : (token(fee.source, /^(provider|counted)$/) ?? INVALID),
		]);
	}
	return out;
}

/**
 * The token counts, the applied rates and the pricing table version a settled call carries, as label/value rows, so a
 * metered cost can be rebuilt by hand when the receipt carries them (a receipt with no usage record prints
 * "No token counts in this receipt" instead; a charge capped at its hold is lower): `Spend = max(1, ceil(sum(tokens x rate / 1000)))` over the input, output, cache-read
 * and cache-write terms (the 1-hour part of the write at its own rate, the rest at the write rate), and one more
 * term for each provider tool fee the receipt carries (`feeRows`).
 *
 * EVERY value is read from the event and from nowhere else. A field the receipt does not carry prints
 * "not in receipt", and nothing is recomputed or looked up in a live table: the receipt is a frozen format. A value
 * of the wrong type, or a string that is not a plain token, prints "invalid" and is never echoed (the event is written
 * by the party under audit and this reaches a terminal).
 */
function meterRows(data: object): Array<[string, string]> {
	const d = data as Record<string, unknown>;
	const out: Array<[string, string]> = [];
	const usage = record(d.usage);
	const w1h = record(d.cacheWrite1h);
	const rates = record(d.appliedRates);
	const tokens: Array<[string, unknown]> = [
		["Tokens in", usage?.inputTokens],
		["Tokens out", usage?.outputTokens],
		["Cache read", usage?.cacheReadTokens],
		["Cache write", usage?.cacheWriteTokens],
	];
	if (usage === undefined) out.push(["Tokens", d.usage === undefined ? ABSENT : INVALID]);
	else
		for (const [label, v] of tokens)
			out.push([label, count(v) ?? (v === undefined ? ABSENT : INVALID)]);
	if (w1h !== undefined) {
		out.push(["  of it 1 h", count(w1h.tokens) ?? (w1h.tokens === undefined ? ABSENT : INVALID)]);
	} else if (d.cacheWrite1h !== undefined) out.push(["  of it 1 h", INVALID]);
	const perK: Array<[string, unknown]> = [
		["Rate in /1k", rates?.inputPer1k],
		["Rate out /1k", rates?.outputPer1k],
		["Rate read /1k", rates?.cacheReadPer1k],
		["Rate write /1k", rates?.cacheWritePer1k],
	];
	if (rates === undefined)
		out.push(["Rates /1k UT", d.appliedRates === undefined ? ABSENT : INVALID]);
	else
		for (const [label, v] of perK)
			out.push([label, rate(v) ?? (v === undefined ? ABSENT : INVALID)]);
	if (w1h !== undefined)
		out.push([
			"Rate 1 h write /1k",
			rate(w1h.ratePer1k) ?? (w1h.ratePer1k === undefined ? ABSENT : INVALID),
		]);
	out.push(...feeRows(d));
	out.push([
		"Pricing table",
		d.pricingTableVersion === undefined
			? ABSENT
			: (token(d.pricingTableVersion, /^[0-9A-Za-z._-]{1,24}$/) ?? INVALID),
	]);
	out.push([
		"Usage source",
		d.usageSource === undefined ? ABSENT : (token(d.usageSource, /^[a-z_]{1,16}$/) ?? INVALID),
	]);
	return out;
}

// ── Receipt renderer ──

export function renderReceipt(data: ReceiptData): string {
	const { event, chainLength, merkleRoot, merkleVerified, chainVerified, verifiedAt } = data;
	const status = eventStatus(event);
	// `detectProvider` matches on the RAW value — scrubbing first would let a
	// leading control character hide a real provider prefix and mislabel the
	// row. Only the rendered copy is scrubbed.
	const model = event.data.model ?? "unknown";
	const provider = detectProvider(model);
	const cost = event.data.cost;
	// The status's own predicate (`eventStatus`), so every failure it names renders as one: an action's
	// `<kind>_failed` printed FAILED with no reason block when this listed kinds of its own.
	const isFailed = status === "FAILED" || status === "AMBIGUOUS";
	// A denial spent nothing, so it renders no spend lines — but its `error` is
	// the whole point of the receipt and must still be shown.
	const isDenied = DENIAL_KINDS.has(event.kind);
	// A detection carries no cost of its own, and asserting nothing about the
	// outcome means asserting nothing about the spend either. Its reason arrives
	// as `message` rather than `error` — the field the anomaly producer writes
	// (`govern.ts:2077`) — so the reason block reads both.
	const isDetection = DETECTION_KINDS.has(event.kind);
	// The terminal's OWN error stays the reason. A carried detection is rendered
	// SEPARATELY rather than replacing it, because the anomaly is not always the
	// cause: when the emitter has no `abort()` the cutoff never took effect, so a
	// later unrelated failure would have been captioned with the detector's
	// message and read as anomaly-caused. Correlation is not causation, and a
	// receipt that names the wrong cause is worse than one that names none.
	const isReleased = RELEASE_KINDS.has(event.kind);
	const isUnrecoverable = UNRECOVERABLE_KINDS.has(event.kind);
	const reason =
		event.data.error ??
		(isDetection
			? event.data.message
			: isReleased || isUnrecoverable
				? event.data.reason
				: undefined);
	const allVerified = chainVerified && merkleVerified;

	const lines: string[] = [];

	// ── Header ──
	lines.push(top());
	lines.push(blank());
	lines.push(row(center(PRODUCT_NAME)));
	lines.push(row(center("usertrust.ai")));
	lines.push(blank());

	// ── Transaction details ──
	lines.push(row(pad("  TRANSACTION RECEIPT")));
	lines.push(divider());
	if (event.data.transferId === undefined && event.data.transferIdHash !== undefined) {
		// Only the hash was recorded: show its start, labelled, never a made-up id.
		const h = forDisplay(event.data.transferIdHash);
		lines.push(row(`${dotted("  TX (sha256)", `${h.slice(0, 20)}...`, WIDTH - 1)} `));
	} else {
		lines.push(row(`${dotted("  TX", forDisplay(event.data.transferId ?? "(none)"), WIDTH - 1)} `));
	}
	lines.push(
		row(`${dotted("  Date", forDisplay(formatUtc(new Date(event.timestamp))), WIDTH - 1)} `),
	);
	lines.push(row(`${dotted("  Model", forDisplay(model), WIDTH - 1)} `));
	lines.push(row(`${dotted("  Provider", provider, WIDTH - 1)} `));

	// THIS transaction's cost: the receipt is for one transaction.
	if (!isFailed && !isDenied && !isDetection && cost !== undefined) {
		lines.push(row(`${dotted("  Spend", `${cost} UT`, WIDTH - 1)} `));
		lines.push(row(`${dotted("  Conversion", formatUsd(cost), WIDTH - 1)} `));
		// The metering the Spend came from, ONLY as the receipt carries it (see `meterRows`).
		for (const [label, value] of meterRows(event.data)) {
			lines.push(row(`${dotted(`  ${label}`, value, WIDTH - 1)} `));
		}
		// The rule describes a charge priced from counts. A receipt with no `usage` (an estimate-priced settle, or an
		// older record) was not shown to be priced that way, so it gets no rule to check against.
		// A formula this version does not know gets no rule either: its Spend may hold terms these rows do not show.
		const formula = (event.data as Record<string, unknown>).chargeFormula;
		if (!KNOWN_FORMULAS.has(formula)) {
			lines.push(row(pad("  Formula not known to this version: Spend")));
			lines.push(row(pad("  cannot be rebuilt from these fields.")));
		} else if (record((event.data as Record<string, unknown>).usage) !== undefined) {
			lines.push(row(pad("  Spend = ceil(sum(n x rate / 1000)), min 1")));
			if (formula === TOOL_FEES_FORMULA) {
				lines.push(row(pad("  Web searches are one term of that sum.")));
			}
		} else {
			lines.push(row(pad("  No token counts in this receipt: Spend")));
			lines.push(row(pad("  cannot be rebuilt from counts.")));
		}
	}

	lines.push(row(`${dotted("  Status", status, WIDTH - 1)} `));

	const voidError =
		isReleased || event.kind === "llm_call_failed" ? event.data.voidError : undefined;
	if (
		(isFailed || isDenied || isDetection || isReleased || isUnrecoverable) &&
		(reason || voidError)
	) {
		lines.push(blank());
	}
	if ((isFailed || isDenied || isDetection || isReleased || isUnrecoverable) && reason) {
		// The label describes THIS EVENT, and nothing else. `isDetection` alone —
		// deliberately not `|| detectionReason !== undefined`, which labelled a
		// TERMINAL's error "Anomaly:" whenever a detection happened to correlate,
		// so "Request was aborted" or an unrelated provider failure was presented
		// as the detector's observation while the real detector message printed
		// separately below. The correlated detection has its own line; it does not
		// get to rename someone else's error.
		const errPrefix = isDetection
			? "  Anomaly: "
			: isReleased || isUnrecoverable
				? "  Reason: "
				: "  Error: ";
		const indent = " ".repeat(errPrefix.length);
		const maxW = WIDTH - indent.length - 2;
		const wrapped = wordWrap(forDisplay(reason), maxW);
		for (let i = 0; i < wrapped.length; i++) {
			const prefix = i === 0 ? errPrefix : indent;
			lines.push(row(pad(`${prefix}${wrapped[i] as string}`)));
		}
	}
	// A release or abort whose ledger void failed: its fixed code is the evidence that the
	// funds may stay held until the ledger's own timeout. Chain data, scrubbed like the reason.
	if (voidError) {
		const prefix = "  Void error: ";
		const wrapped = wordWrap(forDisplay(voidError), WIDTH - prefix.length - 2);
		for (let i = 0; i < wrapped.length; i++) {
			const lead = i === 0 ? prefix : " ".repeat(prefix.length);
			lines.push(row(pad(`${lead}${wrapped[i] as string}`)));
		}
	}

	// A correlated detection, stated as an OBSERVATION about the transfer rather
	// than as the terminal's cause. It appears whatever the terminal turned out to
	// be — including a SETTLED one, where the previous precedence dropped it
	// entirely and the receipt showed no sign the breaker had fired at all.
	if (data.detectionReason !== undefined) {
		lines.push(blank());
		const prefix = "  Anomaly flagged: ";
		const indent = " ".repeat(prefix.length);
		const maxW = WIDTH - indent.length - 2;
		const wrapped = wordWrap(forDisplay(data.detectionReason), maxW);
		for (let i = 0; i < wrapped.length; i++) {
			lines.push(row(pad(`${i === 0 ? prefix : indent}${wrapped[i] as string}`)));
		}
	}

	lines.push(blank());

	// ── Chain verification ──
	lines.push(row(pad("  CHAIN VERIFICATION")));
	lines.push(divider());
	const outside = data.outsideCheckedChain === true;
	// `Event N of M` claims place N in a chain of M. That holds only when the chain checked out, because
	// then its sequences run 1..M. On a vault that fails, M counts the events the walk checked and N is the
	// sequence the record carries, so they can disagree (`Event 5 of 4` after a deleted start). There the
	// Position row names only the sequence, and the count gets its own row: both in one row ran past the
	// row's 34 columns from about a thousand events and were cut mid-word.
	const failed = !outside && !chainVerified;
	const position = outside
		? "outside the checked chain"
		: chainVerified
			? `Event ${event.sequence ?? "?"} of ${chainLength}`
			: event.sequence === undefined
				? "no sequence"
				: `sequence ${event.sequence}`;
	lines.push(row(`${dotted("  Position", position, WIDTH - 1)} `));
	if (failed) {
		lines.push(row(`${dotted("  Events checked", String(chainLength), WIDTH - 1)} `));
	}
	if (outside) {
		lines.push(row(pad("  It has no sequence, so it has no leaf.")));
		lines.push(row(pad("  Its status is what the record says, not a checked fact.")));
	}
	lines.push(row(`${dotted("  Hash", forDisplay(truncHash(event.hash)), WIDTH - 1)} `));
	lines.push(row(`${dotted("  Prev", forDisplay(truncHash(event.previousHash)), WIDTH - 1)} `));

	// AC-5.3: without an external anchor the truthful claim is chain
	// consistency, not inclusion — the old unconditional "INCLUSION VERIFIED"
	// came from a self-referential proof and is retired.
	const merkleStatus =
		data.merkleLabel ?? (merkleVerified ? "CHAIN CONSISTENT (UNANCHORED)" : "INCLUSION FAILED");
	lines.push(row(`${dotted("  Merkle", merkleStatus, WIDTH - 1)} `));

	lines.push(blank());

	// ── Verdict ──
	// "VERIFIED" is for an explicit, anchored pass only: the Merkle row says INCLUSION VERIFIED, which the verifier
	// reaches only against a pinned key. A chain that is merely consistent with itself (UNANCHORED, or an event
	// after the latest anchor) is intact, not verified, and the box says so on the line a reader takes as the verdict.
	if (allVerified) {
		lines.push(
			row(center(merkleStatus.startsWith("INCLUSION VERIFIED") ? "* VERIFIED *" : CHAIN_INTACT)),
		);
	} else {
		const reasons: string[] = [];
		if (!chainVerified) reasons.push("chain");
		if (!merkleVerified) reasons.push("merkle");
		lines.push(row(center(`FAILED (${reasons.join(", ")})`)));
	}

	lines.push(blank());

	// ── Footer ──
	lines.push(divider());
	lines.push(row(`${dotted("  Root", truncHash(merkleRoot), WIDTH - 1)} `));
	lines.push(row(`${dotted("  Checked", formatUtc(verifiedAt), WIDTH - 1)} `));
	lines.push(blank());
	lines.push(bottom());

	return lines.join("\n");
}

// ── Not-found renderer ──

/**
 * `readingComplete` is true only when the whole audit chain was read without error. Then the box
 * says the transfer does not exist; otherwise it says only that none was FOUND in what could be
 * read, because a missing segment or an unreadable directory may hold the very records asked for.
 */
export function renderNotFound(txId: string, readingComplete = true): string {
	const lines: string[] = [];
	lines.push(top());
	lines.push(blank());
	lines.push(row(center(PRODUCT_NAME)));
	lines.push(row(center("usertrust.ai")));
	lines.push(blank());
	lines.push(divider());
	lines.push(blank());
	lines.push(row(center("Transaction not found")));
	lines.push(blank());
	// argv, echoed back at the operator who typed it — and an agent may be the
	// one typing. Sanitize first, clip second: `pad` truncating at WIDTH is not
	// a defense, since an erase-line sequence is four characters.
	lines.push(row(pad(`  TX: ${forDisplay(txId)}`)));
	lines.push(blank());
	if (readingComplete) {
		lines.push(row(pad("  No event with this transferId exists")));
		lines.push(row(pad("  in the audit chain.")));
	} else {
		lines.push(row(pad("  No event with this transferId was found")));
		lines.push(row(pad("  in the records that could be read.")));
		lines.push(row(pad("  The audit chain is incomplete or failed")));
		lines.push(row(pad("  verification; see the errors below.")));
	}
	lines.push(blank());
	lines.push(divider());
	lines.push(blank());
	lines.push(bottom());
	return lines.join("\n");
}
