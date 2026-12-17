// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * The integrity claims register (docs/claims.json, explained in docs/CLAIMS.md).
 *
 * Public sentences about the audit chain kept saying more than verification
 * does: that a reordered event breaks verification (the verifiers order events
 * by `sequence`), that a shorter but internally consistent chain no longer
 * passes (it does, once `.meta` is rewritten), that the trail is immutable (it
 * is tamper-evident). Each was found by a reader, after it shipped, because
 * nothing tied the sentence to a test that fails when it stops being true.
 *
 * This file is that tie. It checks four things:
 *
 *  (a) every hit of the integrity vocabulary in the documentation sits inside a
 *      registered statement or a registered non-claim, so a new integrity
 *      sentence cannot ship without an entry;
 *  (b) every registered statement is still in its file, word for word, and
 *      every test a claim cites still exists as a literal, unskipped title, so
 *      a register entry cannot outlive what it points at;
 *  (c) no documentation states a denied phrase, each of which is contradicted
 *      by a sentence of LIMITATIONS.md or by a test row, and that contradicting
 *      text must itself still exist;
 *  (d) the claims with no proof yet are listed, printed and capped.
 *
 * What it does NOT do: decide whether a sentence is true. That is the cited
 * test's job, and a reviewer's job when an entry is added. A statement
 * registered against the wrong test passes here. The register makes the claim
 * and its evidence sit next to each other where a reviewer can see both.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const REGISTER = "docs/claims.json";

interface Located {
	file: string;
	text: string;
}
interface Proof {
	file: string;
	test: string;
}
interface Claim {
	id: string;
	kind: "guarantee" | "caveat";
	claim: string;
	statements: Located[];
	proofs: Proof[];
	pending?: string;
}
interface NonClaim extends Located {
	why: string;
}
interface Denied {
	id: string;
	pattern: string;
	why: string;
	contradictedBy: Located;
	pendingCopy?: Located[];
}
interface ScopeEntry {
	file?: string;
	dir?: string;
	ext?: string;
	/** With `dir`: read files exactly this many directories below it (1 for a package README). */
	depth?: number;
	section?: string;
	/**
	 * With `file`: the `### <this>` subsection of EVERY released (dated) section of a changelog. A
	 * released entry is a dated record and is not scanned, but a line may still be added under its
	 * `### Known issues` heading after the release, and that line is new public text.
	 */
	released?: string;
}
interface Register {
	scope: { scan: ScopeEntry[]; exclude: string[]; denied: ScopeEntry[] };
	vocabulary: string[];
	pendingCeiling: number;
	claims: Claim[];
	nonclaims: NonClaim[];
	denied: Denied[];
}

// ---------------------------------------------------------------------------
// The checkers. Pure functions over text, so the fixture rows at the bottom
// can show each one reporting a failure (a checker that cannot fail proves
// nothing).
// ---------------------------------------------------------------------------

/** Whitespace collapsed, so a statement matches across the line wraps of a Markdown paragraph. */
function normalize(text: string): string {
	return text.replace(/\s+/g, " ");
}

/** Every start offset of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number[] {
	const at: number[] = [];
	if (needle === "") return at;
	for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) at.push(i);
	return at;
}

/** The part of a file the vocabulary scan reads: one `## [...]` section of a changelog, or all of it. */
function scannedText(text: string, section: string | undefined): string {
	if (section === undefined) return text;
	const start = text.indexOf(`## ${section}`);
	if (start === -1) throw new Error(`section ${section} not found`);
	const next = text.indexOf("\n## [", start + 1);
	return next === -1 ? text.slice(start) : text.slice(start, next);
}

/**
 * The CHANGELOG guard (scripts/changelog-guard.mjs) decides what a released section may gain: the lines
 * under its `### Known issues` headings. The register reads exactly that, by the guard's own function, so
 * the two cannot disagree about where such a block ends or how many there are.
 */
const guard = (await import(
	pathToFileURL(join(REPO_ROOT, "scripts", "changelog-guard.mjs")).href
)) as {
	releasedKnownIssuesText: (changelog: string) => string;
};

/**
 * The lines a changelog's released sections have under their `### Known issues` headings. Throws when
 * there are none, so a scope that loses what it reads fails here and not silently.
 */
function releasedSubsections(text: string): string {
	const out = guard.releasedKnownIssuesText(text);
	if (out === "") throw new Error("no released section has a `### Known issues` block");
	return out;
}

/** What a scope entry reads of its file: a named section, a subsection of every released section, or all of it. */
function scopeText(text: string, f: { section?: string; released?: string }): string {
	if (f.released !== undefined) {
		// The guard's one rule: the heading is not a setting.
		if (f.released !== "Known issues")
			throw new Error(`unknown released subsection: ${f.released}`);
		return releasedSubsections(text);
	}
	return scannedText(text, f.section);
}

interface Hit {
	word: string;
	context: string;
}

/** Vocabulary hits in `text` that no span in `covered` contains. `text` and spans are normalized. */
function uncoveredHits(text: string, vocabulary: RegExp, covered: string[]): Hit[] {
	const spans = covered.flatMap((c) =>
		occurrences(text, c).map((at) => [at, at + c.length] as const),
	);
	const out: Hit[] = [];
	for (const m of text.matchAll(vocabulary)) {
		const from = m.index;
		const to = from + m[0].length;
		if (spans.some(([s, e]) => s <= from && to <= e)) continue;
		out.push({ word: m[0], context: text.slice(Math.max(0, from - 100), to + 100) });
	}
	return out;
}

/** The `it` / `test` / `describe` call a callee names, with its modifier (`it.skip`, `it.each(...)`). */
function testCall(callee: ts.Expression): { base: string; modifier?: string } | undefined {
	if (ts.isIdentifier(callee)) return { base: callee.text };
	if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
		return { base: callee.expression.text, modifier: callee.name.text };
	}
	// it.each(table)("title"), it.skipIf(cond)("title")
	if (ts.isCallExpression(callee)) return testCall(callee.expression);
	return undefined;
}

/** How many source files `calls` has parsed: the cost of the check below, which a row pins. */
let parses = 0;

/** Every call in a source file, from its syntax tree: code inside comments and strings is not a call. */
function calls(source: string): ts.CallExpression[] {
	parses++;
	const out: ts.CallExpression[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) out.push(node);
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile("cited.test.ts", source, ts.ScriptTarget.Latest, true));
	return out;
}

/**
 * The titles of the `it(...)` / `test(...)` rows a test file declares, skipped and todo rows
 * excluded. A template-literal title is returned as written (`${label}: ...`).
 */
function literalTitles(source: string): Set<string> {
	return titlesIn(calls(source));
}

function titlesIn(callList: ts.CallExpression[]): Set<string> {
	const titles = new Set<string>();
	for (const call of callList) {
		const named = testCall(call.expression);
		if (named === undefined || (named.base !== "it" && named.base !== "test")) continue;
		if (named.modifier === "skip" || named.modifier === "todo" || named.modifier === "skipIf")
			continue;
		const title = call.arguments[0];
		if (title === undefined) continue;
		if (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))
			titles.add(title.text);
		else if (ts.isTemplateExpression(title)) titles.add(title.getText().slice(1, -1));
	}
	return titles;
}

/** A cited file that can stop its rows from running wholesale. */
function disablesRows(source: string): string | undefined {
	return disabledIn(calls(source));
}

function disabledIn(callList: ts.CallExpression[]): string | undefined {
	for (const call of callList) {
		const named = testCall(call.expression);
		if (named === undefined || !["describe", "it", "test"].includes(named.base)) continue;
		if (named.modifier === "skip" || named.modifier === "todo" || named.modifier === "only") {
			return `${named.base}.${named.modifier}(`;
		}
	}
	return undefined;
}

/**
 * What each cited test file declares, for every proof the claims cite: whether it disables its rows
 * wholesale, and the titles of its rows. A file is read and parsed ONCE however many proofs cite it
 * (the register cites 86 proofs in 32 files; parsing per proof parsed each file once per proof and
 * took most of the default 5 s under coverage on a busy runner). `parsed` is how many files this
 * call parsed, so a row can pin that it is one per distinct cited file.
 */
function checkCitedTests(
	claims: readonly Claim[],
	exists: (file: string) => boolean,
	readFile: (file: string) => string,
): { missing: string[]; parsed: number } {
	const missing: string[] = [];
	const before = parses;
	const rows = new Map<string, { disabled: string | undefined; titles: Set<string> }>();
	for (const c of claims) {
		for (const p of c.proofs) {
			if (!exists(p.file)) {
				missing.push(`${c.id}: no file ${p.file}`);
				continue;
			}
			let file = rows.get(p.file);
			if (file === undefined) {
				const callList = calls(readFile(p.file));
				file = { disabled: disabledIn(callList), titles: titlesIn(callList) };
				rows.set(p.file, file);
			}
			if (file.disabled !== undefined) missing.push(`${c.id}: ${p.file} contains ${file.disabled}`);
			if (!file.titles.has(p.test)) missing.push(`${c.id}: ${p.file}: no row "${p.test}"`);
		}
	}
	return { missing, parsed: parses - before };
}

// ---------------------------------------------------------------------------
// Reading the register and the documentation
// ---------------------------------------------------------------------------

function read(rel: string): string {
	return readFileSync(join(REPO_ROOT, rel), "utf-8");
}

/** Files under `dir` ending in `ext`; dependencies and dot-directories are not documentation. */
function walk(dir: string, ext: string, depth?: number): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(REPO_ROOT, dir)).sort()) {
		const rel = `${dir}/${name}`;
		if (statSync(join(REPO_ROOT, rel)).isDirectory()) {
			if (name === "node_modules" || name.startsWith(".") || depth === 0) continue;
			out.push(...walk(rel, ext, depth === undefined ? undefined : depth - 1));
		} else if (name.endsWith(ext) && (depth === undefined || depth === 0)) {
			out.push(rel);
		}
	}
	return out;
}

/** The files a scope names, each with the changelog section to read when it names one. */
function scopeFiles(
	entries: ScopeEntry[],
	exclude: string[],
): { file: string; section?: string; released?: string }[] {
	const out: { file: string; section?: string; released?: string }[] = [];
	for (const e of entries) {
		if (e.file !== undefined) {
			// Not skip-if-missing: a scope that silently loses a file is the defect this file exists for.
			expect(
				existsSync(join(REPO_ROOT, e.file)),
				`${e.file} is in the register's scope but missing`,
			).toBe(true);
			out.push({
				file: e.file,
				...(e.section === undefined ? {} : { section: e.section }),
				...(e.released === undefined ? {} : { released: e.released }),
			});
		} else if (e.dir !== undefined && e.ext !== undefined) {
			for (const f of walk(e.dir, e.ext, e.depth)) out.push({ file: f });
		} else {
			throw new Error(`scope entry names neither a file nor a dir+ext: ${JSON.stringify(e)}`);
		}
	}
	return out.filter((f) => !exclude.includes(f.file));
}

const register = JSON.parse(read(REGISTER)) as Register;
const vocabulary = new RegExp(register.vocabulary.join("|"), "gi");
const scanned = scopeFiles(register.scope.scan, register.scope.exclude);

describe("the integrity claims register", () => {
	it("is well formed: unique ids, known kinds, a proof or a stated reason for none", () => {
		const ids = [...register.claims.map((c) => c.id), ...register.denied.map((d) => d.id)];
		expect(new Set(ids).size, "duplicate ids").toBe(ids.length);
		for (const c of register.claims) {
			expect(c.id, c.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
			expect(["guarantee", "caveat"], c.id).toContain(c.kind);
			expect(c.claim.length, c.id).toBeGreaterThan(0);
			expect(c.statements.length, `${c.id} states nothing`).toBeGreaterThan(0);
			if (c.proofs.length === 0) {
				expect(c.pending, `${c.id} has no proof and no pending reason`).toBeTruthy();
			} else {
				expect(c.pending, `${c.id} has proofs AND a pending reason`).toBeUndefined();
			}
		}
		for (const n of register.nonclaims) expect(n.why.length, n.text).toBeGreaterThan(0);
	});

	it("scans enough of the documentation to mean something", () => {
		expect(scanned.length).toBeGreaterThanOrEqual(20);
		const hits = scanned.reduce(
			(n, f) => n + [...normalize(scopeText(read(f.file), f)).matchAll(vocabulary)].length,
			0,
		);
		expect(hits).toBeGreaterThanOrEqual(100);
	});

	it("(b) every registered statement and non-claim is in its file, word for word", () => {
		const missing: string[] = [];
		const located = [
			...register.claims.flatMap((c) => c.statements.map((s) => ({ ...s, owner: c.id }))),
			...register.nonclaims.map((n) => ({ ...n, owner: "non-claim" })),
			...register.denied.flatMap((d) => (d.pendingCopy ?? []).map((s) => ({ ...s, owner: d.id }))),
		];
		for (const s of located) {
			if (!normalize(read(s.file)).includes(normalize(s.text)))
				missing.push(`${s.owner}: ${s.file}: ${s.text}`);
		}
		expect(missing, "statements no longer in their file: update the register with the doc").toEqual(
			[],
		);
	});

	it("(b) every cited test exists as a literal, unskipped it/test title in its file", () => {
		const { missing, parsed } = checkCitedTests(
			register.claims,
			(file) => existsSync(join(REPO_ROOT, file)),
			read,
		);
		expect(missing).toEqual([]);
		// One parse per distinct cited file, not one per proof.
		const cited = new Set(
			register.claims
				.flatMap((c) => c.proofs.map((p) => p.file))
				.filter((f) => existsSync(join(REPO_ROOT, f))),
		);
		expect(parsed).toBe(cited.size);
	});

	it("(b) a file cited by several proofs is parsed once, and each proof is still checked against it", () => {
		const proof = (test: string): Proof => ({ file: "f.test.ts", test });
		const claim = (id: string, proofs: Proof[]): Claim => ({ id, proofs }) as Claim;
		const src = 'it("a", () => {});\nit("b", () => {});\nit.skip("c", () => {});';
		const reads: string[] = [];
		const out = checkCitedTests(
			[claim("c1", [proof("a"), proof("b")]), claim("c2", [proof("a"), proof("missing")])],
			() => true,
			(file) => {
				reads.push(file);
				return src;
			},
		);
		expect(out.parsed).toBe(1);
		expect(reads).toEqual(["f.test.ts"]);
		// the skipped row disables the file for every proof citing it, and a title the file lacks is reported
		expect(out.missing).toEqual([
			"c1: f.test.ts contains it.skip(",
			"c1: f.test.ts contains it.skip(",
			"c2: f.test.ts contains it.skip(",
			"c2: f.test.ts contains it.skip(",
			'c2: f.test.ts: no row "missing"',
		]);
	});

	it("(a) every integrity-vocabulary hit in the documentation is inside a registered statement or non-claim", () => {
		const unregistered: string[] = [];
		for (const scope of scanned) {
			const { file } = scope;
			const text = normalize(scopeText(read(file), scope));
			const covered = [
				...register.claims.flatMap((c) =>
					c.statements.filter((s) => s.file === file).map((s) => s.text),
				),
				...register.nonclaims.filter((n) => n.file === file).map((n) => n.text),
				...register.denied.flatMap((d) =>
					(d.pendingCopy ?? []).filter((p) => p.file === file).map((p) => p.text),
				),
			].map(normalize);
			for (const h of uncoveredHits(text, vocabulary, covered)) {
				unregistered.push(`${file}: "${h.word}" in ...${h.context}...`);
			}
		}
		expect(
			unregistered,
			"an integrity sentence with no register entry: add it to docs/claims.json with the test that proves it (docs/CLAIMS.md)",
		).toEqual([]);
	});

	it("(a) every non-claim holds a vocabulary hit, so the list cannot fill with dead entries", () => {
		const dead = register.nonclaims.filter(
			(n) => !new RegExp(vocabulary.source, "i").test(normalize(n.text)),
		);
		expect(dead.map((n) => `${n.file}: ${n.text}`)).toEqual([]);
	});

	it("(c) no documentation states a denied phrase, and what contradicts each one still exists", () => {
		const files = scopeFiles(register.scope.denied, []);
		const found: string[] = [];
		const awaiting: string[] = [];
		for (const d of register.denied) {
			const contradiction = normalize(read(d.contradictedBy.file));
			expect(
				contradiction.includes(normalize(d.contradictedBy.text)),
				`${d.id}: the text that contradicts it is gone from ${d.contradictedBy.file}; review the denial`,
			).toBe(true);
			const pattern = new RegExp(d.pattern, "gim");
			for (const scope of files) {
				const { file } = scope;
				const text = normalize(scopeText(read(file), scope));
				const allowed = (d.pendingCopy ?? [])
					.filter((p) => p.file === file)
					.map((p) => normalize(p.text));
				for (const m of text.matchAll(pattern)) {
					const inPending = allowed.some((a) =>
						occurrences(text, a).some(
							(at) => at <= m.index && m.index + m[0].length <= at + a.length,
						),
					);
					(inPending ? awaiting : found).push(`${d.id}: ${file}: ${m[0]}`);
				}
			}
		}
		if (awaiting.length > 0)
			console.info(`denied phrases awaiting a ruling (pending-cam):\n  ${awaiting.join("\n  ")}`);
		expect(found).toEqual([]);
	});

	it("(d) the claims with no proof yet are printed, and their number never grows", () => {
		const pending = register.claims.filter((c) => c.pending !== undefined);
		console.info(
			`claims with no proof yet: ${pending.length}\n  ${pending.map((c) => `${c.id}: ${c.pending}`).join("\n  ")}`,
		);
		expect(pending.length).toBeLessThanOrEqual(register.pendingCeiling);
	});
});

describe("the register's checkers report a failure when there is one (positive controls)", () => {
	it("an unregistered vocabulary hit is reported, and a registered span covers it across a line wrap", () => {
		const doc = normalize("Intro.\nThe log is tamper-evident\nby construction. Pricing is flat.");
		const v = /tamper-evident|immutable/gi;
		expect(uncoveredHits(doc, v, []).map((h) => h.word)).toEqual(["tamper-evident"]);
		expect(
			uncoveredHits(doc, v, [normalize("The log is tamper-evident by\n construction.")]),
		).toEqual([]);
		// A span that holds only part of the hit does not cover it.
		expect(uncoveredHits(doc, v, ["The log is tamper"]).length).toBe(1);
	});

	it("the vocabulary catches each family of wording an overclaim takes, not only the words already seen", () => {
		const overclaims = [
			"The audit log can never be rewritten.",
			"Records cannot be modified.",
			"No one can alter an entry.",
			"Events can't be deleted or erased.",
			"An entry won't ever be changed.",
			"Receipts could not be forged.",
			"Receipts can't be silently altered.",
			"The vault operator cannot retroactively rewrite an entry.",
			"The ledger has never been modified.",
			"No entry has ever been altered.",
			"Entries can\u2019t be altered.",
			"No-one can alter an entry.",
			"Nothing can change a recorded entry.",
			"The trail is unalterable.",
			"Every record is permanent.",
			"Entries are kept forever.",
			"The log is write-once and indelible.",
			"The chain is tamper-proof and immutable.",
		];
		const caught = (s: string) => new RegExp(vocabulary.source, "i").test(normalize(s));
		expect(overclaims.filter((s) => !caught(s))).toEqual([]);
		// Control: wording that only resembles one, with no integrity claim in it.
		expect(
			["Policies can be changed at any time.", "The rewrite is optional."].filter(caught),
		).toEqual([]);
	});

	it("literal titles are found in every quoting style, and skipped or todo rows are not", () => {
		const src = [
			'it("double", () => {});',
			"test('single', () => {});",
			"it(`template ${x}`, () => {});",
			'it("escaped \\"quote\\"", () => {});',
			'it.each([1])("each %s", () => {});',
			'it.skip("skipped", () => {});',
			'it.todo("todo");',
			'it.skipIf(true)("skip-if", () => {});',
			'audit("not a row", () => {});',
			'// it("commented out", () => {});',
			'/* test("block comment", () => {}); */',
			"const s = 'it(\"inside a string\", () => {})';",
		].join("\n");
		const t = literalTitles(src);
		// An it.each title is the literal format string the source holds.
		expect([...t].sort()).toEqual(
			["double", "each %s", 'escaped "quote"', "single", "template ${x}"].sort(),
		);
		expect(disablesRows(src)).toBe("it.skip(");
		expect(disablesRows('describe.only("x", () => {});')).toBe("describe.only(");
		expect(disablesRows('it("x", () => {});')).toBeUndefined();
		// A commented-out skip disables nothing, as a commented-out row proves nothing.
		expect(disablesRows('// it.skip("x", () => {});\nit("x", () => {});')).toBeUndefined();
	});

	it("a line added under a released section's Known issues is scanned; the rest of a released section is not", () => {
		const planted = "- a line added after the release: the trail is tamper-proof.";
		const log = (known2: string[], block1: string[] = []): string =>
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- new",
				"",
				"## [2.0.0] - 2026-02-01",
				"",
				"### Fixed",
				"",
				"- the log was tamper-proof once, a dated record",
				"",
				"### Known issues",
				"",
				"- a limit stated at release",
				...block1,
				"",
				"### Changed",
				"",
				"- a change, a dated record",
				"",
				...known2,
				"",
				"## [1.0.0] - 2026-01-01",
				"",
				"### Known issues",
				"",
				"- an older limit",
				"",
				"### Added",
				"",
				"- the first release, immutable by its own wording",
				"",
			].join("\n");
		const v = /tamper-proof|immutable/gi;
		const hits = (text: string) => uncoveredHits(normalize(text), v, []).map((h) => h.word);

		// The planted line under the first block is read and reported; the dated record around it is not read.
		const reads = releasedSubsections(log([], [planted]));
		expect(hits(reads)).toEqual(["tamper-proof"]);
		expect(reads).toContain("a limit stated at release");
		expect(reads).toContain("an older limit");
		for (const dated of ["a dated record", "the first release", "- new", "a change"]) {
			expect(reads, dated).not.toContain(dated);
		}
		// A registered span covers the planted line, as it covers any line.
		expect(uncoveredHits(normalize(reads), v, [normalize(planted)])).toEqual([]);

		// The guard lets a released section hold a SECOND Known issues block: it is read too.
		expect(hits(releasedSubsections(log(["### Known issues", "", planted])))).toEqual([
			"tamper-proof",
		]);
		// A `#` line inside a fenced example does not end a block: the guard ends it at `###` or `##` only.
		for (const comment of ["# run it twice", "# Note"]) {
			const fenced = log(["### Known issues", "", "```sh", comment, "```", planted]);
			expect(hits(releasedSubsections(fenced)), comment).toEqual(["tamper-proof"]);
		}
		// A `####` heading stays inside the block, as it does for the guard.
		expect(
			hits(releasedSubsections(log(["### Known issues", "", "#### Detail", planted]))),
		).toEqual(["tamper-proof"]);
		// Controls: the same line under another heading is a dated record, and is not read.
		expect(hits(releasedSubsections(log(["### Fixed", "", planted])))).toEqual([]);

		// A scope that finds nothing to read fails, so it cannot lose its subject without a sound.
		expect(() => releasedSubsections("## [Unreleased]\n\n### Known issues\n\n- x\n")).toThrow(
			/no released section/,
		);
		expect(() => releasedSubsections("## [2.0.0] - 2026-02-01\n\n### Fixed\n\n- x\n")).toThrow(
			/no released section/,
		);
	});

	it("a changelog scan reads only the named section", () => {
		const log = "# Changelog\n\n## [Unreleased]\n\nnew\n\n## [1.0.0]\n\nold tamper-proof\n";
		expect(scannedText(log, "[Unreleased]")).toBe("## [Unreleased]\n\nnew\n");
		expect(() => scannedText(log, "[9.9.9]")).toThrow();
	});
});
