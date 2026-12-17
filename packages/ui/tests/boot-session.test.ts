// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it, vi } from "vitest";
import {
	type BootKeyEvent,
	type Clock,
	createTeardown,
	type Frames,
	type ListenerTarget,
	type SessionEnv,
	STILL_MS,
	startBootSession,
} from "../src/app/boot/boot-session.js";
import type { VaultFacts } from "../src/shared/api.js";
import {
	BOOT_OFF_KEY,
	BOOT_SEEN_KEY,
	type BootGate,
	bootGate,
	type FlagStore,
} from "../src/shared/boot-gate.js";

// The whole boot, run on fakes: the window's listeners, the clock, the two stores and the drawing. What the tests look
// at is what the boot leaves behind (listeners, frames, timers, flags), because the page cannot be driven here.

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

type KeyProbe = BootKeyEvent & { prevented: boolean; stopped: boolean };

function fakeTarget() {
	const entries: { type: string; fn: (e: never) => void; capture: boolean }[] = [];
	/** Every key listener ever added, so a test can deliver a key the page had already dispatched to a listener removed since. */
	const everKeydown: ((e: never) => void)[] = [];
	const same = (a: (typeof entries)[number], type: string, fn: unknown, capture: boolean) =>
		a.type === type && a.fn === fn && a.capture === capture;
	const target = {
		addEventListener(type: string, fn: (e: never) => void, capture: boolean) {
			if (type === "keydown") everKeydown.push(fn);
			if (!entries.some((e) => same(e, type, fn, capture))) entries.push({ type, fn, capture });
		},
		removeEventListener(type: string, fn: (e: never) => void, capture: boolean) {
			const i = entries.findIndex((e) => same(e, type, fn, capture));
			if (i >= 0) entries.splice(i, 1);
		},
	} as unknown as ListenerTarget;
	return {
		target,
		count: (type?: string) => entries.filter((e) => type === undefined || e.type === type).length,
		captures: (type: string) => entries.filter((e) => e.type === type).map((e) => e.capture),
		key(init: { key: string } & Partial<BootKeyEvent>, late = false): KeyProbe {
			const probe: KeyProbe = {
				...init,
				prevented: false,
				stopped: false,
				preventDefault() {
					probe.prevented = true;
				},
				stopPropagation() {
					probe.stopped = true;
				},
			};
			const fns = late ? everKeydown : entries.filter((e) => e.type === "keydown").map((e) => e.fn);
			for (const fn of [...fns]) (fn as (k: KeyProbe) => void)(probe);
			return probe;
		},
		resize() {
			for (const e of [...entries]) if (e.type === "resize") (e.fn as () => void)();
		},
		/** A key let go: delivered to the keyup listeners now on the window. */
		keyup(key: string, code?: string): KeyProbe {
			const probe: KeyProbe = {
				key,
				...(code !== undefined ? { code } : {}),
				prevented: false,
				stopped: false,
				preventDefault() {
					probe.prevented = true;
				},
				stopPropagation() {
					probe.stopped = true;
				},
			};
			for (const e of [...entries]) if (e.type === "keyup") (e.fn as (k: KeyProbe) => void)(probe);
			return probe;
		},
	};
}

function fakeClock() {
	let now = 0;
	let next = 1;
	const frames = new Map<number, (t: number) => void>();
	const timers = new Map<number, { at: number; fn: () => void }>();
	const clock: Clock = {
		now: () => now,
		requestFrame(fn) {
			const id = next++;
			frames.set(id, fn);
			return id;
		},
		cancelFrame: (id) => void frames.delete(id),
		after(fn, ms) {
			const id = next++;
			timers.set(id, { at: now + ms, fn });
			return id;
		},
		cancelAfter: (id) => void timers.delete(id),
	};
	return {
		clock,
		pending: () => frames.size + timers.size,
		/** Moves time on in 16 ms steps, running what is due: timers first, then the frames asked for before the step. */
		advance(ms: number) {
			const end = now + ms;
			while (now < end) {
				now = Math.min(end, now + 16);
				for (const [id, t] of [...timers]) {
					if (t.at > now) continue;
					timers.delete(id);
					t.fn();
				}
				for (const id of [...frames.keys()]) {
					const fn = frames.get(id);
					if (fn === undefined) continue;
					frames.delete(id);
					fn(now);
				}
			}
		},
	};
}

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

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface RigOptions {
	gate?: BootGate;
	facts?: VaultFacts | null | Promise<VaultFacts | null>;
	mark?: object | null;
	frames?: Frames | null;
	/** Replaces any part of the environment, to make a call into it throw or reject. */
	override?: Partial<SessionEnv<object>>;
	session?: FlagStore & { data: Record<string, string> };
	local?: FlagStore & { data: Record<string, string> };
}

function rig(options: RigOptions = {}) {
	const target = fakeTarget();
	const time = fakeClock();
	const session = options.session ?? store();
	const local = options.local ?? store();
	const painted: number[] = [];
	const counts = { resized: 0, ended: 0, focused: 0, dropped: 0, built: 0, factsAsked: 0 };
	const state = { offFocused: false };
	const frames: Frames | null =
		options.frames === undefined
			? {
					total: 3000,
					still: 2500,
					paint: (t) => void painted.push(t),
					resize: () => void counts.resized++,
				}
			: options.frames;
	const session1 = startBootSession<object>({
		gate: options.gate ?? { mode: "run", clearOff: false },
		target: target.target,
		session,
		local,
		clock: time.clock,
		offFocused: () => state.offFocused,
		focusOff: () => void counts.focused++,
		dropBootParam: () => void counts.dropped++,
		loadFacts: () => {
			counts.factsAsked++;
			return Promise.resolve(options.facts === undefined ? healthy() : options.facts);
		},
		loadMark: () => Promise.resolve(options.mark === undefined ? {} : options.mark),
		build: () => {
			counts.built++;
			return frames;
		},
		onEnd: () => void counts.ended++,
		...options.override,
	});
	return { ...target, time, session, local, painted, counts, state, boot: session1 };
}

describe("a boot from start to end", () => {
	it("paints from the start to the end of the run, ends once, and leaves nothing behind", async () => {
		const r = rig();
		expect(r.count()).toBe(1); // the key listener is there from the start; the resize listener once it draws
		await flush();
		expect(r.count("keydown")).toBe(1);
		expect(r.count("resize")).toBe(1);
		expect(r.session.data[BOOT_SEEN_KEY]).toBe("1");
		r.time.advance(2000);
		expect(r.painted.length).toBeGreaterThan(50);
		expect(r.counts.ended).toBe(0);
		r.time.advance(2000);
		expect(r.painted.at(-1)).toBe(3000);
		expect(r.painted).toEqual([...r.painted].sort((a, b) => a - b));
		expect(r.counts.ended).toBe(1);
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
		r.time.advance(1000);
		expect(r.counts.ended).toBe(1);
	});

	it("does nothing for a session that has seen it or a reader who turned it off", async () => {
		const seen = store({ [BOOT_SEEN_KEY]: "1" });
		const off = store({ [BOOT_OFF_KEY]: "1" });
		for (const [session, local] of [
			[seen, store()],
			[store(), off],
		] as const) {
			const gate = bootGate({ search: "", session, local, reducedMotion: false });
			const r = rig({ gate, session, local });
			await flush();
			expect(gate.mode).toBe("skip");
			expect(r.counts.factsAsked).toBe(0);
			expect(r.count()).toBe(0);
			expect(r.time.pending()).toBe(0);
			expect(r.counts.ended).toBe(0);
		}
	});

	it("runs once per session: after a boot the same session's gate says skip", async () => {
		const session = store();
		const local = store();
		const first = bootGate({ search: "", session, local, reducedMotion: false });
		expect(first.mode).toBe("run");
		const r = rig({ gate: first, session, local });
		await flush();
		r.time.advance(5000);
		expect(bootGate({ search: "", session, local, reducedMotion: false }).mode).toBe("skip");
	});

	it("takes ?boot=on out of the address and clears the off flag, only when it was asked for", async () => {
		const local = store({ [BOOT_OFF_KEY]: "1" });
		const asked = rig({ gate: { mode: "run", clearOff: true }, local });
		await flush();
		expect(asked.counts.dropped).toBe(1);
		expect(local.data[BOOT_OFF_KEY]).toBeUndefined();
		const plain = rig();
		await flush();
		expect(plain.counts.dropped).toBe(0);
	});
});

describe("skipping by key", () => {
	it("ends at once on an ordinary key, consumes it, and leaves nothing behind", async () => {
		const r = rig();
		await flush();
		r.time.advance(500);
		const painted = r.painted.length;
		const k = r.key({ key: "a" });
		expect(k.prevented).toBe(true);
		expect(k.stopped).toBe(true);
		expect(r.counts.ended).toBe(1);
		expect(r.count()).toBe(2); // only the hold on the held key: its repeats and its keyup
		r.keyup("a");
		expect(r.count()).toBe(0); // the key listener and the resize listener are gone, and the hold with the key
		expect(r.time.pending()).toBe(0);
		r.time.advance(5000);
		expect(r.painted.length).toBe(painted);
	});

	it("consumes Escape, so the desk's own Escape does not also act", async () => {
		const r = rig();
		await flush();
		const k = r.key({ key: "Escape" });
		expect(k.prevented).toBe(true);
		expect(k.stopped).toBe(true);
		expect(r.counts.ended).toBe(1);
	});

	it("leaves F1 to F12 to the browser while the boot is up, and Escape skips it", async () => {
		const r = rig();
		await flush();
		r.time.advance(100);
		for (let n = 1; n <= 12; n++) {
			const k = r.key({ key: `F${n}` });
			expect(k.prevented, `F${n}`).toBe(false);
			expect(k.stopped, `F${n}`).toBe(false);
		}
		expect(r.counts.ended).toBe(0);
		const esc = r.key({ key: "Escape" });
		expect(esc.prevented).toBe(true);
		expect(esc.stopped).toBe(true);
		expect(r.counts.ended).toBe(1);
	});

	it("listens in the capture phase, ahead of the desk", async () => {
		const r = rig();
		expect(r.captures("keydown")).toEqual([true]);
	});

	it("leaves every key to the desk after the end: Tab and Escape are neither consumed nor redirected", async () => {
		const r = rig();
		await flush();
		r.key({ key: "a" });
		for (const key of ["Tab", "Escape", "Enter", "ArrowDown"]) {
			const k = r.key({ key });
			expect(k.prevented).toBe(false);
			expect(k.stopped).toBe(false);
		}
		expect(r.counts.focused).toBe(0);
		expect(r.counts.ended).toBe(1);
	});

	it("leaves a key to the desk even when it reaches the listener after the end", async () => {
		const r = rig();
		await flush();
		r.key({ key: "a" });
		const late = r.key({ key: "Escape" }, true);
		expect(late.prevented).toBe(false);
		expect(late.stopped).toBe(false);
		expect(r.counts.ended).toBe(1);
	});

	it("does not take a key held with Ctrl or Meta, or a bare modifier", async () => {
		const r = rig();
		await flush();
		for (const init of [
			{ key: "r", metaKey: true },
			{ key: "Shift" },
			{ key: "w", ctrlKey: true },
		]) {
			const k = r.key(init);
			expect(k.prevented).toBe(false);
		}
		expect(r.counts.ended).toBe(0);
	});

	it("skips from the first moment, before the facts have come", async () => {
		let release: (f: VaultFacts) => void = () => undefined;
		const late = new Promise<VaultFacts | null>((resolve) => {
			release = resolve;
		});
		const r = rig({ facts: late });
		r.key({ key: "x" });
		expect(r.counts.ended).toBe(1);
		release(healthy());
		await flush();
		expect(r.counts.built).toBe(0);
		r.keyup("x");
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
	});
});

describe("Tab, the link, the click", () => {
	it("keeps Tab on the link and does not skip, Shift+Tab too", async () => {
		const r = rig();
		await flush();
		for (const shiftKey of [false, true]) {
			const k = r.key({ key: "Tab", ...(shiftKey ? { shiftKey } : {}) } as { key: string });
			expect(k.prevented).toBe(true);
			expect(k.stopped).toBe(true);
		}
		expect(r.counts.focused).toBe(2);
		expect(r.counts.ended).toBe(0);
		r.state.offFocused = true;
		expect(r.key({ key: "Tab" }).prevented).toBe(true);
		expect(r.counts.ended).toBe(0);
	});

	it("lets Enter and Space press the link, and skips on them anywhere else", async () => {
		const r = rig();
		await flush();
		r.state.offFocused = true;
		for (const key of ["Enter", " "]) {
			const k = r.key({ key });
			expect(k.prevented).toBe(false);
			expect(k.stopped).toBe(false);
		}
		expect(r.counts.ended).toBe(0);
		r.state.offFocused = false;
		r.key({ key: "Enter" });
		expect(r.counts.ended).toBe(1);
	});

	it("ends on a click or tap on the picture, and the resize listener goes with it", async () => {
		const r = rig();
		await flush();
		expect(r.count("resize")).toBe(1);
		r.resize(); // a rebuild is asked for and not yet done
		r.boot.skip();
		expect(r.counts.ended).toBe(1);
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
		r.resize();
		r.time.advance(100);
		expect(r.counts.resized).toBe(0);
	});

	it("turns the boot off for good from the link, then ends it", async () => {
		const session = store();
		const local = store();
		const gate = bootGate({ search: "", session, local, reducedMotion: false });
		const r = rig({ gate, session, local });
		await flush();
		r.boot.off();
		expect(local.data[BOOT_OFF_KEY]).toBe("1");
		expect(r.counts.ended).toBe(1);
		expect(r.count()).toBe(0);
		// a new session of the same browser (the session store is empty again) still skips
		expect(bootGate({ search: "", session: store(), local, reducedMotion: false }).mode).toBe(
			"skip",
		);
	});
});

describe("reduced motion", () => {
	it("shows the finished mark once with no frame loop, holds it, and ends without a fade", async () => {
		const gate: BootGate = { mode: "still", clearOff: false };
		const r = rig({ gate });
		await flush();
		expect(r.painted).toEqual([2500]);
		r.time.advance(STILL_MS - 100);
		expect(r.counts.ended).toBe(0);
		expect(r.painted).toEqual([2500]);
		r.time.advance(200);
		expect(r.counts.ended).toBe(1);
		expect(r.painted).toEqual([2500]);
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
	});

	it("rebuilds and shows the finished mark again when the view is resized", async () => {
		const r = rig({ gate: { mode: "still", clearOff: false } });
		await flush();
		r.resize();
		r.resize();
		r.time.advance(16);
		expect(r.counts.resized).toBe(1);
		expect(r.painted).toEqual([2500, 2500]);
	});

	it("still skips by key", async () => {
		const r = rig({ gate: { mode: "still", clearOff: false } });
		await flush();
		r.key({ key: "q" });
		expect(r.counts.ended).toBe(1);
		r.keyup("q");
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
	});
});

describe("a boot that does not run", () => {
	/** [what is wrong, the rig, how many times the drawing is built: only a boot that got that far builds it]. */
	const cases: [string, RigOptions, number][] = [
		["no facts", { facts: null }, 0],
		["no mark", { mark: null }, 0],
		["no drawing", { frames: null }, 1],
		["a chain that does not verify", { facts: healthy({ chainValid: false }) }, 0],
		[
			"a checkpoint record that contradicts itself",
			{ facts: healthy({ mirrorContradictions: 2 }) },
			0,
		],
		[
			"a checkpoint record with a line that cannot be read",
			{ facts: healthy({ mirrorUnreadable: 1 }) },
			0,
		],
		[
			"a checkpoint record that is ahead of the events read",
			{
				facts: healthy({
					newestCheckpoint: { seq: 9, treeSize: 99_999, at: "2026-12-16T10:00:00.000Z" },
					mirrorAhead: true,
				}),
			},
			0,
		],
	];
	for (const [name, options, built] of cases) {
		it(`ends at once with nothing drawn and nothing left behind: ${name}`, async () => {
			const r = rig(options);
			await flush();
			expect(r.painted).toEqual([]);
			expect(r.counts.ended).toBe(1);
			expect(r.count()).toBe(0);
			expect(r.time.pending()).toBe(0);
			expect(r.counts.built).toBe(built);
		});
	}

	it("runs for a vault with no events yet", async () => {
		const r = rig({
			facts: healthy({
				events: 0,
				firstEventAt: null,
				vaultId: null,
				checkpointCount: 0,
				firstCheckpoint: null,
				newestCheckpoint: null,
			}),
		});
		await flush();
		r.time.advance(100);
		expect(r.painted.length).toBeGreaterThan(0);
	});
});

describe("a key held past the end", () => {
	const skipped = async (key = "x") => {
		const r = rig();
		await flush();
		r.time.advance(100);
		const first = r.key({ key });
		expect(first.prevented).toBe(true);
		expect(r.counts.ended).toBe(1);
		return r;
	};

	it("consumes the auto-repeats of the key that skipped, until it is let go", async () => {
		const r = await skipped("x");
		for (let i = 0; i < 5; i++) {
			const rep = r.key({ key: "x", repeat: true });
			expect(rep.prevented).toBe(true);
			expect(rep.stopped).toBe(true);
		}
		expect(r.counts.ended).toBe(1);
	});

	it("lets go of the key at its keyup: nothing is left on the window, and a later repeat is the desk's", async () => {
		const r = await skipped("x");
		expect(r.count()).toBe(2); // the repeat listener and the keyup listener
		r.keyup("x");
		expect(r.count()).toBe(0);
		const rep = r.key({ key: "x", repeat: true });
		expect(rep.prevented).toBe(false);
		expect(rep.stopped).toBe(false);
	});

	it("leaves the repeats of any other key to the desk", async () => {
		const r = await skipped("x");
		const other = r.key({ key: "ArrowDown", repeat: true });
		expect(other.prevented).toBe(false);
		expect(other.stopped).toBe(false);
	});

	it("lets go when any key is pressed afresh, the same key included, and does not consume that press", async () => {
		for (const key of ["a", "x"]) {
			const r = await skipped("x");
			const press = r.key({ key });
			expect(press.prevented).toBe(false);
			expect(press.stopped).toBe(false);
			expect(r.count()).toBe(0);
			expect(r.key({ key: "x", repeat: true }).prevented).toBe(false);
		}
	});

	it("lets go of another key's keyup only for its own key", async () => {
		const r = await skipped("x");
		r.keyup("y");
		expect(r.count()).toBe(2);
		expect(r.key({ key: "x", repeat: true }).prevented).toBe(true);
	});

	it("is let go when the page leaves", async () => {
		const r = await skipped("x");
		r.boot.dispose();
		expect(r.count()).toBe(0);
	});

	it("holds nothing when the boot ends any other way", async () => {
		const ends: [string, (r: ReturnType<typeof rig>) => void][] = [
			["a click on the picture", (r) => r.boot.skip()],
			["the link", (r) => r.boot.off()],
			["the end of the run", (r) => r.time.advance(6000)],
		];
		for (const [name, act] of ends) {
			const r = rig();
			await flush();
			act(r);
			r.time.advance(10);
			const rep = r.key({ key: "x", repeat: true });
			expect(rep.prevented, name).toBe(false);
			expect(r.count(), name).toBe(0);
		}
	});

	it("lets go of the key by its physical code, so a modifier let go of in between does not free its repeats", async () => {
		const r = rig();
		await flush();
		r.time.advance(100);
		// Shift+A: the key reads "A" at the press, "a" once Shift is let go; the code is KeyA throughout.
		expect(r.key({ key: "A", code: "KeyA" }).prevented).toBe(true);
		const rep = r.key({ key: "a", code: "KeyA", repeat: true });
		expect(rep.prevented).toBe(true);
		expect(rep.stopped).toBe(true);
		// Its keyup reads "a" as well, and ends the hold; another key's keyup does not.
		r.keyup("s", "KeyS");
		expect(r.count()).toBe(2);
		r.keyup("a", "KeyA");
		expect(r.count()).toBe(0);
		expect(r.key({ key: "a", code: "KeyA", repeat: true }).prevented).toBe(false);
	});

	it("does not take a different physical key's repeats for the held key's, though they read the same", async () => {
		const r = rig();
		await flush();
		r.time.advance(100);
		r.key({ key: "1", code: "Digit1" });
		const pad = r.key({ key: "1", code: "Numpad1", repeat: true });
		expect(pad.prevented).toBe(false);
	});

	it("goes on when the hold cannot be set up, and takes back what it had added", async () => {
		for (const failing of ["keyup", "keydown"]) {
			const r = rig();
			await flush();
			const real = r.target.addEventListener.bind(r.target) as (...a: unknown[]) => void;
			let armed = false;
			r.target.addEventListener = ((type: string, fn: unknown, capture: boolean) => {
				if (armed && type === failing) throw new Error(`no ${failing}`);
				real(type, fn, capture);
			}) as never;
			armed = true;
			const first = r.key({ key: "x", code: "KeyX" });
			expect(first.prevented, failing).toBe(true);
			expect(r.counts.ended, failing).toBe(1);
			// Nothing is left on the window, so the repeats are the desk's.
			expect(r.count(), failing).toBe(0);
			const rep = r.key({ key: "x", code: "KeyX", repeat: true });
			expect(rep.prevented, failing).toBe(false);
			expect(rep.stopped, failing).toBe(false);
		}
	});
});

describe("a resize during the animation", () => {
	it("draws the frame it had again at once, right after the canvas is rebuilt", async () => {
		const log: string[] = [];
		const r = rig({
			frames: {
				total: 3000,
				still: 2500,
				paint: (t) => void log.push(`paint ${t}`),
				resize: () => void log.push("resize"),
			},
		});
		await flush();
		r.time.advance(500);
		r.resize();
		r.time.advance(16);
		const at = log.indexOf("resize");
		expect(at).toBeGreaterThan(0);
		expect(log[at - 1]).toMatch(/^paint /);
		// resizing clears the canvas, so what comes straight after is a paint of the time last drawn, not of a later one
		expect(log[at + 1]).toBe(log[at - 1]);
		expect(r.counts.ended).toBe(0);
	});
});

describe("a drawing that throws", () => {
	const boom = (): never => {
		throw new Error("the canvas cannot be read");
	};
	const frames = (paint: (t: number) => void, resize = (): void => {}): Frames => ({
		total: 3000,
		still: 2500,
		paint,
		resize,
	});
	/** What an ended boot leaves: the cover lifted, no listener, no frame or timer, and every key the desk's. */
	const leavesNothing = (r: ReturnType<typeof rig>): void => {
		expect(r.counts.ended).toBe(1);
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
		const key = r.key({ key: "a" });
		expect(key.prevented).toBe(false);
		expect(key.stopped).toBe(false);
	};

	it("ends at once when the frames cannot be built", async () => {
		const r = rig({
			override: {
				build: () => {
					throw new Error("the canvas cannot be sized");
				},
			},
		});
		await flush();
		expect(r.painted).toEqual([]);
		leavesNothing(r);
	});

	it("ends at once when the facts request throws or rejects, or the mark cannot be loaded", async () => {
		const cases: Partial<SessionEnv<object>>[] = [
			{ loadFacts: () => Promise.reject(new Error("refused")) },
			{
				loadFacts: () => {
					throw new Error("no fetch");
				},
			},
			{ loadMark: () => Promise.reject(new Error("no mark")) },
		];
		for (const override of cases) {
			const r = rig({ override });
			await flush();
			expect(r.painted).toEqual([]);
			leavesNothing(r);
		}
	});

	it("ends, and lets the key through, when asking where focus is throws", async () => {
		const r = rig({
			override: {
				offFocused: () => {
					throw new Error("no document");
				},
			},
		});
		await flush();
		const k = r.key({ key: "a" });
		expect(k.prevented).toBe(false);
		leavesNothing(r);
	});

	it("ends when moving focus to the link throws on a Tab", async () => {
		const r = rig({
			override: {
				focusOff: () => {
					throw new Error("cannot focus");
				},
			},
		});
		await flush();
		r.key({ key: "Tab" });
		leavesNothing(r);
	});

	it("lets everything go even when lifting the cover throws", async () => {
		const r = rig({
			override: {
				onEnd: () => {
					throw new Error("no cover");
				},
			},
		});
		await flush();
		r.key({ key: "a" });
		r.keyup("a");
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
	});

	it("plays on when taking ?boot=on out of the address throws", async () => {
		const r = rig({
			gate: { mode: "run", clearOff: true },
			override: {
				dropBootParam: () => {
					throw new Error("no history");
				},
			},
		});
		await flush();
		r.time.advance(100);
		expect(r.painted.length).toBeGreaterThan(0);
		expect(r.counts.ended).toBe(0);
	});

	it("ends at once when the first frame cannot be drawn", async () => {
		const r = rig({ frames: frames(boom) });
		await flush();
		r.time.advance(16);
		leavesNothing(r);
	});

	it("ends when a later frame cannot be drawn, and draws no more", async () => {
		let calls = 0;
		const r = rig({
			frames: frames(() => {
				calls++;
				if (calls === 5) boom();
			}),
		});
		await flush();
		r.time.advance(500);
		leavesNothing(r);
		expect(calls).toBe(5);
		r.time.advance(5000);
		expect(calls).toBe(5);
	});

	it("ends when the finished mark cannot be shown under reduced motion", async () => {
		const r = rig({ gate: { mode: "still", clearOff: false }, frames: frames(boom) });
		await flush();
		leavesNothing(r);
	});

	it("ends when a resize repaint cannot be drawn", async () => {
		let calls = 0;
		const r = rig({
			gate: { mode: "still", clearOff: false },
			frames: frames(() => {
				calls++;
				if (calls === 2) boom();
			}),
		});
		await flush();
		r.resize();
		r.time.advance(16);
		leavesNothing(r);
	});

	it("ends when the resize itself throws", async () => {
		const r = rig({ frames: frames(() => {}, boom) });
		await flush();
		r.time.advance(100);
		r.resize();
		r.time.advance(16);
		leavesNothing(r);
	});
});

describe("the page leaving", () => {
	it("removes every listener and cancels every frame and timer, without calling it an end", async () => {
		const r = rig();
		await flush();
		r.time.advance(300);
		expect(r.count()).toBe(2);
		r.boot.dispose();
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
		const painted = r.painted.length;
		r.time.advance(5000);
		expect(r.painted.length).toBe(painted);
		expect(r.counts.ended).toBe(0);
	});

	it("leaves nothing even when it goes before the facts have come", async () => {
		let release: (f: VaultFacts) => void = () => undefined;
		const late = new Promise<VaultFacts | null>((resolve) => {
			release = resolve;
		});
		const r = rig({ facts: late });
		r.boot.dispose();
		release(healthy());
		await flush();
		expect(r.counts.built).toBe(0);
		expect(r.count()).toBe(0);
		expect(r.time.pending()).toBe(0);
	});
});

describe("createTeardown", () => {
	it("runs what was added once, last in first out, and runs what is added after it at once", () => {
		const order: string[] = [];
		const t = createTeardown();
		t.add(() => order.push("a"));
		t.add(() => order.push("b"));
		t.run();
		t.run();
		expect(order).toEqual(["b", "a"]);
		t.add(() => order.push("late"));
		expect(order).toEqual(["b", "a", "late"]);
	});

	it("runs the rest when one throws", () => {
		const fn = vi.fn();
		const t = createTeardown();
		t.add(fn);
		t.add(() => {
			throw new Error("x");
		});
		t.run();
		expect(fn).toHaveBeenCalledTimes(1);
	});
});
