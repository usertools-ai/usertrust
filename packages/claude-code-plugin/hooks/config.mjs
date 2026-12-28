// The plugin's settings, and the ONE place the hooks read the environment.
//
// WHERE SETTINGS COME FROM, first match wins (`configSource`):
// 1. UT_CC_CONFIG is in the environment, even empty: the one file it names.
// 2. Else the CONVENTIONAL file, <passwd home>/.config/usertrust/claude-code.json, when
//    anything is at that path (only "no such file" means none): that file.
// 3. Else UNCONFIGURED: every setting comes from its UT_* variable, as it always has.
// A session that starts with (1) or (2) is CONFIGURED: every setting comes from that
// one file, and no UT_* variable is read. When one is set anyway, SessionStart says
// which source won and names the variables it ignored (`ignoredVariablesNote`), never
// their values. A conventional file that fails its checks is refused, exactly as a
// named one is: the session never falls back to the UT_* variables, because a broken
// file the user wrote is a fault to show, not one to route around. The file is accepted
// only inside <passwd home>/.config/usertrust/ (the home the passwd database gives
// the user, never $HOME: that is environment too), only as a regular file the user
// owns with no group or other permission bits, and only when it holds every
// required field. Anything else, an empty UT_CC_CONFIG included, runs the plugin
// watch-only and KEY-LESS: no request is sent at all, every tool call is recorded
// as a gap with a fixed reason, and the session-start line says why. A configured
// session never falls back to the environment and never enforces on a refused file.
//
// Why: a project's settings can set environment variables for every hook. One quiet
// line (UT_SERVER_URL, UT_CC_MODE, UT_CC_STATE_DIR, ...) would otherwise send the
// tenant key elsewhere, switch the mode, turn content back on or move the state dir.
// A configured session ignores them all. What this does NOT stop is CODE from a
// project's settings: a hook, or a variable that loads code (NODE_OPTIONS, PATH).
// That code runs in the hook's own process and can read this file too. Only not
// starting a session in a checkout you have not reviewed stops it.
//
// Nor does the environment reach the process that sends a configured session's
// requests: launch.mjs sends them from a CHILD it starts with no node options and an
// environment of one Claude Code timeout variable, so a proxy, CA, OpenSSL or resolver
// variable, or one nobody has named yet, never applies to them. And a session's
// settings are resolved ONCE, at its first hook, and pinned for its life
// (session.mjs): an edit to the file or the environment applies to new sessions.
//
// Nothing read from the file is ever written where it could be seen: a refusal is
// one of the fixed reasons below, naming only our own field names. (A JSON parse
// error quotes the input, and an OS error can carry a path, so neither is passed on.)
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, sep } from "node:path";

const REAL_FS = { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync };

/** The variable that names the config file; its presence alone makes a session configured. */
const CONFIG_VARIABLE = "UT_CC_CONFIG";

/** Each setting's variable in an unconfigured session; the key is its field in the config file. */
const VARIABLES = {
	url: "UT_SERVER_URL",
	key: "UT_SERVER_KEY",
	mode: "UT_CC_MODE",
	failOpen: "UT_FAIL_OPEN",
	stateDir: "UT_CC_STATE_DIR",
	usage: "UT_CC_USAGE",
	sendContent: "UT_CC_SEND_CONTENT",
	unit: "UT_CC_UNIT",
	role: "UT_CC_ROLE",
	holdGraceMs: "UT_CC_HOLD_GRACE_MS",
	jobTypeInstruction: "UT_CC_JOB_TYPE_INSTRUCTION",
};

/**
 * Variables Claude Code itself defines, which a hook may read in either kind of
 * session: none of them is a setting of this plugin.
 */
const HOST_VARIABLES = ["CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS", "BASH_DEFAULT_TIMEOUT_MS"];

export const DEFAULT_URL = "http://127.0.0.1:4519";

/**
 * The model a hold names is never a setting: it is the session's own (transcript.mjs
 * `holdModelFor`). A configured one priced an Opus session's holds at a cheaper model's rate.
 * These are where it used to be set; one still set is ignored, and SessionStart says so.
 */
const MODEL_VARIABLE = "UT_CC_MODEL";
const MODEL_FIELD = "model";

/**
 * How much longer than a Bash call's own timeout its hold is asked to live (`holdGraceMs`): the
 * call's PreToolUse comes before it starts and its PostToolUse after it ends (lib.mjs `holdTtlFor`).
 */
export const DEFAULT_HOLD_GRACE_MS = 60_000;
/** The longest `holdGraceMs` accepted: an hour. */
const MAX_HOLD_GRACE_MS = 3_600_000;

/** A `holdGraceMs`: a whole number of ms, from 0 to `MAX_HOLD_GRACE_MS`. */
export const isHoldGrace = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_HOLD_GRACE_MS;

/** `UT_CC_HOLD_GRACE_MS`, as a `holdGraceMs`: digits only, else the default. */
function graceFromVariable(raw) {
	const value = /^[0-9]{1,9}$/.test(raw ?? "") ? Number(raw) : Number.NaN;
	return isHoldGrace(value) ? value : DEFAULT_HOLD_GRACE_MS;
}

/** Where a config file must be, under the passwd home. */
const ANCHOR = [".config", "usertrust"];

/** The conventional config file's name, in the anchor: read when UT_CC_CONFIG is unset. */
const CONVENTIONAL = "claude-code.json";

/** The conventional config file under a passwd home, or null without one. */
export function conventionalPath(home) {
	return home === null || home === undefined ? null : join(home, ...ANCHOR, CONVENTIONAL);
}

/** How the user-facing lines name the conventional file. */
export const CONVENTIONAL_NAME = `~/${ANCHOR.join("/")}/${CONVENTIONAL}`;

/**
 * Where an environment's settings come from: "variable" (UT_CC_CONFIG is in it, even
 * empty), "conventional" (it is not, and something is at `conventionalPath`), or
 * "environment" (neither: the UT_* variables). Only ENOENT or ENOTDIR, which say no such
 * file, mean the conventional file is absent: any other answer (a dangling link, no
 * permission, an I/O error) makes it the source, so its read refuses the session loudly,
 * and a broken file is never taken for none.
 */
export function configSource({ env, passwdHome, fs = REAL_FS }) {
	if (Object.hasOwn(env, CONFIG_VARIABLE)) return "variable";
	const path = conventionalPath(passwdHome);
	if (path === null) return "environment";
	try {
		fs.lstatSync(path);
		return "conventional";
	} catch (err) {
		return err?.code === "ENOENT" || err?.code === "ENOTDIR" ? "environment" : "conventional";
	}
}

/**
 * The UT_* setting variables an environment sets (`VARIABLES`), by name: what a
 * configured session ignores. The model's old variable has its own note.
 */
export function setVariables(env) {
	return Object.values(VARIABLES).filter((name) => Object.hasOwn(env, name));
}

/**
 * Whether NOTHING of a usertrust server is configured: no config file, and no `UT_*` variable of
 * any name. Such a session has no server to talk to, so launch.mjs runs none of the server hooks.
 */
export function nothingConfigured(env, passwdHome) {
	return (
		configSource({ env, passwdHome }) === "environment" &&
		!Object.keys(env).some((name) => name.startsWith("UT_"))
	);
}

/**
 * The daily limit's two options (plugin.json `userConfig`), which Claude Code gives a hook as
 * variables. `limit` is in usertokens ($0.0001), rounded to the cent, and 0 for no limit: empty, 0,
 * or `malformed` (not a plain amount, or more than nothing and still under half a cent).
 */
export function limitOptions(env = process.env) {
	const raw = (env.CLAUDE_PLUGIN_OPTION_DAILY_LIMIT ?? "").trim();
	const dollars = /^\d{1,9}(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
	const cents = Math.round(dollars * 100);
	const malformed = raw !== "" && (Number.isNaN(cents) || (cents === 0 && dollars > 0));
	return {
		limit: raw === "" || malformed ? 0 : cents * 100,
		malformed,
		showCost: (env.CLAUDE_PLUGIN_OPTION_SHOW_COST ?? "").trim().toLowerCase() !== "false",
	};
}

/** The largest config file read. */
const MAX_CONFIG_BYTES = 64 * 1024;

/** A key: visible ASCII, so it can break neither a header nor a log line. */
const VISIBLE = /^[\x21-\x7e]{1,1024}$/;

/** The default state dir, under a given home. */
const defaultStateDir = (home) => join(home, ".claude", "usertrust-cc");

/** An unconfigured session's settings: every one from its variable, as before config files. */
function fromEnvironment(env) {
	const rawMode = (env.UT_CC_MODE ?? "").trim();
	return {
		configured: false,
		refused: null,
		url: env.UT_SERVER_URL ?? DEFAULT_URL,
		key: env.UT_SERVER_KEY ?? "",
		mode: rawMode.toLowerCase() === "enforce" ? "enforce" : "watch",
		unrecognizedMode:
			rawMode === "" || ["watch", "enforce"].includes(rawMode.toLowerCase()) ? undefined : rawMode,
		failOpen: env.UT_FAIL_OPEN === "1",
		stateDir:
			env.UT_CC_STATE_DIR ??
			join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "usertrust-cc"),
		usage: env.UT_CC_USAGE === "estimate" ? "estimate" : "transcript",
		ignoredModel: Object.hasOwn(env, MODEL_VARIABLE),
		sendContent: env.UT_CC_SEND_CONTENT !== "0",
		unit: env.UT_CC_UNIT,
		role: env.UT_CC_ROLE,
		holdGraceMs: graceFromVariable(env.UT_CC_HOLD_GRACE_MS),
		// Opt-in: only the exact spelling `1` (job-log.mjs `JOB_TYPE_INSTRUCTION`).
		jobTypeInstruction: env.UT_CC_JOB_TYPE_INSTRUCTION === "1",
	};
}

/**
 * A session that sends nothing: a configured one whose file was refused, or one whose
 * pin or launch was (session.mjs, launch.mjs). Key-less, with no server to send to
 * (`url: null`: lib.mjs `serverRequest` refuses before any request).
 * - Watch-only when its mode is unknown, as a refused file's is. When the session's
 *   mode is known (`mode`, `failOpen`: its pin, its environment, a readable file), that
 *   mode still decides the outcome: an enforce PreToolUse fails closed, as on any
 *   outage, unless failOpen.
 * - Its gap records go to `stateDir` when the session's own is known (from its pin),
 *   else to the default state dir under the passwd home, so they still land somewhere
 *   the user owns. Without a passwd home, under `homedir()`.
 */
export function refusedSettings(
	reason,
	passwdHome,
	{ configured = true, stateDir, mode = "watch", failOpen = false } = {},
) {
	return {
		configured,
		refused: reason,
		url: null,
		key: "",
		mode,
		unrecognizedMode: undefined,
		failOpen,
		stateDir: stateDir ?? defaultStateDir(passwdHome ?? homedir()),
		usage: "transcript",
		ignoredModel: false,
		sendContent: false,
		unit: undefined,
		role: undefined,
		holdGraceMs: DEFAULT_HOLD_GRACE_MS,
		jobTypeInstruction: false,
	};
}

const missing = (field) => `config: field "${field}" missing`;
const invalid = (field) => `config: field "${field}" invalid`;

/**
 * An http or https url with no credentials in it: a fetch refuses a url that holds
 * a user or password, with an error that quotes the whole url, and that error
 * would reach stderr and the gap records.
 */
function isHttpUrl(value) {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			url.username === "" &&
			url.password === ""
		);
	} catch {
		return false;
	}
}

/**
 * A config file's text, checked field by field: the settings, or the fixed reason
 * it is refused. Required: `url` (http or https), `key`, `mode` (`watch` or
 * `enforce`) and an absolute `stateDir`. Optional: `failOpen` and `sendContent`
 * (booleans), `usage` (`transcript` or `estimate`), `unit` and `role` (strings), and
 * `holdGraceMs` (ms, 0 to an hour), and `jobTypeInstruction` (boolean, default false: whether
 * SessionStart asks the agent to type its jobs). Fields it does not know are ignored, `model` among them
 * (`MODEL_FIELD`), which only makes SessionStart say it is ignored.
 */
export function parseConfig(text) {
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		return "config: not valid JSON";
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return "config: not valid JSON";
	}
	const field = (name) => (Object.hasOwn(value, name) ? value[name] : undefined);
	const { url, key, mode, stateDir } = {
		url: field("url"),
		key: field("key"),
		mode: field("mode"),
		stateDir: field("stateDir"),
	};
	if (url === undefined) return missing("url");
	if (!isHttpUrl(url)) return invalid("url");
	if (key === undefined) return missing("key");
	if (typeof key !== "string" || !VISIBLE.test(key)) return invalid("key");
	if (mode === undefined) return missing("mode");
	if (mode !== "watch" && mode !== "enforce") return invalid("mode");
	if (stateDir === undefined) return missing("stateDir");
	if (typeof stateDir !== "string" || !isAbsolute(stateDir)) return invalid("stateDir");
	const optional = {
		failOpen: [false, (v) => typeof v === "boolean"],
		sendContent: [true, (v) => typeof v === "boolean"],
		usage: ["transcript", (v) => v === "transcript" || v === "estimate"],
		unit: [undefined, (v) => typeof v === "string"],
		role: [undefined, (v) => typeof v === "string"],
		holdGraceMs: [DEFAULT_HOLD_GRACE_MS, isHoldGrace],
		jobTypeInstruction: [false, (v) => typeof v === "boolean"],
	};
	const settings = {
		configured: true,
		refused: null,
		url,
		key,
		mode,
		unrecognizedMode: undefined,
		stateDir,
		ignoredModel: Object.hasOwn(value, MODEL_FIELD),
	};
	for (const [name, [fallback, valid]] of Object.entries(optional)) {
		const given = field(name);
		if (given === undefined) {
			settings[name] = fallback;
		} else if (valid(given)) {
			settings[name] = given;
		} else {
			return invalid(name);
		}
	}
	return settings;
}

/**
 * The config file at `path`, read only if every check holds: the settings, or the
 * fixed reason it is refused.
 * - The ANCHOR, `<passwd home>/.config/usertrust`: its realpath is its path (no
 *   symlinked component), and it is a directory the user owns, writable by no one else.
 * - The FILE: named by an absolute path whose realpath is inside the anchor, not
 *   itself a link, and opened (never following a link, never waiting on a FIFO) as a
 *   regular file the user owns, with no group or other permission bits.
 * Without POSIX ownership (`uid` null: Windows) the owner and mode checks are skipped.
 */
function readConfig(path, { passwdHome, uid, fs }) {
	if (path === "") return "config: empty";
	if (passwdHome === null) return "config: anchor refused (home)";
	const anchor = join(passwdHome, ...ANCHOR);
	let anchorStat;
	try {
		if (fs.realpathSync(anchor) !== anchor) return "config: anchor refused (symlink)";
		anchorStat = fs.lstatSync(anchor);
	} catch {
		return "config: anchor refused (missing)";
	}
	if (!anchorStat.isDirectory()) return "config: anchor refused (type)";
	if (uid !== null && anchorStat.uid !== uid) return "config: anchor refused (owner)";
	if (uid !== null && (anchorStat.mode & 0o022) !== 0) return "config: anchor refused (mode)";
	if (!isAbsolute(path)) return "config: outside the anchor";
	let real;
	try {
		real = fs.realpathSync(path);
	} catch {
		return "config: unreadable";
	}
	if (!real.startsWith(anchor + sep)) return "config: outside the anchor";
	try {
		if (fs.lstatSync(path).isSymbolicLink()) return "config: file refused (symlink)";
	} catch {
		return "config: unreadable";
	}
	let fd;
	try {
		fd = fs.openSync(
			real,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch {
		return "config: unreadable";
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return "config: file refused (type)";
		if (uid !== null && stat.uid !== uid) return "config: file refused (owner)";
		if (uid !== null && (stat.mode & 0o077) !== 0) return "config: file refused (mode)";
		if (stat.size > MAX_CONFIG_BYTES) return "config: file refused (size)";
		let text;
		try {
			text = fs.readFileSync(fd, "utf-8");
		} catch {
			return "config: unreadable";
		}
		return parseConfig(text);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The settings for an environment, from its source (`configSource`): the file
 * UT_CC_CONFIG names, else the conventional file, each read by `readConfig` and
 * watch-only and key-less when refused; else the environment. A file's settings, and
 * a refused file's, carry `configSource` ("variable" or "conventional"), so the
 * session-start lines can say which file it was. `passwdHome` is the passwd database's home
 * (null when there is none), `uid` the user's (null without POSIX ownership), and
 * `fs` the file functions it reads with (tests swap in their own `fstatSync` and
 * `lstatSync` to stand in for another owner). A session resolves once, at its first
 * hook, and keeps the result in its pin (session.mjs).
 */
export function resolveSettings({ env, passwdHome, uid, fs = REAL_FS }) {
	const source = configSource({ env, passwdHome, fs });
	if (source === "environment") return fromEnvironment(env);
	const path = source === "variable" ? env[CONFIG_VARIABLE] : conventionalPath(passwdHome);
	const read = readConfig(path, { passwdHome, uid, fs });
	return typeof read === "string"
		? { ...refusedSettings(read, passwdHome), configSource: source }
		: { ...read, configSource: source };
}

/** The passwd database's home for this user, or null when it has none. */
export function passwdHome() {
	try {
		const { homedir: home } = userInfo();
		return typeof home === "string" && home !== "" ? home : null;
	} catch {
		return null;
	}
}

/** This hook process's session settings, once launch.mjs has set them (`useSession`). */
let session;

/**
 * Set this hook process's settings: launch.mjs does, from the session's pin
 * (session.mjs), before any hook code runs.
 */
export function useSession(value) {
	session = value;
}

/** A configured session's settings, read once per process (per config path). */
let fromFile;

/**
 * This hook's settings: its session's, from the pin (`useSession`). A module used
 * outside a hook process, as a unit test uses lib.mjs, has no session and resolves
 * as the hooks did before pins: a configured session reads its file once per
 * process, an unconfigured one the environment at each call. No hook runs that way:
 * a hook module refuses to run unless launch.mjs started it (lib.mjs `requireLaunch`).
 */
export function settings() {
	if (session !== undefined) return session;
	// Never the conventional file here: a unit test on a machine that has one would
	// otherwise send with the user's real key. Hooks resolve it (`resolveSettings`).
	if (!Object.hasOwn(process.env, CONFIG_VARIABLE)) return fromEnvironment(process.env);
	const path = process.env[CONFIG_VARIABLE];
	if (fromFile?.path !== path) {
		fromFile = {
			path,
			value: resolveSettings({
				env: process.env,
				passwdHome: passwdHome(),
				uid: typeof process.getuid === "function" ? process.getuid() : null,
			}),
		};
	}
	return fromFile.value;
}

/** A key's fingerprint: the first 16 hex digits of its SHA-256, never the key itself. */
export function keyHash(key) {
	return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** This process's environment: what a session resolves from, at its first hook (session.mjs). */
export function environment() {
	return process.env;
}

/** The tenant key an environment holds (UT_SERVER_KEY), for an environment session's pin check. */
export function environmentKey(env) {
	return env.UT_SERVER_KEY ?? "";
}

/**
 * All a configured session's child is given of the environment (launch.mjs): the
 * variables Claude Code itself defines that a hook reads (`HOST_VARIABLES`).
 */
export const CHILD_ENV = HOST_VARIABLES;

/**
 * What the platform itself adds to a process started with an empty environment.
 * macOS adds CoreFoundation's text encoding, with the system's value whatever the
 * parent's environment held. Measured by a test on the platform it runs on.
 */
export const PLATFORM_ENV = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];

/**
 * Why a configured session's child cannot run on this platform, or null. On Windows,
 * libuv adds SYSTEMROOT, SYSTEMDRIVE and TEMP to a child's environment when they are
 * missing, with the PARENT's values, and SYSTEMROOT decides where system libraries are
 * found. A child would then run with values the environment set, the one thing it
 * exists to refuse, so a configured session's sending hooks do not run there yet.
 */
export function childUnsupported(platform = process.platform) {
	return platform === "win32" ? "configured sessions do not run on Windows yet" : null;
}

/**
 * A child's environment: `CHILD_ENV`'s variables that `env` has, and nothing else.
 * Node's spawn copies the parent's NODE_V8_COVERAGE into any environment it is given
 * that lacks one, so this one is set, empty: no coverage, and nothing copied.
 */
export function childEnv(env = process.env) {
	return {
		...Object.fromEntries(
			CHILD_ENV.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]),
		),
		NODE_V8_COVERAGE: "",
	};
}

/** Whether a child's environment holds only what `childEnv` gives and the platform adds. */
export function isChildEnv(env = process.env) {
	return Object.entries(env).every(
		([name, value]) =>
			CHILD_ENV.includes(name) ||
			PLATFORM_ENV.includes(name) ||
			(name === "NODE_V8_COVERAGE" && value === ""),
	);
}

/**
 * The managed-settings file the docs name for the platform
 * (https://code.claude.com/docs/en/managed-settings), or null where none is read (Windows).
 */
export function managedSettingsFile(platform = process.platform) {
	if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
	if (platform === "linux") return "/etc/claude-code/managed-settings.json";
	return null;
}

/**
 * Where Claude Code keeps its settings files, for the parent process only (peer-meter.mjs
 * reads `enabledPlugins` there): its own CLAUDE_CONFIG_DIR and CLAUDE_PROJECT_DIR. Not in
 * `HOST_VARIABLES`, so a configured session's child is never given them.
 */
export function claudeDirsEnv() {
	const { CLAUDE_CONFIG_DIR: configDir, CLAUDE_PROJECT_DIR: projectDir } = process.env;
	return { CLAUDE_CONFIG_DIR: configDir, CLAUDE_PROJECT_DIR: projectDir };
}

/**
 * The variables Claude Code itself defines that a hook may read (`HOST_VARIABLES`),
 * and only those.
 */
export function hostEnv() {
	return Object.fromEntries(
		HOST_VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [
			name,
			process.env[name],
		]),
	);
}

/**
 * How a user sets `name` to `value` in this session, for the lines the hooks
 * write: `UT_CC_MODE=enforce` in an unconfigured session, `"mode": "enforce" in
 * the config file` in a configured one.
 */
export function howToSet(name, value) {
	return settings().configured
		? `"${name}": ${JSON.stringify(value)} in the config file`
		: `${VARIABLES[name]}=${value === true ? "1" : value}`;
}

/** What a setting is called in this session: its variable, or its field in the config file. */
export function settingName(name) {
	return settings().configured ? `the config file's "${name}"` : VARIABLES[name];
}

/**
 * The session-start line for a model that is still set where it used to be (`MODEL_VARIABLE`,
 * or the config file's `MODEL_FIELD`), or null: it is ignored, never an error.
 */
export function ignoredModelNote() {
	if (settings().ignoredModel !== true) return null;
	const where = settings().configured ? `the config file's "${MODEL_FIELD}"` : MODEL_VARIABLE;
	return `usertrust: ${where} is ignored: model is no longer configurable, and the session's own model is used.`;
}

/**
 * Why a session runs key-less, for its session-start line: the fixed reason, and
 * what it is about: the config file, or the session's pin or launch.
 */
export function refusalNote(reason, source) {
	if (!reason.startsWith("config:")) return `this session's settings could not be used (${reason})`;
	if (source === "conventional") {
		return `the config file ${CONVENTIONAL_NAME} was refused (${reason}); the UT_* variables are never used in its place`;
	}
	return `the config file ${CONFIG_VARIABLE} names was refused (${reason})`;
}

/** How the session-start lines name a config file, by its source (`configSource`). */
function configFileName(source) {
	return source === "conventional" ? CONVENTIONAL_NAME : `the config file ${CONFIG_VARIABLE} names`;
}

/**
 * SessionStart's warning for a session kept UNCONFIGURED by its environment pin while a new
 * session would read a config file from `source` (session.mjs): when it was pinned, and `why`,
 * the fixed reason it is not re-pinned.
 */
export function unconfiguredNote({ createdAt, source, why }) {
	const file = configFileName(source);
	return `usertrust: WARNING: this session is UNCONFIGURED. It was pinned at ${createdAt} from the UT_* variables, before ${file} was read, and keeps those settings for its life, resumes included, so it does not use that file. It is not re-pinned: ${why}. Start a new session (not a resume) to use ${file}.`;
}

/** SessionStart's line for a dead environment pin re-pinned to the conventional file (session.mjs). */
export function repinnedNote({ createdAt, record }) {
	return `usertrust: this session was RE-PINNED to ${CONVENTIONAL_NAME}. Its old pin (made ${createdAt} from the UT_* variables, with no key) never moved any money; its state dir is left as it was, and the re-pin is recorded in ${record}. Nothing from before this point is posted again.`;
}

/**
 * SessionStart's warning, after a re-pin, that a job change made while it ran could not be carried to
 * the new state dir's job log (session.mjs `carryJobTail`): `why` is the fixed reason, and `marked`
 * whether that log now ends with the line that makes it invalid.
 */
export function repinJobLostNote({ why, marked }) {
	const head = `usertrust: WARNING: a job change made during the re-pin could not be carried to the new state dir's job log (${why})`;
	return marked
		? `${head}, so that log is marked invalid: this session's calls from now on are recorded with an invalid job state, and usertrust-job coverage names the gap; start a new session to label jobs again.`
		: `${head}, and it could not be marked invalid either: run usertrust-job.mjs start <job-id> (or stop) again.`;
}

/**
 * SessionStart's warning for a dead pin still in place because its re-pin did not complete: `why`
 * is the fixed reason (the record could not be written, the job log could not be carried, ...).
 */
export function repinFailedNote(why) {
	return `usertrust: WARNING: this session is UNCONFIGURED, and could not be re-pinned to ${CONVENTIONAL_NAME}: ${why}. Start a new session (not a resume) to use it.`;
}

/**
 * The session-start line for a configured session whose environment ALSO sets UT_*
 * variables (`setVariables`), or null: which file won, and the names it ignored, never
 * their values. `source` is the session's `configSource` (a pin made before it was
 * recorded has none: the file is then named generically).
 */
export function ignoredVariablesNote(env, current) {
	if (current.configured !== true) return null;
	const names = setVariables(env);
	if (names.length === 0) return null;
	const file =
		current.configSource === "conventional"
			? `${CONVENTIONAL_NAME} (${CONFIG_VARIABLE} is unset)`
			: current.configSource === "variable"
				? configFileName("variable")
				: "its config file";
	const verb = names.length === 1 ? "is" : "are";
	return `usertrust: this session's settings come from ${file}; ${names.join(", ")} ${verb} set in the environment and IGNORED.`;
}
