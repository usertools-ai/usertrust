// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `usertrust verify` leaves a pass record in the verifying user's own state directory
 * (`~/.usertrust/verify`, audit/verify-pass.ts) when, and only when, its verdict is a pass over the
 * whole vault. It never writes inside the vault. Every other verdict writes nothing and leaves an
 * older record where it is; the record's head match is what retires a stale one.
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditWriter } from "../../src/audit/chain.js";
import { verifyVaultReading } from "../../src/audit/verify.js";
import { passId, passStillHolds, readVerifyPass } from "../../src/audit/verify-pass.js";
import { run as verifyRun } from "../../src/cli/verify.js";
import { VAULT_DIR } from "../../src/shared/constants.js";

let tempDir: string;
let home: string;
let origHome: string | undefined;
let out: string[];
let err: string[];

beforeEach(() => {
	tempDir = realpathSync(mkdtempSync(join(tmpdir(), "trust-verify-pass-")));
	home = join(tempDir, "home");
	mkdirSync(home);
	origHome = process.env.HOME;
	// os.homedir() reads HOME on POSIX: the record lands under this test's own home.
	process.env.HOME = home;
	mkdirSync(join(tempDir, "project", VAULT_DIR, "audit"), { recursive: true });
	out = [];
	err = [];
	process.exitCode = 0;
	vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		out.push(args.map(String).join(" "));
	});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		err.push(String(chunk));
		return true;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
	process.env.HOME = origHome;
	rmSync(tempDir, { recursive: true, force: true });
});

const project = () => join(tempDir, "project");
const vaultDir = () => join(project(), VAULT_DIR);
const json = () =>
	JSON.parse(out.join("\n")) as { success: boolean; data: Record<string, unknown> };

async function appendEvents(n: number, from = 1): Promise<void> {
	const w = createAuditWriter(project());
	try {
		for (let i = from; i < from + n; i++) {
			await w.appendEvent({ kind: "test.event", actor: "sys", data: { n: i } });
		}
	} finally {
		w.release();
	}
}

/** One event on the chain from writer A, and one lost from writer B: the vault is INCOMPLETE. */
async function vaultWithOneLostEvent(): Promise<void> {
	const a = createAuditWriter(project());
	const b = createAuditWriter(project());
	try {
		await a.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_kept" } });
		await expect(
			b.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_lost" } }),
		).rejects.toThrow();
	} finally {
		a.release();
		b.release();
	}
}

function hashesOf(): readonly string[] {
	return verifyVaultReading(vaultDir()).orderedHashes;
}
const headOf = (n: number): string => hashesOf()[n - 1] ?? "";
/** The record this user's verify left for the vault, as a reader derives its key. */
const recordNow = () => readVerifyPass(vaultDir(), hashesOf()[0] ?? "", home);
const recordFile = () =>
	join(
		home,
		".usertrust",
		"verify",
		passId(realpathSync(vaultDir()), hashesOf()[0] ?? ""),
		"pass.json",
	);
/** Nothing at all was written under the home directory. */
const nothingRecorded = () => expect(existsSync(join(home, ".usertrust"))).toBe(false);

/** Every path under `dir` with its kind, size and mtime: the vault as a listing. */
function tree(dir: string, rel = ""): string[] {
	const rows: string[] = [];
	for (const name of readdirSync(join(dir, rel)).sort()) {
		const path = join(rel, name);
		const st = lstatSync(join(dir, path));
		rows.push(`${path} ${st.isDirectory() ? "d" : "f"} ${st.size} ${st.mtimeMs}`);
		if (st.isDirectory()) rows.push(...tree(dir, path));
	}
	return rows;
}

describe("usertrust verify: the pass record", () => {
	it("a pass writes it: when, how many events, the head, the version", async () => {
		await appendEvents(3);
		await verifyRun(project());
		expect(recordNow()).toMatchObject({ v: 1, events: 3, headHash: headOf(3) });
		expect(recordNow()?.at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
		expect(out.join("\n")).toContain("Pass recorded under ~/.usertrust/verify");
		expect(process.exitCode).toBe(0);
	});

	it("a pass is recorded owner-only, under the user's home, and the vault is not written at all", async () => {
		await appendEvents(2);
		const before = tree(vaultDir());
		await verifyRun(project());
		// The AGENTS.md invariant as a test: a whole-tree listing, sizes and mtimes, is the same.
		expect(tree(vaultDir())).toEqual(before);
		expect(statSync(recordFile()).mode & 0o777).toBe(0o600);
		expect(statSync(join(recordFile(), "..")).mode & 0o777).toBe(0o700);
	});

	it("--json: passRecorded true, and the record's time is the verdict's verifiedAt", async () => {
		await appendEvents(2);
		await verifyRun(project(), { json: true });
		const r = json();
		expect(r.success).toBe(true);
		expect(r.data.passRecorded).toBe(true);
		expect(recordNow()?.at).toBe(r.data.verifiedAt);
	});

	it("anchor mode with its gates met writes it too", async () => {
		await appendEvents(2);
		const anchors = join(tempDir, "anchors.jsonl");
		writeFileSync(anchors, "");
		await verifyRun(project(), { json: true }, ["--anchor", anchors]);
		expect(json().data.passRecorded).toBe(true);
		expect(recordNow()).toMatchObject({ events: 2 });
	});

	it("verify again over the same vault still passes", async () => {
		await appendEvents(2);
		await verifyRun(project(), { json: true });
		out.length = 0;
		await verifyRun(project(), { json: true });
		const r = json();
		expect(r.success).toBe(true);
		expect(r.data.chainLength).toBe(2);
		expect(process.exitCode).toBe(0);
	});

	describe("writes nothing", () => {
		it("on a tampered chain", async () => {
			await appendEvents(2);
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			const first = JSON.parse(lines[0] ?? "{}") as { data: Record<string, unknown> };
			first.data.n = 999;
			lines[0] = JSON.stringify(first);
			writeFileSync(log, `${lines.join("\n")}\n`);
			await verifyRun(project(), { json: true });
			expect(json().success).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			nothingRecorded();
			expect(process.exitCode).toBe(1);
		});

		it("on an INCOMPLETE vault (a dead letter with no event on the chain)", async () => {
			await vaultWithOneLostEvent();
			await verifyRun(project(), { json: true });
			expect(json().data.valid).toBe(true);
			expect(json().data.complete).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			nothingRecorded();
			expect(process.exitCode).toBe(1);
		});

		it("when --require-anchor is not met", async () => {
			await appendEvents(2);
			await verifyRun(project(), { json: true }, ["--require-anchor"]);
			expect(json().success).toBe(false);
			expect(json().data.passRecorded).toBe(false);
			nothingRecorded();
			expect(process.exitCode).toBe(1);
		});

		it("on an empty vault", async () => {
			await verifyRun(project(), { json: true });
			expect(json().success).toBe(true);
			expect(json().data.passRecorded).toBe(false);
			nothingRecorded();
		});

		it("on no vault at all", async () => {
			const bare = mkdtempSync(join(tmpdir(), "trust-verify-pass-bare-"));
			try {
				await verifyRun(bare, { json: true });
				nothingRecorded();
			} finally {
				rmSync(bare, { recursive: true, force: true });
			}
		});
	});

	it("a failed verify leaves an older record exactly as it was", async () => {
		await appendEvents(2);
		await verifyRun(project());
		const path = recordFile();
		const before = readFileSync(path, "utf-8");
		const log = join(vaultDir(), "audit", "events.jsonl");
		const lines = readFileSync(log, "utf-8").trim().split("\n");
		const last = JSON.parse(lines[1] ?? "{}") as { data: Record<string, unknown> };
		last.data.n = 999;
		lines[1] = JSON.stringify(last);
		writeFileSync(log, `${lines.join("\n")}\n`);
		await verifyRun(project());
		expect(process.exitCode).toBe(1);
		expect(readFileSync(path, "utf-8")).toBe(before);
	});

	describe("a record that cannot be written changes neither the verdict nor the exit code", () => {
		const unchanged = () => {
			const r = json();
			expect(r.success).toBe(true);
			expect(r.data.valid).toBe(true);
			expect(r.data.passRecorded).toBe(false);
			expect(process.exitCode).toBe(0);
			expect(err.join("")).toContain("could not record the pass");
		};

		it("~/.usertrust is a file", async () => {
			await appendEvents(2);
			writeFileSync(join(home, ".usertrust"), "in the way");
			await verifyRun(project(), { json: true });
			unchanged();
		});

		it("~/.usertrust is a link (even to a real directory): refused, and nothing is written through it", async () => {
			await appendEvents(2);
			const elsewhere = join(tempDir, "elsewhere");
			mkdirSync(elsewhere);
			symlinkSync(elsewhere, join(home, ".usertrust"));
			await verifyRun(project(), { json: true });
			unchanged();
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("~/.usertrust/verify is a link", async () => {
			await appendEvents(2);
			const elsewhere = join(tempDir, "elsewhere");
			mkdirSync(elsewhere);
			mkdirSync(join(home, ".usertrust"));
			symlinkSync(elsewhere, join(home, ".usertrust", "verify"));
			await verifyRun(project(), { json: true });
			unchanged();
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("the record's own directory is a link", async () => {
			await appendEvents(2);
			const elsewhere = join(tempDir, "elsewhere");
			mkdirSync(elsewhere);
			mkdirSync(join(home, ".usertrust", "verify"), { recursive: true });
			symlinkSync(
				elsewhere,
				join(home, ".usertrust", "verify", passId(realpathSync(vaultDir()), hashesOf()[0] ?? "")),
			);
			await verifyRun(project(), { json: true });
			unchanged();
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("pass.json is a link, or a file that is not a record", async () => {
			await appendEvents(2);
			const path = recordFile();
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "not a record\n");
			await verifyRun(project(), { json: true });
			unchanged();
			expect(readFileSync(path, "utf-8")).toBe("not a record\n");
		});

		it("the vault is the home directory's own .usertrust (a project rooted at the home directory)", async () => {
			// ~/.usertrust IS the vault: the state directory would lie inside it.
			const asHome = join(tempDir, "asHome");
			mkdirSync(asHome);
			process.env.HOME = asHome;
			const w = createAuditWriter(asHome);
			try {
				await w.appendEvent({ kind: "test.event", actor: "sys", data: { n: 1 } });
			} finally {
				w.release();
			}
			const before = tree(join(asHome, VAULT_DIR));
			await verifyRun(asHome, { json: true });
			unchanged();
			expect(tree(join(asHome, VAULT_DIR))).toEqual(before);
		});
	});

	it("the vault's log linked to the state pass.json is not replaced by a pass", async () => {
		// A vault's author can compute the record's path from public things and aim the log at it.
		await appendEvents(1);
		const log = join(vaultDir(), "audit", "events.jsonl");
		const chain = readFileSync(log, "utf-8");
		const path = recordFile();
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, chain);
		rmSync(log);
		symlinkSync(path, log);
		await verifyRun(project(), { json: true });
		expect(json().data.valid).toBe(true);
		expect(json().data.passRecorded).toBe(false);
		expect(readFileSync(path, "utf-8")).toBe(chain);
		out.length = 0;
		await verifyRun(project(), { json: true });
		expect(json().data.chainLength).toBe(1);
	});

	describe("what a reader makes of it (a dashboard's check)", () => {
		const holds = (): boolean => {
			const record = recordNow();
			const reading = verifyVaultReading(vaultDir());
			return (
				record !== null &&
				passStillHolds(record, { valid: reading.result.valid, hashes: reading.orderedHashes })
			);
		};

		it("holds right after the pass, and while events are appended", async () => {
			await appendEvents(2);
			await verifyRun(project());
			expect(holds()).toBe(true);
			await appendEvents(2, 3);
			expect(holds()).toBe(true);
		});

		it("breaks when an event at or before the head is rewritten", async () => {
			await appendEvents(3);
			await verifyRun(project());
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			const second = JSON.parse(lines[1] ?? "{}") as { data: Record<string, unknown> };
			second.data.n = 999;
			lines[1] = JSON.stringify(second);
			writeFileSync(log, `${lines.join("\n")}\n`);
			expect(holds()).toBe(false);
		});

		it("breaks when events are removed from the end", async () => {
			await appendEvents(3);
			await verifyRun(project());
			const log = join(vaultDir(), "audit", "events.jsonl");
			const lines = readFileSync(log, "utf-8").trim().split("\n");
			writeFileSync(log, `${lines.slice(0, 2).join("\n")}\n`);
			expect(holds()).toBe(false);
		});

		it("a copy of the vault elsewhere inherits no record", async () => {
			await appendEvents(2);
			await verifyRun(project());
			const copy = join(tempDir, "copy");
			mkdirSync(join(copy, VAULT_DIR, "audit"), { recursive: true });
			writeFileSync(
				join(copy, VAULT_DIR, "audit", "events.jsonl"),
				readFileSync(join(vaultDir(), "audit", "events.jsonl")),
			);
			expect(readVerifyPass(join(copy, VAULT_DIR), hashesOf()[0] ?? "", home)).toBeNull();
		});
	});
});
