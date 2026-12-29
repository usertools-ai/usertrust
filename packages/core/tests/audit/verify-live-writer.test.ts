// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Verifying a vault that is being written to.
 *
 * The writer appends a record and only then moves the head anchor, so a check that lands between the
 * two finds the log one record past its anchor. That is not a truncation, and it is not verified
 * either: `unsealedTail`. Every other difference between a log and its anchor stays the alarm it was.
 *
 * Each row runs the four functions that judge a log against its anchor: `verifyVaultReading` and
 * `verifyChain`, in core and in the standalone verifier. The files are real; `node:fs` passes through,
 * and a row can only change the vault at a chosen read.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	verifyChain as pkgVerifyChain,
	verifyTransaction as pkgVerifyTransaction,
	verifyVaultReading as pkgVerifyVaultReading,
	verifyVaultWithAnchors as pkgVerifyVaultWithAnchors,
} from "../../../verify/src/index.js";
import { anchorRelation, judgeTail, readLogSnapshot } from "../../src/audit/anchor-relation.js";
import { canonicalize } from "../../src/audit/canonical.js";
import { createAuditWriter, writeAnchorAtomically } from "../../src/audit/chain.js";
import { quarantineTornTail } from "../../src/audit/quarantine.js";
import { verifyChain, verifyVaultReading, verifyVaultWithAnchors } from "../../src/audit/verify.js";
import { run as exportRun } from "../../src/cli/export.js";
import { run as healthRun } from "../../src/cli/health.js";
import { run as inspectRun } from "../../src/cli/inspect.js";
import { run as reportRun } from "../../src/cli/report.js";
import { run as verifyRun } from "../../src/cli/verify.js";
import { exportMarkdown } from "../../src/export/markdown.js";
import { GENESIS_HASH, VAULT_DIR } from "../../src/shared/constants.js";

/** What a row does to the vault, and when: just before the n-th open of the log, or n-th read of the anchor. */
const io = vi.hoisted(() => ({
	logOpens: 0,
	metaReads: 0,
	beforeLogOpen: undefined as ((n: number) => void) | undefined,
	beforeMetaRead: undefined as ((n: number) => void) | undefined,
	afterMetaLookup: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	/** The hook's own reads and writes go through this module too, and must not call it again. */
	let inHook = false;
	const fire = (hook: () => void): void => {
		inHook = true;
		try {
			hook();
		} finally {
			inHook = false;
		}
	};
	const wrapped = {
		...real,
		openSync: ((path: string, ...rest: [never]) => {
			if (!inHook && rest[0] === "r" && String(path).endsWith("events.jsonl")) {
				const n = ++io.logOpens;
				fire(() => io.beforeLogOpen?.(n));
			}
			return real.openSync(path, ...rest);
		}) as typeof real.openSync,
		readFileSync: ((path: string, ...rest: [never]) => {
			if (!inHook && String(path).endsWith("events.jsonl.meta")) {
				const n = ++io.metaReads;
				fire(() => io.beforeMetaRead?.(n));
			}
			return real.readFileSync(path, ...rest);
		}) as typeof real.readFileSync,
		existsSync: ((path: string) => {
			const there = real.existsSync(path);
			const hook = io.afterMetaLookup;
			if (!inHook && hook !== undefined && String(path).endsWith("events.jsonl.meta")) {
				io.afterMetaLookup = undefined;
				fire(hook);
			}
			return there;
		}) as typeof real.existsSync,
	};
	return { ...wrapped, default: wrapped };
});

const repoRoot = join(import.meta.dirname, "..", "..", "..", "..");
/** Loaded into node itself, not through its launcher: a signal to the child must reach the writer. */
const TSX = ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href];
const CHILD = join(import.meta.dirname, "..", "fixtures", "live-writer-child.ts");

let root: string;
let children: ChildProcess[];

function resetIo(): void {
	io.logOpens = 0;
	io.metaReads = 0;
	io.beforeLogOpen = undefined;
	io.beforeMetaRead = undefined;
	io.afterMetaLookup = undefined;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trust-live-writer-"));
	mkdirSync(join(root, VAULT_DIR, "audit"), { recursive: true });
	children = [];
	resetIo();
	process.exitCode = 0;
});

afterEach(async () => {
	resetIo();
	vi.restoreAllMocks();
	process.exitCode = 0;
	for (const c of children) {
		if (c.exitCode !== null || c.signalCode !== null) continue;
		const gone = new Promise((resolve) => c.once("exit", resolve));
		c.kill("SIGKILL");
		await gone;
	}
	rmSync(root, { recursive: true, force: true });
});

const vaultDir = () => join(root, VAULT_DIR);
const logPath = () => join(vaultDir(), "audit", "events.jsonl");
const metaPath = () => `${logPath()}.meta`;

interface Verdict {
	valid: boolean;
	errors: string[];
	length: number;
	unsealedTail?: { sequence: number } | undefined;
}

const VERIFIERS: Record<string, () => Verdict> = {
	"core verifyVaultReading": () => {
		const { result } = verifyVaultReading(vaultDir());
		return { ...result, length: result.chainLength };
	},
	"core verifyChain": () => {
		const result = verifyChain(logPath());
		return { ...result, length: result.eventsVerified };
	},
	"standalone verifyVaultReading": () => {
		const { result } = pkgVerifyVaultReading(vaultDir());
		return { ...result, length: result.chainLength };
	},
	"standalone verifyChain": () => {
		const result = pkgVerifyChain(logPath());
		return { ...result, length: result.eventsVerified };
	},
};
const FOUR = Object.keys(VERIFIERS);
const VAULT_ONLY = FOUR.filter((n) => n.endsWith("verifyVaultReading"));
/** `unsealedTail` is always a key here, so a row can also require that it is absent. */
const judge = (name: string): Verdict => ({
	unsealedTail: undefined,
	...(VERIFIERS[name] as () => Verdict)(),
});

// ── Chains built by hand ──

interface Rec {
	line: string;
	hash: string;
	sequence: number;
}

/** Record `sequence`, chained onto `previousHash`. `note` tells two records at one position apart. */
function record(previousHash: string, sequence: number, note = "a"): Rec {
	const event = {
		id: `evt-${sequence}`,
		timestamp: "2026-01-01T00:00:00.000Z",
		previousHash,
		kind: "llm_call",
		actor: "local",
		data: { note, transferId: `tx_${sequence}` },
		sequence,
	};
	const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
	return { line: `${canonicalize({ ...event, hash })}\n`, hash, sequence };
}

function chainOf(count: number, from: readonly Rec[] = [], note = "a"): Rec[] {
	const recs = [...from];
	while (recs.length < count) {
		recs.push(record(recs.at(-1)?.hash ?? GENESIS_HASH, recs.length + 1, note));
	}
	return recs;
}

const text = (recs: readonly Rec[]): string => recs.map((r) => r.line).join("");
const at = (recs: readonly Rec[], sequence: number): Rec => recs[sequence - 1] as Rec;

/** The anchor as the writer leaves it at record `sequence` of `recs`. */
function anchorAt(recs: readonly Rec[], sequence: number): void {
	const lastHash = sequence === 0 ? GENESIS_HASH : at(recs, sequence).hash;
	writeAnchorAtomically(metaPath(), JSON.stringify({ lastHash, sequence }));
}

function put(recs: readonly Rec[], anchored: number): void {
	writeFileSync(logPath(), text(recs));
	anchorAt(recs, anchored);
}

/** Runs `then` in place of the reader's first wait for a line to finish. */
function whileItWaits(then: () => void) {
	return vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
		then();
		return "timed-out";
	});
}

/** The alarm's two lines, as they have always read. */
const cutLine = (expected: string, got: string): string =>
	`anchor mismatch: expected last hash ${expected}, got ${got} (tail truncation)`;
const countLine = (expected: number, found: number): string =>
	`anchor mismatch: expected ${expected} event(s), found ${found} (truncation/deletion)`;

const VERIFIED = { valid: true, errors: [], unsealedTail: undefined };
const unsealedAt = (sequence: number) => ({
	valid: false,
	errors: [],
	unsealedTail: { sequence },
	length: sequence,
});
const seen = (v: Verdict) => ({ valid: v.valid, errors: v.errors, unsealedTail: v.unsealedTail });

// ── 1. A second process appending ──

/** The comparison before this state existed: the anchor, then the whole log, then both alarms. */
function oldRuleAlarms(): boolean {
	const anchor = JSON.parse(readFileSync(metaPath(), "utf-8")) as {
		lastHash: string;
		sequence: number;
	};
	// Complete lines only: the writer may be halfway through the last one.
	const text = readFileSync(logPath(), "utf-8");
	const lines = text
		.slice(0, text.lastIndexOf("\n") + 1)
		.split("\n")
		.filter((l) => l.trim());
	const { hash } = JSON.parse(lines.at(-1) as string) as { hash: string };
	return hash !== anchor.lastHash || lines.length !== anchor.sequence;
}

function startChild(mode: "loop" | "held", arg: string): Promise<ChildProcess> {
	const child = spawn(process.execPath, [...TSX, CHILD, mode, root, arg], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	children.push(child);
	return new Promise((resolve, reject) => {
		child.stdout.once("data", () => resolve(child));
		child.once("exit", (code) => reject(new Error(`the writer exited early (${code})`)));
	});
}

describe("a second process appending while the vault is verified", () => {
	it("500+ rounds: verified or unsealed, never an alarm; the old rule alarms in the same rounds", async () => {
		await startChild("loop", "5");
		let oldAlarms = 0;
		const bad: unknown[] = [];
		const lengths = new Set<number>();
		// On a loaded machine the writer is slow: keep checking until the log has grown enough.
		for (let round = 0; round < 520 || (lengths.size <= 50 && round < 4000); round++) {
			if (oldRuleAlarms()) oldAlarms++;
			const name = FOUR[round % FOUR.length] as string;
			const v = judge(name);
			lengths.add(v.length);
			const unsealed = !v.valid && v.unsealedTail?.sequence === v.length;
			if (v.errors.length > 0 || (!v.valid && !unsealed)) bad.push({ round, name, ...seen(v) });
		}
		expect(bad).toEqual([]);
		// The rig can catch the bug, and the log really grew under the rounds.
		expect(oldAlarms).toBeGreaterThan(0);
		expect(lengths.size).toBeGreaterThan(50);
		// timing: 180 s budget for a real writer process; CI took 1.3 s
	}, 180_000);

	it.each(FOUR)(
		"%s: between the append and the anchor: unsealed; anchored later: verified",
		async (name) => {
			put(chainOf(3), 3);
			const go = join(root, "go");
			const child = await startChild("held", go);
			const v = judge(name);
			expect({ ...seen(v), length: v.length }).toEqual(unsealedAt(4));
			const sealed = new Promise((resolve) => child.stdout?.once("data", resolve));
			writeFileSync(go, "");
			await sealed;
			expect(judge(name)).toMatchObject({ ...VERIFIED, length: 4 });
		},
		// timing: 60 s budget for a real writer process; CI took 0.46 s
		60_000,
	);

	it.each(FOUR)(
		"%s: the anchor written while it looks again: verified",
		async (name) => {
			put(chainOf(3), 3);
			const go = join(root, "go");
			await startChild("held", go);
			// The verifier's second look at the anchor lets the writer go on, in its own process.
			io.beforeMetaRead = (n) => {
				if (n === 2) writeFileSync(go, "");
			};
			expect(judge(name)).toMatchObject({ ...VERIFIED, length: 4 });
			expect(io.metaReads).toBeGreaterThan(1);
		},
		// timing: 60 s budget for a real writer process; CI took 0.15 s
		60_000,
	);
});

// ── 2. Appends at a chosen read ──

describe("appends between the anchor's read and the log's", () => {
	const rows = [
		{ what: "one record, anchored", total: 4, anchored: 4, verdict: "verified" },
		{ what: "one record, not anchored yet", total: 4, anchored: 3, verdict: "unsealed" },
		{ what: "two records, both anchored", total: 5, anchored: 5, verdict: "verified" },
		{
			what: "two records, the second not anchored yet",
			total: 5,
			anchored: 4,
			verdict: "unsealed",
		},
		{ what: "forty records, all anchored", total: 43, anchored: 43, verdict: "verified" },
	] as const;
	it.each(FOUR.flatMap((name) => rows.map((r) => ({ name, ...r }))))(
		"$name: $what: $verdict",
		({ name, total, anchored, verdict }) => {
			const recs = chainOf(total);
			put(recs.slice(0, 3), 3);
			io.beforeLogOpen = (n) => {
				if (n === 1) put(recs, anchored);
			};
			const v = judge(name);
			expect(seen(v)).toEqual(
				verdict === "verified"
					? VERIFIED
					: { valid: false, errors: [], unsealedTail: { sequence: total } },
			);
			expect(v.length).toBe(total);
		},
	);

	it.each(VAULT_ONLY)(
		"%s: a vault's first record, landing right after the anchor was looked for",
		(name) => {
			const recs = chainOf(1);
			io.afterMetaLookup = () => put(recs, 1);
			expect(judge(name)).toMatchObject({ ...VERIFIED, length: 1 });
		},
	);
});

describe("the log changing between two looks", () => {
	it.each(FOUR)(
		"%s: the writer goes on, past the records walked: verified, for the records walked",
		(name) => {
			const recs = chainOf(7);
			put(recs.slice(0, 4), 3);
			io.beforeMetaRead = (n) => {
				if (n === 2) put(recs, 6);
			};
			// `put` rewrites the file in place: the same file, longer, as an append leaves it.
			expect(judge(name)).toMatchObject({ ...VERIFIED, length: 4 });
		},
	);

	it.each(FOUR)(
		"%s: the anchor moves onto an appended record that does not verify: its error is named",
		(name) => {
			const recs = chainOf(4);
			put(recs, 3);
			const forged = { ...record(at(recs, 4).hash, 5), hash: "f".repeat(64) };
			forged.line = forged.line.replace(/"hash":"[0-9a-f]{64}"/, `"hash":"${forged.hash}"`);
			io.beforeMetaRead = (n) => {
				if (n === 2) put([...recs, forged], 5);
			};
			const v = judge(name);
			expect(v.valid).toBe(false);
			expect(v.unsealedTail).toBeUndefined();
			expect(v.errors).toHaveLength(1);
			expect(v.errors[0]).toContain("Event 5 (evt-5): hash mismatch");
		},
	);

	it.each(FOUR)(
		"%s: a second record lands with the anchor still behind both: the alarm",
		(name) => {
			const recs = chainOf(5);
			put(recs.slice(0, 4), 3);
			io.beforeMetaRead = (n) => {
				if (n === 5) appendFileSync(logPath(), at(recs, 5).line);
			};
			expect(seen(judge(name))).toEqual({
				valid: false,
				errors: [cutLine(at(recs, 3).hash, at(recs, 5).hash), countLine(3, 5)],
				unsealedTail: undefined,
			});
		},
	);

	it.each(FOUR)("%s: the log cut below the records walked: the alarm", (name) => {
		const recs = chainOf(4);
		put(recs, 3);
		io.beforeMetaRead = (n) => {
			if (n === 3) writeFileSync(logPath(), text(recs.slice(0, 2)));
		};
		expect(seen(judge(name))).toEqual({
			valid: false,
			errors: [cutLine(at(recs, 3).hash, at(recs, 2).hash), countLine(3, 2)],
			unsealedTail: undefined,
		});
	});

	it.each(FOUR)("%s: another file put in the log's place: judged on what it holds", (name) => {
		const recs = chainOf(4);
		put(recs, 3);
		const other = chainOf(4, recs.slice(0, 2), "b");
		io.beforeMetaRead = (n) => {
			if (n !== 3) return;
			writeFileSync(`${logPath()}.new`, text(other));
			renameSync(`${logPath()}.new`, logPath());
		};
		expect(seen(judge(name))).toEqual({
			valid: false,
			errors: [cutLine(at(recs, 3).hash, at(other, 4).hash), countLine(3, 4)],
			unsealedTail: undefined,
		});
	});

	it.each(FOUR)(
		"%s: the anchor removed, or moved to a hash the chain does not hold: the alarm",
		(name) => {
			const recs = chainOf(4);
			const alarm = {
				valid: false,
				errors: [cutLine(at(recs, 3).hash, at(recs, 4).hash), countLine(3, 4)],
				unsealedTail: undefined,
			};
			for (const change of [
				() => unlinkSync(metaPath()),
				() => writeFileSync(metaPath(), JSON.stringify({ lastHash: "e".repeat(64), sequence: 4 })),
				() => anchorAt(recs, 2),
			]) {
				resetIo();
				put(recs, 3);
				io.beforeMetaRead = (n) => {
					if (n === 2) change();
				};
				expect(seen(judge(name))).toEqual(alarm);
			}
		},
	);
});

describe("a last line that is still being written", () => {
	/** The record's bytes, cut in the middle of a character of its note. */
	function cutInCharacter(rec: Rec): [Buffer, Buffer] {
		const bytes = Buffer.from(rec.line);
		const cut = bytes.indexOf(Buffer.from("😀")) + 2;
		return [bytes.subarray(0, cut), bytes.subarray(cut)];
	}

	it.each(FOUR)("%s: finished while it is looked at: read whole, and verified", (name) => {
		const recs = chainOf(2);
		const next = record(at(recs, 2).hash, 3, "漢字😀");
		const [head, rest] = cutInCharacter(next);
		put(recs, 2);
		appendFileSync(logPath(), head);
		io.beforeLogOpen = (n) => {
			if (n !== 3) return;
			appendFileSync(logPath(), rest);
			anchorAt([...recs, next], 3);
		};
		expect(judge(name)).toMatchObject({ ...VERIFIED, length: 3 });
	});

	it.each(FOUR)("%s: never finished: malformed JSON, as before", (name) => {
		const recs = chainOf(2);
		put(recs, 2);
		appendFileSync(logPath(), cutInCharacter(record(at(recs, 2).hash, 3, "漢字😀"))[0]);
		const v = judge(name);
		expect(v.valid).toBe(false);
		expect(v.unsealedTail).toBeUndefined();
		expect(v.errors[0]).toContain("malformed JSON");
	});

	it.each(FOUR)("%s: two bytes seen, finished while it waits, no anchor yet: unsealed", (name) => {
		const recs = chainOf(2);
		const next = record(at(recs, 2).hash, 3);
		put(recs, 2);
		appendFileSync(logPath(), next.line.slice(0, 2));
		const wait = whileItWaits(() => appendFileSync(logPath(), next.line.slice(2)));
		expect(judge(name)).toMatchObject(unsealedAt(3));
		expect(wait).toHaveBeenCalled();
		wait.mockRestore();
	});

	it.each(FOUR)("%s: two bytes that stay: malformed JSON, as before", (name) => {
		put(chainOf(2), 2);
		appendFileSync(logPath(), '{"');
		const v = judge(name);
		expect(v.valid).toBe(false);
		expect(v.unsealedTail).toBeUndefined();
		expect(v.errors[0]).toContain("malformed JSON");
	});
});

describe("a vault with rotated segments", () => {
	const segment = () => join(vaultDir(), "audit", "events-0001.jsonl");

	it.each(VAULT_ONLY)("%s: one behind, the last record in the live log: unsealed", (name) => {
		const recs = chainOf(4);
		writeFileSync(segment(), text(recs.slice(0, 2)));
		writeFileSync(logPath(), text(recs.slice(2)));
		anchorAt(recs, 3);
		expect(judge(name)).toMatchObject(unsealedAt(4));
	});

	const four = chainOf(4);
	/** The writer appends to the live log only, so it leaves none of these. `live` null: no such file. */
	const elsewhere: { what: string; live: string | null; other: string }[] = [
		{
			what: "the live log holds the others",
			live: text(four.slice(0, 3)),
			other: text(four.slice(3)),
		},
		{ what: "the live log is absent", live: null, other: text(four) },
		{ what: "the live log is empty", live: "", other: text(four) },
		{
			what: "the live log holds it, but not as its last line",
			live: at(four, 4).line + at(four, 3).line,
			other: text(four.slice(0, 2)),
		},
	];
	it.each(VAULT_ONLY.flatMap((name) => elsewhere.map((r) => ({ name, ...r }))))(
		"$name: one behind, the last record not at the live log's end ($what): the alarm",
		({ name, live, other }) => {
			writeFileSync(segment(), other);
			if (live !== null) writeFileSync(logPath(), live);
			anchorAt(four, 3);
			expect(seen(judge(name))).toEqual({
				valid: false,
				errors: [cutLine(at(four, 3).hash, at(four, 4).hash), countLine(3, 4)],
				unsealedTail: undefined,
			});
		},
	);

	it.each(VAULT_ONLY)("%s: the writer goes on in the live log: verified", (name) => {
		const recs = chainOf(6);
		writeFileSync(segment(), text(recs.slice(0, 2)));
		writeFileSync(logPath(), text(recs.slice(2, 4)));
		anchorAt(recs, 3);
		io.beforeMetaRead = (n) => {
			if (n !== 2) return;
			appendFileSync(logPath(), text(recs.slice(4)));
			anchorAt(recs, 6);
		};
		expect(judge(name)).toMatchObject({ ...VERIFIED, length: 4 });
	});
});

// ── 3. What always alarms ──

describe("always the alarm, word for word", () => {
	const recs = chainOf(6);
	const other = (from: number, count: number) => chainOf(count, recs.slice(0, from), "b");
	/** Each: the log, the anchor's position and hash, and the last hash the alarm names. */
	const rows: { what: string; log: Rec[]; anchor: { sequence: number; lastHash: string } }[] = [
		{ what: "log cut by one", log: recs.slice(0, 5), anchor: at(recs, 6) },
		{ what: "log cut by many", log: recs.slice(0, 2), anchor: at(recs, 6) },
		{ what: "last record swapped for another valid one", log: other(5, 6), anchor: at(recs, 6) },
		{ what: "one ahead, its predecessor replaced", log: other(4, 6), anchor: at(recs, 5) },
		{ what: "two ahead", log: recs, anchor: at(recs, 4) },
		{ what: "an old anchor put back, far behind", log: recs, anchor: at(recs, 1) },
		{
			what: "the count right and the hash wrong",
			log: recs,
			anchor: { ...at(recs, 5), sequence: 6 },
		},
		{
			what: "one behind in count, with the head's hash",
			log: recs,
			anchor: { ...at(recs, 6), sequence: 5 },
		},
	].map((r) => ({
		...r,
		anchor: {
			sequence: r.anchor.sequence,
			lastHash: "lastHash" in r.anchor ? String(r.anchor.lastHash) : r.anchor.hash,
		},
	}));

	it.each(FOUR.flatMap((name) => rows.map((r) => ({ name, ...r }))))("$name: $what", (row) => {
		writeFileSync(logPath(), text(row.log));
		writeFileSync(metaPath(), JSON.stringify(row.anchor));
		const last = row.log.at(-1) as Rec;
		expect(seen(judge(row.name))).toEqual({
			valid: false,
			errors: [
				...(last.hash === row.anchor.lastHash ? [] : [cutLine(row.anchor.lastHash, last.hash)]),
				...(row.log.length === row.anchor.sequence
					? []
					: [countLine(row.anchor.sequence, row.log.length)]),
			],
			unsealedTail: undefined,
		});
	});

	it.each(FOUR)("%s: an anchor that does not parse", (name) => {
		writeFileSync(logPath(), text(recs));
		writeFileSync(metaPath(), "{");
		expect(seen(judge(name))).toEqual({
			valid: false,
			errors: ["Audit anchor (.meta) present but corrupt"],
			unsealedTail: undefined,
		});
	});

	it.each(FOUR)(
		"%s: a changed record, with the anchor one behind: its error, and the alarm",
		(name) => {
			const changed = recs.map((r) =>
				r.sequence === 2 ? { ...r, line: r.line.replace('"note":"a"', '"note":"z"') } : r,
			);
			put(changed, 5);
			const v = judge(name);
			expect(v.valid).toBe(false);
			expect(v.unsealedTail).toBeUndefined();
			expect(v.errors[0]).toContain("Event 2 (evt-2): hash mismatch");
			expect(v.errors.slice(1)).toEqual([
				cutLine(at(recs, 5).hash, at(recs, 6).hash),
				countLine(5, 6),
			]);
		},
	);
});

// ── 4. The rule by itself, and its copy ──

/** Asked directly: `quarantine-tail` moves the anchor on this answer alone. */
it("a chain's relation to its anchor: only its head, or the record right before it, is honest", () => {
	const chain = { count: 3, lastHash: "c", previousHash: "b" };
	const relation = (sequence: number, lastHash: string) =>
		anchorRelation({ sequence, lastHash }, chain);
	expect(relation(3, "c")).toBe("head");
	expect(relation(2, "b")).toBe("oneBehind");
	for (const [sequence, lastHash] of [
		[4, "d"],
		[4, "c"],
		[4, "b"],
		[9, "z"],
		[3, "b"],
		[2, "c"],
		[2, "a"],
		[1, "a"],
		[1, "b"],
		[0, "b"],
	] as const) {
		expect(relation(sequence, lastHash), `${sequence} ${lastHash}`).toBe("other");
	}
	// No record at all: nothing can be one ahead, whatever the anchor lacks.
	expect(anchorRelation({ sequence: -1 }, { ...chain, count: 0, previousHash: undefined })).toBe(
		"other",
	);
});

it("an appended record counts only as the writer's own bytes: a number the parser rounds, or cannot hold, does not", () => {
	const recs = chainOf(5);
	const next = at(recs, 5);
	const verdictWith = (line: string) => {
		put(recs.slice(0, 4), 3);
		const { text: _text, ...snapshot } = readLogSnapshot(logPath());
		appendFileSync(logPath(), line);
		return judgeTail({
			anchor: { lastHash: at(recs, 3).hash, sequence: 3 },
			hashes: recs.slice(0, 4).map((r) => r.hash),
			genesisHash: GENESIS_HASH,
			sequences: "sequenced",
			logPath: logPath(),
			snapshot,
			lastIsInLog: true,
			rereadAnchor: () => ({ lastHash: next.hash, sequence: 5 }),
		});
	};
	expect(verdictWith(next.line)).toBe("sealed");
	const rounded = next.line.replace('"sequence":5,', '"sequence":5.0000000000000001,');
	expect(rounded).not.toBe(next.line);
	expect(JSON.parse(rounded)).toEqual(JSON.parse(next.line));
	expect(verdictWith(rounded)).toBe("changed");
	const tooLarge = next.line.replace('"note":"a"', '"note":1e999');
	expect(tooLarge).not.toBe(next.line);
	expect(verdictWith(tooLarge)).toBe("changed");
});

it("the rule is one file: core's copy and the standalone verifier's are the same bytes", () => {
	const read = (p: string) => readFileSync(join(repoRoot, "packages", p), "utf-8");
	expect(read("verify/src/anchor-relation.ts")).toBe(read("core/src/audit/anchor-relation.ts"));
});

// ── 5. What a person or a script sees ──

describe("the unsealed state, where it is shown", () => {
	const LINE =
		"NOT SEALED: record 3 is on the chain but not yet recorded in the anchor. Run `usertrust verify` again. If nothing is writing and this stays, look at the last record first: it may not be yours. Only once you know it is, seal it: `usertrust audit quarantine-tail` brings the anchor to the verified head.";
	let out: string[];

	beforeEach(() => {
		put(chainOf(3), 2);
		out = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			// CI turns colour on; the assertions are about the words.
			out.push(stripVTControlCharacters(args.map(String).join(" ")));
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	const anchorArgs = (): string[] => {
		const file = join(root, "anchors.jsonl");
		writeFileSync(file, "");
		return ["--anchor", file];
	};
	const json = () =>
		JSON.parse(out.join("\n")) as { success: boolean; data: Record<string, unknown> };

	it.each([
		["plain", () => []],
		["anchored", anchorArgs],
	] as const)(
		"usertrust verify, %s: exit 1, the line, no FAILED, and the field in --json",
		async (_mode, args) => {
			await verifyRun(root, {}, args());
			expect(process.exitCode).toBe(1);
			expect(out.join("\n")).toContain(LINE);
			expect(out.join("\n")).not.toMatch(/FAILED|Chain verified/);

			out = [];
			process.exitCode = 0;
			await verifyRun(root, { json: true }, args());
			expect(process.exitCode).toBe(1);
			expect(json()).toMatchObject({
				success: false,
				data: { valid: false, complete: true, errors: [], unsealedTail: { sequence: 3 } },
			});
		},
	);

	it.each([
		["plain", () => []],
		["anchored", anchorArgs],
	] as const)(
		"CONTROL: usertrust verify, %s, sealed: exit 0 and no such field",
		async (_mode, args) => {
			anchorAt(chainOf(3), 3);
			await verifyRun(root, { json: true }, args());
			expect(process.exitCode).toBe(0);
			expect(json().success).toBe(true);
			expect(json().data).not.toHaveProperty("unsealedTail");
		},
	);

	it("usertrust-verify: exit 1 and the line, in every mode; a transaction not found stays exit 2", () => {
		const cli = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[...TSX, join(repoRoot, "packages", "verify", "src", "cli.ts"), vaultDir(), ...args],
				{ encoding: "utf-8" },
			);
		const line = LINE.replace("Run `usertrust verify`", "Run usertrust-verify");
		for (const [args, code] of [
			[[], 1],
			[anchorArgs(), 1],
			[["--tx", "tx_1"], 1],
			[["--tx", "tx_none"], 2],
		] as const) {
			const r = cli(...args);
			expect(r.stdout, args.join(" ")).toContain(line);
			expect(r.stdout, args.join(" ")).not.toMatch(
				/Vault integrity: (FAILED|VERIFIED)|\* VERIFIED \*/,
			);
			expect(r.status, args.join(" ")).toBe(code);
		}
		// timing: 60 s budget for four CLI processes; CI's slower of 2 jobs took 2.6 s
	}, 60_000);

	/** Records 1 and 2 anchored, and two bytes of record 3. Returns the rest of record 3. */
	function halfWritten(): string {
		const recs = chainOf(3);
		put(recs.slice(0, 2), 2);
		appendFileSync(logPath(), at(recs, 3).line.slice(0, 2));
		return at(recs, 3).line.slice(2);
	}

	it("usertrust verify, record 3 half written: it waits, then says not sealed yet", async () => {
		const rest = halfWritten();
		const wait = whileItWaits(() => appendFileSync(logPath(), rest));
		await verifyRun(root, {}, []);
		expect(wait).toHaveBeenCalled();
		wait.mockRestore();
		expect(process.exitCode).toBe(1);
		expect(out.join("\n")).toContain(LINE);
		expect(out.join("\n")).not.toMatch(/FAILED|malformed/);
	});

	it("usertrust verify, half a record that stays: FAILED, malformed JSON, as before", async () => {
		halfWritten();
		await verifyRun(root, { json: true }, []);
		expect(process.exitCode).toBe(1);
		expect(json()).toMatchObject({ success: false, data: { valid: false } });
		expect(out.join("\n")).toContain("malformed JSON");
		expect(json().data).not.toHaveProperty("unsealedTail");
	});

	it("usertrust-verify, record 3 half written and finished as it waits, or left so", () => {
		const cli = (...preload: string[]) =>
			spawnSync(
				process.execPath,
				[...TSX, ...preload, join(repoRoot, "packages", "verify", "src", "cli.ts"), vaultDir()],
				{ encoding: "utf-8" },
			);
		const rest = halfWritten();
		const stays = cli();
		expect(stays.status).toBe(1);
		expect(stays.stdout).toContain("malformed JSON");
		expect(stays.stdout).not.toContain("NOT SEALED");

		// In the command's own process, the rest of the record lands at its first 25 ms wait.
		const finish = `import { appendFileSync } from "node:fs";
			const wait = Atomics.wait;
			let done = false;
			Atomics.wait = (a, i, v, ms) => {
				if (done || ms !== 25) return wait(a, i, v, ms);
				done = true;
				appendFileSync(${JSON.stringify(logPath())}, ${JSON.stringify(rest)});
				return "timed-out";
			};`;
		const finished = cli("--import", `data:text/javascript,${encodeURIComponent(finish)}`);
		expect(finished.stdout).toContain("NOT SEALED: record 3 is on the chain");
		expect(finished.stdout).not.toMatch(/FAILED|malformed/);
		expect(finished.status).toBe(1);
		// timing: 60 s budget for two CLI processes; CI took 2.6 s for four
	}, 60_000);

	it("verifyTransaction: not valid, says so, and never claims an unfound transfer does not exist", () => {
		for (const params of [undefined, {}]) {
			const found = pkgVerifyTransaction(vaultDir(), "tx_1", params);
			expect(found).toMatchObject({
				found: true,
				valid: false,
				errors: [],
				inclusionVerified: false,
				unsealedTail: { sequence: 3 },
			});
			expect(found.receipt).toContain("NOT SEALED YET");
			expect(found.receipt).not.toMatch(/CHAIN INCONSISTENT|CHAIN INTACT|\* VERIFIED \*/);
		}
		const absent = pkgVerifyTransaction(vaultDir(), "tx_none");
		expect(absent).toMatchObject({ found: false, valid: false, unsealedTail: { sequence: 3 } });
		expect(absent.receipt).toContain("The audit chain is incomplete or failed");
	});

	it("beside an anchor that fails, the vault failed: the state is not offered as the reason", () => {
		for (const verify of [verifyVaultWithAnchors, pkgVerifyVaultWithAnchors]) {
			expect(verify(vaultDir()).unsealedTail).toEqual({ sequence: 3 });
			const failed = verify(vaultDir(), { externalAnchorsRaw: ["not an anchor"] });
			expect(failed.valid).toBe(false);
			expect(failed.errors.length).toBeGreaterThan(0);
			expect(failed.unsealedTail).toBeUndefined();
		}
	});

	const health = async () => {
		out = [];
		await healthRun(root);
		const printed = out.join("\n");
		out = [];
		await healthRun(root, { json: true });
		const { data } = json() as unknown as {
			data: { score: number; level: string; signals: Record<string, unknown> };
		};
		return { printed, ...data };
	};

	it("usertrust health: a state of its own, never healthy, never critical, and no score that reads healthy", async () => {
		const h = await health();
		expect(h.printed).toContain("Entropy score: 30/100 (not sealed yet, checked again)");
		expect(h.printed).toContain("not sealed yet (record 3 is not in the anchor) [check again]");
		expect(h.printed).not.toMatch(/healthy|critical|FAILED/);
		expect(h).toMatchObject({ score: 30, level: "not sealed yet" });
		expect(h.signals).toMatchObject({ chainIntegrity: false, unsealedTail: { sequence: 3 } });

		anchorAt(chainOf(3), 3);
		const sealed = await health();
		expect(sealed.printed).toContain("Entropy score: 0/100 (healthy)");
		expect(sealed).toMatchObject({ score: 0, level: "healthy" });
	});

	it.each([
		["elevated", 900],
		["critical", 1000],
	] as const)(
		"usertrust health: a level that is %s for another reason stays so",
		async (level, budgetSpent) => {
			writeFileSync(logPath(), "");
			unlinkSync(metaPath());
			const writer = createAuditWriter(root);
			let before = "";
			for (let i = 0; i < 3; i++) {
				before = readFileSync(metaPath(), { encoding: "utf-8", flag: "a+" });
				await writer.appendEvent({
					kind: "policy_denied",
					actor: "local",
					data: { decision: "deny" },
				});
			}
			writer.release();
			writeFileSync(metaPath(), before);
			writeFileSync(join(vaultDir(), "usertrust.config.json"), JSON.stringify({ budget: 1000 }));
			writeFileSync(join(vaultDir(), "spend-ledger.json"), JSON.stringify({ budgetSpent }));
			const h = await health();
			expect(h.level).toBe(level);
			expect(h.signals).toMatchObject({ chainIntegrity: false, unsealedTail: { sequence: 3 } });
		},
	);

	const REASON = "Not sealed yet: record 3 is on the chain but not yet recorded in the anchor.";

	it("usertrust report: UNVERIFIED says why, in every format, and exits 2", async () => {
		let written = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			written += String(chunk);
			return true;
		});
		const report = async (format: string) => {
			written = "";
			process.exitCode = 0;
			await reportRun(root, {}, ["--week", "--end", "2026-01-02T00:00:00Z", "--format", format]);
			return written;
		};
		for (const format of ["md", "html"]) {
			expect(await report(format), format).toContain(`UNVERIFIED: 0 problem(s). ${REASON}`);
			expect(process.exitCode).toBe(2);
		}
		expect(JSON.parse(await report("json"))).toMatchObject({
			integrity: { verified: false, errors: [], unsealedTail: { sequence: 3 } },
		});

		anchorAt(chainOf(3), 3);
		for (const format of ["md", "html", "json"]) {
			expect(await report(format), format).not.toMatch(/UNVERIFIED|ot sealed|unsealedTail/);
			expect(process.exitCode).toBe(0);
		}
	});

	it("usertrust export: BROKEN says why", async () => {
		await exportRun(root, {}, ["--markdown", join(root, "export")]);
		expect(out.join("\n")).toContain("Chain integrity: BROKEN");
		expect(out.join("\n")).toContain(REASON);

		out = [];
		anchorAt(chainOf(3), 3);
		await exportRun(root, {}, ["--markdown", join(root, "export")]);
		expect(out.join("\n")).toContain("Chain integrity: verified");
		expect(out.join("\n")).not.toContain("ot sealed");
	});

	it("usertrust inspect: not sealed yet, no failure, no pass", async () => {
		await inspectRun(root);
		expect(out.join("\n")).toContain("Integrity: NOT SEALED YET");
		expect(out.join("\n")).not.toMatch(/FAILURE|failed|SHA-256 verified/);
		out = [];
		await inspectRun(root, { json: true });
		expect(json().data.chain).toMatchObject({
			valid: false,
			errors: [],
			unsealedTail: { sequence: 3 },
		});
	});

	it("the markdown export: not sealed yet, neither passed nor FAILED", () => {
		const dir = join(root, "export");
		expect(exportMarkdown(vaultDir(), dir)).toMatchObject({
			vaultValid: false,
			vaultErrors: [],
			unsealedTail: { sequence: 3 },
		});
		const index = readFileSync(join(dir, "Ledger Index.md"), "utf-8");
		expect(index).toContain("Vault verification: NOT SEALED YET — record 3 is not in the anchor");
	});
});

// ── 6. The way out ──

describe("a writer that stopped between its two steps", () => {
	it("quarantine-tail, with no torn line, brings the anchor to the head and says so", async () => {
		put(chainOf(3), 2);
		expect(await quarantineTornTail(root)).toMatchObject({
			torn: null,
			recorded: [],
			anchorAdvanced: true,
		});
		for (const name of FOUR) expect(judge(name)).toMatchObject({ ...VERIFIED, length: 3 });
	});

	it("so does the writer's next record", async () => {
		put(chainOf(3), 2);
		const writer = createAuditWriter(root);
		await writer.appendEvent({ kind: "llm_call", actor: "local", data: {} });
		writer.release();
		for (const name of FOUR) expect(judge(name)).toMatchObject({ ...VERIFIED, length: 4 });
	});
});
