// What Claude Code used today, in dollars at API prices, counted from its own transcripts for the
// daily limit (daily-limit.mjs). Nothing is sent, and no server is involved.
//
// ONE RESPONSE IS ONE COST. Claude Code writes a response as several lines that share `message.id`,
// and a resumed or forked session copies old lines into a new file. So a session's state maps each
// id to its LARGEST cost, and the day's total is the union of every session's ids: an id in two
// sessions counts once. A web search's fee is kept the same way, under its tool call's id.
//
// THE DAY of a response is the local calendar day of its FIRST line's `timestamp`, all of its cost
// with it: one written on both sides of midnight adds nothing to the second day. Every day's state
// reads a transcript from its start, so it sees that first line, and remembers one id per transcript
// for it (`earlier`): the last response from before the day, the only one that can still have lines.
//
// STATE: <passwd home>/.local/state/usertrust/daily-limit/<YYYY-MM-DD>/session-<hash>.json, 0600:
//   { v: 1, offsets: { <transcript path>: <bytes read> }, earlier: { <transcript path>: <id> },
//     prompt: <ms>, messages: { <id>: [cost, ms, estimated] }, unread?: <why>, lost?: <why> }
// `unread` is why the last count did not get through every transcript, and goes when one does. `lost`
// is a line of the day that held a cost and could not be read, and stays. Either makes the day's
// total say, in every session, that it may be too low (`dayTotal`).
// Costs are in usertokens ($0.0001). The offsets and the costs they produced are ONE file, replaced
// by a rename: what reading its transcripts up to its offsets gives.
//
// TWO HOOKS OF ONE SESSION can run at once, and the one that read less can finish last. So a save
// first adds the costs in the file as it is then (`save`). The offsets stay the saving hook's own: if
// the other had read further, those bytes are read again and count nothing twice, while its offset
// for a transcript since replaced by a shorter one would skip some. The session's lock keeps another
// save from landing between that look and the rename. A hook that cannot have the lock soon (its
// holder is slow, or was killed) saves beside the file instead, as `session-<hash>-<random>.json`,
// and the day's total adds every such file. The session's next hook that has the lock takes in what
// those files hold, but for their `unread`, which its own count decides afresh. It writes the main
// file first and only then removes the ones it read: killed in between, it leaves costs the next hook
// takes in again under the same ids. One that cannot be read is left, and told of.
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { passwdHome } from "./config.mjs";
import { openRegular, READ_BOUND, readRegular, say, writeFileAtomic } from "./lib.mjs";
import { FALLBACK, PRICES } from "./prices.mjs";
import { privateDir, stateSubdir } from "./private-dir.mjs";
import { acquireLock, providerFigure, subagentIds, transcriptPathFor } from "./transcript.mjs";

const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;
/** Days of state kept before today. */
const KEPT_DAYS = 7;
/** A transcript is read this many bytes at a time; a longer line is read whole, up to MAX_LINE. */
const BLOCK = 4 << 20;
const MAX_LINE = 64 << 20;
/** How long one hook reads before it saves its place and lets the next hook read on (SessionEnd: less). */
const READ_MS = 4_000;
/** How long a save waits for another hook's: many times what one takes. */
const LOCK_WAIT_MS = 500;
/** A session's state file, or one saved beside it: its session's name, and what one beside adds. */
const STATE_FILE = /^(session-[0-9a-f]{32})(-[0-9a-f]{12})?\.json$/;

/** The local calendar day of a time, `shift` days away: its name, and its first and last ms. */
export function dayOf(ms, shift = 0) {
	const at = new Date(ms);
	const start = new Date(at.getFullYear(), at.getMonth(), at.getDate() + shift);
	const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
	const two = (n) => String(n).padStart(2, "0");
	return {
		name: `${start.getFullYear()}-${two(start.getMonth() + 1)}-${two(start.getDate())}`,
		start: start.getTime(),
		end: end.getTime(),
	};
}

/** A name for an id of any shape, safe in a path. */
export const hashOf = (id) => createHash("sha256").update(id).digest("hex").slice(0, 32);

/** The private directory of one day's state, made if missing. Throws when it cannot be used. */
export async function dayDir(day) {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	const home = passwdHome();
	const root = home === null ? { refused: "home" } : stateSubdir(home, "daily-limit", { uid });
	if (root.refused !== undefined) throw new Error(`state dir refused (${root.refused})`);
	const dir = join(root.dir, day.name);
	const isNew = !existsSync(dir);
	const refused = privateDir(dir, { uid });
	if (refused !== null) throw new Error(`state dir refused (${refused})`);
	if (isNew) {
		const oldest = dayOf(Date.now(), -KEPT_DAYS).name;
		for (const name of await readdir(root.dir)) {
			if (!DAY_NAME.test(name) || name >= oldest) continue;
			// Nothing is counted from it: what cannot be removed must not stop today's count.
			await rm(join(root.dir, name), { recursive: true, force: true }).catch((err) =>
				say(`usertrust: daily limit: ${name} not removed: ${whyOf(err)}`),
			);
		}
	}
	return dir;
}

/** A model's row, by its exact id, then without one date suffix, as core looks it up. */
function rowOf(model) {
	if (typeof model !== "string") return undefined;
	return PRICES.get(model) ?? PRICES.get(model.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, ""));
}

/**
 * One response's cost in usertokens, as core prices it: `fromAnthropicUsage` for the counts and
 * `costFromRates` for the sum (exact, rounded up once, at least 1). `estimated` when the model has
 * no row and is priced at core's fallback, the dearest rates; `refused` when a count is no plausible
 * number, and counts nothing. tests/daily-prices.test.ts compares
 * both with core. Rates have at most three decimals, so the sum below is a whole number.
 */
export function costOf(model, usage) {
	let refused = false;
	const figure = (value) => {
		const stated = providerFigure(value);
		refused ||= stated.refused;
		return stated.count;
	};
	const input = figure(usage.input_tokens);
	const read = figure(usage.cache_read_input_tokens);
	const flat = figure(usage.cache_creation_input_tokens);
	const { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } =
		usage.cache_creation ?? {};
	const split = figure(five) + figure(hour);
	const complete = five != null && hour != null;
	const write = complete ? split : Math.max(split, flat);
	// What a one-sided breakdown leaves out is a write of unstated length: the dearer, 1-hour rate.
	const unstated = complete || (five == null && hour == null) ? 0 : write - split;
	const write1h = figure(hour) + unstated;

	const row = rowOf(model);
	const [short, threshold, long] = row ?? FALLBACK;
	const rates = threshold !== undefined && input + read + write > threshold ? long : short;
	const counts = [input, figure(usage.output_tokens), read, write - write1h, write1h];
	const sum = counts.reduce((all, n, i) => all + n * Math.round(rates[i] * 1000), 0);
	return {
		cost: Math.max(1, Math.floor((sum + 999_999) / 1_000_000)),
		estimated: row === undefined,
		refused,
	};
}

/** What one web search costs, beside its tokens: $10 per 1,000, in usertokens. Core has no row for it. */
const WEB_SEARCH = 100;
/** The most searches one record can state: more is a damaged record, not a count. */
const MAX_SEARCHES = 1_000;

/**
 * The fee for a stated number of searches; anything but a plausible whole number costs nothing.
 * `providerFigure` does not fit: it rounds a fraction up, and its ceiling is one for tokens.
 */
function searchFee(count) {
	return Number.isInteger(count) && count > 0 && count <= MAX_SEARCHES ? count * WEB_SEARCH : 0;
}

/**
 * Give `onLine` each complete line of `path` from byte `from` (null for one too long to read), and
 * return the offset after the last one, `at`, and whether `deadline` came before the end, `cut`: a line with no newline yet is still being written, and is read next time. A file shorter
 * than `from` was replaced, and is read from its start.
 */
async function readLines(path, from, deadline, onLine) {
	const { handle, info } = await openRegular(path);
	try {
		let at = info.size < from ? 0 : from;
		let want = BLOCK;
		let ended = false;
		while (at < info.size && Date.now() < deadline) {
			const block = Buffer.allocUnsafe(Math.min(want, info.size - at));
			let got = 0;
			while (got < block.length) {
				const { bytesRead } = await handle.read(block, got, block.length - got, at + got);
				if (bytesRead === 0) break;
				got += bytesRead;
			}
			const view = block.subarray(0, got);
			const complete = view.lastIndexOf(0x0a) + 1;
			if (complete === 0) {
				if (got < want) {
					ended = true;
					break;
				}
				// One line longer than the block: read more of it, or step over one no entry comes near.
				if (want >= MAX_LINE) {
					at += got;
					onLine(null);
				} else want *= 4;
				continue;
			}
			for (let start = 0; start < complete; ) {
				const end = view.indexOf(0x0a, start);
				onLine(view.subarray(start, end));
				start = end + 1;
			}
			at += complete;
			want = BLOCK;
		}
		return { at, cut: at < info.size && !ended };
	} finally {
		await handle.close().catch(() => {});
	}
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Keep one cost under its id: the largest it was stated, at the earliest time. */
function takeCost(state, at, id, { cost, estimated = false }) {
	const before = state.messages.get(id);
	state.messages.set(id, [
		Math.max(cost, before?.[0] ?? 0),
		Math.min(at, before?.[1] ?? at),
		estimated ? 1 : 0,
	]);
}

/** Whether a response's line at `at` is one of this day's: its first line was, wherever this one is. */
function isOfDay(state, day, at, id, transcript) {
	if (at < day.start) {
		state.earlier[transcript] = id;
		return false;
	}
	if (Object.values(state.earlier).includes(id)) return false;
	return at < day.end || state.messages.has(id);
}

/**
 * Note that a line held a cost that could not be read, unless the times it states are all of other
 * days: every day's state reads the whole transcript.
 */
function takeLost(state, day, line) {
	const stated =
		line === null ? [] : [...line.toString("utf-8").matchAll(/"timestamp":"([^"]+)"/g)];
	const times = stated.map(([, time]) => Date.parse(time)).filter((at) => !Number.isNaN(at));
	if (times.length > 0 && times.every((at) => at < day.start || at >= day.end)) return;
	state.lost ??= "damaged line";
}

/**
 * Take one transcript line into a session's state: a response's cost, a web search's fee, or the
 * user's prompt.
 *
 * SEARCHES ARE STATED IN TWO PLACES, and one search is only ever in one of them. A response's own
 * `server_tool_use` counts those the API ran inside that response, which has no tool result line.
 * Claude Code's WebSearch tool searches in a separate request, and that request's response is not
 * written to the transcript: only the tool's result is, with `searchCount`. If a later Claude Code
 * wrote that response too, its searches would be here twice.
 */
function takeLine(state, line, day, transcript, isMain) {
	if (line === null) return takeLost(state, day, line);
	const isResult = line.includes('"tool_result"');
	const prompt = isMain && !isResult && line.includes('"user"');
	const search = isResult && line.includes('"searchCount"');
	const usage = line.includes('"usage"');
	if (!prompt && !search && !usage) return;
	let entry;
	try {
		entry = JSON.parse(line.toString("utf-8"));
	} catch {
		if (search || usage) takeLost(state, day, line);
		return;
	}
	const at = Date.parse(entry?.timestamp);
	if (entry?.type === "assistant" && isObject(entry.message?.usage)) {
		const { id } = entry.message;
		if (Number.isNaN(at) || typeof id !== "string" || id === "") takeLost(state, day, line);
	}
	if (Number.isNaN(at)) return;
	if (entry.type === "user") {
		if (search) takeSearch(state, day, at, entry);
		// Not what Claude Code adds in the user's name: a compacted conversation's summary, say.
		const added = entry.isMeta || entry.isCompactSummary || entry.isSidechain;
		if (prompt && !added) state.prompt = Math.max(state.prompt, at);
		return;
	}
	const message = entry.message;
	if (!isObject(message?.usage) || typeof message.id !== "string" || message.id === "") return;
	if (message.model === "<synthetic>" || !isOfDay(state, day, at, message.id, transcript)) return;
	const { cost, estimated, refused } = costOf(message.model, message.usage);
	if (refused) takeLost(state, day, line);
	const fee = searchFee(message.usage.server_tool_use?.web_search_requests);
	takeCost(state, at, message.id, { cost: cost + fee, estimated });
}

/** A finished WebSearch call: `query` tells its result from another tool's that counts searches. */
function takeSearch(state, day, at, { message, toolUseResult: result }) {
	if (typeof result?.query !== "string" || !Array.isArray(message?.content)) return;
	const id = message.content.find((block) => block?.type === "tool_result")?.tool_use_id;
	if (typeof id !== "string" || id === "") return;
	const cost = searchFee(result.searchCount);
	if (cost === 0 || at < day.start || at >= day.end) return;
	// Prefixed, so that no response's id is ever a search's.
	takeCost(state, at, `web-search:${id}`, { cost });
}

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

/** Whether a parsed state file is one this version wrote. */
function isState(value) {
	return (
		isObject(value) &&
		value.v === 1 &&
		isCount(value.prompt) &&
		isObject(value.earlier) &&
		isObject(value.offsets) &&
		Object.values(value.offsets).every(isCount) &&
		[value.unread, value.lost].every((why) => why === undefined || typeof why === "string") &&
		isObject(value.messages) &&
		Object.values(value.messages).every((m) => Array.isArray(m) && isCount(m[0]) && isCount(m[1]))
	);
}

/** A session's state file. Throws with ENOENT when there is none, and otherwise when it is unusable. */
async function readState(path) {
	let value;
	try {
		value = JSON.parse(await readRegular(path, READ_BOUND.record));
	} catch (err) {
		throw err?.code === undefined ? new Error("damaged") : err;
	}
	if (!isState(value)) throw new Error("damaged");
	return { ...value, messages: new Map(Object.entries(value.messages)) };
}

/** This session's own file, or null when there is none to use: its transcripts are then read again. */
const ownState = (path) => readState(path).catch(() => null);

/** What this session's hooks saved beside its file, as `{ path, state }`: each one that can be read. */
async function savedBeside(dir, own) {
	const names = await readdir(dir).catch(() => []);
	const beside = names.filter((name) => {
		const [, session, added] = STATE_FILE.exec(name) ?? [];
		return session === own && added !== undefined;
	});
	const read = beside.map(async (name) => {
		const path = join(dir, name);
		return { path, state: await ownState(path) };
	});
	return (await Promise.all(read)).filter(({ state }) => state !== null);
}

/** Add to `state` what another hook of the session saved: all but how far it read, and `unread`. */
function addSaved(state, saved) {
	state.prompt = Math.max(state.prompt, saved.prompt);
	state.lost ??= saved.lost;
	for (const [id, [cost, at, estimated]] of saved.messages) {
		takeCost(state, at, id, { cost, estimated });
	}
}

/** Why something could not be read, in a word or two: an error's code, or its fixed text. */
const whyOf = (err) => String(err?.code ?? err?.message ?? "error");

/**
 * Read what the session's transcripts, its own and its subagents', gained since the last hook, and
 * save it: the session's state for `day`. At `deadline` it stops reading, and saves how far it came.
 * What it did not read, then or because it could not, it notes as `unread`. Throws, once that is
 * saved, when the session's own transcript is what could not be read.
 */
export async function countSession(input, day, dir, deadline = Date.now() + READ_MS) {
	const own = `session-${hashOf(input.session_id)}`;
	const path = join(dir, `${own}.json`);
	const beside = await savedBeside(dir, own);
	const state = (await ownState(path)) ?? {
		v: 1,
		offsets: {},
		earlier: {},
		prompt: 0,
		messages: new Map(),
	};
	for (const saved of beside) addSaved(state, saved.state);
	const before = state.unread;
	state.unread = undefined;
	const skip = (why) => {
		state.unread ??= why;
	};
	let changed = false;
	let failure = null;
	for (const agent of ["main", ...(await subagentIds(input, skip))]) {
		try {
			const transcript = transcriptPathFor(input, agent);
			if (transcript === undefined) throw new Error("no transcript");
			const from = state.offsets[transcript] ?? 0;
			const { at, cut } = await readLines(transcript, from, deadline, (line) =>
				takeLine(state, line, day, transcript, agent === "main"),
			);
			if (at !== from) changed = true;
			state.offsets[transcript] = at;
			if (cut) skip("out of time");
		} catch (err) {
			if (agent === "main") failure = err;
			// Not there: a session that has written nothing yet, or a subagent's file removed since.
			if (err?.code !== "ENOENT") skip(whyOf(err));
		}
	}
	const isNew = changed || state.unread !== before;
	if (isNew || beside.length > 0) await save(path, state, { beside, isNew, deadline });
	if (failure !== null) throw failure;
	return state;
}

/**
 * Save `state` without losing what another hook of the session saved since it was read (see the top
 * of this file), and add that to it. It waits for the lock at most LOCK_WAIT_MS, and never past
 * `deadline`. `beside` is what `state` has taken in from beside the file; when that is all there is to
 * save (not `isNew`), it is left to the next hook when the lock is taken.
 */
async function save(path, state, { beside, isNew, deadline }) {
	const waitMs = isNew ? Math.max(0, Math.min(LOCK_WAIT_MS, deadline - Date.now())) : 0;
	const release = await acquireLock(path, { waitMs });
	if (release === null && !isNew) return;
	try {
		const saved = await ownState(path);
		if (saved !== null) addSaved(state, saved);
		const to = release ? path : path.replace(/\.json$/, `-${randomBytes(6).toString("hex")}.json`);
		const messages = Object.fromEntries(state.messages);
		await writeFileAtomic(to, JSON.stringify({ ...state, messages }));
		if (release === null) return;
		for (const taken of beside) await rm(taken.path, { force: true }).catch(() => {});
	} finally {
		await release?.();
	}
}

/** The cost of a map of messages: `estimated` when any of it is at the fallback rates. */
function sumOf(messages) {
	let cost = 0;
	let estimated = false;
	for (const [price, , guessed] of messages.values()) {
		cost += price;
		if (guessed) estimated = true;
	}
	return { cost, estimated };
}

/** Add `more` to `all`, each id at its largest cost. */
function merge(all, more) {
	for (const [id, message] of more) {
		if (message[0] > (all.get(id)?.[0] ?? 0)) all.set(id, message);
	}
}

/**
 * The day's total: `state` (this session's, as just counted) and every other session's file. With
 * `gap`, it lacks what a file or a transcript held that could not be read, and says why. A file that is gone by the
 * time it is read is no gap. The files saved beside a session's are read first, and then its own,
 * listed or not: one removed meanwhile was taken into that (`save`), so its costs are there.
 */
export async function dayTotal(state, dir) {
	const all = new Map(state.messages);
	let gap = state.unread ?? state.lost;
	const add = async (name) => {
		try {
			const other = await readState(join(dir, name));
			gap ??= other.unread ?? other.lost;
			merge(all, other.messages);
		} catch (err) {
			if (err?.code !== "ENOENT") gap ??= whyOf(err);
		}
	};
	const files = (await readdir(dir)).map((name) => STATE_FILE.exec(name)).filter(Boolean);
	await Promise.all(files.filter(([, , added]) => added).map(([name]) => add(name)));
	const sessions = new Set(files.map(([, session]) => session));
	await Promise.all([...sessions].map((session) => add(`${session}.json`)));
	return { ...sumOf(all), gap };
}

/**
 * The session's cost since the user's last prompt. A reply that began before midnight has part of
 * its cost in the days before, which are brought up to date and added, as far back as state is kept.
 */
export async function replyCost(input, state, day) {
	const since = Math.max(state.prompt || day.start, dayOf(day.start, -KEPT_DAYS + 1).start);
	const all = new Map(state.messages);
	for (let past = dayOf(since); past.start < day.start; past = dayOf(past.start, 1)) {
		merge(all, (await countSession(input, past, await dayDir(past))).messages);
	}
	return sumOf(new Map([...all].filter(([, message]) => message[1] >= since)));
}
