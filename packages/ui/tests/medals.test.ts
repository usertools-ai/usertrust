// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import type { CheckpointFact, VaultFacts } from "../src/shared/api.js";
import {
	earnedMedals,
	engravedDate,
	medalAge,
	mirrorProblem,
	shortVaultId,
} from "../src/shared/medals.js";

const cp = (seq: number, treeSize: number, at: string): CheckpointFact => ({ seq, treeSize, at });

function facts(over: Partial<VaultFacts> = {}): VaultFacts {
	return {
		events: 52_835,
		chainValid: true,
		firstEventAt: "2026-11-03T14:05:09.000Z",
		vaultId: "8f3a1c2e-0b7d-4e55-9a10-6c1d2e3f4a5b",
		checkpointCount: 53,
		firstCheckpoint: cp(1, 1000, "2026-11-03T15:00:00.000Z"),
		newestCheckpoint: cp(53, 52_000, "2026-12-16T09:30:00.000Z"),
		checkpointSample: [],
		mirrorUnreadable: 0,
		mirrorContradictions: 0,
		mirrorAhead: false,
		verifyPass: null,
		...over,
	};
}

describe("medalAge", () => {
	it("is new below 1,000 events and an heirloom at 100,000,000", () => {
		expect(medalAge(0)).toBe(0);
		expect(medalAge(999)).toBe(0);
		expect(medalAge(1e8)).toBeCloseTo(1, 6);
		expect(medalAge(1e12)).toBe(1);
	});

	it("is the spec's number for 52,835 events: 34%", () => {
		expect(Math.round(medalAge(52_835) * 100)).toBe(34);
	});

	it("never goes down as events grow, and is a whole fraction for odd input", () => {
		let last = 0;
		for (const n of [1, 10, 100, 1000, 5000, 10_000, 1e5, 1e6, 1e7, 1e8, 1e9]) {
			const a = medalAge(n);
			expect(a).toBeGreaterThanOrEqual(last);
			last = a;
		}
		for (const bad of [-5, Number.NaN, Number.NEGATIVE_INFINITY]) expect(medalAge(bad)).toBe(0);
		expect(medalAge(Number.POSITIVE_INFINITY)).toBe(0);
	});
});

describe("engraving text", () => {
	it("shortens a vault id to four upper-case hex digits, or gives none", () => {
		expect(shortVaultId("8f3a1c2e-0b7d-4e55-9a10-6c1d2e3f4a5b")).toBe("8F3A");
		expect(shortVaultId(null)).toBeNull();
		expect(shortVaultId("zz")).toBeNull();
	});

	it("writes a date in the UTC day of the recorded time", () => {
		expect(engravedDate("2026-11-03T23:59:59.000Z")).toBe("2026 · 11 · 03");
		expect(engravedDate("2026-11-04T01:00:00+02:00")).toBe("2026 · 11 · 03");
		expect(engravedDate("not a time")).toBeNull();
		expect(engravedDate(null)).toBeNull();
	});
});

describe("earnedMedals", () => {
	it("earns nothing from an empty vault or a chain that did not verify", () => {
		expect(earnedMedals(facts({ events: 0, firstEventAt: null }))).toEqual([]);
		expect(earnedMedals(facts({ chainValid: false }))).toEqual([]);
	});

	it("earns Chained alone from a chain with no checkpoint, with no vault line engraved (there is no id)", () => {
		const medals = earnedMedals(
			facts({
				vaultId: null,
				checkpointCount: 0,
				firstCheckpoint: null,
				newestCheckpoint: null,
			}),
		);
		expect(medals.map((m) => m.id)).toEqual(["chained"]);
		expect(medals[0]?.engraving.back.some((l) => l.startsWith("VAULT"))).toBe(false);
		expect(medals[0]?.engraving.back).toContain("EARNED 2026 · 11 · 03");
	});

	it("earns Anchored once the mirror holds a checkpoint, and says it is on this machine", () => {
		const medals = earnedMedals(facts());
		expect(medals.map((m) => m.id)).toEqual(["chained", "anchored"]);
		const [chained, anchored] = medals;
		expect(chained?.caption).toBe("every hash link intact · 52,835 events, live");
		expect(chained?.engraving.front).toEqual(["usertrust", "CHAINED"]);
		expect(chained?.engraving.back).toContain("VAULT 8F3A");
		expect(anchored?.caption).toBe("newest checkpoint #53, on this machine, live");
		expect(anchored?.engraving.front).toContain("VAULT · 8F3A");
		expect(anchored?.engraving.back).toEqual([
			"2026 · 11 · 03",
			"FIRST CHECKPOINT",
			"ON THIS · MACHINE",
		]);
	});

	it("ages each medal from the events since it was earned", () => {
		const [chained, anchored] = earnedMedals(facts());
		expect(chained?.eventsSince).toBe(52_834);
		expect(anchored?.eventsSince).toBe(51_835);
		expect(chained?.age).toBeCloseTo(medalAge(52_834), 10);
		expect(anchored?.age).toBeLessThan(chained?.age ?? 0);
	});

	it("earns no Anchored medal while a checkpoint covers more events than have been read, and says so without calling it a contradiction", () => {
		const past = facts({
			events: 10,
			firstCheckpoint: cp(1, 500, "2026-11-03T15:00:00Z"),
			newestCheckpoint: cp(1, 500, "2026-11-03T15:00:00Z"),
			checkpointCount: 1,
			mirrorAhead: true,
		});
		expect(earnedMedals(past).map((m) => m.id)).toEqual(["chained"]);
		expect(mirrorProblem(past)).toBe(
			"The checkpoint record on this machine is ahead of the events read, so no checkpoint is counted until they reach it.",
		);
		expect(mirrorProblem(past)).not.toContain("disagrees");
		const atEdge = facts({
			events: 500,
			firstCheckpoint: cp(1, 500, "2026-11-03T15:00:00Z"),
			newestCheckpoint: cp(1, 500, "2026-11-03T15:00:00Z"),
			checkpointCount: 1,
		});
		expect(earnedMedals(atEdge).map((m) => m.id)).toEqual(["chained", "anchored"]);
		expect(mirrorProblem(atEdge)).toBeNull();
	});

	it("earns no Anchored medal from a mirror that contradicts itself, and says why", () => {
		const bad = facts({ mirrorContradictions: 1 });
		expect(earnedMedals(bad).map((m) => m.id)).toEqual(["chained"]);
		expect(mirrorProblem(bad)).toContain("disagrees with itself");
	});

	it("engraves FIRST CHECKPOINT, its date and its age only for a mirror that starts at number 1", () => {
		const resumed = facts({
			firstCheckpoint: cp(40, 40_000, "2026-12-01T09:00:00.000Z"),
			checkpointCount: 14,
		});
		const m = earnedMedals(resumed)[1];
		expect(m?.id).toBe("anchored");
		expect(m?.engraving.back).toEqual(["ON THIS · MACHINE"]);
		expect(m?.eventsSince).toBe(0);
		expect(m?.text).not.toContain("first checkpoint");
		const whole = earnedMedals(facts())[1];
		expect(whole?.engraving.back).toContain("FIRST CHECKPOINT");
		expect(whole?.eventsSince).toBe(51_835);
	});

	it("earns Anchored from nothing when any line of the mirror cannot be read, and says why beside the medals", () => {
		const damaged = facts({ mirrorUnreadable: 1 });
		expect(earnedMedals(damaged).map((m) => m.id)).toEqual(["chained"]);
		expect(mirrorProblem(damaged)).toBe(
			"The checkpoint record on this machine cannot be read cleanly, so no checkpoint is counted.",
		);
		expect(mirrorProblem(facts())).toBeNull();
		expect(mirrorProblem(facts({ checkpointCount: 0, firstCheckpoint: null }))).toBeNull();
	});

	it("never earns Verified or Off-machine, and no text claims more than the vault shows", () => {
		const all = earnedMedals(facts());
		expect(all.map((m) => m.id)).not.toContain("verified");
		expect(all.map((m) => m.id)).not.toContain("off-machine");
		for (const m of all) {
			const words = [m.name, m.caption, m.text, ...m.engraving.front, ...m.engraving.back]
				.join(" ")
				.toLowerCase();
			for (const claim of [
				"verified",
				"protected",
				"witnessed",
				"off-machine",
				"off this machine",
			]) {
				expect(words).not.toContain(claim);
			}
			expect(m.text).toContain(m.name);
			expect(m.text).toContain(m.caption);
		}
	});
});
