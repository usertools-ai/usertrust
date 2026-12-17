// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { describe, expect, it } from "vitest";
import { bootKey } from "../src/shared/boot-keys.js";

describe("bootKey", () => {
	it("skips on an ordinary key, Escape and Enter included, while the boot is up", () => {
		for (const key of ["a", "Escape", "Enter", " ", "ArrowDown", "Backspace", "F5"]) {
			expect(bootKey({ key }, false, false)).toBe("skip");
		}
	});

	it("keeps Tab on the link, and Shift+Tab too, wherever focus is", () => {
		expect(bootKey({ key: "Tab" }, false, false)).toBe("focus-off");
		expect(bootKey({ key: "Tab" }, true, false)).toBe("focus-off");
	});

	it("lets Enter and Space press the link when focus is on it, and skips on them elsewhere", () => {
		expect(bootKey({ key: "Enter" }, true, false)).toBe("pass");
		expect(bootKey({ key: " " }, true, false)).toBe("pass");
		expect(bootKey({ key: "Enter" }, false, false)).toBe("skip");
		expect(bootKey({ key: " " }, false, false)).toBe("skip");
	});

	it("leaves a key held with Ctrl, Alt or Meta alone, and a bare modifier or an IME key", () => {
		expect(bootKey({ key: "r", metaKey: true }, false, false)).toBe("pass");
		expect(bootKey({ key: "w", ctrlKey: true }, false, false)).toBe("pass");
		expect(bootKey({ key: "Tab", ctrlKey: true }, false, false)).toBe("pass");
		expect(bootKey({ key: "d", altKey: true }, false, false)).toBe("pass");
		for (const key of ["Shift", "Control", "Alt", "Meta", "CapsLock"]) {
			expect(bootKey({ key }, false, false)).toBe("pass");
		}
		expect(bootKey({ key: "a", isComposing: true }, false, false)).toBe("pass");
	});

	it("passes every key after the end, Tab and Escape included", () => {
		for (const key of ["a", "Escape", "Enter", " ", "Tab", "ArrowDown"]) {
			expect(bootKey({ key }, false, true)).toBe("pass");
			expect(bootKey({ key }, true, true)).toBe("pass");
		}
	});
});
