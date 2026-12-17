// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Client detection is duck-typed (AGENTS.md, "Client detection"): no source file under
 * `packages/<pkg>/src` may load a provider SDK at runtime. One exception, and only one: the Google
 * request pipeline (`packages/core/src/google-request.ts`) loads the installed `@google/genai`'s
 * `Models` class, through a variable specifier, to build the exact request the SDK sends.
 *
 * The scanner reads each file's syntax tree, so a type-only import, a comment or a longer string
 * that merely mentions a package (an error message naming `@google/genai`) is not a reference.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { cookEscapes } from "../fixtures/cook-escapes.js";

const PROVIDERS = ["@anthropic-ai/sdk", "openai", "@google/genai"] as const;

/** Is `text` a provider SDK specifier: a package name, or a subpath of one (`<pkg>/<path>`)? */
function isProviderSpecifier(text: string): boolean {
	return PROVIDERS.some((pkg) => text === pkg || text.startsWith(`${pkg}/`));
}

/**
 * The same, for a string that is not in a module position. A bare `"openai"` is also the provider
 * KIND throughout the source (`kind === "openai"`), so it counts only where it is loaded (an import,
 * an export, `import()`, `require()`, or a variable either of those loads); every other provider
 * specifier counts wherever a string or template literal holds exactly it.
 */
function isUnambiguousSpecifier(text: string): boolean {
	return isProviderSpecifier(text) && text !== "openai";
}

interface Hit {
	file: string;
	line: number;
	spec: string;
	how: string;
}

function literalText(node: ts.Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
		? node.text
		: undefined;
}

/**
 * The white space TypeScript skips between a keyword and its parenthesis: JavaScript's `\s`, plus
 * U+0085 and U+200B, which TypeScript reads as white space and `\s` does not.
 */
const GAP = "[\\s\\u0085\\u200B]*";
const LOAD_CALL = new RegExp(`(?:import|require)${GAP}[(?/<]`);

/**
 * Could the scanner report anything in this file? Parsing every source file is what this test
 * costs, so a file is parsed only when it could hold a hit. The filter keeps every file the full
 * parse could have flagged, whether the name is written out or spelled with escapes. It asks two
 * things of the text as written and again of the text with its escapes resolved (`cookEscapes`,
 * pinned to the TypeScript scanner's own reading by `cook-escapes.test.ts`):
 *
 *  - a hit is a string or template literal whose VALUE is a provider specifier, so the text holds
 *    the provider's name (`"open\u0061i"` holds it only resolved, a name split by a line
 *    continuation likewise);
 *  - or a hit is an `import(...)` or `require(...)` whose argument is not a literal, which names no
 *    provider at all: the keyword is followed, past what TypeScript reads as white space, by `(`, by
 *    `?` (`require?.(`), by `<` (`require<T>(`), or by `/` (a comment between the keyword and the
 *    parenthesis). There is no word boundary before the keyword: resolving a line continuation can
 *    glue the keyword to the word before it, and the text as written is asked as well.
 *
 * It may keep a file that holds no hit (a comment that mentions a package); it must never drop one
 * that does. The rows under "the pre-filter keeps every file the scan could report" pin that.
 */
function couldHoldAHit(text: string): boolean {
	return [text, cookEscapes(text)].some(
		(view) => PROVIDERS.some((name) => view.includes(name)) || LOAD_CALL.test(view),
	);
}

/** Every runtime reference to a provider SDK specifier in one source file. */
function scanSource(file: string, text: string): Hit[] {
	// no parent links: nothing below reads `.parent`, and setting them is a second walk of the tree
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
	const hits: Hit[] = [];
	const at = (node: ts.Node, spec: string, how: string): void => {
		const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
		hits.push({ file, line, spec, how });
	};
	/** A file-level or local `const`/`let`/`var` holding a literal: what a dynamic load names. */
	const literals = new Map<string, string>();
	const collect = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
			const value = literalText(node.initializer);
			if (value !== undefined) literals.set(node.name.text, value);
		}
		ts.forEachChild(node, collect);
	};
	collect(source);
	/** Literals already reported in a module position, not to be reported again as a value. */
	const placed = new Set<ts.Node>();

	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) {
			placed.add(node.moduleSpecifier);
			const spec = literalText(node.moduleSpecifier);
			if (
				spec !== undefined &&
				isProviderSpecifier(spec) &&
				node.importClause?.isTypeOnly !== true
			) {
				at(node, spec, "import");
			}
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
			placed.add(node.moduleSpecifier);
			const spec = literalText(node.moduleSpecifier);
			if (spec !== undefined && isProviderSpecifier(spec) && !node.isTypeOnly) {
				at(node, spec, "export");
			}
		} else if (ts.isImportTypeNode(node)) {
			// `typeof import("x")` and `import("x").T`: types only, nothing loaded.
			const argument = node.argument;
			if (ts.isLiteralTypeNode(argument)) placed.add(argument.literal);
		} else if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) && node.expression.text === "require"))
		) {
			const how = node.expression.kind === ts.SyntaxKind.ImportKeyword ? "import()" : "require()";
			const argument = node.arguments[0];
			const spec = literalText(argument);
			if (argument !== undefined) placed.add(argument);
			if (spec !== undefined) {
				if (isProviderSpecifier(spec)) at(node, spec, how);
			} else if (argument !== undefined && ts.isIdentifier(argument)) {
				const value = literals.get(argument.text);
				if (value === undefined) at(node, `<${argument.text}>`, `${how} of an unresolved variable`);
				else if (isProviderSpecifier(value)) at(node, value, `${how} of a variable`);
			} else if (argument !== undefined) {
				at(node, "<expression>", `${how} of an expression`);
			}
		} else if (
			(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
			!placed.has(node) &&
			isUnambiguousSpecifier(node.text)
		) {
			at(node, node.text, "a literal holding a specifier");
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

const repoRoot = join(import.meta.dirname, "..", "..", "..", "..");

/** Every source file under `packages/<pkg>/src`. */
function sourceFiles(): string[] {
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
				files.push(path);
			}
		}
	};
	for (const pkg of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
		if (!pkg.isDirectory()) continue;
		const src = join(repoRoot, "packages", pkg.name, "src");
		try {
			if (readdirSync(src).length > 0) walk(src);
		} catch {
			// a package without a src directory
		}
	}
	return files;
}

/** The one allowed site: google-request.ts loading the installed `@google/genai` by a variable. */
const ALLOWED_FILE = "packages/core/src/google-request.ts";
const isAllowed = (hit: Hit): boolean => hit.file === ALLOWED_FILE && hit.spec === "@google/genai";

const caught: Array<[string, string]> = [
	["a static value import", 'import OpenAI from "openai";'],
	["a named value import", 'import { Models } from "@google/genai";'],
	["a side-effect import", 'import "@anthropic-ai/sdk";'],
	["export * from", 'export * from "openai";'],
	["export { x } from", 'export { GoogleGenAI } from "@google/genai";'],
	["import() of a literal", 'const m = await import("openai");'],
	["require() of a literal", 'const m = require("@anthropic-ai/sdk");'],
	["import() of a variable", 'const s = "openai"; const m = await import(s);'],
	["a variable specifier", 'const specifier = "@google/genai"; const m = await import(specifier);'],
	["a template-literal specifier", "const m = await import(`@anthropic-ai/sdk`);"],
	["a template literal held in a variable", "const s = `@google/genai`;"],
	["a subpath", 'import { x } from "openai/resources/chat";'],
	["a scoped subpath in a string", 'const s = "@anthropic-ai/sdk/resources/messages";'],
	["import() of an unresolved variable", "const m = await import(name);"],
];

/**
 * Files that name a provider only through an escape, or load a module by a call whose argument is
 * not a literal. Each is reported by the scan (asserted below, so a row cannot rot into a fixture the
 * scan ignores), and each must get past the pre-filter.
 */
const escaped: Array<[string, string]> = [
	["a unicode escape in an import specifier", String.raw`import x from "open\u0061i";`],
	["a hex escape in an import specifier", String.raw`import x from "\x6fpenai";`],
	["a unicode escape in a scoped specifier", String.raw`const s = "@goo\u0067le/genai";`],
	["an octal escape in a specifier", String.raw`const s = "@\147oogle/genai";`],
	["an identity escape of a letter in a specifier", String.raw`const s = "@anthropic-ai/\sdk";`],
	["a line continuation inside a specifier", 'const s = "@google/gen\\\nai";'],
	["a unicode escape in a template literal", "const m = await import(`open\\u0061i`);"],
	["an escaped require keyword", String.raw`const m = r\u0065quire(name);`],
	["an escaped import keyword", String.raw`const m = await \u0069mport(name);`],
	["require() of an escaped literal", String.raw`const m = require("@anthropic-ai/\u0073dk");`],
];
const unnamed: Array<[string, string]> = [
	["require() of an unresolved variable", "const m = require(name);"],
	["require() with type arguments", "const m = require<unknown>(name);"],
	["require?.() of an unresolved variable", "const m = require?.(name);"],
	["a comment between import and its parenthesis", "const m = await import /* c */ (name);"],
	["a line comment between require and its parenthesis", "const m = require // c\n(name);"],
	["a line break between import and its parenthesis", "const m = await import\n(name);"],
	[
		"a zero-width space between require and its parenthesis",
		`const m = require${String.fromCharCode(0x200b)}(name);`,
	],
	[
		"a next-line character between require and its parenthesis",
		`const m = require${String.fromCharCode(0x85)}(name);`,
	],
	[
		"a zero-width space between import and its parenthesis",
		`const m = await import${String.fromCharCode(0x200b)}(name);`,
	],
	[
		"a keyword glued to a word by a line continuation in the comment before it",
		'const a = 1; // sdk\\\nimport("open" + "ai");',
	],
];

describe("no source file loads a provider SDK at runtime, but the Google request pipeline", () => {
	describe("the scanner catches every form (planted fixtures)", () => {
		for (const [form, text] of caught) {
			it(`${form} is caught`, () => {
				expect(scanSource("fixture.ts", text).length).toBeGreaterThan(0);
			});
		}

		const ignored: Array<[string, string]> = [
			["a type-only import", 'import type { ClientOptions } from "openai";'],
			["a type-only export", 'export type { Models } from "@google/genai";'],
			["an import type in a type", 'type T = typeof import("@google/genai");'],
			["the provider kind", 'const ok = kind === "openai";'],
			[
				"a message that mentions a package",
				'throw new Error("install @google/genai next to usertrust");',
			],
			["a comment", '// import OpenAI from "openai"\nconst x = 1;'],
			["another package", 'import { x } from "openai-compat";'],
			["a relative import", 'import { x } from "./openai.js";'],
		];
		for (const [form, text] of ignored) {
			it(`${form} is not a runtime reference`, () => {
				expect(scanSource("fixture.ts", text)).toEqual([]);
			});
		}
	});

	describe("the pre-filter keeps every file the scan could report", () => {
		// The filter keeps any file the old parse-everything scan could have flagged, by a literal
		// name, by a name written with an escape, or by a load whose argument is not a literal.
		for (const [form, text] of [...caught, ...escaped, ...unnamed]) {
			it(`${form}: the scan reports it, and the filter keeps it`, () => {
				expect(scanSource("fixture.ts", text).length, "the fixture is reported").toBeGreaterThan(0);
				expect(couldHoldAHit(text)).toBe(true);
			});
		}

		it("every character the TypeScript scanner skips before a parenthesis passes the filter", () => {
			const skipped: string[] = [];
			for (let code = 0; code <= 0xffff; code++) {
				if (code >= 0xd800 && code <= 0xdfff) continue;
				const ch = String.fromCharCode(code);
				const scanner = ts.createScanner(
					ts.ScriptTarget.Latest,
					true,
					ts.LanguageVariant.Standard,
					`r${ch}(`,
				);
				// `r` alone is the identifier (the character is not part of its name) and the next
				// token is the parenthesis: the character was skipped
				if (
					scanner.scan() === ts.SyntaxKind.Identifier &&
					scanner.getTokenText() === "r" &&
					scanner.scan() === ts.SyntaxKind.OpenParenToken
				) {
					skipped.push(ch);
				}
			}
			// the sweep reaches the characters `\s` lacks: it found more than the ASCII ones
			expect(skipped).toContain(String.fromCharCode(0x85));
			expect(skipped).toContain(String.fromCharCode(0x200b));
			expect(skipped.length).toBeGreaterThan(20);
			for (const ch of skipped) {
				const text = `const m = require${ch}(name);`;
				const label = `U+${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
				expect(
					scanSource("fixture.ts", text).length,
					`${label}: the scan reports it`,
				).toBeGreaterThan(0);
				expect(couldHoldAHit(text), `${label}: the filter keeps it`).toBe(true);
			}
		});

		it("a file with no provider name and no dynamic load is dropped (the filter filters)", () => {
			expect(couldHoldAHit('import { x } from "./a.js";\nexport const y = x + 1;\n')).toBe(false);
			expect(couldHoldAHit('import type { T } from "./a.js";\nexport const n = f(1);\n')).toBe(
				false,
			);
		});
	});

	it("the source tree holds no runtime provider reference outside the one allowed site", () => {
		const files = sourceFiles();
		// the walk reaches the source: every package's src, the allowed site among it
		expect(files.length).toBeGreaterThan(100);
		expect(files.map((path) => relative(repoRoot, path).split("\\").join("/"))).toContain(
			ALLOWED_FILE,
		);
		// parse only the files that could hold a hit: the cost of this test is the parse
		const texts = files.map((path) => ({
			file: relative(repoRoot, path).split("\\").join("/"),
			text: readFileSync(path, "utf8"),
		}));
		const candidates = texts.filter(({ text }) => couldHoldAHit(text));
		// the filter is a filter: a pass that keeps every file saves nothing
		expect(candidates.length).toBeLessThan(files.length);
		const hits = candidates.flatMap(({ file, text }) => scanSource(file, text));
		// the scan reaches the allowed site, and nothing else
		expect(hits.filter(isAllowed)).toHaveLength(2);
		expect(hits.filter((hit) => !isAllowed(hit))).toEqual([]);
	});

	it("the allowed site still exists, exactly as allowed: one specifier and the import() that loads it", () => {
		const path = join(repoRoot, ALLOWED_FILE);
		const hits = scanSource(ALLOWED_FILE, readFileSync(path, "utf8")).filter(isAllowed);
		expect(hits.map((hit) => hit.how).sort()).toEqual([
			"a literal holding a specifier",
			"import() of a variable",
		]);
	});
});
