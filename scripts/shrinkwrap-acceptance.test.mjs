// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.
//
// The shipped dependency tree's checks (docs/releasing.md, "The shipped dependency tree"), with no network:
// - shrinkwrap-acceptance.mjs `placed`, the comparator every install row and the post-release check rely on;
// - shrinkwrap-acceptance.sh's mode argument;
// - shrinkwrap-published.sh, the release's post-publish check, against a fake npm that serves this
//   commit's real shrinkwraps (`release.sh shrinkwrap HEAD`), each case breaking one thing.
// Run with `node --test scripts/shrinkwrap-acceptance.test.mjs`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const HELP = join(ROOT, "scripts/shrinkwrap-acceptance.mjs");
const fresh = (tag) => mkdtempSync(join(process.env.TMPDIR || tmpdir(), `${tag}-`));

/** An install directory whose npm lockfile records `tree` (place -> version) under node_modules/<pkg>. */
function installed(pkg, tree) {
	const dir = fresh("placed");
	const packages = { "": {}, [`node_modules/${pkg}`]: { version: "1.0.0" } };
	for (const [place, version] of Object.entries(tree))
		packages[`node_modules/${pkg}/${place}`] = { version };
	mkdirSync(join(dir, "node_modules"));
	writeFileSync(
		join(dir, "node_modules/.package-lock.json"),
		JSON.stringify({ lockfileVersion: 3, packages }),
	);
	return dir;
}
function shrinkwrapFile(tree) {
	const f = join(fresh("sw"), "npm-shrinkwrap.json");
	const packages = { "": { name: "p", version: "1.0.0" } };
	for (const [place, version] of Object.entries(tree)) packages[place] = { version };
	writeFileSync(f, JSON.stringify({ lockfileVersion: 3, packages }));
	return f;
}
const placed = (dir, pkg, file) =>
	spawnSync(process.execPath, [HELP, "placed", dir, pkg, file], { encoding: "utf8" });

describe("shrinkwrap-acceptance.mjs placed", () => {
	const want = {
		"node_modules/a": "1.2.0",
		"node_modules/b/node_modules/c": "2.0.0",
		"node_modules/b": "3.0.0",
	};
	it("HONOURED when every entry is at its place with its version, and nothing else is beneath", () => {
		const r = placed(installed("p", want), "p", shrinkwrapFile(want));
		assert.equal(r.status, 0, r.stdout);
		assert.match(r.stdout, /^HONOURED p: all 3 entries/);
	});
	it("NOT-HONOURED when an entry is installed at another version", () => {
		const r = placed(
			installed("p", { ...want, "node_modules/a": "1.3.0" }),
			"p",
			shrinkwrapFile(want),
		);
		assert.equal(r.status, 1);
		assert.match(r.stdout, /NOT-HONOURED p: 1 of 3/);
		assert.match(r.stdout, /node_modules\/p\/node_modules\/a: want 1\.2\.0, installed 1\.3\.0/);
	});
	it("NOT-HONOURED when an entry is missing (hoisted out from under the package)", () => {
		const { "node_modules/b/node_modules/c": _, ...hoisted } = want;
		const r = placed(installed("p", hoisted), "p", shrinkwrapFile(want));
		assert.equal(r.status, 1);
		assert.match(r.stdout, /node_modules\/b\/node_modules\/c: want 2\.0\.0, installed nothing/);
	});
	it("NOT-HONOURED when something the shrinkwrap does not name is installed beneath it", () => {
		const r = placed(
			installed("p", { ...want, "node_modules/extra": "9.9.9" }),
			"p",
			shrinkwrapFile(want),
		);
		assert.equal(r.status, 1);
		assert.match(
			r.stdout,
			/node_modules\/p\/node_modules\/extra@9\.9\.9: installed, not in the shrinkwrap/,
		);
	});
	it("NOT-HONOURED for an empty shrinkwrap: nothing compared is never a pass", () => {
		const r = placed(installed("p", {}), "p", shrinkwrapFile({}));
		assert.equal(r.status, 1);
		assert.match(r.stdout, /nothing was compared/);
	});
});

describe("shrinkwrap-acceptance.mjs hashes (every entry names its bytes)", () => {
	const NAMES = [
		"usertrust",
		"usertrust-verify",
		"usertrust-openclaw",
		"usertrust-server",
		"usertrust-acs-adapter",
		"usertrust-ui",
	];
	const url = (n, v) => `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz`;
	/** A real digest of `seed`: the right length for its algorithm, in canonical padded base64. */
	const digest = (alg, seed) => `${alg}-${createHash(alg).update(seed).digest("base64")}`;
	const GOOD = digest("sha512", "left-pad");
	/** A shrinkwrap with one third-party entry, one of ours, edited by `edit(packages)`. */
	function swFile(edit = () => {}) {
		const packages = {
			"": { name: "usertrust-server", version: "6.0.0" },
			"node_modules/usertrust": { version: "6.0.0", resolved: url("usertrust", "6.0.0") },
			"node_modules/left-pad": { version: "1.3.0", integrity: GOOD, resolved: "https://x" },
		};
		edit(packages);
		const f = join(fresh("hashes"), "npm-shrinkwrap.json");
		writeFileSync(f, JSON.stringify({ lockfileVersion: 3, packages }));
		return f;
	}
	const hashes = (file, version = "6.0.0", names = NAMES) =>
		spawnSync(process.execPath, [HELP, "hashes", file, version, ...names], { encoding: "utf8" });

	it("accepts the shrinkwraps this commit generates for usertrust-server and usertrust-ui", () => {
		const version = execFileSync("bash", [join(ROOT, "scripts/release.sh"), "version"], {
			cwd: ROOT,
			encoding: "utf8",
		}).trim();
		for (const d of ["server", "ui"]) {
			const f = join(fresh("real"), "npm-shrinkwrap.json");
			writeFileSync(
				f,
				execFileSync("bash", [join(ROOT, "scripts/release.sh"), "shrinkwrap", "HEAD", d, version], {
					cwd: ROOT,
					encoding: "utf8",
				}),
			);
			const r = hashes(f, version);
			assert.equal(r.status, 0, `${d}: ${r.stdout}${r.stderr}`);
			assert.match(
				r.stdout,
				/^HASHED: \d+ of \d+ entries carry an integrity, the other [12] are lockstep/,
			);
		}
	});
	it("refuses a third-party entry with no integrity, and names its place", () => {
		const r = hashes(swFile((p) => delete p["node_modules/left-pad"].integrity));
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stdout, /^UNHASHED: 1 of 2 entries/);
		assert.match(r.stdout, /node_modules\/left-pad: no integrity/);
	});
	it("refuses a lockstep entry at another version or another address", () => {
		for (const edit of [
			(p) => (p["node_modules/usertrust"].version = "5.5.0"),
			(p) =>
				(p["node_modules/usertrust"].resolved = "https://elsewhere.example/usertrust-6.0.0.tgz"),
			(p) => delete p["node_modules/usertrust"].resolved,
		]) {
			const r = hashes(swFile(edit));
			assert.equal(r.status, 1, r.stdout);
			assert.match(r.stdout, /node_modules\/usertrust: no integrity/);
		}
	});
	it("makes the exception only for the named lockstep packages, not for any usertrust-* name", () => {
		const f = swFile((p) => {
			p["node_modules/usertrust-evil"] = {
				version: "6.0.0",
				resolved: url("usertrust-evil", "6.0.0"),
			};
		});
		const r = hashes(f);
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stdout, /node_modules\/usertrust-evil: no integrity/);
		assert.equal(hashes(swFile()).status, 0);
	});
	it("an empty or non-string integrity is not a hash", () => {
		const r = hashes(swFile((p) => (p["node_modules/left-pad"].integrity = "")));
		assert.equal(r.status, 1, r.stdout);
	});
	it("an integrity that npm reads as no hash is not a hash: a word, spaces, a tab, an algorithm with no digest", () => {
		// npm's ssri.parse gives null for these, and pacote then checks nothing: the entry installs unverified.
		for (const bad of ["x", "  ", "\t", "sha512-"]) {
			const r = hashes(swFile((p) => (p["node_modules/left-pad"].integrity = bad)));
			assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.stdout}`);
			assert.match(
				r.stdout,
				/node_modules\/left-pad: its integrity is not one sha256, sha384 or sha512 digest, or several/,
			);
		}
		// A lockstep entry that carries one is not excused by being a lockstep entry.
		const r = hashes(swFile((p) => (p["node_modules/usertrust"].integrity = "x")));
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stdout, /node_modules\/usertrust: its integrity is not/);
	});
	it("this check is stricter than npm: it refuses sha1 and md5 digests and a stray token or an `?opts` suffix, which npm reads", () => {
		// ssri.parse reads each of these as a hash (the sha1, the md5, the good token, or the digest with its
		// options). Every integrity in the shipped shrinkwraps of 6.0.0 is sha512, so a different algorithm or a
		// stray token is a change worth stopping on.
		for (const bad of [
			digest("md5", "m"),
			digest("sha1", "s"),
			`${GOOD} !`,
			`${GOOD} x`,
			`${GOOD}?foo`,
			`${GOOD}!`,
		]) {
			const r = hashes(swFile((p) => (p["node_modules/left-pad"].integrity = bad)));
			assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.stdout}`);
			assert.match(
				r.stdout,
				/node_modules\/left-pad: its integrity is not one sha256, sha384 or sha512 digest, or several/,
			);
		}
	});
	it("a token that is not a whole digest is refused: too short, the wrong length, not canonical, or beside a good one", () => {
		// The pattern alone passes `sha256-A` and `sha512-abc`; the decoded length and the canonical form must hold.
		for (const bad of [
			"sha256-A",
			"sha512-abc",
			`sha512-${digest("sha256", "g").slice("sha256-".length)}`,
			GOOD.replace(/=+$/, ""),
			`${GOOD} sha256-A`,
		]) {
			const r = hashes(swFile((p) => (p["node_modules/left-pad"].integrity = bad)));
			assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.stdout}`);
			assert.match(
				r.stdout,
				/node_modules\/left-pad: its integrity is not one sha256, sha384 or sha512 digest, or several/,
			);
		}
	});
	it("accepts sha256, sha384 and sha512 digests, padded, and several in one string", () => {
		for (const ok of [
			digest("sha512", "a"),
			digest("sha256", "b"),
			digest("sha384", "c"),
			`${digest("sha512", "d")} ${digest("sha256", "e")}`,
			` ${digest("sha512", "f")} `,
		]) {
			const r = hashes(swFile((p) => (p["node_modules/left-pad"].integrity = ok)));
			assert.equal(r.status, 0, `${JSON.stringify(ok)}: ${r.stdout}`);
		}
	});
});

describe("shrinkwrap-acceptance.sh", () => {
	for (const args of [[], ["verdaccio"], ["both"]]) {
		it(`refuses ${args.length ? `the mode "${args[0]}"` : "no mode"} with usage, exit 2`, () => {
			const r = spawnSync("bash", [join(ROOT, "scripts/shrinkwrap-acceptance.sh"), ...args], {
				cwd: ROOT,
				encoding: "utf8",
			});
			assert.equal(r.status, 2, r.stderr);
			assert.match(r.stderr, /usage: shrinkwrap-acceptance\.sh files\|registry/);
		});
	}
	it("has no local registry left in it", () => {
		assert.doesNotMatch(
			readFileSync(join(ROOT, "scripts/shrinkwrap-acceptance.sh"), "utf8"),
			/verdaccio/i,
		);
	});
});

describe("shrinkwrap-acceptance.sh files: the registry work after the verdict is bounded", () => {
	const script = readFileSync(join(ROOT, "scripts/shrinkwrap-acceptance.sh"), "utf8");
	const lines = script.split("\n");
	const verdict = lines.findIndex((l) => l.startsWith("deadline=$((SECONDS + "));
	const fn = script.match(/^optional\(\) \{[^\n]*\n(?:\t[^\n]*\n)*\}\n/m)?.[0] ?? "";
	/** Bash running `optional` as the script defines it, then `body`. */
	const run = (body) => spawnSync("bash", ["-c", `${fn}${body}`], { encoding: "utf8" });

	it("every npm call after the verdict goes through `optional`, and none before it", () => {
		assert.ok(verdict > 0, "the budget starts after the verdict");
		assert.ok(
			lines.slice(0, verdict).some((l) => /cmp .*\|\| fail/.test(l)),
			"the verdict comes first",
		);
		const after = lines
			.slice(verdict)
			.filter((l) => /\bnpm (view|install|pack)\b/.test(l) && !l.trimStart().startsWith("#"));
		assert.ok(after.length >= 3, `found the npm calls: ${after.length}`);
		for (const l of after) assert.match(l, /\boptional npm (view|install)\b/, l);
		assert.ok(
			!lines.slice(0, verdict).some((l) => /\boptional /.test(l)),
			"the verdict is never bounded",
		);
	});
	it("`optional` fetches with no retries and a 30 s fetch timeout", () => {
		const r = run(
			"deadline=$((SECONDS + 60)); optional sh -c 'echo \"$npm_config_fetch_retries $npm_config_fetch_timeout\"'",
		);
		assert.equal(r.status, 0, r.stderr);
		assert.equal(r.stdout.trim(), "0 30000");
	});
	it("a spent budget runs nothing: 124", () => {
		const dir = fresh("sw-budget");
		const r = run(`deadline=$SECONDS; optional touch ${join(dir, "ran")}; echo "rc=$?"`);
		assert.equal(r.stdout.trim(), "rc=124", r.stderr);
		assert.throws(() => readFileSync(join(dir, "ran")));
	});
	it("a call still running at the budget's end is killed (SIGALRM, 142)", () => {
		// Not 1 s: SECONDS counts whole seconds, so a tick between `deadline=` and `optional` would leave 0 (124).
		// timing: a 2 s budget against a 30 s hang; the assertion is on the exit status, not the time.
		const r = run(`deadline=$((SECONDS + 2)); optional perl -e 'sleep 30'; echo "rc=$?"`);
		assert.match(r.stdout, /rc=142/, r.stderr);
	});
});

// The fake npm: `view <pkg>@<v> _hasShrinkwrap`, `pack <pkg>@<v>` and `install ... <pkg>@<v>`, read from $FAKE:
//   flag-<pkg>       what view prints (default "true")
//   served-<pkg>.json the npm-shrinkwrap.json pack puts in the tarball (none: no file in the tarball)
//   installed-<pkg>.json the tree install places under node_modules/<pkg> (default: served)
//   packfail-<pkg>   how many of the first pack calls fail with a 404, as a registry that lists a version before it serves the tarball (default 0)
//   packtarget-<pkg> how many of the first pack calls fail with ETARGET ("No matching version found"), as npm reports a version the registry's metadata does not list yet (default 0)
//   packerr-<pkg>    pack fails with this npm error code, every time (an integrity or authentication failure, not a 404)
//   packhang-<pkg>   pack hangs for this many seconds
//   calls             one line per call, ending in @<the time of the call in ms>
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const F = process.env.FAKE, a = process.argv.slice(2), spec = a.find((x, i) => i > 0 && /^[^-].*@/.test(x));
const pkg = spec.slice(0, spec.lastIndexOf("@")), ver = spec.slice(spec.lastIndexOf("@") + 1);
fs.appendFileSync(path.join(F, "calls"), a.join(" ") + " @" + Date.now() + "\\n");
const opt = (n) => { const f = path.join(F, n); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined; };
if (a[0] === "view") { process.stdout.write((opt("flag-" + pkg) ?? "true").trim() + "\\n"); process.exit(0); }
if (a[0] === "pack") {
	if (opt("packerr-" + pkg) !== undefined) { process.stderr.write("npm error code " + opt("packerr-" + pkg).trim() + "\\n"); process.exit(1); }
	if (opt("packhang-" + pkg) !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, parseInt(opt("packhang-" + pkg), 10) * 1000);
	const tl = parseInt(opt("packtarget-" + pkg) ?? "0", 10);
	if (tl > 0) { fs.writeFileSync(path.join(F, "packtarget-" + pkg), String(tl - 1)); process.stderr.write("npm error code ETARGET\\nnpm error notarget No matching version found for " + pkg + "@" + ver + ".\\n"); process.exit(1); }
	const left = parseInt(opt("packfail-" + pkg) ?? "0", 10);
	if (left > 0) { fs.writeFileSync(path.join(F, "packfail-" + pkg), String(left - 1)); process.stderr.write("npm error 404 Not Found - " + pkg + "-" + ver + ".tgz\\n"); process.exit(1); }
	const t = fs.mkdtempSync(path.join(F, "pack-")); fs.mkdirSync(path.join(t, "package"));
	fs.writeFileSync(path.join(t, "package/package.json"), JSON.stringify({ name: pkg, version: ver }));
	const sw = opt("served-" + pkg + ".json"); if (sw !== undefined) fs.writeFileSync(path.join(t, "package/npm-shrinkwrap.json"), sw);
	execFileSync("tar", ["-czf", path.join(process.cwd(), pkg + "-" + ver + ".tgz"), "-C", t, "package"]); process.exit(0);
}
if (a[0] === "install") {
	const sw = JSON.parse(opt("installed-" + pkg + ".json") ?? opt("served-" + pkg + ".json") ?? '{"packages":{}}');
	const packages = { "": {}, ["node_modules/" + pkg]: { version: ver } };
	for (const [p, e] of Object.entries(sw.packages)) if (p) packages["node_modules/" + pkg + "/" + p] = { version: e.version };
	fs.mkdirSync("node_modules", { recursive: true });
	fs.writeFileSync("node_modules/.package-lock.json", JSON.stringify({ lockfileVersion: 3, packages })); process.exit(0);
}
process.exit(9);
`;

// timing: 120 s for the five rows together, each running release.sh twice and the script once. The
// whole describe took 4.9 to 5.2 s in three runs on an 8-core laptop, so the bound is over 20x that.
describe("shrinkwrap-published.sh (the release's post-publish check)", { timeout: 120_000 }, () => {
	const version = execFileSync("bash", [join(ROOT, "scripts/release.sh"), "version"], {
		cwd: ROOT,
		encoding: "utf8",
	}).trim();
	const real = {};
	before(() => {
		for (const [d, pkg] of [
			["server", "usertrust-server"],
			["ui", "usertrust-ui"],
		]) {
			real[pkg] = execFileSync(
				"bash",
				[join(ROOT, "scripts/release.sh"), "shrinkwrap", "HEAD", d, version],
				{
					cwd: ROOT,
					encoding: "utf8",
				},
			);
		}
	});
	/** Runs the check against a fake npm serving this commit's shrinkwraps, after `breakIt(fake dir)`. */
	function run(
		breakIt = () => {},
		extraEnv = {},
		script = join(ROOT, "scripts/shrinkwrap-published.sh"),
	) {
		const fake = fresh("published");
		const npm = join(fake, "npm");
		writeFileSync(npm, FAKE_NPM);
		chmodSync(npm, 0o755);
		for (const [pkg, sw] of Object.entries(real))
			writeFileSync(join(fake, `served-${pkg}.json`), sw);
		breakIt(fake);
		const summary = join(fake, "summary.md");
		const r = spawnSync("bash", [script, version, "HEAD"], {
			cwd: fake,
			encoding: "utf8",
			// timing: 90 s ceiling for one run, six times the under 15 s the slowest row takes on a loaded laptop.
			// A run that does not end (a loop with its deadline check removed) is cut off and fails its
			// row, instead of hanging the runner.
			timeout: 90_000,
			env: {
				...process.env,
				FAKE: fake,
				SHRINKWRAP_NPM: npm,
				SHRINKWRAP_TRIES: "2",
				SHRINKWRAP_LIST_BUDGET_S: "30",
				SHRINKWRAP_WAIT_S: "0",
				...extraEnv,
				GITHUB_STEP_SUMMARY: summary,
				RUNNER_TEMP: fake,
			},
		});
		let sum = "";
		try {
			sum = readFileSync(summary, "utf8");
		} catch {}
		return {
			...r,
			out: r.stdout + r.stderr + (r.error ? `\n${r.error.message}` : ""),
			sum,
			calls: readFileSync(join(fake, "calls"), "utf8"),
		};
	}
	const moved = (pkg) => {
		const sw = JSON.parse(real[pkg]);
		const place = Object.keys(sw.packages).find((p) => p && sw.packages[p].version);
		sw.packages[place] = { ...sw.packages[place], version: `${sw.packages[place].version}-moved` };
		return { sw: `${JSON.stringify(sw, null, 2)}\n`, place };
	};

	it("passes when the registry serves and installs both packages as this commit's shrinkwraps write them", () => {
		const r = run();
		assert.equal(r.status, 0, r.out);
		assert.match(r.out, /OK: usertrust-server and usertrust-ui@/);
		for (const pkg of ["usertrust-server", "usertrust-ui"]) {
			assert.match(
				r.out,
				new RegExp(`${pkg}@${version.replaceAll(".", "\\.")}: _hasShrinkwrap=true`),
			);
			assert.match(r.out, new RegExp(`HONOURED ${pkg}: all \\d+ entries`));
			assert.match(r.out, /HASHED: \d+ of \d+ entries carry an integrity/);
			// all three checks ran against the registry, by name
			for (const verb of ["view", "pack", "install"])
				assert.match(r.calls, new RegExp(`^${verb} .*${pkg}@`, "m"));
		}
		assert.match(r.sum, /are served and installed as their shrinkwraps write them/);
	});

	it("reads nothing until all six packages are served: a tarball that 404s first is waited for, whichever package it is", () => {
		// The v6.0.0 run read a tarball the registry had not served yet and failed a good publish.
		for (const pkg of ["usertrust-verify", "usertrust-server"]) {
			const r = run((f) => writeFileSync(join(f, `packfail-${pkg}`), "4"));
			assert.equal(r.status, 0, `${pkg}: ${r.out}`);
			assert.match(r.out, /all six packages are served at /);
			const lines = r.calls.trim().split("\n");
			const lastPack = Math.max(...lines.flatMap((l, i) => (l.startsWith("pack ") ? [i] : [])));
			const firstRead = lines.findIndex((l) => l.startsWith("view ") || l.startsWith("install "));
			assert.ok(lastPack < firstRead, `${pkg}: every pack comes before the first read\n${r.calls}`);
			for (const name of [
				"usertrust",
				"usertrust-verify",
				"usertrust-openclaw",
				"usertrust-server",
				"usertrust-acs-adapter",
				"usertrust-ui",
			])
				assert.match(r.calls, new RegExp(`^pack ${name}@`, "m"), name);
		}
	});

	it("fails loudly, naming the package, when one of the six is still not served when the wait's time is up", () => {
		const r = run((f) => writeFileSync(join(f, "packfail-usertrust-openclaw"), "9999"), {
			SHRINKWRAP_LIST_BUDGET_S: "3",
			SHRINKWRAP_WAIT_S: "1",
		});
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			/::error::usertrust-openclaw@\S+: the registry did not serve its tarball: .*the 3 s wait ran out/,
		);
		assert.doesNotMatch(
			r.out,
			/_hasShrinkwrap=true/,
			"nothing is read from a registry that is not done",
		);
		assert.doesNotMatch(r.calls, /^(view|install) /m);
		assert.match(r.sum, /FAILED/);
	});

	it("the wait paces its rounds by the wait's interval: a package not served is asked for again no sooner than one interval later", () => {
		// timing: 10 s of budget on a whole-second clock leaves at least 9 s of real time, so a second round fits
		// unless the first takes more than 8 s; the test reads the times the fake registry logged, so how long a
		// round takes does not decide it. Without the sleep the gaps between asks are a few ms.
		const r = run((f) => writeFileSync(join(f, "packfail-usertrust-openclaw"), "9999"), {
			SHRINKWRAP_LIST_BUDGET_S: "10",
			SHRINKWRAP_WAIT_S: "1",
		});
		assert.equal(r.status, 1, r.out);
		const at = [...r.calls.matchAll(/^pack usertrust-openclaw@.* @(\d+)$/gm)].map((m) =>
			Number(m[1]),
		);
		assert.ok(at.length >= 2, `asked ${at.length} times\n${r.calls}`);
		for (let i = 1; i < at.length; i++)
			assert.ok(
				at[i] - at[i - 1] >= 950,
				`ask ${i + 1} came ${at[i] - at[i - 1]} ms after ask ${i}, under the 1 s interval\n${r.calls}`,
			);
	});

	it("acts on the verdict of `hashes`: a shipped entry without the digest this release requires fails the check and names the package", () => {
		// The commit's own shrinkwrap is the one the registry serves, with an entry whose integrity is gone. The real
		// script and the real `hashes` run on a copy of the tree, with a `release.sh` that generates that shrinkwrap,
		// so the byte-identity check passes and the verdict is the only thing that can stop the run.
		const tree = fresh("verdict-tree");
		mkdirSync(join(tree, "scripts"));
		for (const f of ["shrinkwrap-published.sh", "shrinkwrap-acceptance.mjs"])
			copyFileSync(join(ROOT, "scripts", f), join(tree, "scripts", f));
		writeFileSync(
			join(tree, "scripts/release.sh"),
			`#!/bin/bash
case "$1" in
names) printf '%s\\n' usertrust usertrust-verify usertrust-openclaw usertrust-server usertrust-acs-adapter usertrust-ui ;;
shrinkwrap) cat "$FAKE/served-usertrust-$3.json" ;;
esac
`,
		);
		for (const d of ["server", "ui"]) {
			mkdirSync(join(tree, "packages", d), { recursive: true });
			writeFileSync(
				join(tree, "packages", d, "package.json"),
				JSON.stringify({ name: `usertrust-${d}` }),
			);
		}
		const r = run(
			(f) => {
				for (const pkg of ["usertrust-server", "usertrust-ui"]) {
					const sw = JSON.parse(real[pkg]);
					const [place] = Object.entries(sw.packages).find(([p, e]) => p && e.integrity) ?? [];
					assert.ok(place, `${pkg}: the shrinkwrap has an entry with an integrity to take away`);
					delete sw.packages[place].integrity;
					writeFileSync(join(f, `served-${pkg}.json`), JSON.stringify(sw, null, 2));
				}
			},
			{},
			join(tree, "scripts/shrinkwrap-published.sh"),
		);
		assert.equal(r.status, 1, r.out);
		for (const pkg of ["usertrust-server", "usertrust-ui"])
			assert.match(
				r.out,
				new RegExp(
					`::error::${pkg}@\\S+: its npm-shrinkwrap.json has an entry this release does not accept`,
				),
			);
		assert.match(r.out, /UNHASHED/);
		assert.doesNotMatch(r.out, /HONOURED/, "nothing is installed or placed after the verdict");
		assert.match(r.sum, /FAILED/);
	});

	it("a registry that hangs is stopped at the wait's deadline and named as hanging, not left to run the job out", () => {
		const t0 = Date.now();
		const r = run((f) => writeFileSync(join(f, "packhang-usertrust-verify"), "120"), {
			SHRINKWRAP_LIST_BUDGET_S: "3",
			SHRINKWRAP_WAIT_S: "1",
		});
		// timing: a 3 s budget against a 120 s hang; the assertion is on the name and on a 30 s ceiling
		// for the whole run, 10 times the budget (it took about 3 s here), not on an exact second.
		const took = (Date.now() - t0) / 1000;
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error::usertrust-verify@\S+: the registry did not answer a request/);
		assert.match(r.out, /no answer within [123] s/);
		assert.ok(took < 30, `stopped at its deadline, not after the hang: ${took} s`);
		assert.match(r.sum, /usertrust-verify/);
	});

	it("a version the metadata does not list yet (ETARGET, not a 404) is waited out, whichever package it is", () => {
		for (const pkg of ["usertrust-openclaw", "usertrust-ui"]) {
			const r = run((f) => writeFileSync(join(f, `packtarget-${pkg}`), "3"));
			assert.equal(r.status, 0, `${pkg}: ${r.out}`);
			assert.match(r.out, /all six packages are served at /);
			assert.equal(
				r.calls.match(new RegExp(`^pack ${pkg}@`, "gm"))?.length,
				4,
				"three ETARGETs, then served",
			);
		}
	});

	it("a hang that is followed by more rounds is still reported as a hang, not as the time running out", () => {
		const r = run((f) => writeFileSync(join(f, "packhang-usertrust-verify"), "120"), {
			SHRINKWRAP_LIST_BUDGET_S: "5",
			SHRINKWRAP_PACK_S: "2",
			SHRINKWRAP_WAIT_S: "30",
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error::usertrust-verify@\S+: the registry did not answer a request/);
		assert.doesNotMatch(r.out, /usertrust-verify@\S+: the registry did not serve/);
	});

	it("a failure that is not waited out stops the round at once, and the packages it cut short say so with the time that was in force", () => {
		const r = run((f) => writeFileSync(join(f, "packerr-usertrust-verify"), "EINTEGRITY"), {
			SHRINKWRAP_LIST_BUDGET_S: "600",
			SHRINKWRAP_WAIT_S: "30",
		});
		assert.equal(r.status, 1, r.out);
		assert.doesNotMatch(
			r.calls,
			/^pack usertrust-(openclaw|server|acs-adapter|ui)@/m,
			"nothing after the failure was tried",
		);
		assert.match(
			r.out,
			/::error::usertrust-openclaw@\S+: was not tried: the wait stopped after \d+ s, on the failure of usertrust-verify/,
		);
		assert.doesNotMatch(r.out, /within 600 s/);
	});

	it("an error that is not 'not found' (an integrity failure) fails at once, naming the package, and is not waited out", () => {
		const r = run((f) => writeFileSync(join(f, "packerr-usertrust-ui"), "EINTEGRITY"), {
			SHRINKWRAP_LIST_BUDGET_S: "600",
			SHRINKWRAP_WAIT_S: "30",
		});
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			/::error::usertrust-ui@\S+: npm pack failed with an error that is not 'not found yet'.*EINTEGRITY/,
		);
		assert.equal(r.calls.match(/^pack usertrust-ui@/gm)?.length, 1, "tried once, not retried");
		assert.doesNotMatch(r.calls, /^(view|install) /m);
	});

	it("fails loudly when the registry does not set _hasShrinkwrap, and still checks the other package", () => {
		const r = run((f) => writeFileSync(join(f, "flag-usertrust-ui"), "false"));
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			/::error::usertrust-ui@\S+: the registry reports _hasShrinkwrap=false after 2 tries/,
		);
		assert.match(r.out, /HONOURED usertrust-server/);
		assert.match(r.sum, /FAILED/);
		assert.match(r.sum, /Correct that claim today/);
	});

	it("fails when the registry's tarball carries another shrinkwrap than the commit gives", () => {
		const r = run((f) =>
			writeFileSync(join(f, "served-usertrust-server.json"), moved("usertrust-server").sw),
		);
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			/::error::usertrust-server@\S+: the registry's npm-shrinkwrap\.json is not the one HEAD gives/,
		);
	});

	it("fails when the registry's tarball carries no shrinkwrap", () => {
		const r = run(
			(f) =>
				writeFileSync(join(f, "served-usertrust-ui.json"), "") ||
				execFileSync("mv", [join(f, "served-usertrust-ui.json"), join(f, "gone.json")]),
		);
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			/::error::usertrust-ui@\S+: the registry's tarball carries no npm-shrinkwrap\.json/,
		);
	});

	it("fails when a clean install by name places the tree otherwise", () => {
		const { sw, place } = moved("usertrust-server");
		const r = run((f) => writeFileSync(join(f, "installed-usertrust-server.json"), sw));
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /NOT-HONOURED usertrust-server: 1 of/);
		assert.match(
			r.out,
			new RegExp(`node_modules/usertrust-server/${place.replaceAll("/", "\\/")}: want`),
		);
		assert.match(
			r.out,
			/::error::usertrust-server@\S+: a clean install by name does not place the tree as its shrinkwrap writes it/,
		);
	});
});
