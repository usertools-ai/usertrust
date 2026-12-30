// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A writer in a process of its own, for the tests that verify a vault while it is written.
 *
 *   loop <projectRoot> <pauseMs>   the real writer, one record after another until it is killed
 *   held <projectRoot> <goFile>    one record on the log; its anchor only once <goFile> exists
 *
 * Prints one line when the parent may start: `ready` (loop) or `held`; `held` mode prints `sealed` last.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { canonicalize } from "../../src/audit/canonical.js";
import { createAuditWriter, writeAnchorAtomically } from "../../src/audit/chain.js";
import { VAULT_DIR } from "../../src/shared/constants.js";

const [mode, root, arg] = process.argv.slice(2) as [string, string, string];

// The parent holds this process's stdin: when it goes, so does the writer.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));

if (mode === "loop") {
	const writer = createAuditWriter(root);
	for (let n = 1; ; n++) {
		await writer.appendEvent({ kind: "llm_call", actor: "live", data: { n, note: "é漢字😀" } });
		if (n === 1) console.log("ready");
		await sleep(Number(arg));
	}
}

const logPath = join(root, VAULT_DIR, "audit", "events.jsonl");
const last = JSON.parse(readFileSync(logPath, "utf-8").trim().split("\n").at(-1) as string) as {
	hash: string;
	sequence: number;
};
const event = {
	id: "held",
	timestamp: new Date().toISOString(),
	previousHash: last.hash,
	kind: "llm_call",
	actor: "live",
	data: {},
	sequence: last.sequence + 1,
};
const hash = createHash("sha256").update(canonicalize(event)).digest("hex");
appendFileSync(logPath, `${canonicalize({ ...event, hash })}\n`);
console.log("held");
while (!existsSync(arg)) await sleep(2);
writeAnchorAtomically(
	`${logPath}.meta`,
	JSON.stringify({ lastHash: hash, sequence: event.sequence }),
);
console.log("sealed");
process.exit(0);
