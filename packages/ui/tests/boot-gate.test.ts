// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import type { VaultFacts } from "../src/shared/api.js";
import {
	BOOT_OFF_KEY,
	BOOT_SEEN_KEY,
	bootGate,
	bootMayRun,
	type FlagStore,
	readFlag,
	withoutBootParam,
	writeFlag,
} from "../src/shared/boot-gate.js";

function store(initial: Record<string, string> = {}): FlagStore & { data: Record<string, string> } {
	const data = { ...initial };
	return {
		data,
		getItem: (k) => data[k] ?? null,
		setItem: (k, v) => {
			data[k] = v;
		},
		removeItem: (k) => {
			delete data[k];
		},
	};
}

const refusing: FlagStore = {
	getItem() {
		throw new Error("blocked");
	},
	setItem() {
		throw new Error("blocked");
	},
	removeItem() {
		throw new Error("blocked");
	},
};

const base = { search: "", session: null, local: null, reducedMotion: false } as const;

describe("bootGate", () => {
	it("runs the boot for a first visit", () => {
		expect(bootGate({ ...base, session: store(), local: store() })).toEqual({
			mode: "run",
			clearOff: false,
		});
	});

	it("shows the end state, with no motion, for a reader who asked for reduced motion", () => {
		expect(bootGate({ ...base, reducedMotion: true }).mode).toBe("still");
	});

	it("runs once per session: a session that has seen it skips", () => {
		const session = store({ [BOOT_SEEN_KEY]: "1" });
		expect(bootGate({ ...base, session }).mode).toBe("skip");
	});

	it("never runs for a reader who turned it off, reduced motion or not", () => {
		const local = store({ [BOOT_OFF_KEY]: "1" });
		expect(bootGate({ ...base, local }).mode).toBe("skip");
		expect(bootGate({ ...base, local, reducedMotion: true }).mode).toBe("skip");
	});

	it("?boot=on runs it again and asks for the off flag to be cleared", () => {
		const local = store({ [BOOT_OFF_KEY]: "1" });
		const session = store({ [BOOT_SEEN_KEY]: "1" });
		expect(bootGate({ ...base, search: "?boot=on", local, session })).toEqual({
			mode: "run",
			clearOff: true,
		});
	});

	it("takes only the exact value on; any other value changes nothing", () => {
		const local = store({ [BOOT_OFF_KEY]: "1" });
		for (const search of ["?boot=off", "?boot=1", "?boot=", "?boots=on", "?x=boot=on"]) {
			expect(bootGate({ ...base, search, local }).mode).toBe("skip");
		}
	});

	it("runs when the browser refuses storage, and does not throw", () => {
		expect(bootGate({ ...base, session: refusing, local: refusing }).mode).toBe("run");
	});
});

describe("flags", () => {
	it("reads only the exact value 1", () => {
		expect(readFlag(store({ k: "1" }), "k")).toBe(true);
		for (const v of ["0", "", "true", "yes"]) expect(readFlag(store({ k: v }), "k")).toBe(false);
		expect(readFlag(store(), "k")).toBe(false);
		expect(readFlag(null, "k")).toBe(false);
	});

	it("sets and clears a flag, and ignores a store that throws or is missing", () => {
		const s = store();
		writeFlag(s, "k", true);
		expect(s.data.k).toBe("1");
		writeFlag(s, "k", false);
		expect("k" in s.data).toBe(false);
		expect(() => writeFlag(refusing, "k", true)).not.toThrow();
		expect(() => writeFlag(null, "k", true)).not.toThrow();
	});
});

describe("withoutBootParam", () => {
	it("takes boot=on out and keeps everything else as it was written", () => {
		expect(withoutBootParam("?boot=on")).toBe("");
		expect(withoutBootParam("?boot=on&at=12")).toBe("?at=12");
		expect(withoutBootParam("?at=12&boot=on")).toBe("?at=12");
		expect(withoutBootParam("?a=%20x&boot=on&b=1%2B2")).toBe("?a=%20x&b=1%2B2");
		expect(withoutBootParam("?boot=on&boot=on&x=1")).toBe("?x=1");
	});

	it("leaves an address without it exactly as it is", () => {
		expect(withoutBootParam("")).toBe("");
		expect(withoutBootParam("?at=12")).toBe("?at=12");
		expect(withoutBootParam("?boot=off")).toBe("?boot=off");
		expect(withoutBootParam("?boots=on&xboot=on")).toBe("?boots=on&xboot=on");
	});

	it("takes out exactly what the gate reads as asking for the boot", () => {
		for (const search of [
			"?boot=on",
			"?x=1&boot=on",
			"?boot=%6Fn",
			"?boot=off",
			"?boot",
			"?boot=on%20",
		]) {
			const asked = bootGate({ ...base, local: store({ [BOOT_OFF_KEY]: "1" }), search }).clearOff;
			expect(withoutBootParam(search) !== search).toBe(asked);
		}
	});
});

const healthy = (over: Partial<VaultFacts> = {}): VaultFacts => ({
	events: 52_835,
	chainValid: true,
	firstEventAt: "2026-11-03T14:05:09.000Z",
	vaultId: "8f3a1c2e-0b7d-4e55-9a10-6c1d2e3f4a5b",
	checkpointCount: 2,
	firstCheckpoint: { seq: 1, treeSize: 1000, at: "2026-11-03T15:00:00.000Z" },
	newestCheckpoint: { seq: 2, treeSize: 52_000, at: "2026-12-16T09:30:00.000Z" },
	checkpointSample: [],
	mirrorUnreadable: 0,
	mirrorContradictions: 0,
	mirrorAhead: false,
	verifyPass: null,
	...over,
});

describe("bootMayRun", () => {
	it("runs for a vault whose chain verifies and whose checkpoint record holds up", () => {
		expect(bootMayRun(healthy())).toBe(true);
	});

	it("runs for a vault with no events and no checkpoints yet: a valid chain, nothing claimed", () => {
		expect(
			bootMayRun(
				healthy({
					events: 0,
					firstEventAt: null,
					vaultId: null,
					checkpointCount: 0,
					firstCheckpoint: null,
					newestCheckpoint: null,
				}),
			),
		).toBe(true);
	});

	it("does not run when the chain does not verify", () => {
		expect(bootMayRun(healthy({ chainValid: false }))).toBe(false);
	});

	it("does not run when the checkpoint record contradicts itself, cannot be read, or is ahead of the events read", () => {
		expect(bootMayRun(healthy({ mirrorContradictions: 1 }))).toBe(false);
		expect(bootMayRun(healthy({ mirrorUnreadable: 1 }))).toBe(false);
		expect(bootMayRun(healthy({ mirrorAhead: true }))).toBe(false);
	});
});
