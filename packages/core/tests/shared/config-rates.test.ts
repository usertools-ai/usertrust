// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * What a custom rate may be, as the config loads it. A charge is added up exactly, so a rate genuinely finer than six
 * decimal places is refused at load, before any call; a rate that is only binary floating-point noise away from a
 * six-place decimal (what the earlier `usertrust init` wrote: `dollars * 10`) loads as that decimal.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { costFromRates, getModelRates } from "../../src/ledger/pricing.js";
import { TrustConfigSchema } from "../../src/shared/types.js";

const parse = (overrides: Record<string, unknown>) =>
	TrustConfigSchema.safeParse({ budget: 1000, ...overrides });

/** The three rates the earlier wizard wrote for $0.07, $0.3 and $0.57 per million (`dollars * 10`). */
const OLD_WIZARD = { inputPer1k: 0.07 * 10, outputPer1k: 0.3 * 10, cacheReadPer1k: 0.57 * 10 };

const REFUSED = [0.0000015, 0.1234567, 1e-7, 6.0000001];

describe("a custom rate in the config", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-config-rates-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("control: the earlier wizard's values are noisy numbers, not the decimals", () => {
		expect(OLD_WIZARD.inputPer1k).toBe(0.7000000000000001);
		expect(OLD_WIZARD.cacheReadPer1k).toBe(5.699999999999999);
		expect(OLD_WIZARD.outputPer1k).toBe(3);
	});

	it("customRates: a noisy rate loads as the six-place decimal, and a clean one is untouched", () => {
		const r = parse({
			customRates: { m: OLD_WIZARD, clean: { inputPer1k: 0.7, outputPer1k: 5.7 } },
		});
		expect(r.success).toBe(true);
		const rates = r.data?.customRates;
		expect(rates?.m).toEqual({ inputPer1k: 0.7, outputPer1k: 3, cacheReadPer1k: 5.7 });
		expect(rates?.clean).toEqual({ inputPer1k: 0.7, outputPer1k: 5.7 });
	});

	it("local rates: a noisy rate loads as the decimal, in defaultRate and in models", () => {
		const r = parse({
			local: {
				defaultRate: OLD_WIZARD,
				models: { "llama*": OLD_WIZARD, exact: { inputPer1k: 0.7, outputPer1k: 3 } },
			},
		});
		expect(r.success).toBe(true);
		const local = r.data?.local;
		expect(local?.defaultRate).toEqual({ inputPer1k: 0.7, outputPer1k: 3, cacheReadPer1k: 5.7 });
		expect(local?.models["llama*"]).toEqual({
			inputPer1k: 0.7,
			outputPer1k: 3,
			cacheReadPer1k: 5.7,
		});
		expect(local?.models.exact).toEqual({ inputPer1k: 0.7, outputPer1k: 3 });
	});

	it("the 1-hour cache-write rate follows the same rule", () => {
		const r = parse({
			customRates: { m: { inputPer1k: 1, outputPer1k: 1, cacheWrite1hPer1k: 0.57 * 10 } },
		});
		expect(r.data?.customRates?.m?.cacheWrite1hPer1k).toBe(5.7);
	});

	it("a vault file the earlier wizard wrote loads, and prices as the decimals", async () => {
		mkdirSync(join(dir, ".usertrust"), { recursive: true });
		writeFileSync(
			join(dir, ".usertrust", "usertrust.config.json"),
			// Exactly the text the earlier wizard's JSON.stringify produced.
			`{"budget":500000,"pricing":"custom","customRates":{"claude-sonnet-4-6":{"inputPer1k":0.7000000000000001,"outputPer1k":3,"cacheReadPer1k":5.699999999999999}}}`,
		);
		const config = await loadConfig(undefined, dir);
		expect(config.customRates?.["claude-sonnet-4-6"]).toEqual({
			inputPer1k: 0.7,
			outputPer1k: 3,
			cacheReadPer1k: 5.7,
		});
		const rates = getModelRates("claude-sonnet-4-6", config.customRates);
		expect(costFromRates(rates, 1_000_000, 1_000_000, 1_000_000)).toBe(
			costFromRates(
				{ inputPer1k: 0.7, outputPer1k: 3, cacheReadPer1k: 5.7 },
				1_000_000,
				1_000_000,
				1_000_000,
			),
		);
	});

	it("customRates: a rate genuinely finer than six places is refused at load, in every tier", () => {
		for (const bad of REFUSED) {
			for (const field of [
				"inputPer1k",
				"outputPer1k",
				"cacheReadPer1k",
				"cacheWritePer1k",
				"cacheWrite1hPer1k",
			]) {
				const r = parse({ customRates: { m: { inputPer1k: 1, outputPer1k: 1, [field]: bad } } });
				expect(r.success, `${field}=${bad}`).toBe(false);
				expect(JSON.stringify(r.error?.issues), `${field}=${bad}`).toContain(
					"at most 6 decimal places",
				);
			}
		}
	});

	it("local rates: a rate genuinely finer than six places is refused at load", () => {
		for (const bad of REFUSED) {
			expect(
				parse({ local: { defaultRate: { inputPer1k: bad, outputPer1k: 1 } } }).success,
				`default ${bad}`,
			).toBe(false);
			expect(
				parse({ local: { models: { m: { inputPer1k: 1, outputPer1k: bad } } } }).success,
				`models ${bad}`,
			).toBe(false);
		}
	});

	it("loadConfig refuses such a config before anything runs", async () => {
		mkdirSync(join(dir, ".usertrust"), { recursive: true });
		writeFileSync(
			join(dir, ".usertrust", "usertrust.config.json"),
			`{"budget":500000,"customRates":{"m":{"inputPer1k":0.1234567,"outputPer1k":3}}}`,
		);
		await expect(loadConfig(undefined, dir)).rejects.toThrow(/at most 6 decimal places/);
	});
});
