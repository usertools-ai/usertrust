// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { useContext, useEffect, useRef, useState } from "react";
import type { SummaryPayload } from "../shared/api.js";
import type { AtChain } from "../shared/asof.js";
import { chainStatus, costView, transferView, usageView } from "../shared/display.js";
import { formatUtc, UT_KEY } from "../shared/format.js";
import { popoverOwnsEscape } from "../shared/row-nav.js";
import { JOB_TYPE_CAVEAT, type LedgerRow, statusOf } from "../shared/rows.js";
import { statusWord, UNRESOLVED_TIP } from "../shared/status-word.js";
import {
	type Held,
	heldFor,
	UNSEALED_REASON,
	type VerifyOutcome,
	verifyOutcome,
} from "../shared/verify-view.js";
import { STATUS_TONE } from "./audit-table.js";
import { DeskDataContext } from "./desk/desk-state.js";
import { ChargeTable } from "./windows/ledger/charge-table.js";

/** The badge tone as a pill tone: the pill colours only the loud states. */
function pillTone(tone: string | undefined): string | undefined {
	return tone === "stakes" || tone === "info" || tone === "alert" ? tone : undefined;
}

/**
 * Whether `row` is the record the vault's head anchor does not name yet. The records before it are not: the anchor
 * names the one just before it, and each hash commits to every record earlier still.
 */
function isUnsealed(row: LedgerRow, summary: SummaryPayload | null): boolean {
	if (summary === null || chainStatus(summary.chain) !== "unsealed") return false;
	const { unsealedTail }: AtChain = summary.chain;
	// `sequence` counts from 1 and `pos` from 0.
	return unsealedTail !== undefined && row.pos >= unsealedTail.sequence - 1;
}

function CopyHash(props: { hash: string }): React.JSX.Element {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			title="copy to clipboard"
			className="ut-copy"
			onClick={() => {
				navigator.clipboard.writeText(props.hash).catch(() => {});
				setCopied(true);
				setTimeout(() => setCopied(false), 1200);
			}}
		>
			{props.hash}
			{copied && <span className="done">copied</span>}
		</button>
	);
}

/**
 * The verdict of an explicit check. Green `verified` only for a pass whose receipt is anchored; a pass without an
 * anchor is `consistent, unanchored`, in the neutral colour of a routine state, because the chain agreeing with itself
 * is what a log cut short and rewritten to match also does.
 */
function Verdict(props: { outcome: VerifyOutcome }): React.JSX.Element {
	const { outcome } = props;
	switch (outcome.kind) {
		case "verified":
			return (
				<div className="ut-verdict">
					<span className="ut-pill" data-tone="approve">
						<i />
						verified
					</span>
					<span className="ut-why">Checked against an anchor recorded outside this vault.</span>
				</div>
			);
		case "consistent-unanchored":
			return (
				<div className="ut-verdict">
					<span className="ut-pill">
						<i />
						consistent, unanchored
					</span>
					<span className="ut-why">
						The chain agrees with itself up to this record. With no anchor to check it against, a
						log cut short and rewritten to match would read the same.
					</span>
				</div>
			);
		case "failed":
			return (
				<div className="ut-verdict">
					<span className="ut-pill" data-tone="stakes">
						<i />
						failed
					</span>
					{outcome.reason !== undefined && <span className="ut-why red">{outcome.reason}</span>}
				</div>
			);
		case "not-found":
			return (
				<div className="ut-verdict">
					<span className="ut-pill" data-tone="info">
						<i />
						not found
					</span>
					<span className="ut-why">
						This transaction is in none of the vault's audit segments (events.jsonl and any rotated
						segment), the records the verifier reads. Not finding it is not a failed check.
						{outcome.reason !== undefined && ` ${outcome.reason}.`}
					</span>
				</div>
			);
		case "request-failed":
			return (
				<div className="ut-verdict">
					<span className="ut-pill" data-tone="info">
						<i />
						not checked
					</span>
					<span className="ut-why info">
						{outcome.reason === UNSEALED_REASON
							? `No verdict: ${outcome.reason}`
							: `The verification request failed: ${outcome.reason}`}
					</span>
				</div>
			);
	}
}

/**
 * A check's result: the verdict first, then the receipt it rests on, so the verdict is read before the receipt. The
 * live region is there before any result (`outcome` null), so the verdict is announced when it lands.
 */
export function VerifyResult(props: {
	outcome: VerifyOutcome | null;
	verdictRef?: React.Ref<HTMLDivElement>;
}): React.JSX.Element {
	const { outcome } = props;
	const lines =
		outcome === null || outcome.kind === "request-failed" ? [] : outcome.receipt.split("\n");
	return (
		<>
			<div aria-live="polite" ref={props.verdictRef}>
				{outcome !== null && <Verdict outcome={outcome} />}
			</div>
			{lines.length > 0 && (
				<pre className="ut-receipt">
					{lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: receipt lines are static per response and never reorder
						<span key={i} className="ut-receipt-line" style={{ animationDelay: `${i * 26}ms` }}>
							{`${line}\n`}
						</span>
					))}
				</pre>
			)}
		</>
	);
}

/**
 * The selected row. Docked beside the list on a wide screen (a region, the list stays usable); otherwise a modal
 * drawer, a bottom sheet on a phone, that takes focus and returns it to the row on close.
 */
export function RowPanel(props: {
	row: LedgerRow;
	docked: boolean;
	/** `returnFocus`: focus was in the inspector (or nowhere), so it goes back to the row the inspector showed. */
	onClose(returnFocus: boolean): void;
	/**
	 * Set (to a number that changes on each request) when the row was opened with the keyboard: a docked inspector then
	 * takes focus on its heading. Unset for a click, which leaves focus where it is.
	 */
	focusNonce?: number | undefined;
	/** Called once the heading has taken focus for a request, so the request is cleared and a later remount (another
	 * view and back) does not replay it and take focus from wherever the reader is. */
	onFocusHandled?: () => void;
	/**
	 * Set while the row comes from a held view (the moment after a new position lands): the header already shows
	 * another position, so the panel is dimmed and busy, and the status, which depends on the position, is not shown
	 * as that position's: it reads "updating…" until the view catches up.
	 */
	held?: boolean;
	/**
	 * Set while the header shows a past position. The explicit check always runs on the vault as it is now, so a past
	 * view labels it as running today; its verdict text is unchanged.
	 */
	past: boolean;
	/**
	 * The panel floats over the Ledger window, in the controls' glass and with no scrim. It behaves as the docked one
	 * (a region, no focus trap) and adds a line saying where the record stands on the chain.
	 */
	inWindow?: boolean;
	/** Lines and controls the window puts under the status: `extra` first, then `actions`. */
	extra?: React.ReactNode;
	actions?: React.ReactNode;
	/** Up (`-1`) and Down (`1`) step through the records while focus is in the Ledger window, outside its list. */
	onStep?(dir: -1 | 1): void;
}): React.JSX.Element {
	const { row, onClose, focusNonce, onFocusHandled, past, onStep } = props;
	const inWindow = props.inWindow === true;
	const docked = props.docked || inWindow;
	const held = props.held === true;
	// A verify response is held for the row VERSION it was requested for (the row object: a status correction replaces
	// it) and shown only while the row is still that version. Clearing the panel when the status changed ran BEFORE an
	// in-flight response landed, so the earlier status's receipt was then shown beside the corrected status.
	const [verify, setVerify] = useState<Held<LedgerRow, VerifyOutcome | "loading"> | null>(null);
	const shown = heldFor(verify, row);
	const closeRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const verdictRef = useRef<HTMLDivElement>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);

	// Enter or Space on a row opens it here: focus goes to the heading (a tabindex of -1: reachable by script, not a tab
	// stop), so the next Tab lands on the inspector's own controls, not 20 rows away.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once per request (the nonce), not when docking changes
	useEffect(() => {
		if (!docked || focusNonce === undefined) return;
		headingRef.current?.focus();
		onFocusHandled?.();
	}, [focusNonce]);

	// A modal panel takes focus, and returns it to the invoking row on close. A docked one leaves it on the row.
	useEffect(() => {
		if (docked) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		closeRef.current?.focus();
		return () => {
			if (opener?.isConnected) opener.focus();
		};
	}, [docked]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if ((e.key === "ArrowUp" || e.key === "ArrowDown") && onStep !== undefined) {
				// Leave the browser's and the system's chords alone (Cmd+Up, Alt+Down), and a selection's Shift+arrow.
				if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
				// Only from inside the Ledger window: an arrow anywhere else keeps its own meaning. The list, a field and a
				// menu keep theirs too (the list's arrows move its active row and open nothing).
				const target = e.target instanceof Element ? e.target : null;
				if (target === null || target.closest('[data-win="ledger"]') === null) return;
				if (target.closest("input, textarea, select, [role='listbox'], [role='menu']") !== null) {
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				onStep(e.key === "ArrowUp" ? -1 : 1);
				return;
			}
			if (e.key === "Escape") {
				// An open popover (a filter's choices, an explainer) owns this Escape: it closes, the inspector stays.
				if (popoverOwnsEscape(document)) return;
				const active = document.activeElement;
				const inside =
					active === null ||
					active === document.body ||
					panelRef.current?.contains(active) === true;
				// This Escape is handled here: marked, so a listener later in the same keypress (the desk's Escape peel, in the
				// bubble phase, after the page has re-rendered with the panel closed) does not take a second layer with it.
				e.preventDefault();
				// A modal panel returns focus on its own (below); a docked one hands it back to its row. Focus in the search box
				// or elsewhere stays there: closing must not take it.
				onClose(docked && inside);
				return;
			}
			// aria-modal promises modality: keep Tab cycling inside the panel.
			if (!docked && e.key === "Tab" && panelRef.current) {
				const focusables = panelRef.current.querySelectorAll<HTMLElement>(
					"button, [href], input, [tabindex]:not([tabindex='-1'])",
				);
				if (focusables.length === 0) return;
				const first = focusables[0] as HTMLElement;
				const last = focusables[focusables.length - 1] as HTMLElement;
				const active = document.activeElement;
				if (e.shiftKey && (active === first || !panelRef.current.contains(active))) {
					e.preventDefault();
					last.focus();
				} else if (!e.shiftKey && (active === last || !panelRef.current.contains(active))) {
					e.preventDefault();
					first.focus();
				}
			}
		};
		// Capture: this sees Escape before a popover's own listener closes it, whichever of them was registered first.
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [onClose, docked, onStep]);

	const runVerify = async (): Promise<void> => {
		const forRow = row;
		if (forRow.transferId === undefined) return;
		setVerify({ row: forRow, value: "loading" });
		let outcome: VerifyOutcome;
		try {
			const res = await fetch(`/api/verify/${encodeURIComponent(forRow.transferId)}`);
			// A 500 (an audit segment that cannot be read) carries `{ error }`, not a receipt, and a proxy's page is not JSON:
			// verifyOutcome makes either a failed request ("not checked"), never a receipt read off the wrong body.
			const body: unknown = await res.json().catch(() => null);
			outcome = verifyOutcome(res.status, body);
		} catch (err) {
			outcome = {
				kind: "request-failed",
				reason: err instanceof Error ? err.message : String(err),
			};
		}
		// Kept for the version it was requested for; a newer request (a newer version) is never overwritten.
		setVerify((held) => (held?.row === forRow ? { row: forRow, value: outcome } : held));
	};

	const summary = useContext(DeskDataContext)?.summary ?? null;
	// A record after a break stays red, whatever the summary says.
	const unsealed = row.integrity === "verified" && isUnsealed(row, summary);
	const status = statusOf(row);
	const cost = costView(row);
	const usage = usageView(row);
	const tx = transferView(row);
	const result = shown !== null && shown !== "loading" ? shown : null;

	// The verdict lands below the button, often below the panel's fold, with the receipt under it: bring the verdict
	// to the top of the view, the receipt following.
	useEffect(() => {
		if (result === null) return;
		const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		verdictRef.current?.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
	}, [result]);

	const body = (
		<div className="ut-insp-in">
			<div className="ut-dhead">
				<div>
					<h2 ref={headingRef} tabIndex={-1}>
						{row.model ?? row.kind}
					</h2>
					<div className="ut-dkind">
						{row.kind} · seq {row.seq ?? "?"} · {formatUtc(row.ts)}
					</div>
				</div>
				<button
					ref={closeRef}
					type="button"
					className="ut-x"
					onClick={() => onClose(true)}
					aria-label="close the inspector"
				>
					✕
				</button>
			</div>
			<div className="ut-pills">
				{held ? (
					<span className="ut-pill">
						<i />
						updating…
					</span>
				) : (
					<span
						className="ut-pill"
						data-tone={pillTone(STATUS_TONE[status])}
						title={status === "ambiguous" ? UNRESOLVED_TIP : undefined}
					>
						<i />
						{statusWord(status)}
					</span>
				)}
				{unsealed ? (
					<span className="ut-pill">
						<i />
						not sealed yet
					</span>
				) : row.integrity === "verified" ? (
					<span
						className="ut-pill"
						data-tone="approve"
						title="every hash link up to this record is intact"
					>
						<i />
						chained up to here
					</span>
				) : (
					<span className="ut-pill" data-tone="stakes">
						<i />
						after break
					</span>
				)}
			</div>
			{/* Not `ut-chainnote`: that line is green or red. */}
			{unsealed && <p className="ut-why">This record isn't sealed yet, checking again</p>}
			{inWindow && !unsealed && (
				// From the record's own chain verdict at its position (the server's), never asserted here.
				<p className="ut-chainnote" data-ok={row.integrity === "verified"}>
					{row.integrity === "verified"
						? "Tamper-evident chain intact through this record"
						: "This record comes after a break in the chain"}
				</p>
			)}
			{props.extra}
			{props.actions}
			<section className="ut-sec">
				<div className="ut-lbl">Call</div>
				<dl className="ut-dl">
					<dt>Time</dt>
					<dd className="m">{row.ts}</dd>
					<dt>Actor</dt>
					<dd className="m">{row.actor}</dd>
					{row.model !== undefined && (
						<>
							<dt>Model</dt>
							<dd>
								{row.model} <span className="ut-sub mono">{row.provider}</span>
							</dd>
						</>
					)}
					<dt>Kind</dt>
					<dd className="m">{row.kind}</dd>
					{row.source !== undefined && (
						<>
							<dt>Source</dt>
							<dd>{row.source}</dd>
						</>
					)}
					{row.job !== undefined && (
						<>
							<dt>Job</dt>
							<dd className="m">{row.job}</dd>
						</>
					)}
					{row.jobType !== undefined && (
						<>
							<dt>Job type</dt>
							<dd>
								{row.jobType}{" "}
								<span className="ut-sub mono">
									({JOB_TYPE_CAVEAT}
									{row.typeSource !== undefined && `; declared by ${row.typeSource}`})
								</span>
							</dd>
						</>
					)}
					{row.error !== undefined && (
						<>
							<dt>Error</dt>
							<dd className="red">{row.error}</dd>
						</>
					)}
				</dl>
			</section>
			<section className="ut-sec">
				<div className="ut-lbl">Cost</div>
				{cost === null ? (
					<div className="ut-rcpt">
						<span>Cost</span>
						<span className="dots" />
						<span className="v na">not recorded</span>
					</div>
				) : (
					<>
						<div className="ut-rcpt">
							<span>Dollars</span>
							<span className="dots" />
							<span className="v">{cost.usd}</span>
						</div>
						<div className="ut-rcpt">
							<span>Usertokens</span>
							<span className="dots" />
							<span className="v">{cost.ut}</span>
						</div>
						<div className="ut-key">{UT_KEY}</div>
						<div className="ut-rcpt">
							<span>Usage</span>
							<span className="dots" />
							<span className={`v${usage.tone === "ink" ? "" : ` ${usage.tone}`}`}>
								{usage.text}
							</span>
						</div>
						<ChargeTable row={row} />
					</>
				)}
			</section>
			<section className="ut-sec">
				<div className="ut-lbl">Chain</div>
				<dl className="ut-dl">
					<dt>Transfer</dt>
					{tx.kind === "transfer" ? <dd className="m">{tx.id}</dd> : <dd className="na">none</dd>}
					<dt>Event id</dt>
					<dd className="m">{row.id}</dd>
					<dt>Hash</dt>
					<dd>
						<CopyHash hash={row.hash} />
					</dd>
					<dt>Previous</dt>
					<dd>
						<CopyHash hash={row.previousHash} />
					</dd>
				</dl>
			</section>
			<section className="ut-sec">
				<div className="ut-lbl">{`${past ? "today: " : ""}Explicit check`}</div>
				{tx.kind === "transfer" ? (
					<>
						<span className="ut-why">
							{past ? "Runs on the vault as it is now, not as it was at this position. " : ""}
							Runs the usertrust-verify check for this transfer and prints its receipt.
						</span>
						<button
							type="button"
							className="ut-verify"
							onClick={runVerify}
							disabled={shown === "loading"}
							aria-busy={shown === "loading"}
						>
							{shown === "loading" ? "verifying…" : "verify this transaction"}
						</button>
					</>
				) : (
					<span className="ut-why">No transfer id: there is no transaction to verify.</span>
				)}
				<VerifyResult outcome={result} verdictRef={verdictRef} />
			</section>
		</div>
	);

	if (docked)
		return (
			<aside
				ref={panelRef}
				className={inWindow ? "ut-lg-peek ut-glass" : "ut-insp"}
				aria-label={`transaction ${row.kind} seq ${row.seq ?? "?"}`}
				data-held={held}
				aria-busy={held}
			>
				{body}
			</aside>
		);
	return (
		<>
			<button
				type="button"
				className="ut-scrim"
				aria-hidden="true"
				tabIndex={-1}
				onClick={() => onClose(false)}
			/>
			<aside
				ref={panelRef}
				className="ut-drawer"
				role="dialog"
				aria-modal="true"
				aria-label={`transaction ${row.kind} seq ${row.seq ?? "?"}`}
				data-held={held}
				aria-busy={held}
			>
				{body}
			</aside>
		</>
	);
}

/** The docked inspector before a row is selected: what it will hold. */
export function InspectorHint(): React.JSX.Element {
	return (
		<aside className="ut-insp" aria-label="transaction inspector">
			<div className="ut-hint">
				<b>Select a record</b>
				Its call, its cost and its place on the chain show here, with an explicit check of its
				transaction and the receipt it prints.
			</div>
		</aside>
	);
}
