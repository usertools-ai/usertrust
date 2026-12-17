// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyVaultReading } from "usertrust-verify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiServer } from "../src/server/server.js";
import type { VaultFacts } from "../src/shared/api.js";
import { earnedMedals } from "../src/shared/medals.js";
import { useVaultServer } from "./helpers/vault-server.js";

/**
 * Nothing in this release reads a pass record: `verifyPass` is always null, so nothing on the desk can rest on a file a
 * person (or another tool) wrote by hand. A well-formed record is planted at both places a later release may look.
 *
 * The fact is what is held to null here. There is no "verified" medal in this release (`medals.ts` has none), so the
 * medal list is checked only to be the same with the record as without it: it cannot fail on its own, and does not
 * pretend to.
 */
/** The file, the folder a record sits in inside a vault, and the folder under the user's state directory. */
const NAMES_A_PASS_RECORD = /pass\.json|verify-pass|\.usertrust[/\\"'`, ]+verify/;

describe("the desk reads no pass record", () => {
	const vault = useVaultServer();
	const { start, seed, dir } = vault;

	afterEach(() => vi.unstubAllEnvs());

	it("shows no verify pass and no verified medal with a well-formed record at both places", async () => {
		await seed(5);
		const hashes = verifyVaultReading(dir.vaultPath).orderedHashes;
		const line = `${JSON.stringify({
			v: 1,
			at: "2026-12-17T05:00:00.000Z",
			events: 5,
			headHash: hashes[4],
			verifyVersion: "5.5.0",
		})}\n`;

		// inside the vault
		const inside = join(dir.vaultPath, "audit", "verify-pass");
		mkdirSync(inside, { recursive: true });
		writeFileSync(join(inside, "pass.json"), line);

		// under the user's own state directory, in the folder named for this vault
		const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pass-home-")));
		vi.stubEnv("HOME", home);
		const id = createHash("sha256")
			.update(`${realpathSync.native(dir.vaultPath)}\n${hashes[0]}`, "utf8")
			.digest("hex")
			.slice(0, 32);
		const folder = join(home, ".usertrust", "verify", id);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		writeFileSync(join(folder, "pass.json"), line);

		await start();
		const res = await fetch(`http://127.0.0.1:${(vault.ui as UiServer).port}/api/vault-facts`);
		const body = (await res.json()) as VaultFacts;
		expect(body.chainValid).toBe(true);
		expect(body.verifyPass).toBeNull();
		expect(earnedMedals(body)).toEqual(earnedMedals({ ...body, verifyPass: null }));
		expect(earnedMedals(body).map((m) => m.id)).toEqual(["chained"]);
	});

	it("the scan sees each way of naming a record (a positive control), and not unrelated text", () => {
		for (const named of [
			'join(dir, "pass.json")',
			'join(vault, "audit", "verify-pass")',
			'join(home, ".usertrust", "verify", id)',
			"`${home}/.usertrust/verify/${id}`",
		]) {
			expect(NAMES_A_PASS_RECORD.test(named)).toBe(true);
		}
		for (const other of [
			'join(home, ".usertrust", "config.json")',
			"verifyPass: null",
			"verify last passed",
		]) {
			expect(NAMES_A_PASS_RECORD.test(other)).toBe(false);
		}
	});

	it("has no source file that names a pass record, its folder or the state directory it would sit in", () => {
		const root = fileURLToPath(new URL("../src/", import.meta.url));
		const stack = [root];
		const named: string[] = [];
		while (stack.length > 0) {
			const at = stack.pop() as string;
			for (const entry of readdirSync(at, { withFileTypes: true })) {
				const path = join(at, entry.name);
				if (entry.isDirectory()) stack.push(path);
				else if (
					/\.(ts|tsx|mts)$/.test(entry.name) &&
					NAMES_A_PASS_RECORD.test(readFileSync(path, "utf-8"))
				) {
					named.push(path);
				}
			}
		}
		expect(named).toEqual([]);
	});
});
