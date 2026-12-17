import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock @clack/prompts before importing init
vi.mock("@clack/prompts", () => ({
	intro: vi.fn(),
	outro: vi.fn(),
	text: vi.fn(),
	password: vi.fn(),
	confirm: vi.fn(),
	log: {
		info: vi.fn(),
		success: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		step: vi.fn(),
		message: vi.fn(),
	},
	spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
	isCancel: vi.fn(() => false),
}));

// Mock key validation to avoid network calls
vi.mock("../../src/cli/validate-key.js", () => ({
	detectProvider: vi.fn((key: string) => {
		if (key.startsWith("sk-ant-")) return "anthropic";
		if (key.startsWith("sk-")) return "openai";
		return null;
	}),
	validateKey: vi.fn().mockResolvedValue({ valid: true }),
	maskKey: vi.fn((key: string) => `${key.slice(0, 8)}••••••••`),
}));

import * as clack from "@clack/prompts";
import { run } from "../../src/cli/init.js";

describe("usertrust init (interactive)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-init-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("creates vault with one API key and recommended rates", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123") // first key
			.mockResolvedValueOnce(""); // empty = done
		vi.mocked(clack.text).mockResolvedValueOnce("50"); // budget
		vi.mocked(clack.confirm).mockResolvedValueOnce(true); // recommended rates

		await run(tempDir);

		const configPath = join(tempDir, ".usertrust", "usertrust.config.json");
		expect(existsSync(configPath)).toBe(true);

		const config = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(config.budget).toBe(500_000); // $50 × 10,000
		expect(config.providers).toHaveLength(1);
		expect(config.providers[0].name).toBe("anthropic");
		expect(config.pricing).toBe("recommended");
	});

	it("creates .env with API keys", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("sk-proj-openai-key456")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("100");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);

		await run(tempDir);

		const envPath = join(tempDir, ".usertrust", ".env");
		expect(existsSync(envPath)).toBe(true);

		const envContent = readFileSync(envPath, "utf-8");
		expect(envContent).toContain('ANTHROPIC_API_KEY="sk-ant-api03-testkey123"');
		expect(envContent).toContain('OPENAI_API_KEY="sk-proj-openai-key456"');
	});

	it("writes .gitignore with .env entry", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("50");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);

		await run(tempDir);

		const gitignore = readFileSync(join(tempDir, ".usertrust", ".gitignore"), "utf-8");
		expect(gitignore).toContain(".env");
	});

	it("sets vault permissions to 700", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("50");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);

		await run(tempDir);

		const stats = statSync(join(tempDir, ".usertrust"));
		expect(stats.mode & 0o777).toBe(0o700);
	});

	it("does not overwrite existing vault without --reconfigure", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("50");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);
		await run(tempDir);

		// Second init: carries on, says the vault exists, keeps its config
		await run(tempDir);
		expect(clack.log.info).toHaveBeenCalledWith(expect.stringContaining("already exists"));
	});

	it("--reconfigure overwrites existing vault", async () => {
		// First init
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("50");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);
		await run(tempDir);

		// Reconfigure with different budget
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-newkey456")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("200");
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);
		await run(tempDir, { reconfigure: true });

		const config = JSON.parse(
			readFileSync(join(tempDir, ".usertrust", "usertrust.config.json"), "utf-8"),
		);
		expect(config.budget).toBe(2_000_000); // $200 × 10,000
	});

	it("converts dollar budget to usertokens", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text).mockResolvedValueOnce("100.50"); // $100.50
		vi.mocked(clack.confirm).mockResolvedValueOnce(true);

		await run(tempDir);

		const config = JSON.parse(
			readFileSync(join(tempDir, ".usertrust", "usertrust.config.json"), "utf-8"),
		);
		expect(config.budget).toBe(1_005_000); // $100.50 × 10,000
	});

	// D8: the custom-rate wizard writes four-tier examples.
	it("writes all four tiers when the operator supplies cache rates", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123") // key
			.mockResolvedValueOnce(""); // done adding keys
		vi.mocked(clack.text)
			.mockResolvedValueOnce("50") // budget
			.mockResolvedValueOnce("claude-sonnet-4-6") // model to edit
			.mockResolvedValueOnce("35") // input rate $/1M
			.mockResolvedValueOnce("170") // output rate $/1M
			.mockResolvedValueOnce("4") // cache-read rate $/1M
			.mockResolvedValueOnce("45") // cache-write rate $/1M
			.mockResolvedValueOnce("72") // cache-write 1-hour rate $/1M
			.mockResolvedValueOnce(""); // done editing models
		vi.mocked(clack.confirm)
			.mockResolvedValueOnce(false) // useRecommended? -> no, custom
			.mockResolvedValueOnce(false); // configure local inference? -> no

		await run(tempDir);

		const config = JSON.parse(
			readFileSync(join(tempDir, ".usertrust", "usertrust.config.json"), "utf-8"),
		);
		expect(config.pricing).toBe("custom");
		expect(config.customRates["claude-sonnet-4-6"]).toEqual({
			inputPer1k: 350,
			outputPer1k: 1700,
			cacheReadPer1k: 40,
			cacheWritePer1k: 450,
			cacheWrite1hPer1k: 720,
		});
	});

	it("omits (not zeroes) cache tiers left blank in the custom-rate wizard", async () => {
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text)
			.mockResolvedValueOnce("50")
			.mockResolvedValueOnce("claude-sonnet-4-6")
			.mockResolvedValueOnce("35") // input rate $/1M
			.mockResolvedValueOnce("170") // output rate $/1M
			.mockResolvedValueOnce("") // cache-read rate: blank
			.mockResolvedValueOnce("") // cache-write rate: blank
			.mockResolvedValueOnce("") // cache-write 1-hour rate: blank
			.mockResolvedValueOnce("");
		vi.mocked(clack.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(false);

		await run(tempDir);

		const config = JSON.parse(
			readFileSync(join(tempDir, ".usertrust", "usertrust.config.json"), "utf-8"),
		);
		const rate = config.customRates["claude-sonnet-4-6"];
		expect(rate).toEqual({ inputPer1k: 350, outputPer1k: 1700 });
		expect(rate).not.toHaveProperty("cacheReadPer1k");
		expect(rate).not.toHaveProperty("cacheWritePer1k");
		expect(rate).not.toHaveProperty("cacheWrite1hPer1k");
	});

	// A charge is added up exactly, so a rate finer than six places per 1K is refused. `x * 10` alone turns 0.07 into
	// 0.7000000000000001, which the wizard would then skip: the model would silently keep its table rate.
	it("writes clean per-1K rates for dollar rates whose float product has noise, and keeps the model", async () => {
		expect(0.07 * 10).not.toBe(0.7); // positive control: the plain product is noisy
		vi.mocked(clack.password)
			.mockResolvedValueOnce("sk-ant-api03-testkey123")
			.mockResolvedValueOnce("");
		vi.mocked(clack.text)
			.mockResolvedValueOnce("50")
			.mockResolvedValueOnce("claude-sonnet-4-6")
			.mockResolvedValueOnce("0.07") // input rate $/1M
			.mockResolvedValueOnce("0.3") // output rate $/1M
			.mockResolvedValueOnce("0.57") // cache-read rate $/1M (0.57 * 10 is 5.699999999999999)
			.mockResolvedValueOnce("") // cache-write rate: blank
			.mockResolvedValueOnce("") // cache-write 1-hour rate: blank
			.mockResolvedValueOnce("");
		vi.mocked(clack.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(false);

		await run(tempDir);

		const config = JSON.parse(
			readFileSync(join(tempDir, ".usertrust", "usertrust.config.json"), "utf-8"),
		);
		expect(config.pricing).toBe("custom");
		expect(config.customRates["claude-sonnet-4-6"]).toEqual({
			inputPer1k: 0.7,
			outputPer1k: 3,
			cacheReadPer1k: 5.7,
		});
	});

	it("--json flag produces non-interactive output with defaults", async () => {
		await run(tempDir, { json: true });

		const configPath = join(tempDir, ".usertrust", "usertrust.config.json");
		expect(existsSync(configPath)).toBe(true);

		const config = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(config.budget).toBe(50_000); // default
		expect(config.providers).toEqual([]);
		expect(config.pricing).toBe("recommended");
	});
});

/**
 * The CLI itself, spawned as a shell runs it with no terminal on stdin (CI, a pipe, a
 * container): its stdin is a pipe, closed at once. tsx runs it from source.
 */
describe("usertrust init without a terminal (the CLI)", () => {
	const repoRoot = join(import.meta.dirname, "..", "..", "..", "..");
	const TSX = join(repoRoot, "node_modules", ".bin", "tsx");
	const MAIN = join(repoRoot, "packages", "core", "src", "cli", "main.ts");

	function runCli(cwd: string, args: string[]) {
		const r = spawnSync(TSX, [MAIN, ...args], {
			cwd,
			encoding: "utf-8",
			timeout: 30_000,
			input: "",
		});
		return { code: r.status, stdout: r.stdout, stderr: r.stderr };
	}

	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-init-cli-"));
	});
	afterEach(() => {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	});

	it("creates the vault with the defaults, asks nothing, and exits 0", () => {
		const { code, stdout, stderr } = runCli(dir, ["init"]);
		expect(stdout).not.toContain("Paste your API key");
		expect(stderr).not.toContain("unsettled top-level await");
		expect(code).toBe(0);
		const configPath = join(dir, ".usertrust", "usertrust.config.json");
		expect(existsSync(configPath)).toBe(true);
		expect(JSON.parse(readFileSync(configPath, "utf-8")).budget).toBe(50_000);
		expect(stdout).toContain("Vault created at");
	}, 40_000);

	it("prints a vault path with control characters scrubbed", () => {
		// A directory name the filesystem accepts and a terminal would act on.
		const hostile = mkdtempSync(join(dir, "vault-\x1b[2J\u009b31m-"));
		const { code, stdout, stderr } = runCli(hostile, ["init"]);
		expect(code).toBe(0);
		expect(existsSync(join(hostile, ".usertrust", "usertrust.config.json"))).toBe(true);
		expect(stdout).toContain("Vault created at");
		expect(stdout + stderr).not.toContain("\x1b");
		expect(stdout + stderr).not.toContain("\u009b");
		expect(stdout).toContain("vault-?[2J?31m-");
	}, 40_000);

	it("--reconfigure refuses rather than overwrite the vault with the defaults", () => {
		expect(runCli(dir, ["init"]).code).toBe(0);
		const configPath = join(dir, ".usertrust", "usertrust.config.json");
		const before = readFileSync(configPath, "utf-8");
		const { code, stderr } = runCli(dir, ["init", "--reconfigure"]);
		expect(code).toBe(1);
		expect(stderr).toContain("usertrust init failed: --reconfigure asks what to change");
		expect(readFileSync(configPath, "utf-8")).toBe(before);
	}, 40_000);

	it.skipIf(process.getuid?.() === 0)(
		"exits non-zero, with a message, when the vault cannot be written",
		() => {
			chmodSync(dir, 0o555);
			const { code, stderr } = runCli(dir, ["init"]);
			expect(code).not.toBe(0);
			expect(code).not.toBeNull();
			expect(stderr).toContain("usertrust init failed");
			expect(existsSync(join(dir, ".usertrust"))).toBe(false);
		},
		40_000,
	);
});
