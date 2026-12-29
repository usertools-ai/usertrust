// Test-only preload (`node --import`): a daily-limit hook PAUSES once while it saves its session's
// state, or while it reads one saved beside a session's file, as one on a slow disk would, so another
// hook can run in between. TEST_PAUSE names where:
//  - "read":   it has read the transcripts, and nothing of the save has begun;
//  - "rename": the new state is written, and is about to take the old one's name;
//  - "beside": it is about to open a file saved beside a session's.
// It creates the file TEST_PAUSED, then waits until the file TEST_GO exists, for 15 s at most.
import { existsSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const fsp = createRequire(import.meta.url)("node:fs/promises");
const { mkdir, open, rename } = fsp;
let paused = false;

async function pause() {
	if (paused) return;
	paused = true;
	writeFileSync(String(process.env.TEST_PAUSED), "");
	for (let polls = 0; polls < 3_000 && !existsSync(String(process.env.TEST_GO)); polls += 1) {
		// timing: a 5 ms poll, 3,000 times at most; the test lets the hook go within a second
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

fsp.mkdir = async (path, ...rest) => {
	if (process.env.TEST_PAUSE === "read" && String(path).endsWith(".json.lock")) await pause();
	return mkdir(path, ...rest);
};
fsp.rename = async (from, to, ...rest) => {
	if (process.env.TEST_PAUSE !== "beside" && /session-[^/]*\.json$/.test(String(to))) await pause();
	return rename(from, to, ...rest);
};
fsp.open = async (path, ...rest) => {
	if (process.env.TEST_PAUSE === "beside" && /session-\w+-\w+\.json$/.test(String(path))) {
		await pause();
	}
	return open(path, ...rest);
};
syncBuiltinESMExports();
