import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalize } from "../src/canonical.js";
import { checkCharge, UNKNOWN_CHARGE_FORMULA } from "../src/charge-check.js";
import { GENESIS_HASH } from "../src/constants.js";
import { verifyTransaction } from "../src/index.js";

/**
 * The charge check: a settled `llm_call` event's `cost` against its own counts and rates.
 *
 * The +1 records are the calls the earlier float arithmetic charged one usertoken too high (the golden vectors'
 * `divergent` list, written by core's `charge-oracle.py`). A verifier must pass every one under the formula that
 * priced it, and refuse the same number under the formula that did not.
 */

interface Vector {
	counts: number[];
	rates: number[];
	exact: number;
	float: number;
}
const VECTORS = JSON.parse(
	readFileSync(
		join(import.meta.dirname, "..", "..", "core", "tests", "fixtures", "charge-vectors.json"),
		"utf-8",
	),
) as { divergent: Vector[]; cases: Vector[] };

/** The flat `data` a settled `llm_call` carries, built from one vector's five counts and rates. */
function eventData(v: Vector, cost: number, extra: Record<string, unknown> = {}) {
	const [input, output, read, write5m, write1h] = v.counts as [
		number,
		number,
		number,
		number,
		number,
	];
	const [inRate, outRate, readRate, writeRate, write1hRate] = v.rates as [
		number,
		number,
		number,
		number,
		number,
	];
	return {
		model: "claude-sonnet-4-6",
		transferId: "tx-1",
		cost,
		settled: true,
		usageSource: "provider",
		usage: {
			inputTokens: input,
			outputTokens: output,
			cacheReadTokens: read,
			cacheWriteTokens: write5m + write1h,
		},
		appliedRates: {
			inputPer1k: inRate,
			outputPer1k: outRate,
			cacheReadPer1k: readRate,
			cacheWritePer1k: writeRate,
		},
		...(write1h > 0 ? { cacheWrite1h: { tokens: write1h, ratePer1k: write1hRate } } : {}),
		pricingTableVersion: "t",
		costBasis: "usd-proxy",
		...extra,
	};
}
const llmCall = (data: Record<string, unknown>) => ({ kind: "llm_call", data });

describe("checkCharge: the +1 records of the earlier arithmetic", () => {
	it("passes every one when it carries no formula (it was priced by float-ceil-0)", () => {
		expect(VECTORS.divergent.length).toBe(25);
		for (const v of VECTORS.divergent) {
			const result = checkCharge(llmCall(eventData(v, v.float)));
			expect(result, JSON.stringify(v)).toEqual({ result: "match", formula: "float-ceil-0" });
		}
	});

	it("passes every one when it names float-ceil-0", () => {
		for (const v of VECTORS.divergent) {
			const data = eventData(v, v.float, { chargeFormula: "float-ceil-0" });
			expect(checkCharge(llmCall(data)).result).toBe("match");
		}
	});

	it("REJECTS the same number under exact-ceil-1, and names what the counts add up to", () => {
		for (const v of VECTORS.divergent) {
			const data = eventData(v, v.float, { chargeFormula: "exact-ceil-1" });
			expect(checkCharge(llmCall(data)), JSON.stringify(v)).toEqual({
				result: "mismatch",
				formula: "exact-ceil-1",
				expected: v.exact,
				actual: v.float,
			});
		}
	});

	it("passes the exact figure under exact-ceil-1", () => {
		for (const v of VECTORS.divergent) {
			const data = eventData(v, v.exact, { chargeFormula: "exact-ceil-1" });
			expect(checkCharge(llmCall(data)).result).toBe("match");
		}
	});

	it("refuses the exact figure with no formula: an old record is priced by the old rule", () => {
		const v = VECTORS.divergent[0] as Vector;
		expect(checkCharge(llmCall(eventData(v, v.exact))).result).toBe("mismatch");
	});
});

describe("checkCharge: every ordinary call", () => {
	it("a cost one usertoken too high or too low FAILS under either formula", () => {
		// A record's counts are whole (the governed paths round a report up before it is recorded); a fractional vector is
		// the core's concern, and a record carrying one is not checked.
		for (const v of VECTORS.cases.filter((c) => c.counts.every(Number.isInteger)).slice(0, 300)) {
			for (const formula of ["exact-ceil-1", undefined]) {
				const extra = formula === undefined ? {} : { chargeFormula: formula };
				const own = formula === undefined ? v.float : v.exact;
				expect(checkCharge(llmCall(eventData(v, own, extra))).result).toBe("match");
				expect(checkCharge(llmCall(eventData(v, own + 1, extra))).result).toBe("mismatch");
				if (own > 1)
					expect(checkCharge(llmCall(eventData(v, own - 1, extra))).result).toBe("mismatch");
			}
		}
	});
});

describe("checkCharge: an unknown formula is refused by name", () => {
	it("any other value reports unknown-formula, never float", () => {
		const v = VECTORS.cases[0] as Vector;
		for (const formula of ["exact-ceil-2", "float-ceil-1", "", "EXACT-CEIL-1", 1, null, {}]) {
			const result = checkCharge(llmCall(eventData(v, v.exact, { chargeFormula: formula })));
			expect(result, String(formula)).toEqual({ result: "unknown-formula" });
		}
		expect(UNKNOWN_CHARGE_FORMULA).toBe("UNKNOWN_CHARGE_FORMULA");
	});
});

describe("checkCharge: records that are not checked, with the reason", () => {
	const v = VECTORS.cases[0] as Vector;
	const good = () => eventData(v, v.exact, { chargeFormula: "exact-ceil-1" });
	const reason = (kind: string, data: Record<string, unknown>) => {
		const result = checkCharge({ kind, data });
		expect(result.result).toBe("unchecked");
		return result.result === "unchecked" ? result.reason : "";
	};

	it("a formula this verifier does not know is refused by name even when the record carries no counts, no rates, or was not settled", () => {
		const bare = { ...good(), chargeFormula: "exact-ceil-2" };
		const { usage: _u, ...noUsage } = bare;
		const { appliedRates: _a, ...noRates } = bare;
		for (const data of [
			noUsage,
			noRates,
			{ ...bare, settled: false },
			{ ...bare, costBasis: "nominal" },
		]) {
			expect(checkCharge({ kind: "llm_call", data })).toEqual({ result: "unknown-formula" });
		}
		// controls: with no formula, or a known one, the same gap is only "not checked"
		for (const chargeFormula of [undefined, "float-ceil-0", "exact-ceil-1"]) {
			const { usage: _u2, ...data } = {
				...good(),
				...(chargeFormula === undefined ? {} : { chargeFormula }),
			};
			expect(checkCharge({ kind: "llm_call", data }).result, String(chargeFormula)).toBe(
				"unchecked",
			);
		}
		// and a record that is not an LLM call at all is still not one
		expect(checkCharge({ kind: "other", data: bare }).result).toBe("unchecked");
	});
	it("an estimated record (no counts)", () => {
		const { usage: _u, ...data } = good();
		expect(reason("llm_call", data)).toMatch(/no token counts/);
	});
	it("a record that was not settled (a stream before it settled)", () => {
		expect(reason("llm_call", { ...good(), settled: false })).toMatch(/not settled/);
		const { settled: _s, ...data } = good();
		expect(reason("llm_call", data)).toMatch(/not settled/);
	});
	it("a record from before the rates were recorded", () => {
		const { appliedRates: _a, ...data } = good();
		expect(reason("llm_call", data)).toMatch(/no applied rates/);
	});
	it("a nominal-basis record", () => {
		expect(reason("llm_call", { ...good(), costBasis: "nominal" })).toMatch(/nominal/);
	});
	it("an event that is not an LLM call: a settlement_ambiguous, an action, a failure", () => {
		for (const kind of [
			"settlement_ambiguous",
			"settlement_shortfall",
			"llm_call_failed",
			"action_settled",
		]) {
			expect(reason(kind, good()), kind).toMatch(/not an LLM call/);
		}
	});
	it("a cost that is not a whole number", () => {
		expect(reason("llm_call", { ...good(), cost: 1.5 })).toMatch(/not a whole number/);
		expect(reason("llm_call", { ...good(), cost: "5" })).toMatch(/not a whole number/);
	});
	it("a count or rate that is not a usable number, and a 1-hour share larger than the writes", () => {
		const data = good();
		expect(reason("llm_call", { ...data, usage: { ...data.usage, inputTokens: -1 } })).toMatch(
			/usable/,
		);
		expect(reason("llm_call", { ...data, usage: { ...data.usage, outputTokens: 1.5 } })).toMatch(
			/usable/,
		);
		expect(
			reason("llm_call", { ...data, appliedRates: { ...data.appliedRates, inputPer1k: "30" } }),
		).toMatch(/usable/);
		expect(
			reason("llm_call", { ...data, cacheWrite1h: { tokens: 10 ** 9, ratePer1k: 1 } }),
		).toMatch(/exceeds/);
		expect(reason("llm_call", { ...data, cacheWrite1h: { tokens: 5 } })).toMatch(/1-hour/);
	});
	it("an exact-ceil-1 record holding a rate that formula refuses is not checked", () => {
		const data = good();
		expect(
			reason("llm_call", {
				...data,
				appliedRates: { ...data.appliedRates, inputPer1k: 0.1234567 },
				usage: { ...data.usage, inputTokens: 5 },
			}),
		).toMatch(/cannot be priced exactly/);
	});
});

// ── verifyTransaction: the check on a real chain ──

function chainOf(events: Array<{ kind: string; data: Record<string, unknown> }>): string[] {
	let previousHash = GENESIS_HASH;
	return events.map((evt, i) => {
		const event: Record<string, unknown> = {
			id: `test-${i + 1}`,
			timestamp: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString(),
			previousHash,
			kind: evt.kind,
			actor: "local",
			data: evt.data,
			sequence: i + 1,
		};
		const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
		previousHash = hash;
		return JSON.stringify({ ...event, hash });
	});
}

describe("verifyTransaction: the Charge check row", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "charge-check-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const run = (events: Array<{ kind: string; data: Record<string, unknown> }>) => {
		mkdirSync(join(dir, "audit"), { recursive: true });
		writeFileSync(join(dir, "audit", "events.jsonl"), chainOf(events).join("\n"), "utf-8");
		return verifyTransaction(dir, "tx-1");
	};
	const v = VECTORS.divergent[0] as Vector;

	it("an old +1 record verifies: VERIFIED, no error", () => {
		const result = run([llmCall(eventData(v, v.float))]);
		expect(result.valid).toBe(true);
		expect(result.errors).toEqual([]);
		expect(result.receipt).toMatch(/Charge check \.+ VERIFIED/);
	});

	it("the same number under exact-ceil-1 is invalid, with the MISMATCH row and what the counts add up to", () => {
		const result = run([llmCall(eventData(v, v.float, { chargeFormula: "exact-ceil-1" }))]);
		expect(result.valid).toBe(false);
		expect(result.errors.join("\n")).toContain("charge does not match its counts and rates");
		expect(result.receipt).toMatch(/Charge check \.+ MISMATCH/);
		expect(result.receipt).toContain("The charge under exact-ceil-1 is:");
		expect(result.receipt).toContain(`    ${v.exact} UT`);
	});

	it("under float-ceil-0 the MISMATCH row names that formula and prints the fold's charge, not the exact sum", () => {
		// The first golden vector: the fold charges 322, the exact sum is 321. A record that names the old formula and
		// carries 321 is wrong BY THE OLD RULE, and the figure the row prints is that rule's 322.
		const first = VECTORS.cases[0] as Vector;
		expect([first.float, first.exact]).toEqual([322, 321]);
		for (const extra of [{ chargeFormula: "float-ceil-0" }, {}]) {
			const result = run([llmCall(eventData(first, first.exact, extra))]);
			expect(result.valid).toBe(false);
			expect(result.receipt).toMatch(/Charge check \.+ MISMATCH/);
			expect(result.receipt).toContain("The charge under float-ceil-0 is:");
			expect(result.receipt).toContain("    322 UT");
			expect(result.receipt).not.toContain("    321 UT");
			expect(result.receipt).not.toContain("add up to");
		}
		// and under the exact formula the same record is printed with the exact figure
		const exact = run([llmCall(eventData(first, first.float, { chargeFormula: "exact-ceil-1" }))]);
		expect(exact.receipt).toContain("The charge under exact-ceil-1 is:");
		expect(exact.receipt).toContain("    321 UT");
	});

	it("an unknown formula is invalid and named", () => {
		const result = run([llmCall(eventData(v, v.exact, { chargeFormula: "exact-ceil-9" }))]);
		expect(result.valid).toBe(false);
		expect(result.errors.join("\n")).toContain("UNKNOWN_CHARGE_FORMULA");
		expect(result.receipt).toMatch(/UNKNOWN FORMULA/);
		expect(result.receipt).not.toContain("exact-ceil-9");
	});

	it("a record with no counts is NOT CHECKED and stays valid", () => {
		const result = run([
			{ kind: "llm_call", data: { transferId: "tx-1", model: "m", cost: 5, settled: true } },
		]);
		expect(result.valid).toBe(true);
		expect(result.receipt).toMatch(/Charge check \.+ NOT CHECKED/);
		expect(result.receipt).not.toMatch(/MISMATCH/);
	});

	it("a settlement that turned out ambiguous is judged on the ambiguity, not on its optimistic cost", () => {
		const result = run([
			llmCall(eventData(v, v.exact + 7, { chargeFormula: "exact-ceil-1" })),
			{
				kind: "settlement_ambiguous",
				data: { transferId: "tx-1", model: "m", error: "post failed" },
			},
		]);
		expect(result.status).toBe("AMBIGUOUS");
		expect(result.receipt).not.toMatch(/MISMATCH/);
	});
});
