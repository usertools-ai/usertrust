// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * CLI: usertrust anchor — external audit anchoring
 *
 * init           Mint the vault's anchor identity (Ed25519 key OUTSIDE the vault)
 * now            One snapshot → sign → mirror → publish cycle
 * status         Last anchor, unanchored tail, outbox depth
 * export         Print mirror records (JSONL) for pull-mode shipping
 * export-bundle  Records as one auditor artifact
 * doctor         Probe what this identity can delete/overwrite in the store
 * rotate         Cross-signed key rotation (see docs/anchoring.md)
 * resume         Re-seed a lost mirror from the store's newest record
 *
 * See docs/anchoring.md.
 */

import { createPublicKey } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pc from "picocolors";
import {
	type AnchoringConfig,
	anchorsDir,
	createAnchorEmitter,
	initAnchorIdentity,
	mintSuccessorKey,
	OUTBOX_UNREADABLE,
	readAnchorIdentity,
	readMeta,
	recordRotatedIdentity,
	resolveSigner,
	resumeAnchorMirror,
	type SinkConfig,
} from "../audit/anchor.js";
import { type DoctorReport, doctorFileSink, doctorS3Sink } from "../audit/anchor-doctor.js";
import {
	classifyEmitReason,
	isOkReason,
	type LastRunReason,
	readLastRun,
	writeLastRun,
} from "../audit/anchor-last-run.js";
import { keyIdFromKeyObject, parseAnchorsContent } from "../audit/anchor-verify.js";
import { VAULT_DIR } from "../shared/constants.js";
import type { CliOptions } from "./init.js";
import { refuseStrayPositional, scrubForTerminal, toSafeJson, warnIfVaultLoose } from "./target.js";

const S3_KEYS = new Set(["bucket", "region", "prefix", "endpoint"]);
/** Sink flags that take the following argv token as their operand. */
const VALUE_SINK_FLAGS = new Set(["--sink-file", "--sink-url", "--sink-s3"]);
/** Per action: the flags it reads, each taking the next argument as its value. */
const ACTION_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
	init: ["--key-file"],
	now: ["--key-file", "--publish-retries", ...VALUE_SINK_FLAGS],
	status: [],
	export: ["--since"],
	"export-bundle": ["--since"],
	doctor: [...VALUE_SINK_FLAGS],
	rotate: ["--key-file", "--publish-retries", ...VALUE_SINK_FLAGS],
	resume: ["--latest"],
};
/** Switches an action reads that take no value (the refusal above would otherwise call them unknown). */
const ACTION_BOOL_FLAGS: Readonly<Record<string, readonly string[]>> = {
	now: ["--scheduled"],
};
/** An own-property lookup: an action named `toString` or `constructor` must not resolve to an inherited member. */
function flagsFor(
	table: Readonly<Record<string, readonly string[]>>,
	action: string,
): readonly string[] | undefined {
	return Object.hasOwn(table, action) ? table[action] : undefined;
}
/** Same cap the verify CLI enforces on `--bundle` — never export what it refuses. */
const MAX_BUNDLE_ITEMS = 10_000;

function sinksFromArgs(args: string[]): SinkConfig[] {
	const sinks: SinkConfig[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (VALUE_SINK_FLAGS.has(arg)) {
			// A missing operand used to drop the flag on the floor, so
			// `anchor now --sink-s3` ran with ZERO sinks, published nowhere and
			// still exited 0 — a skipped publication an operator would only
			// discover at audit time. Refuse the run instead.
			const value = args[i + 1];
			if (value === undefined) throw new Error(`${arg} requires a value`);
			i++;
			if (arg === "--sink-file") {
				sinks.push({ type: "file", path: value });
			} else if (arg === "--sink-url") {
				sinks.push({ type: "https", url: value });
			} else {
				sinks.push(s3SinkFromSpec(value));
			}
		}
	}
	return sinks;
}

/** `bucket=B,region=R[,prefix=P][,endpoint=E]` — every key is explicit, none inferred. */
function s3SinkFromSpec(spec: string): SinkConfig {
	const fields: Record<string, string> = {};
	for (const part of spec.split(",")) {
		if (part.trim() === "") continue;
		const eq = part.indexOf("=");
		if (eq <= 0) {
			throw new Error(`--sink-s3: expected key=value, got "${part.slice(0, 60)}"`);
		}
		const key = part.slice(0, eq).trim();
		const value = part.slice(eq + 1).trim();
		if (!S3_KEYS.has(key)) {
			throw new Error(
				`--sink-s3: unknown key "${key.slice(0, 40)}" (bucket, region, prefix, endpoint)`,
			);
		}
		if (value === "") throw new Error(`--sink-s3: ${key} requires a value`);
		fields[key] = value;
	}
	const { bucket, region, prefix, endpoint } = fields;
	if (bucket === undefined || region === undefined) {
		throw new Error("--sink-s3 requires bucket=<name>,region=<region>");
	}
	return {
		type: "s3",
		bucket,
		region,
		...(prefix !== undefined ? { prefix } : {}),
		...(endpoint !== undefined ? { endpoint } : {}),
	};
}

function flagValue(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx === -1 || args[idx + 1] === undefined) return undefined;
	return args[idx + 1];
}

/**
 * `--since <anchorSeq>`, or null when the operand is not a non-negative
 * integer. Both `export` and `export-bundle` validate here: a bare parseInt
 * turns `--since abc` into NaN, every `anchorSeq > NaN` comparison is false,
 * and the command prints nothing while exiting 0 — indistinguishable from a
 * vault with nothing left to ship.
 */
function sinceFromArgs(args: string[]): number | null {
	const raw = flagValue(args, "--since") ?? "0";
	return /^(0|[1-9][0-9]*)$/.test(raw) ? Number.parseInt(raw, 10) : null;
}

function emitterConfig(args: string[]): AnchoringConfig {
	const keyFile = flagValue(args, "--key-file");
	const retriesRaw = flagValue(args, "--publish-retries");
	const retries = retriesRaw !== undefined ? Number.parseInt(retriesRaw, 10) : undefined;
	if (retriesRaw !== undefined && (!Number.isSafeInteger(retries) || (retries as number) < 1)) {
		// Silently ignoring a bad value would fall back to the default and
		// mask the operator's intent — fail loudly instead.
		throw new Error(`Invalid --publish-retries: ${retriesRaw} (integer >= 1 required)`);
	}
	return {
		signer: { type: "pem", ...(keyFile !== undefined ? { file: keyFile } : {}) },
		sinks: sinksFromArgs(args),
		...(retries !== undefined ? { publishRetries: retries } : {}),
	};
}

// ── scheduled run ──

/**
 * Positive evidence that no event was ever stored: every event segment file is absent or
 * zero-length. A file with bytes that yield no events is damaged, not empty. Returns the
 * failing check, or null.
 */
function eventFilesFault(root: string): string | null {
	const auditDir = join(root, VAULT_DIR, "audit");
	if (!existsSync(auditDir)) return null;
	let names: string[];
	try {
		names = readdirSync(auditDir).filter((n) => n.endsWith(".jsonl"));
	} catch {
		return "the audit directory cannot be read";
	}
	for (const name of names) {
		try {
			const st = lstatSync(join(auditDir, name));
			if (!st.isFile()) return `event file ${name} is not a regular file`;
			if (st.size > 0) return `event file ${name} has content but yields no events`;
		} catch {
			return `event file ${name} cannot be inspected`;
		}
	}
	return null;
}

/**
 * Why an "empty" outcome is a fault rather than a fresh vault, or null when it is a fresh
 * vault. A fresh vault needs POSITIVE evidence: the mirror present and empty, no anchor
 * high-water, every event file absent or zero-length, and the log's sidecar absent or at
 * sequence 0. Anything else fails, with a detail naming the check.
 */
function emptyVaultFault(root: string): { reason: LastRunReason; detail: string } | null {
	const mirrorPath = join(anchorsDir(root), "anchors.jsonl");
	if (!existsSync(mirrorPath)) {
		return { reason: "mirror-missing", detail: "the anchor mirror file is missing" };
	}
	let mirrorBytes = 0;
	try {
		mirrorBytes = readFileSync(mirrorPath, "utf-8").trim().length;
	} catch {
		return { reason: "other", detail: "the anchor mirror cannot be read" };
	}
	if (mirrorBytes > 0 || (readAnchorIdentity(root)?.lastAnchorSeq ?? 0) > 0) {
		return {
			reason: "other",
			detail: "the event log is empty but anchors exist: the log may have been lost",
		};
	}
	const files = eventFilesFault(root);
	if (files !== null) {
		return { reason: "other", detail: `${files}: the log may be damaged` };
	}
	// Before the first anchor the mirror and high-water say nothing, so ask the log's own
	// sidecar: a recorded sequence above 0 with no readable events is a lost or damaged log.
	const meta = readMeta(root);
	if (meta === "unreadable") {
		return { reason: "other", detail: "the event log's sequence file cannot be read" };
	}
	if (meta !== "absent" && meta.sequence !== 0) {
		return {
			reason: "other",
			detail:
				"the event log is empty but its sequence file records events: the log may have been lost",
		};
	}
	return null;
}

/**
 * For an "empty" outcome, which returns before the emitter's epoch guard: the signer a timer
 * would sign with must be the identity's current epoch key, or "nothing to do" would hide a run
 * pointed at the wrong vault's key (or a superseded one). Returns the fault, or null.
 */
function emptySignerFault(
	root: string,
	args: string[],
): { reason: LastRunReason; detail: string } | null {
	const identity = readAnchorIdentity(root);
	if (identity === null) return null;
	const signer = resolveSigner(emitterConfig(args).signer, identity.vaultId);
	if (signer.keyId === identity.keyId) return null;
	return {
		reason: "stale-signer-key",
		detail: `signer ${signer.keyId} is not the current epoch key ${identity.keyId}: point USERTRUST_ANCHOR_KEY/--key-file at this vault's current private key`,
	};
}

/** Record a scheduled run the option check refused (reason "other"; the message goes to stderr). */
function recordRefusedScheduledRun(root: string, message: string): void {
	if (readAnchorIdentity(root) === null) return;
	try {
		writeLastRun(root, "other", new Date(), (warning) => {
			process.stderr.write(`${scrubForTerminal(warning)}\n`);
		});
	} catch (err) {
		process.stderr.write(
			`${scrubForTerminal(`usertrust: could not record the refused scheduled run (${message}) in last-run.json: ${err instanceof Error ? err.message : String(err)}`)}\n`,
		);
	}
}

/**
 * `anchor now --scheduled`: the form a timer runs. Nothing to anchor and "another run
 * holds the lock" are not failures, so they exit 0; a real failure exits 1 and is also
 * written to `last-run.json` so `anchor status` shows it after the run is gone. A
 * human `anchor now` keeps its stricter exit codes.
 */
async function runScheduled(root: string, args: string[], json: boolean): Promise<void> {
	let reason: LastRunReason;
	let detail: string | undefined;
	let result: { emitted: boolean; record?: { anchorSeq: number; treeSize: number } } = {
		emitted: false,
	};
	try {
		const emitter = createAnchorEmitter(root, emitterConfig(args));
		const emitted = await emitter.anchorNow();
		// "empty" means the event log has nothing. That is benign only for a vault that has
		// never anchored; with a missing mirror or recorded anchors it is lost data, and the
		// human command exits 1 for it too.
		const emptyFault =
			emitted.reason === "empty" ? (emptyVaultFault(root) ?? emptySignerFault(root, args)) : null;
		// A quiet run makes no record, so nothing else retries an earlier failed
		// delivery; retry it here so a recovered sink clears the backlog.
		// Only after a benign outcome: a refusal (invalid outbox entry, mirror trouble) or
		// contention (another run holds the lock) must not trigger delivery.
		let lockedMidRun = false;
		const benign =
			emitted.reason === "no-new-events" || (emitted.reason === "empty" && emptyFault === null);
		if (!emitted.emitted && benign) {
			// Another run may take the lock between the two calls: that is contention, not a
			// failed delivery.
			lockedMidRun = (await emitter.redeliverPending()) === "locked";
		}
		await emitter.stop();
		const finalStatus = emitter.status();
		const delivered = finalStatus.outboxDepth === 0 && !finalStatus.outboxUnreadable;
		result = emitted;
		if (emitted.emitted) {
			reason = delivered ? "anchored" : "sink-failed";
		} else if (emptyFault !== null) {
			reason = emptyFault.reason;
			detail = emptyFault.detail;
		} else if (lockedMidRun) {
			reason = "locked";
			detail = "another run took the lock before redelivery";
		} else if (!delivered && benign) {
			reason = "sink-failed";
			detail = finalStatus.outboxUnreadable
				? "the outbox cannot be read, so undelivered anchors cannot be ruled out"
				: "an earlier anchor is still waiting in the outbox";
		} else {
			reason = classifyEmitReason(emitted.reason);
			detail = emitted.reason;
		}
	} catch (err) {
		detail = err instanceof Error ? err.message : String(err);
		reason = detail.startsWith("No anchor private key")
			? "no-key"
			: detail.startsWith("anchor lock unavailable")
				? "lock-unavailable"
				: detail.startsWith(OUTBOX_UNREADABLE)
					? "sink-failed"
					: "other";
	}
	// A record that cannot be written leaves `anchor status` showing an older run, possibly a
	// success: say so on stderr (scrubbed) and fail the run.
	let recordFailed = false;
	try {
		writeLastRun(root, reason, new Date(), (message) => {
			process.stderr.write(`${scrubForTerminal(message)}\n`);
		});
	} catch (err) {
		recordFailed = true;
		process.stderr.write(
			`${scrubForTerminal(`usertrust: could not record this run in last-run.json: ${err instanceof Error ? err.message : String(err)}`)}\n`,
		);
	}
	const ok = isOkReason(reason);
	if (json) {
		console.log(
			toSafeJson({
				command: "anchor now",
				success: ok && !recordFailed,
				data: { scheduled: true, reason, ...(detail !== undefined ? { detail } : {}) },
			}),
		);
	} else if (ok) {
		console.log(
			reason === "anchored" && result.record
				? `Anchored: #${result.record.anchorSeq} treeSize ${result.record.treeSize}`
				: `Nothing to do (${reason}).`,
		);
	} else {
		console.log(
			pc.red(
				`Anchor run failed (${reason})${detail !== undefined ? `: ${scrubForTerminal(detail)}` : ""}`,
			),
		);
	}
	if (!ok || recordFailed) process.exitCode = 1;
}

// ── doctor ──

/** A sink the doctor cannot probe without writing to someone else's store. */
function notProbed(sink: string, detail: string): DoctorReport {
	return { sink, checks: [{ name: "probe", status: "info", detail }], failed: false };
}

async function doctorReports(args: string[]): Promise<DoctorReport[]> {
	const sinks = sinksFromArgs(args);
	if (sinks.length === 0) {
		throw new Error(
			"anchor doctor: no sink configured — pass --sink-file, --sink-s3 or --sink-url",
		);
	}
	const reports: DoctorReport[] = [];
	for (const sink of sinks) {
		switch (sink.type) {
			case "file":
				reports.push(doctorFileSink(sink.path));
				break;
			case "s3":
				reports.push(
					await doctorS3Sink({
						bucket: sink.bucket,
						region: sink.region,
						...(sink.prefix !== undefined ? { prefix: sink.prefix } : {}),
						...(sink.endpoint !== undefined ? { endpoint: sink.endpoint } : {}),
					}),
				);
				break;
			case "https":
				reports.push(
					notProbed(
						`https:${sink.url}`,
						"not probed: an ingest endpoint is append-only for this credential by " +
							"construction — probe the store BEHIND it with its own credentials",
					),
				);
				break;
			case "command":
				reports.push(
					notProbed(
						`command:${sink.argv[0] ?? ""}`,
						"not probed: the store behind a command " +
							"sink is opaque from here — probe it with its own tooling",
					),
				);
				break;
		}
	}
	return reports;
}

function printDoctor(reports: DoctorReport[]): void {
	const paint = { pass: pc.green, fail: pc.red, info: pc.yellow } as const;
	console.log(pc.bold("anchor doctor — permission probe (NOT proof of immutability)"));
	for (const report of reports) {
		console.log("");
		console.log(report.sink);
		for (const check of report.checks) {
			console.log(
				`  ${paint[check.status](check.status.toUpperCase())} ${check.name}: ${check.detail}`,
			);
		}
	}
	console.log("");
	console.log("Each verdict describes what these credentials could do at this location right now.");
	console.log("Durable immutability comes from the store's own configuration (S3 Object Lock");
	console.log("retention, POSIX directory permissions, an appliance's WORM mode).");
}

// ── export-bundle ──

interface BundleResult {
	/** The one line stdout gets, or null when nothing may be emitted (delta D9). */
	bundle: string | null;
	errors: string[];
	/** Non-fatal notices for stderr — the bundle is still complete without them. */
	warnings: string[];
}

/**
 * Build the auditor bundle `{v:1, records}` consumed by
 * `usertrust verify --bundle`.
 *
 * Fail-closed by construction (delta D9): a bundle is what an auditor receives
 * INSTEAD of the vault, so a partial one — a mirror line quietly dropped
 * because it did not parse — is worse than no bundle at all. Every
 * failure path returns `bundle: null`, and callers print diagnostics to stderr
 * so stdout is either one complete bundle or empty.
 */
function buildBundle(root: string, args: string[]): BundleResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	try {
		const since = sinceFromArgs(args);
		if (since === null) {
			return {
				bundle: null,
				errors: ["export-bundle: --since must be an integer >= 0"],
				warnings,
			};
		}

		const mirrorPath = join(anchorsDir(root), "anchors.jsonl");
		if (!existsSync(mirrorPath)) {
			return { bundle: null, errors: ["export-bundle: no anchor mirror found"], warnings };
		}
		const mirror = parseAnchorsContent(readFileSync(mirrorPath, "utf-8"));
		for (const err of mirror.errors) errors.push(`export-bundle: mirror: ${err}`);

		const records = mirror.records
			.filter((r) => r.anchorSeq > since)
			.sort((a, b) => a.anchorSeq - b.anchorSeq);
		if (errors.length > 0) return { bundle: null, errors, warnings };

		if (records.length > MAX_BUNDLE_ITEMS) {
			errors.push(
				`export-bundle: ${records.length} records exceeds the ${MAX_BUNDLE_ITEMS} cap the verifier ` +
					"accepts — export in slices with --since",
			);
			return { bundle: null, errors, warnings };
		}
		return {
			bundle: JSON.stringify({ v: 1, records }),
			errors,
			warnings,
		};
	} catch (err) {
		errors.push(`export-bundle: ${err instanceof Error ? err.message : String(err)}`);
		return { bundle: null, errors, warnings };
	}
}

export async function run(args: string[] = [], opts?: CliOptions): Promise<void> {
	const json = opts?.json === true;
	const root = process.cwd();
	warnIfVaultLoose(join(root, VAULT_DIR));
	const action = args[0];

	// An option the action does not read is refused, not ignored: a dropped sink flag
	// would run the action with fewer sinks than the operator asked for.
	const valueFlags = action === undefined ? undefined : flagsFor(ACTION_VALUE_FLAGS, action);
	if (
		valueFlags !== undefined &&
		refuseStrayPositional(
			`anchor ${action}`,
			args.slice(1),
			json,
			valueFlags,
			flagsFor(ACTION_BOOL_FLAGS, action as string) ?? [],
			(message) => {
				// A timer's run refused by the option check never reaches runScheduled: record it, or
				// `anchor status` keeps showing the run before it, possibly an ok.
				if (action === "now" && args.includes("--scheduled"))
					recordRefusedScheduledRun(root, message);
			},
			// `export` is appended to a write-once file in pull mode and `export-bundle` is fed to the
			// verifier: a refusal must not reach their standard output.
			action === "export" || action === "export-bundle",
		)
	) {
		return;
	}

	try {
		switch (action) {
			case "init": {
				const keyFile = flagValue(args, "--key-file");
				const {
					identity,
					publicKeyPem,
					keyFile: writtenKeyFile,
				} = initAnchorIdentity(root, keyFile !== undefined ? { keyFile } : undefined);
				if (json) {
					console.log(
						toSafeJson({
							command: "anchor init",
							success: true,
							data: {
								vaultId: identity.vaultId,
								keyId: identity.keyId,
								keyFile: writtenKeyFile,
								publicKeyPem,
							},
						}),
					);
					return;
				}
				console.log(pc.green("Anchor identity created."));
				console.log(`  vaultId: ${identity.vaultId}`);
				console.log(`  keyId:   ${identity.keyId}`);
				console.log(
					`  private key: ${scrubForTerminal(writtenKeyFile)} (mode 0600 — NEVER inside the vault)`,
				);
				console.log("");
				console.log("Public key (PEM) — PIN THIS OUT-OF-BAND:");
				console.log(publicKeyPem.trim());
				console.log("");
				console.log(pc.bold("Next steps:"));
				console.log("  1. Give the PEM + keyId to whoever will audit this vault (their records,");
				console.log(
					"     not the vault). Verification: usertrust-verify <vault> --anchor <file> --pubkey pub.pem",
				);
				console.log("  2. Configure an APPEND-ONLY store and publish anchors to it:");
				console.log("     usertrust anchor now --sink-file /mnt/worm/anchors.jsonl");
				console.log("     Deployment invariant: the identity that writes the vault has");
				console.log("     append-only (no delete/overwrite) access to the store.");
				return;
			}
			case "pubkey": {
				// It prints THIS directory's vault key: a path argument must be refused, not
				// ignored, or an operator could pin the wrong vault's key.
				if (refuseStrayPositional("anchor pubkey", args.slice(1), json)) return;
				const identity = readAnchorIdentity(root);
				if (identity === null) {
					throw new Error("No anchor identity here: run `usertrust anchor init`.");
				}
				const genesis = identity.keyHistory?.[0];
				if (genesis === undefined) {
					throw new Error(
						"This anchor identity predates key history, so the genesis key is not recorded here.",
					);
				}
				// identity.json is plain text inside the vault: never print it raw. Parse it as an
				// Ed25519 key, rebuild the PEM from the parsed key, and require its keyId to match.
				let publicKeyPem: string;
				try {
					const key = createPublicKey({
						key: Buffer.from(genesis.publicKeySpki, "base64"),
						format: "der",
						type: "spki",
					});
					if (key.asymmetricKeyType !== "ed25519" || keyIdFromKeyObject(key) !== genesis.keyId) {
						throw new Error("mismatch");
					}
					publicKeyPem = key.export({ type: "spki", format: "pem" }) as string;
				} catch {
					throw new Error(
						"The genesis key recorded in identity.json is not a valid Ed25519 key for its keyId.",
					);
				}
				if (json) {
					console.log(
						toSafeJson({
							command: "anchor pubkey",
							success: true,
							data: { keyId: genesis.keyId, publicKeyPem },
						}),
					);
					return;
				}
				process.stdout.write(publicKeyPem);
				return;
			}
			case "now": {
				if (args.includes("--scheduled")) {
					await runScheduled(root, args, json);
					return;
				}
				const emitter = createAnchorEmitter(root, emitterConfig(args));
				const result = await emitter.anchorNow();
				await emitter.stop();
				const status = emitter.status();
				if (json) {
					// Delivery-gated: emitted-but-undelivered (all sinks failed,
					// outbox retained) is a FAILURE in the mode cron/CI consumes —
					// mirror the non-JSON contract exactly (spec §5.3).
					const delivered = status.outboxDepth === 0 && !status.outboxUnreadable;
					console.log(
						toSafeJson({
							command: "anchor now",
							success: result.emitted && delivered,
							data: { ...result, outboxDepth: status.outboxDepth, delivered },
						}),
					);
					if (
						(!result.emitted && result.reason !== "no-new-events") ||
						(result.emitted && !delivered)
					) {
						process.exitCode = 1;
					}
					return;
				}
				if (result.emitted && result.record) {
					console.log(
						pc.green(
							`Anchored: #${result.record.anchorSeq} treeSize ${result.record.treeSize} root ${result.record.merkleRoot.slice(0, 16)}…`,
						),
					);
					if (status.outboxDepth > 0) {
						console.log(
							pc.yellow(`Outbox: ${status.outboxDepth} record(s) not yet acknowledged by sinks.`),
						);
						process.exitCode = 1;
					}
				} else if (result.reason === "no-new-events") {
					console.log("Nothing to anchor (no new events since the last anchor).");
				} else {
					console.log(pc.red(`Anchor skipped: ${scrubForTerminal(result.reason ?? "")}`));
					process.exitCode = 1;
				}
				return;
			}
			case "status": {
				const identity = readAnchorIdentity(root);
				if (identity === null) {
					console.log(
						json
							? JSON.stringify({
									command: "anchor status",
									success: false,
									data: { message: "no anchor identity" },
								})
							: "No anchor identity. Run `usertrust anchor init` first.",
					);
					process.exitCode = 1;
					return;
				}
				const mirrorPath = join(anchorsDir(root), "anchors.jsonl");
				const mirror = existsSync(mirrorPath)
					? parseAnchorsContent(readFileSync(mirrorPath, "utf-8"))
					: { records: [], errors: [] };
				const tail = mirror.records.sort((a, b) => a.anchorSeq - b.anchorSeq).at(-1) ?? null;
				const metaPath = join(root, VAULT_DIR, "audit", "events.jsonl.meta");
				let headSeq = 0;
				try {
					headSeq = (JSON.parse(readFileSync(metaPath, "utf-8")) as { sequence: number }).sequence;
				} catch {
					/* legacy / empty vault */
				}
				const tailEvents = Math.max(0, headSeq - (tail?.treeSize ?? 0));
				const outboxDir = join(anchorsDir(root), "outbox");
				let outboxDepth = 0;
				let outboxUnreadable = false;
				try {
					outboxDepth = existsSync(outboxDir)
						? readdirSync(outboxDir).filter((f) => f.endsWith(".json")).length
						: 0;
				} catch {
					// Not "0 pending": the depth is unknown, and status must say so.
					outboxUnreadable = true;
				}
				if (json) {
					console.log(
						toSafeJson({
							command: "anchor status",
							success: true,
							data: {
								vaultId: identity.vaultId,
								keyId: identity.keyId,
								lastAnchor: tail,
								eventsSinceLastAnchor: tailEvents,
								outboxDepth,
								outboxUnreadable,
								lastRun: readLastRun(root),
								mirrorErrors: mirror.errors,
							},
						}),
					);
					return;
				}
				console.log(`vaultId: ${identity.vaultId}`);
				console.log(`keyId:   ${identity.keyId}`);
				if (tail) {
					console.log(
						`Last anchor: #${tail.anchorSeq} treeSize ${tail.treeSize} (${tail.timestamp})`,
					);
				} else {
					console.log("Last anchor: none");
				}
				console.log(`Unanchored tail: ${tailEvents} event(s)`);
				console.log(
					outboxUnreadable
						? pc.red("Outbox: cannot be read (pending anchors cannot be ruled out)")
						: `Outbox: ${outboxDepth} pending`,
				);
				if (outboxUnreadable) process.exitCode = 1;
				const lastRun = readLastRun(root);
				if (lastRun === null) {
					console.log("Last scheduled run: none recorded");
				} else {
					const line = `Last scheduled run: ${scrubForTerminal(lastRun.at)} ${lastRun.ok ? "ok" : "FAILED"} (${lastRun.reason})`;
					console.log(lastRun.ok ? line : pc.red(line));
				}
				if (mirror.errors.length > 0) {
					console.log(pc.red(`Mirror parse errors: ${mirror.errors.length}`));
					process.exitCode = 1;
				}
				return;
			}
			case "export": {
				const since = sinceFromArgs(args);
				if (since === null) {
					console.error("export: --since must be an integer >= 0");
					process.exitCode = 1;
					return;
				}
				const mirrorPath = join(anchorsDir(root), "anchors.jsonl");
				if (!existsSync(mirrorPath)) {
					console.error("No anchor mirror found.");
					process.exitCode = 1;
					return;
				}
				const { records, errors } = parseAnchorsContent(readFileSync(mirrorPath, "utf-8"));
				for (const err of errors) {
					console.error(`# ${scrubForTerminal(String(err))}`);
				}
				for (const r of records.filter((r) => r.anchorSeq > since)) {
					// Records were persisted canonically; re-serialize the parsed
					// object canonically for byte-stable output.
					console.log(toSafeJson(r));
				}
				if (errors.length > 0) process.exitCode = 1;
				return;
			}
			case "export-bundle": {
				const { bundle, errors, warnings } = buildBundle(root, args);
				for (const warning of warnings) {
					console.error(warning);
				}
				if (bundle === null) {
					for (const err of errors) {
						console.error(err);
					}
					console.error("export-bundle: refusing to emit a partial bundle");
					process.exitCode = 1;
					return;
				}
				// Deliberately NOT wrapped in the {command, success, data} envelope
				// under --json: a bundle is an interchange artifact fed straight to
				// `usertrust verify --bundle -`, not a status report.
				console.log(bundle);
				return;
			}
			case "doctor": {
				const reports = await doctorReports(args);
				const failed = reports.some((r) => r.failed);
				if (json) {
					console.log(
						toSafeJson({
							command: "anchor doctor",
							success: !failed,
							data: { failed, reports },
						}),
					);
				} else {
					printDoctor(reports);
				}
				if (failed) process.exitCode = 1;
				return;
			}
			case "rotate": {
				const identity = readAnchorIdentity(root);
				if (identity === null) {
					console.log("No anchor identity. Run `usertrust anchor init` first.");
					process.exitCode = 1;
					return;
				}
				const successor = mintSuccessorKey(identity.vaultId);
				const emitter = createAnchorEmitter(root, emitterConfig(args));
				const result = await emitter.rotate({
					keyId: successor.keyId,
					publicKeySpki: successor.publicKeySpki,
				});
				await emitter.stop();
				const rotateStatus = emitter.status();
				if (!result.emitted) {
					if (json) {
						console.log(
							toSafeJson({
								command: "anchor rotate",
								success: false,
								data: { reason: result.reason },
							}),
						);
					} else {
						console.log(pc.red(`Rotation not emitted: ${scrubForTerminal(result.reason ?? "")}`));
					}
					process.exitCode = 1;
					return;
				}
				// The cross-signed record is already fsync'd into the local mirror,
				// so identity.json MUST advance in lockstep — rolling it back would
				// desync mirror vs identity. Undelivered-to-sink is surfaced loudly
				// (exit 1 + recovery path) instead.
				recordRotatedIdentity(root, {
					keyId: successor.keyId,
					publicKeySpki: successor.publicKeySpki,
				});
				const rotateDelivered = rotateStatus.outboxDepth === 0 && !rotateStatus.outboxUnreadable;
				if (json) {
					console.log(
						toSafeJson({
							command: "anchor rotate",
							success: rotateDelivered,
							data: {
								newKeyId: successor.keyId,
								keyFile: successor.keyFile,
								outboxDepth: rotateStatus.outboxDepth,
								delivered: rotateDelivered,
							},
						}),
					);
					if (!rotateDelivered) process.exitCode = 1;
					return;
				}
				console.log(pc.green(`Rotation anchored (#${result.record?.anchorSeq}).`));
				console.log(`  new keyId: ${successor.keyId}`);
				console.log(`  new private key: ${scrubForTerminal(successor.keyFile)}`);
				console.log("");
				console.log("New public key (PEM) — distribute the fingerprint OUT-OF-BAND:");
				console.log(successor.publicKeyPem.trim());
				console.log("");
				console.log(pc.bold("IMPORTANT:"));
				console.log("  - Point USERTRUST_ANCHOR_KEY (or --key-file) at the NEW private key.");
				console.log("  - Auditors keep pinning the ORIGINAL root key; give them this new");
				console.log("    fingerprint as a --successor-pin so a hijacked rotation cannot pass.");
				if (!rotateDelivered) {
					console.log("");
					console.log(
						pc.yellow(
							`WARNING: the rotation record was NOT delivered to any sink (outbox: ${rotateStatus.outboxDepth} pending).`,
						),
					);
					console.log(
						pc.yellow(
							"  The store lacks the trust-chain handoff — anchors signed by the new key will not verify until it ships.",
						),
					);
					console.log(
						pc.yellow(
							`  Ship it: usertrust anchor export --since ${(result.record?.anchorSeq ?? 1) - 1}  (then re-run with a reachable sink)`,
						),
					);
					process.exitCode = 1;
				}
				return;
			}
			case "resume": {
				const latest = flagValue(args, "--latest");
				if (latest === undefined) {
					console.log("Usage: usertrust anchor resume --latest <record.json|->");
					process.exitCode = 1;
					return;
				}
				const raw = latest === "-" ? readFileSync(0, "utf-8") : readFileSync(latest, "utf-8");
				const record = resumeAnchorMirror(root, raw);
				console.log(
					json
						? JSON.stringify({
								command: "anchor resume",
								success: true,
								data: { anchorSeq: record.anchorSeq },
							})
						: pc.green(`Mirror re-seeded at anchorSeq ${record.anchorSeq}.`),
				);
				return;
			}
			default: {
				console.log(`Usage: usertrust anchor <init|pubkey|now|status|export|export-bundle|doctor|rotate|resume>

  init          [--key-file <path>]     Mint identity + Ed25519 key (outside the vault)
  pubkey        [--json]                Print the vault's genesis public key (PEM)
  now           [sink flags] [--scheduled]  Snapshot, sign, mirror, publish (--scheduled: for a timer)
  status                                Last anchor, unanchored tail, outbox
  export        [--since <anchorSeq>]   Print mirror records (pull-mode shipping)
  export-bundle [--since <anchorSeq>]   Records as one artifact for \`verify --bundle\`
  doctor        [sink flags]            What can this identity delete/overwrite in the store?
  rotate        [--key-file <path>]     Cross-signed key rotation
  resume        --latest <record|->     Re-seed a lost mirror from the store

Sink flags:
  --sink-file <path>                    Append-only file store
  --sink-url <url>                      Ingest endpoint (POST per record)
  --sink-s3 bucket=B,region=R[,prefix=P][,endpoint=E]`);
				if (action !== undefined) process.exitCode = 1;
				return;
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (json) {
			console.log(
				toSafeJson({ command: `anchor ${action ?? ""}`, success: false, data: { message } }),
			);
		} else {
			console.log(pc.red(scrubForTerminal(message)));
		}
		process.exitCode = 1;
	}
}
