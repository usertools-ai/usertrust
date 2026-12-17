// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Source text with its escape sequences read the way a JavaScript string, template or identifier
 * reads them, so a name written with an escape (`"openai"`, `m\x69nimatch`, `"\155inimatch"`,
 * a name split by a line continuation) appears in it whole.
 *
 * It exists for the tests that scan every source file with the TypeScript parser. Parsing is what
 * those tests cost, so each first asks whether a file could hold what the scan looks for. A scan
 * hit needs a token whose value is a name, and an escape can only change a token's value by being
 * read this way, so a file whose text, read this way, holds no name has no hit. The check may keep
 * a file with no hit (a regex such as `/\d+/` reads as `/d+/`); it must never drop one with a hit.
 * `cook-escapes.test.ts` pins this function to the TypeScript scanner's own reading of every kind
 * of escape.
 *
 * The whole file is read, comments and regular expressions included, with each backslash taking the
 * one character after it: that is how a string reads it, and where the file is not a string it only
 * adds text, never removes a name from a token.
 */
const ESCAPE =
	/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-3][0-7]{0,2}|[4-7][0-7]?|\r\n|[\s\S])/g;

const SINGLE: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };

function cookOne(body: string): string {
	if (body === "\r\n") return "";
	if (body.length === 1) {
		// a line continuation joins the two lines; any other character stands for itself, but for
		// the six that name a control character
		if (body === "\n" || body === "\r" || body === "\u2028" || body === "\u2029") return "";
		if (body >= "0" && body <= "7") return String.fromCharCode(Number.parseInt(body, 8));
		return SINGLE[body] ?? body;
	}
	if (body.startsWith("u{")) {
		const code = Number.parseInt(body.slice(2, -1), 16);
		return code <= 0x10ffff ? String.fromCodePoint(code) : "�";
	}
	if (body[0] === "u" || body[0] === "x") {
		return String.fromCharCode(Number.parseInt(body.slice(1), 16));
	}
	// a legacy octal escape: one to three digits
	return String.fromCharCode(Number.parseInt(body, 8));
}

export function cookEscapes(text: string): string {
	return text.replace(ESCAPE, (_all, body: string) => cookOne(body));
}
