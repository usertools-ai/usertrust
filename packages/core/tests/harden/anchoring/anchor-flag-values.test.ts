// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * HARDEN: a flag that takes a value never takes a word that starts with `--`.
 *
 * `anchor now --sink-file --sink-rekor` used to exit 0, print that it anchored and write a file named
 * `--sink-rekor`: the word after a value flag was read as the value whatever it was, so a command built with
 * an empty variable ran with a different sink than the operator meant. A word that starts with `--` is
 * refused (exit 2) and nothing is written. A path that really starts with `--` is written `./--name`.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as anchorRun } from "../../../src/cli/anchor.js";
import { cleanupAll, tmp } from "./fixtures.js";

const origCwd = process.cwd();

afterEach(() => {
	process.chdir(origCwd);
	process.exitCode = 0;
	vi.restoreAllMocks();
	cleanupAll();
});

/** Run the CLI in-process in an empty scratch folder; returns the last printed line and the folder. */
async function cliIn(args: string[]): Promise<{ last: string; dir: string; err: string[] }> {
	const dir = tmp("flag-values-");
	process.chdir(dir);
	const out: string[] = [];
	vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
		out.push(a.map(String).join(" "));
	});
	const err: string[] = [];
	vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
		err.push(a.map(String).join(" "));
	});
	await anchorRun(args, { json: true });
	return { last: out.at(-1) as string, dir, err };
}

describe("HARDEN: the value of a flag may not start with `--`", () => {
	it("1. `anchor now --sink-file --sink-rekor` is refused (exit 2) and writes no file", async () => {
		const { last, dir } = await cliIn(["now", "--sink-file", "--sink-rekor"]);

		const parsed = JSON.parse(last);
		expect(parsed.success).toBe(false);
		expect(parsed.data.message).toContain("--sink-file");
		expect(parsed.data.message).toContain("--sink-rekor");
		expect(process.exitCode).toBe(2);
		expect(existsSync(join(dir, "--sink-rekor"))).toBe(false);
		expect(readdirSync(dir).filter((n) => n.startsWith("--"))).toEqual([]);
	});

	it("2. a switch where a value belongs is refused too (`--sink-file --scheduled`)", async () => {
		const { last, dir } = await cliIn(["now", "--scheduled", "--sink-file", "--scheduled"]);

		expect(JSON.parse(last).success).toBe(false);
		expect(process.exitCode).toBe(2);
		expect(readdirSync(dir).filter((n) => n.startsWith("--"))).toEqual([]);
	});

	const cases: [string, string][] = [
		["now", "--key-file"],
		["now", "--publish-retries"],
		["now", "--sink-url"],
		["now", "--sink-s3"],
		["doctor", "--sink-file"],
		["rotate", "--key-file"],
		["export", "--since"],
		["export-bundle", "--since"],
		["resume", "--latest"],
		["init", "--key-file"],
	];
	it.each(cases)("3. `anchor %s %s --x` is refused (exit 2)", async (action, flag) => {
		const { last, err } = await cliIn([action, flag, "--x"]);

		if (action === "export" || action === "export-bundle") {
			// these two have no envelope: their refusal is a line on standard error, stdout empty
			expect(last).toBeUndefined();
			expect(err.join("\n")).toContain(flag);
		} else {
			const parsed = JSON.parse(last);
			expect(parsed.success).toBe(false);
			expect(parsed.data.message).toContain(flag);
		}
		expect(process.exitCode).toBe(2);
	});

	it("4. a path that starts with `--` is still usable when written `./--name`", async () => {
		const { last } = await cliIn(["doctor", "--sink-file", "./--odd-name"]);

		// Not refused by the option check: whatever doctor then says about that path, it is not exit 2.
		expect(process.exitCode).not.toBe(2);
		expect(last).not.toMatch(/cannot start with/);
	});

	it("5. `-` and a single-dash word are still values (`resume --latest -`)", async () => {
		const { last } = await cliIn(["resume", "--latest", "-"]);

		expect(last ?? "").not.toMatch(/cannot start with/);
		expect(process.exitCode).not.toBe(2);
	});
});

/** Run the CLI, with or without `--json`, keeping what goes to standard output apart from what goes to standard error. */
async function cliStreams(
	args: string[],
	json = false,
): Promise<{ stdout: string[]; stderr: string[] }> {
	process.chdir(tmp("flag-streams-"));
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
		stdout.push(a.map(String).join(" "));
	});
	vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
		stderr.push(a.map(String).join(" "));
	});
	await anchorRun(args, { json });
	return { stdout, stderr };
}

// `anchor export` appends its standard output to a write-once file in pull mode, and `export-bundle` is
// fed straight to the verifier: a refusal on standard output would be written into the record or the bundle.
describe("HARDEN: `anchor export` and `export-bundle` refuse on standard error, with standard output empty", () => {
	it.each([
		["export", ["--since", "--x"]],
		["export", ["--bogus"]],
		["export", ["stray"]],
		["export-bundle", ["--since", "--x"]],
		["export-bundle", ["--bogus"]],
		["export-bundle", ["stray"]],
	] as [string, string[]][])(
		"`anchor %s %j` exits 2 with nothing on stdout",
		async (action, rest) => {
			const { stdout, stderr } = await cliStreams([action, ...rest]);

			expect(stdout).toEqual([]);
			expect(stderr.join("\n")).toContain(`usertrust anchor ${action}`);
			expect(process.exitCode).toBe(2);
		},
	);

	// Under --json too: at base `export` prints raw records and `export-bundle` an unwrapped bundle, and
	// both send every error to standard error, so there is no envelope for a refusal to use.
	it.each([
		["export", ["--since", "--x"]],
		["export", ["--bogus"]],
		["export", ["stray"]],
		["export-bundle", ["--since", "--x"]],
		["export-bundle", ["--bogus"]],
		["export-bundle", ["stray"]],
	] as [string, string[]][])(
		"`anchor %s %j --json` refuses on standard error, stdout empty",
		async (action, rest) => {
			const { stdout, stderr } = await cliStreams([action, ...rest], true);

			expect(stdout).toEqual([]);
			expect(stderr.join("\n")).toContain(`usertrust anchor ${action}`);
			expect(process.exitCode).toBe(2);
		},
	);

	it("another action keeps its --json envelope on standard output (`anchor now --bogus --json`)", async () => {
		const { stdout, stderr } = await cliStreams(["now", "--bogus"], true);

		expect(JSON.parse(stdout.at(-1) as string).success).toBe(false);
		expect(stderr).toEqual([]);
		expect(process.exitCode).toBe(2);
	});

	it("another action keeps its refusal on standard output (`anchor now --bogus`)", async () => {
		const { stdout, stderr } = await cliStreams(["now", "--bogus"]);

		expect(stdout.join("\n")).toContain("usertrust anchor now");
		expect(stderr).toEqual([]);
		expect(process.exitCode).toBe(2);
	});
});
