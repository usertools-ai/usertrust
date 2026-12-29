// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import type { PersistedAuditEvent } from "usertrust";
import { describe, expect, it } from "vitest";
import { type Charge, chargeOf, TIERS } from "../src/shared/charge.js";
import { type LedgerRow, toLedgerRows } from "../src/shared/rows.js";

type Inputs = Parameters<typeof chargeOf>[0];

const USAGE = {
	inputTokens: 1000,
	outputTokens: 500,
	cacheReadTokens: 2000,
	cacheWriteTokens: 100,
};
const RATES = { inputPer1k: 30, outputPer1k: 150, cacheReadPer1k: 3, cacheWritePer1k: 37.5 };
const NO_TOKENS = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** The first fixture: 30 + 75 + 6 + 3.75 = 114.75 usertokens, charged as 115. */
function fixture(overrides: Partial<Inputs> = {}): Inputs {
	return { costUt: 115, usage: USAGE, appliedRates: RATES, ...overrides };
}

const utTexts = (c: Charge) => c.lines.map((l) => l.utText);

describe("chargeOf", () => {
	it("the tiers are input, output, cache read, cache write, in that order", () => {
		expect(TIERS).toEqual(["input", "output", "cacheRead", "cacheWrite"]);
		const lines = chargeOf(fixture()).lines;
		expect(lines.map((l) => l.tier)).toEqual(["input", "output", "cacheRead", "cacheWrite"]);
		expect(lines.map((l) => l.label)).toEqual(["Input", "Output", "Cache read", "Cache write"]);
		// Four lines whatever the record carries.
		expect(chargeOf({}).lines.map((l) => l.tier)).toEqual([...TIERS]);
	});

	it("adds up: each tier's count, rate and product, the exact sum, and the whole usertokens charged", () => {
		const one = (count: number, ratePer1k: number, utText: string, usdText: string) => ({
			count,
			ratePer1k,
			parts: [{ label: null, count, ratePer1k, utText, usdText }],
			utText,
			usdText,
		});
		expect(chargeOf(fixture({ pricingTableVersion: "2026-11-02" }))).toEqual({
			state: "priced",
			lines: [
				{ tier: "input", label: "Input", ...one(1000, 30, "30", "$0.0030") },
				{ tier: "output", label: "Output", ...one(500, 150, "75", "$0.0075") },
				{ tier: "cacheRead", label: "Cache read", ...one(2000, 3, "6", "$0.0006") },
				{ tier: "cacheWrite", label: "Cache write", ...one(100, 37.5, "3.75", "$0.000375") },
			],
			sumText: "114.75",
			computedUt: 115,
			costUt: 115,
			differenceUt: 0,
			version: "2026-11-02",
		});
	});

	it("order, not residue: 560 tokens at 12.5 is exactly 7 when multiplied before dividing", () => {
		const c = chargeOf({
			costUt: 7,
			usage: { ...NO_TOKENS, inputTokens: 560 },
			appliedRates: { ...RATES, inputPer1k: 12.5 },
		});
		// (560 / 1000) * 12.5 leaves a residue above 7 and would round up to 8.
		expect(c.computedUt).toBe(7);
		expect(c.differenceUt).toBe(0);
		expect(c.sumText).toBe("7");
	});

	it("agrees with the charge where the terms leave a residue: the exact sum is 3, the charge is 4", () => {
		// 0.003 + 2.91 + 0.087 is 3 in decimals. Summed as the charge was made it lands just above 3, so 4 was charged.
		const c = chargeOf({
			costUt: 4,
			usage: { inputTokens: 1, outputTokens: 194, cacheReadTokens: 290, cacheWriteTokens: 0 },
			appliedRates: { inputPer1k: 3, outputPer1k: 15, cacheReadPer1k: 0.3, cacheWritePer1k: 3.75 },
		});
		expect(utTexts(c)).toEqual(["0.003", "2.91", "0.087", "0"]);
		expect(c.sumText).toBe("3");
		expect(c.computedUt).toBe(4);
		expect(c.differenceUt).toBe(0);
	});

	describe("the record's own charge formula", () => {
		// The same record as the residue test above: the terms come to exactly 3.
		const residue = {
			usage: { inputTokens: 1, outputTokens: 194, cacheReadTokens: 290, cacheWriteTokens: 0 },
			appliedRates: { inputPer1k: 3, outputPer1k: 15, cacheReadPer1k: 0.3, cacheWritePer1k: 3.75 },
		};

		it("exact-ceil-1: the whole figure is the true ceiling, 3, and a record that charged 4 differs by 1", () => {
			const exactRecord = chargeOf({ ...residue, costUt: 3, chargeFormula: "exact-ceil-1" });
			expect(exactRecord.sumText).toBe("3");
			expect(exactRecord.computedUt).toBe(3);
			expect(exactRecord.differenceUt).toBe(0);
			const old = chargeOf({ ...residue, costUt: 4, chargeFormula: "exact-ceil-1" });
			expect(old.computedUt).toBe(3);
			expect(old.differenceUt).toBe(1);
		});

		it("float-ceil-0 named, or no name: the whole figure is the float fold's, 4", () => {
			for (const chargeFormula of [undefined, "float-ceil-0"]) {
				const c = chargeOf({ ...residue, costUt: 4, ...(chargeFormula ? { chargeFormula } : {}) });
				expect(c.computedUt, String(chargeFormula)).toBe(4);
				expect(c.differenceUt).toBe(0);
			}
		});

		it("a name this page does not know prices no whole figure, and is read as neither formula", () => {
			const c = chargeOf({ ...residue, costUt: 4, chargeFormula: "exact-ceil-9" });
			expect(c.sumText).toBe("3");
			expect(c.computedUt).toBeNull();
			expect(c.differenceUt).toBeNull();
		});

		it("exact-ceil-1 floors a sum under one usertoken at 1 and rounds a part of one up", () => {
			const tiny = {
				usage: { ...NO_TOKENS, inputTokens: 1 },
				appliedRates: { ...RATES, inputPer1k: 0.001 },
			};
			expect(chargeOf({ ...tiny, costUt: 1, chargeFormula: "exact-ceil-1" }).computedUt).toBe(1);
			const over = {
				usage: { ...NO_TOKENS, inputTokens: 1000 },
				appliedRates: { ...RATES, inputPer1k: 1.000001 },
			};
			expect(chargeOf({ ...over, costUt: 2, chargeFormula: "exact-ceil-1" }).computedUt).toBe(2);
		});

		it("a ledger row carries the formula the event names", () => {
			const rows = toLedgerRows(
				[
					{
						id: "e1",
						timestamp: "2026-12-01T00:00:00.000Z",
						previousHash: "0".repeat(64),
						kind: "llm_call",
						actor: "local",
						data: { cost: 3, settled: true, chargeFormula: "exact-ceil-1", ...residue },
						hash: "a".repeat(64),
						sequence: 1,
					} as PersistedAuditEvent,
				],
				{ valid: true, breakIndex: null },
				undefined,
				0,
			);
			expect(rows[0]?.chargeFormula).toBe("exact-ceil-1");
		});

		it("an empty formula name is kept as a marker, not left empty: it reads as unknown, never as absent", () => {
			const rows = toLedgerRows(
				[
					{
						id: "e1",
						timestamp: "2026-12-01T00:00:00.000Z",
						previousHash: "0".repeat(64),
						kind: "llm_call",
						actor: "local",
						data: { cost: 3, settled: true, chargeFormula: "", ...residue },
						hash: "a".repeat(64),
						sequence: 1,
					} as PersistedAuditEvent,
				],
				{ valid: true, breakIndex: null },
				undefined,
				0,
			);
			expect(rows[0]?.chargeFormula).toBe("(empty)");
			expect(chargeOf({ ...residue, costUt: 3, chargeFormula: "(empty)" }).computedUt).toBeNull();
		});

		it("a formula that is not a string is never coerced: it reads as an unknown name and breaks nothing", () => {
			const rowsFor = (chargeFormula: unknown) =>
				toLedgerRows(
					[
						{
							id: "e1",
							timestamp: "2026-12-01T00:00:00.000Z",
							previousHash: "0".repeat(64),
							kind: "llm_call",
							actor: "local",
							data: { cost: 3, settled: true, chargeFormula, ...residue },
							hash: "a".repeat(64),
							sequence: 1,
						} as PersistedAuditEvent,
					],
					{ valid: true, breakIndex: null },
					undefined,
					0,
				);
			// `String(["exact-ceil-1"])` is "exact-ceil-1": an array must not read as the exact formula. `String({toString: 1})` throws.
			for (const value of [["exact-ceil-1"], { toString: "invalid" }, 7, true, null]) {
				const row = rowsFor(value)[0];
				expect(row?.chargeFormula, JSON.stringify(value)).toBe("(not a string)");
				expect(
					chargeOf({
						...residue,
						costUt: 3,
						...(row?.chargeFormula === undefined ? {} : { chargeFormula: row.chargeFormula }),
					}).computedUt,
				).toBeNull();
			}
		});
	});

	it("sums the terms in the order input, output, cache read, cache write", () => {
		// The same three products come to exactly 3 summed from the other end, or with the last two added first; in
		// this order, one at a time, they come to just above it.
		const c = chargeOf({
			costUt: 4,
			usage: { inputTokens: 41, outputTokens: 186, cacheReadTokens: 290, cacheWriteTokens: 0 },
			appliedRates: { inputPer1k: 3, outputPer1k: 15, cacheReadPer1k: 0.3, cacheWritePer1k: 3.75 },
		});
		expect(c.sumText).toBe("3");
		expect(c.computedUt).toBe(4);
		expect(c.differenceUt).toBe(0);
	});

	it("rounds a part of a usertoken up, never to the nearest", () => {
		const c = chargeOf({
			costUt: 31,
			usage: { ...NO_TOKENS, inputTokens: 1000, outputTokens: 250 },
			appliedRates: { ...RATES, outputPer1k: 1 },
		});
		expect(c.sumText).toBe("30.25");
		expect(c.computedUt).toBe(31);
		expect(c.differenceUt).toBe(0);
	});

	it("floor: a charge of no tokens is 1 usertoken, and the exact sum still says 0", () => {
		const c = chargeOf({ costUt: 1, usage: NO_TOKENS, appliedRates: RATES });
		expect(c.state).toBe("priced");
		expect(utTexts(c)).toEqual(["0", "0", "0", "0"]);
		expect(c.lines.map((l) => l.usdText)).toEqual(["$0.0000", "$0.0000", "$0.0000", "$0.0000"]);
		expect(c.sumText).toBe("0");
		expect(c.computedUt).toBe(1);
		expect(c.differenceUt).toBe(0);
	});

	describe("a 1-hour cache write", () => {
		const write = (tokens: number, costUt: number) =>
			chargeOf({
				costUt,
				usage: { ...NO_TOKENS, cacheWriteTokens: 2000 },
				appliedRates: RATES,
				cacheWrite1h: { tokens, ratePer1k: 60 },
			});

		it("is two terms: the 5-minute remainder at the write rate, the 1-hour share at its own rate", () => {
			const c = write(500, 87);
			expect(c.lines[3]).toEqual({
				tier: "cacheWrite",
				label: "Cache write",
				count: 2000,
				ratePer1k: 37.5,
				parts: [
					{
						label: "5-minute",
						count: 1500,
						ratePer1k: 37.5,
						utText: "56.25",
						usdText: "$0.005625",
					},
					{ label: "1-hour", count: 500, ratePer1k: 60, utText: "30", usdText: "$0.0030" },
				],
				utText: "86.25",
				usdText: "$0.008625",
			});
			expect(c.state).toBe("priced");
			expect(c.sumText).toBe("86.25");
			expect(c.computedUt).toBe(87);
			expect(c.differenceUt).toBe(0);
		});

		it("splits the write tier only: every other tier stays one term", () => {
			expect(write(500, 87).lines.map((l) => l.parts.map((p) => p.label))).toEqual([
				[null],
				[null],
				[null],
				["5-minute", "1-hour"],
			]);
		});

		it("the two terms join the sum one at a time, after the other tiers", () => {
			// 1.155 + 0.915 + 0.93 is 3 in decimals. Term by term it lands just above 3; with the two write terms
			// added to each other first it lands on 3.
			const c = chargeOf({
				costUt: 4,
				usage: { ...NO_TOKENS, inputTokens: 385, cacheWriteTokens: 399 },
				appliedRates: { ...RATES, inputPer1k: 3, cacheWritePer1k: 3.75 },
				cacheWrite1h: { tokens: 155, ratePer1k: 6 },
			});
			expect(c.lines[3]?.parts.map((p) => p.utText)).toEqual(["0.915", "0.93"]);
			expect(c.sumText).toBe("3");
			expect(c.computedUt).toBe(4);
			expect(c.differenceUt).toBe(0);
		});

		it("a share above the write count is the whole write count, and nothing is left at the 5-minute rate", () => {
			const c = write(5000, 120);
			expect(c.lines[3]?.parts).toEqual([
				{ label: "5-minute", count: 0, ratePer1k: 37.5, utText: "0", usdText: "$0.0000" },
				{ label: "1-hour", count: 2000, ratePer1k: 60, utText: "120", usdText: "$0.0120" },
			]);
			expect(c.lines[3]?.utText).toBe("120");
			expect(c.computedUt).toBe(120);
			expect(c.differenceUt).toBe(0);
		});

		it("the 1-hour rate need not be whole", () => {
			const c = chargeOf({
				costUt: 6,
				usage: { ...NO_TOKENS, cacheWriteTokens: 1000 },
				appliedRates: { ...RATES, cacheWritePer1k: 3.75 },
				cacheWrite1h: { tokens: 400, ratePer1k: 7.5 },
			});
			expect(c.state).toBe("priced");
			expect(c.lines[3]?.parts).toEqual([
				{ label: "5-minute", count: 600, ratePer1k: 3.75, utText: "2.25", usdText: "$0.000225" },
				{ label: "1-hour", count: 400, ratePer1k: 7.5, utText: "3", usdText: "$0.0003" },
			]);
			expect(c.sumText).toBe("5.25");
			expect(c.computedUt).toBe(6);
			expect(c.differenceUt).toBe(0);
		});

		it("a recorded share of 0 keeps both terms", () => {
			const c = write(0, 75);
			expect(c.lines[3]?.parts.map((p) => [p.label, p.count, p.utText])).toEqual([
				["5-minute", 2000, "75"],
				["1-hour", 0, "0"],
			]);
			expect(c.computedUt).toBe(75);
		});

		describe("read from a record, through its row", () => {
			const charged = (costUt: number, cacheWrite1h?: unknown) => {
				const event: PersistedAuditEvent = {
					id: "id-1",
					timestamp: "2026-07-27T10:00:00.000Z",
					previousHash: "0".repeat(64),
					hash: "a".repeat(64),
					kind: "llm_call",
					actor: "local",
					sequence: 1,
					data: {
						cost: costUt,
						usage: { ...USAGE, cacheWriteTokens: 2000 },
						appliedRates: RATES,
						...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
					},
				};
				const rows = toLedgerRows([event], { valid: true, breakIndex: null }, undefined, 0);
				return chargeOf(rows[0] as LedgerRow);
			};

			it.each([
				["its tokens and no rate", { tokens: 2000 }],
				["its rate and no tokens", { ratePer1k: 60 }],
				["a token count that is not a number", { tokens: Number.NaN, ratePer1k: 60 }],
				["a negative token count", { tokens: -500, ratePer1k: 60 }],
				["a fractional token count", { tokens: 500.5, ratePer1k: 60 }],
				["a negative rate", { tokens: 500, ratePer1k: -60 }],
				["nothing usable", {}],
				["a value that is not an object", "1h"],
				["a null", null],
			])(
				"a 1-hour share recorded with %s leaves the write unpriced and the charge partial",
				(_name, cacheWrite1h) => {
					// Priced as one 5-minute write, 2,000 at 37.5 would look complete: 75, and a sum of 186.
					const c = charged(186, cacheWrite1h);
					expect(c.state).toBe("partial");
					expect(c.lines[3]).toEqual({
						tier: "cacheWrite",
						label: "Cache write",
						count: 2000,
						ratePer1k: 37.5,
						parts: [],
						utText: null,
						usdText: null,
					});
					expect(utTexts(c)).toEqual(["30", "75", "6", null]);
					expect(c.lines.slice(0, 3).map((l) => l.parts.length)).toEqual([1, 1, 1]);
					expect(c.sumText).toBeNull();
					expect(c.computedUt).toBeNull();
					expect(c.differenceUt).toBeNull();
					expect(c.costUt).toBe(186);
				},
			);

			it("a record with no 1-hour share prices the whole write at the one write rate", () => {
				const c = charged(186, undefined);
				expect(c.state).toBe("priced");
				expect(c.lines[3]?.parts).toEqual([
					{ label: null, count: 2000, ratePer1k: 37.5, utText: "75", usdText: "$0.0075" },
				]);
				expect(c.sumText).toBe("186");
				expect(c.computedUt).toBe(186);
				expect(c.differenceUt).toBe(0);
			});

			it("a usable share is two terms, as before", () => {
				const c = charged(198, { tokens: 500, ratePer1k: 60 });
				expect(c.state).toBe("priced");
				expect(c.lines[3]?.parts.map((p) => [p.label, p.count, p.ratePer1k, p.utText])).toEqual([
					["5-minute", 1500, 37.5, "56.25"],
					["1-hour", 500, 60, "30"],
				]);
				expect(c.sumText).toBe("197.25");
				expect(c.computedUt).toBe(198);
				expect(c.differenceUt).toBe(0);
			});
		});

		it("a share or a 1-hour rate that is not a usable number leaves the write tier unpriced", () => {
			for (const cacheWrite1h of [
				{ tokens: Number.NaN, ratePer1k: 60 },
				{ tokens: 1.5, ratePer1k: 60 },
				{ tokens: 500, ratePer1k: -1 },
				{ tokens: 500 },
			]) {
				const c = chargeOf({
					...fixture(),
					cacheWrite1h: cacheWrite1h as NonNullable<LedgerRow["cacheWrite1h"]>,
				});
				expect(c.state).toBe("partial");
				expect(c.lines[3]).toMatchObject({ count: 100, ratePer1k: 37.5, parts: [], utText: null });
				expect(c.computedUt).toBeNull();
			}
		});
	});

	describe("a provider tool fee", () => {
		const FORMULA = "exact-ceil-1+tool-fees";
		const SEARCH = { tool: "web_search", count: 2, ratePer1k: 100000, source: "provider" } as const;
		/** The first fixture's 114.75 usertokens and two searches at 100 each: 314.75, charged as 315. */
		const searched = (overrides: Partial<Inputs> = {}): Inputs =>
			fixture({ costUt: 315, toolFees: [SEARCH], chargeFormula: FORMULA, ...overrides });

		it("is one more term of the same sum, rounded once", () => {
			const c = chargeOf(searched());
			expect(c.state).toBe("priced");
			expect(c.fees).toEqual([
				{
					tool: "web_search",
					label: "Web searches",
					count: 2,
					ratePer1k: 100000,
					source: "provider",
					utText: "200",
					usdText: "$0.0200",
				},
			]);
			// The four tiers are what they were.
			expect(c.lines).toEqual(chargeOf(fixture()).lines);
			expect(c.sumText).toBe("314.75");
			expect(c.computedUt).toBe(315);
			expect(c.differenceUt).toBe(0);
		});

		it("one rounding: half a usertoken of tokens and half of a fee are exactly 1, not 2", () => {
			const c = chargeOf({
				costUt: 1,
				usage: { ...NO_TOKENS, inputTokens: 5 },
				appliedRates: { ...RATES, inputPer1k: 100 },
				toolFees: [{ ...SEARCH, count: 1, ratePer1k: 500 }],
				chargeFormula: FORMULA,
			});
			expect(c.sumText).toBe("1");
			expect(c.computedUt).toBe(1);
		});

		it("the minimum of 1 is for the whole charge: no tokens and one search is 100", () => {
			const c = chargeOf({
				costUt: 100,
				usage: NO_TOKENS,
				appliedRates: RATES,
				toolFees: [{ ...SEARCH, count: 1 }],
				chargeFormula: FORMULA,
			});
			expect(c.sumText).toBe("100");
			expect(c.computedUt).toBe(100);
			expect(c.differenceUt).toBe(0);
		});

		it("a charge with no fee has no fees at all", () => {
			expect("fees" in chargeOf(fixture())).toBe(false);
			expect("fees" in chargeOf(fixture({ chargeFormula: "exact-ceil-1" }))).toBe(false);
		});

		it("a formula that names fees on a record with none is a fee not recorded, never a sum of tokens alone", () => {
			const { toolFees: _drop, ...lacking } = searched();
			for (const inputs of [lacking, { ...lacking, toolFees: [] }] as Inputs[]) {
				const c = chargeOf(inputs);
				expect(c.state).toBe("partial");
				expect(c.fees).toHaveLength(1);
				expect(c.fees?.[0]).toMatchObject({ label: "Tool fee", count: null, ratePer1k: null });
				expect(c.sumText).toBeNull();
				expect(c.computedUt).toBeNull();
				expect(c.differenceUt).toBeNull();
			}
		});

		it("a fee under a formula that names none is not added up: how the cost was made is not known", () => {
			const { chargeFormula: _drop, ...unnamed } = searched();
			const named = ["float-ceil-0", "exact-ceil-1", "exact-ceil-2"].map((chargeFormula) =>
				searched({ chargeFormula }),
			);
			for (const inputs of [unnamed, ...named] as Inputs[]) {
				const c = chargeOf(inputs);
				expect(c.computedUt, String(inputs.chargeFormula)).toBeNull();
				expect(c.differenceUt, String(inputs.chargeFormula)).toBeNull();
				// The fee is still shown as recorded.
				expect(c.fees?.[0]?.utText).toBe("200");
			}
		});

		it("a fee with no usable count or rate leaves the charge partial, and is never read as 0", () => {
			for (const fee of [
				{ tool: "web_search" as const, ratePer1k: 100000 },
				{ tool: "web_search" as const, count: 2 },
				{},
			]) {
				const c = chargeOf(searched({ toolFees: [fee] }));
				expect(c.state).toBe("partial");
				expect(c.fees?.[0]?.utText).toBeNull();
				expect(c.sumText).toBeNull();
				expect(c.computedUt).toBeNull();
			}
		});

		it("a fee for a tool this page does not know is still a count at a rate", () => {
			const c = chargeOf(searched({ toolFees: [{ count: 2, ratePer1k: 100000 }] }));
			expect(c.fees?.[0]).toMatchObject({ tool: null, label: "Tool fee", utText: "200" });
			expect(c.computedUt).toBe(315);
		});

		describe("read from a record, through its row", () => {
			const charged = (toolFees: unknown, chargeFormula: unknown = FORMULA) => {
				const event: PersistedAuditEvent = {
					id: "id-1",
					timestamp: "2026-07-27T10:00:00.000Z",
					previousHash: "0".repeat(64),
					hash: "a".repeat(64),
					kind: "llm_call",
					actor: "local",
					sequence: 1,
					data: { cost: 315, usage: USAGE, appliedRates: RATES, toolFees, chargeFormula },
				};
				const rows = toLedgerRows([event], { valid: true, breakIndex: null }, undefined, 0);
				return { row: rows[0] as LedgerRow, charge: chargeOf(rows[0] as LedgerRow) };
			};

			it("a usable fee is carried and priced", () => {
				const { row, charge } = charged([SEARCH]);
				expect(row.toolFees).toEqual([SEARCH]);
				expect(row.chargeFormula).toBe(FORMULA);
				expect(charge.state).toBe("priced");
				expect(charge.computedUt).toBe(315);
				expect(charge.differenceUt).toBe(0);
				const counted = charged([{ ...SEARCH, source: "counted" }]);
				expect(counted.row.toolFees?.[0]?.source).toBe("counted");
			});

			it.each([
				["a count that is not whole", [{ ...SEARCH, count: 2.5 }]],
				["a negative rate", [{ ...SEARCH, ratePer1k: -1 }]],
				["a count that is not a number", [{ ...SEARCH, count: "2" }]],
				["an entry that is not an object", ["web_search"]],
				["a null entry", [null]],
				["a value that is not a list", { tool: "web_search", count: 2, ratePer1k: 100000 }],
				["a null", null],
				["a string", "web_search"],
			])("a fee recorded with %s leaves the charge partial", (_name, toolFees) => {
				const { row, charge } = charged(toolFees);
				// Kept on the row, usable or not: dropped, the charge would look complete without it.
				expect(row.toolFees).toHaveLength(1);
				expect(charge.state).toBe("partial");
				expect(charge.computedUt).toBeNull();
			});

			it("an unknown tool name or count source is never carried as text", () => {
				const { row } = charged([{ tool: "=cmd()", count: 2, ratePer1k: 100000, source: "<b>" }]);
				expect(row.toolFees).toEqual([{ count: 2, ratePer1k: 100000 }]);
			});

			it("more entries than a record carries are not priced row by row", () => {
				const { row, charge } = charged(Array.from({ length: 40 }, () => SEARCH));
				expect(row.toolFees?.length).toBeLessThanOrEqual(9);
				expect(charge.state).toBe("partial");
			});

			it("a record with no fee has none on its row", () => {
				const event: PersistedAuditEvent = {
					id: "id-1",
					timestamp: "2026-07-27T10:00:00.000Z",
					previousHash: "0".repeat(64),
					hash: "a".repeat(64),
					kind: "llm_call",
					actor: "local",
					sequence: 1,
					data: { cost: 115, usage: USAGE, appliedRates: RATES, chargeFormula: "exact-ceil-1" },
				};
				const [row] = toLedgerRows([event], { valid: true, breakIndex: null }, undefined, 0);
				expect(row !== undefined && "toolFees" in row).toBe(false);
			});
		});
	});

	it("a difference is shown, with its sign, and the charge is still priced", () => {
		const higher = chargeOf(fixture({ costUt: 120 }));
		expect(higher.differenceUt).toBe(5);
		expect(higher.computedUt).toBe(115);
		expect(higher.costUt).toBe(120);
		expect(higher.state).toBe("priced");
		const lower = chargeOf(fixture({ costUt: 112 }));
		expect(lower.differenceUt).toBe(-3);
		expect(lower.state).toBe("priced");
		// A charge capped well under what its tokens come to: 250 + 25 = 275 against a cost of 100.
		const capped = chargeOf({
			costUt: 100,
			usage: { ...NO_TOKENS, inputTokens: 5000, outputTokens: 1000 },
			appliedRates: { ...RATES, inputPer1k: 50, outputPer1k: 25 },
		});
		expect(capped.computedUt).toBe(275);
		expect(capped.differenceUt).toBe(-175);
		expect(capped.state).toBe("priced");
	});

	it("a recorded cost of 0 is a cost: the charge is priced and the difference shown", () => {
		const c = chargeOf({ costUt: 0, usage: NO_TOKENS, appliedRates: RATES });
		expect(c.state).toBe("priced");
		expect(c.costUt).toBe(0);
		expect(c.computedUt).toBe(1);
		expect(c.differenceUt).toBe(-1);
	});

	it("a cost that is not a finite number >= 0 is not a cost: nothing is priced against it", () => {
		for (const costUt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
			const c = chargeOf(fixture({ costUt }));
			expect(c.state).toBe("none");
			expect(c.costUt).toBeNull();
			expect(c.sumText).toBeNull();
			expect(c.computedUt).toBeNull();
			expect(c.differenceUt).toBeNull();
		}
	});

	it("a recorded cost with a fraction is still a cost, and its difference is shown as it is", () => {
		const c = chargeOf(fixture({ costUt: 114.5 }));
		expect(c.state).toBe("priced");
		expect(c.costUt).toBe(114.5);
		expect(c.computedUt).toBe(115);
		expect(c.differenceUt).toBe(-0.5);
	});

	describe("the text is exact", () => {
		const input = (inputTokens: number, inputPer1k: number) =>
			chargeOf({
				costUt: 1,
				usage: { ...NO_TOKENS, inputTokens },
				appliedRates: { ...RATES, inputPer1k },
			}).lines[0];

		it("fractions: 7 tokens at 5", () => {
			expect(input(7, 5)).toMatchObject({ utText: "0.035", usdText: "$0.0000035" });
		});

		it("a fractional rate prints as its decimal, with no residue", () => {
			// As floats, (3 * 0.3) / 1000 is 0.0008999999999999999.
			expect(input(3, 0.3)).toEqual({
				tier: "input",
				label: "Input",
				count: 3,
				ratePer1k: 0.3,
				parts: [
					{ label: null, count: 3, ratePer1k: 0.3, utText: "0.0009", usdText: "$0.00000009" },
				],
				utText: "0.0009",
				usdText: "$0.00000009",
			});
			expect(input(3, 1.005)).toMatchObject({ utText: "0.003015" });
		});

		it("a rate with many digits is exact, small or large", () => {
			expect(input(1000, 0.000000000001)).toMatchObject({
				utText: "0.000000000001",
				usdText: "$0.0000000000000001",
			});
			expect(input(2, 1.5e-7)).toMatchObject({ utText: "0.0000000003" });
			// A float this large cannot hold .9 exactly; the text is the rate as recorded, not its binary residue.
			expect(input(1, 12_345_678.9)).toMatchObject({ utText: "12345.6789" });
		});

		it("dollars keep at least 4 decimals and group their whole part; usertokens are plain digits", () => {
			expect(input(2_000_000, 15_000)).toMatchObject({
				utText: "30000000",
				usdText: "$3,000.0000",
			});
			expect(input(1_234_567, 1000)).toMatchObject({
				utText: "1234567",
				usdText: "$123.4567",
			});
			expect(input(1_000_000, 12_345_678.9)).toMatchObject({
				utText: "12345678900",
				usdText: "$1,234,567.8900",
			});
		});

		it("a rate a number prints with an exponent is still exact", () => {
			expect(input(1, 1e21)).toMatchObject({
				utText: "1000000000000000000",
				usdText: "$100,000,000,000,000.0000",
			});
		});
	});

	it("absent is not 0: a tier with no count has no product, and nothing is summed", () => {
		const { cacheReadTokens: _absent, ...usage } = USAGE;
		const c = chargeOf(fixture({ usage }));
		expect(c.state).toBe("partial");
		expect(c.lines[2]).toEqual({
			tier: "cacheRead",
			label: "Cache read",
			count: null,
			ratePer1k: 3,
			parts: [],
			utText: null,
			usdText: null,
		});
		// The tiers that can be priced still are.
		expect(utTexts(c)).toEqual(["30", "75", null, "3.75"]);
		expect(c.sumText).toBeNull();
		expect(c.computedUt).toBeNull();
		expect(c.differenceUt).toBeNull();
		expect(c.costUt).toBe(115);
	});

	it("absent is not 0: a tier with no rate has no product either", () => {
		const { outputPer1k: _absent, ...appliedRates } = RATES;
		const c = chargeOf(fixture({ appliedRates }));
		expect(c.state).toBe("partial");
		expect(c.lines[1]).toMatchObject({ count: 500, ratePer1k: null, parts: [], utText: null });
		expect(c.sumText).toBeNull();
		expect(c.computedUt).toBeNull();
		expect(c.differenceUt).toBeNull();
	});

	it("0 is not absent: a recorded count of 0 is priced as 0", () => {
		const c = chargeOf(fixture({ costUt: 109, usage: { ...USAGE, cacheReadTokens: 0 } }));
		expect(c.state).toBe("priced");
		expect(c.lines[2]).toMatchObject({ count: 0, ratePer1k: 3, utText: "0", usdText: "$0.0000" });
		expect(c.lines[2]?.parts).toHaveLength(1);
		expect(c.sumText).toBe("108.75");
		expect(c.computedUt).toBe(109);
		expect(c.differenceUt).toBe(0);
	});

	it("0 is not absent: a recorded rate of 0 is priced as 0", () => {
		const c = chargeOf(fixture({ costUt: 40, appliedRates: { ...RATES, outputPer1k: 0 } }));
		expect(c.state).toBe("priced");
		expect(c.lines[1]).toMatchObject({ count: 500, ratePer1k: 0, utText: "0" });
		expect(c.sumText).toBe("39.75");
		expect(c.differenceUt).toBe(0);
	});

	it("rates only: a cost and rates but no usage is no-counts, with the rates present", () => {
		const c = chargeOf({ costUt: 115, appliedRates: RATES });
		expect(c.state).toBe("no-counts");
		expect(c.lines.map((l) => l.count)).toEqual([null, null, null, null]);
		expect(c.lines.map((l) => l.ratePer1k)).toEqual([30, 150, 3, 37.5]);
		expect(utTexts(c)).toEqual([null, null, null, null]);
		expect(c.sumText).toBeNull();
		expect(c.computedUt).toBeNull();
		expect(c.differenceUt).toBeNull();
		// A usage block that carries none of the four counts is no counts too.
		expect(chargeOf({ costUt: 115, usage: {}, appliedRates: RATES }).state).toBe("no-counts");
		expect(chargeOf({ costUt: 115 }).state).toBe("no-counts");
	});

	it("counts only: one recorded count and no rates is partial, never no-counts", () => {
		const c = chargeOf({ costUt: 115, usage: { outputTokens: 500 } });
		expect(c.state).toBe("partial");
		expect(c.lines.map((l) => l.count)).toEqual([null, 500, null, null]);
		expect(c.lines.map((l) => l.ratePer1k)).toEqual([null, null, null, null]);
	});

	it("a count or rate that is not a usable number is not recorded, and nothing throws", () => {
		for (const inputTokens of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
			const c = chargeOf(fixture({ usage: { ...USAGE, inputTokens } }));
			expect(c.state).toBe("partial");
			expect(c.lines[0]).toMatchObject({ count: null, ratePer1k: 30, parts: [], utText: null });
		}
		for (const inputPer1k of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
			const c = chargeOf(fixture({ appliedRates: { ...RATES, inputPer1k } }));
			expect(c.state).toBe("partial");
			expect(c.lines[0]).toMatchObject({ count: 1000, ratePer1k: null, parts: [], utText: null });
		}
	});

	it("no cost: nothing to add up to, whatever else the record carries", () => {
		const { costUt: _none, ...rest } = fixture();
		const c = chargeOf(rest);
		expect(c.state).toBe("none");
		expect(c.costUt).toBeNull();
		expect(c.sumText).toBeNull();
		expect(c.computedUt).toBeNull();
		expect(c.differenceUt).toBeNull();
		expect(chargeOf({}).state).toBe("none");
	});

	it("version: the pricing table version passes through, and an absent one is null", () => {
		expect(chargeOf(fixture({ pricingTableVersion: "2026-11-02" })).version).toBe("2026-11-02");
		expect(chargeOf(fixture()).version).toBeNull();
	});
});
