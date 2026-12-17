import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Boot-aware staleness. A lock records the kernel's boot id and the writer's PID namespace where
 * they can be read. Another process's lock is reclaimed on boot grounds ONLY when both boot ids
 * are known and differ EXACTLY; an unknown boot id on either side never reads as stale (fail toward
 * live), and the PID judgement decides as before. A lock from another PID namespace is HELD: this
 * process's `kill(pid, 0)` cannot see that namespace's processes.
 *
 * `node:fs` is mocked so both identities can be chosen on any platform: the read of
 * `/proc/sys/kernel/random/boot_id` and of the `/proc/self/ns/pid` link answer what a test says
 * (a value, or a thrown error), and are counted. Everything else passes through. The module caches
 * an identity once read, so every test imports a FRESH copy of it.
 *
 * macOS has no `/proc`: its boot identity is `kern.bootsessionuuid`, read through one `sysctl` call.
 * `node:child_process` is mocked the same way, so that call answers what a test says on any host (by
 * default it FAILS, so the cases above mean the same on a Mac as on Linux) and is counted; the
 * platform is set per test where the macOS path is the one under test.
 */
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";
const PID_NS_PATH = "/proc/self/ns/pid";
type Answer = { value: string } | { error: string };
const proc = vi.hoisted(() => ({
	bootId: { value: "" } as { value: string } | { error: string },
	pidNs: { value: "" } as { value: string } | { error: string },
	bootIdReads: 0,
	pidNsReads: 0,
	sysctl: { error: "ENOENT" } as { value: string } | { error: string },
	sysctlCalls: [] as Array<{ file: string; args: readonly string[]; options: unknown }>,
}));
const REAL_PLATFORM = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
}
vi.mock("node:child_process", async (importOriginal) => {
	const cp = await importOriginal<typeof import("node:child_process")>();
	const execFileSync = ((file: string, args: readonly string[], options: unknown) => {
		if (file !== "/usr/sbin/sysctl") {
			return (cp.execFileSync as (...a: unknown[]) => unknown)(file, args, options);
		}
		proc.sysctlCalls.push({ file, args, options });
		const a = proc.sysctl;
		if ("error" in a) {
			throw Object.assign(new Error(`${a.error}: injected, '${file}'`), { code: a.error });
		}
		return a.value;
	}) as typeof cp.execFileSync;
	return { ...cp, execFileSync, default: { ...cp, execFileSync } };
});
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const answer = (a: Answer, path: string): string => {
		if ("error" in a) {
			throw Object.assign(new Error(`${a.error}: injected, '${path}'`), { code: a.error });
		}
		return a.value;
	};
	const readFileSync = ((p: unknown, o?: unknown) => {
		if (p === BOOT_ID_PATH) {
			proc.bootIdReads++;
			return answer(proc.bootId, BOOT_ID_PATH);
		}
		return (fs.readFileSync as (p: unknown, o?: unknown) => unknown)(p, o);
	}) as typeof fs.readFileSync;
	const readlinkSync = ((p: unknown, o?: unknown) => {
		if (p === PID_NS_PATH) {
			proc.pidNsReads++;
			return answer(proc.pidNs, PID_NS_PATH);
		}
		return (fs.readlinkSync as (p: unknown, o?: unknown) => unknown)(p, o);
	}) as typeof fs.readlinkSync;
	const wrapped = { readFileSync, readlinkSync };
	return { ...fs, ...wrapped, default: { ...fs, ...wrapped } };
});

const THIS_BOOT = "1a1a1a1a-2b2b-4c3c-8d4d-5e5e5e5e5e5e";
const OTHER_BOOT = "99999999-8888-4777-8666-555555555555";
const THIS_NS = "pid:[4026531836]";
const OTHER_NS = "pid:[4026532999]";
/** A PID no process has (above every pid_max): `kill(pid, 0)` answers ESRCH. */
const DEAD_PID = 999999999;

type Chain = typeof import("../../src/audit/chain.js");
/** A fresh copy of the module: its identity caches start empty. */
async function freshChain(): Promise<Chain> {
	vi.resetModules();
	return import("../../src/audit/chain.js");
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
	proc.bootId = { value: `${THIS_BOOT}\n` };
	proc.pidNs = { value: THIS_NS };
	proc.bootIdReads = 0;
	proc.pidNsReads = 0;
	proc.sysctl = { error: "ENOENT" };
	proc.sysctlCalls = [];
	setPlatform(REAL_PLATFORM);
});
proc.bootId = { value: `${THIS_BOOT}\n` };
proc.pidNs = { value: THIS_NS };

function vault(): string {
	const dir = mkdtempSync(join(tmpdir(), "trust-audit-boot-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, ".usertrust", "audit"), { recursive: true });
	return dir;
}
const lockOf = (v: string) => join(v, ".usertrust", "audit", ".audit-writer.lock");
const readLock = (v: string) =>
	JSON.parse(readFileSync(lockOf(v), "utf-8")) as Record<string, unknown>;
function plantLock(v: string, claim: Record<string, unknown>): string {
	const bytes = JSON.stringify({
		writerId: "planted",
		startedAt: "2020-01-01T00:00:00Z",
		...claim,
	});
	writeFileSync(lockOf(v), bytes);
	return bytes;
}

/** Take the vault's lock with a fresh module; the writer, or the error it threw. */
function acquire(chain: Chain, v: string): { taken: boolean; err?: unknown } {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const w = chain.createAuditWriter(v, { lockAtCreate: true });
		cleanups.unshift(() => w.release());
		return { taken: true };
	} catch (err) {
		return { taken: false, err };
	} finally {
		warn.mockRestore();
	}
}

function expectHeld(chain: Chain, v: string, bytes: string): void {
	const { taken, err } = acquire(chain, v);
	expect(taken, "the lock is held").toBe(false);
	expect(err).toBeInstanceOf(chain.AuditWriterLockHeldError);
	expect(readFileSync(lockOf(v), "utf-8"), "the held lock is untouched").toBe(bytes);
}

function expectReclaimed(chain: Chain, v: string): void {
	const { taken, err } = acquire(chain, v);
	expect(err).toBeUndefined();
	expect(taken).toBe(true);
	expect(readLock(v).pid).toBe(process.pid);
	expect(readLock(v).writerId).not.toBe("planted");
}

describe("the lock records this boot and this PID namespace", () => {
	it("carries the boot id and the namespace when they can be read", async () => {
		const chain = await freshChain();
		const v = vault();
		expect(acquire(chain, v).taken).toBe(true);
		expect(readLock(v)).toMatchObject({ pid: process.pid, bootId: THIS_BOOT, pidNs: THIS_NS });
	});

	it("omits each one that cannot be read (or is not of its form) — never records a guess", async () => {
		proc.bootId = { error: "ENOENT" };
		proc.pidNs = { value: "not a namespace" };
		const chain = await freshChain();
		const v = vault();
		expect(acquire(chain, v).taken).toBe(true);
		expect(readLock(v)).not.toHaveProperty("bootId");
		expect(readLock(v)).not.toHaveProperty("pidNs");
	});
});

describe("boot-aware staleness: reclaimed on boot grounds ONLY on an exact mismatch of two known boot ids", () => {
	it("P1: a lock from ANOTHER boot whose PID is now carried by a live, unrelated process is reclaimed — not held forever", async () => {
		const chain = await freshChain();
		const v = vault();
		plantLock(v, { pid: process.ppid, bootId: OTHER_BOOT, pidNs: THIS_NS });
		expectReclaimed(chain, v);
		expect(readLock(v).bootId).toBe(THIS_BOOT);
	});

	it("…and a lock that names no namespace, as before namespaces were recorded", async () => {
		const chain = await freshChain();
		const v = vault();
		plantLock(v, { pid: process.ppid, bootId: OTHER_BOOT });
		expectReclaimed(chain, v);
	});

	it("the SAME boot id with a live PID is held", async () => {
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: THIS_BOOT, pidNs: THIS_NS });
		expectHeld(chain, v, bytes);
	});

	it.each([
		[
			"this process cannot read its boot id (ENOENT: not Linux, no /proc)",
			{ error: "ENOENT" },
			OTHER_BOOT,
		],
		["this process's boot id read fails (EIO)", { error: "EIO" }, OTHER_BOOT],
		["this process's boot id is not of its form", { value: "garbage\n" }, OTHER_BOOT],
		["the lock has no boot id", { value: THIS_BOOT }, undefined],
		["the lock's boot id is not of its form", { value: THIS_BOOT }, "not-a-boot-id"],
		[
			"the lock's boot id differs only in letter case",
			{ value: THIS_BOOT },
			THIS_BOOT.toUpperCase(),
		],
	] as const)(
		"UNKNOWN on one side — %s — is never stale: a live PID holds",
		async (_name, ours, theirs) => {
			proc.bootId = ours;
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, {
				pid: process.ppid,
				...(theirs === undefined ? {} : { bootId: theirs }),
				pidNs: THIS_NS,
			});
			expectHeld(chain, v, bytes);
		},
	);

	it("a FAILED boot-id read is neither stale nor cached: the next acquire reads again, and then reclaims", async () => {
		proc.bootId = { error: "EIO" };
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: OTHER_BOOT, pidNs: THIS_NS });
		expectHeld(chain, v, bytes);
		const readsWhileFailing = proc.bootIdReads;
		expect(readsWhileFailing, "control: the read was attempted").toBeGreaterThan(0);

		proc.bootId = { value: `${THIS_BOOT}\n` };
		expectReclaimed(chain, v);
		expect(proc.bootIdReads, "read again — the failure was not cached").toBeGreaterThan(
			readsWhileFailing,
		);
	});

	it("a SUCCESSFUL boot-id read is cached: a later failing read changes nothing", async () => {
		const chain = await freshChain();
		const first = vault();
		expect(acquire(chain, first).taken).toBe(true);
		const reads = proc.bootIdReads;
		expect(reads, "control: read once").toBe(1);

		proc.bootId = { error: "EIO" };
		const v = vault();
		plantLock(v, { pid: process.ppid, bootId: OTHER_BOOT, pidNs: THIS_NS });
		expectReclaimed(chain, v);
		expect(proc.bootIdReads).toBe(reads);
	});

	it.each([
		["a live PID holds", process.ppid, false],
		["a dead PID is reclaimed", DEAD_PID, true],
	] as const)(
		"an OLD-FORMAT lock (no boot id, no namespace) is judged as before: %s",
		async (_name, pid, reclaimed) => {
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, { pid });
			if (reclaimed) expectReclaimed(chain, v);
			else expectHeld(chain, v, bytes);
		},
	);
});

describe("PID namespaces: a lock from another namespace is HELD — this process cannot probe it", () => {
	it("P1: THIS process's PID number in ANOTHER namespace (a sibling container's PID 1) is held — never reclaimed as a crashed same-PID writer", async () => {
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.pid, bootId: THIS_BOOT, pidNs: OTHER_NS });
		expectHeld(chain, v, bytes);
	});

	it("P1: a PID that is dead HERE but in another namespace is held — the probe looked in the wrong namespace", async () => {
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: DEAD_PID, bootId: THIS_BOOT, pidNs: OTHER_NS });
		expectHeld(chain, v, bytes);
	});

	it.each([
		["this process's own PID", process.pid],
		["a live PID", process.ppid],
		["a dead PID", DEAD_PID],
	] as const)(
		"P2: a DIFFERENT boot id does not reclaim a lock from another namespace — %s is held (systemd-nspawn gives a container a private boot id on the host's kernel: a live writer beside this one would read as a previous boot's)",
		async (_name, pid) => {
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, { pid, bootId: OTHER_BOOT, pidNs: OTHER_NS });
			expectHeld(chain, v, bytes);
		},
	);

	it("…nor from a namespace that cannot be compared", async () => {
		proc.pidNs = { error: "ENOENT" };
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: OTHER_BOOT, pidNs: OTHER_NS });
		expectHeld(chain, v, bytes);
	});

	it.each([
		["this process cannot read its own namespace", { error: "ENOENT" }, OTHER_NS],
		["the lock's namespace is not of its form", { value: THIS_NS }, "garbage"],
	] as const)(
		"a namespace that cannot be compared — %s — is held, dead PID or not (fail toward live)",
		async (_name, ours, theirs) => {
			proc.pidNs = ours;
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, { pid: DEAD_PID, bootId: THIS_BOOT, pidNs: theirs });
			expectHeld(chain, v, bytes);
		},
	);

	it.each([
		["the same PID (a crashed earlier instance) is reclaimed", process.pid, true],
		["a dead PID is reclaimed", DEAD_PID, true],
		["a live PID is held", process.ppid, false],
	] as const)(
		"the SAME namespace is judged by PID as before: %s",
		async (_name, pid, reclaimed) => {
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, { pid, bootId: THIS_BOOT, pidNs: THIS_NS });
			if (reclaimed) expectReclaimed(chain, v);
			else expectHeld(chain, v, bytes);
		},
	);

	it("a lock that names no namespace is judged by PID as before, wherever it is read", async () => {
		const chain = await freshChain();
		const v = vault();
		plantLock(v, { pid: process.pid, bootId: THIS_BOOT });
		expectReclaimed(chain, v);
		expect(existsSync(lockOf(v))).toBe(true);
	});
});

describe("a lock file's fields never reach a message raw — a pid is printed only as a valid number", () => {
	const char = (code: number) => String.fromCharCode(code);
	/** A `pid` carrying an SGR (ESC) and C1's 8-bit CSI, as a lock from an untrusted snapshot could. */
	const HOSTILE = `1${char(0x1b)}[31m${char(0x9b)}2J`;
	const VALID = 4242;
	const controlsIn = (text: string) =>
		[...text].filter((ch) => {
			const code = ch.codePointAt(0) ?? 0;
			return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
		});
	type Path = "foreign" | "uncomparable" | "reboot" | "alive" | "eperm";
	/** What each path's message says, so a row proves it reached that message. */
	const marker: Record<Path, string> = {
		foreign: "in another PID namespace",
		uncomparable: "cannot compare with its own",
		reboot: "written before this boot",
		alive: "Only one process may write",
		eperm: "Only one process may write",
	};

	/** The message the acquire produces for a lock with this `pid` on this path. */
	async function messageFor(path: Path, pid: unknown): Promise<string> {
		if (path === "uncomparable") proc.pidNs = { error: "ENOENT" };
		const chain = await freshChain();
		const v = vault();
		plantLock(v, {
			pid,
			bootId: path === "reboot" ? OTHER_BOOT : THIS_BOOT,
			pidNs: path === "foreign" || path === "uncomparable" ? OTHER_NS : THIS_NS,
		});
		const realKill = process.kill.bind(process);
		const kill = vi.spyOn(process, "kill").mockImplementation(((
			target: number,
			signal?: string | number,
		) => {
			if (target !== pid) return realKill(target, signal);
			if (path === "eperm") throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
			return true; // alive
		}) as typeof process.kill);
		const warned: string[] = [];
		const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			warned.push(args.map(String).join(" "));
		});
		try {
			const w = chain.createAuditWriter(v, { lockAtCreate: true });
			cleanups.unshift(() => w.release());
			return warned.join("\n");
		} catch (err) {
			return (err as Error).message;
		} finally {
			kill.mockRestore();
			warn.mockRestore();
		}
	}

	const paths: Path[] = ["foreign", "uncomparable", "reboot", "alive", "eperm"];
	it.each(
		paths.flatMap((path) =>
			[
				["a string with terminal controls", HOSTILE],
				["a non-integer", 1.5],
				["a negative", -3],
			].map(([what, pid]) => [path, what, pid] as const),
		),
	)(
		"%s: a pid that is %s is printed as <invalid>, and nothing of it reaches the message",
		async (path, _what, pid) => {
			const message = await messageFor(path, pid);
			expect(message, "control: the message is this path's").toContain(marker[path]);
			expect(message).toContain("PID <invalid>");
			expect(controlsIn(message)).toEqual([]);
		},
	);

	it.each(paths)("%s: a valid pid is printed as itself", async (path) => {
		const message = await messageFor(path, VALID);
		expect(message, "control: the message is this path's").toContain(marker[path]);
		expect(message).toContain(`PID ${VALID}`);
		expect(controlsIn(message)).toEqual([]);
	});
});

/**
 * macOS: no `/proc`, no PID namespace, and a boot identity that only `sysctl kern.bootsessionuuid`
 * has. Before it was read, a lock left by a dead writer whose PID a live, unrelated process now
 * carried after an unclean reboot was HELD for ever: the PID probe says "alive", and nothing else
 * could say it was written before this boot.
 */
describe("macOS: kern.bootsessionuuid is the boot id", () => {
	const SESSION_A = "7C4E91A2-3B58-4D06-9F1A-2E6B8D0C5A37"; // as sysctl prints it: upper-case
	const SESSION_A_LOWER = SESSION_A.toLowerCase();
	const SESSION_B = "0F1E2D3C-4B5A-4978-8695-A4B3C2D1E0F9";
	const SESSION_B_LOWER = SESSION_B.toLowerCase();

	/** A Mac: `/proc` and the namespace link do not exist, and `sysctl` answers `answer`. */
	function onMac(answer: Answer): void {
		setPlatform("darwin");
		proc.bootId = { error: "ENOENT" };
		proc.pidNs = { error: "ENOENT" };
		proc.sysctl = answer;
	}

	it("records the boot session, lower-cased, and asks sysctl once, by absolute path, with no shell", async () => {
		onMac({ value: `${SESSION_A}\n` });
		const chain = await freshChain();
		const v = vault();
		expect(acquire(chain, v).taken).toBe(true);
		expect(readLock(v).bootId).toBe(SESSION_A_LOWER);
		expect(proc.sysctlCalls).toHaveLength(1);
		const [call] = proc.sysctlCalls;
		expect(call?.file).toBe("/usr/sbin/sysctl");
		expect(call?.args).toEqual(["-n", "kern.bootsessionuuid"]);
		// timing: asserts the 1 s cap on the one sysctl call; nothing here waits, sysctl is mocked, so there is no headroom to measure
		expect(call?.options).toMatchObject({ timeout: 1000, env: {} });
		expect(call?.options).not.toHaveProperty("shell");
	});

	it("REBOOT: a lock the previous boot's writer wrote, whose PID a live process now carries, is reclaimed", async () => {
		// Boot A: a real writer writes its lock. The machine then reboots without the writer releasing
		// it, and an unrelated live process (this test's parent) comes to carry its PID.
		onMac({ value: SESSION_A });
		const v = vault();
		const before = await freshChain();
		const writer = before.createAuditWriter(v, { lockAtCreate: true });
		const written = readLock(v);
		expect(written.bootId).toBe(SESSION_A_LOWER);
		writer.release();
		writeFileSync(lockOf(v), JSON.stringify({ ...written, pid: process.ppid }));

		// Boot B: the same code, a new process (a fresh module), the kernel's new boot session.
		proc.sysctl = { value: SESSION_B };
		const after = await freshChain();
		expectReclaimed(after, v);
		expect(readLock(v).bootId).toBe(SESSION_B_LOWER);
	});

	it("the SAME boot session with a live PID is held: a live writer's lock is never taken", async () => {
		onMac({ value: SESSION_A });
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: SESSION_A_LOWER });
		expectHeld(chain, v, bytes);
	});

	it.each([
		["sysctl fails (ENOENT)", { error: "ENOENT" }],
		["sysctl times out (ETIMEDOUT)", { error: "ETIMEDOUT" }],
		["sysctl answers nothing", { value: "" }],
		["sysctl answers something that is not a UUID", { value: "garbage\n" }],
		["sysctl answers a UUID with extra text", { value: `${SESSION_A} extra\n` }],
	] as Array<[string, Answer]>)(
		"%s: the boot is unknown, so the lock is HELD (fail toward live) and none is recorded",
		async (_what, answer) => {
			onMac(answer);
			const chain = await freshChain();
			const v = vault();
			const bytes = plantLock(v, { pid: process.ppid, bootId: SESSION_B_LOWER });
			expectHeld(chain, v, bytes);
			const fresh = vault();
			expect(acquire(chain, fresh).taken).toBe(true);
			expect(readLock(fresh)).not.toHaveProperty("bootId");
		},
	);

	it("a lock with no boot id (an older version's) and a live PID is still held", async () => {
		onMac({ value: SESSION_A });
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid });
		expectHeld(chain, v, bytes);
	});

	it("a lock whose boot id is not a UUID is held, not read as another boot", async () => {
		onMac({ value: SESSION_A });
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: "not-a-boot-id" });
		expectHeld(chain, v, bytes);
	});

	it("a FAILED sysctl is neither stale nor cached: a later success is used, and then it reclaims", async () => {
		onMac({ error: "EIO" });
		const chain = await freshChain();
		const v = vault();
		const bytes = plantLock(v, { pid: process.ppid, bootId: SESSION_B_LOWER });
		expectHeld(chain, v, bytes);
		const callsWhileFailing = proc.sysctlCalls.length;
		expect(callsWhileFailing).toBeGreaterThan(0);
		proc.sysctl = { value: SESSION_A };
		expectReclaimed(chain, v);
		expect(proc.sysctlCalls.length, "asked again — the failure was not cached").toBeGreaterThan(
			callsWhileFailing,
		);
	});

	it.each([
		["an empty vault", undefined],
		["a lock with no boot id whose PID is dead", { pid: DEAD_PID }],
		["a lock with a boot id whose PID is dead", { pid: DEAD_PID, bootId: SESSION_B_LOWER }],
	] as Array<[string, Record<string, unknown> | undefined]>)(
		"a failing sysctl is asked ONCE per acquisition, not once per use of the boot id: %s",
		async (_what, planted) => {
			onMac({ error: "EIO" });
			const chain = await freshChain();
			const v = vault();
			if (planted !== undefined) plantLock(v, planted);
			expect(acquire(chain, v).taken).toBe(true);
			expect(proc.sysctlCalls, "one call for the whole acquisition").toHaveLength(1);
			// ...and the NEXT acquisition asks again: the failure is held for one acquisition only.
			const other = vault();
			expect(acquire(chain, other).taken).toBe(true);
			expect(proc.sysctlCalls).toHaveLength(2);
		},
	);

	it("a SUCCESSFUL read is cached: this process does not ask sysctl again", async () => {
		onMac({ value: SESSION_A });
		const chain = await freshChain();
		const first = vault();
		expect(acquire(chain, first).taken).toBe(true);
		const calls = proc.sysctlCalls.length;
		proc.sysctl = { error: "EIO" };
		const second = vault();
		plantLock(second, { pid: process.ppid, bootId: SESSION_B_LOWER });
		expectReclaimed(chain, second);
		expect(proc.sysctlCalls).toHaveLength(calls);
	});

	it.each(["linux", "win32"] as NodeJS.Platform[])(
		"on %s sysctl is never spawned, and no boot id is guessed when /proc has none",
		async (platform) => {
			setPlatform(platform);
			proc.bootId = { error: "ENOENT" };
			proc.sysctl = { value: SESSION_A };
			const chain = await freshChain();
			const v = vault();
			expect(acquire(chain, v).taken).toBe(true);
			expect(proc.sysctlCalls).toHaveLength(0);
			expect(readLock(v)).not.toHaveProperty("bootId");
		},
	);

	it("on Linux /proc decides, and sysctl is not asked even when it would answer", async () => {
		setPlatform("linux");
		proc.sysctl = { value: SESSION_B };
		const chain = await freshChain();
		const v = vault();
		expect(acquire(chain, v).taken).toBe(true);
		expect(readLock(v).bootId).toBe(THIS_BOOT);
		expect(proc.sysctlCalls).toHaveLength(0);
	});
});
