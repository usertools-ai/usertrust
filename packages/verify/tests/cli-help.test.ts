// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * An asked-for `--help` is a success, and a usage mistake is not. A script that reads the exit code must be
 * able to tell the two apart: `usertrust-verify --help` exiting 1 reads as a failed run.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function runCli(...args: string[]) {
	const repoRoot = join(import.meta.dirname, "..", "..", "..");
	return spawnSync("npx", ["tsx", join(repoRoot, "packages", "verify", "src", "cli.ts"), ...args], {
		cwd: repoRoot,
		encoding: "utf-8",
	});
}

describe("usertrust-verify --help", () => {
	it.each(["--help", "-h"])("%s prints the usage on standard output and exits 0", (flag) => {
		const res = runCli(flag);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("Usage: npx usertrust-verify");
		expect(res.stderr).toBe("");
	});

	// Exit 0 means "verified" to a script. A `--help` anywhere but alone must never read as success: with
	// VAULT="--help", `usertrust-verify "$VAULT" --require-external-anchor` would otherwise exit 0 without
	// opening a vault.
	it.each([
		["a path and --help", ["some/.usertrust", "--help"]],
		[
			"a path, a strict flag and --help",
			["some/.usertrust", "--require-external-anchor", "--help"],
		],
		["--help as the vault path, then a strict flag", ["--help", "--require-external-anchor"]],
		["a strict flag, then -h", ["x", "--require-anchor", "-h"]],
		["--help as a flag's value", ["some/.usertrust", "--pubkey", "--help"]],
	])("--help or -h beside anything else exits 1, never 0: %s", (_label, argv) => {
		const res = runCli(...argv);
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	// A transaction id is not a path: an id may start with "--", and a record settled without a hold is
	// matched by the hash of its id, so `./--x` is no workaround. `--tx` takes whatever follows it.
	// ...but not one of the CLI's own flag names: with an empty unquoted $ID, `--tx --require-external-anchor`
	// would take the strict gate for an id, drop it, and verify without the gate.
	it.each([
		"--require-external-anchor",
		"--require-anchor",
		"--pubkey",
		"--anchor",
		"--anchors",
		"--anchor-url",
		"--bundle",
		"--successor-pin",
		"--vault-id",
		"--max-anchor-age",
		"--max-unanchored-events",
		"--tx",
		"--help",
	])("--tx followed by the flag %s is a usage error (exit 1), not an id", (flag) => {
		const res = runCli("some/.usertrust", "--tx", flag);
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	it("a strict gate after an empty --tx is not swallowed", () => {
		const res = runCli("some/.usertrust", "--tx", "--require-external-anchor", "--pubkey", "k.pem");
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	// A help word anywhere in a command line of more than one argument is a usage error, in a value
	// position too: `--vault-id -h` must not be read as a vault id and verify.
	it.each([
		["--tx --help", ["some/.usertrust", "--tx", "--help"]],
		["--vault-id -h", ["some/.usertrust", "--vault-id", "-h"]],
		["--anchor-url -h", ["some/.usertrust", "--anchor-url", "-h"]],
		["--tx -h", ["some/.usertrust", "--tx", "-h"]],
	])("%s is a usage error (exit 1), not a value", (_label, argv) => {
		const res = runCli(...argv);
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	it("--tx takes an id that starts with `--` (the vault is read, the id is not found)", () => {
		const res = runCli("some/.usertrust", "--tx", "--x");
		expect(res.status).toBe(2);
		expect(res.stdout).not.toContain("Usage:");
		expect(res.stdout).toContain("--x");
	});

	it("no arguments keeps exit 1 with the same usage", () => {
		const res = runCli();
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	it("an unknown option keeps exit 1 with the same usage", () => {
		const res = runCli("some/.usertrust", "--bogus-option");
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	it("a flag with no value keeps exit 1", () => {
		const res = runCli("some/.usertrust", "--tx");
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
	});

	// A flag that takes a path or a number must not take the next flag as one (`--tx` is exempt, below): `--pubkey --tx x` would read a file
	// named `--tx` as the pinned key and take `x` for the vault. A path that starts with `--` is `./--name`.
	const valueFlags = [
		"--anchor",
		"--anchors",
		"--anchor-url",
		"--bundle",
		"--pubkey",
		"--successor-pin",
		"--vault-id",
		"--max-anchor-age",
		"--max-unanchored-events",
	];
	it.each(valueFlags)(
		"%s followed by another flag is a usage error (exit 1), not a value",
		(flag) => {
			const res = runCli("some/.usertrust", flag, "--require-anchor");
			expect(res.status).toBe(1);
			expect(res.stdout).toContain("Usage:");
			// not read as a file or a duration: the usage text is the whole answer
			expect(res.stderr).not.toContain("--require-anchor");
		},
	);

	it("`--pubkey --tx x` does not take `--tx` as the key file", () => {
		const res = runCli("some/.usertrust", "--pubkey", "--tx", "x");
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("Usage:");
		expect(res.stderr).not.toContain("--tx");
	});

	it("`-` is still a value (`--anchor -` reads standard input), and so is `./--name`", () => {
		const dash = runCli("some/.usertrust", "--anchor", "-");
		expect(dash.stdout).not.toContain("Usage:");
		const dotted = runCli("some/.usertrust", "--pubkey", "./--name");
		expect(dotted.stdout).not.toContain("Usage:");
	});
});
