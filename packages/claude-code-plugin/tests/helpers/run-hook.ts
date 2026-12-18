import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertTestStateDir } from "./isolate-env.js";

export interface HookRunResult {
	code: number;
	stdout: string;
	stderr: string;
	/** The hook process's pid: the parent, when a configured session's hook runs as a child. */
	pid: number | undefined;
	/**
	 * The SessionEnd deadline in force for this run, in ms from spawn: the run's
	 * `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` when it carries a readable one, else the host's
	 * default of 1,500 ms. Undefined for any other hook.
	 */
	hostDeadlineMs: number | undefined;
	/**
	 * True when `runHook` sent the kill at that deadline, as Claude Code does, AND the hook
	 * ended by it (`endedBySignal`). Never true merely because the deadline timer fired: a
	 * test runner busy past the deadline runs that timer before the `close` of a hook that
	 * exited long before, and that hook was not killed. What a test asserts of a killed run's
	 * records is an exit a real host never lets the hook reach.
	 */
	killedAtHostDeadline: boolean;
}

/**
 * Fail a test that read a SessionEnd hook's exit from a run the host would have killed. The
 * message names the deadline, so the failure says why the records it would have asserted
 * are not the evidence they look like.
 */
export function assertNotKilledAtHostDeadline(result: HookRunResult): HookRunResult {
	if (result.killedAtHostDeadline) {
		throw new Error(
			`the SessionEnd hook was still running at the host deadline of ${result.hostDeadlineMs} ms (CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS) and was killed there, as Claude Code kills it: what this test asserts of the hook's exit never happens in production`,
		);
	}
	return result;
}

/**
 * How long a run whose host deadline is not enforced (`enforceHostDeadline: false`) may take before it is
 * reported as a hang: the bound that keeps such a run from ever hanging silently. Ten times the longest an
 * out-of-budget hook took in the rows on a heavily loaded host (347 ms), and inside vitest's 5 s default test
 * timeout, so a hang is reported by name and not as the runner's generic timeout.
 */
export const UNENFORCED_HANG_MS = 4_000;

/** How long a killed hook gets to exit on SIGTERM before SIGKILL (launch.mjs forwards SIGTERM to its child). */
const KILL_GRACE_MS = 1_000;

/**
 * Whether a run ended BECAUSE of a signal the harness sent, read from how it ended, never from
 * the deadline timer having fired. There are two ways the hook's process ends by a signal:
 * - The process the harness spawned dies by it: `close` reports that signal (an unconfigured
 *   session, whose launcher runs the hook itself and has no handler; any SIGKILL; a SIGTERM
 *   that lands before the launcher has installed its forwarding).
 * - A configured session's launcher forwards SIGTERM to its child (launch.mjs). The child dies
 *   by it, and the launcher then exits 0 with a gap, exactly as it does for a hook that
 *   exited normally: its exit code and signal show nothing. The only observable is the line it
 *   writes, `the hook's process failed (signal SIGTERM)` (childOutcome's reason, which it
 *   also records as a gap), so that line is read here.
 * A hook that had already exited when the timer ran leaves neither: the signal reached a
 * process that was gone or a zombie, which is harmless.
 */
function endedBySignal(sent: ReadonlySet<string>, signal: string | null, stderr: string): boolean {
	if (signal !== null && sent.has(signal)) return true;
	for (const name of sent) {
		if (stderr.includes(`the hook's process failed (signal ${name})`)) return true;
	}
	return false;
}

/**
 * The host's default SessionEnd deadline, in ms from spawn. From Claude Code's hooks reference,
 * https://code.claude.com/docs/en/hooks, section "SessionEnd": "SessionEnd hooks have a default
 * timeout of 1.5 seconds. It applies when you exit, run `/clear`, or switch sessions with
 * interactive `/resume`." and "Timeouts set on plugin-provided hooks don't raise the budget."
 * Written from the documentation, not from the hook's own constant, so a drift in the hook's
 * default cannot move the deadline the hook is tested against.
 */
export const HOST_SESSION_END_DEFAULT_MS = 1_500;

/**
 * The deadline Claude Code enforces on a SessionEnd hook, from the env the hook runs with:
 * the value of `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` when it reads as one (digits only, the
 * same reading as the hook's, lib.mjs `sessionEndBudgetMs`), else the host's default
 * (`HOST_SESSION_END_DEFAULT_MS`) for a variable that is absent, empty or unreadable. Any other
 * hook has no deadline here. The documentation gives the default only for a variable that is not
 * set; it says nothing of an empty or unreadable value, and the harness assumes the host falls
 * back to its default there too, as the hook itself does.
 */
function hostDeadlineFor(script: string[], env: Record<string, string | undefined>) {
	const isSessionEnd =
		script.length === 2
			? script[1] === "session-end"
			: basename(script[0] ?? "") === "session-end.mjs";
	if (!isSessionEnd) return undefined;
	const raw = env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS ?? "";
	return /^[0-9]{1,9}$/.test(raw) ? Number(raw) : HOST_SESSION_END_DEFAULT_MS;
}

const HOOKS = join(import.meta.dirname, "..", "..", "hooks");
/** Every hook's entry point: `node launch.mjs <hook>`, as hooks.json runs it. */
export const LAUNCH = join(HOOKS, "launch.mjs");
/** The test-only preload that moves the passwd home (passwd-home.mjs). */
export const PASSWD_HOME_PRELOAD = join(import.meta.dirname, "passwd-home.mjs");

/** config.mjs's resolution, as a hook's first run makes it (session.mjs pins the result). */
const { resolveSettings } = (await import(pathToFileURL(join(HOOKS, "config.mjs")).href)) as {
	resolveSettings(args: {
		env: Record<string, string | undefined>;
		passwdHome: string | null;
		uid: number | null;
	}): { stateDir: string };
};

/**
 * The passwd home a run's hooks pin their sessions under, never the real one. It is
 * the test's own (TEST_PASSWD_HOME), else one named by the hash of UT_CC_STATE_DIR:
 * the hooks of one test share their pins (one state dir, one session), and the next
 * test starts clean. It's kept apart from the test's own directories, and given by its
 * real path, since a pin's directories may hold no symlink.
 */
export function passwdHomeFor(env: Record<string, string>): string {
	if (env.TEST_PASSWD_HOME !== undefined) return env.TEST_PASSWD_HOME;
	const state = env.UT_CC_STATE_DIR;
	if (state === undefined) return realpathSync(mkdtempSync(join(tmpdir(), "utcc-home-")));
	const home = join(
		tmpdir(),
		"utcc-homes",
		createHash("sha256").update(state).digest("hex").slice(0, 24),
	);
	mkdirSync(home, { recursive: true });
	return realpathSync(home);
}

/** The directory a run's sessions are pinned in (session.mjs), under its passwd home. */
export function pinsDir(env: Record<string, string>): string {
	return join(passwdHomeFor(env), ".local", "state", "usertrust", "sessions");
}

/**
 * Forget a run's pins, as a user deleting them by hand would: the next hook of each
 * session pins the settings then current. It's how a test changes a session's server,
 * key or state dir midway, which a pinned session otherwise never sees.
 */
export function forgetPins(env: Record<string, string>): void {
	rmSync(pinsDir(env), { recursive: true, force: true });
}

/**
 * Run a hook the way Claude Code does: spawn node on launch.mjs with the hook's name,
 * as hooks.json runs it, write the JSON payload to stdin, and collect stdout/stderr
 * and the exit code. `hookPath` names the hook by its module (`hooks/stop.mjs`).
 * Promisified execFile has no `input` option, hence spawn.
 * - The plugin's own `UT_*` variables are never inherited from the shell running the
 *   tests: a developer with `UT_CC_MODE=enforce` exported would otherwise flip every
 *   mode-dependent test. Each test passes the ones it means. Nor is
 *   `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`: one exported in the shell would set the
 *   budget and the host deadline of every SessionEnd run; only a test's own value counts.
 * - Every run gets the passwd-home preload (`passwdHomeFor`). `nodeArgs` go before
 *   launch.mjs's path (another test-only `--import` preload, say).
 * - `timeoutMs`, when given, kills a hook that runs longer (exit code 1): a test of a
 *   hook that must never hang reports the hang as a failure instead of hanging itself.
 * - `hooksDir`, when given, runs that directory's launch.mjs for the hook named by `hookPath`'s
 *   file name instead of the plugin's own: a test's copy of the hooks, in which one hook is a
 *   stand-in (a hook that stays running, for a path the real one is built never to take).
 * - `enforceHostDeadline: false` runs a SessionEnd hook without the kill at the host deadline, for a
 *   row whose subject is what the hook does once its own budget is gone, not whether node starts inside
 *   the deadline. A zero budget exists only for a configured deadline of 300 ms or less
 *   (`sessionEndBudgetMs` takes its 300 ms margin off), and enforcing that deadline kills the hook mid-work
 *   on a busy host. The run is never unbounded: one still running after `UNENFORCED_HANG_MS` (or the
 *   caller's `timeoutMs`, when it is shorter) is killed and the call rejects, so a hang is never silent.
 *   `hostDeadlineMs` is still reported and `killedAtHostDeadline` is false. Every other row keeps the
 *   kill, and the rows of "the host's deadline" below assert it.
 * - SessionEnd's host deadline is enforced as Claude Code enforces it: a session-end hook
 *   still running `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` ms after spawn is killed (SIGTERM,
 *   then SIGKILL), or the host's default of 1,500 ms when the run's env leaves the variable
 *   absent, empty or unreadable, and the result says so
 *   (`killedAtHostDeadline`, with the deadline in `hostDeadlineMs`), but only when the hook
 *   ended by that kill (`endedBySignal`): a hook that exited before a busy runner ran the
 *   deadline timer is not reported killed. The earlier of that and
 *   `timeoutMs` applies. A test of a SessionEnd exit passes the result through
 *   `assertNotKilledAtHostDeadline`, so a path a real host kills cannot pass on its records.
 */
export function runHook(
	hookPath: string,
	input: unknown,
	env: Record<string, string>,
	nodeArgs: string[] = [],
	{
		timeoutMs,
		hooksDir,
		enforceHostDeadline = true,
	}: { timeoutMs?: number; hooksDir?: string; enforceHostDeadline?: boolean } = {},
): Promise<HookRunResult> {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !name.startsWith("UT_") && name !== "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS",
		),
	);
	const script =
		hooksDir !== undefined
			? [join(hooksDir, "launch.mjs"), basename(hookPath, ".mjs")]
			: dirname(hookPath) === HOOKS && basename(hookPath) !== "launch.mjs"
				? [LAUNCH, basename(hookPath, ".mjs")]
				: [hookPath];
	const preload = nodeArgs.includes(PASSWD_HOME_PRELOAD) ? [] : ["--import", PASSWD_HOME_PRELOAD];
	const hostDeadlineMs = hostDeadlineFor(script, { ...inherited, ...env });
	// The earlier of the host's deadline and the caller's own: the host's is ours to enforce
	// only when it comes first, so a kill is attributed to the one that made it.
	const hostFirst =
		enforceHostDeadline &&
		hostDeadlineMs !== undefined &&
		(timeoutMs === undefined || hostDeadlineMs < timeoutMs);
	// An unenforced run is bounded by the caller's own timeout, else by the hang bound (reported, not silent).
	const hangBoundMs = enforceHostDeadline
		? undefined
		: Math.min(timeoutMs ?? Infinity, UNENFORCED_HANG_MS);
	const childEnv: Record<string, string | undefined> = {
		...inherited,
		// Never the developer's own Claude Code settings (peer-meter.mjs reads
		// `enabledPlugins` from them): a home and a project of the run's own.
		CLAUDE_CONFIG_DIR: join(passwdHomeFor(env), ".claude"),
		CLAUDE_PROJECT_DIR: join(passwdHomeFor(env), "project"),
		...env,
		TEST_PASSWD_HOME: passwdHomeFor(env),
	};
	// The state dir this hook's session resolves: never a live one (isolate-env.ts).
	assertTestStateDir(
		resolveSettings({
			env: childEnv,
			passwdHome: childEnv.TEST_PASSWD_HOME ?? null,
			uid: typeof process.getuid === "function" ? process.getuid() : null,
		}).stateDir,
		`the ${basename(hookPath, ".mjs")} hook`,
	);
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [...preload, ...nodeArgs, ...script], {
			env: childEnv,
			stdio: ["pipe", "pipe", "pipe"],
			// An unenforced run is ended by the hang timer alone (below): spawn's own `timeout` would fire at the same
			// bound and, a few ms either way, close the call before the timer could reject it. It leads its own
			// process group, so the hang kill reaches the launcher's child too, which a signal to the launcher alone does not.
			...(enforceHostDeadline ? {} : { detached: true }),
			...(timeoutMs === undefined || hostFirst || !enforceHostDeadline
				? {}
				: { timeout: timeoutMs }),
		});
		const sent = new Set<string>();
		let hardKill: NodeJS.Timeout | undefined;
		const hostKill = hostFirst
			? setTimeout(() => {
					sent.add("SIGTERM");
					child.kill("SIGTERM");
					hardKill = setTimeout(() => {
						sent.add("SIGKILL");
						child.kill("SIGKILL");
					}, KILL_GRACE_MS);
				}, hostDeadlineMs)
			: undefined;
		let hang: NodeJS.Timeout | undefined;
		if (hangBoundMs !== undefined) {
			const bound = hangBoundMs;
			// timing: a 4 s bound (or the caller's shorter timeoutMs), reached only by a hang; the hook's whole run took 70-347 ms in the rows (idle and heavily loaded host), and a missed bound fails the call, never passes it
			hang = setTimeout(() => {
				// The whole group: the launcher cannot forward SIGKILL to its child.
				try {
					process.kill(-(child.pid as number), "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
				reject(
					Object.assign(
						new Error(
							`the hook was still running ${bound} ms after spawn with its host deadline not enforced: a hang, not an exit to assert on`,
						),
						{ pid: child.pid },
					),
				);
			}, bound);
		}
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf-8");
		child.stderr.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code, signal) => {
			clearTimeout(hostKill);
			clearTimeout(hardKill);
			clearTimeout(hang);
			resolve({
				code: code ?? 1,
				stdout,
				stderr,
				pid: child.pid,
				hostDeadlineMs,
				killedAtHostDeadline: endedBySignal(sent, signal, stderr),
			});
		});
		child.stdin.write(JSON.stringify(input));
		child.stdin.end();
	});
}
