// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * What the SPA shows for a summary or a row, decided here, where it is unit-tested, rather than inline in a
 * component. Each function exists because the dashboard once stated something the data did not support.
 */

import type { SummaryPayload } from "./api.js";
import { formatUsd, formatUt } from "./format.js";
import type { LedgerRow } from "./rows.js";

export type ChainStatus = "empty" | "verified" | "broken" | "unsealed";

/**
 * A failure always wins: `empty` never quiets one. Before this state existed, a project with no vault yet showed a red
 * CHAIN INTEGRITY FAILURE, and an empty audit directory showed "verified".
 * `unsealed`: the last record is on the chain and the vault's own head anchor does not name it yet. It is neither
 * verified nor broken, and only while nothing else is wrong.
 */
export function chainStatus(
	chain: SummaryPayload["chain"] & { unsealedTail?: { sequence: number } | undefined },
): ChainStatus {
	if (!chain.valid) {
		return chain.unsealedTail !== undefined &&
			chain.errors.length === 0 &&
			chain.breakIndex === null
			? "unsealed"
			: "broken";
	}
	return chain.empty ? "empty" : "verified";
}

/** The line for an `unsealed` chain, under a pill with no tone. The server reads the vault again on its own while it lasts. */
export const UNSEALED_NOTE = "the last record isn't sealed yet, checking again";

/**
 * When the integrity verdict was last derived from a full read of the vault, in the reader's local time. Between full
 * reads the dashboard extends the verdict append by append, and a rewrite in place that no check sees is caught at the
 * next full read, so the verdict says how old its last full read is. `local` formats the instant (the browser's own
 * locale and time zone by default; a test passes a fixed one).
 */
export function verifiedAsOf(
	verifiedAt: SummaryPayload["verifiedAt"],
	local: (d: Date) => string = (d) => d.toLocaleString(),
): string {
	if (verifiedAt === null) return "not yet read in full";
	const t = Date.parse(verifiedAt);
	// "checked", never "verified": a full read re-checks the hash links, which is not an anchored check.
	return Number.isNaN(t)
		? `links checked as of ${verifiedAt}`
		: `links checked as of ${local(new Date(t))}`;
}

/**
 * The summary's integrity pill says "chained" when every hash link is intact, never "verified": the dashboard re-runs
 * the chain's self-consistency check, which a log cut short and rewritten to match also passes. Its hover text says
 * what the word covers.
 */
export const CHAINED_TITLE =
	"Every hash link in the vault is intact. This is not an anchored check.";

/**
 * The same pill at a past position: it speaks for the records up to that point only, not for the vault as it stands
 * now.
 */
export const CHAINED_PAST_TITLE =
	"Every hash link up to this point is intact: hash links only, not an anchor.";

/** Under the "chained" pill when the vault has no anchor file: the links are all there is. */
export const NOT_ANCHORED_NOTE = "hash links only · not anchored";

/**
 * The anchor file's presence is all the dashboard knows about anchors: the server has no operator-pinned genesis, so
 * it cannot verify them. The cell says that, and how to verify, instead of a bare "absent".
 */
/**
 * How to verify the chain against anchors. Without `--pubkey` the CLI cannot verify anchors at all (it reports them
 * unverifiable), and the key must be pinned outside the vault: anchor trust never comes from the vault under audit.
 */
export const ANCHOR_VERIFY_COMMAND = "usertrust verify --anchors <file> --pubkey <genesis.pem>";

/**
 * The first sentence of the anchor explainer, the same for both states: anchoring is optional, and a missing file is
 * not a fault. It has no backticks, because the popover renders only the verify command as code.
 */
export const ANCHOR_LEAD =
	"Anchoring is optional: it adds signed checkpoints of this log, and usertrust anchor init sets it up in this project.";

export function anchorView(anchorFile: SummaryPayload["anchorFile"]): {
	label: "present" | "not set up";
	explainer: string;
} {
	return {
		label: anchorFile === "present" ? "present" : "not set up",
		explainer: `${ANCHOR_LEAD} An anchor file mirrors chain checkpoints outside this vault's log. This dashboard only checks whether the file exists; it does not verify anchors. To check the chain against anchors, run ${ANCHOR_VERIFY_COMMAND} in the project directory, where <genesis.pem> is the anchoring public key you pinned outside this vault, never one read from it.`,
	};
}

/** A row's cost, or null when it has none: an absent cost is unknown, never shown as 0. */
export function costView(row: LedgerRow): { ut: string; usd: string; estimated: boolean } | null {
	if (row.costUt === undefined) return null;
	return {
		ut: formatUt(row.costUt),
		usd: formatUsd(row.costUt),
		// The usage behind the cost is an estimate: it says so, and claims no cause (see usageView).
		estimated: row.usageSource === "estimated",
	};
}

/**
 * Where a cost's usage came from, in words that claim no cause for an estimate: usage is estimated when the provider
 * reported none, when a reported count is refused as implausible (it exceeds the plausibility ceiling), or when the
 * caller supplied the estimate itself, and the record does not say which.
 */
export function usageView(row: LedgerRow): { text: string; tone: "info" | "ink" | "na" } {
	if (row.usageSource === "estimated") return { text: "estimated", tone: "info" };
	if (row.usageSource === "provider") return { text: "provider-reported", tone: "ink" };
	return { text: "source not recorded", tone: "na" };
}

/** What the row's `est.` mark says on hover: the cost rests on an estimate, with no cause claimed. */
export const ESTIMATED_TITLE = "This cost rests on estimated usage";

/**
 * A row's transfer. A row with none (a denial written before any hold, an ungoverned call) has nothing to verify,
 * and says so: the table printed its EVENT id under "Tx", in the same style, where it read as a transfer id.
 */
export function transferView(row: LedgerRow): { kind: "transfer"; id: string } | { kind: "none" } {
	return row.transferId === undefined ? { kind: "none" } : { kind: "transfer", id: row.transferId };
}

export type LoadPhase = "loading" | "loaded" | "failed";
export type ListState =
	| "loading"
	| "failed"
	| "first-run"
	| "no-rows"
	| "before-window"
	| "reloading"
	| "filtered-out"
	| "rows";

/**
 * What the ledger list shows. Rows start empty while the first snapshot is in flight, and the list printed "no
 * matching transactions — clear filters" for that, for an empty vault, and for filters that hide every row alike.
 * A vault with no rows is a first run only when its chain is empty: a deleted log has no rows either.
 * `reloading`: a past view waiting for the records of its answer's own vault. They exist and are on their way, so no
 * empty state is true then: it comes first.
 * `beforeWindow`: a past position before the first row held. No row is shown because the list starts later, not
 * because anything is wrong, whatever the chain says.
 */
export function listState(input: {
	phase: LoadPhase;
	chain: ChainStatus | null;
	total: number;
	shown: number;
	beforeWindow?: boolean;
	reloading?: boolean;
}): ListState {
	if (input.reloading === true) return "reloading";
	if (input.total === 0) {
		if (input.phase === "failed") return "failed";
		if (input.phase === "loading" || input.chain === null) return "loading";
		if (input.beforeWindow === true) return "before-window";
		return input.chain === "empty" ? "first-run" : "no-rows";
	}
	return input.shown === 0 ? "filtered-out" : "rows";
}

/**
 * The server keeps the newest `rowCount` events only. The header's Spend and Chain cover the whole vault; the list,
 * the filters, Trends and Export cover the window. Said once, in words, where it limits what is shown.
 */
export function windowNotice(
	summary: Pick<SummaryPayload, "truncated" | "rowCount" | "chain">,
): string | null {
	if (!summary.truncated) return null;
	return `Showing the newest ${summary.rowCount.toLocaleString()} of ${summary.chain.events.toLocaleString()} events. Filters, Trends and Export cover these only.`;
}
