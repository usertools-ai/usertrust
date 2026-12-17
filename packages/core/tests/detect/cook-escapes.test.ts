// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `cookEscapes` reads escapes the way the TypeScript scanner does. The two scans that parse every
 * source file (`no-runtime-provider-import.test.ts`, `minimatch-default-options.test.ts`) skip a
 * file whose text, read by `cookEscapes`, holds no name they look for. That is sound only while
 * this function agrees with the scanner, so each kind of escape is compared with the scanner's own
 * value for the same text, in a string, in a template literal and (for the ones an identifier may
 * hold) in an identifier.
 */

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { cookEscapes } from "../fixtures/cook-escapes.js";

/** The value TypeScript gives the first string or template literal in `source`. */
function scannerValue(source: string): string | undefined {
	const file = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, false);
	let value: string | undefined;
	const visit = (node: ts.Node): void => {
		if (
			value === undefined &&
			(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
		) {
			value = node.text;
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return value;
}

/** Raw escape text (a backslash and what follows it), as it is written in a source file. */
const ESCAPES: Array<[string, string]> = [
	["a four-digit unicode escape", String.raw`m\u0069nimatch`],
	["a braced unicode escape", String.raw`m\u{69}nimatch`],
	["a braced escape with leading zeros", String.raw`m\u{000069}nimatch`],
	["an astral braced escape", String.raw`a\u{1F600}b`],
	["a hex escape", String.raw`m\x69nimatch`],
	["a one-digit octal escape", String.raw`a\7b`],
	["a two-digit octal escape", String.raw`a\77b`],
	["a three-digit octal escape", String.raw`\155inimatch`],
	["a three-digit octal escape that cannot take a fourth digit", String.raw`\1555`],
	["an octal escape of 4 to 7 takes at most two digits", String.raw`\477`],
	["the NUL escape", String.raw`a\0b`],
	["an identity escape of a letter", String.raw`\mini\match`],
	["an identity escape of 8", String.raw`a\8b`],
	["an identity escape of a dollar sign", String.raw`a\$b`],
	["an escaped backslash", String.raw`a\\b`],
	["an escaped backslash before a unicode escape", String.raw`a\\ib`],
	["an escaped quote", String.raw`a\"b`],
	["a newline escape", String.raw`a\nb`],
	["the other single-character escapes", String.raw`\r\t\b\f\v`],
	["a line continuation", "mini\\\nmatch"],
	["a CRLF line continuation", "mini\\\r\nmatch"],
	["a line continuation on U+2028", "mini\\\u2028match"],
	["a line continuation on U+2029", "mini\\\u2029match"],
	["a short hex escape", String.raw`a\x6b`],
];

describe("cookEscapes reads every kind of escape the way the TypeScript scanner does", () => {
	for (const [kind, raw] of ESCAPES) {
		for (const [where, wrap] of [
			["string", (s: string) => `const s = "${s}";`],
			["template", (s: string) => `const s = \`${s}\`;`],
		] as const) {
			it(`${kind}, in a ${where}`, () => {
				// a row that lost its backslash would compare plain text with itself
				expect(raw, "the row holds an escape").toContain(String.fromCharCode(92));
				const scanner = scannerValue(wrap(raw));
				expect(scanner, "the scanner reads the literal").toBeDefined();
				expect(cookEscapes(raw)).toBe(scanner);
			});
		}
	}

	it("an identifier's unicode escapes read the same", () => {
		for (const raw of [String.raw`m\u0069nimatch`, String.raw`m\u{69}nimatch`]) {
			const file = ts.createSourceFile(
				"probe.ts",
				`const ${raw} = 1;`,
				ts.ScriptTarget.Latest,
				false,
			);
			let name: string | undefined;
			const visit = (node: ts.Node): void => {
				if (name === undefined && ts.isIdentifier(node)) name = node.text;
				ts.forEachChild(node, visit);
			};
			visit(file);
			expect(cookEscapes(raw)).toBe(name);
		}
	});

	it("an invalid escape stays a backslash in the scanner's value, which no name holds", () => {
		// `\ub` and `\u00b` do not compile. The scanner keeps the backslash, so its value is no name;
		// `cookEscapes` may read them differently, since a longer reading only keeps a file the scan
		// then finds clean.
		for (const raw of [String.raw`a\ub`, String.raw`a\u00b`]) {
			expect(scannerValue(`const s = "${raw}";`)).toContain("\\");
		}
	});

	it("text with no backslash is returned as it is", () => {
		const text = 'import { minimatch } from "minimatch";\nexport const f = 1;\n';
		expect(cookEscapes(text)).toBe(text);
	});

	it("a name spelled with escapes is whole after it, and one only held apart by a backslash is not", () => {
		expect(cookEscapes(String.raw`"\u006dinimatch"`)).toContain("minimatch");
		expect(cookEscapes(String.raw`"@goo\u0067le/genai"`)).toContain("@google/genai");
		expect(cookEscapes(String.raw`"mini\\match"`)).not.toContain("minimatch");
	});
});
