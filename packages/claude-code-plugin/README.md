# usertrust

Spend governance for Claude Code, in two parts that work alone or together:

- **[A daily limit](#daily-limit-no-server-needed), with no server, account or key.** Type one
  number. Claude Code shows what each reply cost, and asks you when today's total reaches it.
- **Metering against a server you run.** The rest of this page. It does nothing until you
  [configure it](#quickstart-against-usertrust-server).

With a server configured, every tool call gets a two-phase spend
authorization against a [usertrust-server](../server) you host, and the session's
REAL token usage — per model, per subagent — is settled from Claude Code's own
transcripts. PreToolUse reserves a hold that covers the usage recorded since the
last one plus the upcoming tool, PostToolUse settles that hold at the real counts,
and Stop/SubagentStop — and SessionEnd, when the session ends — post
whatever no hold carried and terminate anything left hanging. Nothing is routed
through usertrust: it only reads what Claude Code already recorded.

**Watch-only by default.** With a server configured, the plugin still blocks no tool call. A call
the server refuses (over budget, denied by policy, or cut off as an anomaly) is
written down as one that would have been blocked, and a call that could not be
metered (the server is unreachable, say) as a gap. Set `"mode": "enforce"` in the
[configuration file](#configuration-file) (or `UT_CC_MODE=enforce` when you run without
one) to block — see [Modes](#modes-watch-only-by-default). **In no mode does it approve a
call:** it can only deny, or ask you when you set a daily limit, so Claude Code's own permission
settings decide every call it lets through, exactly as they would without it.

## Install

```
/plugin install usertrust --marketplace usertools-ai/usertrust
```

This needs Claude Code v2.1.275 or later. If the marketplace is not added yet, Claude Code shows the
source and asks you to confirm before adding it; it then opens the plugin's details so you choose a
scope (user, project or local). It does not install silently. From a shell, the same line is
`claude plugin install usertrust --marketplace usertools-ai/usertrust` (v2.1.292 or later, with no
confirmation step). On an older Claude Code, add the marketplace first:

```
/plugin marketplace add usertools-ai/usertrust
/plugin install usertrust@usertrust
```

**Upgrading from `usertools` or `usertrust-claude-code`?** This plugin was renamed to `usertrust`
(it was `usertools` from 3.0.0, and `usertrust-claude-code` before). Claude Code treats a
renamed plugin as a new one, so **an existing install does not update itself to the new name**.
Uninstall the old one, then install the new one:

```
/plugin uninstall usertools@usertrust
/plugin install usertrust --marketplace usertools-ai/usertrust
```

(`/plugin uninstall usertrust-claude-code@usertrust` if that is the name you have.) With both
installed, every tool call reserves budget twice, and some versions of `usertrust-claude-code` can
charge twice, until you remove the old one. With a server configured, `usertrust` always meters, and when an older copy looks
ENABLED in your settings (or it cannot tell), SessionStart opens with a warning naming the settings
file. Your configuration file, state directory (`~/.claude/usertrust-cc`, or `UT_CC_STATE_DIR`) and
server settings are unchanged by the rename: none of them is keyed by the plugin's name, so pending
holds and cursors stay where they are.

Already on `usertrust`? See [Updating](#updating) below.

## Daily limit (no server needed)

Claude Code asks for the plugin's two settings when you enable it in a session, and keeps them as rows
in `/config`. An install from a shell does not ask, so give the limit there (Claude Code v2.1.292 or
later):

```
claude plugin install usertrust --marketplace usertools-ai/usertrust --config daily_limit=20
```

| Setting | Default | Meaning |
| --- | --- | --- |
| Daily limit in US dollars | empty | Claude Code asks you when today's total reaches this amount. Empty or 0 is no limit, and it never asks. |
| Show the cost after each reply | on | One line after each reply. |

After a reply:

```
usertrust: this reply $0.03 · today $4.12 of $20.00 · at API prices
```

When today's total has reached the limit, the next action shows this in Claude Code's permission prompt:

```
usertrust: Claude Code has used $20.14 today at API prices. Your daily limit is $20.00. Yes allows this action and raises today's limit to $40.00. No stops this action.
```

- **Yes** raises the limit for the rest of the day, in every session. It adds your daily limit once, or
  as many times as it takes to be above the total. The raise ends at midnight.
- **No** stops that action, and Claude Code waits for you to say what to do instead. The limit stays as it
  was, so the next action asks again.
- A new amount in `/config` applies to the next action.
- It asks in every permission mode, `bypassPermissions` included.

**It is a reminder, not a security control.** It checks between actions, so the total can pass the limit:

- The check can run one action behind. Claude Code may write down what a reply cost only after that
  reply's action was checked. The cost then counts from the next check on.
- A reply that uses no tool is not asked about.
- With nobody there to answer (`claude -p`), Claude Code refuses an action that asks.
- When part of today's cost cannot be read, it counts and asks on the rest, and says once in the session
  that the total may be too low. When it cannot count at all, it asks nothing and stops nothing, and
  says that once in the session. If it cannot write its own files either, it says so after each reply.
- It does not ask about Claude's own questions to you, or about a subagent handing its report back.

**What it counts.** The tokens Claude Code wrote in its transcripts today, in your local time, for every
session on this computer that ran with this plugin while a limit was set or the cost line was on,
subagents included. A response counts once, however many lines or sessions hold it, on the day it began. The dollars are API list prices from a table in the
plugin. They are not a bill, and on a subscription they are not what you pay. A model the table does not know is counted at the
highest price in it, and every figure it is part of starts with `~`. Each web search adds its fee, $10 per
1,000 searches. Not counted: the extra price of fast speed, a service tier or an inference region, and any
request Claude Code does not write to a transcript. The request its WebSearch tool makes is one of those:
the search's fee is counted, but not the tokens that request used.

Nothing leaves your computer. Costs, message and tool call ids, and transcript paths are kept in
`~/.local/state/usertrust/daily-limit/`, readable only by you. When the plugin next runs on a new day,
it removes records more than seven days old.

With a server configured as well, both parts work. If the server refuses an action that the daily limit
also asks about, the refusal wins.

## Updating

If `claude plugin list` shows `usertrust`, update it by that name. From a shell:

```
claude plugin marketplace update usertrust
claude plugin update usertrust@usertrust
```

On Claude Code before v2.1.281, add `--scope project` or `--scope local` if you installed the plugin at that scope; without it the update looks only at user scope.

Run them one at a time and restart Claude Code afterwards: the new version loads in the next session.
Refreshing the marketplace first is a precaution: an older Claude Code may not refresh it inside `plugin update`.
When nothing newer has been released, the update reports that the plugin is already at the latest version.

After the rename, updating by an old name (`claude plugin update usertools@usertrust`, or
`usertrust-claude-code@usertrust`) does not work. If `claude plugin list` still shows one of those,
follow the rename note under [Install](#install) instead. Your configuration file and state directory stay
where they are across an update.

## Help

- No cost line after a reply: check in /config that "Show the cost after each reply" is on.
- A figure starts with `~`: the plugin doesn't know that model's price and used its highest one.
- It never asks: check that the daily limit is above 0. A reply that uses no tool is not asked about.
- Questions and bugs: https://github.com/usertools-ai/usertrust/issues
- Security problems: security@usertrust.ai
- Privacy: https://usertools.ai/privacy

## Quickstart (against usertrust-server)

1. Generate a tenant key (high-entropy secret — this is an API-key model, not a password):
   `openssl rand -hex 32`
2. Add its SHA-256 hash to your `usertrust-server` config and start the server.
3. Create the configuration file. Its format, and the requirements on its path, owner and mode, are in [Configuration file](#configuration-file); a file that fails them runs the session in watch-only mode with no requests sent. The minimal file has every required field, not only `url` and `key`:

One block does it all, so copy it whole.

- **The home directory comes from your account.** The plugin accepts a configuration file only under `.config/usertrust/` in your account's home directory as the system records it (`os.userInfo().homedir`). That is not necessarily `$HOME` or `~`, which can differ under `sudo` and in some containers. The block asks Node for that directory, so every path below uses it.
- **`stateDir` must be an absolute path.** JSON expands nothing, so the shell puts the directory in.
- **The key is never readable by others, even for a moment.** The key is written into a new file that `mktemp` creates owner-only (mode 600), which then replaces any earlier `claude-code.json` in one `mv`. So the key never sits in a file others can read, even when an earlier file was readable (`umask` covers only new files, so writing into an existing file with `cat >` would keep its old mode). If the block is interrupted, the leftover `claude-code.json.XXXXXX` is owner-only too; delete it. The directory is created owner-only, and `chmod` also tightens one that already existed.

```sh
UT_HOME=$(node -p "require('os').userInfo().homedir")
UT_DIR="$UT_HOME/.config/usertrust"
(umask 077 && mkdir -p "$UT_DIR") && chmod 700 "$UT_DIR"
UT_TMP=$(mktemp "$UT_DIR/claude-code.json.XXXXXX") && cat > "$UT_TMP" <<EOF && mv -f "$UT_TMP" "$UT_DIR/claude-code.json"
{
  "url": "http://127.0.0.1:4519",
  "key": "<the key from step 1>",
  "mode": "watch",
  "stateDir": "$UT_HOME/.claude/usertrust-cc"
}
EOF
export UT_CC_CONFIG="$UT_DIR/claude-code.json"
```

The `export` is optional for this one path: with `UT_CC_CONFIG` unset, the plugin reads `~/.config/usertrust/claude-code.json` in your account's home whenever anything is there (see [Where the settings come from](#where-the-settings-come-from)).

If the file is in the wrong place, or has the wrong owner or mode, the plugin refuses it. The session then runs watch-only with no key and sends nothing, and the first line Claude Code shows says why: `usertrust: watch-only and key-less — the config file UT_CC_CONFIG names was refused (config: anchor refused (missing)) …`. That is what a file written under a `$HOME` that is not your account's home produces. See [Configuration file](#configuration-file).

4. Start Claude Code. Each session opens with a line naming the mode, for example
   `usertrust: watch-only — nothing is blocked. …`. To block over-budget tool
   calls instead, set `"mode": "enforce"` in the configuration file before launching it — after
   watching for a while first: see [From watching to enforcing](#from-watching-to-enforcing).

**Environment variables instead.** You can export `UT_SERVER_URL` and `UT_SERVER_KEY` (and the other `UT_*` variables under [Environment variables](#environment-variables)) before launching Claude Code, and skip the file. The configuration file is preferred: a project's settings can set environment variables for every hook, so a session configured that way is more exposed to them.

## Environment variables

These are read only when no configuration file is used: `UT_CC_CONFIG` is not set,
and nothing is at `~/.config/usertrust/claude-code.json` in your account's home.
Otherwise the plugin reads every setting from one file instead: see
[Where the settings come from](#where-the-settings-come-from).
Either way, a session reads its settings once, at its first hook: see
[One session, one set of settings](#one-session-one-set-of-settings).

| Variable             | Default                  | Meaning                                          |
| -------------------- | ------------------------ | ------------------------------------------------ |
| `UT_CC_CONFIG`       | unset                    | Path of a [configuration file](#configuration-file); when set, even empty, none of the variables below is read. Unset, the conventional file is read if there is one |
| `UT_SERVER_URL`      | `http://127.0.0.1:4519`  | Base URL of your usertrust-server; requests go to its origin and path, without a trailing `/`, query or fragment |
| `UT_SERVER_KEY`      | (empty)                  | Tenant bearer key                                |
| `UT_CC_MODE`         | `watch`                  | `enforce` (matched case-insensitively) blocks over-budget calls; any other value is watch-only (see [Modes](#modes-watch-only-by-default)) |
| `UT_CC_UNIT`         | unset                    | The principal's `unit`, e.g. `platform` (see *Attribution*) |
| `UT_CC_ROLE`         | unset                    | The principal's `role`, e.g. `release-engineer` (see *Attribution*) |
| `UT_CC_USAGE`        | `transcript`             | `estimate` settles per-call estimates only: it reads the transcript tail for the model id only; usage is always estimated |
| `UT_CC_STATE_DIR`    | `~/.claude/usertrust-cc` | Pending holds, and what was already posted (keep it; see below) |
| `UT_CC_HOLD_GRACE_MS` | `60000`                 | How much longer than a Bash call's timeout its hold is asked to live, in ms, 0 to 3 600 000 (see [Long tool calls](#long-tool-calls)) |
| `UT_CC_SEND_CONTENT` | `1`                      | `0` sends `{"redacted":true}` instead of content |
| `UT_CC_JOB_TYPE_INSTRUCTION` | unset           | `1` asks the agent to type its jobs at SessionStart (off by default; see [job types](#job-tagging-what-did-each-job-cost)) |
| `UT_FAIL_OPEN`       | unset                    | Enforce mode only: `1` lets tool calls through when governance is down |

> **Caution:** `UT_SERVER_URL` and `UT_SERVER_KEY` are read from the environment,
> and every PreToolUse authorization sends the tenant key (and tool input as
> message content) to that URL — point them only at a `usertrust-server` you host
> and control, never a third-party or untrusted endpoint. A project's settings can
> set environment variables for every hook, so prefer a
> [configuration file](#configuration-file), which no variable can redirect.

## Configuration file

Set `UT_CC_CONFIG` to the path of one JSON file, and the plugin reads every
setting from it:

```sh
export UT_CC_CONFIG="$(node -p "require('os').userInfo().homedir")/.config/usertrust/claude-code.json"
```

The path is built from your account's home directory (`os.userInfo().homedir`), not `$HOME`: the plugin anchors the file there, as the list below says.

```json
{
  "url": "http://127.0.0.1:4519",
  "key": "<the key from step 1>",
  "mode": "watch",
  "stateDir": "/Users/you/.claude/usertrust-cc"
}
```

| Field         | Required | Default             | Meaning (the variable it replaces)                        |
| ------------- | -------- | ------------------- | --------------------------------------------------------- |
| `url`         | yes      |                     | `http` or `https` base URL of your usertrust-server, with no user or password in it; requests go to its origin and path, without a trailing `/`, query or fragment (`UT_SERVER_URL`) |
| `key`         | yes      |                     | Tenant bearer key, visible ASCII (`UT_SERVER_KEY`)        |
| `mode`        | yes      |                     | `watch` or `enforce`, exactly (`UT_CC_MODE`)              |
| `stateDir`    | yes      |                     | Absolute path of the state dir (`UT_CC_STATE_DIR`)        |
| `failOpen`    | no       | `false`             | `true`: in enforce mode, calls proceed while governance is down (`UT_FAIL_OPEN`) |
| `sendContent` | no       | `true`              | `false` sends `{"redacted":true}` instead of content (`UT_CC_SEND_CONTENT`) |
| `usage`       | no       | `transcript`        | `estimate` settles per-call estimates only: it reads the transcript tail for the model id only; usage is always estimated (`UT_CC_USAGE`) |
| `unit`        | no       | unset               | The principal's `unit` (`UT_CC_UNIT`)                     |
| `role`        | no       | unset               | The principal's `role` (`UT_CC_ROLE`)                     |
| `holdGraceMs` | no       | `60000`             | A Bash call's hold life past its timeout, in ms, 0 to 3 600 000 (`UT_CC_HOLD_GRACE_MS`) |
| `jobTypeInstruction` | no | `false`            | `true` asks the agent to type its jobs at SessionStart (`UT_CC_JOB_TYPE_INSTRUCTION=1`) |

### Where the settings come from

The first of these that applies decides, for a new session:

1. **`UT_CC_CONFIG` is set**, even to an empty string: the file it names.
2. **Anything is at `~/.config/usertrust/claude-code.json`** in your account's home
   (the conventional file; only "no such file" means nothing is there, so a dangling
   link or an unreadable entry counts): that file.
3. **Any `UT_*` variable is set:** the `UT_*` variables, with the defaults above for the others.
4. **Otherwise nothing is configured:** the plugin contacts no server and records nothing for one, and only the
   [daily limit](#daily-limit-no-server-needed) works. A session that began with a server keeps it.

A configuration file that fails its checks is **refused**, the conventional file
included: the session runs watch-only and key-less, and the `UT_*` variables are never
used in its place. When a file wins and some `UT_*` variables are set too, SessionStart
says once which file it read and names the variables it ignored (names only, never
their values).

**With a configuration file, `UT_CC_CONFIG` set even to an empty string, the session is configured:**
every setting comes from the file, and no `UT_*` variable is read, nor
`CLAUDE_CONFIG_DIR` or `HOME` for the state dir. Fields the plugin does not know
are ignored. The file is accepted only if all of these hold:

- its path is absolute, and its real path is inside `.config/usertrust/` under
  your home **as the passwd database gives it**: `$HOME` and `XDG_CONFIG_HOME`
  are environment, so neither can move it;
- that directory's real path is its path (no symlinked component), and it is
  yours, writable by no one else;
- the file is not a link but a regular file, yours, with no group or other
  permission bits (`chmod 600`), and at most 64 KiB;
- it is a JSON object with every required field, and every field it has is valid.

**The environment never reaches a configured session's requests.** Its hooks send
from a child process that the plugin starts with no node options, in the working
directory `/`, and with nothing of the environment but Claude Code's own
`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`.
- Node and the C library can reroute or expose a request without any code: a proxy
  (`NODE_USE_ENV_PROXY`, `HTTP_PROXY`), a CA store (`NODE_TLS_REJECT_UNAUTHORIZED`,
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, …), OpenSSL's config, the resolver
  (`HOSTALIASES`, `LOCALDOMAIN`, `RES_OPTIONS`), or a variable no one has named
  yet. None of them applies to that child, so none of them is refused either.
- One consequence: a server behind a private CA is not supported, because the child
  does not see `NODE_EXTRA_CA_CERTS`.
- The child also checks its own environment: holding anything else, it refuses to
  run and sends nothing.
- SessionStart's one request, the check for `"job-type"` that decides whether the agent is
  asked to type its jobs (when `jobTypeInstruction` is on), is made from that same kind of child (the banner and everything else
  SessionStart prints stay with the parent). A child that cannot run or fails means no
  instruction, and the banner as before. An environment-configured session makes the request
  from the process itself, as it always sent.
- **Configured sessions do not run on Windows yet.** Windows adds `SYSTEMROOT`,
  `SYSTEMDRIVE` and `TEMP` to a child's environment, with the parent's values, and
  `SYSTEMROOT` decides where system libraries are found. So on Windows a configured
  session's hooks start no child, and say why: each tool call is a gap in watch
  mode, and blocked in enforce mode (with `failOpen`, let through as a gap). A
  session configured through the environment is unaffected.
- A hook whose child cannot start, or that fails in any other way, ends as an
  outage: in enforce mode PreToolUse blocks the call (with `failOpen`, lets it
  through as a gap), and every other case is a gap. It never exits 1, which Claude
  Code reads as a non-blocking error, letting the call run with no record.

**Anything else, an empty `UT_CC_CONFIG` included, runs the plugin watch-only and
key-less.** No request is sent to any server. Each tool call is recorded as a
`gap` with a fixed reason, such as `config: outside the anchor` or
`config: field "mode" invalid`, in `watch.jsonl` under that passwd home's
`.claude/usertrust-cc`, and the session's first line says why. It never falls
back to the environment, and never enforces. A reason names only the plugin's
own field names, never a value from the file (a JSON error quotes its input, and
an OS error can carry a path, so neither is passed on), and the session's first
line names no value from the file either. A note about a state file the plugin
cannot write still names that file's path, under the configured `stateDir`.

On Windows, where a file has no POSIX owner or mode bits, the owner and mode
checks are skipped; the location checks still apply.

**What this protects, and what it does not.** A project's settings can set
environment variables for every hook. One quiet line (`UT_SERVER_URL`,
`UT_CC_MODE`, `UT_CC_STATE_DIR`, …) could otherwise send your tenant key to
another server, switch the mode, turn content back on or move the state dir; a
configured session ignores all of them. It does not stop CODE from a project's
settings: a hook, or a variable that loads code (`NODE_OPTIONS`, `PATH`). That
code runs inside the hook's own process, and can read this file too. Only not
starting a session in a checkout you have not reviewed stops it. And an
environment can still point `UT_CC_CONFIG` at another valid file in the same
directory: keep only configs there you would accept for any session. A host
that should never block a tool call holds only `watch` configs.

### One session, one set of settings

**A session reads its settings once, at its first hook, and keeps them for its
life, a resumed session included.** This applies whether they come from the config
file or the environment. An edit applies to sessions started after it: a new url,
key, mode or state dir, or a key rotation. Claude Code can apply an environment
change to a running session, and the state dir holds the session's holds and the
record of what was already posted. A session moved to another state dir mid-way
lost holds it had made, and could post again, from a state dir that already
existed, usage it had already posted.

The settings are kept in a pin: `.local/state/usertrust/sessions/<session id>.json`
under your home as the passwd database gives it.
- It is a regular file of yours with no group or other permission bits, in
  directories that are yours and writable by no one else.
- It has no other place. A session whose passwd home cannot hold its pin is refused,
  below, whether it is configured through a file or the environment: a pin kept
  anywhere else could be the session's second, and charge its usage twice. That covers
  a user with no passwd entry (a container user, say), a passwd lookup that fails, a
  home that does not exist, and directories that fail these checks.
  - A lookup that fails for a moment refuses only the hooks that run meanwhile: the
    next one finds the session's pin again.
  - A pin is made only once a read of its name finds nothing there. A pin that is
    there but cannot be read refuses the hook, and is never made again.
- A configured session's pin holds the file's settings, key included: the key is in
  the config file already.
- An environment session's pin holds the key's hash, never the key. Each hook reads
  `UT_SERVER_KEY` afresh, and a key changed mid-session is refused, as
  `pin: key changed`: that hook sends nothing, and its call is recorded as a gap.
- A pin unused for 30 days is removed when a session starts. A session resumed
  at or after that removal, or whose pin you delete, is pinned again from the
  settings then current.
- A config file that is refused is not pinned: the next hook reads it again.
- **One exception: a DEAD environment pin is re-pinned at SessionStart.** A session
  pinned from the environment before the conventional file existed would otherwise
  stay unconfigured for its life, resumes included. Its pin is dead, and SessionStart
  re-pins it to the conventional file, only when ALL of these hold:
  - it was pinned with no key (`UT_SERVER_KEY` empty or unset);
  - `UT_CC_CONFIG` is unset and the conventional file is accepted now;
  - the session moved no money under it: in its state dir, there is no hold of the
    session, every one of its transcript cursors records nothing posted, accounted,
    unresolved or assigned, and `watch.jsonl` holds no record of it but `gap`,
    `pre-metering` and `no-transcript-agent`. Anything unreadable or of a shape not
    known counts as money that may have moved. A health answer
    (`capabilities/`) is not counted: it moves no money;
  - the file's `stateDir` is not the pin's own state dir, links resolved. The pin's own
    dir already records when the unconfigured session was first metered, so a re-pin
    there would post that session's earlier usage under the new key. This is the case
    with the quickstart file above whenever `HOME` is your account's home and
    `CLAUDE_CONFIG_DIR` is unset: such a session is warned, not re-pinned;
  - the file's `stateDir` holds nothing of the session yet: no `transcripts/since-session/<id>`
    stamp, no cursor of it under `transcripts/` and no hold of it. Such a stamp is older than
    the re-pin, so that dir would post the session's earlier usage under the new key, as the
    pin's own dir would. A dir that does not exist holds nothing; one that cannot be read
    counts as holding it.

  In order: the session's job log (`<stateDir>/jobs/<id>.jsonl`) is copied to the new
  state dir, so `usertrust-job` keeps its open job, and so are its `gap` records in
  `watch.jsonl`, each once, so `usertrust-job coverage` still lists a gap from before the
  re-pin. A line of the old `watch.jsonl` that cannot be read keeps the old pin, with that
  reason in the warning (never the line). That file is shared by every session pinned to that
  state dir and only grows, so one such line keeps every later re-pin from that state dir from
  happening, not just this session's: each such session is warned instead, and a new session
  uses the configuration file. Then the re-pin is appended to
  `.local/state/usertrust/repins/repins.jsonl` (the old pin, the new pin with its key
  hashed, the reason) while the old pin is still in place; then the old pin is kept
  aside under a second name, a hard link (`<id>.json.repinned.<time>.<random>`), and one rename puts the
  new pin in its place, so every other hook of the session reads a pin throughout. Then any job
  change appended to the old job log meanwhile (a `usertrust-job start` or `stop` that read the old
  pin) is copied too, whole lines only, and only while the new log holds nothing else. When it
  cannot be, a line the reader rejects is appended to the new log, so the session's calls from
  then on are recorded with `jobState: "invalid"` and `usertrust-job coverage` names the gap, and
  SessionStart warns: labelling jobs again takes a new session. If even that line cannot be
  written, SessionStart warns to run `usertrust-job.mjs start <job-id>` (or `stop`) again. The
  command itself reads the pin again after it writes, and exits 1, saying to run it again, when
  the pin moved. A hook already running under the old pin when the re-pin happens keeps writing
  to the old state dir: a gap, a deferral, a refusal, a job change. So `usertrust-job coverage`
  also reads each state dir a session was re-pinned from, through the re-pin's record, as it is
  when coverage runs. The session's gaps, deferrals and refusals there are placed like the pinned
  dir's own, and a job log there that gained a line after the re-pin, or a file there that cannot
  be read, is a named known gap.
  SessionStart says so once. The old state dir is left as it was. Nothing is posted
  twice: the new state dir starts metering at the session's next hook, and nothing
  the transcript holds from before it is posted there. If a step fails, the old pin
  stays, and SessionStart warns that the session is UNCONFIGURED and why; a re-pin
  that fails after its record is followed by a record naming it abandoned.
- **Any other environment pin is kept**, and while a configuration file would now be
  read SessionStart warns, first: `usertrust: WARNING: this session is UNCONFIGURED.`
  with the reason it is not re-pinned. Start a new session (not a resume) to use the file.

**A pin that cannot be used runs the hook key-less: it sends nothing, and records a
gap.** That covers a session id that is not a safe file name, a passwd home that
cannot hold the pin, a directory or file that fails these checks, a corrupt pin, and
a filesystem without hard links. The reason is one of `pin: session id refused`,
`pin: dir refused (<what>)` (`home` when there is no passwd home, or it cannot be
resolved), `pin: unreadable`, `pin: corrupt`, `pin: unwritable` and
`pin: no hard links`. The hook never sends with settings read afresh in the pin's
place, which could move the state dir.
- **Its mode is still the session's:** as the hook itself read it when the failure
  came after that read (a pin that could not be written, say), else as its
  environment or config file says now, or as its pin says for `pin: key changed`. An
  enforce session blocks every tool call (with `failOpen`, lets each through as a
  gap) and says so at session start: it never silently stops enforcing.
- **A refused config file names no mode,** so its session runs watch-only.

## Real usage: what is settled, and how

Claude Code records every API response's `usage` block (fresh input, cache read,
cache write, output — four disjoint counts) and its model in the session
transcript it passes to hooks as `transcript_path`. Subagents write their own
transcripts under `<session>/subagents/agent-<agentId>.jsonl`, beside a
`.meta.json` naming the agent type.

- **The hold is the settlement vehicle.** At PreToolUse the agent's new complete
  responses — those of the earliest one's model, the *window* — are assigned to the
  hold being authorized. The hold is sized to cover them PLUS the usual tool
  estimate, so the budget check before the call still covers the call — and never
  below their real cost, which would cap what the settle can post. On a server
  that publishes `authorize-cache-tiers`, each cache tier is estimated apart and
  held at its own rate, as settle prices it. On any other, the counts go in as one
  sum, held at the server's higher input/cache-write rate: never under the real
  cost, but well over it for a window heavy in cache reads (below). PostToolUse
  then SETTLES that hold, exactly once, at the window's real counts — on the
  normal path no hold is ever aborted. A call that does not complete, and one
  that is deferred and then resumed, leave that path: see the known limitation
  and the note on deferred calls in [Modes](#modes-watch-only-by-default). A tool call whose
  window is empty (a parallel call in the same response, say) is given back
  (below).
- **The remainder.** What no hold carried — another model's responses, a final
  answer with no tool call — is posted at SubagentStop (that subagent) and Stop
  (the parent and every subagent, so one whose SubagentStop never fired is still
  accounted), one authorize→settle per model. Before that, Stop SETTLES a leftover
  hold that has usage assigned (its tool was interrupted, but the model turn was
  billed); after it, Stop gives back the holds that have none.
- **The final answer.** Claude Code writes the transcript asynchronously, so at
  Stop the turn's final response may not be in it yet — and after the last turn
  no later hook would ever post it. So Stop and SubagentStop first wait, at most
  about 2 seconds, until the transcript holds the response their input names
  (`last_assistant_message`), and say so on stderr when they give up; SessionEnd
  then scans once more. Every post goes through the same claims, so what Stop
  posted is never posted again. A response that reaches the transcript only after
  that wait is not posted in a session that never fires SessionEnd (a crash, a
  kill), or whose SessionEnd runs out of its budget first (below).
- **SessionEnd has 1.5 seconds.** Claude Code gives SessionEnd hooks a 1.5 s
  budget by default, and a plugin's own hook `timeout` does not raise it
  ([hooks reference](https://code.claude.com/docs/en/hooks#sessionend)). The
  plugin sizes SessionEnd's work to that budget — its calls, its claims, and its
  wait for a Stop still holding an agent's lock (a fifth of the budget) — and
  gives up cleanly instead of being killed mid-write. Against a slow server it may
  post nothing, and a final answer that Stop could not find then goes unposted:
  an under-count, never a double charge. `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`
  (milliseconds) raises the budget, and the plugin uses up to 10 s of it. The
  `timeout` in hooks.json does not raise the budget: it bounds the hook once the
  variable has (before Claude Code v2.1.268, a hook without its own timeout kept
  1.5 s even then).
- **Empty holds are given back.** A hold no usage was assigned to (a parallel tool
  call in the same response, say) is RELEASED at PostToolUse: no charge, and not a
  failure. A server without `/v1/release` gets the old settle at zero usage, which
  costs its 1-unit settle floor.
- **What is counted.** One count per API response (`message.id`, which is
  one-to-one with the entry's `requestId`): the largest value of each count across
  its entries, so a response streamed over several entries is never added twice
  and a later entry can never lower it; a response still streaming waits, and one
  that never completes (an interrupted stream) is never posted.
  `cacheReadTokens` / `cacheWriteTokens` are sent separately from `inputTokens`, so
  each tier is priced at its own rate. The counts are the provider's own, so
  settles are `usageSource: "provider"`; the authorize carries
  `params.usageOrigin: "transcript"`.
- **The model, exactly as written.** The authorize names the response's model id
  verbatim (`llama3.3:70b`, `claude-sonnet-4@20250514`), because the server prices
  it by exact lookup — your `customRates` included. A response first written as
  Claude Code's `<synthetic>` placeholder is priced as the model a later entry of
  it names. An id that is not printable text (control or format characters,
  spaces, over 256 characters) is sent as `unknown`, never rewritten into another.
- **The model a hold names is the session's own.** A hold with no window (an
  estimate hold, a tool call with nothing new before it, and PostToolUse's fresh hold
  for an estimate hold that expired) names the model of the newest response in the
  agent's transcript, scanned back from its end, for the model id only (estimate mode
  included, whose usage is always estimated): only the file is always current. A
  newest response whose model is missing or not a usable id, a final line its newline
  has not yet ended (still being written, whatever it holds so far), a newest
  response line that does not parse (corrupt), a transcript that cannot be
  read or inspected (a line over the ingest's limit, or more scanned than it reads),
  all mean `unknown`. The file can lag the conversation (Claude Code writes it
  asynchronously), so a `PostModelSwitch` hook records each switch of the session's
  model (`to_model`, whenever it changes: a `/model`, an automatic fallback, a
  resume), and a newest response from before the latest switch that names another
  model means `unknown`, for every agent of the session; one dated after it is the
  transcript's to say. Each run of the hook keeps a record of its own, and switches
  recorded within 10 seconds of the newest are read together, since two runs that
  overlap can land out of order: when they name different models, the switch is
  ambiguous, and a hold that depends on it means `unknown`. A record counts only once its
  write completed: a run whose write failed (a full disk, say) leaves a mark that means
  `unknown`, never the previous record, until a later run's record completes. With no response to read, the hold names the model of the
  session's latest switch, else the one Claude Code reported at SessionStart (its
  `model`, which Claude Code may omit), but only for
  the main agent (it is the session's model, and a subagent may run a dearer one;
  nothing names a subagent's own model before its first response), and only while
  that is provably current: before the agent has read anything. After that a switch
  may have happened since, so a transcript gone or never named means `unknown`.
  usertrust-server prices `unknown` at the dearest rate it publishes and marks it as a
  fallback, so a hold is never priced below the model the session may now be using.
  A fresh hold for an expired one names the model the expired hold was authorized at.
  The authorize says which it used in `params.modelSource` (`transcript`, `session`,
  `hold` or `unknown`). The model is not a setting: `UT_CC_MODEL`, or a config file's
  `model`, is ignored, and SessionStart says so. `PostModelSwitch` needs Claude Code
  v2.1.251 or later, and is registered in its own file, `hooks/model-switch.json`: an
  older Claude Code rejects a whole hooks file that names an event it does not know,
  so there it loses only this hook (and logs that the file failed to load), and every
  other hook runs. Without it a switch is named by the next response the transcript
  holds.
- **Forked subagents.** A forked subagent's transcript begins with a copy of its
  ancestor's entries — the same response ids — so the plugin posts each response
  id from ONE agent only: the first agent to claim it (a file per id under
  `$UT_CC_STATE_DIR/transcripts/claims`). The fork's own responses are its own;
  what it inherited was posted by the agent that made it — or, if the fork got
  there first, by the fork, never by both.
- **Attribution.** A transcript authorize's actor is
  `claude-code:<session>:<agentType>:<agentId>` (`main:main` for the parent), with
  `agent_id` / `agent_type` in its params. On a server that records a `principal`,
  every authorize also carries `{ id: <agentId>, type: <agentType>, origin:
  "claude-code:<session>" }`, which the server records on every audit record the
  call leaves (and, ledger-backed, as tags on its transfers); it is not echoed in
  the settle response. On the estimate path, where no transcript is read, the
  principal has the same shape, its `type` being `main` for the parent, else the
  hook's `agent_type`, else `subagent`. An older server keeps the attribution
  request-side only. The principal also carries `unit` and `role` from
  `UT_CC_UNIT` / `UT_CC_ROLE` — on PreToolUse's authorize and on every
  remainder's, at Stop, SubagentStop and SessionEnd — when each is a valid
  principal field: 1 to 128
  characters of `A-Z a-z 0-9 . _ : -` (so `release-engineer`, not `release
  engineer`). A value that is empty or invalid is left out, with a note on
  stderr, and never sent: a strict server refuses the whole authorize over one
  bad field. Where no principal is sent (that older server), neither is.
- **Exactly once, on a server that honours idempotency keys.** Every authorize
  that carries responses goes in under the VEHICLE KEY of exactly those responses
  (`cc:` + 48 hex, a hash of the session, the agent and the sorted response ids —
  the ids themselves never leave the machine), and the server charges a key at
  most once. A settle whose outcome is unknown — a 5xx, no answer, a `404` after a
  server restart, a receipt that says `settled: false`, a hook that died mid-settle
  — leaves its responses UNRESOLVED: the next Stop/SubagentStop retries them as
  the same vehicle (same key, same responses, same counts). The server answers
  `409 already_settled` if the first settle landed, or charges them now; it never
  charges them twice. An unresolved vehicle is never folded into a new window, and
  waits for a server that honours keys rather than be retried without one. A
  remainder is parked this way before its call, so a hook killed mid-call leaves
  it to be retried too. A `dryRun` server does not claim keys (it has no ledger to
  anchor them), so against one the plugin keeps the at-most-once rule below.
- **At most once, otherwise.** Every way a response can be posted — a tool call's
  hold, the remainder — takes its responses from ONE function, which posts a
  response only under a claim it has just made (or that this cursor recorded
  making). A claim that already exists is never posted again, whoever made it:
  another agent, this agent under a cursor since removed or reset, or a hook that
  died between claiming and saving. Nothing about such a claim says whether it was
  posted, so the worst a lost record does is under-count, with a note. Per
  (session, agent) a cursor records which response ids are bound to a hold or a
  remainder, accounted or denied — bound BEFORE any call that could post them. A
  binding whose outcome was never recorded (a hook killed just after its settle
  went out, or just before) may have posted, so its responses are never posted
  again: charged once, or not at all. An id is released only when the server
  proved nothing was posted (the authorize failed, or the settle answered 400 — or
  404, without a key). Without a
  key, a settle that answers 5xx or not at all may have posted, so its ids stay
  claimed and the hold is given back for hygiene: an outage can lose usage, but
  never post it twice. A cursor that exists but cannot be read is never treated as
  empty — transcript usage is not posted until it is fixed or removed, and tool
  holds are given back meanwhile, not settled at the estimate. Removing it never
  posts anything twice: the agent's claims still stand.
- **What the server honours** is read from its unauthenticated `/v1/health`
  `capabilities` once per hook, and never cached on disk: an older server strips
  request fields it does not know, so it would accept a key and silently ignore
  it. When the read fails, nothing is assumed either way: no key or principal is
  sent, and a hold is still released — falling back to abort only on a server
  that has no release route — with a note on stderr. **Today's usertrust-server
  publishes `principal` and `authorize-cache-tiers`, but not `idempotency-key`:**
  until one publishes it, the plugin runs the at-most-once path above — it never
  posts usage twice, and a settle lost to an outage can go unrecorded.
- **A server older than the plugin says so, once.** When the server states its capabilities and
  lacks `hold-ttl` (every hold then expires after 300 s) or `release` (a hold that was not needed is
  given back as a failure, which counts toward its circuit breaker), SessionStart adds ONE plain line
  to the banner: the server's version, what is lost, and the first server release that has it
  (`hold-ttl` 5.2.0, `release` 4.0.0). It comes from the one health request SessionStart already
  makes, so there is no extra request. When the list cannot be read (the server is down, the breaker
  is open, or the answer is not a list of strings) the banner is as before.
- **Web searches.** A response that states the web searches it made
  (`usage.server_tool_use.web_search_requests`) has that count sent as `webSearches` on the settle that
  carries its tokens, to a server that lists `web-search-fees`; the server charges the provider's fee for
  each ($10 per 1,000) on the same receipt. One response's count is its largest reading, a settle of
  several responses sends their sum, and one response's figure that is not a whole number from 1 to 10,000
  is not sent.
  An older server gets the settle it always got. The authorize of that settle states the same count
  (`webSearch.maxSearches`), so the hold reserves the whole fee; the fee itself comes from the settle's
  count, whatever the hold reserved. The searches of
  Claude Code's own WebSearch tool are not sent: their request is not written to the transcript as a
  response. The daily limit counts their fee; the server does not.
- **Denied usage.** If the remainder's authorize is refused (402 budget, 403
  policy, 429 anomaly), those responses are marked `denied` and never retried, and
  a stderr note gives the token counts that could not be recorded.
- **Sticky estimate mode.** If an agent's transcript cannot be read at any hook,
  or a hook names no `transcript_path`, that agent switches to the per-call
  estimate for the rest of the session — settled as `usageSource: "estimated"`,
  with a stderr note giving the reason — and its transcript is never posted
  again, so no usage is ever counted both as an estimate and as real. The switch
  is recorded OUTSIDE the agent's cursor (`$UT_CC_STATE_DIR/transcripts/estimate/`)
  before any estimate is settled, so losing the cursor cannot undo it; if it
  cannot be recorded, the hold is given back instead. In estimate mode the plugin still
  reads the transcript tail for the model id only (the model a hold names, above);
  usage is always estimated. `UT_CC_USAGE=estimate` uses
  the estimate for every agent, and records that the same way, so a session
  resumed without it posts nothing it already settled at the estimate. A FORKED
  subagent inherits the estimate mode of any agent of its session: its transcript
  begins with a copy of its ancestor's responses, which an agent in estimate mode
  never claims, and which agent a fork copied is recorded nowhere. So does a subagent
  whose type neither its meta file nor the hook states, since it may be a fork.
  Either inherits only while none of its transcript has been read: an agent whose
  reads are under way goes on reading, so no call of it is left uncharged by a
  switch made between its hold and its settle. A response of its copy that the
  ancestor settled at the estimate is claimed under the same message id (below),
  so the fork does not post it again. One edge is declared, not fixed: an ancestor
  whose transcript cannot be read at a call's PreToolUse switches without reading
  the response that made the call, so it claims nothing, and a fork whose reads are
  under way posts its copy of that response at its real counts while each call it
  made is charged its estimate as well. The response is posted once; each such call
  is charged twice only for its own tool input and output, which its estimate prices.
  It needs a transcript that cannot be read, and it is never a missed charge. A
  named subagent (`general-purpose`, `Explore`, a custom agent) copies no one's
  responses and reads its own transcript. One exception to "cannot be read": a
  SUBAGENT's transcript that does not exist yet, before any of it was read, is not
  written yet (Claude Code can run a subagent's first hooks before it creates the
  file). The call's PostToolUse decides, under the subagent's lock, from the call's
  own response: the entry of this subagent that holds the call's `tool_use` block,
  found by the call's id (entries a fork copied from its ancestor hold the ancestor's
  calls, never this one). If that response is there, no window claimed it yet, and
  none of the transcript was read yet, the hold claims it, in the same claims
  directory that posts every message once, and the call is charged at the estimate:
  the response is never posted from the transcript. The claim is made before the
  settle is sent and is never removed, so a settle that fails leaves a gap, never a
  second charge. An estimate prices one call's own tool input and output, never the
  response's tokens, so a response is charged per call or posted whole, never both:
  one response that makes two calls is charged two estimates, one per call, as in
  estimate mode, while a response posted from the transcript covers all of its calls.
  So the claim switches the subagent to the estimate there, for every call after it,
  including the response's other calls; and if another call's estimate of the same
  response claimed it first, this call is charged its own estimate too. If the
  subagent's own reads claimed it and the server confirmed their settle, the hold is
  given back: the response is charged there. A settle never seen to end, or a claim
  written off, is no such proof. Any other claim proves nothing (a read claims a
  message before it posts it), so it is a gap, as below. A response that is there,
  unclaimed, after some of the transcript was read is left to those reads, which post
  it for all of its calls: the hold is given back, with a gap that names the call. If
  the transcript is still missing, or holds no such response and none of it was read,
  the subagent switches to the estimate there, and the call is charged at it. Anything
  that cannot be told (some of the transcript read but the response not in it, a
  transcript over 64 MiB or a line over 16 MiB, an unfinished or unparseable line that
  names the call) gives the hold back uncharged, with ONE `gap` record that names the
  call (`toolUseId`) and why, so it can be priced later; it is never charged at the
  estimate there, since a later read could post the same response. A call that never
  reaches its PostToolUse is decided at the subagent's SubagentStop. After the switch
  the transcript is not read, whether it appeared only then or held a response a hold
  claimed, since its calls were charged at the estimate, and posting them would charge
  them twice: one `gap` record (`"phase":"late-transcript"`) says so. When the
  plugin's own state is unusable for now, the hold is given back, because the
  transcript still holds that usage.
- **Private, durable state.** Cursors, claims and estimate-mode records live in
  `$UT_CC_STATE_DIR/transcripts/`, created `0700`; if that directory is not a real
  directory owned by you without group or other write access, transcript
  accounting waits: nothing is posted, and holds are given back rather than
  settled at the estimate — the first settle point that can use the directory
  posts that usage, once. The default is
  `~/.claude/usertrust-cc` (`$CLAUDE_CONFIG_DIR/usertrust-cc` when that is set),
  beside Claude Code's own transcripts — not a temp dir, which the OS may purge.
  The state records when it was first made (`transcripts/since`), and a transcript
  entry written before that is never posted: a session resumed after upgrading
  from the estimate-only plugin, or after the state dir was deleted, does not post
  its history again (entries carry Claude Code's timestamp; one without a
  timestamp counts as after it). SessionStart makes it, whatever its `source`, so a
  fresh install posts its first session from the first response on. The history of a
  transcript resumed or compacted then is older than it, and is not posted; and once
  made it never moves, so a later resume posts what its session left unposted. **Each
  session also has its own first-run time** (`transcripts/since-session/<session>`), never
  earlier than the state's. The FIRST hook of this plugin that touches the session in this state
  stamps it, whatever that hook does: SessionStart, or any later hook, including one that only
  writes a gap, a refusal or a deferral (its watch record stamps it, at the record's time). A
  failing hook means metering was on, so what the session wrote after it is posted later as for
  an outage, never "before metering". A session the plugin first meets at a later hook (one that
  ran with no hook of this plugin at all, such as a lane switched on later or a session open at
  install) is stamped at that hook. A session posts nothing written before its own time, the
  response that triggered its first hook included, so usage from before it was metered is never
  settled late onto its first hold. Those responses are **declared** instead, once per agent of
  the session, as a `pre-metering` watch record (below): not billed, and never a gap. A session
  the state already held a cursor for before per-session times existed keeps the state's time,
  so what it left unposted is still posted. Two upgrade and timing edges are declared, not
  fixed:
  - A session that ran an older plugin's SessionStart but had no transcript cursor yet when this
    version was installed is stamped at its first hook after the upgrade. The responses it wrote
    between that SessionStart and the upgrade are declared `pre-metering`, not billed. This
    happens once per such session.
  - When two agents of one session reach their first hook at the same instant, the session's time
    is the one published first, which may be the later of the two clocks by milliseconds. A
    response written by the other agent inside that window counts as before metering.

  One case is stamped in the wrong place: a hook
  refused with a configuration whose state dir cannot be used writes its record, and its stamp,
  to the default state dir. When the repaired configuration names another state dir, the
  refused period counts as before metering there. After a host
  crash or power loss (not a process crash), usage posted in the moments before it
  can be posted again, because the plugin's state files are not fsynced. Idempotency keys on the server (#205) are
  the fix. **Restoring an older copy of the state dir can
  re-post what was posted after that copy was made.** The claim files are never
  pruned, and they are what keeps a message from being posted twice: one small
  file per response. A message whose claim cannot be made is not posted, and a
  stderr note says so.
- **Hook time budget.** Each hook gives up after about 10 seconds (the hooks'
  timeout is 15), SessionEnd after its own budget (above): its calls never run
  past that, claiming new responses stops early enough to leave them time, and
  Stop keeps time back to give back holds; whatever a hook could not reach is
  posted at the next settle point.
- **Bounded reads.** A transcript is read 1 MiB at a time, and one hook reads at
  most about 64 MiB of it — a long unread tail is read on by the next hooks. A
  line over 16 MiB is skipped unread, with a note (an entry with usage never comes
  near that size).
- **Content.** Transcripts are read locally and only token counts, model names and
  agent ids/types are sent to your server — never transcript content.

**Declared costs.** On a server without `/v1/release`, PostToolUse gives an empty
hold back by settling it at zero, so a tool call with an empty window costs that
server's 1-unit settle floor: a
deliberate over-count of at most one unit per extra parallel tool call (and per
tool call while the plugin's state is unusable), never an under-count.
Responses of a second model cost one extra authorize→settle at the
next Stop. On an older server, attribution is request-side only and an outage can
lose usage, as above. On a server without `authorize-cache-tiers`, a window's hold
reserves its cache reads at the cache-write rate (about 10x a typical window's
real input-side cost): near the budget that hold can be refused (402), and a
refused window is usage already spent, marked denied.

**Live totals.** The plugin settles at tool boundaries and at Stop. For a live
running total, Claude Code's own OpenTelemetry metrics are the source; a collector
for them is a separate piece, not part of this plugin.

**Trust.** Transcript mode prices files that the same OS user can edit.
usertrust governs cooperative agents on a machine you control; it is not a
sandbox against a process that wants to rewrite its own transcript.

## Job tagging: what did each job cost

One session that fixes five bugs is one session to the ledger. Say which job you are on, and every
record from then on carries it (`data.job`, with `data.usageFrom` / `data.usageTo`, the window of
usage the record covers), so per-job cost is a query.

```bash
usertrust-job.mjs start bug-1   # from the NEXT tool call on
usertrust-job.mjs stop
```

Run it as an ordinary Bash call in the session (the session id is `$CLAUDE_CODE_SESSION_ID`). Job ids
are opaque: 1-128 characters of `[A-Za-z0-9._:-]`.

- **A bare command.** While the plugin is enabled, Claude Code puts its `bin/` on the Bash tool's
  `PATH`, so `usertrust-job.mjs` runs by name
  ([plugins reference](https://code.claude.com/docs/en/plugins/manifest-reference#standard-layout)).
  `$CLAUDE_PLUGIN_ROOT` is set for a plugin's hooks, not in the Bash tool, so a command written with
  it fails there. A permission rule can allow the command: `Bash(usertrust-job.mjs:*)`.
- **A switch applies from the next call.** The call that runs `start bug-2` still bills `bug-1`. Usage
  that was already in the transcript is billed to the job open when it happened, so a turn that spans
  a switch is settled once per job.
- **No default.** With no job open the field is absent; an unreadable log is recorded as
  `jobState: "invalid"`, never guessed.
- **It refuses rather than guesses.** The CLI writes only to a log the plugin started
  (`<state>/jobs/<session_id>.jsonl`, created by SessionStart for a new session id). `<state>` is the
  session's own, from its pin, as its hooks read it: a state dir changed since the session began
  is not where its log is (see [One session, one set of settings](#one-session-one-set-of-settings)). A session resumed
  without an explicit id may carry the startup id in its environment: resume with `--resume <id>`. It
  waits up to 10 s for a session that has only just started.
- **Scope.** Per session, not per agent: a subagent shares its parent's job.
- **Server.** Sent only to a usertrust-server that lists `"job"` in `/v1/health` `capabilities`
  (remembered per server URL, so one failed health probe does not drop it); an older server leaves every
  record as it was.
- **A job TYPE: what kind of work it was.** `usertrust-job.mjs start [--type <type>] [--source
  agent|explicit] <job-id>` also labels the job's spend with one of `feature`, `bugfix`, `review`,
  `test`, `docs`, `ops`, `research`, `other` (a closed list: there is no free text, and nothing is
  inferred from names, branches or paths). It lands on the same records as the job (`data.jobType`,
  `data.typeSource`), so cost by kind of work is a query too. An unknown `--type` is refused (exit 2,
  the list printed); `--source` alone is refused; `--source` is `explicit` when you give a type and no
  source. Changing the type of the job you are on is a new `start`.

  ```bash
  usertrust-job.mjs start --type bugfix bug-1                 # you typed it: typeSource "explicit"
  usertrust-job.mjs start --type research --source agent t-7  # what the instruction below tells the agent to run
  ```

  - **A type is a declaration, not evidence.** The command cannot tell a person from an agent:
    `--source agent` is what the plugin's instruction tells the agent to pass, and an agent that leaves it
    out records `explicit`. When the source is `agent` the type is the model's own call: it can be wrong,
    or chosen by a prompt. It selects no account, enters no policy decision and prices nothing, so the
    worst case is a wrong row in a report, but read a by-type total as the agent's labelling, not a
    measurement.
  - **Two ways it goes wrong, and neither is an error.** *No type:* an agent that ignores the instruction
    leaves the job untyped (reported as untyped, never guessed). *A stale type:* the open job persists until
    the next `start` or `stop`, so an agent that types task A and then ignores the instruction for task B
    keeps billing B to A's job, with A's type.
  - **The agent can be asked to type its own jobs. This is OFF by default.** Set `"jobTypeInstruction": true`
    in the configuration file (or `UT_CC_JOB_TYPE_INSTRUCTION=1`) and, for a server that lists `"job-type"`,
    SessionStart adds a fixed instruction (under 1,000 characters, nothing of yours interpolated) to the
    agent's context: at the start of each distinct task run
    `usertrust-job.mjs start --type <type> --source agent <short-id>`, run it again when the task changes
    (it says what the call does, that it only records a label for usertrust's cost reports, and says
    nothing about what the agent tells or asks you), and after a resume or compact keep a job already
    open for the same work. Without the option nothing is added, and a type is still recorded when you
    run `usertrust-job.mjs start --type` yourself. With it, the instruction is added on every start, resume, `/clear`, compact and fork. Claude Code
    saves what a hook injects in the session transcript, so it is not hidden: it is simply not shown as a
    chat message. The check for `"job-type"` is one health request of up to 1.5 s at session start. It never
    counts toward the circuit breaker (a slow or failing answer there is not a strike, so session starts
    cannot open the breaker the governed calls obey), and it is not made while the breaker is open. If it
    fails, times out, answers something that is not a capability list, or the configuration is refused, no
    instruction is added and the banner is shown exactly as before.
  - **Allow the command** so the agent is not prompted for it each time: `Bash(usertrust-job.mjs:*)`
    (see *A bare command* above).
  - **Server.** The type is sent only to a usertrust-server that lists `"job-type"` in `/v1/health`
    `capabilities`, and only on a job (remembered per server URL like `"job"`, so one failed probe does not
    drop it). A server that lists `"job"` but not `"job-type"` is sent the job and no type. A hold records
    the labels its authorize was SENT, and its settle names exactly those: a settle never names a type its
    authorize omitted, and a hold file written by an older plugin reads as untyped. A job log with an
    unknown type or source, or a type on a line that is not a `start`, is invalid, like any other bad line.
- **What does the evidence not cover?**
  `usertrust-job.mjs coverage bug-1 --vault <project>/.usertrust` prints the job's tagged cost
  and a list of `knownGaps`, each a named reason the figure may be incomplete, with its evidence. **It is a
  diagnostic, not a certification: an empty list does not mean the figure is complete.** Gaps include: the
  job is still running; a record of the job outside its intervals or without a complete usage window; a call
  of another or no job overlapping it; a call, gap or refusal that cannot be placed because its session has
  no usable log; a denied request of the job; a `would_block`, an unmetered `gap` or a breaker's `deferred`
  record (read from `watch.jsonl`, or `--watch FILE`, placed by when its call STARTED); a transfer known only through its
  settlement metadata; a released hold whose usage is unconfirmed; an evidence line that could not be
  parsed. A watch file that exists but cannot be read gives no verdict. Run outside a session, it reads
  the state dir a new session would use now, the conventional configuration file included; a refused
  file gives no verdict unless `--jobs` and `--watch` are both given. An interval is (start, stop]:
  usage at exactly the start belongs to the earlier job. Separately, `beforeMetering` reports the
  responses a session of the job wrote before it was metered (its `pre-metering` records), as
  `{ "responses": 0, "unattributed": { "sessions": { "<session>": N } }, "note": … }`: never billed,
  never one of the `knownGaps`, and attributed to no job, since when they were written is not kept.
  Two jobs that share a session both name the same entry, so total it by session, never by job.
  It counts each agent's transcript, and a fork's transcript starts with copies of its ancestor's
  messages, so a session with forks counts those again: an upper bound, never billed.

## Modes: watch-only by default

The mode — `"mode"` in the configuration file, or `UT_CC_MODE` in a session without
one — decides what PreToolUse, the one hook that can block, does with the
server's answer. **With a configuration file (`UT_CC_CONFIG` set, or the conventional file), every `UT_*` variable is ignored, `UT_CC_MODE`
and `UT_FAIL_OPEN` included:** set the mode and `failOpen` in the file. Reservations, settlement and everything above work the same in
both modes.

| The server's answer at PreToolUse | watch (the default) | enforce (`UT_CC_MODE=enforce`) |
| --- | --- | --- |
| A reservation (200) | No decision: your permission settings apply | No decision |
| Refused: over budget (402), denied by policy (403), an anomaly cutoff (429) | No decision, and a `would_block` record | `deny`: the call is blocked |
| The key rejected: a 401, or a 403 whose `error` is `unauthorized` | No decision, a `gap` record (`"cause":"key-rejected"`), and a message shown to you | Blocked (exit 2). With `UT_FAIL_OPEN=1`: as in watch |
| No usable answer: unreachable, a timeout, any other status, a malformed body, a `503 ledger_unavailable` that a retry did not clear | No decision, and a `gap` record | Blocked (exit 2). With `UT_FAIL_OPEN=1`: no decision, and a `gap` record |
| A shadow answer from an `evaluate_only` server | No decision | No decision |

**No decision** means PreToolUse exits 0 with nothing on stdout, which Claude
Code reads as "no decision": the call goes through its normal permission flow.
The plugin never answers `allow`, in either mode, because a hook's `allow` skips
the permission prompt
([PreToolUse decision control](https://code.claude.com/docs/en/hooks#pretooluse-decision-control))
— a power a budget tool was never given. The only decision it ever makes from a server's answer is
`deny` (the [daily limit](#daily-limit-no-server-needed) can also ask you). What it would have said goes to stderr, which Claude Code keeps in its
[debug log](https://code.claude.com/docs/en/hooks#debug-hooks). **Upgrading from
v1.3.0 or earlier:** those releases answered `allow` on every call they let
through, so nearly every call no permission rule covers ran without the prompt
Claude Code would otherwise show (deny and ask rules still applied); you will now
see those prompts.

**Watch** never blocks a tool call, and `UT_FAIL_OPEN` has no effect in it. Watch
changes what the plugin decides, not what the server records: past the budget the
server still refuses to authorize, so that usage is not on the ledger (the
remainder posted at Stop is refused too — see *Denied usage* above), and the
`would_block` records are where it shows.

**Enforce** blocks, as earlier releases did by default. A budget (402), policy
(403) or anomaly (429) refusal blocks the call, whatever `UT_FAIL_OPEN` says: it is
a decision, not an outage. If the server cannot
answer usably, the hook exits 2 and the call is **blocked** — unless
`UT_FAIL_OPEN=1`: then the call proceeds (no decision, and a "proceeding
ungoverned" reason in the debug log), and the miss is written down as a `gap`
record. `UT_FAIL_OPEN=1` suits interactive sessions where availability matters
more than enforcement — a stopped server then never blocks your session, and the
usage it misses stays in the transcript to be posted at a later settle point.
Leave it unset when the budget must be enforced. Upgrading from a release where
blocking was the default: set `UT_CC_MODE=enforce` to keep it.

A `503` whose `error` is `ledger_unavailable` means no answer came in time, from the server's
ledger or from the authorizes queued ahead: in an outage, or in a burst past what the server
answers in time. Nothing was authorized. PreToolUse makes one retry after a short wait (up to
1 s, within the hook's budget). It clears a `503` whose cause, such as a burst's queue, has
drained by then. In an outage it adds about 1 s (and the longer first-call timeout, 6.5 s,
about 1.5 s) before the call is blocked or recorded as a gap. A second `503` is an outage
like any other: in enforce mode, while it lasts, every tool call is **blocked** unless
`UT_FAIL_OPEN=1`. This works with a server deadline (`ledgerTimeoutMs`) up to about 5 s, the
server's default, at the hook's default budget. With a deadline above about 6.5 s the hook
gives up before the server's `503` arrives, and treats the call as an outage at once, with no
retry.

**Known limitation: a call that does not complete keeps its reservation for a
while.** PostToolUse, the hook that closes a call's hold,
[runs only after a tool completes successfully](https://code.claude.com/docs/en/hooks#posttooluse).
A call that FAILS (a Bash command that exits non-zero, except `grep`, `rg`, `egrep`,
`fgrep`, `find`, `diff`, `test`, `[`, `git diff` and `git grep`, whose exit 1 is a result;
[tools reference](https://code.claude.com/docs/en/tools-reference)) is reported through
[PostToolUseFailure](https://code.claude.com/docs/en/hooks#posttoolusefailure), which the
plugin registers and settles exactly as PostToolUse does: the call ran, so it is
charged, and its hold is closed at once, in the main session and in a subagent
(the event carries the same `tool_use_id` and `agent_id`). Claude Code fires one of
the two per call. The hook is registered in a file of its own
(`hooks/post-tool-use-failure.json`, declared by `plugin.json`, as the model-switch hook is): a
Claude Code before v2.0.56 does not know the event and rejects that file alone, so every other hook
keeps running, and failed calls take the old path there: Stop, SubagentStop and SessionEnd give the
hold back. What is left is:
- a call you reject at the permission prompt;
- a call a permission rule, another hook or auto mode denies.

Each keeps its hold pending until a later Stop, SubagentStop or SessionEnd gives
it back (settling it at its real counts if it carries transcript usage). At the
latest, the server's pending-hold TTL voids it (`pendingTtlMs`, 300 000 ms by
default). Stop may not run at the end of that very turn: it does not run after a
user interrupt, and a cancelled call fires neither PostToolUse nor
PostToolUseFailure. Until then the hold counts against the budget: in enforce mode,
near the budget, a later call can be refused (402) although the budget would
cover it. In watch mode nothing is blocked; this only adds `would_block` records.
Nothing is charged twice, and in estimate mode such a call's estimate is never
charged. A call auto mode denies fires
[PermissionDenied](https://code.claude.com/docs/en/hooks#permissiondenied), whose
input names the call's `tool_use_id`, but the plugin does not register it yet;
registering it would cover auto mode's denials, and nothing else
([#234](https://github.com/usertools-ai/usertrust/issues/234), item 9). A call you reject at the prompt, or one a permission rule or
another hook denies, fires none of PostToolUse, PostToolUseFailure and
PermissionDenied.

**Known limitation: on a server without `release`, giving holds back can briefly
fail every call.** A usertrust-server that does not publish `release` in its
capabilities (3.4.0 and earlier) has no release route, so the plugin gives a hold
back by aborting it in two places: leftover holds at Stop, SubagentStop and
SessionEnd, and the cleanups after a failure (an unanswered transcript settle, a
hold record that could not be written). The server counts each abort as a failure.
Five in a row (its circuit breaker's default) open the breaker. That happens when
a Stop gives back five or more leftover holds, and also when five holds expire
together and the server's own TTL sweep aborts them, about five minutes later. The
tenant's authorizations then fail (500) for at least a minute after the last
abort. After that minute they are let through again, and two successful settles
close the breaker. Meanwhile each call is a `gap` in watch mode, and in enforce
mode it is blocked unless `UT_FAIL_OPEN=1`. A server that publishes `release` is
not affected: the plugin gives every hold back through `/v1/release`, which counts
as neither a failure nor a success, and the server's own sweep releases expired
holds the same way ([#238](https://github.com/usertools-ai/usertrust/issues/238)).

**A tool call that is deferred and then resumed keeps one hold** (two resumes of
the same call running at once are the exception, below). In a
`claude -p` run, another PreToolUse hook can
[defer a tool call](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later)
(this plugin never does, and interactive sessions ignore `defer`). The call does
not run, so it keeps its hold like a call that does not complete (above). When
the session is resumed (`claude -p --resume`), the same call fires PreToolUse
again, and the plugin finds the hold the call already has.
- **It never reuses that hold.** It ends the hold, then reserves afresh, so the
  budget is checked at every resume: one more authorize per resume. Whether a held
  reservation is still live, and still this server's and key's, cannot be known
  from the record, so the plugin does not rely on it.
  - A hold carrying transcript usage is settled once, at its counts. If that
    settle fails and the server does not confirm the hold is gone (its release
    unconfirmed too), the hold may be live: no fresh hold is made beside it, and
    the call fails as a failed authorization does. The hold is kept named, as one
    whose only remaining job is to be given back (`.releasing`): a later re-fire of
    the call finds it and is refused too, rather than reserving beside it, and Stop
    gives it back once, after any retry of its window, then forgets it. A give-back
    is idempotent on the server (a 200 ends the hold, a 404 `unknown transferId`
    says it is gone), and a hold whose give-back fails again is ended by the
    ledger's pending timeout.
  - Any other hold is given back only through a `release` the server advertises,
    and never aborted. On a server without `release`, it counts against the budget
    until the server's pending-hold sweep voids it, which is one of the aborts
    above: a call can be refused early, never overspend. A release the server
    does not confirm (no answer, or an answer other than a 200 or `unknown
    transferId`) leaves the hold possibly live: no fresh hold is made beside it,
    its record is kept for Stop to give back, and the call fails as a failed
    authorization does. A 404 `unknown transferId` from a server that has
    restarted does not end the ledger's hold: it stays pending until its timeout
    (300 s at most), and the budget counts it twice until then, the safe direction.
  - **Each hold has its own files,** named by its transfer as well as its call
    (`<session>__<agent>__<call>.<transferId>.json`, with its `.settling` and
    `.done`), so the earlier hold and the fresh one never share a file. A hook
    still acting on an earlier listing, such as a Stop that listed the earlier hold
    before the resume ended it, finds only that hold's file: it never claims,
    settles, journals over or deletes the fresh hold's. No hold file is ever
    written over another. A record from 1.4.0 keeps its per-call name, and is
    found by the ids it stores and ended once, through that name. The transfer id
    goes into a name only as the server sent it, and only if it is 1 to 128 of
    `A-Z a-z 0-9 _ -` (the server mints `tx_<time>_<8 hex>`). Any other id is
    refused, never rewritten: the hold is given back through `release` (on a
    server without it, left to its sweep), and the call fails as a failed
    authorization does. So does a name too long for the filesystem, after the
    hold is given back.
  - **Another server or key.** A call resumed under another server or key
    (`UT_SERVER_URL`, `UT_SERVER_KEY`) never touches its earlier hold through the
    new one. Each record carries the server's URL and a hash of the key (never the
    key). On a mismatch, or for a record written before this, the record is dropped
    and the new server is told nothing about the old hold. The old hold is left to
    its own server's sweep. In transcript mode the usage it carried goes
    unrecorded: an under-count, never charged to the new tenant. A `.settling`
    record made under another server or key never reaches the journal through the
    resumed call either. While fresh, the call is refused. Once stale, the record
    is abandoned through its own name: its usage goes unrecorded, and is never
    parked for a retry through the new server. Each drop is first written to
    `watch.jsonl` as a gap, except a claim that only ends a deferred call's hold,
    whose call never ran. Stop, SubagentStop and SessionEnd end a hold still
    pending then the same way: only through the server and key that made it, and
    one made under another is dropped, as above. Any other hook that reconciles
    still decides a stale record whatever made it, as in 1.4.0: its keyed window
    is parked for a retry, or its ids are accounted. The parked window keeps the
    record's server and key, so it is retried only through them; under another,
    it is dropped, as above. Outside the resumed call, a record with no binding
    (from before 1.4.1) is still settled or retried through the current server
    and key ([#246](https://github.com/usertools-ai/usertrust/issues/246)).
- **Two resumes of one call at once** (two `claude -p --resume` of one session,
  say) can leave the call two holds: one resume can reserve while the other is
  between ending the earlier hold and recording its fresh one. Each hold has its
  own record, so nothing is overwritten or orphaned. The call's PostToolUse
  settles one, and Stop ends the other, so the call is charged once. Until then
  the budget counts both. On a server without `release`, Stop gives that extra
  hold back by an abort, one of the aborts above.
- **An unresolved hold refuses the call.** A hook can be killed while settling
  that hold, leaving its `.settling` record; or another hook can be ending it at
  that moment. The resumed call is then refused until that resolves: in enforce
  mode it is denied, whatever `UT_FAIL_OPEN` says, and in watch mode it is
  recorded as a gap. A stale transcript-mode record is decided by the journal
  first, and the call then reserves afresh: only the hook whose reconcile removed
  the record does so.

In both modes PostToolUse/Stop/SubagentStop never block — the tool already ran;
an estimate hold is marked settle-attempted (`.settling`) before its one settle,
and one whose settle goes unanswered is given back at Stop — never settled again —
and the server's pending-TTL sweep voids anything orphaned. A call can wait at Claude
Code's permission prompt, or a long Bash command run, for longer than the server
keeps a hold (five minutes; see [Long tool calls](#long-tool-calls) for a call that
runs longer). A server that states each hold's life (`hold-expiry`:
the authorize answer's `expiresInMs`) lets PreToolUse record when it ends, counted
from the clock read before the authorize, so never later than the hold's last
moment. Once a settle sent now could arrive after it (the settle's own timeout is counted
too), the hold is given back first: the server counts a hold against the
budget until its own sweep, so a replacement asked for beside it could be refused.
Once the server confirms it ended, no settle is sent: it could only fail, as a 410
`settlement_unrecoverable` the server records as spend it never charged, though the
plugin charges that usage itself. The hold takes the path a gone answer takes, below.
Unconfirmed, the settle is sent as before.
An older server states no life, and the settle is sent as before.
A transcript hold whose settle then answers 404, or is past its life, gives its
window back to a later settle point (or, authorized under a key, is retried under
it). An estimate hold is charged once, on a fresh hold of its own — but only on a
clean 404 `unknown transferId` to its one settle, or past its life. The plugin settles
each transferId at most once, so that 404 means the hold is gone unposted. A
timeout, no answer, a 5xx or `settled: false` may have posted, and is never
re-authorized. Neither is a 404 to a hold an earlier release recorded (its file
has no `gate` mark): that release kept a hold whose settle went unanswered, so
the hold may have been charged already. Such a hold is only given back at Stop,
and a host that sends no tool_use_id never pairs a call with it. A call denied
at the prompt never reaches PostToolUse: nothing is charged for it, and its hold
waits for a later settle point or the TTL sweep (see the known limitation
above). If the server runs in `evaluate_only` mode, denials
come back as shadow responses: nothing is reserved or settled for them, and the
would_deny reason goes to the debug log.

**Nothing a hook writes can drive your terminal.** Every line the plugin writes to
stderr (Claude Code's debug log) and the session-start message go through one
writer that replaces control characters (C0, DEL, C1) before it clips. That
covers server answers, transcript ids, your paths and error text alike, and a
test fails on any hook that writes around it.

**The mode is announced.** At every session start, including a resume, `/clear`
and a compaction, the plugin shows you which mode it runs in as a hook
`systemMessage`, the field Claude Code shows to the user. For example:

```
usertrust: watch-only — nothing is blocked. Calls that would have been blocked, and calls that could not be metered, are recorded in /Users/you/.claude/usertrust-cc/watch.jsonl. Set UT_CC_MODE=enforce to block over-budget calls.
```

A `UT_CC_MODE` value that is not a mode (`enforcing`, say) runs watch-only, and the
announcement names it, so a typo never looks like enforcement.

**The records** go to `watch.jsonl` in the state dir (`$UT_CC_STATE_DIR`, by
default `~/.claude/usertrust-cc`), one JSON object per line, appended and never
trimmed:

```json
{"at":"2026-10-06T10:00:00.000Z","kind":"would_block","session":"<session id>","agent":"main","tool":"Bash","status":402,"error":"budget_exceeded","reason":"<the server's reason>"}
{"at":"2026-10-06T10:00:05.000Z","kind":"gap","mode":"watch","session":"<session id>","agent":"main","tool":"Bash","reason":"fetch failed"}
{"at":"2026-10-06T10:00:09.000Z","kind":"pre-metering","mode":"watch","session":"<session id>","agent":"main","responses":3,"reason":"written before this session was metered; not billed","started":null}
{"at":"2026-10-06T10:00:12.000Z","kind":"no-transcript-agent","mode":"watch","session":"<session id>","agent":"<agent id>","hook":"PreToolUse","tool":"Bash","reason":"a subagent id with no stated agent type and no transcript; none of its usage can be read","started":null}
```

A `no-transcript-agent` record is written once per agent: a hook arrived with a subagent id
whose type nothing states (no `agent_type`, no meta file) and whose transcript does not
exist. It names the hook and the tool, nothing of the call's content. None of such an agent's
usage can be read, so what it is cannot be told from the plugin's side; the record is what a
measurement can count. Like `pre-metering`, **it is never a gap**.

A `pre-metering` record counts the responses a session's transcript held from before that
session was metered (see the first-run time above): `responses` is how many, by message id,
and nothing else about them is kept. One record per agent transcript: a fork's transcript
starts with copies of its ancestor's messages, which it counts again. They are never billed, and **a `pre-metering` record is
never a gap**: a gap is a call missed while metering was on, and this usage predates it. The
job report names them separately, per session and attributed to no job (`beforeMetering`).

`agent` is the subagent's id (`main` for the parent), and a `would_block`'s
`status` is the refusal's: 402, 403 or 429. A `gap` written in enforce
mode (only with `UT_FAIL_OPEN=1`) says `"mode":"enforce"`. In transcript mode a gap
loses no usage by itself: the responses the hold would have carried stay in the
transcript to be posted at a later settle point. In estimate mode
(`UT_CC_USAGE=estimate`) the call's estimate is not recorded. A record that cannot
be written goes to stderr instead, and the call proceeds either way. Only SessionStart
reads the file back, the part written since the last session start (see *A rejected key*
below), so deleting it is safe — unlike the rest of the state dir.

**A rejected key is shown to you, not buried.** A server that rejects the session's key
(`UT_SERVER_KEY`, or the config file's `key`: mistyped, rotated, or its hash missing from
the server's config) answers every authorize with a 401. usertrust-server's own 403 is a
policy refusal (`"error":"policy_denied"`), so only a 403 whose `error` is `unauthorized`
counts as a rejected key; any other 403, and a 402, is still a `would_block`. A rejected key
is a configuration problem, not an outage, and every call it touches goes unmetered, so:
- **PreToolUse shows a message** as the hook's `systemMessage`, the field Claude Code shows to
  you, on the session's first such call, then at most once every 10 minutes while it lasts:

  ```
  usertrust: the server rejected this session's key (401): tool calls are NOT being metered. Check the key (UT_SERVER_KEY); see /Users/you/.claude/usertrust-cc/watch.jsonl.
  ```

  Ten minutes, not a count of calls: a count would nag a busy session and fall silent in a slow
  one. It never blocks the call in watch mode (exit 0, no decision).
- **Each call is still one `gap` record**, so `usertrust-job coverage` still sees every
  unmetered call, with `"cause":"key-rejected"`, the `status`, and the reason `the server
  rejected this key (401)`. The session's first record also carries a `detail`: the server
  URL, the key's hash (never the key), the server's answer, and what to check. The later ones
  are compact:

  ```json
  {"at":"2026-10-09T10:00:00.000Z","kind":"gap","mode":"watch","session":"<session id>","agent":"main","tool":"Bash","reason":"the server rejected this key (401)","cause":"key-rejected","status":401,"started":"2026-10-09T10:00:00.000Z"}
  ```
- **SessionStart warns** of the rejected calls recorded since the last session start, before
  the mode line:

  ```
  usertrust: WARNING: 1,946 tool calls since 2026-10-09 were NOT metered (the server rejected the key). Check the key (UT_SERVER_KEY); see /Users/you/.claude/usertrust-cc/watch.jsonl.
  ```

  It sends nothing. It reads only `watch.jsonl`'s last 1 MiB (about 4,000 records), from where
  the last session start stopped reading (`key-rejected/session-start.mark` in the state dir);
  a file that is not the one it read last (deleted and written again) is read from its start.
  With more than the bound since then, the count reads `at least`. A file it cannot read is the
  normal banner, and so is a mark that is not a small regular file (it is then ignored, and
  `watch.jsonl` read from its start). It also counts the gaps earlier releases wrote for a 401,
  `"reason":"unexpected governance response 401"` with no `cause`, so the first session start
  after upgrading warns of rejections the install already had. A 401 only: those releases
  recorded a 403 as a policy refusal (`would_block`), which stays one.

**To fix it**, give the plugin the key the server holds: `export UT_SERVER_KEY=...` (or fix
the config file's `key`) and start a new session, as a session keeps the key it started with;
or add the key's SHA-256 hash to the server's config and restart the server, after which the
running session's calls are metered again. In enforce mode a rejected key blocks every tool
call (exit 2), as any failed authorization does; with `UT_FAIL_OPEN=1` the calls proceed
unmetered, and you see the message above. The plugin keeps each session's notice state in
`key-rejected/` in the state dir (0700, each file 0600). It never stops asking the server after
a rejection: a key fixed on the server could not be seen without asking.

**When the server stops answering, watch mode stops asking it: the breaker.** A server
that hangs, its connection open and no answer coming, would cost every hook of every
session its full timeouts: a 2 s capability probe and a 5 s request, about 7 s per
PreToolUse, and up to a hook's 10 s budget. So in
watch mode, three timeouts in a row within a minute open a breaker for a minute. A
governance route's answer, a refusal included, resets the count, and a refused connection
counts for nothing: both fail fast. A `/v1/health` answer resets nothing: a server can answer
it while its routes hang (a stuck ledger), and the capability probe every hook makes first
would otherwise reset the count before every route timeout, so the breaker would never open.
A health probe that times out does count. An answer is the whole response, its body read: a server that
sends its headers and then stalls is timing out. An answer does not close a breaker that is
already open: only the probe after its minute does (below). Two sessions counting at once
can lose an update, so the breaker can open a little early or late, by one minute at most,
and every hook it skips writes its record. The breaker is the host's, one per server URL, shared by every
session of your user, under the home the passwd database gives you
(`~/.local/state/usertrust/breaker/`, 0700). While it is open, a hook sends nothing and
writes one record with `"reason":"breaker-open"` and `"outcome":"deferred"`. It changes
nothing else, with two exceptions. In transcript mode, on a state dir that has no first-run
time yet, the hook stamps it, so the outage's usage counts as this state's and is posted
later. And PostToolUse renames an estimate hold to `.settling`, as one whose call ran: Stop
then gives it back as `call-ran`, and no later call can take it for its own. If that rename
fails, the hold is still kept from any later call (its pairing mark dropped, or its record
removed), and it is given back as `call-ran` wherever it ends (Stop, SessionEnd, or the
PreToolUse of the same call resumed): its call ran. Each record is
one of:
- **`"kind":"deferred"`**: a transcript-mode PreToolUse, a PostToolUse whose hold carries
  transcript usage, Stop and SubagentStop. The first settle point after the breaker
  closes posts that usage, once. `usertrust-job coverage` still lists a deferral inside a
  job's interval as a known gap: the record cannot say whether that settle point came.
- **`"kind":"gap"`**: an estimate-mode PreToolUse, a PostToolUse whose hold settles at the
  estimate, and SessionEnd. Nothing later settles those: a session that ends during an
  outage settles what it left only if it is resumed. If it never is, its hold files stay
  in the state dir, and nothing removes them.

A record about holds names them in `transferIds`, including those whose settle was
already under way. After its minute, the next hook asks `/v1/health` once, for at most a
second, and never more than a fifth of its own budget (SessionEnd's is about a second): an
answer closes the breaker, and no answer opens it for another minute. A hook with no time
left to ask decides nothing: it sends nothing, and the next hook asks. A hook reads the breaker once, as it starts: one that
started before the breaker opened sends everything it would have, so a settle it began
is never left half-done. Enforce mode never reads or writes it.

**A settle or a give-back that does not end cleanly is written down too.** PostToolUse,
Stop, SubagentStop and SessionEnd add a `gap` record whenever settling a hold, giving
one back or posting a remainder ends other than settled or given back. So does
PreToolUse, when it settles a repeated or resumed call's earlier hold. Its `"phase"` is
`settle`, `release` or `remainder`, and its `"outcome"` one of:
- `claimed`: the settle may have posted, and is never retried (no key). An answer of
  `settled: false`, the ledger's post ambiguous, is `claimed` too, for an estimate hold as
  for a transcript one;
- `unresolved`: retried under its key at the next Stop;
- `released`: nothing was posted, and the usage waits for a later settle point. A settle
  whose connection was refused before anything was sent is `released`: it cannot have posted;
- `deferred`: not attempted yet (out of time, say);
- `failed`: the server answered it with an error or a redirect, or it was never sent (a
  refused connection, a spent budget). Never sent, nothing can have landed; answered, the
  server did not confirm it, and a hold it leaves is never settled again: an estimate hold's
  call keeps its own `call-ran` gap;
- `unknown`: no answer once it may have gone out: this hook's own timeout cut it off, or the
  connection dropped after sending, and the server may still act on it. A transcript hold's
  settle that ends this way is `claimed`, or `unresolved` under a key, which also say whether
  it is retried.

One more `gap` record has `"phase":"late-transcript"`, written once per agent: a subagent
switched to the estimate because its transcript did not exist, or did not hold the response
of a call that waited for it, and the transcript exists now.
Its lines are never posted, since the calls they cover were charged at the estimate, so what
they hold reaches the ledger only as that estimate.

A transcript settle that cannot be built once its hold is claimed (the server's capabilities
read as unknown only then) sends nothing and hands the hold back for a later settle point:
`deferred`. If that hand-back fails, the hold stays claimed (`.settling`), which a later settle
point reads as a settle of unknown outcome: it is `claimed`, or `unresolved` under a key, said
on stderr, and its record carries `"handBack":"failed"` and the error's `code`. (The hooks claim
a hold only once the capabilities its settle needs are known, and a known answer is kept for
the hook's run, so today this path is a guard and is not reached.)

**Redirects.** The plugin follows redirects by hand, up to 20 (fetch's own limit, which earlier
releases had): each a 307 or a 308 whose `Location` has the origin (scheme, host and port) of
the URL the plugin asked, re-sent with the same method, body and key. Once the first answer is
in, the request was sent: whatever ends a later hop, a timeout or a refused connection, the
request is never read as unsent, so a settle is never `released`. Any other redirect is the
server's answer, read as any other that is not a 200, since the server may have acted on the
request before redirecting it: a 301, 302 or 303, a redirect to another origin, or a 21st. A settle answered with one is never `released`: a transcript hold's
or a remainder's is `claimed` (or `unresolved` under a key), and an estimate hold's is `failed`,
as a 5xx is, its hold kept settle-attempted and never settled again.

A redirect to another origin is never followed, so as never to send the key there. Node's own
fetch, which followed redirects for earlier releases of the plugin, drops the `Authorization`
header when it follows one to another origin: measured on Node 22.22.1, 22.23.3, 23.6.0 and
24.21.0, where the server refused such a call. Older Node releases kept the header, so on those
a server URL that redirects to another origin worked before and does not now: set the server
URL to the one the server answers at. So too for a health route behind a 301, 302 or 303,
whose capabilities now read as unknown. (fetch turned the POST of any other route into a GET
with no body through one of those, which the server refuses.)

Each names its hold's `transferId`, so a deferral and how it ended can be joined. A hold
that carried no usage, given back to a server that no longer holds it (a 404 `unknown
transferId`: it expired, or another hook ended it), writes nothing: it is gone. At Stop, such
a 404 writes no `release` gap for any hold, as none is left to give back; a call that may
have run uncharged still has its own gap. On a server that cannot release, an empty hold is
given back by a settle at zero, and that settle's failure is written as the give-back it
stands for: `release`, `failed` or `unknown`.

**SessionEnd, the last settle point, writes down what it cannot finish.** What it leaves "for
a later settle point" has none unless the session is resumed, so whatever it selected and did
not post is a `remainder` gap, `deferred`, whatever stopped it: no time to claim or post, a
claim that fails (a full or unwritable state dir), the server no longer answering, an error. An
agent whose usage it never read is one too: one it could not reach once the server stopped
answering, one whose transcript state is unusable, and one whose lock another hook holds. A
hold it has no time to give back is its call's gap. And a transcript hold whose settle a hook
sent and never saw end (it was killed first) is a `settle` gap, `unknown`, under its
`transferId`: whether it posted cannot be known.

**A settle that was sent and never seen to end is written down.** A transcript hold left
settle-attempted by a hook that died is decided by the next hook that reads its agent once it is
ten minutes old: a `settle` gap under its `transferId`, `claimed` (its usage may have posted,
and is never posted again) or `unresolved` under an idempotency key (retried as itself).
Before that, at SessionEnd, it is the `unknown` gap above.

**Each job's usage is its own record.** A remainder's gap, at Stop as at SessionEnd, is one
record per job interval of the session's job log, each started at its own first message,
whether or not the server records jobs. So `usertrust-job coverage` lists it as a known gap of
every job it touches. When the job log cannot be read whole (torn, unreadable, or stamped ahead
of the clock), the record has no start, so it is a gap of every job, even once the log reads
cleanly again.

**Every gap that carries transcript usage is dated by one rule.** A hold's settle, a settle in
flight, a hold or a retried settle dropped as another server's, a refused remainder, a deferral
under an open breaker: each starts where its job labels say, only when a server that honours
`job` labelled it with a job (its messages were then one job interval). Otherwise it has no
start, and is a gap of every job: a window that a server without `job` never split can hold an
earlier job's messages, and a start at its tool call would leave that job clean. A gap for an
estimate-mode call, or for a give-back, carries no transcript usage: it is dated at its call.

**A failed health probe still sends the principal.** After a probe that answers, the
plugin remembers the server's capabilities, per server and key, in the state dir
(`capabilities/`, 0600), and renews the entry each time the same answer comes back.
When a later probe fails, an entry under a day old that lists `principal` lets the
hook send its principal anyway, and stderr says so. It is never used for anything
else: an idempotency key is sent only to a server whose live probe says it honours
one, as a server that strips the key would let a retried settle post twice.

### Long tool calls

A hold lives five minutes by default: a call that runs longer finds it voided by the ledger before
it settles, and in enforce mode its budget stops being reserved partway through. Against a server
that honours `hold-ttl` (it lists it in `/v1/health` `capabilities` and states its ceiling as
`maxHoldTtlMs`), PreToolUse asks for a longer life (`holdTtlMs`) where a call can outlast the default:

| Tool | Hold life asked for |
| ---- | ------------------- |
| `Bash`, `PowerShell` | The call's own `timeout` (Claude Code passes one whenever it wants longer than the default), else `BASH_DEFAULT_TIMEOUT_MS` (two minutes unset), plus `holdGraceMs` (`UT_CC_HOLD_GRACE_MS`, default 60 000 ms) |
| `Agent`, `Task` | The server's ceiling: a subagent runs until it is done (its own calls hold their own usage) |
| A background command, any other tool | Nothing: the default |

Never more than the server's ceiling, and nothing at all to a server that does not list `hold-ttl`
(an older one would strip the key; SessionStart says so, see *A server older than the plugin says
so, once*). The hold records what it asked for, so a crashed hook's
`.settling` record of it is read as abandoned only once that life has passed too. A hold whose
call never reports back keeps its budget reserved for up to that life, until the ledger voids it.

## From watching to enforcing

Enforcement is opt-in. Turn it on in three steps, so the first thing a
misconfigured setup does is write a record, not stop your session.

1. **Install and watch.** Install the plugin, point it at your server (see the
   [Quickstart](#quickstart-against-usertrust-server)), and keep `"mode": "watch"` in
   the configuration file (or, without one, leave `UT_CC_MODE` unset). The plugin authorizes tool calls against your server and settles their
   usage, but blocks nothing, and each session opens with `usertrust: watch-only —
   nothing is blocked. …`. Keep the server's `enforcement` at its default, `enforce`: its
   refusals are what show you which calls would be blocked. A server in
   `evaluate_only` answers a refusal as a shadow answer, and the plugin writes
   that to the debug log only.
2. **Observe.** Work as usual, then read `watch.jsonl` in the state dir
   (`~/.claude/usertrust-cc/watch.jsonl` by default; see [Modes](#modes-watch-only-by-default)):
   - A `would_block` record is a call enforcement would have blocked: over budget
     (402), denied by policy (403) or an anomaly cutoff (429). These should be the
     calls you mean to stop. If they are not, fix the budget or the policy first.
   - A `gap` record is a call the plugin could not meter: the server was
     unreachable, timed out or answered something unusable. **In enforce mode
     each of these blocks the call**, unless fail-open is on (`"failOpen": true`, or
     `UT_FAIL_OPEN=1` without a configuration file). Make the gaps go
     away, or understand them, before you enforce. A gap with
     `"cause":"key-rejected"` means the server does not accept the key: see
     *A rejected key* in [Modes](#modes-watch-only-by-default).

   For example: `grep '"kind":"gap"' ~/.claude/usertrust-cc/watch.jsonl`.
3. **Enforce.** Set `"mode": "enforce"` in the configuration file, then start a NEW
   Claude Code session (a session keeps the settings it read at its first hook).
   Without a configuration file, `export UT_CC_MODE=enforce` before launching
   instead; with one, that variable is ignored. The session-start message now
   begins `usertrust: ENFORCING`, and if it does not, the session is not enforcing.
   Over-budget, policy and anomaly refusals are blocked. Then decide what an
   outage does:
   - fail-open off (`"failOpen": false`, the default; or `UT_FAIL_OPEN` unset):
     while the server cannot answer, every tool call is blocked. Use this where
     the budget must hold.
   - fail-open on (`"failOpen": true`; or `UT_FAIL_OPEN=1`): while the server
     cannot answer, calls proceed unmetered, and each is recorded as a `gap`. Use
     this where availability matters more.

   Before enforcing near a tight budget, read the known limitations and the
   known issue in [Modes](#modes-watch-only-by-default).

To go back to watching, set `"mode": "watch"` in the configuration file (or, without
one, unset `UT_CC_MODE`; `enforce` is matched case-insensitively there and any other
value runs watch-only) and start a new Claude Code session.

## Content flow and audit

PreToolUse sends the stringified `tool_input` (cut to its first 16,384 characters) to your
**self-hosted** server as message content so the core PII policy can scan it.
It never goes to any third party. Set `UT_CC_SEND_CONTENT=0` to send
`{"redacted":true}` instead — size-based cost estimation still uses the real
input length, so budgets stay accurate. The usertrust audit chain stores
content hashes, never raw bodies; raw tool input exists only in transit to
your server and is not persisted by governance.

### Turning tool content off

By default, PreToolUse sends the tool input (cut to its first 16,384 characters) to **your self-hosted** server for the PII policy, and never to a third party. To send none of it, set `"sendContent": false` in the [configuration file](#configuration-file), or `UT_CC_SEND_CONTENT=0` when you run without one. The server then receives `{"redacted":true}` in place of the content. Budgets stay accurate, because size-based estimation still uses the real input length.
