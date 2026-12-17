// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { trust } from "../../../src/govern.js";
// Run in its own process by ledger-fail-fast.test.ts:
//   node --import tsx fail-fast-child.mts <trust|governor|raw> <configPath> <vaultBase> [address]
// It points a governor at a ledger address where nothing listens and reports what happened as one
// JSON line on stdout: how the call ended and the error it ended with. `raw` is the control: the
// native client alone, with no preflight, which is what a governor did before this check existed.
import { createGovernor } from "../../../src/headless.js";
import { TrustTBClient } from "../../../src/ledger/client.js";

const [mode, configPath, vaultBase, address] = process.argv.slice(2) as [
	string,
	string,
	string,
	string | undefined,
];
const report = (outcome: string, message = ""): void => {
	process.stdout.write(`${JSON.stringify({ outcome, message })}\n`);
};

if (mode === "raw") {
	const client = new TrustTBClient({ addresses: [address ?? "127.0.0.1:1"] });
	const answered = await Promise.race([
		client.lookupAccounts([1n]).then(
			() => "answered",
			() => "failed",
		),
		// timing: the control waits 3 s for an answer a native client against a refused port never gives.
		new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 3_000)),
	]);
	report(answered);
	// The native client holds the process open: end it ourselves.
	process.exit(0);
}

const anthropicShaped = { messages: { create: async () => ({}) } };
try {
	if (mode === "trust") {
		await trust(anthropicShaped, { configPath, vaultBase });
	} else {
		await createGovernor({ configPath, vaultBase });
	}
	report("resolved");
	process.exit(2);
} catch (err) {
	report("rejected", err instanceof Error ? err.message : String(err));
	process.exitCode = 1;
}
