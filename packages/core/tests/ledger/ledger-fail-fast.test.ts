// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * A governor pointed at a ledger that is not running fails at once, with its fix, in its own
 * process: `trust()` and `createGovernor()` against a loopback port that refuses connections.
 *
 * The native TigerBeetle client retries a refused connection forever, so before the preflight such a
 * call never returned. Each row runs a child process (tsx). "At once" is the structure of the
 * failure, not a stopwatch: the message is the preflight's own ("No ledger is running at ..."),
 * which a refused connection gets in a millisecond. A listener that is not a ledger takes a
 * different path, the client's connect deadline, and its message says so ("... answered in 5 s");
 * a wall-clock bound on the call could only tell the two apart by how busy the machine was. That the
 * child's stderr holds no `message_bus` line (the native client's own connection log) shows no
 * native client was built.
 *
 * The port refuses because nothing can listen on it: it is below every range the kernel hands out
 * for port 0, so no other test's listener lands on it. (A port picked by binding 0 and closing can
 * be taken by another process before the child uses it; the preflight then finds a listener and the
 * call waits out the connect deadline.)
 *
 * The control runs the native client alone against the same port: it is still unanswered after 3 s,
 * which is the hang the preflight prevents. A test that only saw a failure could not tell the
 * preflight from a port that happens to answer quickly.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const CHILD = join(import.meta.dirname, "fixtures", "fail-fast-child.mts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const ROOT = resolve(import.meta.dirname, "../../../..");
/** Well past a run's own time, well short of a hang. */
const BOUND_MS = 30_000;

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
	killed: boolean;
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A loopback port that refuses connections: port 1, below the range the kernel gives out for port 0,
 * so no listener a test opens can be on it. One connect is tried, and an answer fails the test by
 * name instead of being walked around.
 */
async function refusedPort(): Promise<number> {
	const port = 1;
	const answered = await new Promise<boolean>((done) => {
		const socket = connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			done(true);
		});
		socket.once("error", () => done(false));
	});
	if (answered)
		throw new Error(`something listens on 127.0.0.1:${port}; this test needs a refused port`);
	return port;
}

async function run(mode: "trust" | "governor" | "raw", port: number): Promise<Run> {
	const dir = mkdtempSync(join(tmpdir(), "trust-fail-fast-"));
	dirs.push(dir);
	const configPath = join(dir, "usertrust.config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			budget: 50_000,
			tigerbeetle: { addresses: [`127.0.0.1:${port}`], clusterId: 0 },
		}),
	);
	return await new Promise((done) => {
		const child = spawn(
			process.execPath,
			["--import", TSX, CHILD, mode, configPath, dir, `127.0.0.1:${port}`],
			{ cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		let killed = false;
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		// timing: kills a child that has not reported in time; the longest child ran 3.2 s (the control), so the kill bound leaves wide headroom.
		const timer = setTimeout(() => {
			killed = true;
			child.kill("SIGKILL");
		}, BOUND_MS);
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ code, stdout, stderr, killed });
		});
	});
}

function report(r: Run): { outcome: string; message: string } {
	const line = r.stdout.split("\n").find((l) => l.startsWith("{"));
	expect(line, `no report; stderr: ${r.stderr}`).toBeDefined();
	return JSON.parse(line as string);
}

describe("a governor with no ledger fails fast, with its fix", () => {
	for (const mode of ["trust", "governor"] as const) {
		it(`${mode}(): rejects at the preflight naming the fix, and exits nonzero on its own`, async () => {
			const port = await refusedPort();
			const r = await run(mode, port);
			expect(r.killed).toBe(false);
			expect(r.code).toBe(1);
			const out = report(r);
			expect(out.outcome).toBe("rejected");
			// The preflight's own refusal. The path through the client's connect deadline (a listener
			// that is not a ledger) says "answered in 5 s" instead.
			expect(out.message).toContain(`No ledger is running at 127.0.0.1:${port}`);
			expect(out.message).not.toContain("answered in");
			// A custom port is named as configured; the `tb start` shortcut is for the default ledger only.
			expect(out.message).toContain(`start the ledger at 127.0.0.1:${port}`);
			expect(out.message).not.toContain("npx usertrust tb start");
			// No native client was built: it would have logged its connection attempts.
			expect(r.stderr).not.toContain("message_bus");
		}, 40_000); // timing: 40 s test budget; the child ended in 0.6 s when measured (60x headroom).
	}

	it("control: the native client alone against the same port is still unanswered after 3 s", async () => {
		const port = await refusedPort();
		const r = await run("raw", port);
		expect(r.killed).toBe(false);
		expect(report(r).outcome).toBe("pending");
	}, 40_000); // timing: 40 s test budget over the 3 s the control waits; it took 3.2 s when measured (12x headroom).
});
