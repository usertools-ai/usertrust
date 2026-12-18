// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import type { ChargeCheck } from "../src/charge-check.js";
import {
	CHAIN_INTACT,
	type ReceiptData,
	renderReceipt,
	type TransactionEvent,
} from "../src/receipt.js";

const event: TransactionEvent = {
	id: "test-id",
	timestamp: "2026-03-28T19:59:18.703Z",
	previousHash: "d156f8446a9d2e09ef8e4e9b5047c27b09262d3af8b244a39082dc9be9be61d5",
	kind: "llm_call",
	actor: "local",
	data: { model: "claude-haiku-4-5", cost: 1, settled: true, transferId: "tx_test_12345678" },
	sequence: 19,
	hash: "33a1bc0fc4e5d86958a4b1460298bdc24a3afaaf128883e690bd401534e6f5db",
};

const data = (over: Partial<ReceiptData> = {}): ReceiptData => ({
	event,
	chainLength: 21,
	merkleRoot: "954fb19e777b38a3c81ee0c76276cd896fce7c821c31257827028b1d9d8c7048",
	merkleVerified: true,
	chainVerified: true,
	cumulativeSpend: 14,
	verifiedAt: new Date("2026-03-28T20:15:00.000Z"),
	...over,
});

/** The verdict line: the centred line of the box between the Merkle row and the footer divider. */
function verdictOf(box: string): string {
	const lines = box.split("\n");
	const merkle = lines.findIndex((l) => l.includes("Merkle"));
	return (lines.slice(merkle + 1).find((l) => l.replace(/[│\s]/g, "") !== "") ?? "")
		.replace(/[│]/g, "")
		.trim();
}

describe("a receipt's verdict is VERIFIED only for an anchored pass", () => {
	it("a chain that is consistent but unanchored reads CHAIN INTACT, NOT ANCHORED, never VERIFIED", () => {
		for (const merkleLabel of [undefined, "CHAIN CONSISTENT (UNANCHORED)", "IN UNANCHORED TAIL"]) {
			const box = renderReceipt(data(merkleLabel === undefined ? {} : { merkleLabel }));
			expect(verdictOf(box), String(merkleLabel)).toBe(CHAIN_INTACT);
			expect(box).not.toContain("* VERIFIED *");
		}
		expect(CHAIN_INTACT).toBe("CHAIN INTACT, NOT ANCHORED");
	});

	it("a Merkle row of INCLUSION VERIFIED, reached against a pinned key, reads * VERIFIED *", () => {
		const box = renderReceipt(data({ merkleLabel: "INCLUSION VERIFIED (anchor #3)" }));
		expect(verdictOf(box)).toBe("* VERIFIED *");
	});

	it("a failed chain or inclusion still reads FAILED, with its reason", () => {
		expect(verdictOf(renderReceipt(data({ chainVerified: false })))).toBe("FAILED (chain)");
		expect(
			verdictOf(renderReceipt(data({ merkleVerified: false, merkleLabel: "INCLUSION FAILED" }))),
		).toBe("FAILED (merkle)");
	});

	it("the footer says when the check ran, not that something was verified", () => {
		const box = renderReceipt(data());
		expect(box).toContain("Checked");
		expect(box).not.toMatch(/^\s*│\s*Verified\b/m);
	});
});

describe("a charge that fails its check fails the receipt", () => {
	const mismatch: ChargeCheck = {
		result: "mismatch",
		formula: "exact-ceil-1",
		expected: 65,
		actual: 73,
	};
	const unknown: ChargeCheck = { result: "unknown-formula" };
	const anchored = { merkleLabel: "INCLUSION VERIFIED (anchor #3)" } as const;

	it("a MISMATCH or an UNKNOWN FORMULA never reads * VERIFIED * or CHAIN INTACT, anchored or not", () => {
		for (const chargeCheck of [mismatch, unknown]) {
			for (const over of [anchored, {}, { merkleLabel: "IN UNANCHORED TAIL" }]) {
				const box = renderReceipt(data({ ...over, chargeCheck }));
				const tag = `${chargeCheck.result} ${JSON.stringify(over)}`;
				expect(verdictOf(box), tag).toBe("FAILED (charge)");
				expect(box, tag).not.toContain("* VERIFIED *");
				expect(box, tag).not.toContain("CHAIN INTACT");
			}
		}
	});

	it("the reason list names every failing part, the charge last, and the Merkle row is unchanged", () => {
		expect(verdictOf(renderReceipt(data({ chainVerified: false, chargeCheck: mismatch })))).toBe(
			"FAILED (chain, charge)",
		);
		expect(verdictOf(renderReceipt(data({ merkleVerified: false, chargeCheck: unknown })))).toBe(
			"FAILED (merkle, charge)",
		);
		const box = renderReceipt(data({ ...anchored, chargeCheck: mismatch }));
		expect(box).toMatch(/Merkle \.+ INCLUSION VERIFIED \(anchor #3\)/);
	});

	it("controls: a matching charge, one not checked, or no check at all leave the verdict as it was", () => {
		const match: ChargeCheck = { result: "match", formula: "exact-ceil-1" };
		const unchecked: ChargeCheck = { result: "unchecked", reason: "no token counts in the record" };
		for (const chargeCheck of [match, unchecked, undefined]) {
			const tag = String(chargeCheck?.result);
			expect(verdictOf(renderReceipt(data({ ...anchored, chargeCheck }))), tag).toBe(
				"* VERIFIED *",
			);
			expect(verdictOf(renderReceipt(data({ chargeCheck }))), tag).toBe(CHAIN_INTACT);
		}
	});
});

describe("the Charge check rows are never cut", () => {
	/** The text of the rows from the `Charge check` row to the next blank row, boxes and padding removed. */
	function chargeRows(box: string): string[] {
		const lines = box.split("\n");
		const at = lines.findIndex((l) => l.includes("Charge check"));
		const out: string[] = [];
		for (const l of lines.slice(at + 1)) {
			const text = l.replace(/[│]/g, "").trim();
			if (text === "" || text.startsWith("Status")) break;
			out.push(text);
		}
		return out;
	}

	it("a MISMATCH figure of every length up to 16 digits is printed whole, on its own row", () => {
		for (const expected of [7, 65, 123_456_789, 9_007_199_254_740_991]) {
			const box = renderReceipt(
				data({ chargeCheck: { result: "mismatch", formula: "exact-ceil-1", expected, actual: 1 } }),
			);
			expect(chargeRows(box), String(expected)).toEqual([
				"The charge under exact-ceil-1 is:",
				`${expected} UT`,
			]);
		}
	});

	it("every NOT CHECKED reason the check can give is printed whole, wrapped, and the box stays one width", () => {
		const reasons = [
			"not an LLM call record",
			"the call was not settled",
			"no token counts in the record",
			"no applied rates in the record",
			"priced in nominal units",
			"a count or a rate in the record is not a usable number",
			"the 1-hour cache-write block is not usable",
			"the 1-hour cache-write share exceeds the cache writes",
			"the recorded cost is not a whole number",
			"a rate in the record cannot be priced exactly",
		];
		const widths = new Set<number>();
		for (const reason of reasons) {
			const box = renderReceipt(data({ chargeCheck: { result: "unchecked", reason } }));
			expect(chargeRows(box).join(" "), reason).toBe(reason);
			for (const l of box.split("\n")) widths.add([...l].length);
		}
		expect(widths.size, "every row of every box is the same width").toBe(1);
	});
});
