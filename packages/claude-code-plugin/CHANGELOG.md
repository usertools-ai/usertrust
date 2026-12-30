# Changelog: usertrust (formerly usertools, and before that usertrust-claude-code)

The Claude Code plugin's own changes. It is installed from this repository's
plugin marketplace (`/plugin marketplace add usertools-ai/usertrust`), not from
npm, and its version is its own: the `usertrust` packages and their
[changelog](../../CHANGELOG.md) are versioned separately.

## [Unreleased]

### Changed

- **The price table follows `usertrust`'s of 2027-01-01.** Eight models that were counted at the unknown-model rate have
  their own prices: `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`,
  `grok-4`, `grok-4-latest` and `grok-4-fast`. `gemini-2.5-pro` has the price of `gemini-3.8-flash`, which answers it.
  No Claude price changes.

## [3.4.0] - 2026-12-29

### Added

- **With a server, a response's web searches are sent with its usage.** When a response in the transcript
  states the web searches it made (`usage.server_tool_use.web_search_requests`), the settle that carries its
  tokens also carries `webSearches`, and a server that lists `web-search-fees` charges the provider's fee for
  each, $10 per 1,000, on the same receipt. The count of one response is its largest reading, never a sum of
  the lines that repeat it; a settle of several responses sends the sum of theirs; a retried settle sends the
  same count under the same key. One response's figure that is not a whole number from 1 to 10,000 is not
  sent; the sum of several can be above 10,000, and the server holds it to 10,000 for each response. A server
  that does not list the capability gets the settle it got before, and one whose capabilities cannot be read
  has that settle deferred, as for the 1-hour cache-write share.

  Not sent: the searches of Claude Code's own WebSearch tool. Claude Code makes them in a request it does not
  write to the transcript as a response, so no settle carries its usage. The daily limit counts their fee; the
  server is not told of them. The daily limit is unchanged.

  The hold covers the fee. The authorize of such a settle states `webSearch: { maxSearches }` with exactly the
  count the settle will send, to the same server, so the hold reserves the whole fee. A response that arrives
  after a hold was placed is not added to that hold: it is held and settled on its own. A retry authorizes
  under the same key for the same count. The fee never depends on the hold: the settle states the count
  whatever was reserved. When the capabilities could not be read at the authorize, or the server handed back a
  hold it sized before it listed the capability, nothing was reserved for the searches, and a fee above that
  hold is posted at the hold with the gap on record (`settlement_shortfall`).

## [3.3.0] - 2026-12-28

### Added

- **A daily limit, with no server, account, key or network.** Set "Daily limit in US dollars" when you enable
  the plugin or in `/config`, and Claude Code asks you when today's total, at API prices, reaches it. Yes
  allows the action and raises today's limit; No stops that action. It is a reminder, not a security
  control: it checks between actions, can run one action behind, and when it cannot count some or all of the cost it says so.
  It counts the tokens in Claude Code's transcripts and the fee for each web search, for the sessions that
  run while a limit is set or the cost line is on.
- **The cost of each reply.** One line after a reply: `usertrust: this reply $0.03 · today $4.12 of $20.00 · at
  API prices`. It is on by default, with a server configured too; "Show the cost after each reply" turns it off.

### Changed

- **With nothing configured, the server hooks do nothing.** With no configuration file and no `UT_*` variable, the
  plugin used to try `http://127.0.0.1:4519` before each tool call, record a gap for each one, and open every
  session with a watch-only line. It now sends and records nothing, and SessionStart says one line about
  the daily limit. If you relied on that default address, set `UT_SERVER_URL=http://127.0.0.1:4519`. With
  a configuration file, or any `UT_*` variable set, nothing changes, and a session that began with a
  server keeps it.

### Fixed

- **The README now says how to update the plugin.** Under its new "Updating" heading: `claude plugin marketplace update usertrust`, then `claude plugin update usertrust@usertrust`, then restart Claude Code. It also says that `claude plugin update usertools@usertrust` (or the `usertrust-claude-code` name) does not work after the rename, and points an install still on an old name to the rename note. Before, the README gave only the install and the rename steps, so a user had to guess the update command.

## [3.2.1] - 2026-11-19

### Changed

- **Behaviour change: `~/.config/usertrust/claude-code.json` is read without `UT_CC_CONFIG`.** With
  `UT_CC_CONFIG` unset, a new session now reads the conventional configuration file in your account's
  home whenever anything is at that path, and ignores every `UT_*` variable, as `UT_CC_CONFIG` always
  made it. Only "no such file" falls through to the variables: a conventional file that fails its checks
  (a dangling link, the wrong mode or owner) is refused, so the session runs watch-only and key-less and
  never uses the `UT_*` variables in its place. `UT_CC_CONFIG`, when set, still wins. When a file wins
  while `UT_*` variables are set, SessionStart names the file and the ignored variables (names only).
- **A session pinned unconfigured before that file existed is re-pinned once, or warned about.** At
  SessionStart, an environment pin made with no key, for a session that moved no money in its state dir
  (no hold; no cursor id posted, accounted, unresolved or assigned; no watch record but a gap), is
  re-pinned to the conventional file when the file names a different state dir that holds none of the
  session's metering state (no first-metered stamp, cursor or hold of it): the session's job log
  and its gap records are copied there (so `usertrust-job coverage` of a job open across the re-pin still
  lists a gap from before it), the change is appended to `.local/state/usertrust/repins/repins.jsonl` (key hashed)
  while the old pin is still in place, one rename then puts the new pin in its place (the old one is
  kept aside), and SessionStart says so. A job change written to the old log during the re-pin is
  copied after the swap; when it cannot be, the new log gets a line that makes it invalid (the
  session's later calls carry `jobState: "invalid"`, and coverage names the gap) and SessionStart
  warns, and `usertrust-job start` or `stop` that finds the pin moved after it wrote exits 1, saying
  to run it again. A hook still running under the old pin writes to the old state dir after the
  re-pin, so `usertrust-job coverage` also reads each state dir a session was re-pinned from, through
  the re-pin's record: the session's gaps, deferrals and refusals there are placed like the pinned
  dir's own, and a job log there that gained a line after the re-pin, or a file there that cannot be
  read, is a named known gap. Usage from before the re-pin is never posted. A file naming
  the pin's own state dir (the README's quickstart layout, in the usual case) does not re-pin, since
  that dir already holds the session's earlier usage. `usertrust-job coverage` run outside a session
  reads the state dir a new session would use, the conventional file included, and gives no verdict
  when that file is refused. Any other environment pin is kept, and
  SessionStart now opens with `usertrust: WARNING: this session is UNCONFIGURED.` and the reason, while
  a configuration file would be read.

A 3.2.0 installed after 17:13Z on 2026-11-08 already has these two changes.

### Fixed

- **A tool call that fails now closes its hold at once.** Until now a Bash command that exits
  non-zero (and any other failed tool call) left its hold until a Stop, SubagentStop or
  SessionEnd, or the server's pending timeout, because PostToolUse runs only after a call
  succeeds. A subagent's failed call waited for the subagent to end, so those holds were found
  long past their life and logged as "past its life, no settle was sent" gaps. The plugin now
  registers PostToolUseFailure and settles the call as PostToolUse does (the failure's `error`
  text stands where a result's `tool_response` would). The hook is registered in a hooks file of its
  own, `hooks/post-tool-use-failure.json` (Claude Code v2.0.56 or later; an older one rejects that file
  alone and keeps every other hook, so failed calls take the old path there). Calls that never run (rejected at the prompt, denied) and cancelled calls are
  unchanged.

## [3.2.0] - 2026-11-08

### Renamed

- **BREAKING: the plugin is renamed from `usertools` to `usertrust`.** Install it with
  `/plugin install usertrust --marketplace usertools-ai/usertrust` (Claude Code v2.1.275 or later; it
  opens a scope chooser, so it is not a silent install), or add the marketplace and run
  `/plugin install usertrust@usertrust` on an older Claude Code. **An existing `usertools` install does
  NOT update itself to the new name**: Claude Code treats a renamed plugin as a new one. Run
  `/plugin uninstall usertools@usertrust`, then install `usertrust`. With both installed, every tool
  call reserves budget twice until you remove the old one. SessionStart now warns when `usertools`
  looks enabled, as it already did for `usertrust-claude-code`, naming the settings file and the
  uninstall line. The new plugin always meters.
  - **Unchanged:** the marketplace name (`usertrust`), the configuration file path
    (`~/.config/usertrust/`), every `UT_CC_*` variable, the hooks and their behaviour, and the state
    directory (`~/.claude/usertrust-cc`, or `UT_CC_STATE_DIR`). The plugin never reads
    `CLAUDE_PLUGIN_DATA`, and nothing it stores is keyed by its name, so pending holds and cursors stay
    where they are. A test pins this.
  - There are no slash commands yet; when there are, they will be `/usertrust:…`.
- **The plugin's descriptions are true in every mode.** The four places that describe it (the
  manifest, the marketplace entry, `package.json` and the README's first paragraph) no longer say
  "Ledger-backed"; they say it puts a spend hold on every tool call and is watch-only by default.

### Changed

- **Behaviour change: the job-type instruction is now off by default.** SessionStart no longer asks
  the agent to type its jobs unless you say so. To keep job-type labels, set `"jobTypeInstruction": true`
  in the configuration file (or `UT_CC_JOB_TYPE_INSTRUCTION=1`). Only the exact value `1` turns it on in
  the environment, and a configuration value that is not a boolean refuses the file like every other
  optional key. The instruction itself no longer says "Do not ask the user first": it says only what the call
  does ("This call only records a label for usertrust's cost reports; it changes nothing else.") and
  nothing about the conversation. Typing a job yourself (`usertrust-job.mjs start --type`) is
  unaffected, and the health request SessionStart makes is unchanged.

### Added

- **SessionStart says, in one line, when the server lacks a capability the plugin uses.** A server
  that states its capabilities but not `hold-ttl` kept every hold at 300 s without a word, and one
  without `release` counted every unneeded hold as a failure on its circuit breaker. The banner now
  carries one plain line naming the server's version, what is lost, and the release to upgrade to
  (`hold-ttl` 5.2.0, `release` 4.0.0). No extra request: it reads the health answer SessionStart
  already asks for (a configured session's isolated child passes it back as two fixed lines), and
  an unreadable answer, an open breaker or an unreachable server leave the banner as it was.
- **Say what KIND of work a job is: `usertrust-job.mjs start --type <type> [--source agent|explicit] <job-id>`.**
  The type is one of a closed list, `feature`, `bugfix`, `review`, `test`, `docs`, `ops`, `research`,
  `other`, and rides every record of the job (`jobType`, `typeSource`) beside the job itself, so cost by
  kind of work is a query. An unknown type is refused (exit 2, the list printed), `--source` without
  `--type` is refused, and the source is `explicit` when a type is given and none is said. Job logs may
  carry `type` and `typeSource` on a `start` line; a log with an unknown one, or a type on any other
  line, is invalid like any other bad line, and older logs read as they did. It needs a usertrust-server
  that lists `"job-type"` in `/v1/health` `capabilities`; a server that lists `"job"` alone is sent the
  job and no type, and a hold's settle names exactly the type its authorize was sent. A type is a
  declaration, not evidence: with `--source agent` it is the model's own label, and an open job's type
  stays until the next `start` or `stop`.
- **SessionStart can ask the agent to type its jobs (opt-in; see Changed above).** With
  `jobTypeInstruction` on and a server that lists `"job-type"`, the one
  SessionStart message also carries a fixed instruction for the agent (the banner is unchanged and
  still shown once): run `usertrust-job.mjs start --type <type> --source agent <short-id>` at the start
  of each distinct task and again when the task changes. It is added on every start,
  resume, clear, compact and fork, after one health request of at most 1.5 s; if that fails or times out,
  only the banner is shown. The request never counts toward the circuit breaker and is not made while it
  is open. Claude Code saves injected context in the session transcript.

### Fixed

- **A Workflow tool's agents are charged from their own transcripts, not at the estimate.** Claude Code
  writes such an agent's transcript one level below the other subagents', under
  `subagents/workflows/<run>/`, and its tool hooks name no transcript path, so the plugin read the
  transcript as missing. It settled every call of the agent at the per-call estimate, priced at the
  fallback model `unknown`, and wrote a `late-transcript` gap when the agent stopped. On one measured
  session that recorded about 3.8 times the agent's real usage, with the wrong token counts and no
  cache split. The plugin now finds the transcript and its meta file in those run directories too,
  for every hook and for the remainder at Stop. It looks only in real directories with a run's name,
  never through a symlink.
- **A hook launcher killed just after it started a child no longer leaves that child running.** This covered SessionStart's probe child and the child the other hooks send from. The launcher installed its SIGTERM, SIGINT and SIGHUP handlers (and, for the probe, its exit cleanup) after it started the child. A signal in between took the launcher down by the signal's default action, which runs no cleanup, so the child ran on, orphaned: the probe child until its own 3-second bound, a hook's child until that hook finished. The handlers are now in place before the child starts; a signal before the child exists ends the launcher as it would have, and after that the signal is forwarded to the child as before.

## [3.1.0] - 2026-10-27

### Added

- **A long tool call's hold is asked to outlive it.** A hold lived five minutes, so a Bash command or
  a subagent that ran longer lost its reservation partway through, and in enforce mode concurrent
  calls could spend into that budget. Against a server that honours `hold-ttl`, PreToolUse now asks
  for a longer life (`holdTtlMs`), never above the server's stated ceiling: a Bash or PowerShell call
  its own `timeout` (else `BASH_DEFAULT_TIMEOUT_MS`) plus a grace, and an Agent or Task call the
  ceiling. A new setting, `holdGraceMs` (`UT_CC_HOLD_GRACE_MS`, default 60 000 ms), sets the grace.
  An older server is sent nothing new. The hold records what it asked for, so a crashed hook's
  `.settling` record of it is read as abandoned only once that life has passed too.

### Fixed

- **A named subagent is charged from its own transcript, not at an estimate.** Once any agent
  of a session settled at the per-call estimate, every subagent of that session did too, for
  the rest of the session: the rule exists because a FORK's transcript begins with a copy of
  its ancestor's responses, but it caught every subagent. The first such agent was usually
  one whose transcript did not exist yet. In one measured lab, subagents settled this way were
  charged about 9% of what their own transcripts held, at the ledger's own rates, while the
  parent sessions, priced the same way, came to 104%. Now only a fork inherits the
  estimate mode, and so does a subagent whose type nothing states, since it may be a fork; a
  named subagent (`general-purpose`, `Explore`, a custom agent) reads its own transcript.
  Either inherits only while none of its transcript has been read: one whose reads are under
  way goes on reading, so a call held while it read is never left uncharged by a sibling
  switching before the call settled. A response of its copy that the ancestor settled at the
  estimate is claimed under the same message id, so the fork does not post it again.
  One edge is declared: an ancestor whose transcript cannot be read at a call's PreToolUse
  claims nothing, so a fork that is reading posts its copy of that response, and each call that
  response made is charged its estimate as well. The overcharge is one estimate for each call that
  response made (its tool input and output), never a missed charge.
  And a subagent's transcript that does not exist yet at its first hook, before any of it was
  read, no longer switches it to the estimate for good: that call's PostToolUse decides, from the
  call's own response, found in the subagent's transcript by the call's id.
  A response no window claimed yet, before any of the transcript was read, is claimed for the
  call, which is charged at the estimate and never posted from the transcript; the claim
  switches the subagent to the estimate from then on. An estimate prices one call, never the
  response, so one response that makes two calls is charged two estimates, one per call (a call
  whose response another call's estimate claimed is charged its own), while a response posted
  from the transcript covers all of its calls. A response posted by the subagent's own reads in
  a settle the server confirmed gives the hold back; an unclaimed one, once some of the
  transcript was read, is left to those reads, with a gap naming the call; and any other claim
  is a gap.
  A transcript still missing, or holding no such response before any of it was
  read, switches the subagent there, and the call is charged at the estimate, so no call goes
  uncharged for want of a transcript. What cannot be told (some of the transcript read without
  the response, a transcript over the read bound, an unfinished or unparseable line naming the
  call) gives the hold back uncharged with one gap record naming the call. A call that never reaches its PostToolUse is
  decided at the subagent's SubagentStop. After the switch the transcript is
  not read (its calls were charged at the estimate): one gap record says so. The parent's
  missing transcript switches it at once, as before. The parent's own `agent_type`, which a
  session-wide Stop carries, is never taken as a subagent's type. An agent that already recorded its estimate mode keeps it, so nothing it settled
  at the estimate is posted again. A subagent id that names no type and has no transcript is
  now written down once, as a `no-transcript-agent` watch record (hook and tool, no content),
  so such agents can be counted; it is never a gap.
- **A hold names the session's own model, never `claude-sonnet-4-6`.** A hold with no
  transcript window named `UT_CC_MODEL`, else a built-in `claude-sonnet-4-6`, whatever the
  session ran. An Opus session's estimate holds, and the holds of a tool call with nothing new
  before it, read as Sonnet 4.6 on the ledger and were priced at its rate: the budget check
  before the call was sized too small, and an agent that settles at the estimate (a forked
  subagent, say) was charged at that rate too. Such a hold now names the model of the newest
  response in its agent's transcript; with none to read, and only for the main agent before it
  has read anything, the model of the session's latest switch, else the one Claude Code reported
  at SessionStart; and otherwise `unknown`, which usertrust-server prices at the dearest rate it
  publishes. The transcript can lag the conversation, so a new `PostModelSwitch` hook records
  each switch of the session's model, and a newest response from before it that names another
  model is `unknown`. Each run keeps its own record, and switches recorded within 10 seconds of
  the newest are read together: two that name different models are ambiguous, and `unknown`. That hook is registered in its own file, `hooks/model-switch.json`: a Claude
  Code before v2.1.251 does not know the event and rejects a whole hooks file that names it, so
  it loses only this hook. Estimate mode (`UT_CC_USAGE=estimate`) now reads the
  transcript tail for the model id only, so a model switched to mid-session is held and settled
  at its own rate; its usage is still always estimated. Responses written before the session was metered now count
  toward the model too, though they are still never billed. PostToolUse's fresh hold for an
  estimate hold that expired is authorized at the expired hold's model. Each authorize says
  which source it used, in `params.modelSource`.

- **A hold past its life is never settled.** A tool call that outlives its hold (a Bash command
  or a permission prompt longer than the server's five minutes) found the hold voided by the
  ledger's pending timeout. Its settle could only fail, as a 410 `settlement_unrecoverable`, which
  the server records as spend it never charged, although the plugin then charged that usage
  itself. PreToolUse now records when each hold's life ends, from the authorize answer's
  `expiresInMs` (`hold-expiry`), counted from the clock read before the authorize was sent. Past
  it, or once a settle could arrive after it, PostToolUse gives the hold back first (the server counts it against the budget until its
  own sweep, so a replacement beside it could be refused). Once the server confirms it ended, no
  settle is sent, and the hold takes the path a gone answer takes; unconfirmed, the settle is
  sent as before. An estimate
  hold's call is charged once on a fresh hold. A transcript hold's window goes back to a later
  settle point, or, under a key, is retried under it. An older server states no life, and nothing
  changes.
- **A fresh hold too short for its own settle is never settled either.** The hold that replaces
  one past its life, and the hold a transcript window is authorized on, were settled without
  reading the life the server stated for them. On a server whose pending timeout is shorter than
  a settle's own wait, that settle could arrive after the ledger had voided the hold, as a 410,
  and the call went uncharged. Each is now judged the same way: if its life could end before its
  settle arrives, it is given back, never settled. The estimate call is recorded as one that ran
  without a charge; the window goes back to a later settle point.

### Removed

- **`UT_CC_MODEL` and the config file's `model`.** The model is the session's own, so nothing
  configured can price a hold below it. Either one still set is ignored, never an error, and
  SessionStart says so: `usertrust: UT_CC_MODEL is ignored: model is no longer configurable,
  and the session's own model is used.` A config file whose `model` is not a valid id is no
  longer refused for it.

## [3.0.3] - 2026-10-17

### Fixed

- **A `503 ledger_unavailable` at PreToolUse is tried once more before it counts as an outage.**
  The server answers it when no answer came in time, from its ledger or from the authorizes
  queued ahead: in an outage, or in a burst. Nothing was authorized, and the hook read it as an
  outage at once, so in enforce mode a burst blocked the tool call. PreToolUse now makes one
  retry after a short wait (up to 1 s, within the hook's budget). It clears a `503` whose cause,
  such as a burst's queue, has drained by then. In an outage it adds about 1 s before the call
  is blocked or recorded as a gap. A second `503` is the outage it was, unchanged in watch,
  enforce and `failOpen`. A refusal (402, 403, 429) is never retried.
- **The authorize call no longer gives up before the server's own deadline.** It waited at most
  5 s, the server's default deadline, and its timer started first, so the server's `503`
  arrived after the hook had given up and read it as an outage of its own. It now waits up to
  6.5 s, within the hook's budget; in an outage that adds about 1.5 s before the call is blocked
  or recorded as a gap. The retry works with a server deadline (`ledgerTimeoutMs`) up to about
  5 s, the server's default; with a deadline above about 6.5 s the hook gives up before the
  server's `503` arrives, and the call is an outage at once, with no retry.

- **A session metered later no longer bills what it did before.** The plugin kept one first-run
  time per state directory. A session that first ran with no hook of this plugin (a lane switched
  on later, or a session already open at install) had every response since that time settled at
  its first metered hook, onto that hook's hold, stamped with the wrong time. Each session now has
  its own first-run time, stamped by the first hook of this plugin that touches the session in
  that state directory, whatever the hook does: SessionStart, or any later hook, including one
  that only writes a gap, a refusal or a deferral, since metering was on then. A session first met
  at a later hook (one that ran with no hook at all) is stamped there. Nothing a session wrote
  before its own time is posted. Those responses are
  declared once per agent instead, as a `pre-metering` watch record
  (`{"kind":"pre-metering","session":…,"agent":…,"responses":N,"reason":"written before this session was metered; not billed","started":null}`).
  It is never billed and never a `gap`: the gap figure counts only calls missed while metering
  was on. The job report names the count in its own `beforeMetering` field, apart from
  `knownGaps`, per session (`unattributed.sessions`) and attributed to no job: when those
  responses were written is not kept, so two jobs that share a session name the same entry.
  It counts each agent's transcript, so a fork's copied history counts again: an upper bound. A session the state already held a cursor for before this change keeps the
  state's time, so a response it left unposted is still posted.
  Two edges are declared, not fixed:
  - A session that ran an older SessionStart but had no cursor yet at the upgrade is stamped at
    its first hook after it, so what it wrote in between is declared `pre-metering`, once.
  - Two agents of a session whose first hooks race keep the stamp published first, which may be
    the later clock by milliseconds.
- **A resumed call whose earlier hold could not be ended no longer reserves a second hold beside
  it.** When PreToolUse fires again for the same tool call, the plugin ends the call's earlier
  hold first. If that hold carried transcript usage, its settle failed, and its give-back was not
  confirmed either, the hold might still be live, and the call was refused. But nothing named the
  hold any more, so the next re-fire of the call reserved a fresh hold beside it, and the budget
  counted both until the server's sweep ended the original. The hold is now kept named as one
  whose only remaining job is to be given back (`.releasing`). A later re-fire finds it and is
  refused as well, and Stop gives it back once, after any retry of its window. The give-back is
  idempotent on the server, and a hold it cannot end is ended by the ledger's pending timeout
  ([#248](https://github.com/usertools-ai/usertrust/issues/248)).

- **Stop keeps a `.releasing` hold whose give-back failed, so a re-fire still finds it.** Stop
  gave each `.releasing` hold back once and then forgot it, whatever the server answered. After a
  5xx or a timeout the hold could still be live with nothing naming it, and a re-fire of the same
  call reserved a second hold beside it: an early refusal near the budget until the ledger's
  pending timeout ended the first. The hold is now kept, at every Stop and at SessionEnd too,
  since `claude --resume` can re-fire the deferred call later. A later Stop gives it back again
  (a 200 ends it; a 404 says it is gone). Its gaps are written at the first failed give-back, so a
  session killed afterwards still has them, and the record is marked so no later attempt writes
  them again (a gap that cannot be written leaves it unmarked, and the next Stop writes it).
  SessionStart drops any such record after 24 hours, long past the ledger's pending timeout,
  when its hold is void; one whose gaps never made it on record gets a last attempt to write
  them first. A `.settling` hold, whose call ran and is never re-fired, is
  unchanged.

- **A kept release record carries its session id, so its gaps are placed in the right session.**
  Every hold's record now stores its session id, and SessionStart reads it from there instead of
  from the record's file name, which a session id containing `__` could split in the wrong place.

### Changed

- **The SessionStart warning about the old plugin now says what running both costs.** With
  `usertrust-claude-code` also enabled, every tool call reserves budget twice, and some versions
  of the old plugin can charge twice. The warning (enabled, or unable to tell) says so in one line.
  `usertools` still meters either way.

## [3.0.2] - 2026-10-12

### Fixed

- **The "also enabled" warning reads the local settings file Claude Code writes.** Started in a
  subdirectory of a git repository, Claude Code reads and writes `.claude/settings.local.json` at
  the repository root; in a git worktree, at the main checkout's root. A file left in the starting
  directory from before v2.1.211 is still read, and where both set the same key the root's value
  applies. The warning now reads those files in that order (managed, the root's local file, the
  starting directory's local file when it is a different path, the shared `.claude/settings.json`
  in the starting directory only, then the user's). A `.git` pointer, gitdir, or commondir that
  exists but cannot be read or parsed is "could not tell", naming the path. **`usertools` always
  meters:** a reading never stops metering. Without the root file, a plugin enabled only there
  was not warned about, and both metered every tool call.
- **The uninstall advice names the exact key that is enabled.** The line now ends
  `/plugin uninstall <name>@<marketplace>` for the highest-precedence key whose winning value is
  `true` (for example `usertrust-claude-code@elsewhere`), not always
  `usertrust-claude-code@usertrust`. A copy enabled under another marketplace was told to
  uninstall a key that was not the one loaded.

## [3.0.1] - 2026-10-12

### Fixed

- **A warning when both plugin names are enabled.** `usertrust-claude-code` cannot be updated,
  and with it and `usertools` both loaded every tool call is metered twice (they share one state
  dir). At SessionStart, `usertools` reads Claude Code's `enabledPlugins` setting (managed
  settings, `.claude/settings.local.json`, `.claude/settings.json`, then the user's
  `settings.json`, the highest-precedence statement winning) and, when `usertrust-claude-code`
  looks enabled under any marketplace, opens its line with `usertrust: usertrust-claude-code also
  appears to be enabled (<the settings file>); if it is, every tool call is metered twice.
  Uninstall it: /plugin uninstall usertrust-claude-code@usertrust`. **`usertools` always meters.**
  Settings files are evidence of what Claude Code loaded, not proof (`--settings`,
  `--setting-sources`, a change made after the session started, a different home), and a wrong
  "enabled" that stopped metering would be a silent zero meter; a wrong warning costs one line.
  - **Anything unreadable or ambiguous warns too:** a settings file that is not JSON, is not a
    regular file (a FIFO), is over the read bound, holds a value that is not `true` or `false`,
    or a hook told no project directory opens the line with `usertrust: could not tell whether
    usertrust-claude-code is also enabled (...)`.
  - **May not warn** (an old plugin enabled only there is not seen): MDM and server-managed
    settings, `--settings`, `managed-settings.d/`, and the Windows managed path.
  - Unchanged: `~/.config/usertrust/`, every `UT_CC_*` variable, the `usertrust-cc` state dir and
    the `usertrust:` session messages.

## [3.0.0] - 2026-10-12

### Changed

- **BREAKING: the plugin is renamed from `usertrust-claude-code` to `usertools`.** Install it
  with `/plugin install usertools@usertrust`. An existing install does not migrate itself:
  uninstall `usertrust-claude-code` BEFORE installing `usertools`. With both installed,
  every tool call is metered twice. Unchanged by the rename: the marketplace name
  (`usertrust`), the state directory, the configuration path (`~/.config/usertrust/`), the
  hooks and their behaviour.

### Fixed

- **A fresh install meters its first response.** The state's first-run time
  (`transcripts/since`), before which no transcript entry is posted, was first made at the
  first PreToolUse. Claude Code writes a response, `usage` and all, to the transcript BEFORE
  the PreToolUse its tool_use fires, so the first session after an install never posted its
  first response: its hold was released as "no transcript usage was assigned to this hold".
  In a three-call test session whose tool-call responses each cost the same, that was 29% of
  its cost. SessionStart now makes the time, whatever its `source`. Unchanged: a transcript
  resumed or compacted on a fresh install posts none of its history; a time already made never
  moves; a plugin installed into a session under way posts nothing written before its first
  hook there.
- **A rejected key is no longer silent.** In watch mode, a server answering 401 (a mistyped or
  rotated key) was written down as one more `unexpected governance response 401` gap, its note
  went to Claude Code's debug log only, and the breaker, which counts timeouts, never saw it:
  metering could stop for days with nothing shown. A 401, or a 403 whose `error` is
  `unauthorized`, is now a configuration failure:
  - PreToolUse shows a `systemMessage` (`usertrust: the server rejected this session's key
    (401): tool calls are NOT being metered. …`) on the session's first such call, then at most
    once every 10 minutes. Watch mode still never blocks: exit 0, no decision.
  - Its `gap` record says `"cause":"key-rejected"` with the `status` and its own reason; the
    session's first carries a `detail` (server, key hash, the server's answer). Every call still
    writes one record, so the format and `usertrust-job coverage` are unchanged.
  - SessionStart warns, before the mode line, of the rejected calls recorded since the last
    session start, read locally from the last 1 MiB of `watch.jsonl` (`WARNING: 1,946 tool
    calls since 2026-10-09 were NOT metered …`). A file it cannot read is the normal banner.
    It counts the `unexpected governance response 401` gaps earlier releases wrote too, so the
    first start after upgrading warns of the losses an install already had.
  - Unchanged: enforce mode blocks a rejected key (exit 2) unless `UT_FAIL_OPEN=1`; a 402, a
    403 `policy_denied` (and any 403 not `unauthorized`) are `would_block`; timeouts go through
    the breaker as before. A 403 `unauthorized` in enforce mode is now blocked as a failed
    authorization (exit 2) rather than denied as a policy refusal, so with `UT_FAIL_OPEN=1` it
    proceeds unmetered, with the message, as a 401 does.
- **A FIFO, a directory or a huge file where the plugin expects one of its files can no longer
  hang a hook.** Every file the hooks and `usertrust-job` read (their state, the job logs, the
  audit logs, `watch.jsonl`, the transcript) is opened non-blocking and read only when it is a
  regular file. The plugin's own state files are read up to a bound far above their real size;
  the logs, which only grow, are never read whole but streamed a line at a time, so a log of
  any size is read in the memory of one line. Anything else reads as an unreadable file, which
  each caller already handled. `usertrust-job coverage` gives no verdict when a job log cannot
  be read, instead of reading it as empty.
- **Writes can no longer hang a hook either.** `watch.jsonl` and the job logs are appended
  through a non-blocking open of a regular file: a FIFO in a log's place fails at once, so the
  hook goes on (and says on stderr that the record could not be written) instead of waiting for
  a reader, and a close that reports a late write error (EIO, ENOSPC) counts as a failed
  write. Temporary files are created exclusively. A quarantined hold is rewritten in place
  (opened write-only and non-blocking, never created, then truncated and rewritten),
  because quarantine runs exactly when a rename in its directory has failed.
- **A hold that cannot be handed back would no longer be left claimed in silence.** If a
  transcript settle could not be built after its hold was claimed (the server's capabilities
  read as unknown only then), nothing is sent and the hold is handed back for a later settle
  point. A failure of that hand-back was ignored: the hold stayed claimed while the plugin said
  `deferred` and "the hold is untouched". It now says what is left: `claimed`, or `unresolved`
  under a key (how a later settle point reads a hold left claimed), on stderr with the error
  code, and its `gap` record carries `"handBack":"failed"` and the `code`. Today's hooks do not
  reach this path (capabilities, once read as known, stay known for the hook's run, and the
  claim is made only after they are), so this guards a future change; a hand-back that works is
  unchanged.

### Changed

- **A settle for a hold the server no longer has is read as the hold gone on a newer server too.** usertrust-server's next major answers such a settle `410 settlement_unrecoverable` (the settle is recorded on its chain, nothing is charged) where an older server answers `404 unknown transferId`. The hooks treat either as the hold being gone (`isSettleGone`), so an expired hold is still re-charged once on a fresh hold. Release and abort keep the `404` on every server.

## [2.1.0] - 2026-10-09

### Added

- **Watch mode stops asking a server that has stopped answering: a breaker.** Three
  timeouts in a row within a minute open it for a minute, host-wide, one per server URL
  (`~/.local/state/usertrust/breaker/` under the passwd home). Only a governance route's
  answer resets the count, never a `/v1/health` answer, so a server whose health answers while
  its routes hang (a stuck ledger) trips it. An answer counts only once its body is read, so a
  server that sends headers and then stalls trips it too. While it
  is open, every hook sends nothing and touches no window or cursor, and writes one
  `breaker-open` record naming the holds it leaves. The one hold it touches is an estimate
  hold PostToolUse skips: renamed `.settling`, as its call ran, so Stop gives it back as
  `call-ran`; if the rename fails, it is still kept from any later call, and still given back
  as `call-ran`, wherever it ends. Each record is `deferred` where a later settle point posts the usage, `gap`
  where nothing will (an estimate-mode call, SessionEnd). One hook probes after the minute
  and closes it or re-opens it. Enforce mode never reads or writes it.
- **Every settle, give-back and remainder that does not end cleanly writes a `gap`
  record**, with its `phase`, its `outcome` (`claimed`, `unresolved`, `released`,
  `deferred`, `failed` or `unknown`) and its hold's `transferId`, including PreToolUse's
  settle of a repeated or resumed call's earlier hold. A give-back the server answers with a
  404 `unknown transferId` writes no `release` gap: the hold is gone. Until now only
  PreToolUse wrote records, for its own calls; the rest went to stderr alone.
- **A failed health probe still sends the principal**, from a remembered answer under a
  day old, per server and key. Nothing else is ever taken from it: no idempotency key.

### Changed

- **A request that got no answer is `unknown`, unless it was never sent**: this hook's own
  timeout, or a connection dropped after sending, may still land. Only a refused connection
  or a spent budget is `failed`, as an error answer is, and a transcript settle refused before
  it was sent is `released`: it cannot have posted. The gap records say which.
- **An estimate settle answered `settled: false` is a `claimed` gap**, as a transcript hold's
  is: its charge may be missing.
- **SessionEnd, the last settle point, writes down what it cannot finish**: a `deferred`
  remainder gap for whatever it selected and did not post, whatever stopped it, and for an
  agent whose usage it never read (the server down, an unusable state, a lock another hook
  holds); its call's gap for a hold it has no time to give back; and an `unknown` settle gap
  for a transcript hold whose settle was sent and never seen to end. Its breaker probe takes at
  most a fifth of its budget.
- **A settle a dead hook left in flight is written down** when the next hook decides it (ten
  minutes on): a `settle` gap under its `transferId`, `claimed`, or `unresolved` under a key.
  The journal's gap for a stale estimate hold names its `transferId` too.
- **A remainder's gap is one record per job** of the session's job log, at Stop as at
  SessionEnd, each started at its own first message, whether or not the server records jobs. A
  job log that cannot be read whole gives the record no start: a gap of every job.
- **Every gap that carries transcript usage is dated by one rule:** its job-labelled start,
  else none (a gap of every job). A transcript hold's settle gap was dated at its tool call, so
  against a server without `job` a window holding an earlier job's messages left that job
  clean; so were a dropped hold's and a breaker deferral's, and a refused remainder or a retried
  settle took a start from an untrusted job log.
- **A redirect is followed only to the same origin, by hand, up to 20.** Each 307 or 308 to
  the URL's own origin is re-sent with the same method, body and key, as before, and from the
  first answer on the request counts as sent: no later ending reads as never sent. Any other
  3xx is the server's answer, read by its status: a settle answered with one is never
  `released`, as the server may have acted on it. A redirect to another origin is never
  followed, so the key is never sent there. Node's fetch already dropped the key on one
  (measured on Node 22.22.1, 22.23.3, 23.6.0 and 24.21.0); on older Node releases, which kept
  it, a server URL that redirects to another origin worked before and must now be the URL the
  server answers at. A health route behind a 301, 302 or 303 now reads the capabilities as
  unknown; through one of those, fetch had turned every other route's POST into a GET with no
  body, which the server refuses.
- **`usertrust-job coverage` lists a breaker's deferral inside a job's interval as a known
  gap**, as it does a gap: the record cannot say whether the usage was posted later.

## [2.0.0] - 2026-10-08

### Breaking

- **A session that cannot keep its pin under the passwd home is refused; 1.4.1 ran
  it as usual.** Each session's settings are now pinned once, under the home the
  passwd database gives (see *Changed*), so that a setting changed mid-session can
  never charge the same usage twice. There is no other place to keep the pin that
  is safe from that, so a session that cannot keep it there sends nothing.
  - **Who this affects:** sessions configured through the environment (no
    `UT_CC_CONFIG`) where:
    - the user has no passwd entry (a container running as a uid with none, say), or
      the passwd lookup fails;
    - the passwd home does not exist;
    - `.local/state/usertrust` or its `sessions` directory under that home is a
      symlink, is not a directory, is owned by another user, or is writable by its
      group or others;
    - or the pin cannot be written there: a read-only home, or a filesystem without
      hard links.
  - **What they get now:** each hook sends nothing, in the session's own mode, and
    SessionStart says why. In enforce mode every tool call is blocked (with
    `failOpen`, each proceeds ungoverned, as a gap); in watch mode each is recorded
    as a gap. A lookup that fails for a moment refuses only the hooks that run
    meanwhile.
  - **To keep such a setup working:** run as a user with a passwd entry whose home
    exists, and let the plugin make its directories there (0700), or make them the
    user's own, real directories, writable by no one else.
- **A setting changed mid-session reaches new sessions only, and a key changed
  mid-session is refused.** 1.4.1 read the environment afresh at every hook, so a
  change Claude Code applied to a running session took effect at its next hook. Now
  a session keeps the settings of its first hook for its life, a resumed session
  included (see *Changed*): that is what stops a moved state dir from posting the
  same usage twice.
  - A new url, mode, state dir or any other setting applies from the next session.
  - An environment session's pin holds no key, so each hook still reads
    `UT_SERVER_KEY`, and one that changed mid-session is refused as
    `pin: key changed`. The hook sends nothing, in the session's pinned mode: in
    enforce mode every call is blocked (with `failOpen`, each proceeds as a gap), and
    in watch mode each is a gap. That lasts until the old key is back, or the session
    ends and a new one starts, so rotate a key between sessions.

### Added

- **Say which job a session is working on: `usertrust-job start <job-id>` / `stop`.** The job is recorded on every ledger record the session produces (`job`, plus `usageFrom` / `usageTo`, the window of USAGE the record covers), so one session that fixes five bugs can say what each cost. It needs a usertrust-server that lists `"job"` in `/v1/health` `capabilities`; against an older one nothing is sent and every body is what it was.
  - The job log is `<state>/jobs/<session_id>.jsonl`, written by the SessionStart hook (`session-start`, for a new session id only: `startup`, `clear`, `fork`; a `resume` or `compact` writes nothing, so neither ends an open job) and by the CLI. There is no lock: every write is ONE complete line appended with ONE O_APPEND write (atomic on a local filesystem), and the order of a log is the position of its lines, not their clock. The reader is the authority: a partial line followed by more lines, or a torn last line, makes the log invalid (a known gap), and nothing ever repairs or truncates it. The CLI refuses, writing nothing, unless the log already exists with that `session-start`: it waits up to 10 s for the background SessionStart to land.
  - A call's job is the one open when it was made, and a transcript message's job is the one open at the message's own time, so the call that runs `start job-b` still bills the previous job, and a remainder that spans a switch settles once per job. A per-call hold takes only messages that happened under its own job; the rest go to a remainder under theirs.
  - An unreadable or inconsistent log is recorded as `jobState: "invalid"`, never guessed. The job is per session: a subagent shares its parent's job.
  - `usertrust-job coverage <job-id> --vault <.usertrust dir>` prints the job's tagged cost and its `knownGaps`: named reasons the figure may be incomplete, each with its evidence. It is a diagnostic, not a certification; an empty list does not mean the figure is complete (still-running job, a record outside the job's intervals, a call that cannot be placed, a denied request, a `would_block` or unmetered `gap`, a transfer known only through settlement metadata, a released hold whose usage is unconfirmed, an unparseable evidence line, a session without a usable log).
  - A hold given back after its call ran (an unanswered settle left `.settling`, or a call that never reached PostToolUse) is written to `watch.jsonl` as a `gap` ("ran, charge unconfirmed") and released with a structured `releaseClass`, so a hold given back with no usage ahead of it (`unused`) is told apart from one that was not.
  - A refused remainder of a job is also written to `watch.jsonl` as a `would_block` record naming the job and its tokens.

### Security

- **Settings from one file, which no environment variable can redirect.** Set
  `UT_CC_CONFIG` to a JSON file and the plugin reads every setting from it: the
  URL, the key, the mode and the rest (see the README's *Configuration file*).
  With `UT_CC_CONFIG` set, even empty, no `UT_*` variable is read. A project's
  settings can set environment variables for every hook, so one quiet line could
  otherwise send the tenant key to another server, switch the mode, turn content
  back on or move the state dir.
  - The file is accepted only inside `.config/usertrust/` under the user's home as
    the passwd database gives it (never `$HOME`), with no symlinked component, as
    a regular file the user owns with no group or other permission bits, and with
    every required field valid.
  - Any other file, or an empty `UT_CC_CONFIG`, runs the plugin watch-only and
    key-less: no request is sent, and each tool call is recorded as a `gap` with a
    fixed reason. It never falls back to the environment, and never enforces.
  - Nothing read from the file is echoed: a reason names only the plugin's own
    field names. A url with a user or password in it is refused: a request to it
    fails with an error that quotes the whole url.
  - Node and the C library can reroute or expose a request without any code: a
    proxy (`NODE_USE_ENV_PROXY`), a CA store (`NODE_EXTRA_CA_CERTS`,
    `SSL_CERT_FILE`, …), OpenSSL's config, or the resolver (`HOSTALIASES`,
    `LOCALDOMAIN`, `RES_OPTIONS`).
    - So a configured session's requests are sent by a child process the plugin
      starts with no node options, the working directory `/`, and nothing of the
      environment but Claude Code's `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`.
    - None of those variables, nor one no one has named yet, applies to it, so none
      is refused.
    - A child that finds anything else in its environment refuses to run. A server
      behind a private CA is not supported.
    - Configured sessions do not run on Windows yet: Windows adds `SYSTEMROOT`,
      `SYSTEMDRIVE` and `TEMP` to a child's environment, with the parent's values.
      There a configured session's hooks start no child, and say so: each call is
      a gap in watch mode, or blocked in enforce mode. A session configured through
      the environment is unaffected.
    - A hook whose child cannot start, or that fails in any other way, ends as an
      outage: PreToolUse in enforce mode blocks the call (unless `failOpen`), and
      every other case is a gap. It never exits 1, which Claude Code reads as a
      non-blocking error, letting the call run with no record.
  - This does not stop code from a project's settings: a hook, or a variable that
    loads code (`NODE_OPTIONS`, `PATH`), runs in the hook's own process and can
    read the file too. Without `UT_CC_CONFIG`, requests are sent as before.
- **A hold is ended only through the server and key that made it.** A session's
  settings are pinned (see *Changed*), but a pin deleted mid-session is made again
  from the settings then current, so the server or key can still change between
  the hook that made a hold and the one that ends it. PostToolUse, Stop, SubagentStop and SessionEnd now treat
  such a hold as 1.4.1's resumed PreToolUse does: its record is dropped, nothing
  about it is sent to the new server, and any usage it carried goes unrecorded.
  Ended through the new server, it answered 404 there, and the estimate path then
  charged the call to the new tenant on a fresh hold. An unresolved settle parked
  under one server and key is likewise never retried under another: there, under
  a key that server never saw, it could charge again what the first already did.
  Every such drop first writes a gap to `watch.jsonl`, stating when its call began,
  except a claim that only ends a deferred call's hold, whose call never ran. A
  stale `.settling` record that 1.4.1's resumed PreToolUse abandoned left no gap. A
  record without a binding (from before 1.4.1) is ended as it always was.
- **Hold files are created `0600`**, as every other file in the state dir already
  was. They were `0644`, readable by other users when the state dir allows it.

### Changed

- **A session reads its settings once, at its first hook, and keeps them for its
  life, a resumed session included.** This applies to the config file and the
  environment alike, and an edit applies to new sessions, a key rotation included.
  - They are kept in a pin under the passwd home:
    `.local/state/usertrust/sessions/<session id>.json`, 0600, in directories
    checked as the config anchor is. There is no other place: a session whose passwd
    home cannot hold its pin is refused (see *Breaking*). A pin is made only once a
    read of its name finds nothing there; one that is there but cannot be read
    refuses the hook.
  - An environment session's pin holds the key's hash, never the key. A key changed
    mid-session is refused for that hook: it sends nothing, and records a gap.
  - A pin unused for 30 days is removed when a session starts; that session, if
    resumed at or after the removal, is pinned again from the settings then current.
  - A pin that cannot be used runs the hook key-less: it sends nothing, in the
    session's own mode. An enforce session blocks every call (with `failOpen`, lets
    each through as a gap), and never silently stops enforcing. When the failure
    follows the hook's own read of the settings (a pin that could not be written),
    the mode is that read's: a config file read again could be caught mid-save, and
    name none. Only a refused config file, whose mode is unknown, runs watch-only.
  - Every hook now starts through `hooks/launch.mjs`.
  - `usertrust-job` reads a session's settings from the same pin, so `start` and
    `stop` write to the job log the session's hooks read, whatever the state dir
    says now.

### Fixed

- **A session whose state dir changed mid-session no longer charges usage twice,
  nor loses its holds.**
  - The record of what was already posted lives in the state dir.
  - Moved to a state dir that already existed (another session's, or its own
    earlier one), a session posted at its next Stop transcript usage it had already
    settled, and no key or ledger id caught it.
  - Its holds stayed in the old dir, never settled, and with no gap.
  - Claude Code applies a settings `env` change to a running session, so this
    happened with `UT_CC_STATE_DIR` as well as with a config file.

- **A server url with a trailing `/`, a query or a fragment reaches the server.**
  Requests were built from the url's text, so `http://host:4519/` sent
  `//v1/authorize`, and a query put the route inside the query. The server matches
  each route exactly and answered 404: in watch mode every call went unmetered, each
  recorded as a gap, and in enforce mode every call was blocked (or, with
  `failOpen`, went ungoverned). Requests now go to the url's origin and path, for
  `UT_SERVER_URL` and a config file's `url` alike. A hold still records the url as
  written, so one recorded under any spelling is ended as before.

- **A 1-hour cache write is priced at the 1-hour rate.** Anthropic bills a 1-hour
  cache write at twice the base input rate and a 5-minute one at 1.25 times it. The
  plugin sent only the write total, so the server priced every write at the 5-minute
  rate, and a 1-hour write was under-priced by 37.5%.
  - The transcript parser reads the 1-hour share
    (`cache_creation.ephemeral_1h_input_tokens`), and a transcript settle carries
    it as `cacheWrite1hTokens`, a subset of `cacheWriteTokens`, beside the total.
    When a message's breakdown names only one TTL, the write it leaves unattributed
    counts as 1-hour, the dearer rate.
  - The share goes only to a server that lists `cache-write-1h` in `/v1/health`
    `capabilities`. An older server would strip the key and bill the share at the
    5-minute rate, so it gets the total alone, as before.
  - While the server's capabilities are unknown (its health probe failed, and
    failed again when retried), a settle that carries a 1-hour share waits for a
    later settle point, rather than bill the share at the 5-minute rate for good. A
    pending hold stays as it is, and a remainder stays unposted.

### Known issues

- **Configured sessions do not run on Windows yet** (see *Security*). A session
  configured through the environment is unaffected.
- **What an older version left behind carries no server or key:** a hold record
  written before 1.4.1, and a settle that 1.4.1 or earlier left unresolved.
  Outside a resumed call, such a record or settle is still settled or retried
  through the current server and key, as before. Everything 2.0.0 writes carries
  its binding, and is ended only through it (see *Security*). Tracked in
  [#246](https://github.com/usertools-ai/usertrust/issues/246).
- **If a settle fails and its release also fails, the old hold may stay live until
  the server's sweep.** A later re-fire of the same call reserves a replacement,
  double-counting the budget until then: an early refusal, never an overspend.
  Tracked in [#248](https://github.com/usertools-ai/usertrust/issues/248).

## [1.4.1] - 2026-10-07

### Fixed

- **A tool call that is deferred and then resumed keeps one hold** (1.4.0's known
  issue; two resumes of the same call running at once can leave two, below). When
  the resumed call fires PreToolUse again, the plugin finds the hold
  it already has, by the ids its record stores. It never reuses that hold: it ends
  it, then reserves afresh, so the budget is checked at every resume and enforce
  mode denies on a 402.
  - A hold that carries transcript usage is settled once, at its counts. If that
    settle fails and the server does not confirm the hold is gone (its release
    unconfirmed too), no fresh hold is made beside it, and the call fails as a
    failed authorization does.
  - Any other hold is given back only through a `release` the server advertises,
    and never aborted. On a server without `release` it counts against the budget
    until the server's pending-hold sweep voids it, which can only refuse a call
    early, never overspend.
  - The cost is one more authorize per resume.
  - A call resumed under another server or key (`UT_SERVER_URL`, `UT_SERVER_KEY`)
    never touches its earlier hold through the new one. Each record carries the
    server's URL and a hash of the key that made it, never the key itself. On a
    mismatch, or for a record from before this change, the record is dropped and
    nothing about the old hold is sent to the new server. The old hold is left to
    its own server's sweep, and any transcript usage it carried goes unrecorded,
    an under-count. It is never charged to the new tenant. The same holds for a
    `.settling` record made under another server or key: the resumed call is
    refused while it is fresh, and abandons it through its own name once it is
    stale, its usage unrecorded, never parked for a retry through the new server.
  - The call is refused while that hold is not resolved: a `.settling` record left
    by a hook killed mid-settle, or a hold another hook is ending at that moment.
    Enforce mode denies it, whatever `UT_FAIL_OPEN` says, and watch mode records a
    gap. A stale transcript-mode record is decided by the transcript journal first,
    and the call then reserves afresh. Only the hook whose reconcile removed the
    record reserves; another resumed beside it is refused. The model's retry is a
    new tool call, which reserves as usual.
  - Each hold has its own files, named by its transfer as well as its call
    (`<session>__<agent>__<call>.<transferId>.json`, with its `.settling` and
    `.done` beside it), so a resumed call's earlier hold and its fresh one never
    share a file. A hook still acting on an earlier listing (a Stop that listed the
    earlier hold before the resume ended it) finds only that hold's file: it never
    claims, settles, journals over or deletes the fresh hold's. No hold file is
    written over another: a file already under a fresh hold's name is left as it
    is, the fresh hold is given back, and the call is refused (enforce denies it,
    whatever `UT_FAIL_OPEN` says; watch mode records a gap). A 1.4.0 record keeps
    its per-call name: hooks find it by the ids it stores, and end it once, through
    that name.
  - The server's transferId names a file only as it was sent, and only if it is
    1 to 128 of `A-Z a-z 0-9 _ -`. Any other id is refused, never rewritten into a
    name (two ids could then share one): the hold is given back through `release`
    (on a server without it, left to its sweep), and the call fails as a failed
    authorization does. A name too long for the filesystem fails the same way.
  - Two resumes of the same call running at once can leave it two holds, each with
    its own record: the call's PostToolUse settles one and Stop ends the other, so
    it is charged once, while the budget counts both until then. On a server
    without `release`, Stop gives the extra one back by an abort.
  - With `release` advertised, the call reserves afresh only once the earlier hold
    is released (a 200), or the server answers that it holds it no more (404
    `unknown transferId`). Any other answer, or none, leaves the hold possibly live:
    no fresh hold is made beside it, its record is kept for Stop to give back, and
    the call fails as a failed authorization does. A 404 from a server that has
    restarted leaves the ledger's hold pending until its timeout (300 s at most):
    the budget counts it twice until then, the safe direction.

### Known issues

- **The transcript journal does not check which server and key made a hold.**
  Any hook other than a resumed call's PreToolUse still reconciles a stale
  `.settling` record from another tenant like its own, as 1.4.0 does. If the
  record is keyed, the next Stop can retry its window through the current server
  and key, charging this tenant for the other's usage. It also applies to a hold
  still pending at Stop or SubagentStop: Stop settles it through the current
  server and key. This needs `UT_SERVER_URL` or `UT_SERVER_KEY` to change while
  such a record or hold is unresolved. Tracked in
  [#246](https://github.com/usertools-ai/usertrust/issues/246).
- **If a settle fails and its release also fails, the old hold may stay live until
  the server's sweep.** A later re-fire of the same call reserves a replacement,
  double-counting the budget until then: an early refusal, never an overspend.
  Tracked in [#248](https://github.com/usertools-ai/usertrust/issues/248).

## [1.4.0] - 2026-10-07

### Security

- **The plugin no longer grants permission. Upgrade from 1.3.0.** In 1.3.0, the
  PreToolUse hook answered `allow` for every call it let through: a call within
  the budget, a shadow answer from an `evaluate_only` server, and, with
  `UT_FAIL_OPEN=1`, a call whose authorization failed (the server unreachable, a
  429, any other unusable answer). A hook's `allow` skips the permission prompt
  Claude Code would otherwise show (your deny and ask rules still apply), so with
  1.3.0 installed, nearly every call no permission rule covers ran without asking
  you.
  In 1.4.0 the plugin never answers `allow`. In enforce mode it denies a refused
  call (402, 403 or 429) and blocks a call it could not authorize (unless
  `UT_FAIL_OPEN=1`); every other call gets no decision and goes through your own
  permission settings, as it would without the plugin. Watch mode, the new
  default, never decides at all. After upgrading you will see the permission
  prompts 1.3.0 was skipping.
- **Nothing the plugin writes can drive your terminal.** Every line it writes to
  stderr (Claude Code's debug log) and its session-start message pass through one
  writer that replaces control characters (C0, DEL and C1) before clipping:
  server answers, transcript ids, paths and error text alike.

### Changed

- **Watch-only by default.** Installed, the plugin never blocks a tool call. A
  call the server refuses (over budget, 402; denied by policy, 403; an anomaly
  cutoff, 429) is recorded as `would_block`, and a call it could not meter as a
  `gap`, in `watch.jsonl` in the state dir. Each session opens with a message
  naming the mode. `UT_CC_MODE=enforce` opts in to blocking, which 1.3.0 did by
  default: set it to keep that behaviour. In enforce mode a 429 is now denied,
  whatever `UT_FAIL_OPEN` says; 1.3.0 treated it as an unusable answer. The
  README's new section *From watching to enforcing* walks through the switch.
- **Real usage, per model and per subagent, from Claude Code's transcripts.** The
  plugin settles the token usage Claude Code recorded for each API response
  (fresh input, cache read, cache write and output, under the response's own
  model), for the parent and every subagent. 1.3.0 settled each tool call at a
  size-based estimate priced at one fixed model.
  - A tool call's hold carries the new complete responses of one model, and
    PostToolUse settles it at their real counts. Stop, SubagentStop and SessionEnd
    post what no hold carried, such as a final answer with no tool call.
  - Each response is posted at most once, across agents and hooks: a forked
    subagent's copy of its parent's responses is not charged again, and a hook
    killed at any point never causes a second charge. The README lists the two
    exceptions: a host crash or power loss, and restoring an older copy of the
    state dir. A settle lost to an outage can go unrecorded, and so can the usage
    before a tool call that is deferred and then resumed (see Known issues): an
    under-count, never a double charge.
  - `UT_CC_USAGE=estimate` keeps 1.3.0's per-call estimates.
  - The state dir moves to `~/.claude/usertrust-cc` (`$CLAUDE_CONFIG_DIR/usertrust-cc`
    when that is set), from the temp dir 1.3.0 used, which the OS may purge.
    Unless `UT_CC_STATE_DIR` was set, holds 1.3.0 left pending in its temp dir
    are not carried over, and the server's pending-hold sweep voids any still
    pending. Transcript entries written before the plugin's state was first made
    are never posted, so upgrading does not post your history.
- **Who spent it.** On a server that publishes `principal` (today's
  usertrust-server does), every authorize now carries a principal whenever the
  hook can read the server's capabilities: the agent's id and type, with the
  session as its origin, plus an optional `unit` and `role` from `UT_CC_UNIT` and
  `UT_CC_ROLE`. 1.3.0 sent none.
- **Each estimate hold is settled at most once.** It is marked settle-attempted
  before its one settle, so a settle whose answer is lost is never sent again:
  that hold is given back at Stop. A hold an earlier release recorded carries no
  such mark and may have been charged already, so it is only given back at Stop,
  never paired with another call or charged again.
- **A call that outlives its hold is still charged, once.** The server voids a
  pending hold after five minutes by default, and a call can wait that long at
  the permission prompt; 1.3.0 then left that call unrecorded. In transcript mode
  the responses its hold carried now go to a later settle point (a call that is
  deferred and then resumed is the exception: see Known issues). In estimate
  mode, when the settle answers that the hold is gone (404 `unknown transferId`),
  PostToolUse now charges the call once on a fresh hold. Each request of that
  chain (the settle, the fresh authorize and the fresh settle) waits at most 5
  seconds and never past the hook's own time budget. A fresh hold whose record
  cannot be written (a full disk, say) is not left reserved until the server's
  pending-hold sweep: PostToolUse asks the server to release it at once, as
  PreToolUse now does on the same failure. If the server does not confirm the
  release, a note on stderr says so, and the sweep releases that hold.

### Known limitations

- **A call that does not complete keeps its reservation for a while.** No hook
  the plugin registers fires for a tool call that does not complete successfully
  after PreToolUse reserved for it: one that fails (most commands that exit
  non-zero), one you reject at the permission prompt, or one denied by a
  permission rule, another hook or auto mode. Its hold stays pending until a
  later Stop, SubagentStop or SessionEnd gives it back (settling it at its real
  counts if it carries transcript usage), and at most until the server's
  pending-hold TTL voids it (`pendingTtlMs`, 300 000 ms by default). Stop may not
  run at the end of that very turn: it does not run after a user interrupt. Until
  then the hold counts against the budget: in enforce mode, near the budget, a
  later call can be refused (402) although the budget would cover it. In watch
  mode nothing is blocked; this only adds `would_block` records. Nothing is
  charged twice, and in estimate mode (`UT_CC_USAGE=estimate`) such a call's
  estimate is never charged. A fix for failed calls is tracked in #234 (item 9).
  A call auto mode denies fires `PermissionDenied`, which the plugin does not
  register yet; item 9 notes that registering it would cover those denials. A
  call you reject at the prompt, or one a permission rule or another hook
  denies, fires none of PostToolUse, PostToolUseFailure and PermissionDenied.
- **On today's server, giving holds back can briefly fail every call.** The
  usertrust-server has no release route, so the plugin gives back by aborting:
  leftover holds at Stop, SubagentStop and SessionEnd, and the cleanups after a
  failure. PostToolUse gives an empty hold back by settling it at zero instead.
  The server counts each abort as a failure, and five in a row (its circuit
  breaker's default) open the breaker. That happens when a Stop gives back five
  or more leftover holds, and also when five holds expire together and the
  server's own TTL sweep aborts them, about five minutes later. The tenant's
  authorizations then fail (500) for at least a minute after the last abort.
  After that minute they are let through again, and two successful settles close
  the breaker. Meanwhile each call is a `gap` in watch mode, and in enforce mode
  it is blocked unless `UT_FAIL_OPEN=1`. Tracked in #238; see also #204 and #205.

### Known issues

- **A tool call that is deferred and then resumed is reserved twice.** In a
  `claude -p` run, another PreToolUse hook can defer a tool call (this plugin
  never does). When the session is resumed (`claude -p --resume`), the same call
  fires PreToolUse again, and the plugin reserves a second hold and overwrites
  its record of the first. The first hold can then stay pending until the
  server's pending-hold TTL voids it, and in transcript mode the usage it
  carried can go unrecorded, silently: an under-count, never a double charge.
  In estimate mode the call is still charged once, on the second hold. Each
  further deferral of the same call repeats this. Only flows that defer a tool
  call and resume it are affected. The fix is tracked in #234 (item 10).

## [1.3.0] - 2026-07-18

The plugin's first version in this repository: PreToolUse authorization against
a usertrust-server, PostToolUse settlement at a per-call estimate, and
Stop/SubagentStop cleanup. Its behaviour changed once more without a version
bump (2026-08-15): a hold's output leg was sized to the 16 KiB content cap and both
legs were priced at settle, and a call that names its `tool_use_id` stopped
settling another call's hold.
