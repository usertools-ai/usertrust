// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * "verified" is printed for an explicit, anchored pass and nothing else. The summary's integrity pill, every row and
 * the inspector's chain pill each said "verified" for the hash links being intact, which a log cut short and
 * rewritten to match also is, and the inspector's check showed a green VERIFIED under a receipt that printed
 * UNANCHORED. Each test here renders the component as the browser gets it.
 */

import { type Context, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SummaryPayload } from "../src/shared/api.js";
import type { LedgerRow } from "../src/shared/rows.js";
import { UNSEALED_REASON, type VerifyOutcome } from "../src/shared/verify-view.js";

// The components are .tsx files, which the tests' tsconfig (no `jsx`) cannot resolve statically: load them by a
// computed path, typed here by what the tests use.
type Component<P> = (props: P) => React.JSX.Element;
async function app<T>(file: string): Promise<T> {
	return (await import(/* @vite-ignore */ `../src/app/${file}.js`)) as T;
}
const summaryStrip = async () =>
	(
		await app<{ SummaryStrip: Component<{ summary: SummaryPayload | null; live: "live" }> }>(
			"summary-strip",
		)
	).SummaryStrip;
const auditTable = async () =>
	(await app<{ Row: Component<{ row: LedgerRow }> }>("audit-table")).Row;
const rowPanel = async () =>
	app<{
		RowPanel: Component<{
			row: LedgerRow;
			docked: boolean;
			inWindow?: boolean;
			onClose(): void;
		}>;
		VerifyResult: Component<{ outcome: VerifyOutcome | null }>;
	}>("row-panel");

/** The text a reader sees, tags removed. Attribute values (titles) are checked separately where they matter. */
const text = (html: string): string => html.replace(/<[^>]*>/g, "");

function summary(over: Partial<SummaryPayload> = {}): SummaryPayload {
	return {
		vaultPath: "/v/.usertrust",
		budget: null,
		budgetSource: "unpublished",
		budgetWrittenAt: null,
		budgetProvenance: "unknown: none published",
		spentUt: 100,
		remainingUt: null,
		chain: { events: 3, valid: true, empty: false, breakIndex: null, errors: [] },
		anchorFile: "absent",
		remote: { kit: false },
		rowCount: 3,
		truncated: false,
		verifiedAt: "2026-10-13T09:15:00.000Z",
		...over,
	};
}

function row(over: Partial<LedgerRow> = {}): LedgerRow {
	return {
		seq: 1,
		pos: 0,
		id: "e1",
		ts: "2026-10-12T17:59:02.770Z",
		kind: "llm_call",
		actor: "local",
		model: "claude-sonnet-4-6",
		transferId: "tx_1",
		status: "settled",
		costUt: 5,
		hash: "a".repeat(64),
		previousHash: "0".repeat(64),
		integrity: "verified",
		...over,
	};
}

describe("summary integrity pill: chained, never verified", () => {
	it("an intact chain with no anchor file reads chained, green, with 'hash links only · not anchored' under it", async () => {
		const html = renderToStaticMarkup(
			createElement(await summaryStrip(), { summary: summary(), live: "live" }),
		);
		expect(html).toMatch(
			/<span class="ut-pill" data-tone="approve" title="[^"]*"><i><\/i>chained<\/span>/,
		);
		expect(text(html)).toContain("hash links only · not anchored");
		expect(html.toLowerCase()).not.toContain("verified");
	});

	it("with an anchor file present the pill still reads chained, and the not-anchored line is gone", async () => {
		const html = renderToStaticMarkup(
			createElement(await summaryStrip(), {
				summary: summary({ anchorFile: "present" }),
				live: "live",
			}),
		);
		expect(text(html)).toContain("chained");
		expect(text(html)).not.toContain("not anchored");
		expect(html.toLowerCase()).not.toContain("verified");
	});

	it("the pill's hover text says what it covers, without 'verified'", async () => {
		const html = renderToStaticMarkup(
			createElement(await summaryStrip(), { summary: summary(), live: "live" }),
		);
		const title = /data-tone="approve" title="([^"]*)"/.exec(html)?.[1];
		expect(title).toBe("Every hash link in the vault is intact. This is not an anchored check.");
	});

	it("a broken chain keeps its red broken pill", async () => {
		const html = renderToStaticMarkup(
			createElement(await summaryStrip(), {
				summary: summary({
					chain: {
						events: 3,
						valid: false,
						empty: false,
						breakIndex: 1,
						errors: ["hash mismatch"],
					},
				}),
				live: "live",
			}),
		);
		expect(html).toContain('<span class="ut-pill" data-tone="stakes"><i></i>broken</span>');
		expect(text(html)).not.toContain("chained");
	});
});

describe("the outcome word: a charge whose outcome is not confirmed reads 'unresolved' on screen", () => {
	it("in a row's badge and in the record panel's pill, never 'ambiguous'", async () => {
		const Row = await auditTable();
		const { RowPanel } = await rowPanel();
		const r = row({ status: "ambiguous" });
		const shown = [
			renderToStaticMarkup(createElement(Row, { row: r })),
			renderToStaticMarkup(createElement(RowPanel, { row: r, docked: true, onClose: () => {} })),
		];
		for (const html of shown) {
			expect(text(html)).toContain("unresolved");
			expect(text(html)).not.toContain("ambiguous");
		}
	});
});

describe("audit rows: no mark while intact, '⚠ after break' after a break", () => {
	it("an intact row carries no integrity mark at all", async () => {
		const html = renderToStaticMarkup(createElement(await auditTable(), { row: row() }));
		expect(html.toLowerCase()).not.toContain("verified");
		expect(html).not.toContain("✓");
		expect(html).not.toContain("after break");
	});

	it("a row after a break reads '⚠ after break' in the break colour", async () => {
		const html = renderToStaticMarkup(
			createElement(await auditTable(), { row: row({ integrity: "after-break" }) }),
		);
		expect(html).toContain('<span class="bad">⚠ after break</span>');
	});
});

describe("inspector chain pill", () => {
	it("an intact row reads 'chained up to here', its hover text saying every link up to it is intact", async () => {
		const { RowPanel } = await rowPanel();
		const html = renderToStaticMarkup(
			createElement(RowPanel, { row: row(), docked: true, onClose: () => {} }),
		);
		expect(html).toContain(
			'title="every hash link up to this record is intact"><i></i>chained up to here</span>',
		);
		expect(html.toLowerCase()).not.toContain("verified");
		expect(text(html)).not.toMatch(/independent/i);
	});

	it("over an unsealed ledger the unsealed record is neither green nor red, and the records before it keep their green", async () => {
		const { RowPanel } = await rowPanel();
		const { DeskDataContext } = await app<{ DeskDataContext: Context<unknown> }>("desk/desk-state");
		const chain = { events: 3, valid: false, empty: false, breakIndex: null, errors: [] };
		const tail = { unsealedTail: { sequence: 3 } };
		const draw = (over: Partial<LedgerRow>, c: SummaryPayload["chain"], inWindow: boolean) =>
			renderToStaticMarkup(
				createElement(
					DeskDataContext.Provider,
					{ value: { summary: summary({ chain: c }) } },
					createElement(RowPanel, { row: row(over), docked: true, inWindow, onClose: () => {} }),
				),
			);
		const unsealed = { ...chain, ...tail };
		for (const inWindow of [false, true]) {
			const last = draw({ pos: 2 }, unsealed, inWindow);
			expect(last).toContain('<span class="ut-pill"><i></i>not sealed yet</span>');
			expect(last).toContain("sealed yet, checking again");
			for (const loud of ['data-tone="approve"', 'data-tone="stakes"', "ut-chainnote"])
				expect(last).not.toContain(loud);
			// The anchor names the record before the last one.
			const before = draw({ pos: 1 }, unsealed, inWindow);
			expect(before).toContain('data-tone="approve"');
			expect(before).not.toContain("sealed yet");
			// A break is never quieted, and a sealed ledger's last record is green.
			const broken = draw({ pos: 2, integrity: "after-break" }, unsealed, inWindow);
			expect(broken).toContain('data-tone="stakes"');
			expect(broken).not.toContain("sealed yet");
			expect(draw({ pos: 2 }, { ...chain, valid: true }, inWindow)).toContain(
				'data-tone="approve"',
			);
		}
	});

	it("a row after a break reads 'after break'", async () => {
		const { RowPanel } = await rowPanel();
		const html = renderToStaticMarkup(
			createElement(RowPanel, {
				row: row({ integrity: "after-break" }),
				docked: true,
				onClose: () => {},
			}),
		);
		expect(html).toContain('<span class="ut-pill" data-tone="stakes"><i></i>after break</span>');
		expect(html).not.toContain("chained up to here");
	});
});

describe("the explicit check: the verdict above the receipt, verified only for an anchored pass", () => {
	const RECEIPT = "┌──┐\n│  Merkle .. X │\n└──┘";
	const verdictAt = (html: string): number => html.indexOf('class="ut-verdict"');
	const receiptAt = (html: string): number => html.indexOf('class="ut-receipt"');

	it("an anchored pass: a green 'verified', above the receipt", async () => {
		const { VerifyResult } = await rowPanel();
		const html = renderToStaticMarkup(
			createElement(VerifyResult, { outcome: { kind: "verified", receipt: RECEIPT } }),
		);
		expect(html).toContain('<span class="ut-pill" data-tone="approve"><i></i>verified</span>');
		expect(verdictAt(html)).toBeGreaterThanOrEqual(0);
		expect(verdictAt(html)).toBeLessThan(receiptAt(html));
	});

	it("an UNANCHORED pass: 'consistent, unanchored' in the neutral routine colour, above the receipt, never 'verified'", async () => {
		const { VerifyResult } = await rowPanel();
		const html = renderToStaticMarkup(
			createElement(VerifyResult, {
				outcome: { kind: "consistent-unanchored", receipt: RECEIPT },
			}),
		);
		// No data-tone: the neutral colour a routine state (settled) has, not the green of a pass.
		expect(html).toContain('<span class="ut-pill"><i></i>consistent, unanchored</span>');
		expect(html).not.toContain('data-tone="approve"');
		expect(html.toLowerCase()).not.toContain("verified");
		expect(verdictAt(html)).toBeLessThan(receiptAt(html));
	});

	it("a failed check keeps its red 'failed' and its reason", async () => {
		const { VerifyResult } = await rowPanel();
		const html = renderToStaticMarkup(
			createElement(VerifyResult, {
				outcome: { kind: "failed", receipt: RECEIPT, reason: "hash mismatch" },
			}),
		);
		expect(html).toContain('<span class="ut-pill" data-tone="stakes"><i></i>failed</span>');
		expect(text(html)).toContain("hash mismatch");
		expect(verdictAt(html)).toBeLessThan(receiptAt(html));
	});

	it("a check with no verdict because the last record is unsealed does not say the request failed; a failed request does", async () => {
		const { VerifyResult } = await rowPanel();
		const draw = (reason: string) =>
			text(
				renderToStaticMarkup(
					createElement(VerifyResult, { outcome: { kind: "request-failed", reason } }),
				),
			);
		const unsealed = draw(UNSEALED_REASON);
		expect(unsealed).toContain("not checked");
		expect(unsealed).toContain("No verdict: the last record");
		expect(unsealed).not.toContain("failed");
		expect(draw("HTTP 502")).toContain("The verification request failed: HTTP 502");
	});

	it("before any result the live region is already there, empty, so the verdict is announced when it lands", async () => {
		const { VerifyResult } = await rowPanel();
		const html = renderToStaticMarkup(createElement(VerifyResult, { outcome: null }));
		expect(html).toBe('<div aria-live="polite"></div>');
	});
});
