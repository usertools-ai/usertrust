import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The verifier carries a copy of core's exact charge arithmetic, because the auditor's recompute must not import the
 * code it audits. The two files are byte-identical once import lines are dropped, and neither has an import line.
 */
describe("the verifier's copy of the exact arithmetic is the same file", () => {
	it("verify/src/exact.ts equals core/src/ledger/exact.ts once the import lines are dropped", () => {
		const strip = (s: string): string =>
			s
				.split("\n")
				.filter((l) => !l.includes('from "'))
				.join("\n");
		const core = readFileSync(
			join(import.meta.dirname, "..", "..", "core", "src", "ledger", "exact.ts"),
			"utf-8",
		);
		const verify = readFileSync(join(import.meta.dirname, "..", "src", "exact.ts"), "utf-8");
		expect(strip(verify)).toBe(strip(core));
		// ...and it carries no import at all, so there is nothing to drop.
		expect(core.split("\n").filter((l) => l.includes('from "'))).toEqual([]);
	});
});
