import { execFileSync } from "node:child_process";
import {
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MAX_RECORD_BYTES,
	parseVerifyPass,
	passId,
	passStillHolds,
	readVerifyPass,
	recordVerifyPass,
} from "../../src/audit/verify-pass.js";

interface Vector {
	name: string;
	text: string;
	chain: { valid: boolean; hashes: string[] };
	parses: boolean;
	holds: boolean;
}

interface IdVector {
	name: string;
	vaultPath: string;
	firstEventHash: string;
	id: string;
}

// The one file every reader of the format is tested against.
const golden = JSON.parse(
	readFileSync(new URL("./verify-pass.vectors.json", import.meta.url), "utf-8"),
) as { vectors: Vector[]; ids: IdVector[] };
const vectors = golden.vectors;

describe("verify pass record: golden vectors", () => {
	it("has vectors for every outcome", () => {
		expect(vectors.length).toBeGreaterThan(20);
		expect(vectors.some((v) => v.holds)).toBe(true);
		expect(vectors.some((v) => v.parses && !v.holds)).toBe(true);
		expect(vectors.some((v) => !v.parses)).toBe(true);
	});

	for (const v of vectors) {
		it(v.name, () => {
			const record = parseVerifyPass(v.text);
			expect(record !== null).toBe(v.parses);
			const holds = record !== null && passStillHolds(record, v.chain);
			expect(holds).toBe(v.holds);
		});
	}
});

describe("verify pass record: the id (the key a reader derives)", () => {
	it("has vectors", () => {
		expect(golden.ids.length).toBeGreaterThanOrEqual(4);
	});
	for (const v of golden.ids) {
		it(v.name, () => {
			expect(passId(v.vaultPath, v.firstEventHash)).toBe(v.id);
			expect(v.id).toMatch(/^[0-9a-f]{32}$/);
		});
	}
});

describe("pass record: the test run never touches the real home", () => {
	it("HOME is a temporary directory, for this process and for a child that inherits the environment", () => {
		const real = realpathSync(tmpdir());
		expect(realpathSync(process.env.HOME ?? "")).toContain(real);
		const child = execFileSync(
			process.execPath,
			["-e", "process.stdout.write(require('node:os').homedir())"],
			{
				encoding: "utf-8",
			},
		);
		expect(realpathSync(child)).toBe(realpathSync(process.env.HOME ?? ""));
	});
});

describe("recordVerifyPass", () => {
	let dir: string;
	let vault: string;
	let home: string;
	const AT = "2026-12-17T05:00:00.000Z";
	const hash = (c: string) => c.repeat(64);
	const event = (c: string) => ({ hash: hash(c) }) as never;
	const one = { result: { chainLength: 1 }, events: [event("a")] };
	const two = { result: { chainLength: 2 }, events: [event("a"), event("b")] };
	const statePath = (v: string, first: string) =>
		join(home, ".usertrust", "verify", passId(realpathSync(v), first), "pass.json");

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "trust-pass-")));
		vault = join(dir, "project", ".usertrust");
		home = join(dir, "home");
		mkdirSync(join(vault, "audit"), { recursive: true });
		mkdirSync(home);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("writes a record a strict reader accepts, owner-only, with no temp file left", () => {
		const out = recordVerifyPass(vault, two, AT, undefined, home);
		expect(out).toEqual({ recorded: true, at: AT, events: 2 });
		const record = readVerifyPass(vault, hash("a"), home);
		expect(record).toMatchObject({ v: 1, at: AT, events: 2, headHash: hash("b") });
		expect(record?.verifyVersion).toMatch(/^\d+\.\d+\.\d+/);
		const path = statePath(vault, hash("a"));
		expect(statSync(path).mode & 0o777).toBe(0o600);
		for (const d of [
			join(home, ".usertrust"),
			join(home, ".usertrust", "verify"),
			join(path, ".."),
		]) {
			expect(statSync(d).mode & 0o777).toBe(0o700);
		}
		expect(readFileSync(path, "utf-8").endsWith("\n")).toBe(true);
		expect(readdirSync(join(path, ".."))).toEqual(["pass.json"]);
	});

	it("writes nothing inside the vault", () => {
		recordVerifyPass(vault, two, AT, undefined, home);
		expect(readdirSync(vault)).toEqual(["audit"]);
		expect(readdirSync(join(vault, "audit"))).toEqual([]);
	});

	it("a record belongs to one vault: a moved or copied vault, or other first events, read none", () => {
		recordVerifyPass(vault, two, AT, undefined, home);
		const copy = join(dir, "copy", ".usertrust");
		mkdirSync(join(copy, "audit"), { recursive: true });
		expect(readVerifyPass(copy, hash("a"), home)).toBeNull();
		expect(readVerifyPass(vault, hash("c"), home)).toBeNull();
		expect(readVerifyPass(vault, hash("a"), home)).not.toBeNull();
	});

	it("replaces an older record", () => {
		recordVerifyPass(vault, one, AT, undefined, home);
		recordVerifyPass(vault, two, AT, undefined, home);
		expect(readVerifyPass(vault, hash("a"), home)).toMatchObject({
			events: 2,
			headHash: hash("b"),
		});
	});

	it("writes nothing for an empty vault", () => {
		const out = recordVerifyPass(
			vault,
			{ result: { chainLength: 0 }, events: [] },
			AT,
			undefined,
			home,
		);
		expect(out).toEqual({ recorded: false, reason: "empty" });
		expect(readdirSync(home)).toEqual([]);
	});

	it("writes nothing for a partial walk (events left out of it)", () => {
		const out = recordVerifyPass(
			vault,
			{ result: { chainLength: 1 }, events: [event("a"), event("b")] },
			AT,
			undefined,
			home,
		);
		expect(out).toEqual({ recorded: false, reason: "partial" });
		expect(readdirSync(home)).toEqual([]);
	});

	it("writes nothing when the head or the first event is not a hash", () => {
		for (const events of [[{ hash: "nope" }], [{ hash: hash("a") }, { hash: "nope" }]]) {
			const out = recordVerifyPass(
				vault,
				{ result: { chainLength: events.length }, events: events as never },
				AT,
				undefined,
				home,
			);
			expect(out).toEqual({ recorded: false, reason: "partial" });
		}
		expect(readdirSync(home)).toEqual([]);
	});

	describe("never through a link, never over what is not a record", () => {
		const refused = (out: ReturnType<typeof recordVerifyPass>) => {
			expect(out.recorded).toBe(false);
			expect(!out.recorded && out.reason).toBe("write-failed");
		};

		it("a link at ~/.usertrust", () => {
			const elsewhere = join(dir, "elsewhere");
			mkdirSync(elsewhere);
			symlinkSync(elsewhere, join(home, ".usertrust"));
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("a link at ~/.usertrust/verify", () => {
			const elsewhere = join(dir, "elsewhere");
			mkdirSync(elsewhere);
			mkdirSync(join(home, ".usertrust"));
			symlinkSync(elsewhere, join(home, ".usertrust", "verify"));
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("a link at the record's own directory", () => {
			const elsewhere = join(dir, "elsewhere");
			mkdirSync(elsewhere);
			mkdirSync(join(home, ".usertrust", "verify"), { recursive: true });
			symlinkSync(
				elsewhere,
				join(home, ".usertrust", "verify", passId(realpathSync(vault), hash("a"))),
			);
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readdirSync(elsewhere)).toEqual([]);
		});

		it("a link at pass.json is not replaced, and what it points at is not written", () => {
			const target = join(dir, "target.txt");
			writeFileSync(target, "keep me");
			const path = statePath(vault, hash("a"));
			mkdirSync(join(path, ".."), { recursive: true });
			symlinkSync(target, path);
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readFileSync(target, "utf-8")).toBe("keep me");
			expect(readVerifyPass(vault, hash("a"), home)).toBeNull();
		});

		it("an existing pass.json that is not a record is not replaced", () => {
			const path = statePath(vault, hash("a"));
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "not a record\n");
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readFileSync(path, "utf-8")).toBe("not a record\n");
		});

		it("an oversize pass.json is not replaced", () => {
			const path = statePath(vault, hash("a"));
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "x".repeat(MAX_RECORD_BYTES + 1));
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(statSync(path).size).toBe(MAX_RECORD_BYTES + 1);
		});

		it("a FIFO at pass.json is not opened or replaced, and does not block", () => {
			const path = statePath(vault, hash("a"));
			mkdirSync(join(path, ".."), { recursive: true });
			execFileSync("mkfifo", [path]);
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readVerifyPass(vault, hash("a"), home)).toBeNull();
			expect(statSync(path).isFIFO()).toBe(true);
		});

		it("the vault's own log linked to the state pass.json: the chain survives the pass", () => {
			// A vault's author can compute the record's path (it is a hash of public things) and point the
			// log at it. The chain then lives at the record's path; a pass must not replace it.
			const path = statePath(vault, hash("a"));
			mkdirSync(join(path, ".."), { recursive: true });
			const chain = `{"v":1,"seq":1,"hash":"${hash("a")}"}\n`;
			writeFileSync(path, chain);
			symlinkSync(path, join(vault, "audit", "events.jsonl"));
			refused(recordVerifyPass(vault, one, AT, undefined, home));
			expect(readFileSync(path, "utf-8")).toBe(chain);
		});
	});

	describe("the state directory and the vault never overlap", () => {
		it("a vault that is the state directory's parent (a project rooted at the home directory)", () => {
			mkdirSync(join(home, ".usertrust", "audit"), { recursive: true });
			const out = recordVerifyPass(join(home, ".usertrust"), one, AT, undefined, home);
			expect(out.recorded).toBe(false);
			expect(!out.recorded && out.reason).toBe("write-failed");
			expect(readdirSync(join(home, ".usertrust"))).toEqual(["audit"]);
		});

		it("a vault that lies inside the state directory", () => {
			const inside = join(home, ".usertrust", "verify", "abc", ".usertrust");
			mkdirSync(join(inside, "audit"), { recursive: true });
			const out = recordVerifyPass(inside, one, AT, undefined, home);
			expect(out.recorded).toBe(false);
		});

		it("a home reached through a link is compared by real path", () => {
			const linkHome = join(dir, "home-link");
			symlinkSync(home, linkHome);
			mkdirSync(join(home, ".usertrust", "audit"), { recursive: true });
			const out = recordVerifyPass(join(linkHome, ".usertrust"), one, AT, undefined, linkHome);
			expect(out.recorded).toBe(false);
		});

		it("a sibling whose name only starts like the state directory is not inside it", () => {
			mkdirSync(join(home, ".usertrust"), { recursive: true });
			const sibling = join(home, ".usertrust", "verify2", ".usertrust");
			mkdirSync(join(sibling, "audit"), { recursive: true });
			expect(recordVerifyPass(sibling, one, AT, undefined, home).recorded).toBe(true);
		});
	});

	it("a home that can be written through a link is fine: only what is below it is checked", () => {
		const linkHome = join(dir, "home-link");
		symlinkSync(home, linkHome);
		expect(recordVerifyPass(vault, one, AT, undefined, linkHome).recorded).toBe(true);
		expect(readVerifyPass(vault, hash("a"), linkHome)).not.toBeNull();
	});
});

describe("readVerifyPass", () => {
	let dir: string;
	let vault: string;
	let home: string;
	const first = "a".repeat(64);

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "trust-pass-read-")));
		vault = join(dir, ".usertrust");
		home = join(dir, "home");
		mkdirSync(vault);
		mkdirSync(home);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const recordDir = () => join(home, ".usertrust", "verify", passId(realpathSync(vault), first));

	it("is null when absent, when the first-event hash is not a hash, or when it is not a record", () => {
		expect(readVerifyPass(vault, first, home)).toBeNull();
		expect(readVerifyPass(vault, "nope", home)).toBeNull();
		mkdirSync(recordDir(), { recursive: true });
		writeFileSync(join(recordDir(), "pass.json"), "{}");
		expect(readVerifyPass(vault, first, home)).toBeNull();
	});

	it("is null for a link at pass.json, a large file and a FIFO, and never blocks", () => {
		mkdirSync(recordDir(), { recursive: true });
		const target = join(dir, "real.json");
		recordVerifyPass(
			vault,
			{ result: { chainLength: 1 }, events: [{ hash: first } as never] },
			"2026-12-17T05:00:00.000Z",
			undefined,
			home,
		);
		const text = readFileSync(join(recordDir(), "pass.json"), "utf-8");
		writeFileSync(target, text);
		rmSync(join(recordDir(), "pass.json"));
		symlinkSync(target, join(recordDir(), "pass.json"));
		expect(readVerifyPass(vault, first, home)).toBeNull();
		rmSync(join(recordDir(), "pass.json"));
		writeFileSync(join(recordDir(), "pass.json"), text + " ".repeat(MAX_RECORD_BYTES));
		expect(readVerifyPass(vault, first, home)).toBeNull();
		rmSync(join(recordDir(), "pass.json"));
		execFileSync("mkfifo", [join(recordDir(), "pass.json")]);
		expect(readVerifyPass(vault, first, home)).toBeNull();
	});

	it("is null when the record is held under a link", () => {
		recordVerifyPass(
			vault,
			{ result: { chainLength: 1 }, events: [{ hash: first } as never] },
			"2026-12-17T05:00:00.000Z",
			undefined,
			home,
		);
		expect(readVerifyPass(vault, first, home)).not.toBeNull();
		const moved = join(dir, "moved");
		mkdirSync(moved);
		rmSync(join(home, ".usertrust", "verify"), { recursive: true });
		symlinkSync(moved, join(home, ".usertrust", "verify"));
		expect(readVerifyPass(vault, first, home)).toBeNull();
	});
});
