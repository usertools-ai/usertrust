import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/pricing.js";

describe("usertrust pricing", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "trust-pricing-"));
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("displays recommended rates when no vault exists", async () => {
		await run(tempDir, { json: false });

		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("recommended"));
	});

	it("displays custom rates when configured", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(vaultPath, { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({
				budget: 50_000,
				pricing: "custom",
				customRates: {
					"claude-sonnet-4-6": { inputPer1k: 25, outputPer1k: 120 },
				},
				providers: [{ name: "anthropic", models: ["claude-sonnet-4-6"] }],
			}),
			"utf-8",
		);

		await run(tempDir, { json: false });

		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("custom"));
	});

	it("outputs JSON with --json flag", async () => {
		await run(tempDir, { json: true });

		const calls = vi.mocked(console.log).mock.calls;
		const jsonCall = calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		expect(jsonCall).toBeDefined();
	});

	// D8: `usertrust pricing` displays and exports all four tiers.
	it("displays all four tiers in text output", async () => {
		await run(tempDir, { json: false });

		const calls = vi.mocked(console.log).mock.calls;
		// claude-sonnet-4-6 publishes all four tiers in PRICING_TABLE.
		const line = calls.find((c) => String(c[0]).includes("claude-sonnet-4-6"));
		expect(line).toBeDefined();
		expect(String(line?.[0])).toContain("cache-read");
		expect(String(line?.[0])).toContain("cache-write");
	});

	it("exports all four tiers in --json output", async () => {
		await run(tempDir, { json: true });

		const calls = vi.mocked(console.log).mock.calls;
		const jsonCall = calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		const parsed = JSON.parse(jsonCall?.[0] as string);
		const sonnet = parsed.rates["claude-sonnet-4-6"];
		expect(sonnet).toBeDefined();
		expect(sonnet.inputPerM).toBeGreaterThan(0);
		expect(sonnet.outputPerM).toBeGreaterThan(0);
		expect(sonnet.cacheReadPerM).toBeGreaterThan(0);
		expect(sonnet.cacheWritePerM).toBeGreaterThan(0);
		// The 1-hour write rate settlement applies: 2x input on Sonnet 4.6 ($6.00 / 1M).
		expect(sonnet.cacheWrite1hPerM).toBe(6);
	});

	it("publishes NO 1-hour rate for a built-in model without that tier (null), human and --json", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(vaultPath, { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({
				budget: 50_000,
				pricing: "recommended",
				providers: [{ name: "openai", models: ["gpt-4o"] }],
			}),
			"utf-8",
		);
		await run(tempDir, { json: true });
		const jsonCall = vi.mocked(console.log).mock.calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		const parsed = JSON.parse(jsonCall?.[0] as string);
		expect(parsed.rates["gpt-4o"].cacheWrite1hPerM).toBeNull();
		vi.mocked(console.log).mockClear();
		await run(tempDir);
		const line = vi
			.mocked(console.log)
			.mock.calls.map((c) => String(c[0]))
			.find((l) => l.includes("gpt-4o"));
		expect(line).toBeDefined();
		expect(line).not.toContain("(1h");
	});

	it("a long-prompt tier shows a 1-hour rate only when its row has one (Haiku does, the xAI rows do not), human and --json", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(vaultPath, { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({
				budget: 50_000,
				pricing: "recommended",
				providers: [
					{ name: "anthropic", models: ["claude-haiku-5-5"] },
					{ name: "xai", models: ["grok-4.7"] },
				],
			}),
			"utf-8",
		);
		await run(tempDir, { json: true });
		const jsonCall = vi.mocked(console.log).mock.calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		const parsed = JSON.parse(jsonCall?.[0] as string);
		// The base tier and the long tier agree on whether a 1-hour rate exists.
		expect(parsed.rates["grok-4.7"].cacheWrite1hPerM).toBeNull();
		expect(parsed.rates["grok-4.7"].longPrompt.cacheWrite1hPerM).toBeNull();
		expect(parsed.rates["claude-haiku-5-5"].longPrompt.cacheWrite1hPerM).toBe(1);
		vi.mocked(console.log).mockClear();
		await run(tempDir);
		const lines = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
		const at = (id: string) => lines.findIndex((l) => l.includes(id));
		const xai = at("grok-4.7");
		expect(xai).toBeGreaterThanOrEqual(0);
		// Its own line and the long-tier line after it: neither advertises a 1-hour tier.
		expect(lines[xai]).not.toContain("(1h");
		expect(lines[xai + 1]).toContain("cache-write");
		expect(lines[xai + 1]).not.toContain("(1h");
		const haiku = at("claude-haiku-5-5");
		expect(haiku).toBeGreaterThanOrEqual(0);
		expect(lines[haiku + 1]).toContain("(1h $");
	});

	it("shows an operator's explicit 1-hour rate, and the derived one when a custom row omits it", async () => {
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(vaultPath, { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({
				budget: 50_000,
				pricing: "custom",
				providers: [{ name: "anthropic", models: ["claude-sonnet-4-6"] }],
				customRates: {
					"claude-sonnet-4-6": {
						inputPer1k: 30,
						outputPer1k: 150,
						cacheWritePer1k: 37.5,
						cacheWrite1hPer1k: 45,
					},
					"claude-haiku-4-5": { inputPer1k: 10, outputPer1k: 50, cacheWritePer1k: 12.5 },
				},
			}),
			"utf-8",
		);
		await run(tempDir, { json: true });
		const jsonCall = vi.mocked(console.log).mock.calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		const parsed = JSON.parse(jsonCall?.[0] as string);
		expect(parsed.rates["claude-sonnet-4-6"].cacheWrite1hPerM).toBe(4.5);
		expect(parsed.rates["claude-sonnet-4-6"].source).toBe("custom");
	});

	it("resolves an absent cache tier to the input rate (D1), not zero, in --json output", async () => {
		// mistral-large is two-tier in PRICING_TABLE: it carries no cache rates (see its comment in pricing.ts).
		const vaultPath = join(tempDir, ".usertrust");
		mkdirSync(vaultPath, { recursive: true });
		writeFileSync(
			join(vaultPath, "usertrust.config.json"),
			JSON.stringify({
				budget: 50_000,
				pricing: "recommended",
				providers: [{ name: "mistral", models: ["mistral-large"] }],
			}),
			"utf-8",
		);

		await run(tempDir, { json: true });

		const calls = vi.mocked(console.log).mock.calls;
		const jsonCall = calls.find((c) => {
			try {
				JSON.parse(c[0] as string);
				return true;
			} catch {
				return false;
			}
		});
		const parsed = JSON.parse(jsonCall?.[0] as string);
		const mistral = parsed.rates["mistral-large"];
		expect(mistral.cacheReadPerM).toBe(mistral.inputPerM);
		expect(mistral.cacheWritePerM).toBe(mistral.inputPerM);
		expect(mistral.cacheReadPerM).toBeGreaterThan(0);
	});
});
