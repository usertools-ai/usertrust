// Child of dead-letter-open.test.ts: one dead-letter write, or one read of the queue, in a process the test can bound.
// A blocking open() cannot be interrupted from inside the process, so the test runs this with a deadline and fails
// when the deadline kills it; it never hangs the run.
import { createAuditWriter } from "../../../src/audit/chain.js";
import { readChainDeadLetters } from "../../../src/audit/dead-letters.js";

const [mode, vault, usertrustDir] = process.argv.slice(2) as [string, string, string];
if (mode === "write") {
	const writer = createAuditWriter(vault);
	await writer
		.appendEvent({ kind: "llm_call", actor: "local", data: { transferId: "tx_child" } })
		.catch(() => {});
	writer.release();
	console.log("done");
} else {
	const r = readChainDeadLetters(usertrustDir, () => undefined);
	console.log("unreadable" in r ? `unreadable:${r.unreadable}` : `read:missing=${r.missing}`);
}
