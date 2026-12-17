import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * THE PUBLISHED SCHEMAS ARE A PROMISE, AND THIS IS THE TEST OF IT.
 *
 * The site serves receipt.v1 and receipt.v2 at stable $id URLs, and Exhibit A
 * renders a receipt beside the claim that it is what the SDK returns. Those
 * statements can drift silently: the fixtures are machine-written from a real
 * run, the schemas are hand-maintained, and nothing but this file makes them
 * agree.
 *
 * BOTH versions are checked, because the docs make TWO promises. v2 is the one
 * that DESCRIBES a current receipt — it adds the four-tier `usage` split and
 * the `pricing` block. v1 is FROZEN, and the versioning page states that a
 * v1-only validator keeps accepting current receipts unchanged; that only holds
 * because v1 leaves the receipt root open. So v1 is asserted here too, as the
 * backward-compatibility promise it is. Do not "fix" v1 by teaching it the new
 * fields: a frozen schema that grows properties is no longer frozen, and v2 is
 * the file that exists for exactly this.
 *
 * It caught a real defect. The fixtures used to carry a SYNTHESISED
 * `cost: { estimated, actual }` object where the schema (and the SDK) say
 * `cost` is a scalar number — a receipt shape that has never existed, rendered
 * under the words "the SDK's actual return value".
 *
 * SCOPE OF THE VALIDATOR BELOW. It is a few dozen lines, not a JSON Schema
 * implementation: it covers exactly the keywords receipt.v1 uses (type,
 * required, properties, additionalProperties, oneOf, const, enum, pattern,
 * minimum) and THROWS on any keyword it does not know, so the day the schema
 * grows a construct this cannot check, the test fails loudly instead of
 * quietly passing everything. That is the whole reason it refuses to ignore
 * unknown keywords. No new dependency: the site's dependency budget is
 * @vercel/analytics and tsx, and a validator this small is not worth spending
 * it on.
 */

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const v1Path = join(SITE_ROOT, "public", "schemas", "receipt.v1.schema.json");
const v2Path = join(SITE_ROOT, "public", "schemas", "receipt.v2.schema.json");
const ledgerPath = join(SITE_ROOT, "app", "evidence", "receipt-ledger.json");
const dryRunPath = join(SITE_ROOT, "app", "evidence", "receipt-dryrun.json");

type Json = unknown;
interface Schema {
	type?: string | string[];
	required?: string[];
	properties?: Record<string, Schema>;
	additionalProperties?: boolean;
	oneOf?: Schema[];
	const?: Json;
	enum?: Json[];
	pattern?: string;
	minimum?: number;
	// Annotations — present in the file, irrelevant to validation.
	$schema?: string;
	$id?: string;
	title?: string;
	description?: string;
	format?: string;
	examples?: Json[];
}

const ANNOTATION_KEYS = new Set(["$schema", "$id", "title", "description", "format", "examples"]);
const SUPPORTED_KEYS = new Set([
	"type",
	"required",
	"properties",
	"additionalProperties",
	"oneOf",
	"const",
	"enum",
	"pattern",
	"minimum",
]);

/**
 * JSON Schema's type names, which are not JavaScript's. "integer" is a number
 * with no fractional part, and a number is not automatically an integer — v2
 * declares the token counts as integers precisely because a fractional token
 * count would mean the usage block was computed rather than reported.
 */
function matchesType(value: Json, type: string): boolean {
	switch (type) {
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "number":
			return typeof value === "number";
		default:
			return typeof value === type;
	}
}

/** Best-effort name for an error message. */
function typeOf(value: Json): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Returns the list of violations; empty means valid. */
function validate(value: Json, schema: Schema, path: string): string[] {
	for (const key of Object.keys(schema)) {
		if (!SUPPORTED_KEYS.has(key) && !ANNOTATION_KEYS.has(key)) {
			throw new Error(
				`receipt-schema.test: schema uses keyword "${key}" at ${path}, which this validator does not implement — extend it rather than trusting a pass.`,
			);
		}
	}
	const errors: string[] = [];

	if (schema.oneOf) {
		const matches = schema.oneOf.filter((s) => validate(value, s, path).length === 0);
		if (matches.length !== 1) {
			errors.push(`${path}: matched ${matches.length} oneOf branches, expected exactly 1`);
		}
		return errors;
	}

	if (schema.type !== undefined) {
		const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!allowed.some((t) => matchesType(value, t))) {
			errors.push(`${path}: expected type ${allowed.join("|")}, got ${typeOf(value)}`);
		}
	}
	if (schema.const !== undefined && value !== schema.const) {
		errors.push(`${path}: expected const ${String(schema.const)}, got ${String(value)}`);
	}
	if (schema.enum !== undefined && !schema.enum.includes(value)) {
		errors.push(`${path}: ${String(value)} is not one of ${schema.enum.map(String).join(", ")}`);
	}
	if (schema.pattern !== undefined && typeof value === "string") {
		if (!new RegExp(schema.pattern).test(value)) {
			errors.push(`${path}: "${value}" does not match /${schema.pattern}/`);
		}
	}
	if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum) {
		errors.push(`${path}: ${value} is below minimum ${schema.minimum}`);
	}

	if (typeOf(value) === "object") {
		const obj = value as Record<string, Json>;
		for (const key of schema.required ?? []) {
			if (!(key in obj)) errors.push(`${path}: missing required property "${key}"`);
		}
		for (const [key, child] of Object.entries(obj)) {
			const childSchema = ownProperty(schema.properties, key)
				? schema.properties?.[key]
				: undefined;
			if (childSchema) {
				errors.push(...validate(child, childSchema, `${path}.${key}`));
			} else if (schema.additionalProperties === false) {
				errors.push(`${path}: unexpected property "${key}" (additionalProperties: false)`);
			}
		}
	}
	return errors;
}

const v1 = JSON.parse(readFileSync(v1Path, "utf-8")) as Schema;
const v2 = JSON.parse(readFileSync(v2Path, "utf-8")) as Schema;
const VERSIONS: Array<[string, Schema]> = [
	["v1", v1],
	["v2", v2],
];

for (const [name, schema] of VERSIONS) {
	test(`the published ${name} schema's own examples validate (the validator is not vacuous)`, () => {
		const examples = schema.examples ?? [];
		assert.ok(examples.length > 0, `receipt.${name} must ship at least one example`);
		for (const [i, example] of examples.entries()) {
			assert.deepEqual(validate(example, schema, `${name}.examples[${i}]`), []);
		}
	});
}

test("a receipt missing a required field is REJECTED (the validator has teeth)", () => {
	const example = (v2.examples ?? [])[0] as Record<string, Json>;
	const { cost: _dropped, ...missing } = example;
	assert.ok(validate(missing, v2, "negative").length > 0, "dropping `cost` must fail");
	// And the shape the fixtures used to publish — a cost OBJECT — must fail too.
	const objectCost = { ...example, cost: { estimated: 40, actual: 30 } };
	assert.ok(
		validate(objectCost, v2, "negative").length > 0,
		"a synthesized cost object must fail the published schema",
	);
});

test("v1 stays FROZEN: it must not have grown the v2 additions", () => {
	const v1Props = Object.keys(v1.properties ?? {});
	assert.ok(!v1Props.includes("usage"), "v1 grew `usage` — that is what v2 is for");
	assert.ok(!v1Props.includes("pricing"), "v1 grew `pricing` — that is what v2 is for");
	// And the open root is what makes the compatibility promise true at all.
	assert.notEqual(v1.additionalProperties, false);
});

for (const [name, schema] of VERSIONS) {
	test(`every captured ledger receipt validates against ${name}`, () => {
		const ledger = JSON.parse(readFileSync(ledgerPath, "utf-8")) as {
			captures: Array<{ receipt: Record<string, Json> }>;
		};
		assert.ok(ledger.captures.length > 0, "no captures to validate");
		for (const { receipt } of ledger.captures) {
			assert.deepEqual(validate(receipt, schema, `${name}:${String(receipt.model)}`), []);
		}
	});

	test(`the captured dry-run receipt validates against ${name} too`, () => {
		const dry = JSON.parse(readFileSync(dryRunPath, "utf-8")) as { receipt: Record<string, Json> };
		assert.deepEqual(validate(dry.receipt, schema, `${name}:dryRun`), []);
	});
}

test("the receipt Exhibit A renders is a scalar-cost receipt, four-tier and reconcilable", () => {
	const ledger = JSON.parse(readFileSync(ledgerPath, "utf-8")) as {
		captures: Array<{
			receipt: {
				cost: number;
				usageSource?: string;
				usage?: Record<string, number>;
				pricing?: { appliedRates: Record<string, number>; tableVersion: string };
			};
		}>;
	};
	for (const { receipt } of ledger.captures) {
		assert.equal(typeof receipt.cost, "number");
		assert.equal(receipt.usageSource, "provider");
		const u = receipt.usage;
		const rates = receipt.pricing?.appliedRates;
		assert.ok(u && rates, "a provider-metered receipt must publish both halves of the recompute");
		const recomputed = Math.max(
			1,
			Math.ceil(
				(u.inputTokens * rates.inputPer1k +
					u.outputTokens * rates.outputPer1k +
					u.cacheReadTokens * rates.cacheReadPer1k +
					u.cacheWriteTokens * rates.cacheWritePer1k) /
					1000,
			),
		);
		assert.equal(recomputed, receipt.cost, "four-tier recompute must reproduce the receipt cost");
	}
});

test("a receipt WITH 1-hour cache writes validates under v1 and v2, and its split recompute reproduces cost", () => {
	// `cacheWrite1h` is a ROOT field: `usage` and `pricing.appliedRates` are closed, so a
	// field added inside either would make every existing v2 validator reject the receipt.
	// 100 in, 200 out, 10,000 read, 20,000 written of which 8,000 are 1-HOUR (Sonnet 4.6).
	const receipt: Record<string, Json> = {
		transferId: "tx_1h",
		cost: 993,
		budgetRemaining: 1,
		auditHash: "a".repeat(64),
		chainPath: ".usertrust/audit",
		receiptUrl: null,
		settled: true,
		model: "claude-sonnet-4-6",
		provider: "anthropic",
		timestamp: "2026-10-08T00:00:00.000Z",
		usageSource: "provider",
		usage: {
			inputTokens: 100,
			outputTokens: 200,
			cacheReadTokens: 10_000,
			cacheWriteTokens: 20_000,
		},
		pricing: {
			appliedRates: { inputPer1k: 30, outputPer1k: 150, cacheReadPer1k: 3, cacheWritePer1k: 37.5 },
			tableVersion: "2026-10-07",
		},
		cacheWrite1h: { tokens: 8_000, ratePer1k: 60 },
	};
	for (const [name, schema] of VERSIONS) {
		assert.deepEqual(validate(receipt, schema, `${name}:1h`), [], name);
	}
	// 100x30 + 200x150 + 10,000x3 + (20,000-8,000)x37.5 + 8,000x60, per 1,000, ceil.
	const u = receipt.usage as Record<string, number>;
	const r = (receipt.pricing as { appliedRates: Record<string, number> }).appliedRates;
	const h = receipt.cacheWrite1h as { tokens: number; ratePer1k: number };
	const recomputed = Math.max(
		1,
		Math.ceil(
			(u.inputTokens * r.inputPer1k +
				u.outputTokens * r.outputPer1k +
				u.cacheReadTokens * r.cacheReadPer1k +
				(u.cacheWriteTokens - h.tokens) * r.cacheWritePer1k +
				h.tokens * h.ratePer1k) /
				1000,
		),
	);
	assert.equal(recomputed, receipt.cost);
});

test("a malformed cacheWrite1h is rejected by v2 (negative control: the field is actually checked)", () => {
	const base: Record<string, Json> = {
		transferId: "tx",
		cost: 1,
		budgetRemaining: 1,
		auditHash: "a".repeat(64),
		chainPath: ".usertrust/audit",
		receiptUrl: null,
		settled: true,
		model: "m",
		provider: "anthropic",
		timestamp: "2026-10-08T00:00:00.000Z",
	};
	const v2schema = VERSIONS.find(([n]) => n.includes("v2"))?.[1];
	assert.ok(v2schema, "v2 schema present");
	for (const bad of [
		{ tokens: 0, ratePer1k: 60 },
		{ tokens: 1.5, ratePer1k: 60 },
		{ tokens: 5 },
		{ tokens: 5, ratePer1k: 60, extra: 1 },
		"8000",
	] as Json[]) {
		assert.notDeepEqual(
			validate({ ...base, cacheWrite1h: bad }, v2schema, "bad"),
			[],
			JSON.stringify(bad),
		);
	}
});

test("chargeFormula is a ROOT string: accepted by v1 and v2, and a non-string is rejected by v2", () => {
	const base: Record<string, Json> = {
		transferId: "tx",
		cost: 1,
		budgetRemaining: 1,
		auditHash: "a".repeat(64),
		chainPath: ".usertrust/audit",
		receiptUrl: null,
		settled: true,
		model: "m",
		provider: "anthropic",
		timestamp: "2026-12-01T00:00:00.000Z",
	};
	for (const [name, schema] of VERSIONS) {
		assert.deepEqual(validate({ ...base, chargeFormula: "exact-ceil-1" }, schema, name), [], name);
	}
	const v2schema = VERSIONS.find(([n]) => n.includes("v2"))?.[1];
	assert.ok(v2schema, "v2 schema present");
	for (const bad of [1, null, true, { name: "exact-ceil-1" }, ["exact-ceil-1"]] as Json[]) {
		assert.notDeepEqual(
			validate({ ...base, chargeFormula: bad }, v2schema, "bad"),
			[],
			JSON.stringify(bad),
		);
	}
});

/**
 * THE VERSIONING PROMISE, REPLAYED OVER THE SCHEMA'S OWN HISTORY.
 *
 * The page promises that a published version only gains optional properties, that every receipt usertrust wrote
 * under it stays valid, and that anything which could reject such a receipt gets a new URL. receipt.v2 has been
 * edited in place since it shipped, so the promise is checked against the bytes each release really published
 * (`scripts/fixtures/receipt-v2-history/`, one file per distinct release, plus the file as it stands now). Three
 * checks, and only these: each release's EXAMPLE receipts must be accepted by every later release's schema; a
 * structural check between every release and every later one refuses a newly required, dropped, closed or narrowed
 * property and throws on a keyword it does not know how to compare (or a schema that is not an object); and, the
 * other way round, each release's example receipts must be accepted by every EARLIER release's schema and by
 * receipt.v1, because a receipt written later that an earlier validator refuses (a value added to an enum, a key
 * declared inside a closed object) is the same break seen from the new side. The page promises the first two; the
 * third is the test's own addition and the page does not say it.
 *
 * A release's example receipts are what its own schema ships as `examples`, the same receipt cut down to the
 * required fields, and, from the release that added it, a receipt that carries `cacheWrite1h` (shaped as a release
 * could write it: its usage fields are consistent, the 1-hour share held within `usage.cacheWriteTokens`, as the
 * field's description requires; its cost is not recomputed, because recomputing it here would use the formula
 * under test). Each is first checked against its OWN release's schema, so none of them is a shape that release's
 * schema refuses.
 * They are examples, not every receipt a release wrote: the structural check covers the declared properties, and it
 * names a property newly declared on an open object (the receipt root is one) unless FIRST_WRITTEN says the release
 * that declares it is the first to write it.
 */
const historyDir = join(SITE_ROOT, "scripts", "fixtures", "receipt-v2-history");
/** `v6.0.0` as [6, 0, 0]: the order releases happened in. */
const versionOf = (tag: string): number[] => tag.slice(1).split(".").map(Number);
/** Every release whose schema bytes are kept here, read from the directory so a fixture added as the README says is replayed. */
const HISTORY_TAGS = readdirSync(historyDir)
	.filter((name) => name.endsWith(".schema.json"))
	.map((name) => name.slice(0, -".schema.json".length))
	.sort((a, b) => {
		const [x, y] = [versionOf(a), versionOf(b)];
		for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
		return 0;
	});
const HISTORY: Array<[string, Schema]> = HISTORY_TAGS.map((tag) => [
	tag,
	JSON.parse(readFileSync(join(historyDir, `${tag}.schema.json`), "utf-8")) as Schema,
]);
test("the fixtures folder holds every release the page's history names, in release order", () => {
	// a floor, not the list: a fixture may be added (the README says to), none may go missing or be reordered
	assert.deepEqual(
		HISTORY_TAGS.filter((tag) => ["v3.3.0", "v4.1.0", "v5.0.0", "v5.0.4", "v6.0.0"].includes(tag)),
		["v3.3.0", "v4.1.0", "v5.0.0", "v5.0.4", "v6.0.0"],
	);
	assert.deepEqual(
		HISTORY_TAGS,
		[...HISTORY_TAGS].sort((a, b) => {
			const [x, y] = [versionOf(a), versionOf(b)];
			return (x[0] ?? 0) - (y[0] ?? 0) || (x[1] ?? 0) - (y[1] ?? 0) || (x[2] ?? 0) - (y[2] ?? 0);
		}),
	);
	for (const tag of HISTORY_TAGS)
		assert.match(tag, /^v\d+\.\d+\.\d+$/, "a fixture is named by its release tag");
});

const RELEASED: Array<[string, Schema]> = [...HISTORY, ["current", v2]];

/**
 * The schema every negative control starts from: the bytes v6.0.0 published, a fixture that never changes. A control
 * that started from the current file would fail the day that file gained a value or an example the control assumes is
 * absent, and would then blame a change the page permits.
 */
const BASELINE_TAG = "v6.0.0";
const baselineIndex = HISTORY_TAGS.indexOf(BASELINE_TAG);
assert.ok(
	baselineIndex >= 0,
	`the fixtures folder lacks ${BASELINE_TAG}, which the negative controls start from`,
);
/** The releases up to and including the baseline, for the controls that replay a mutant after them. */
const BASELINE_RELEASES = HISTORY.slice(0, baselineIndex + 1);
const BASELINE = BASELINE_RELEASES[baselineIndex]?.[1] as Schema;

/**
 * -1, 0 or 1: whether release `a` came before, is, or came after release `b`. When either is not a tag (`current`, a
 * mutant's label) the result is NaN, which is never greater than zero, so a name that is not a release is never "later".
 */
function compareTags(a: string, b: string): number {
	const [x, y] = [versionOf(a), versionOf(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return Math.sign((x[i] ?? 0) - (y[i] ?? 0));
	return 0;
}

/**
 * The release that FIRST WROTE each property this file lists, which for these is also the release that declared it.
 * A property newly declared on an open object (the receipt root is one) can reject a receipt an earlier release
 * already wrote, with that key in some other shape, so the history check flags every such declaration. It lets one
 * through only when the release that declares the property is the first to write it, because then no earlier release
 * can have written the key at all. List a property here only when that is true of it, and name the release.
 */
const FIRST_WRITTEN: Record<string, string> = {
	cacheWrite1h: "v4.1.0",
	chargeFormula: "v6.0.0",
};

/** The receipts one release's schema stands for. */
function receiptsWrittenUnder(schema: Schema): Array<[string, Record<string, Json>]> {
	const out: Array<[string, Record<string, Json>]> = [];
	for (const [i, example] of (schema.examples ?? []).entries()) {
		const full = example as Record<string, Json>;
		out.push([`example ${i}`, full]);
		const minimal: Record<string, Json> = {};
		for (const key of schema.required ?? []) minimal[key] = full[key] as Json;
		out.push([`example ${i}, required fields only`, minimal]);
		if (schema.properties?.cacheWrite1h !== undefined && full.usage !== undefined) {
			// The 1-hour share is a SUBSET of usage.cacheWriteTokens (the field's own description), so the variant's
			// cache writes are raised to hold it. The cost is left as the example's and is not recomputed (that would
			// use the formula under test): the variant is a shape, not a priced call. An example with no usage has no
			// cache writes to raise, and a usage object made up for it would be one its own schema refuses.
			const usage = full.usage as Record<string, number>;
			const cacheWriteTokens = Math.max(usage.cacheWriteTokens ?? 0, 8_000);
			out.push([
				`example ${i}, with 1-hour cache writes`,
				{
					...full,
					usage: { ...usage, cacheWriteTokens },
					cacheWrite1h: { tokens: 8_000, ratePer1k: 60 },
				},
			]);
		}
	}
	return out;
}

test("every release's receipts are valid under that release's own schema (the replay is not vacuous)", () => {
	for (const [tag, schema] of RELEASED) {
		const receipts = receiptsWrittenUnder(schema);
		assert.ok(receipts.length >= 2, `${tag}: no receipts to replay`);
		for (const [label, receipt] of receipts) {
			assert.deepEqual(validate(receipt, schema, `${tag}: ${label}`), []);
			// what the schema cannot say: the 1-hour share is part of the cache writes, never more than them
			const oneHour = receipt.cacheWrite1h as { tokens: number } | undefined;
			if (oneHour !== undefined) {
				const written =
					(receipt.usage as Record<string, number> | undefined)?.cacheWriteTokens ?? 0;
				assert.ok(
					oneHour.tokens <= written,
					`${tag}: ${label}: 1-hour share ${oneHour.tokens} exceeds cache writes ${written}`,
				);
			}
		}
	}
});

test("every release's receipt.v2 accepts the example receipts of every earlier release", () => {
	let pairs = 0;
	for (const [i, [earlier, earlierSchema]] of RELEASED.entries()) {
		const receipts = receiptsWrittenUnder(earlierSchema);
		for (const [later, laterSchema] of RELEASED.slice(i + 1)) {
			for (const [label, receipt] of receipts) {
				assert.deepEqual(
					validate(receipt, laterSchema, `${later} reading ${earlier}: ${label}`),
					[],
				);
				pairs++;
			}
		}
	}
	assert.ok(pairs >= 20, `only ${pairs} receipt/schema pairs were replayed`);
});

/** A declared property: an own key, never one inherited from Object.prototype (`constructor`, `toString`). */
function ownProperty(properties: Record<string, Schema> | undefined, key: string): boolean {
	return properties !== undefined && Object.hasOwn(properties, key);
}

/**
 * Every release against every LATER one, not only its neighbour: a change can be harmless step by step and still
 * reject an old receipt overall (a release that opens a closed object, then one that declares a key inside it).
 */
function historyProblems(
	released: Array<[string, Schema]>,
	written: Record<string, string> = FIRST_WRITTEN,
): string[] {
	const out: string[] = [];
	for (const [i, [earlier, was]] of released.entries()) {
		// a property first written by a release AFTER `earlier` cannot be in any receipt `earlier` wrote
		const notYetWritten = (field: string): boolean =>
			Object.hasOwn(written, field) && compareTags(written[field] as string, earlier) > 0;
		for (const [later, now] of released.slice(i + 1)) {
			out.push(...tighterThan(was, now, `${later} after ${earlier}`, notYetWritten));
		}
	}
	return out;
}

/**
 * The reverse replay: every release's example receipts against every EARLIER release's schema and against
 * receipt.v1. Empty if each earlier validator accepts them.
 */
function forwardProblems(released: Array<[string, Schema]>): string[] {
	const out: string[] = [];
	const earlierSchemas = (i: number): Array<[string, Schema]> => [
		["receipt.v1", v1],
		...released.slice(0, i),
	];
	for (const [i, [later, laterSchema]] of released.entries()) {
		for (const [label, receipt] of receiptsWrittenUnder(laterSchema)) {
			for (const [earlier, earlierSchema] of earlierSchemas(i)) {
				out.push(...validate(receipt, earlierSchema, `${earlier} reading ${later}: ${label}`));
			}
		}
	}
	return out;
}

/**
 * Why `later` could reject a receipt `was` accepts, one line per way, empty if it cannot: a new required
 * property, a closed object that was open, a dropped property, a property newly declared on an open object, or any
 * keyword that is tighter than it was. Wording (title, description, examples) is free to change anywhere, inside a
 * `oneOf` branch too; a `format` is not wording, because a validator that loads format checkers enforces it.
 *
 * A property the later schema adds must be optional, and on an open object it is still named: a receipt an earlier
 * release wrote may carry that key already, in another shape. `introduced(field)` says the release that declares it is
 * the first to write it (`field` is the dotted path from the root), and then it is let through.
 */
function tighterThan(
	was: Schema,
	now: Schema,
	path: string,
	introduced: (field: string) => boolean = () => false,
): string[] {
	assertKeywordsKnown(was, path);
	assertKeywordsKnown(now, path);
	return tighterBetween(was, now, path, "", introduced);
}

const WORDING_KEYS = new Set(["$schema", "$id", "title", "description", "examples"]);

/**
 * A copy of a oneOf (or one of its branches) with its wording taken out, so two can be compared for what they
 * accept. Wording is removed only where a schema sits: the keys of a `properties` map are property names, and the
 * values of `const` and `enum` are data, so a property called "description" keeps its name and a const that holds
 * an object with a "title" key is compared whole. Only `properties` and `oneOf` hold schemas among the supported
 * keywords; assertKeywordsKnown refuses any other keyword before this runs.
 */
function withoutWording(fragment: Json): Json {
	if (Array.isArray(fragment)) return fragment.map(withoutWording);
	if (fragment === null || typeof fragment !== "object") return fragment;
	const out: Record<string, Json> = {};
	for (const [key, value] of Object.entries(fragment as Record<string, Json>)) {
		if (WORDING_KEYS.has(key)) continue;
		if (key === "oneOf") out[key] = withoutWording(value);
		else if (key === "properties") {
			out[key] = Object.fromEntries(
				Object.entries(value as Record<string, Json>).map(([name, child]) => [
					name,
					withoutWording(child),
				]),
			);
		} else out[key] = value;
	}
	return out;
}

/**
 * Throws on any keyword this file does not know how to compare, anywhere in the schema (properties and oneOf
 * branches, recursively), on whichever side it sits. A constraint nobody listed would otherwise tighten a property
 * silently, in a place no example receipt walks.
 */
function assertKeywordsKnown(schema: Schema, path: string): void {
	// A boolean schema (`true` accepts anything, `false` nothing) has no keys to look at and the validator skips it, so
	// `false` would reject every receipt carrying the property without a single test noticing.
	if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
		throw new Error(
			`receipt-schema.test: schema at ${path} is ${JSON.stringify(schema)}, not an object, which the history check does not compare: teach tighterThan about it.`,
		);
	}
	for (const key of Object.keys(schema)) {
		if (!SUPPORTED_KEYS.has(key) && !ANNOTATION_KEYS.has(key)) {
			throw new Error(
				`receipt-schema.test: schema uses keyword "${key}" at ${path}, which the history check does not compare: teach tighterThan about it.`,
			);
		}
	}
	// Neither the validator nor the comparison implements a schema-valued additionalProperties (both read it as a
	// boolean), so one would constrain every undeclared key without anything noticing.
	if (
		schema.additionalProperties !== undefined &&
		typeof schema.additionalProperties !== "boolean"
	) {
		throw new Error(
			`receipt-schema.test: schema uses a non-boolean additionalProperties at ${path}, which the history check does not compare: teach tighterThan about it.`,
		);
	}
	for (const [key, child] of Object.entries(schema.properties ?? {})) {
		assertKeywordsKnown(child, `${path}.${key}`);
	}
	for (const [i, branch] of (schema.oneOf ?? []).entries()) {
		assertKeywordsKnown(branch, `${path}.oneOf[${i}]`);
	}
}

function tighterBetween(
	was: Schema,
	now: Schema,
	path: string,
	field: string,
	introduced: (field: string) => boolean,
): string[] {
	const out: string[] = [];
	const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b);
	if (!same(was.type, now.type))
		out.push(`${path}: type ${JSON.stringify(was.type)} is now ${JSON.stringify(now.type)}`);
	if (!same(was.const, now.const)) out.push(`${path}: const changed`);
	if (!same(was.pattern, now.pattern)) out.push(`${path}: pattern changed`);
	// A format is enforced by a validator that loads format checkers (ajv-formats, which the page recommends), so
	// a new or changed one can reject what the earlier one accepted. Dropping a format only widens.
	if (now.format !== undefined && now.format !== was.format) {
		out.push(`${path}: format ${String(was.format)} is now ${now.format}`);
	}
	if (!same(withoutWording(was.oneOf), withoutWording(now.oneOf)))
		out.push(`${path}: oneOf changed`);
	if (
		now.enum !== undefined &&
		(was.enum === undefined || was.enum.some((v) => !now.enum?.includes(v)))
	) {
		out.push(`${path}: enum is narrower`);
	}
	if (now.minimum !== undefined && (was.minimum === undefined || now.minimum > was.minimum)) {
		out.push(`${path}: minimum is higher`);
	}
	if (was.additionalProperties !== false && now.additionalProperties === false) {
		out.push(`${path}: an open object was closed`);
	}
	const wasRequired = new Set(was.required ?? []);
	for (const key of now.required ?? []) {
		if (!wasRequired.has(key)) out.push(`${path}: "${key}" is newly required`);
	}
	// A closed object rejects any key it does not declare, so a key declared on it later is one an earlier validator
	// refuses (new receipt fields go at the root, never inside a closed object).
	if (was.additionalProperties === false) {
		for (const key of Object.keys(now.properties ?? {})) {
			if (!ownProperty(was.properties, key)) {
				out.push(`${path}: "${key}" is newly declared on a closed object`);
			}
		}
	}
	// An open object accepts any key, so declaring one later cannot make an earlier receipt invalid by itself; it can
	// when an earlier release already wrote that key in a shape the declaration refuses.
	if (was.additionalProperties !== false) {
		for (const key of Object.keys(now.properties ?? {})) {
			if (ownProperty(was.properties, key)) continue;
			if (introduced(field === "" ? key : `${field}.${key}`)) continue;
			out.push(
				`${path}: "${key}" is newly declared on an open object (name the release that first wrote it in FIRST_WRITTEN, or leave it undeclared)`,
			);
		}
	}
	for (const [key, wasProp] of Object.entries(was.properties ?? {})) {
		const nowProp = ownProperty(now.properties, key) ? now.properties?.[key] : undefined;
		if (nowProp === undefined) out.push(`${path}: "${key}" was dropped`);
		else {
			const at = field === "" ? key : `${field}.${key}`;
			out.push(...tighterBetween(wasProp, nowProp, `${path}.${key}`, at, introduced));
		}
	}
	return out;
}

test("a published version only gains optional properties: nothing is newly required, dropped, closed or narrowed", () => {
	assert.deepEqual(historyProblems(RELEASED), []);
});

test("every release's example receipts are accepted by every earlier release's schema and by receipt.v1", () => {
	assert.deepEqual(forwardProblems(RELEASED), []);
});

test("negative control: a value added to an enum, used in an example, is refused by every earlier validator", () => {
	const base = BASELINE;
	const mutant = structuredClone(base);
	const meterSchema = (mutant.properties as Record<string, Schema>).meter as Schema;
	const rateSource = (meterSchema.properties as Record<string, Schema>).rateSource as Schema;
	rateSource.enum = [...(rateSource.enum ?? []), "new-source"];
	const example = (mutant.examples as Array<Record<string, Json>>)[0] as Record<string, Json>;
	(example.meter as Record<string, Json>).rateSource = "new-source";
	// the mutant is itself a valid release by its own schema ...
	assert.deepEqual(validate(example, mutant, "mutant"), []);
	// ... and the forward replay names it against v1 and every earlier release
	const problems = forwardProblems([...BASELINE_RELEASES, ["mutant", mutant]]);
	assert.match(
		problems.join("\n"),
		/receipt\.v1 reading mutant: example 0\.meter\.rateSource: new-source is not one of/,
	);
	assert.match(problems.join("\n"), /v6\.0\.0 reading mutant: example 0\.meter\.rateSource/);
	// the structural check alone does not see an added enum value (the replay is what covers it)
	assert.deepEqual(
		historyProblems([
			[BASELINE_TAG, base],
			["mutant", mutant],
		]),
		[],
	);
});

test("negative control: a change that is harmless step by step is still caught against the release before the step", () => {
	const base = BASELINE;
	const opened = structuredClone(base);
	(opened.properties?.usage as Schema).additionalProperties = true;
	const declared = structuredClone(opened);
	(
		((declared.properties as Record<string, Schema>).usage as Schema).properties as Record<
			string,
			Schema
		>
	).foo = {
		type: "string",
	};
	// the key is the first thing the third release writes, so declaring it on what is by then an open object is allowed
	const writtenAtThree = { "usage.foo": "v3.0.0" };
	const introducedAtThree = (field: string): boolean => field in writtenAtThree;
	// each neighbouring step passes: opening a closed object, then declaring a key on what is now an open one
	assert.deepEqual(tighterThan(base, opened, "a"), []);
	assert.deepEqual(tighterThan(opened, declared, "b", introducedAtThree), []);
	// but the first against the last does not: every validator of the first release refuses a receipt carrying usage.foo
	assert.deepEqual(
		historyProblems(
			[
				["v1.0.0", base],
				["v2.0.0", opened],
			],
			writtenAtThree,
		),
		[],
	);
	assert.match(
		historyProblems(
			[
				["v1.0.0", base],
				["v2.0.0", opened],
				["v3.0.0", declared],
			],
			writtenAtThree,
		).join(),
		/v3\.0\.0 after v1\.0\.0.*usage: "foo" is newly declared on a closed object/,
	);
});

test("negative control: a schema that newly requires a property rejects an earlier release's receipt", () => {
	const strict: Schema = { ...v2, required: [...(v2.required ?? []), "chargeFormula"] };
	const [, oldest] = RELEASED[0] as [string, Schema];
	const [, receipt] = receiptsWrittenUnder(oldest)[0] as [string, Record<string, Json>];
	assert.notDeepEqual(validate(receipt, strict, "strict"), []);
	// and the structural check above would have named it
	assert.ok((strict.required ?? []).some((key) => !(oldest.required ?? []).includes(key)));
});

test("negative control: the structural check names each way a later schema could reject an earlier receipt", () => {
	const was = BASELINE;
	const edit = (change: (copy: Schema) => void): string[] => {
		const copy = structuredClone(was);
		change(copy);
		return tighterThan(was, copy, "x");
	};
	assert.deepEqual(tighterThan(was, structuredClone(was), "x"), []);
	assert.match(
		edit((c) => {
			c.required = [...(c.required ?? []), "chargeFormula"];
		}).join(),
		/newly required/,
	);
	assert.match(
		edit((c) => {
			c.additionalProperties = false;
		}).join(),
		/closed/,
	);
	assert.match(
		edit((c) => {
			delete c.properties?.model;
		}).join(),
		/dropped/,
	);
	assert.match(
		edit((c) => {
			(c.properties?.cost as Schema).minimum = 5;
		}).join(),
		/minimum is higher/,
	);
	assert.match(
		edit((c) => {
			(c.properties?.cost as Schema).type = "string";
		}).join(),
		/type/,
	);
	assert.match(
		edit((c) => {
			(c.properties?.provider as Schema).enum = ["anthropic"];
		}).join(),
		/enum is narrower/,
	);
	// a keyword the check does not know is a failure, not a pass, wherever it sits and on whichever side
	assert.ok(was.properties?.chunksDelivered !== undefined);
	const carried = new Set(receiptsWrittenUnder(was).flatMap(([, r]) => Object.keys(r)));
	assert.ok(
		!carried.has("chunksDelivered"),
		"the control needs a property no example receipt carries",
	);
	assert.throws(
		() =>
			edit((c) => {
				(c.properties?.chunksDelivered as Record<string, Json>).maximum = 1;
			}),
		/keyword "maximum" at x\.chunksDelivered/,
	);
	assert.throws(
		() =>
			tighterThan(
				{ properties: { a: { type: "string", maximum: 1 } as Schema } },
				{ properties: { a: { type: "string" } } },
				"x",
			),
		/keyword "maximum" at x\.a/,
	);
	assert.throws(
		() =>
			tighterThan(
				{ oneOf: [{ type: "string" }] },
				{ oneOf: [{ type: "string", maximum: 1 } as Schema] },
				"x",
			),
		/keyword "maximum" at x\.oneOf\[0\]/,
	);
	// a schema-valued additionalProperties is refused too, at the root, on a property, and on the earlier side
	for (const where of ["root", "property"]) {
		assert.throws(
			() =>
				edit((c) => {
					const target = where === "root" ? c : (c.properties?.meter as Schema);
					(target as Record<string, Json>).additionalProperties = { maximum: 1 };
				}),
			/non-boolean additionalProperties at x/,
			where,
		);
	}
	assert.throws(
		() =>
			tighterThan(
				{ additionalProperties: { maximum: 1 } as unknown as boolean },
				{ additionalProperties: true },
				"x",
			),
		/non-boolean additionalProperties at x/,
	);
	assert.deepEqual(
		edit((c) => {
			c.additionalProperties = true;
		}),
		[],
	);
	assert.throws(
		() =>
			edit((c) => {
				(c.properties as Record<string, Schema>).extra = { maxLength: 3 } as Schema;
			}),
		/keyword "maxLength" at x\.extra/,
	);
	// a format that is changed or added is named; one that is dropped, or kept, is not
	const timestamp = (c: Schema): Schema => c.properties?.timestamp as Schema;
	assert.match(
		edit((c) => {
			timestamp(c).format = "uuid";
		}).join(),
		/timestamp: format date-time is now uuid/,
	);
	assert.match(
		edit((c) => {
			(c.properties?.transferId as Schema).format = "uuid";
		}).join(),
		/transferId: format undefined is now uuid/,
	);
	assert.deepEqual(
		edit((c) => {
			delete timestamp(c).format;
		}),
		[],
	);
	assert.deepEqual(
		edit((c) => {
			timestamp(c).format = "date-time";
		}),
		[],
	);
	// a key newly declared inside an object that was closed is named
	assert.match(
		edit((c) => {
			(
				((c.properties as Record<string, Schema>).meter as Schema).properties as Record<
					string,
					Schema
				>
			).foo = {
				type: "string",
			};
		}).join(),
		/meter: "foo" is newly declared on a closed object/,
	);
	// an inherited name is not a declared property: `constructor` on the earlier side is not "was declared", and a
	// later schema that declares its own `constructor` inside a closed object is named
	assert.match(
		edit((c) => {
			const meterProperties = ((c.properties as Record<string, Schema>).meter as Schema)
				.properties as Record<string, Schema>;
			// an OWN property named constructor (a plain assignment would not typecheck against the inherited one)
			Object.defineProperty(meterProperties, "constructor", {
				value: { type: "string" },
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}).join(),
		/meter: "constructor" is newly declared on a closed object/,
	);
	// a boolean schema is refused where it sits: `false` rejects every receipt that carries the property, and `true`
	// is not compared either
	const trace = (value: boolean): Schema =>
		({ properties: { trace: value as unknown as Schema } }) as Schema;
	const traceObject = { properties: { trace: {} } } as Schema;
	assert.throws(
		() => tighterThan(traceObject, trace(false), "x"),
		/schema at x\.trace is false, not an object/,
	);
	assert.throws(() => tighterThan(trace(true), traceObject, "x"), /is true, not an object/);
	assert.deepEqual(tighterThan(traceObject, traceObject, "x"), []);
	// reworded descriptions are allowed
	assert.deepEqual(
		edit((c) => {
			c.description = "reworded";
		}),
		[],
	);
	// a property declared as optional on an open object is named, even though nothing is newly required: a receipt an
	// earlier release wrote may already carry that key in another shape (a number, where this declares a string)
	const withExtra = structuredClone(was);
	(withExtra.properties as Record<string, Schema>).extra = { type: "string" };
	const named = tighterThan(was, withExtra, "x");
	assert.match(named.join(), /x: "extra" is newly declared on an open object/);
	assert.doesNotMatch(named.join(), /newly required/);
	// ... unless the release that declares it is the first to write it, which only the caller can say
	assert.deepEqual(
		tighterThan(was, withExtra, "x", (field) => field === "extra"),
		[],
	);
});

test("negative control: a property that released receipts already carry cannot be declared later in another shape", () => {
	// Receipts written under v6.0.0 can carry a numeric `postedCost` that no version of the schema declares. A schema
	// that declared it as a string would reject them, and the old structural check passed it.
	const mutant = structuredClone(BASELINE);
	(mutant.properties as Record<string, Schema>).postedCost = { type: "string" };
	const problems = historyProblems(
		[
			[BASELINE_TAG, BASELINE],
			["mutant", mutant],
		],
		FIRST_WRITTEN,
	);
	assert.match(
		problems.join(),
		/mutant after v6\.0\.0: "postedCost" is newly declared on an open object/,
	);
	// declaring it as a number would be harmless, but the check cannot tell: the person who declares it names the
	// release that first wrote it, or the declaration is refused
	assert.equal(FIRST_WRITTEN.postedCost, undefined);
});

test("every property FIRST_WRITTEN lists is declared, and was first declared by the release it names", () => {
	const declares = (schema: Schema, field: string): boolean => {
		let at: Schema | undefined = schema;
		for (const key of field.split(".")) {
			if (!ownProperty(at?.properties, key)) return false;
			at = at?.properties?.[key];
		}
		return true;
	};
	for (const [field, tag] of Object.entries(FIRST_WRITTEN)) {
		assert.match(tag, /^v\d+\.\d+\.\d+$/, `${field}: name the release by its tag`);
		assert.ok(declares(v2, field), `${field} is listed but the current schema does not declare it`);
		const first = HISTORY.find(([, schema]) => declares(schema, field));
		if (first !== undefined) {
			assert.equal(first[0], tag, `${field} was first declared by ${first[0]}, not ${tag}`);
		} else {
			// declared only by the file as it stands now: the release that will carry it has no fixture yet
			for (const known of HISTORY_TAGS) {
				assert.ok(
					compareTags(known, tag) < 0,
					`${field}: ${tag} is not after ${known}, which is in the history`,
				);
			}
		}
	}
});

test("negative control: wording inside a oneOf branch is free to change, what the branch accepts is not", () => {
	const amount = (
		description: string,
		branch: Schema = { type: "string" },
		wording: Schema = { title: "text", examples: ["a"] },
	): Schema => ({
		properties: {
			amount: {
				oneOf: [
					{ ...branch, ...wording, description },
					{ type: "number", examples: [1] },
				],
			},
		},
	});
	// reworded, retitled or re-exampled, inside the branch: nothing a validator checks has changed
	assert.deepEqual(tighterThan(amount("a text"), amount("reworded"), "x"), []);
	assert.deepEqual(
		tighterThan(
			amount("a text"),
			amount("a text", { type: "string" }, { title: "words", examples: ["b"] }),
			"x",
		),
		[],
	);
	// what the branch accepts, or whether a validator that loads format checkers enforces it, is a change
	assert.match(
		tighterThan(amount("a"), amount("a", { type: "integer" }), "x").join(),
		/x\.amount: oneOf changed/,
	);
	assert.match(
		tighterThan(amount("a"), amount("a", { type: "string", format: "date-time" }), "x").join(),
		/x\.amount: oneOf changed/,
	);
});

test("negative control: a property or a value that shares a name with a wording key is not wording", () => {
	const branch = (prop: Schema, extra: Schema = {}): Schema => ({
		properties: {
			amount: {
				oneOf: [
					{ type: "object", properties: { description: prop }, ...extra },
					{ type: "number" },
				],
			},
		},
	});
	// a property called "description", "title" or "examples" is declared, so retyping it is a change
	for (const name of ["description", "title", "examples", "$id"]) {
		const named = (prop: Schema): Schema => ({
			properties: { amount: { oneOf: [{ type: "object", properties: { [name]: prop } }] } },
		});
		assert.match(
			tighterThan(named({ type: "string" }), named({ type: "number" }), "x").join(),
			/x\.amount: oneOf changed/,
			`a property called "${name}" retyped inside a oneOf branch`,
		);
		assert.deepEqual(
			tighterThan(
				named({ type: "string", description: "one wording" }),
				named({ type: "string", description: "another wording" }),
				"x",
			),
			[],
			`wording inside a property called "${name}" is still free`,
		);
	}
	// values are not schemas: an enum or const that happens to hold an object with a wording key is compared whole
	const valued = (value: Json): Schema => ({
		properties: { amount: { oneOf: [{ const: value }, { type: "number" }] } },
	});
	assert.match(
		tighterThan(valued({ description: "a" }), valued({ description: "b" }), "x").join(),
		/x\.amount: oneOf changed/,
	);
	assert.deepEqual(tighterThan(branch({ type: "string" }), branch({ type: "string" }), "x"), []);
});

test("an example receipt with no usage gets no 1-hour cache-write variant, which its own schema would refuse", () => {
	const {
		usage: _usage,
		pricing: _pricing,
		usageSource: _source,
		...bare
	} = (BASELINE.examples ?? [])[0] as Record<string, Json>;
	const schema: Schema = { ...BASELINE, examples: [bare] };
	assert.ok(
		schema.properties?.cacheWrite1h !== undefined,
		"the control needs a schema that declares cacheWrite1h",
	);
	const receipts = receiptsWrittenUnder(schema);
	assert.ok(receipts.length >= 2, "the example and its required-fields cut are still replayed");
	assert.deepEqual(
		receipts.filter(([label]) => label.includes("1-hour")),
		[],
	);
	for (const [label, receipt] of receipts)
		assert.deepEqual(validate(receipt, schema, label), [], label);
});
