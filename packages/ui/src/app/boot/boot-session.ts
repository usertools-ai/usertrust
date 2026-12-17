// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The boot's life from start to end, apart from the page: what it listens to, what it writes, when it ends. Everything
 * it touches comes in through `SessionEnv` (the window's listeners, the clock, the two stores, the load of the facts and
 * of the mark, the drawing), so a test can run a whole boot with fakes and look at what is left behind.
 *
 * There is ONE way out, `end`: a key, a click, the link, the end of the run, a facts request that fails, or the page
 * leaving. It runs the teardown, which removes every listener the boot added and cancels every frame and timer, so after
 * the end nothing of the boot is left on the page.
 */

import type { VaultFacts } from "../../shared/api.js";
import {
	BOOT_OFF_KEY,
	BOOT_SEEN_KEY,
	type BootGate,
	bootMayRun,
	type FlagStore,
	writeFlag,
} from "../../shared/boot-gate.js";
import { type BootKeyInput, bootKey } from "../../shared/boot-keys.js";

/** How long the end state is held for a reader who asked for reduced motion. */
export const STILL_MS = 1400;

/** A key event as the boot uses it. */
export type BootKeyEvent = BootKeyInput & { preventDefault(): void; stopPropagation(): void };

/**
 * The events the boot listens to, on the window. `capture` is part of a listener's identity when it is removed. `keyup`
 * is used only after a key has skipped the boot, to know when that key is let go.
 */
export interface ListenerTarget {
	addEventListener(
		type: "keydown" | "keyup",
		listener: (e: BootKeyEvent) => void,
		capture: boolean,
	): void;
	addEventListener(type: "resize", listener: () => void, capture: boolean): void;
	removeEventListener(
		type: "keydown" | "keyup",
		listener: (e: BootKeyEvent) => void,
		capture: boolean,
	): void;
	removeEventListener(type: "resize", listener: () => void, capture: boolean): void;
}

export interface Clock {
	now(): number;
	requestFrame(fn: (now: number) => void): number;
	cancelFrame(id: number): void;
	after(fn: () => void, ms: number): number;
	cancelAfter(id: number): void;
}

/** What the drawing offers the session once the facts and the mark are in. */
export interface Frames {
	/** The whole run, in ms. */
	total: number;
	/** The moment of the finished mark, shown for reduced motion. */
	still: number;
	/** Draws the boot as it is `t` ms into the run, and sets the cover's opacity. */
	paint(t: number): void;
	/** The view changed size: rebuild what depends on it. */
	resize(): void;
}

export interface SessionEnv<M> {
	gate: BootGate;
	target: ListenerTarget;
	session: FlagStore | null;
	local: FlagStore | null;
	clock: Clock;
	/** Whether keyboard focus is on the boot's own link. */
	offFocused(): boolean;
	focusOff(): void;
	/** Takes `?boot=on` out of the address. */
	dropBootParam(): void;
	loadFacts(): Promise<VaultFacts | null>;
	loadMark(): Promise<M | null>;
	/** The drawing for these facts and this mark; null when it cannot be made. */
	build(facts: VaultFacts, mark: M): Frames | null;
	/** Called once, when the boot is over, whichever way. */
	onEnd(): void;
}

export interface BootSession {
	/** A click or tap on the picture. */
	skip(): void;
	/** The link: turns the boot off for good, then ends it. */
	off(): void;
	/** The page is leaving (the component unmounts): the teardown without the end. */
	dispose(): void;
}

export interface Teardown {
	/** Registers `fn`; after the teardown has run it is called at once, so nothing added late is left behind. */
	add(fn: () => void): void;
	/** Runs every registered function, last in first out, once; one that throws does not stop the rest. */
	run(): void;
}

export function createTeardown(): Teardown {
	const fns: (() => void)[] = [];
	let done = false;
	const call = (fn: () => void): void => {
		try {
			fn();
		} catch {
			// A listener that cannot be removed must not leave the others behind.
		}
	};
	return {
		add(fn) {
			if (done) call(fn);
			else fns.push(fn);
		},
		run() {
			if (done) return;
			done = true;
			for (const fn of fns.splice(0).reverse()) call(fn);
		},
	};
}

const NOTHING: BootSession = {
	skip: () => undefined,
	off: () => undefined,
	dispose: () => undefined,
};

export function startBootSession<M>(env: SessionEnv<M>): BootSession {
	const { gate, target, clock } = env;
	if (gate.mode === "skip") return NOTHING;
	if (gate.clearOff) {
		writeFlag(env.local, BOOT_OFF_KEY, false);
		try {
			env.dropBootParam();
		} catch {
			// Taking the parameter out of the address is a tidy-up: the boot goes on without it.
		}
	}
	writeFlag(env.session, BOOT_SEEN_KEY, true);

	let over = false;
	let frame = 0;
	let timer = 0;
	let resizing = 0;
	const teardown = createTeardown();
	teardown.add(() => {
		clock.cancelFrame(frame);
		clock.cancelFrame(resizing);
		clock.cancelAfter(timer);
	});
	const end = (): void => {
		if (over) return;
		over = true;
		teardown.run();
		try {
			env.onEnd();
		} catch {
			// Everything the boot holds is already let go; there is nothing left to undo.
		}
	};

	// Every call from here into the page's loads, its focus and its drawing (loadFacts, loadMark, build, resize, paint,
	// offFocused, focusOff) runs inside `attempt`. A canvas with no height cannot be read, a load can reject: when any of
	// them throws, the boot ends, so the cover lifts and the keys are the desk's again, rather than the cover staying over
	// a boot that has stopped. (`onEnd` and `dropBootParam` are guarded where they are called.)
	const attempt = <T>(call: () => T): { value: T } | null => {
		try {
			return { value: call() };
		} catch {
			end();
			return null;
		}
	};
	const drawn = (draw: () => void): boolean => attempt(draw) !== null;

	// A key that skipped the boot may still be held when the boot is over, and its auto-repeats would then reach the desk,
	// which the press itself did not. The repeats of that one key are consumed until it is let go, or any other key is
	// pressed (a fresh press means it is no longer the one held), or the page leaves.
	let release: (() => void) | null = null;
	// The held key is told by its physical code, which a modifier let go of in between does not change (Shift+A skips as
	// "A", and its repeats then arrive as "a"); a key that reports no code is told by its `key`.
	const keyId = (e: BootKeyEvent): string =>
		e.code !== undefined && e.code !== "" ? `code:${e.code}` : `key:${e.key}`;
	const holdRepeats = (id: string): void => {
		const onRepeat = (e: BootKeyEvent): void => {
			if (keyId(e) === id && e.repeat === true) {
				e.preventDefault();
				e.stopPropagation();
				return;
			}
			if (e.repeat !== true) release?.();
		};
		const onUp = (e: BootKeyEvent): void => {
			if (keyId(e) === id) release?.();
		};
		release = () => {
			release = null;
			try {
				target.removeEventListener("keydown", onRepeat, true);
				target.removeEventListener("keyup", onUp, true);
			} catch {
				// A listener that cannot be removed stays; it consumes only repeats of one key.
			}
		};
		// Both listeners or neither: one that cannot be added takes the other away again, so no repeat is consumed
		// by a hold that has no way to end.
		try {
			target.addEventListener("keyup", onUp, true);
			target.addEventListener("keydown", onRepeat, true);
		} catch {
			release();
		}
	};

	const onKey = (e: BootKeyEvent): void => {
		const verdict = attempt(() => bootKey(e, env.offFocused(), over));
		if (verdict === null || verdict.value === "pass") return;
		e.preventDefault();
		e.stopPropagation();
		if (verdict.value === "focus-off") {
			attempt(() => env.focusOff());
			return;
		}
		const id = keyId(e);
		end();
		try {
			holdRepeats(id);
		} catch {
			// The boot is over; a hold that cannot be set up only means the repeats reach the desk, as before.
		}
	};
	// The capture phase: the boot sees a key before the desk's own listeners do, and consumes the ones it acts on.
	target.addEventListener("keydown", onKey, true);
	teardown.add(() => target.removeEventListener("keydown", onKey, true));

	void (async () => {
		let loaded: [VaultFacts | null, M | null];
		try {
			loaded = await Promise.all([env.loadFacts(), env.loadMark()]);
		} catch {
			return end();
		}
		const [facts, mark] = loaded;
		if (over) return;
		if (facts === null || mark === null || !bootMayRun(facts)) return end();
		// Building the frames sizes the canvas and draws the first dots, so it can throw like a paint does.
		const built = attempt(() => env.build(facts, mark));
		if (built === null || built.value === null) return end();
		const frames = built.value;

		// The time last drawn: resizing a canvas clears it, so the frame on it is drawn again at once, not at the next tick.
		let current = 0;
		const onResize = (): void => {
			clock.cancelFrame(resizing);
			resizing = clock.requestFrame(() => {
				drawn(() => {
					frames.resize();
					frames.paint(gate.mode === "still" ? frames.still : current);
				});
			});
		};
		target.addEventListener("resize", onResize, false);
		teardown.add(() => target.removeEventListener("resize", onResize, false));

		if (gate.mode === "still") {
			if (!drawn(() => frames.paint(frames.still))) return;
			timer = clock.after(end, STILL_MS);
			return;
		}
		const t0 = clock.now();
		const tick = (now: number): void => {
			if (over) return;
			const t = now - t0;
			current = Math.min(t, frames.total);
			if (!drawn(() => frames.paint(current))) return;
			if (t >= frames.total) end();
			else frame = clock.requestFrame(tick);
		};
		frame = clock.requestFrame(tick);
	})();

	return {
		skip: end,
		off() {
			writeFlag(env.local, BOOT_OFF_KEY, true);
			end();
		},
		dispose() {
			over = true;
			teardown.run();
			release?.();
		},
	};
}
