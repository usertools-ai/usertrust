import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The verifier carries a copy of core's exact charge arithmetic, because the auditor's recompute must not import the
 * code it audits. The two files are byte-identical, and neither has an import line.
 */
describe("the verifier's copy of the exact arithmetic is the same file", () => {
	const core = readFileSync(
		join(import.meta.dirname, "..", "..", "core", "src", "ledger", "exact.ts"),
		"utf-8",
	);
	const verify = readFileSync(join(import.meta.dirname, "..", "src", "exact.ts"), "utf-8");
	/** Every line that pulls in other code: an import or re-export, the closing line of a multi-line one, a bare side-effect import, a require, a dynamic import. */
	const importLines = (s: string): string[] =>
		s
			.split("\n")
			.filter((l) =>
				[
					/^\s*(import|export)\b.*\bfrom\b/,
					/\bfrom\s*["']/,
					/^\s*import\s*["']/,
					/\brequire\(/,
					/\bimport\(/,
				].some((re) => re.test(l)),
			);

	it("verify/src/exact.ts equals core/src/ledger/exact.ts byte for byte", () => {
		expect(verify).toBe(core);
	});

	it("neither copy has an import line, so the auditor imports nothing it audits", () => {
		expect(importLines(core)).toEqual([]);
		expect(importLines(verify)).toEqual([]);
	});

	it("negative control: each way of importing is seen, and plain code is not", () => {
		const multiLine = ["import {", "\ta,", "\tb,", '} from "./other.js";'].join("\n");
		expect(importLines(multiLine)).toEqual(['} from "./other.js";']);
		expect(importLines('import "./side-effect.js";')).toEqual(['import "./side-effect.js";']);
		expect(importLines("import type { T } from 'x';")).toHaveLength(1);
		expect(importLines('export * from "./y.js";')).toHaveLength(1);
		expect(importLines('const m = require("x");')).toHaveLength(1);
		expect(importLines('const m = await import("x");')).toHaveLength(1);
		expect(importLines("export const A = 1n;\nconst b = a + 1n;")).toEqual([]);
	});
});
