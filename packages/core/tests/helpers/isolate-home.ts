// Every test file runs with a temporary home directory, whatever the host's: `usertrust verify`
// records its pass under `<home>/.usertrust/verify` and the anchor key path is under
// `<home>/.usertrust/keys`, so a test run must never write into the real home of whoever runs it,
// CI included. `os.homedir()` reads HOME (USERPROFILE on Windows), and a child process started with
// the inherited environment reads the same. Registered in the root vitest.config.ts (`setupFiles`):
// it runs before each test file.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ut-test-home-")));
process.env.HOME = home;
process.env.USERPROFILE = home;

afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
