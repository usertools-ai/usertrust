#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.
//
// Helpers for scripts/shrinkwrap-acceptance.sh (CI only; see that file).
//
//   placed <install dir> <package name> <npm-shrinkwrap.json>
//       did npm install <package name>'s dependency tree EXACTLY as that shrinkwrap writes it? Each
//       entry at place P must be installed at node_modules/<package name>/P with its version, and
//       nothing else may be installed under node_modules/<package name>/node_modules (both ways,
//       place by place). Prints HONOURED or NOT-HONOURED with each difference; exit 0 / 1.
//   hashes <npm-shrinkwrap.json> <version> <lockstep name>...
//       does every entry name its bytes? Each entry must carry an `integrity`, with ONE exception,
//       the documented one: one of the named lockstep packages at <version>, with the
//       registry address of its tarball and no `integrity` (docs/releasing.md, "The shipped
//       dependency tree": its tarball is assembled in the same release, so its digest cannot be
//       known when the shrinkwrap is written). Prints HASHED or UNHASHED with each entry; exit 0 / 1.
//   where <install dir> <name>
//       prints every place <name> is installed at, with its version (for the log)
//   candidate <npm-shrinkwrap.json>
//       prints "<place> <name> <range>" for each third-party entry, with the range its requirer asks
//       for (a control picks one it can move to another published version)
//   mutate <npm-shrinkwrap.json> <place> <version> <resolved> <integrity>
//       rewrites that one entry in place
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ours = (name) => name === "usertrust" || name.startsWith("usertrust-");
const nameOf = (place) => place.slice(place.lastIndexOf("node_modules/") + "node_modules/".length);
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const installedTree = (dir) => read(`${dir}/node_modules/.package-lock.json`).packages;

function placed(dir, pkg, file) {
	const want = read(file).packages;
	const got = installedTree(dir);
	const base = `node_modules/${pkg}`;
	const diffs = [];
	let n = 0;
	for (const [place, entry] of Object.entries(want)) {
		if (!place) continue;
		n++;
		const at = `${base}/${place}`;
		const have = got[at]?.version;
		if (have !== entry.version)
			diffs.push(`${at}: want ${entry.version}, installed ${have ?? "nothing"}`);
	}
	for (const [at, entry] of Object.entries(got)) {
		if (!at.startsWith(`${base}/node_modules/`)) continue;
		if (!want[at.slice(base.length + 1)])
			diffs.push(`${at}@${entry.version}: installed, not in the shrinkwrap`);
	}
	if (n === 0) diffs.push("the shrinkwrap has no entries: nothing was compared");
	if (diffs.length === 0) {
		console.log(`HONOURED ${pkg}: all ${n} entries at their places, nothing else beneath it`);
		return 0;
	}
	console.log(`NOT-HONOURED ${pkg}: ${diffs.length} of ${n} entries differ`);
	for (const d of diffs.slice(0, 40)) console.log(`  ${d}`);
	return 1;
}

const REGISTRY = "https://registry.npmjs.org";
/**
 * The `integrity` this check accepts: one or more whitespace-separated digests, each `sha256-`, `sha384-` or `sha512-`
 * followed by a digest of that algorithm's length (32, 48 or 64 bytes) in canonical, padded base64. Some strings npm's `ssri.parse` reads as no hash at all (`x`, a run of spaces, `sha512-`), and pacote
 * then checks nothing, so such an entry would install unverified. This pattern is stricter than npm: it also refuses
 * strings npm reads (`sha1-` and `md5-` digests, a stray token beside a good one). Every integrity in the shipped
 * shrinkwraps of 6.0.0 is sha512, so any other algorithm or a stray token is a change worth stopping on.
 */
const DIGEST = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/;
const DIGEST_BYTES = { sha256: 32, sha384: 48, sha512: 64 };
const isToken = (t) => {
	const m = DIGEST.exec(t);
	if (!m) return false;
	const bytes = Buffer.from(m[2], "base64");
	return bytes.length === DIGEST_BYTES[m[1]] && bytes.toString("base64") === m[2];
};
const isDigest = (s) => {
	const tokens = s.trim().split(/\s+/);
	return tokens.length > 0 && tokens.every(isToken);
};
function hashes(file, version, ...lockstep) {
	const entries = Object.entries(read(file).packages).filter(([place]) => place);
	const bad = [];
	let exempt = 0;
	for (const [place, entry] of entries) {
		if (typeof entry.integrity === "string" && isDigest(entry.integrity)) continue;
		const name = nameOf(place);
		const url = `${REGISTRY}/${name}/-/${name.split("/").pop()}-${version}.tgz`;
		if (entry.integrity !== undefined && entry.integrity !== "")
			// Present but not a digest this release accepts: no exemption, a lockstep entry carries none.
			bad.push(
				`${place}: its integrity is not one sha256, sha384 or sha512 digest, or several, which this release requires`,
			);
		else if (lockstep.includes(name) && entry.version === version && entry.resolved === url)
			exempt++;
		else
			bad.push(
				`${place}: no integrity, and it is not a lockstep package at ${version} with its registry address`,
			);
	}
	if (bad.length === 0) {
		console.log(
			`HASHED: ${entries.length - exempt} of ${entries.length} entries carry an integrity, the other ${exempt} are lockstep packages at ${version}`,
		);
		return 0;
	}
	console.log(
		`UNHASHED: ${bad.length} of ${entries.length} entries do not carry the digest this release requires`,
	);
	for (const b of bad.slice(0, 40)) console.log(`  ${b}`);
	return 1;
}

function where(dir, name) {
	const got = installedTree(dir);
	const at = Object.entries(got).filter(([k]) => k && nameOf(k) === name);
	if (at.length === 0) console.log(`${name}: not installed`);
	for (const [k, e] of at) console.log(`${name}: ${k} @ ${e.version}`);
	return 0;
}

function candidate(file) {
	const P = read(file).packages;
	for (const [place, entry] of Object.entries(P)) {
		const name = nameOf(place);
		if (!place || ours(name) || !entry.version) continue;
		// The requirer: the nested parent, else the root, else the first entry that depends on it.
		const i = place.lastIndexOf("/node_modules/");
		const parent = i >= 0 ? place.slice(0, i) : "";
		const req = [P[parent], ...Object.values(P)].find((e) => e?.dependencies?.[name]);
		if (req) console.log(`${place} ${name} ${req.dependencies[name]}`);
	}
	return 0;
}

function mutate(file, place, version, resolved, integrity) {
	const sw = read(file);
	if (!sw.packages[place]) {
		console.log(`no entry ${place}`);
		return 1;
	}
	sw.packages[place] = { ...sw.packages[place], version, resolved, integrity };
	writeFileSync(file, `${JSON.stringify(sw, null, 2)}\n`);
	return 0;
}

const runAsCommand = (() => {
	try {
		return (
			process.argv[1] !== undefined &&
			import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
		);
	} catch {
		return false;
	}
})();
if (runAsCommand) {
	const [cmd, ...a] = process.argv.slice(2);
	const fn = { placed, hashes, where, candidate, mutate }[cmd];
	if (!fn) {
		console.error(
			"usage: shrinkwrap-acceptance.mjs placed <dir> <pkg> <shrinkwrap> | hashes <shrinkwrap> <version> <lockstep name>... | where <dir> <name> | candidate <shrinkwrap> | mutate <shrinkwrap> <place> <version> <resolved> <integrity>",
		);
		process.exit(2);
	}
	process.exitCode = fn(...a);
}
