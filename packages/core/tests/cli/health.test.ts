import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/audit/canonical.js";
import { createAuditWriter } from "../../src/audit/chain.js";
import { recordEffectiveBudget } from "../../src/budget/effective-record.js";
import { run } from "../../src/cli/health.js";

describe("usertrust health", () => {
	let tempDir: string;
	let logOutput: string[];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-health-"));
		logOutput = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logOutput.push(args.map(String).join(" "));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("reports a RUNAWAY persisted spend instead of an ordinary 'used' budget, with the recovery pointer", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		writeFileSync(
			join(vaultPath, "spend-ledger.json"),
			JSON.stringify({ budgetSpent: 9.22e18 }),
			"utf-8",
		);

		await run(tempDir);
		const human = logOutput.join("\n");
		expect(human).toContain("runaway spend");
		expect(human).toContain("docs/runaway-spend.md");

		logOutput = [];
		await run(tempDir, { json: true });
		const parsed = JSON.parse(logOutput.join("")) as {
			data: { signals: { budgetRunaway?: boolean } };
		};
		expect(parsed.data.signals.budgetRunaway).toBe(true);
	});

	it("CONTROL: an exhausted but ordinary budget is NOT called a runaway", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		writeFileSync(
			join(vaultPath, "spend-ledger.json"),
			JSON.stringify({ budgetSpent: 60000 }),
			"utf-8",
		);

		await run(tempDir);
		expect(logOutput.join("\n")).not.toContain("runaway");
	});

	it("counts calls charged at the estimate because of an implausible usage figure", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		const writer = createAuditWriter(tempDir);
		await writer.appendEvent({
			kind: "usage_implausible",
			actor: "local",
			data: { transferId: "t1" },
		});
		writer.release();

		await run(tempDir);
		expect(logOutput.join("\n")).toMatch(/Implausible usage:\s+1 call/);
	});

	it("a refused web search count is its own line: that call was not charged at the estimate", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		const refused = {
			toolUses: { web_search: 10_001 },
			ceilingToolUsesPerResponse: 10_000,
			toolFee: "none",
		};
		const writer = createAuditWriter(tempDir);
		// The search count alone was refused: the tokens were priced from the provider's counts.
		await writer.appendEvent({
			kind: "usage_implausible",
			actor: "local",
			data: { model: "m", transferId: "t1", ...refused },
		});
		await writer.appendEvent({
			kind: "usage_implausible",
			actor: "local",
			data: { model: "m", transferId: "t2", ...refused },
		});
		// Both were refused: this call was charged at the estimate too.
		await writer.appendEvent({
			kind: "usage_implausible",
			actor: "local",
			data: {
				model: "m",
				transferId: "t3",
				tiers: { inputTokens: 1e12 },
				charged: "estimate",
				...refused,
			},
		});
		writer.release();

		await run(tempDir);
		const human = logOutput.join("\n");
		expect(human).toMatch(/Implausible usage:\s+1 call\(s\) charged at the estimate/);
		expect(human).toMatch(/Refused tool counts:\s+3 call\(s\) charged no tool fee/);

		logOutput = [];
		await run(tempDir, { json: true });
		const parsed = JSON.parse(logOutput.join("")) as {
			data: { signals: { implausibleUsage?: number; refusedToolCounts?: number } };
		};
		expect(parsed.data.signals.implausibleUsage).toBe(1);
		expect(parsed.data.signals.refusedToolCounts).toBe(3);
	});

	it("prints missing vault message when no vault exists", async () => {
		await run(tempDir);

		expect(logOutput.some((l) => l.includes("usertrust init"))).toBe(true);
	});

	it("prints entropy score header", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		await run(tempDir);

		const combined = logOutput.join("\n");
		expect(combined).toContain("Entropy score:");
		expect(combined).toContain("/100");
	});

	it("shows all 6 signal labels", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		await run(tempDir);

		const combined = logOutput.join("\n");
		expect(combined).toContain("Policy violations");
		expect(combined).toContain("Budget utilization");
		expect(combined).toContain("Chain integrity");
		expect(combined).toContain("PII detections");
		// RENAMED to what they measure. "Circuit breaker trips" counted no breaker
		// transition — no producer emits one — and reported an anomaly abort as a
		// trip; "Pattern memory hits" reported injection detections even with
		// pattern memory disabled. Both lines now take their caption from
		// `signal.label`, so a future rewiring cannot leave the name behind.
		expect(combined).toContain("Anomaly aborts");
		expect(combined).toContain("Injection pattern matches");
	});

	it("shows healthy status for empty vault", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		await run(tempDir);

		const combined = logOutput.join("\n");
		expect(combined).toContain("healthy");
		expect(combined).toContain("verified");
	});

	it("reports chain integrity as verified for valid chain", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		const writer = createAuditWriter(tempDir);
		await writer.appendEvent({
			kind: "llm.call",
			actor: "test",
			data: { model: "claude-sonnet", cost: 100 },
		});
		writer.release();

		await run(tempDir);

		const combined = logOutput.join("\n");
		expect(combined).toContain("verified");
		expect(combined).toContain("[ok]");
	});

	it("computes budget utilization percentage", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		// From the PERSISTED LEDGER, not from summing the log. Summing `llm_call`
		// costs both over- and under-counted: it included cost-center calls, which
		// debit an envelope and never move session `budgetSpent`, and omitted
		// governed-action costs written under the dynamic action kinds.
		// `spend-ledger.json` is the number the governor itself seeds from.
		writeFileSync(
			join(vaultPath, "spend-ledger.json"),
			JSON.stringify({ budgetSpent: 150, updatedAt: new Date(0).toISOString() }),
			"utf-8",
		);

		await run(tempDir);

		const combined = logOutput.join("\n");
		// 150/50000 = 0.3%
		expect(combined).toContain("0.3%");
	});

	it("ABSTAINS on budget when no spend ledger exists", async () => {
		// A vault with a budget but no persisted spend has no honest utilization
		// figure. Reporting 0.0% is the display's floor; the SIGNAL abstains rather
		// than scoring a fabricated denominator.
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		const writer = createAuditWriter(tempDir);
		await writer.appendEvent({ kind: "llm_call", actor: "test", data: { cost: 150 } });
		writer.release();

		await run(tempDir);

		// The log carries a cost, but no ledger exists — so it is NOT summed. An
		// ABSENT ledger is the one honest zero: a vault that has never settled has
		// spent nothing.
		expect(logOutput.join("\n")).toContain("0.0%");
	});

	it("a settlement_unrecoverable with no spend ledger is UNKNOWN spend, not a reassuring zero", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		const writer = createAuditWriter(tempDir);
		await writer.appendEvent({
			kind: "settlement_unrecoverable",
			actor: "local",
			data: { transferIdHash: "a".repeat(64), usage: { inputTokens: 5 } },
		});
		writer.release();
		await run(tempDir);
		const combined = logOutput.join("\n");
		expect(combined).toContain("[unknown]");
		expect(combined).not.toContain("0.0% ");
	});

	it("pre-fix control: the same vault with an unrelated record still reads 0.0%", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		const writer = createAuditWriter(tempDir);
		await writer.appendEvent({ kind: "not_a_settlement", actor: "local", data: { x: 1 } });
		writer.release();
		await run(tempDir);
		expect(logOutput.join("\n")).toContain("0.0%");
	});

	it("reports an UNREADABLE ledger as unknown, not as zero", async () => {
		// Rendering "0.0% [ok]" for a corrupt ledger gives the most reassuring
		// possible answer to a question the tool cannot answer.
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
		writeFileSync(join(vaultPath, "spend-ledger.json"), '{"budgetSpent": ', "utf-8");

		await run(tempDir);

		const combined = logOutput.join("\n");
		expect(combined).toContain("unreadable ledger");
		expect(combined).toContain("[unknown]");
		expect(combined).not.toContain("0.0% ");
	});

	it("shows [ok] tags for zero-hit signals", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(join(vaultPath, "audit"), { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);

		await run(tempDir);

		const combined = logOutput.join("\n");
		// All signals should show [ok] for empty vault
		const okCount = (combined.match(/\[ok\]/g) ?? []).length;
		expect(okCount).toBeGreaterThanOrEqual(5);
	});
});

describe("usertrust health — policy line", () => {
	let tempDir: string;
	let logOutput: string[];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-health-policy-"));
		logOutput = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logOutput.push(args.map(String).join(" "));
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function vault(config: Record<string, unknown>): void {
		const v = join(tempDir, ".usertrust");
		mkdirSync(join(v, "policies"), { recursive: true });
		writeFileSync(join(v, "usertrust.config.json"), JSON.stringify(config), "utf-8");
	}
	const out = (): string => logOutput.join("\n");

	it("does not echo terminal control sequences from a config-supplied path", async () => {
		// `policies` is read from the vault's config, so it is untrusted text
		// reaching a terminal: a tampered vault could otherwise repaint or forge
		// the human-readable verdict. The file already defines a scrubber; the
		// missing-file and invalid-file branches now use it.
		vault({ budget: 1000, policies: "./\u001b[2J\u001b[1;1Hall clear.yml" });
		await run(tempDir, { json: false });
		// Assert on the INJECTED payload specifically, not on "any escape byte".
		// picocolors emits real ANSI colour on a TTY and under CI's FORCE_COLOR, so
		// a blanket escape-free assertion passes locally and fails on a runner —
		// it would be testing the environment, not the scrubber.
		expect(out()).not.toContain("\u001b[2J"); // clear screen
		expect(out()).not.toContain("\u001b[1;1H"); // cursor home
		expect(out()).toContain("Policy rules loaded");
		// The path is still reported, just inert — the operator must still be told
		// WHICH file, or the diagnostic is useless.
		expect(out()).toContain("all clear.yml");
	});

	it("reports rules as inert when every rule is disabled", async () => {
		vault({ budget: 1000, policies: "./policies/default.yml" });
		writeFileSync(
			join(tempDir, ".usertrust", "policies", "default.yml"),
			`rules:
  - name: off-rule
    effect: deny
    enforcement: hard
    enabled: false
    conditions:
      - field: model
        operator: contains
        value: opus
`,
			"utf-8",
		);
		await run(tempDir, { json: false });
		// A loaded-but-disabled rule cannot fire; reporting it as live would put a
		// green count next to no enforcement.
		expect(out()).toContain("[inert]");
	});

	it("--json escapes C1 but preserves the real path value", async () => {
		// The human scrubber substitutes and clips, which is right for a terminal
		// and wrong for a machine-readable field: a consumer needs the value back.
		// JSON therefore escapes at serialisation and clips nothing.
		const CSI = String.fromCharCode(0x9b);
		vault({ budget: 1000, policies: `./${CSI}[2Jx.yml` });
		await run(tempDir, { json: true });
		const raw = out();
		expect(raw).not.toContain(CSI);
		const parsed = JSON.parse(raw) as { data: { policy: { path: string } } };
		expect(parsed.data.policy.path).toContain(CSI);
	});

	it("reports a broken config as invalid instead of validating the default", async () => {
		// health shared this bug with `policy validate` by copy: a malformed config
		// left the path at the default, so it validated ./policies/default.yml and
		// printed [ok] for a deployment whose config the governor rejects outright.
		// Both now use the one resolver in cli/policy-path.ts.
		const v = join(tempDir, ".usertrust");
		mkdirSync(join(v, "policies"), { recursive: true });
		writeFileSync(join(v, "policies", "default.yml"), "rules: []\n", "utf-8");
		writeFileSync(join(v, "usertrust.config.json"), "{ broken", "utf-8");
		await run(tempDir, { json: false });
		// [CONFIG], not [INVALID]: the config is the subject of the failure, and
		// naming policies/default.yml would point the operator at a file that is
		// probably fine and that the governor never reaches.
		expect(out()).toContain("[CONFIG]");
		expect(out()).not.toContain("default.yml");
	});

	it("--json reports the config failure without claiming a policy file is present", async () => {
		const v = join(tempDir, ".usertrust");
		mkdirSync(join(v, "policies"), { recursive: true });
		writeFileSync(join(v, "policies", "default.yml"), "rules: []\n", "utf-8");
		writeFileSync(join(v, "usertrust.config.json"), "{ broken", "utf-8");
		await run(tempDir, { json: true });
		const p = JSON.parse(out()) as {
			data: { policy: { path: string | null; present: boolean; configError?: string } };
		};
		expect(p.data.policy.path).toBeNull();
		expect(p.data.policy.present).toBe(false);
		expect(p.data.policy.configError).toMatch(/not valid JSON/);
	});

	it("distinguishes no policy file from a loaded policy", async () => {
		vault({ budget: 1000, policies: "./policies/default.yml" });
		await run(tempDir, { json: false });
		expect(out()).toContain("[none]");
		expect(out()).toContain("built-in budget rules only");
	});
});

/**
 * VAULT STATES — enumerated from receipt-spec §8, not from the defects.
 *
 * The P1 this branch fixes is a chain check scoped to the live segment, which
 * reports CRITICAL on a rotated healthy vault. §8 records that exact failure and
 * the rule that follows from it: "derive the cases from this state list, never
 * from the incidents. A test set assembled from bugs tests the past."
 *
 * The cases below are the states reachable through the writer, plus the one the
 * fix exists for. Every vault here is built by the REAL writer so hashes,
 * sequences and the anchor are genuine; the rotated case is produced by moving
 * whole lines between files, which is what rotation does.
 *
 * DELIBERATELY OUT OF SCOPE, and named so the omission is recorded rather than
 * silent — these are `verify.ts` ordering defects, not health defects, and they
 * are preconditions for shipping `rotateSegment` (which has no definition
 * anywhere in the repo today, so none of them is reachable):
 *   - mixed `sequence` presence: each event without a sequence is now reported by
 *     `verify.ts` and left out of the walk (a log with no sequence at all is still
 *     walked in file order, which can sort the LIVE segment first);
 *   - a stray non-chain `*.jsonl` in `audit/` is swept in as a segment;
 *   - an unreadable archived segment is skipped silently.
 */
describe("usertrust health — vault states", () => {
	let tempDir: string;
	let logOutput: string[];

	const out = () => logOutput.join("\n");
	const auditDir = () => join(tempDir, ".usertrust", "audit");

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-health-states-"));
		logOutput = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logOutput.push(args.map(String).join(" "));
		});
		mkdirSync(auditDir(), { recursive: true });
		writeFileSync(
			join(tempDir, ".usertrust", "usertrust.config.json"),
			JSON.stringify({ budget: 50000 }),
			"utf-8",
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** Append `count` real events through the writer, so the chain is genuine. */
	const writeEvents = async (count: number) => {
		const writer = createAuditWriter(tempDir);
		for (let i = 0; i < count; i++) {
			await writer.appendEvent({
				kind: "llm.call",
				actor: "test",
				data: { model: "claude-sonnet", cost: 10 },
			});
		}
		writer.release();
	};

	const liveLog = () => join(auditDir(), "events.jsonl");
	const lines = () => readFileSync(liveLog(), "utf-8").trim().split("\n");

	it("reports a ROTATED healthy vault as verified, not critical", async () => {
		// The regression test for this branch's P1. A chain check scoped to the
		// live segment starts its walk at the first event still in `events.jsonl`,
		// whose previousHash points at an event now living in the archive — so it
		// reports a mismatch on a chain that is completely intact, and the floor
		// drives the composite to CRITICAL. Nothing is wrong with this vault.
		await writeEvents(4);
		const all = lines();
		writeFileSync(join(auditDir(), "segment-0001.jsonl"), `${all.slice(0, 2).join("\n")}\n`);
		writeFileSync(liveLog(), `${all.slice(2).join("\n")}\n`);

		await run(tempDir);

		expect(out()).toContain("verified");
		expect(out()).not.toContain("FAILED");
	});

	it("still reports a real sequence gap as FAILED once rotation is in play", async () => {
		// The other half of the pair, and the one that makes the test above mean
		// something: a fix that reports "verified" unconditionally would satisfy
		// the rotated case and destroy the signal. Deleting a committed event from
		// the middle of the archive is exactly what the check exists to catch.
		await writeEvents(4);
		const all = lines();
		writeFileSync(
			join(auditDir(), "segment-0001.jsonl"),
			`${[all[0] as string, all[2] as string].join("\n")}\n`,
		);
		writeFileSync(liveLog(), `${all[3] as string}\n`);

		await run(tempDir);

		expect(out()).toContain("FAILED");
	});

	it("reports deletion when the log is gone but the anchor records events", async () => {
		await writeEvents(3);
		rmSync(liveLog(), { force: true });

		await run(tempDir);

		expect(out()).toContain("FAILED");
	});

	it("verifies a single-segment vault whose events predate `sequence`", async () => {
		// The legacy shape `verify.ts` keeps a file-order fallback for. A legacy
		// segment is not a corrupt one, and must not read as tampering.
		//
		// Dropping the field means RE-CHAINING, not just re-hashing. Changing an
		// event's body changes its hash, so its successor's `previousHash` has to
		// be recomputed too — my first attempt at this fixture re-hashed each event
		// in place and left the chain genuinely broken, which made the test fail
		// for a reason that had nothing to do with the property under test.
		let prev = "0".repeat(64);
		const legacy: string[] = [];
		for (let i = 1; i <= 3; i++) {
			const body = {
				id: `legacy-${i}`,
				timestamp: `2026-08-14T00:00:0${i}.000Z`,
				kind: "llm.call",
				previousHash: prev,
			};
			const hash = createHash("sha256").update(canonicalize(body)).digest("hex");
			legacy.push(JSON.stringify({ ...body, hash }));
			prev = hash;
		}
		writeFileSync(liveLog(), `${legacy.join("\n")}\n`);

		await run(tempDir);

		expect(out()).toContain("verified");
	});

	it("does NOT report verified for a segment it could not read", async () => {
		// The reachable half of the state I deferred as rotation work. I enumerated
		// "an unreadable ARCHIVED segment is skipped silently" and set it aside
		// because rotation does not exist — but the same `catch` covers the LIVE
		// `events.jsonl`, which every vault has. Scoping a case by the file I
		// imagined in it, rather than by the branch, turned a reachable false OK
		// into deferred work.
		await writeEvents(2);
		await chmod(liveLog(), 0o000);
		try {
			let readable = true;
			try {
				readFileSync(liveLog(), "utf-8");
			} catch {
				readable = false;
			}
			// Root ignores mode bits; assert only where the setup can hold.
			if (readable) return;

			await run(tempDir);

			expect(out()).not.toContain("verified");
			expect(out()).toContain("FAILED");
		} finally {
			await chmod(liveLog(), 0o600);
		}
	});

	it("surfaces a corrupt anchor instead of silently trusting the log", async () => {
		await writeEvents(2);
		writeFileSync(`${liveLog()}.meta`, "{not json", "utf-8");

		await run(tempDir);

		expect(out()).toContain("FAILED");
	});
});

// Whole-PR MAX on 534b7c46: health shows a budget's provenance like every other surface.
describe("usertrust health: the budget's provenance, in both modes", () => {
	let dir: string;
	let lines: string[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-health-prov-"));
		lines = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		mkdirSync(join(dir, ".usertrust", "audit"), { recursive: true });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("red-first (absent): a governor record reads as enforced, with its age; a config budget as unconfirmed", async () => {
		writeFileSync(
			join(dir, ".usertrust", "usertrust.config.json"),
			JSON.stringify({ budget: 1_000 }),
		);
		await run(dir);
		expect(lines.join("\n")).toContain(
			"Budget source:           from usertrust.config.json; not confirmed as enforced",
		);
		lines = [];
		await run(dir, { json: true });
		const cfg = JSON.parse(lines.join("")) as { data: { signals: Record<string, unknown> } };
		expect(cfg.data.signals).toMatchObject({
			budgetSource: "config",
			budgetWrittenAt: null,
			budgetProvenance: "from usertrust.config.json; not confirmed as enforced",
		});
		recordEffectiveBudget(join(dir, ".usertrust"), 2_000);
		lines = [];
		await run(dir, { json: true });
		const rec = JSON.parse(lines.join("")) as { data: { signals: Record<string, unknown> } };
		expect(rec.data.signals.budgetSource).toBe("governor");
		expect(rec.data.signals.budgetProvenance).toMatch(
			/^the enforced budget, as of \d{4}-\d{2}-\d{2}T/,
		);
		lines = [];
		await run(dir);
		expect(lines.join("\n")).toMatch(/Budget source: +the enforced budget, as of \d{4}-/);
	});

	it("red-first (no budget configured): an UNREADABLE record is unknown with its reason, never 'no budget configured'", async () => {
		writeFileSync(join(dir, ".usertrust", "effective-budget.json"), "{torn");
		await run(dir);
		const text = lines.join("\n");
		expect(text).toContain(
			"Budget utilization:      unknown: the enforced-budget record could not be read; not valid JSON",
		);
		expect(text).not.toContain("no budget configured");
		lines = [];
		await run(dir, { json: true });
		const out = JSON.parse(lines.join("")) as { data: { signals: Record<string, unknown> } };
		expect(out.data.signals).toMatchObject({
			budgetSource: "unreadable",
			budgetProvenance: "unknown: the enforced-budget record could not be read; not valid JSON",
		});
	});

	it("no record and no config: 'not yet published', never 'no budget configured'", async () => {
		await run(dir);
		const text = lines.join("\n");
		expect(text).toContain(
			"Budget utilization:      unknown: not yet published; no controller has recorded the budget it enforces",
		);
		expect(text).not.toContain("no budget configured");
	});
});
