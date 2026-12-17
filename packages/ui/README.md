# usertrust-ui

Local web UI for a [`usertrust`](https://usertrust.ai) audit vault: one desk that shows what a vault has spent, where it went, a filterable live-tailing ledger of every governed agent action, and what is happening now, with built-in per-transaction verification.

```bash
npx usertrust-ui            # serve the vault in the current directory
```

Then open `http://127.0.0.1:4180` (opens automatically unless `--no-open`).

## What you get

- **One desk** — Spend, Share of spend, Ledger and Now sit side by side, and any window fills the screen from its title bar. Which window fills the desk, the spend range and the split are kept in memory only, so a reload or a followed link opens the defaults.
- **Spend** — what the vault has spent over time, per bucket, over a range you choose.
- **Share of spend** — where the spend went, by lane, role, model, kind or provider.
- **Ledger** — every ledger event as a row: its transfer's outcome, the model, the time in UTC, the actor, the kind, the transfer id, the cost in dollars, then in UT, the ledger's unit (1 UT = $0.0001, one hundredth of a cent; an estimated cost is marked) and chain integrity. Full-text search, faceted filters with counts, sorting, virtualized for large vaults.

- **Live tail** — new events stream in over SSE as they are written; each appended event is re-verified (hash + linkage) before it renders. Tampering mid-session raises a red integrity banner. A project with no vault yet shows "No governed calls yet", and its first calls appear as they are written.
- **Inspector** — select a row to see its call, cost and chain fields, docked beside the list on a wide screen, and a one-click **Verify** that runs the `usertrust-verify` check and renders a thermal-receipt style result under its verdict: verified (only when the receipt proves inclusion against an anchor), consistent, unanchored (the chain agrees with itself, with no anchor to check it against), failed, or not found in any of the vault's audit segments.
- **Now** — the vault's facts (spend, the budget and where it came from, chain status, and whether an anchor file is present: file presence, not a verification verdict) and what it is doing now: the spend rate, a projection and the last record.

The job type is what the caller declared when it authorized the job; the server does not check it: it is a label and it prices nothing. It is a filter in the ledger, a field in the inspector and the `job_type_declared_not_checked` column of the CSV export, and a record with no type counts as `untyped`.

The header shows the usertrust logo, bundled into the page (it works offline and costs no request). The logo and the name are trademarks of Usertools, Inc. and are not licensed under Apache-2.0: see `brand/LICENSE` and the repository's `TRADEMARKS.md`. A fork or modified version must remove the mark and rename.

Dark only: there is no light theme. No font is shipped or fetched: the page names its font families, and the browser uses one only where it is already installed.

## The boot

When the desk opens it plays a short boot drawn from the vault's own record: blocks are written wave by wave (one wave for each checkpoint in the vault's anchor mirror, up to 24: a vault with more checkpoints than that is drawn as an even sample of 24, and one with fewer than three gets three equal waves; a wave is brighter when it covers more events), then break apart and become the usertrust mark. It claims nothing. It makes one request, `GET /api/vault-facts` to this server, and draws the mark bundled in the page.

- **At most once per browser tab session.** The flag is set when the boot starts, so a boot that then does not run still uses up the once.
- **Skip:** any key, a click or a tap. These do not skip: a modifier or lock key, a function key from F1 to F12 (so help, reload, full screen and the developer tools still work), a key held with Ctrl, Alt or Meta, a key pressed while text is being composed, and Enter or Space on the link when it has focus (they press the link). Tab goes to the link and stays there while the boot is up. The key that skips is not passed on to the desk, and neither are its repeats while it is held.
- **Off for good:** the "Don't show this again" link sets a flag in this browser's local storage.
- **The way back:** open the desk once with `?boot=on` at the end of the address. It plays the boot again, clears the flag, and takes the parameter out of the address.
- **Reduced motion:** the finished mark is shown for about a second and a half, with no motion.
- **When it does not play:** the facts do not come within three seconds, the server's own check of the chain fails, or the checkpoint record cannot be read, disagrees with itself, or names more events than have been read yet. A pass of light over a record that does not hold up would say what is not true, so nothing is drawn.

## Usage

```bash
npx usertrust-ui [rootDir] [--port N] [--no-open]
```

| Flag | Meaning |
|------|---------|
| `rootDir` | Project root containing `.usertrust/` (default: cwd) |
| `--port N` | Bind exactly this port (default: probe 4180-4199) |
| `--no-open` | Don't open the browser |
| `--allow-host NAME` | Also answer requests whose `Host` is `NAME` (repeatable; see [Reaching it from another device](#reaching-it-from-another-device-opt-in)) |

If `usertrust` (the core CLI) is installed alongside, `usertrust ui` launches the same server.

## A past position

Open the dashboard with `#at=N` in the address to see the vault as it was recorded at record `N + 1`, and Back returns to live. `N` is a position counted from 0, so `#at=0` is the first record; the page names a position `N` record `N + 1`. The point is kept in the address, so a link opens the same point. At the point, the Ledger lists the records up to it. The Spend and Share windows keep running to now whatever is pinned. The page holds the newest 100,000 records of a vault. In a larger vault, a point older than those has an empty list (it says the point is before the first record it holds).

The page reads it from `GET /api/at`, which takes exactly one of `?pos=N` (a position counted from 0, a whole number; past the last record it answers the last one, with `clamped: true`) or `?t=<ISO-8601 time with Z or an offset>` (the last position whose records are all at or before that time; send a `+` as `%2B`). Giving both or neither is a 400, a `pos` that is not a whole number or a `t` that is not a time is a 400, and a `t` before the first record, or any `pos` in an empty vault, is a 404. `GET /api/totals` answers each category's spend and calls over every record of the vault, with the top 100 keys per dimension and a `more` count for the rest. Both are read-only `GET`s, answered only for the host names the server accepts: loopback by default, and any name allowed with `--allow-host` (see below).

## Security model

- **Loopback only.** The server binds `127.0.0.1` and rejects requests whose `Host` header is not loopback (DNS-rebinding guard). It also rejects any request other than `GET`, `HEAD` or `OPTIONS` whose `Origin` is another site (CSRF guard). `--allow-host` adds host names to both lists and leaves the bind address alone.
- **Each route takes only its own methods.** Any other method gets 405, `OPTIONS` included, and no response carries an `Access-Control-*` header, so another site's page can never complete a cross-origin request to it.
- **The vault is never written.** There are two writes, and neither touches it:
  - `POST /api/export` writes a markdown export, and only to a directory inside the project root (never inside the vault).
  - `PUT /api/settings` saves a dashboard setting to the settings workspace, outside the vault (see [Settings](#settings)).
- **Settings writes need a token.** At each start the server makes a random token. The page reads it from `GET /api/session` and sends it in an `x-usertrust-token` header, and a write without it, or with a wrong one, is refused with 403. The token defends against other web pages: a page from another site has no way to read it, so it has no way to send a settings write (browser CSRF). **It does not defend against other programs or users on this machine.** Anything that can reach the port can read the token and change settings, as it can already read the dashboard.
- **No secrets on the wire.** The audit chain stores metadata (hashes, costs, task types) — never raw prompts or completions — so the UI cannot leak them.
- **Nothing leaves the machine by default.** The one remote load, the usertrust mark, is off unless you turn it on (below).

## Settings

Dashboard settings (for example a monthly plan) are kept outside the project and its vault, in a private workspace for each project:

- **Where:** `~/.usertrust/workspace/<id>/settings.jsonl`, where `<id>` is the first 32 hex digits of the sha256 of the project root's real path. Set `USERTRUST_WORKSPACE_DIR` to keep workspaces under another directory instead. It must be an absolute path; a relative one is refused and settings are off.
- **Never inside the project.** A workspace that would sit anywhere inside the project root, or inside its vault (wherever the vault points, if it is a link), is refused and settings are off. So are settings for a project whose `.usertrust` is neither absent, a directory, nor a link to a directory (a file, say, or a link that does not resolve), since then nothing says where the vault is. This is decided before anything is created, and checked again at every request.
- **What:** one line per change, each dated from the moment it takes effect, so a view of the past uses the value in force then. Nothing is rewritten or removed. The server dates each change itself; a request cannot backdate one.
- **When:** nothing is created until the first save. The directory is made mode `0700` and the file `0600`. A workspace that is a symlink, belongs to another user or is open to others, or whose settings file has a second name (a hard link), is neither read nor written, and the dashboard says why.
- **Off by default for a project rooted at or above your home directory.** The default location, `~/.usertrust/workspace`, is then inside the project (for a project rooted at the home directory, inside its vault, `~/.usertrust`). The dashboard still runs, with settings off and a note saying so. To turn them on, set `USERTRUST_WORKSPACE_DIR` to a directory outside the project.

## Reaching it from another device (opt-in)

By default the dashboard answers only `127.0.0.1:<port>` and `localhost:<port>`. To open it from your phone through a private network proxy such as `tailscale serve`, which forwards to the loopback address, name the host the proxy presents:

```sh
usertrust-ui --allow-host my-mac.example-tailnet.ts.net
tailscale serve --bg http://127.0.0.1:4180
```

- `--allow-host NAME` is repeatable. The server then accepts a `Host` header of exactly `NAME` or `NAME:<port>`, and a write (any method but `GET`, `HEAD` or `OPTIONS`) whose `Origin` is `https://NAME`, `http://NAME` or `http://NAME:<port>`. Every other `Host` and every other `Origin` is still refused with 403.
- `NAME` must be a plain DNS host name: letters, digits and `-` in dot-separated labels. A wildcard, an IP address, a port, a scheme or a path is refused and the server does not start (exit code 2).
- The server still binds `127.0.0.1` only. There is no option to bind another address.
- It prints one line at start naming the allowed hosts. **Use it only behind a private network such as Tailscale serve; never behind a public tunnel.** Anyone who can reach the host name can read the dashboard, and can also fetch the settings token and change settings: the dashboard has no login of its own.

## The usertrust mark (opt-in)

Off by default. When it is on, the header shows the usertrust mark beside the name, loaded from the usertrust website. The mark is not part of this package.

- **What is fetched:** one SVG, the usertrust website's own icon, `https://usertrust.ai/favicon.svg`. Nothing else.
- **When, and by what:** your browser fetches it each time the page loads, and only while the setting is on. The usertrust-ui server makes no request.
- **What is sent:** a plain `GET` with no query string, no cookies (`crossorigin="anonymous"`) and no `Referer` (`referrerpolicy="no-referrer"`). Because it is a CORS request, the browser adds an `Origin` header naming this page's local address, for example `http://127.0.0.1:4180`. Like any web request, it also shows usertrust.ai your IP address, your browser's user agent and the time.
- **If it fails:** the page shows no mark and no error. A load still unfinished after 5 seconds is abandoned. The header keeps its layout either way.

Turn it on in the vault config, `.usertrust/usertrust.config.json`:

```json
{
  "remote": { "kit": true }
}
```

To turn it off, set `"kit": false` or remove the `remote` section. Only the JSON boolean `true` turns it on. The page applies a change within a few seconds, without a restart. The `usertrust` SDK ignores this section.

## Markdown export

Prefer files over a web UI? The same receipts export to an Obsidian-ready markdown vault:

```bash
usertrust export --markdown <dir>
```

Each receipt becomes a note wikilinked to its predecessor, so the hash chain renders as a chain in graph view.
