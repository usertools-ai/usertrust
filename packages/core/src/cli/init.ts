// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * CLI: usertrust init — Interactive onboarding wizard
 *
 * Walks the user through API key setup, budget configuration,
 * and pricing selection. Creates the .usertrust/ vault with
 * config, .env, policy, and .gitignore.
 */

import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import * as clack from "@clack/prompts";
import { isExactRate } from "../ledger/exact.js";
import type { ModelRates } from "../ledger/pricing.js";
import { modelsForProvider, PRICING_TABLE, PRICING_TABLE_VERSION } from "../ledger/pricing.js";
import { DEFAULT_BUDGET, VAULT_DIR } from "../shared/constants.js";
import {
	mkdirPrivate,
	PRIVATE_FILE_MODE,
	securePrivateVault,
	writePrivateFileAtomic,
} from "../shared/private-fs.js";
import { scrubForTerminal } from "./target.js";
import { detectProvider, maskKey, validateKey } from "./validate-key.js";

/** Dollars per 1M tokens to usertokens per 1K (x10), without float noise: 0.07 gives 0.7, not 0.7000000000000001. */
function per1k(perMillion: number): number {
	return Number((perMillion * 10).toPrecision(15));
}

export interface CliOptions {
	json?: boolean;
	skipVerify?: boolean;
	reconfigure?: boolean;
	/**
	 * False when nobody can answer a prompt (stdin is not a terminal): init then writes
	 * the defaults the --json path writes, asking nothing. Unset means interactive.
	 */
	interactive?: boolean;
	/**
	 * Where the prompts read and write. Unset means the terminal. A test hands the real prompts a
	 * stream pair instead, so what it checks is what clack does, not what a stand-in returns.
	 */
	input?: Readable;
	output?: Writable;
}

const ENV_VAR_MAP: Record<string, string> = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	google: "GOOGLE_API_KEY",
};

// ── Local inference presets (M2 local-model governance) ──

type LocalPreset = "ollama" | "lmstudio" | "vllm";

const LOCAL_PRESET_URLS: Record<LocalPreset, string> = {
	ollama: "http://localhost:11434",
	lmstudio: "http://localhost:1234",
	vllm: "http://localhost:8000",
};

const DEFAULT_POLICY = `rules:
  - name: block-budget-overshoot
    effect: deny
    enforcement: hard
    conditions:
      - field: budget_remaining_after
        operator: lt
        value: 0

  - name: block-budget-exhausted
    effect: deny
    enforcement: hard
    conditions:
      - field: budget_remaining
        operator: lte
        value: 0

  - name: warn-high-cost
    effect: warn
    enforcement: soft
    conditions:
      - field: estimated_cost
        operator: gt
        value: 1000
`;

/** Usertokens in a dollar: the budget is asked for in dollars and kept in usertokens. */
const USERTOKENS_PER_DOLLAR = 10_000;

const SUBDIRS = ["audit", "policies", "patterns", "snapshots", "board", "dlq"] as const;

function envVarName(provider: string): string {
	return ENV_VAR_MAP[provider] ?? `${provider.toUpperCase()}_API_KEY`;
}

/**
 * Probe an OpenAI-compatible endpoint for its installed model list.
 * Best-effort: global fetch with a 500ms AbortController timeout; any
 * failure (endpoint down, non-200, bad JSON) returns an empty list and
 * the wizard proceeds without a model list.
 */
async function probeLocalModels(base: string): Promise<string[]> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 500);
	try {
		const res = await fetch(`${base}/v1/models`, { signal: controller.signal });
		if (!res.ok) return [];
		const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
		if (!Array.isArray(body.data)) return [];
		return body.data.map((entry) => entry.id).filter((id): id is string => typeof id === "string");
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
	}
}

export async function run(rootDir?: string, opts?: CliOptions): Promise<void> {
	const root = rootDir ?? process.cwd();
	const vaultPath = join(root, VAULT_DIR);
	const json = opts?.json === true;

	// ── Check existing vault ──
	// A second run carries on rather than stopping: it keeps the vault's config exactly as it is,
	// gives a vault from before the key file existed its template, and says so. Changing the
	// config is what --reconfigure is for.
	if (existsSync(vaultPath) && !opts?.reconfigure) {
		// The same checks createVault makes, without creating anything: a vault that is foreign-owned,
		// a symlink to a directory others can read, or not a directory is refused here, before a file
		// is written into it. The ignore entries come before the key file, as in createVault, so a
		// vault made by trust() or createGovernor() (which writes none) is never left with a template
		// that `git add .` can commit.
		securePrivateVault(vaultPath);
		ensureGitignore(vaultPath);
		const envCreated = ensureEnvTemplate(vaultPath);
		if (json) {
			console.log(
				JSON.stringify({
					command: "init",
					success: true,
					data: {
						message: "Vault already exists; its config was kept",
						path: vaultPath,
						created: false,
						envCreated,
					},
				}),
			);
		} else {
			clack.log.info(
				`Vault already exists at ${scrubForTerminal(vaultPath)}. Its config was kept; run "usertrust init --reconfigure" to change it.`,
			);
		}
		return;
	}

	// ── Non-interactive mode: --json, or no terminal to prompt on ──
	if (json || opts?.interactive === false) {
		if (!json && existsSync(vaultPath)) {
			// --reconfigure with nobody to ask: writing the defaults would overwrite the vault's config.
			throw new Error(
				`--reconfigure asks what to change, and stdin is not a terminal. Run it in a terminal to reconfigure ${vaultPath}.`,
			);
		}
		createVault(vaultPath, {
			budget: DEFAULT_BUDGET,
			providers: [],
			pricing: "recommended",
			keys: {},
		});
		if (json) {
			console.log(
				JSON.stringify({
					command: "init",
					success: true,
					data: {
						path: vaultPath,
						directories: [...SUBDIRS],
						config: "usertrust.config.json",
						policy: "policies/default.yml",
					},
				}),
			);
		} else {
			console.log(`Vault created at ${scrubForTerminal(vaultPath)}`);
			console.log(
				`stdin is not a terminal, so nothing was asked: budget ${DEFAULT_BUDGET} usertokens, recommended rates, no API keys.`,
			);
			console.log('Run "usertrust init --reconfigure" in a terminal to change them.');
		}
		return;
	}

	// ── Interactive wizard ──
	// Only the streams the caller gave: an explicit `undefined` is not an absent option under
	// exactOptionalPropertyTypes, and clack falls back to stdin/stdout when they are absent.
	const io: { input?: Readable; output?: Writable } = {
		...(opts?.input ? { input: opts.input } : {}),
		...(opts?.output ? { output: opts.output } : {}),
	};
	clack.intro("usertrust init", io);

	// Step 1: API key loop
	const keys: Record<string, string> = {};
	const providers: Array<{ name: string; models: string[] }> = [];

	while (true) {
		// Masked: a key typed into a terminal that is shared, recorded or on a projector is not echoed.
		const keyResult = await clack.password({
			message:
				Object.keys(keys).length === 0
					? "Paste your API key:"
					: "Paste another API key (empty = done):",
			mask: "•",
			...io,
		});

		if (clack.isCancel(keyResult)) {
			clack.log.warn("Setup cancelled.");
			return;
		}

		const key = (keyResult as string).trim();
		if (key === "") break;

		let provider = detectProvider(key);

		if (provider === null) {
			const providerResult = await clack.text({
				message: "Could not detect provider. Enter provider name:",
				placeholder: "e.g. mistral, deepseek",
				...io,
			});

			if (clack.isCancel(providerResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			provider = (providerResult as string).trim().toLowerCase();
			if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider)) {
				clack.log.warn("Provider name must be lowercase alphanumeric (max 32 chars).");
				continue;
			}
		}

		// Validate key unless --skip-verify
		if (!opts?.skipVerify) {
			const s = clack.spinner(io);
			s.start(`Validating ${provider} key...`);
			const result = await validateKey(key, provider);
			if (result.valid) {
				s.stop(`${provider} key valid (${maskKey(key)})`);
			} else {
				s.stop(`${provider} key validation failed: ${result.error}`);
				clack.log.warn("Key added anyway — you can fix it later in .usertrust/.env");
			}
		} else {
			clack.log.info(`Added ${provider} key (${maskKey(key)})`);
		}

		keys[provider] = key;
		const models = modelsForProvider(provider);
		providers.push({ name: provider, models });
	}

	// Step 2: Budget
	// A total, not a monthly allowance: the budget is spent down and does not reset. The default is
	// the initial value, not a placeholder, so Enter accepts it ($5 is DEFAULT_BUDGET usertokens).
	const defaultDollars = String(DEFAULT_BUDGET / USERTOKENS_PER_DOLLAR);
	const budgetResult = await clack.text({
		message: "Total budget for this project, $ (it does not reset)",
		placeholder: defaultDollars,
		initialValue: defaultDollars,
		...io,
		validate: (value) => {
			if (!value) return "Enter a positive number";
			const cleaned = value.replace(/[$,]/g, "");
			if (Number.isNaN(Number(cleaned)) || Number(cleaned) <= 0) {
				return "Enter a positive number";
			}
		},
	});

	if (clack.isCancel(budgetResult)) {
		clack.log.warn("Setup cancelled.");
		return;
	}

	const dollars = Number((budgetResult as string).replace(/[$,]/g, ""));
	const budgetUsertokens = Math.round(dollars * USERTOKENS_PER_DOLLAR);

	// Step 3: Rates
	let pricing: "recommended" | "custom" = "recommended";
	let customRates: Record<string, ModelRates> | undefined;

	const useRecommended = await clack.confirm({
		message: `Use recommended rates? (verified ${PRICING_TABLE_VERSION})`,
		initialValue: true,
		...io,
	});

	if (clack.isCancel(useRecommended)) {
		clack.log.warn("Setup cancelled.");
		return;
	}

	if (!useRecommended) {
		pricing = "custom";
		customRates = {};

		// Show rate card for configured providers
		for (const p of providers) {
			const models = modelsForProvider(p.name);
			if (models.length === 0) continue;

			clack.log.info(`\n${p.name} models:`);
			for (const model of models) {
				const rates = PRICING_TABLE[model];
				if (!rates) continue;
				// D8: show all four tiers the table publishes so the migration
				// prompt below is legible against what's actually being replaced —
				// an omitted tier here means the table has no published rate for it.
				const cacheReadPart =
					rates.cacheReadPer1k !== undefined ? `, cache-read=${rates.cacheReadPer1k}/1k` : "";
				const cacheWritePart =
					rates.cacheWritePer1k !== undefined ? `, cache-write=${rates.cacheWritePer1k}/1k` : "";
				const cacheWrite1hPart =
					rates.cacheWrite1hPer1k !== undefined
						? `, cache-write-1h=${rates.cacheWrite1hPer1k}/1k`
						: "";
				clack.log.step(
					`  ${model}: input=${rates.inputPer1k}/1k, output=${rates.outputPer1k}/1k${cacheReadPart}${cacheWritePart}${cacheWrite1hPart}`,
				);
			}
		}

		// Allow editing individual models
		while (true) {
			const modelResult = await clack.text({
				...io,
				message: "Model to edit (empty = accept all):",
				placeholder: "e.g. claude-sonnet-4-6",
			});

			if (clack.isCancel(modelResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			const model = (modelResult as string).trim();
			if (model === "") break;

			if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(model)) {
				clack.log.warn("Invalid model name.");
				continue;
			}

			const inputResult = await clack.text({
				...io,
				message: `${model} input rate ($/1M tokens):`,
			});

			if (clack.isCancel(inputResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			const outputResult = await clack.text({
				...io,
				message: `${model} output rate ($/1M tokens):`,
			});

			if (clack.isCancel(outputResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			const inputPerM = Number(inputResult);
			const outputPerM = Number(outputResult);

			if (
				!Number.isFinite(inputPerM) ||
				inputPerM < 0 ||
				!Number.isFinite(outputPerM) ||
				outputPerM < 0
			) {
				clack.log.warn("Rates must be non-negative numbers. Skipping.");
				continue;
			}

			// D8: optional cache tiers. customRates is replace-not-merge (D1), so a
			// blank answer here OMITS the field rather than writing 0 — an omitted
			// tier still prices safely via the D1 fallback (full input rate), it
			// just doesn't carry the model's cache discount. Never write 0 for
			// "unanswered"; that would zero-bill cache tokens.
			const cacheReadResult = await clack.text({
				...io,
				message: `${model} cache-read rate ($/1M tokens, blank = price at full input rate):`,
			});

			if (clack.isCancel(cacheReadResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			const cacheWriteResult = await clack.text({
				...io,
				message: `${model} cache-write rate ($/1M tokens, blank = price at full input rate):`,
			});

			if (clack.isCancel(cacheWriteResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			// The 1-hour cache-write rate. A blank answer OMITS it (never 0): an omitted
			// 1-hour rate settles at the dearer of the 5-minute write and 2x input.
			const cacheWrite1hResult = await clack.text({
				...io,
				message: `${model} cache-write 1-hour rate ($/1M tokens, blank = the dearer of the 5-minute write rate and 2x the input rate):`,
			});

			if (clack.isCancel(cacheWrite1hResult)) {
				clack.log.warn("Setup cancelled.");
				return;
			}

			let cacheReadPerM: number | undefined;
			const cacheReadStr = (cacheReadResult as string).trim();
			if (cacheReadStr !== "") {
				const parsed = Number(cacheReadStr);
				if (!Number.isFinite(parsed) || parsed < 0) {
					clack.log.warn("Cache-read rate must be a non-negative number. Omitting it.");
				} else {
					cacheReadPerM = parsed;
				}
			}

			let cacheWritePerM: number | undefined;
			const cacheWriteStr = (cacheWriteResult as string).trim();
			if (cacheWriteStr !== "") {
				const parsed = Number(cacheWriteStr);
				if (!Number.isFinite(parsed) || parsed < 0) {
					clack.log.warn("Cache-write rate must be a non-negative number. Omitting it.");
				} else {
					cacheWritePerM = parsed;
				}
			}

			let cacheWrite1hPerM: number | undefined;
			const cacheWrite1hStr = (cacheWrite1hResult as string).trim();
			if (cacheWrite1hStr !== "") {
				const parsed = Number(cacheWrite1hStr);
				if (!Number.isFinite(parsed) || parsed < 0) {
					clack.log.warn("Cache-write 1-hour rate must be a non-negative number. Omitting it.");
				} else {
					cacheWrite1hPerM = parsed;
				}
			}

			// Convert $/1M to usertokens/1K: $X per 1M = X*10 usertokens per 1K
			// `x * 10` alone writes float noise (0.07 * 10 is 0.7000000000000001), which is more than six places and
			// would be refused at load; `per1k` shifts the decimal point and keeps 15 significant digits.
			const entered = {
				inputPer1k: per1k(inputPerM),
				outputPer1k: per1k(outputPerM),
				...(cacheReadPerM !== undefined ? { cacheReadPer1k: per1k(cacheReadPerM) } : {}),
				...(cacheWritePerM !== undefined ? { cacheWritePer1k: per1k(cacheWritePerM) } : {}),
				...(cacheWrite1hPerM !== undefined ? { cacheWrite1hPer1k: per1k(cacheWrite1hPerM) } : {}),
			};
			// A charge is added up exactly, so a rate finer than six decimal places per 1,000 tokens is refused.
			if (!Object.values(entered).every(isExactRate)) {
				clack.log.warn("Rates may have at most 6 decimal places per 1K tokens. Skipping.");
				continue;
			}
			customRates[model] = entered;

			clack.log.success(`Updated ${model}`);
		}
	}

	// Step 4: Local inference — Ollama / LM Studio / vLLM endpoint presets.
	// The chosen endpoint classifies as LOCAL scope: calls settle at nominal
	// local rates (default {0,0} + the >=1 floor = 1 usertoken per call)
	// instead of frontier fallback rates.
	let endpoints: VaultData["endpoints"];
	let localModels: Record<string, ModelRates> | undefined;

	// Opt-in confirm gate before the runtime picker (Task 7 integration fix):
	// declining (the default) reproduces the pre-M2 prompt sequence exactly —
	// the picker below (clack.select, a prompt primitive the pre-M2 wizard
	// never used) is only reached on explicit opt-in, so existing interactive
	// flows and their pinned tests observe an unchanged wizard.
	const wantsLocal = await clack.confirm({
		message: "Configure local inference (Ollama / LM Studio / vLLM)?",
		initialValue: false,
		...io,
	});
	if (clack.isCancel(wantsLocal)) {
		clack.log.warn("Setup cancelled.");
		return;
	}

	if (wantsLocal === true) {
		const localChoice = await clack.select({
			...io,
			message: "Pick your local runtime:",
			options: [
				{ value: "skip", label: "Skip — cloud providers only" },
				{ value: "ollama", label: `Ollama (${LOCAL_PRESET_URLS.ollama})` },
				{ value: "lmstudio", label: `LM Studio (${LOCAL_PRESET_URLS.lmstudio})` },
				{ value: "vllm", label: `vLLM (${LOCAL_PRESET_URLS.vllm})` },
			],
			initialValue: "skip",
		});

		if (clack.isCancel(localChoice)) {
			clack.log.warn("Setup cancelled.");
			return;
		}

		if (localChoice !== "skip") {
			const runtime = localChoice as LocalPreset;
			const base = LOCAL_PRESET_URLS[runtime];
			endpoints = [{ match: base, class: "local", runtime }];

			const s = clack.spinner(io);
			s.start(`Probing ${base}/v1/models...`);
			const models = await probeLocalModels(base);
			if (models.length > 0) {
				s.stop(`Found ${models.length} model${models.length === 1 ? "" : "s"} at ${base}`);
				// {0,0} suggested rates: with the >=1 cost floor, every call to these
				// models settles at exactly 1 nominal usertoken. Raise the rates later
				// for GPU-amortized showback (local.rateClass: "amortized-usd").
				localModels = {};
				for (const model of models) {
					clack.log.step(`  ${model}`);
					localModels[model] = { inputPer1k: 0, outputPer1k: 0 };
				}
			} else {
				s.stop("No response — endpoint saved without a model list");
			}
		}
	}

	// Step 5: Create vault
	createVault(vaultPath, {
		budget: budgetUsertokens,
		providers,
		pricing,
		...(customRates !== undefined ? { customRates } : {}),
		...(endpoints !== undefined ? { endpoints } : {}),
		...(localModels !== undefined ? { localModels } : {}),
		keys,
	});

	clack.outro(`Vault created at ${vaultPath}`, io);
}

interface VaultData {
	budget: number;
	providers: Array<{ name: string; models: string[] }>;
	pricing: "recommended" | "custom";
	customRates?: Record<string, ModelRates>;
	keys?: Record<string, string>;
	/** Local inference endpoint matchers (consumed by classifyEndpoint). */
	endpoints?: Array<{ match: string; class: "local"; runtime: LocalPreset }>;
	/** Detected local models, written to local.models with {0,0} nominal rates. */
	localModels?: Record<string, ModelRates>;
}

/** What a new vault's key file holds when no key was typed: all comments, so it loads as empty. */
const ENV_TEMPLATE = `# usertrust provider keys, read by usertrust when it runs and by \`node --env-file=.usertrust/.env\`.
# This file is private to you (mode 0600) and ignored by git. Remove the # and add a key to use it.
# ANTHROPIC_API_KEY=
# OPENAI_API_KEY=
# GOOGLE_API_KEY=
`;

/** What a vault's .gitignore must hold: the ledger's data, the dead-letter queue, and the key file with its temp files. */
const GITIGNORE_ENTRIES = ["tigerbeetle/", "*.tigerbeetle", "dlq/", ".env", ".env.*.tmp"];

/**
 * Make sure the vault's .gitignore ENDS with the exact block in GITIGNORE_ENTRIES, appending it when
 * it does not and keeping every existing line. Git applies the LAST pattern that matches a path, so
 * the only way to be sure nothing undoes the block is that nothing follows it: an earlier line that
 * is indented (git keeps the space), negated (`!*`, `!.env`) or escaped can no longer matter. A file
 * that already ends with the block is left byte for byte, so a re-run changes nothing. Vaults made by
 * trust() or createGovernor() have no .gitignore at all. Written as createVault always wrote it: a
 * plain owner-only write, ahead of the key file.
 */
function ensureGitignore(vaultPath: string): void {
	const file = join(vaultPath, ".gitignore");
	let existing = "";
	try {
		existing = readFileSync(file, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const lines = existing.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	const tail = lines.slice(-GITIGNORE_ENTRIES.length);
	if (
		tail.length === GITIGNORE_ENTRIES.length &&
		tail.every((l, i) => l === GITIGNORE_ENTRIES[i])
	) {
		return;
	}
	const base = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
	writeFileSync(file, `${base}${GITIGNORE_ENTRIES.join("\n")}\n`, {
		encoding: "utf-8",
		mode: PRIVATE_FILE_MODE,
	});
}

function warnOnStderr(message: string): void {
	process.stderr.write(`${scrubForTerminal(message)}\n`);
}

/**
 * Make the key file a commented template when the vault has none. Returns true when it made one.
 * An existing file is left alone, whatever it holds, and so is a dangling symlink: lstat sees the
 * link itself, so nothing is written through it.
 */
function ensureEnvTemplate(vaultPath: string): boolean {
	const envPath = join(vaultPath, ".env");
	try {
		lstatSync(envPath);
		return false;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	// Never in place: a fresh owner-only file is renamed into position (shared/private-fs.ts).
	writePrivateFileAtomic(envPath, ENV_TEMPLATE, warnOnStderr);
	return true;
}

/**
 * The variable a line of a key file assigns (`NAME=...`, optionally `export NAME=...`), or
 * undefined for a comment, a blank line or anything else. Compared as text, never built into a
 * pattern: a provider name is typed by the user and may hold characters a pattern gives meaning to.
 */
function assignedName(line: string): string | undefined {
	return /^\s*(?:export\s+)?([^=\s#]+)\s*=/.exec(line)?.[1];
}

/**
 * Put the typed keys in the key file. Lines for other variables, and comments, are kept as they
 * are; a typed key replaces the line that assigned the same variable, or is added after the last
 * line. Written through a fresh owner-only file renamed into place, never in place: a mode passed
 * to an in-place write applies only when the file is CREATED, so a reconfigure over an existing
 * 0644 file would put the new key in that 0644 file (a symlink is replaced, never written through).
 */
export function writeKeys(vaultPath: string, keys: Record<string, string>): void {
	const envPath = join(vaultPath, ".env");
	let lines: string[] = [];
	try {
		lines = readFileSync(envPath, "utf-8").split("\n");
		if (lines[lines.length - 1] === "") lines.pop();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	for (const [provider, key] of Object.entries(keys)) {
		const name = envVarName(provider);
		const escaped = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		const line = `${name}="${escaped}"`;
		// `node --env-file` takes the LAST assignment of a variable and the vault's own loader the
		// FIRST, so a rotation must leave exactly one: the first is replaced and every later one (an
		// `export` form too) is dropped.
		const first = lines.findIndex((l) => assignedName(l) === name);
		if (first === -1) {
			lines.push(line);
		} else {
			lines = lines.filter((l, i) => i <= first || assignedName(l) !== name);
			lines[first] = line;
		}
	}
	writePrivateFileAtomic(envPath, `${lines.join("\n")}\n`, warnOnStderr);
}

function createVault(vaultPath: string, data: VaultData): void {
	// Create directory structure, owner-only throughout: the same modes a governor gives
	// every directory and file it creates in a vault (shared/private-fs.ts). A vault being
	// reconfigured that an earlier version left group/world-readable is closed first.
	securePrivateVault(vaultPath, { create: true });
	for (const sub of SUBDIRS) {
		mkdirPrivate(join(vaultPath, sub));
	}

	// Build config
	const config: Record<string, unknown> = {
		budget: data.budget,
		tier: "mini",
		policies: "./policies/default.yml",
		pii: "warn",
		board: { enabled: false, vetoThreshold: "high" },
		circuitBreaker: { failureThreshold: 5, resetTimeout: 60000 },
		patterns: { enabled: true, feedProxy: false },
		audit: { rotation: "daily", indexLimit: 10000 },
		providers: data.providers,
		pricing: data.pricing,
	};

	if (data.customRates && Object.keys(data.customRates).length > 0) {
		config.customRates = data.customRates;
	}

	if (data.endpoints && data.endpoints.length > 0) {
		config.endpoints = data.endpoints;
	}

	if (data.localModels && Object.keys(data.localModels).length > 0) {
		// All other local.* keys are zod-defaulted (autoDetectLoopback: true,
		// defaultRate {0,0}, rateClass "nominal", injectUsageOptions: true).
		config.local = { models: data.localModels };
	}

	// Write config
	writeFileSync(join(vaultPath, "usertrust.config.json"), JSON.stringify(config, null, "\t"), {
		encoding: "utf-8",
		mode: PRIVATE_FILE_MODE,
	});

	// Write default policy
	writeFileSync(join(vaultPath, "policies", "default.yml"), DEFAULT_POLICY, {
		encoding: "utf-8",
		mode: PRIVATE_FILE_MODE,
	});

	// Write .gitignore BEFORE .env: `.env` goes through a temp file beside it (`.env.<uuid>.tmp`),
	// and a process killed between that file's creation and its rename leaves the key in it. It
	// must already be ignored then, on a fresh vault and on one whose .gitignore predates the
	// pattern alike.
	ensureGitignore(vaultPath);

	// The key file. Typed keys are merged into it, so another provider's key and the comments in
	// the file survive; with none typed, a commented template is made only when there is no file,
	// so `node --env-file=.usertrust/.env` works on a vault that has no key yet. An existing file
	// is never replaced with a template.
	if (data.keys && Object.keys(data.keys).length > 0) {
		writeKeys(vaultPath, data.keys);
	} else {
		ensureEnvTemplate(vaultPath);
	}
}
