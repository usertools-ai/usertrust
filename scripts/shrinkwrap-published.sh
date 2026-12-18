#!/bin/bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Usertools, Inc.
#
# shrinkwrap-published.sh <version> <commit>: after a release is published, checks that the registry
# serves usertrust-server and usertrust-ui with the dependency tree the release claims they ship
# (docs/releasing.md, "The shipped dependency tree"). The publish workflow runs it in its
# `shipped-tree` job, after `publish`; run it by hand with a version and its tag (v<version>).
# Before anything is read, the registry must serve ALL SIX packages at this version: the tarball of
# each is fetched (`npm pack <name>@<version>`, checked against the registry's integrity), and a
# package the registry answers "not found" for is tried again every $SHRINKWRAP_WAIT_S seconds, for
# $SHRINKWRAP_LIST_BUDGET_S seconds in all (a wall-clock deadline: each fetch gets the time that
# remains, at most $SHRINKWRAP_PACK_S seconds, and is killed at its limit, so a registry that hangs
# is named as one inside the bound). Any other failure (integrity, authentication) is reported at
# once and not waited out. A fresh publish's metadata can show a version before its tarball is
# served (the v6.0.0 run read the tarball at once and got a 404 for a package that was published).
# Then, for each of usertrust-server and usertrust-ui, all three of these must hold:
#  1. the registry reports `_hasShrinkwrap: true` for <name>@<version>. npm honours a dependency's
#     npm-shrinkwrap.json only when that flag is set. A fresh publish can take a while to appear,
#     so the flag is polled ($SHRINKWRAP_TRIES times, $SHRINKWRAP_WAIT_S apart);
#  2. the registry's tarball (the one fetched above) carries an npm-shrinkwrap.json byte-identical to
#     `release.sh shrinkwrap <commit>`, and every entry of it names its bytes: one sha256, sha384 or sha512 digest (or several) as its `integrity`, on each,
#     except the lockstep packages at <version> with their registry address (`shrinkwrap-acceptance.mjs
#     hashes`, the documented exception);
#  3. a clean install by name, into an empty directory with its own cache and --ignore-scripts,
#     places the tree exactly as that shrinkwrap writes it, place by place and both ways
#     (`shrinkwrap-acceptance.mjs placed`).
# Both packages are always checked, unless the six are not all served. Any failure prints ::error:: lines, writes the job summary,
# and exits 1: the release's CHANGELOG claim is then wrong and gets a correction the same day.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
VERSION=${1:?usage: shrinkwrap-published.sh <version> <commit>}
COMMIT=${2:?usage: shrinkwrap-published.sh <version> <commit>}
NPM=${SHRINKWRAP_NPM:-npm}
TRIES=${SHRINKWRAP_TRIES:-30}
WAIT_S=${SHRINKWRAP_WAIT_S:-10}
LIST_BUDGET_S=${SHRINKWRAP_LIST_BUDGET_S:-600}
PACK_S=${SHRINKWRAP_PACK_S:-60}
HELP="node scripts/shrinkwrap-acceptance.mjs"
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/shrinkwrap-published.XXXXXX")
bad=()

summary() { [ -n "${GITHUB_STEP_SUMMARY:-}" ] && printf '%s\n' "$*" >>"$GITHUB_STEP_SUMMARY"; return 0; }
broken() { # broken <pkg> <why>: one failed check, reported now and in the verdict
	echo "::error::$1@$VERSION: $2"
	bad+=("$1@$VERSION: $2")
}
attempt() { # attempt <n> <command...>: the command, up to n times, 5 s apart (a registry hiccup is not a verdict)
	local n=$1 i
	shift
	for ((i = 1; i <= n; i++)); do
		"$@" && return 0
		[ "$i" -lt "$n" ] && sleep "$((WAIT_S < 5 ? WAIT_S : 5))"
	done
	return 1
}

# fetch_one <npm name>: its tarball from the registry, into $work/pack/<name>, within the time that
# remains of $deadline and at most $PACK_S seconds, with no retry of npm's own. It writes the outcome
# to $work/pack/<name>/kind: served; notfound (a 404, or ETARGET, which is how npm reports a version
# the registry's metadata does not list yet: not served yet); hang (killed at its limit); error
# (anything else: an integrity or authentication failure is not waited out); late (no time was left,
# and nothing was tried before; a kind already written is kept).
fetch_one() {
	local dir=$work/pack/$1 left lim rc
	mkdir -p "$dir"
	left=$((deadline - SECONDS))
	if [ "$left" -le 0 ]; then
		[ -f "$dir/kind" ] || echo late >"$dir/kind"
		return 1
	fi
	lim=$((left < PACK_S ? left : PACK_S))
	(cd "$dir" && npm_config_fetch_retries=0 npm_config_fetch_timeout=$((lim * 1000)) \
		perl -e 'alarm shift; exec @ARGV or exit 127' "$lim" "$NPM" pack "$1@$VERSION" >/dev/null 2>"$dir/pack.err")
	rc=$?
	if [ "$rc" -eq 0 ]; then
		echo served >"$dir/kind"
	elif [ "$rc" -eq 142 ]; then
		echo "no answer within ${lim} s" >"$dir/pack.err"
		echo hang >"$dir/kind"
	elif /usr/bin/grep -q -E 'E404|404 Not Found|code 404|ETARGET|No matching version found' "$dir/pack.err"; then
		echo notfound >"$dir/kind"
	else
		echo error >"$dir/kind"
	fi
	[ "$rc" -eq 0 ]
}

check() { # check <dir under packages/>
	local d=$1 pkg flag i into
	pkg=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).name)' "packages/$d/package.json") || {
		broken "$d" "its name could not be read"
		return
	}
	# 1. The flag npm reads.
	flag=""
	for ((i = 1; i <= TRIES; i++)); do
		flag=$("$NPM" view "$pkg@$VERSION" _hasShrinkwrap 2>/dev/null) && [ "$flag" = true ] && break
		[ "$i" -lt "$TRIES" ] && sleep "$WAIT_S"
	done
	if [ "$flag" != true ]; then
		broken "$pkg" "the registry reports _hasShrinkwrap=${flag:-absent} after $TRIES tries, so npm would not install its shrinkwrap"
		return
	fi
	echo "$pkg@$VERSION: _hasShrinkwrap=true"
	# 2. The shipped file is the one the commit gives.
	if ! bash scripts/release.sh shrinkwrap "$COMMIT" "$d" "$VERSION" >"$work/$d.expected.json"; then
		broken "$pkg" "release.sh shrinkwrap $COMMIT $d $VERSION failed"
		return
	fi
	if ! tar -xOzf "$work/pack/$pkg/$pkg-$VERSION.tgz" package/npm-shrinkwrap.json >"$work/$d.shipped.json" 2>/dev/null; then
		broken "$pkg" "the registry's tarball carries no npm-shrinkwrap.json"
		return
	fi
	if ! cmp -s "$work/$d.shipped.json" "$work/$d.expected.json"; then
		broken "$pkg" "the registry's npm-shrinkwrap.json is not the one $COMMIT gives"
		return
	fi
	local hashed
	if hashed=$($HELP hashes "$work/$d.shipped.json" "$VERSION" $names); then
		printf '%s\n' "$hashed"
	else
		printf '%s\n' "$hashed"
		broken "$pkg" "its npm-shrinkwrap.json has an entry this release does not accept (no integrity and not a lockstep package, or an integrity that is not one sha256, sha384 or sha512 digest, or several: see the lines above)"
		return
	fi
	echo "$pkg@$VERSION: the registry's npm-shrinkwrap.json is the one $COMMIT gives ($(wc -c <"$work/$d.shipped.json" | tr -d ' ') bytes)"
	# 3. A user's install places it as written.
	into=$work/$d.install
	mkdir -p "$into"
	printf '{"name":"shipped-tree","private":true}\n' >"$into/package.json"
	if ! attempt 3 bash -c 'cd "$1" && "$2" install --ignore-scripts --no-audit --no-fund --cache "$1.cache" "$3" >"$1.log" 2>&1' _ "$into" "$NPM" "$pkg@$VERSION"; then
		broken "$pkg" "a clean install by name failed: $(tail -c 600 "$into.log" | tr '\n' ' ')"
		return
	fi
	local out
	if out=$($HELP placed "$into" "$pkg" "$work/$d.shipped.json"); then
		printf '%s\n' "$out"
	else
		printf '%s\n' "$out"
		broken "$pkg" "a clean install by name does not place the tree as its shrinkwrap writes it"
	fi
}

# 0. All six are served before any is read.
names=$(bash scripts/release.sh names) || {
	echo "::error::release.sh names failed"
	exit 2
}
missing=$names
started=$SECONDS
deadline=$((started + LIST_BUDGET_S))
stoppedby=""
while :; do
	still=""
	for pkg in $missing; do
		still="$still $pkg"
		if [ -n "$stoppedby" ]; then # a failure that is not waited out: the rest of the round is not tried
			mkdir -p "$work/pack/$pkg"
			[ -f "$work/pack/$pkg/kind" ] || echo skipped >"$work/pack/$pkg/kind"
			continue
		fi
		if fetch_one "$pkg"; then
			still=${still% $pkg}
		elif [ "$(cat "$work/pack/$pkg/kind")" = error ]; then
			stoppedby=$pkg
		fi
	done
	missing=${still# }
	[ -z "$missing" ] || [ -n "$stoppedby" ] && break
	left=$((deadline - SECONDS))
	[ "$left" -gt 0 ] || break
	sleep "$((WAIT_S < left ? WAIT_S : left))"
done
if [ -n "$missing" ]; then
	waited=$((SECONDS - started))
	for pkg in $missing; do
		err=$(tail -c 300 "$work/pack/$pkg/pack.err" 2>/dev/null | tr '\n' ' ')
		if [ -n "$stoppedby" ]; then
			cut="the wait stopped after ${waited} s, on the failure of $stoppedby"
		else
			cut="the ${LIST_BUDGET_S} s wait ran out"
		fi
		case $(cat "$work/pack/$pkg/kind") in
		error) broken "$pkg" "npm pack failed with an error that is not 'not found yet', so it was not waited out: $err" ;;
		hang) broken "$pkg" "the registry did not answer a request for its tarball within the limit ($err); $cut" ;;
		skipped | late) broken "$pkg" "was not tried: $cut" ;;
		*) broken "$pkg" "the registry did not serve its tarball: $err ($cut)" ;;
		esac
	done
else
	echo "all six packages are served at $VERSION"
	for d in server ui; do check "$d"; done
fi

if [ "${#bad[@]}" -gt 0 ]; then
	summary "### The shipped dependency tree check FAILED for v$VERSION"
	summary ""
	for b in "${bad[@]}"; do summary "- $b"; done
	summary ""
	summary "The CHANGELOG says installs of usertrust-server and usertrust-ui get exactly the tested tree. Correct that claim today (docs/releasing.md, \"The shipped dependency tree\")."
	echo "::error::the registry does not serve the shipped tree v$VERSION claims (${#bad[@]} failed); correct the CHANGELOG claim today"
	exit 1
fi
summary "### The shipped dependency tree: usertrust-server and usertrust-ui@$VERSION are served and installed as their shrinkwraps write them"
echo "OK: usertrust-server and usertrust-ui@$VERSION are served and installed as their shrinkwraps write them"
