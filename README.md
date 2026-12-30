<p><a href="https://usertrust.ai"><img src="packages/ui/brand/usertrust-mark.svg" alt="usertrust" width="100%"></a></p>
<p><a href="https://usertrust.ai"><img src="https://usertrust.ai/kit/images/readme-kernel.svg" alt="Kernel for the AI-native. usertrust decides which calls your agents may pay for, and keeps the record." width="100%"></a></p>

# usertrust™

Financial governance for AI agents. Governed LLM calls become tamper-evident, auditable transactions.

An open source TypeScript package that puts a budget limit on AI calls. Set a spending limit, wrap the Anthropic, OpenAI or Google SDK you already use, and usertrust estimates each call before it is sent. A call whose estimate is over what is left is refused and never reaches the provider. It runs inside your program, with no gateway between you and the provider.

It works from an estimate, so the provider can bill more than was held. It does not stop a call already under way for passing the budget. `dryRun` needs no ledger server. The limit holds for calls made at the same time through one `trust()` client; separate clients and processes each count on their own.

```typescript
import { trust } from "usertrust";
import Anthropic from "@anthropic-ai/sdk";

// dryRun: true — skips TigerBeetle so you can try instantly.
// Audit chain and policy engine still run.
// You still need a provider API key — dryRun skips the ledger, not the provider call.
const client = await trust(new Anthropic(), { dryRun: true, budget: 50_000 });

const { response, receipt } = await client.messages.create({
  model: "claude-fable-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Analyze this contract" }],
});

console.log(receipt);

// Required cleanup. Without it the process may not exit.
await client.destroy();
```

`new Anthropic()` reads your key from `ANTHROPIC_API_KEY`. `usertrust init` saves the key you give it in `.usertrust/.env` but does not export it, so a fresh shell has no key. Run the example with Node's own `.env` loader:

```bash
node --env-file=.usertrust/.env app.mjs
```

or `export ANTHROPIC_API_KEY=...` yourself first.

To see usertrust work with no key and no money, run `npx usertrust demo` (the demo itself makes no network call). It runs in a temporary vault, never yours, with a pretend client: it makes three governed calls, then one the PII rule refuses and one the budget refuses, and checks the chain it wrote. Without `--json`, every line starts with `demo: no AI was called, no money was spent`.

That's it. One function wraps any supported LLM client. Governed calls are checked against policy and budget, metered and recorded on the audit chain; a call whose record could not be written says so on its receipt (`auditDegraded`, see [LIMITATIONS.md, section 5](https://github.com/usertools-ai/usertrust/blob/master/LIMITATIONS.md#5-one-audit-writer-per-vault-one-process-at-a-time)).

### Expected Output

Successful governed calls return a `receipt` like this one.

```jsonc
// A real capture, not an illustration: scripts/capture-evidence.mts runs this
// against a real TigerBeetle and commits what comes back. `usage` and
// `pricing` are the two halves of the reconciliation surface — ceil(sum(counts
// x rates / 1000)), floored at 1, reproduces `cost` from the record alone.
{
  "transferId": "tx_msm19wxa_a107246b",
  "cost": 104,
  "budgetRemaining": 49896,
  "auditHash": "f4a15bc63fc64bcdab2dcca67718d6a89469311e01cb16fa9dd7bb0c31286654",
  "chainPath": ".usertrust/audit",
  "receiptUrl": null,
  "settled": true,
  "model": "claude-fable-5",
  "provider": "anthropic",
  "timestamp": "2026-08-09T16:45:13.634Z",
  "usageSource": "provider",
  "usage": {
    "inputTokens": 317,
    "outputTokens": 131,
    "cacheReadTokens": 87,
    "cacheWriteTokens": 43
  },
  "meter": {
    "costBasis": "usd-proxy",
    "rateSource": "table"
  },
  "pricing": {
    "appliedRates": {
      "inputPer1k": 100,
      "outputPer1k": 500,
      "cacheReadPer1k": 10,
      "cacheWritePer1k": 125
    },
    "tableVersion": "2026-08-09"
  }
}
```

For an endpoint classified as cloud, a model id written the way a gateway or cloud platform writes it (a Bedrock, Vertex or OpenRouter id, a `-latest` alias without a row of its own, or an id in another case) is priced at the fallback rate, the table's dearest, and reports, exports and the dashboard can show its provider as `unknown`. To refuse such a call instead, set `unknownModelPolicy` to `"deny"`. See [LIMITATIONS.md](https://github.com/usertools-ai/usertrust/blob/master/LIMITATIONS.md) section 16 for how to price such an id.

## Install

```bash
npm install usertrust @anthropic-ai/sdk
npx usertrust init
```

`npx usertrust init` does not install the package into your project, so the `npm install` line is required. `import { trust } from "usertrust"` fails until it runs.

usertrust wraps your provider's own client and does not install it. Install the SDK for the provider you use beside it: `@anthropic-ai/sdk` for the example above, `openai`, or `@google/genai` for Google Gemini (`npm install usertrust @google/genai`). All three are declared as optional peer dependencies (`@anthropic-ai/sdk` 0.116.0 or newer, below 2, `openai` 7.4.0 or newer, `@google/genai` 1.52.0 or newer). Optional peers are not installed for you, so you install the one you use yourself.

`init` is interactive in a terminal. It asks for your provider API key (Anthropic `sk-ant-`, OpenAI `sk-` and Google `AIza` keys are detected from their prefix; any other provider you name yourself) and writes it to `.usertrust/.env`. The key is typed masked, never echoed. The budget prompt offers a total of $5 (50,000 usertokens), which Enter accepts; it is a total for the project and does not reset. Without a terminal (`--json`, a pipe, CI), or when you give no key, `init` still creates `.usertrust/.env` as an owner-only template of commented lines, so `node --env-file=.usertrust/.env` always has a file to read; a `.env` that exists is left as it is, and running `init` again over an existing vault exits 0 and keeps its config. A new or rewritten `.env` is always owner-only (mode 600): `init --reconfigure` writes a fresh owner-only file and renames it over the old one, whatever the old file's mode, and replaces a symlinked `.env` rather than writing through it. An Anthropic, OpenAI or Google key is first checked against that provider's models endpoint (unless you pass `--skip-verify`); a key that fails the check is still written, with a warning. A key for a provider you name yourself is not checked at all, even though `init` reports it as valid, so a wrong key there shows up only on the first real call.

Without a terminal (CI, scripts, a container build), run `npx usertrust init --json`: it creates the vault without prompting and without asking for a key.

This creates a `.usertrust/` vault in your project root with the default config and policies; the audit chain, `audit/events.jsonl`, is created by the first governed call.

The vault is owner-only on Linux and macOS: every directory usertrust creates in it is `0700` and every file `0600`, and a `.usertrust/` another user owns is refused. On Windows usertrust does not set or check permissions, because POSIX modes do not map to ACLs: the vault folder's inherited ACL governs who can read it. Keep the vault (and a usertrust-server's `stateDir`) under your own user profile, or give the folder an owner-only ACL yourself. See [LIMITATIONS.md](https://github.com/usertools-ai/usertrust/blob/master/LIMITATIONS.md).

Both module systems work on Node ≥ 22.12:

```js
import { trust } from "usertrust";        // ESM
const { trust } = require("usertrust");   // CJS
```

The package ships a single ESM build; `require()` loads it through Node's built-in `require(esm)` support, which landed unflagged in 22.12. There is no second CJS build, so a process gets exactly one copy of the module graph, and with it one shared audit writer per vault, whichever way you load it. Budget state is not shared that way: each `trust()` client builds its own budget mutex, in-flight hold accounting and holding wallet. On Node 22.0–22.11 `require("usertrust")` fails with `ERR_REQUIRE_ESM`; `import` works on any Node ≥ 22.

## Integration

Works with the Anthropic (`@anthropic-ai/sdk`), OpenAI (`openai`) and Google Gemini (`@google/genai`) SDKs:

```typescript
import { trust } from "usertrust";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";

// Anthropic
const anthropic = await trust(new Anthropic());
const { response, receipt } = await anthropic.messages.create({ ... });

// OpenAI
const openai = await trust(new OpenAI());
const { response, receipt } = await openai.chat.completions.create({ ... });

// Google Gemini: the client reads GOOGLE_API_KEY, the name `init` stores a Google key under
const google = await trust(new GoogleGenAI({}));
const { response, receipt } = await google.models.generateContent({ model: "gemini-2.5-flash", contents: "..." });

// With options (full mode — requires TigerBeetle)
const client = await trust(new Anthropic(), {
  budget: 100_000,
});
```

On a Google client `models.generateContent` and `models.generateContentStream` are governed. `generateContentStream` resolves to the stream itself, as the SDK's does, with the settled receipt on it: `const stream = await google.models.generateContentStream({ ... })`, then `for await (const chunk of stream)` and `await stream.receipt`. Every other Google method is refused unless it is free, as on the other providers (below): the billable ones (`models.embedContent`, the image and video methods, `chats.create`, `live.connect`, `batches.create`, `interactions.create`, `tunings.tune`, `caches.create` / `update`, the `fileSearchStores` uploads, imports and creates), every `*Internal` method, `authTokens.create`, `files.upload`, and the SDK's raw transport (`apiClient`, `getNextGenClient()`, a next-gen resource's `_client`, `live.auth`, `live.webSocketFactory`) reject with a `PolicyDeniedError` naming the method, and record a `policy_denied` audit event, before the SDK is called. `files.upload` sends the file's bytes with no PII scan: to upload a file and then pass it to `generateContent`, list it, `allowUngoverned: ["files.upload"]` (audited as `ungoverned_call`, and unredacted), or upload on the original client. With automatic function calling (a callable tool in `config.tools`, AFC not disabled), `generateContent` is metered per round: usertrust runs the loop itself, each round its own governed call, and the envelope carries `receipts`, one per round. `generateContentStream` with automatic function calling is refused the same way for now, because a streamed loop is not yet metered round by round: use `generateContent`, or set `config.automaticFunctionCalling.disable: true` and run the tool calls yourself. Reads, lists, deletes, `models.countTokens` and cancels run free (`@google/genai` 1.52.0 or later).

By default, usertrust refuses ungoverned methods such as `embeddings.create`, `messages.batches.create` and `chat.completions.parse`. The promise rejects with `PolicyDeniedError` (`ungoverned_method: <path>`) before the SDK runs. usertrust tries to record `policy_denied`.

Most GET and DELETE methods run unaudited. Six are refused by default because they can start work or remove spending controls. Named POSTs such as `messages.countTokens`, `moderations.create` and cancels also run unaudited. To run an eligible method unmetered, use `trust(client, { allowUngoverned: ["embeddings.create"] })`. usertrust logs these calls as `ungoverned_call`. `client.withOptions(...)` shares the same controller unless it changes the transport (`baseURL`, `fetch`, `fetchOptions`, …), which usertrust refuses.

Clients in one process share their vault's audit writer. Separate processes cannot write to one vault: give each process its own vault (`vaultBase`), or send their calls through one `usertrust-server`.

Governed `create()` and `generateContent()` calls return `{ response, receipt }`. Anthropic's `parse()` and `stream()` helpers and Google's `generateContentStream()` keep the SDK's return shape. Here's a sample receipt.

```typescript
{
  transferId: "tx_m4k7r2_a1b2c3",
  cost: 142,
  budgetRemaining: 49_858,
  auditHash: "a3f8...",
  chainPath: ".usertrust/audit",
  receiptUrl: null,
  settled: true,
  model: "gpt-5.6-sol",
  provider: "openai",
  timestamp: "2026-03-16T12:00:00.000Z"
}
```

To print a receipt in plain words, dollars first, import `formatReceipt` from `usertrust/receipt`:

```typescript
import { formatReceipt } from "usertrust/receipt";

console.log(formatReceipt(receipt));
```

```
$0.0142 (142 usertokens)
gpt-5.6-sol via openai
held, then charged 142 usertokens; 49,858 usertokens ($4.9858) left in the session budget
sealed a3f8c1d92b4e... in the audit chain at .usertrust/audit
receipt tx_m4k7r2_a1b2c3, 2026-03-16T12:00:00.000Z
```

It reads receipt fields only, so it cannot print a model's response, and it strips control characters from every string. A receipt that is not settled says so, and a local model's cost is shown as nominal units, never as dollars, unless its rates are set as amortized dollars (`local.rateClass: "amortized-usd"`), in which case it is shown in dollars.

### Settings, budgets and many agents

- **Settings live in the config file.** Options such as `pii` are read from the config file `trust()` loads: `.usertrust/usertrust.config.json` by default, or the file you pass as `configPath`, which is read INSTEAD of the default (edit the one in use, or a setting such as `pii: "block"` stays off). See [Config](#config). `pii` can also be passed to `trust()` itself, e.g. `trust(client, { pii: "block" })`, which overrides the file; any option `trust()` does not declare is refused by name rather than ignored.
- **A budget belongs to one `trust()` client, seeded from the spend the vault has recorded.** `trust(client, { budget })` gives that client its own budget, set when the client is created to the budget minus the spend already recorded in the vault (`.usertrust/spend-ledger.json`). Two clients created before either has settled a call each start with the full amount; a client created after another has settled starts with what is left; and a client that is already running does not see another client's later spend. To share one budget across callers, use `usertrust-server`.
- **With TigerBeetle, do not create one `trust()` per agent.** Each ledger-backed client holds its own connection to the ledger. In our testing, the 9th simultaneously open ledger-backed client in one process never finished connecting, and no error was raised; a TigerBeetle replica also holds at most 64 registered clients and evicts the least recently used. For more than a few agents, run `usertrust-server` (see `packages/server/README.md`): agents call it over HTTP, and it keeps one controller and one ledger connection per tenant, shared by every agent of that tenant.

## Inspect

```bash
npx usertrust inspect
```

```
+--------------------------------------------------------------+
|  * usertrust vault                                           |
|  Budget: 38,420 / 50,000 UT remaining (76.8%)                |
|    (the enforced budget, as of 2026-03-16T12:00:00.000Z)     |
|  Chain: 847 events | Integrity: SHA-256 verified             |
|  Merkle root: a3f8c1d92b4e7f01...                            |
+----------+--------------+--------+---------------------------+
| Time     | Model        | Cost   | Receipt                   |
+----------+--------------+--------+---------------------------+
| 12:00:04 | claude-fable | 342 UT | tx_m5xunpc0_a1b2c3d4      |
| 11:59:52 | gpt-5.6-sol  | 118 UT | tx_m5xunk1q_9f3e21ab      |
+----------+--------------+--------+---------------------------+
```

The header gives the budget and where it came from, the chain length and integrity verdict, and the start of the Merkle root; the table lists the last 10 events, newest first. `usertrust inspect --json` returns the same data as JSON.

## CLI

Every command except `ui` supports `--json` for machine-readable output.

```bash
usertrust demo          # See it work: no key, no network, no money (a temporary vault, a pretend client)
usertrust init          # Create .usertrust/ vault
usertrust inspect       # Vault bank statement
usertrust health        # Entropy diagnostics (6 signals, 0-100 score)
usertrust verify        # Verify audit chain integrity and completeness (+ external anchors, --receipts)
usertrust anchor        # External anchoring: init|pubkey|now|status|export|export-bundle|doctor|rotate|resume
usertrust snapshot      # Checkpoint/restore vault state
usertrust tb            # TigerBeetle process management
usertrust ui            # Open the visual ledger (usertrust-ui)
usertrust completions   # Shell completions (bash, zsh, fish)
```

There are more: `policy`, `pricing`, `budget`, `secret`, `skill`, `audit`, `export` and `report`. The [CLI reference](https://usertrust.ai/docs/cli/) covers every command.

`usertrust snapshot restore <name>` writes the snapshot's files over the live ones, so events appended after the snapshot are dropped, with no warning and no backup, and exits 0 even when it refuses; `snapshot create` takes no writer lock. Stop every usertrust process that writes the vault before you create or restore a snapshot. Read the `Snapshot restored:` line, or parse the `--json` output and test `.success === true`, not the exit code. See [LIMITATIONS.md](https://github.com/usertools-ai/usertrust/blob/master/LIMITATIONS.md) section 15.

### JSON output

Every command except `ui` supports `--json` for scripting and CI:

```bash
usertrust inspect --json | jq '.data.remaining'
```

### Shell completions

```bash
# Bash
usertrust completions bash > ~/.local/share/bash-completion/completions/usertrust

# Zsh
usertrust completions zsh > "${fpath[1]}/_usertrust"

# Fish
usertrust completions fish > ~/.config/fish/completions/usertrust.fish
```

### Error messages

All errors include fix suggestions and documentation links:

```
Ledger unavailable: connection refused

  Hint: Start TigerBeetle 0.17.x (tigerbeetle format … then tigerbeetle start --addresses=127.0.0.1:3001) or use { dryRun: true } to skip the ledger.
  Docs: https://usertrust.ai/docs/errors/ledger-unavailable
```

`usertrust tb start` only prints the manual steps and does not start TigerBeetle, so the hint above refers to them. Start TigerBeetle as described in [Running TigerBeetle](#running-tigerbeetle), or use `{ dryRun: true }`.

## Config

Create `.usertrust/usertrust.config.json`:

```json
{
  "budget": 50000,
  "tier": "pro",
  "pii": "block",
  "circuitBreaker": { "failureThreshold": 5, "resetTimeout": 60000 },
  "patterns": { "enabled": true },
  "audit": { "rotation": "daily", "indexLimit": 10000 }
}
```

`budget`, `tier`, `pii`, `parentUserId` and `scope` can also be passed to `trust()` (and to `createGovernor()`), and override the file: `trust(client, { pii: "block" })` blocks PII whatever the file says. Every other setting (`circuitBreaker`, `patterns`, `audit`, …) is read from the file only. Besides these, its own options (`configPath`, `dryRun`, `vaultBase`, `endpoint`, `allowUngoverned`), any key passed to `trust()` is refused by name: it throws a `TypeError` such as `trust(): unknown option "circuitBreaker" (set it in .usertrust/usertrust.config.json)` instead of being ignored. So does a `pii` value the config does not allow. `allowUngoverned` is for `trust()` only: `createGovernor()` refuses it by name.

`defineConfig` takes the fully resolved `TrustConfig`, in which every field that has a default is required, and returns it parsed through the schema, so it does not accept a partial object. To build a config in code, pass overrides to `loadConfig`: it reads `.usertrust/usertrust.config.json`, replaces each top-level field you give (the whole field, not a merge) and validates the result. The actual config file must be `usertrust.config.json` (JSON format):

```typescript
import { loadConfig } from "usertrust";

// Read the config file, override some fields, validate the result
const config = await loadConfig({
  budget: 50_000,
  pii: "block",
  circuitBreaker: { failureThreshold: 5, resetTimeout: 60_000 },
  audit: { rotation: "daily", indexLimit: 10_000, failClosed: false },
});
```

## Features

**Double-entry ledger** — TigerBeetle-backed financial transactions with two-phase lifecycle (PENDING, POST, VOID). Not a counter.

**SHA-256 hash-chained audit** — Every event links to the previous event's hash. Tamper-evident by construction. Append-only JSONL.

**Merkle proofs (RFC 6962)** — Inclusion and consistency proofs for public verifiability. Any third party can verify a specific event existed in the chain.

**External anchoring** — Ed25519-signed chain-head checkpoints pushed to an append-only store the vault operator cannot rewrite (S3 Object Lock, protected git branch, SIEM). Even a fully re-hashed, internally-consistent rewrite of the events an anchor covers fails verification against the externally-held root; events appended after the last anchor are covered only by the next one. Ships a native SigV4 S3 sink (no AWS SDK), `anchor doctor` to probe whether the writer identity can actually delete or overwrite in the store, and `anchor export-bundle` to hand an auditor the records in one file. See the [anchoring guide](https://github.com/usertools-ai/usertrust/blob/master/docs/anchoring.md).

**Policy engine** — 12 field operators (`eq`, `gt`, `in`, `regex`, etc.) with soft/hard enforcement. Block specific models, cap costs. A rule's effect is `deny` or `warn`; there is no approval step.

**PII detection** — a pattern scan of each request's prompt text for email, phone, SSN, Luhn-validated credit card, IPv4 and common secret formats (API keys, cloud and GitHub tokens, JWTs, private keys). usertrust checks governed calls before they go to the AI company, and you choose whether to block, redact or warn. It reads the prompt (messages, input, contents), not tool definitions or other request fields, and never the response; see [what it does and does not cover](https://usertrust.ai/docs/policy/pii).

**Circuit breakers** — Per-provider failure isolation. When a provider starts failing, the breaker opens and requests fail fast instead of cascading.

**Pattern memory** — Keeps a history of model, cost and outcome by hash in `.usertrust/patterns/memory.json`, and can suggest a model from it (`suggestModel()`). It does not route calls: nothing in the SDK changes the model on the strength of what it recorded, and proxy mode is not implemented.

## Why this exists

AI agents operate with financial authority. Every LLM call costs money. Without governance:

- There is no audit trail when an agent spends $500 on a hallucinated loop
- There is no budget enforcement across multiple concurrent agents
- There is no way to prove what happened after the fact
- A race condition between two agents can double-spend the same budget

A counter in a database is not a financial ledger. `usertrust` uses the same double-entry, two-phase commit pattern that banks use. Within one `trust()` client, PENDING holds reserve the budget atomically. POST settles. VOID releases. The audit chain is hash-linked and Merkle-provable.

## Enforcement

Budget enforcement is local. Connect a replicated TigerBeetle cluster for production (see [Running TigerBeetle](#running-tigerbeetle)), or pass `dryRun: true` to skip the ledger (audit and policy still run). Remote proxy mode is not implemented — passing `proxy` to `trust()` or `createGovernor()` throws.

Try it first with `dryRun: true`, as in the example at the top. For full mode, run TigerBeetle as below.

### Running TigerBeetle

Full mode needs a TigerBeetle replica at `127.0.0.1:3001`, the default address. Run the TigerBeetle release that matches the ledger client your install resolved. usertrust depends on `tigerbeetle-node` exactly `0.17.9`, and a replica evicts a client whose release it does not support (`client_release_too_high` for a client newer than the replica). `npm ls tigerbeetle-node` in your project shows the client's version (0.17.9 when this was written); set `TB_VERSION` below to it. These commands were run on Linux on arm64 with the 0.17.9 `tigerbeetle-aarch64-linux.zip` asset; for another platform, take the asset for your platform from the [release with that version](https://github.com/tigerbeetle/tigerbeetle/releases).

```bash
TB_VERSION=0.17.9   # the tigerbeetle-node version `npm ls tigerbeetle-node` shows
curl -sSL -o tigerbeetle.zip "https://github.com/tigerbeetle/tigerbeetle/releases/download/${TB_VERSION}/tigerbeetle-aarch64-linux.zip"
unzip tigerbeetle.zip
./tigerbeetle format --cluster=0 --replica=0 --replica-count=1 --development 0_0.tigerbeetle
./tigerbeetle start --addresses=3001 --development 0_0.tigerbeetle
```

Format the data file once; start the replica each time you need it.

**These commands start ONE replica in `--development` mode: a local full-mode run, not a production deployment.** A single replica has no replication and no high availability: lose its data file and the ledger is gone. For production, deploy a replicated TigerBeetle cluster following TigerBeetle's own guidance ([cluster recommendations](https://docs.tigerbeetle.com/operating/cluster/), [deploying](https://docs.tigerbeetle.com/operating/deploying/)), and give the controller all the replica addresses (`tigerbeetle.addresses`).

TigerBeetle and its client need `io_uring` on Linux, and Docker's default seccomp profile blocks it; with it blocked, the client cannot start. In a container, run with `--security-opt seccomp=unconfined` (or a seccomp profile that allows `io_uring`). On a host where `kernel.io_uring_disabled` is set, it must be `0`.

## Visual ledger

```bash
npx usertrust-ui
```

One desk, read-only on the vault, at `http://127.0.0.1:4180` (or the next free port): Spend, Share of spend, Ledger and Now side by side. Any window fills the screen from its title bar. See [packages/ui](./packages/ui/README.md).

## Verify

Standalone verification with zero dependencies:

```bash
npx usertrust-verify .usertrust
```

```
Vault integrity: VERIFIED (UNANCHORED — internal consistency only)
Chain length: 847 events
Merkle root: a3f8c1...d92b
Hash algorithm: SHA-256
First event: 2026-03-01T08:12:44.000Z
Last event: 2026-03-16T14:33:21.000Z
All hashes: valid (847/847)
```

The verify package has zero runtime dependencies. It reads JSONL, recomputes SHA-256 hashes, and checks the chain. Anyone can verify a vault without trusting the usertrust SDK.

`usertrust-verify` takes the path to the `.usertrust` directory; `usertrust verify` takes the project root that contains it. Giving `usertrust-verify` the project root reports a missing audit directory, not a tampered chain.

`usertrust-verify .usertrust --tx <id>` prints one transaction's receipt, including the metering behind its charge: the four token counts (with the 1-hour part of a cache write), the rates per 1,000 tokens that priced them, the pricing table version and the usage source, so, when the receipt carries the token counts and rates, you can rebuild the metered cost by hand (a charge capped at its hold is lower than that). Every value is read from the settled event in the chain; a field the receipt does not carry prints `not in receipt`. Its verdict reads `* VERIFIED *` only when the Merkle row is `INCLUSION VERIFIED` (an anchor covers the transaction and a key is pinned); a chain that merely checks out reads `CHAIN INTACT, NOT ANCHORED`.

**Known issue, present in current releases (first documented in 4.1.0):** an audit log whose newest events were removed can read as verified. Without anchors the chain is checked only against itself, so a vault whose newest events were cut, and whose `.meta` file was deleted or rewritten to match, passes `usertrust verify` and `usertrust-verify` (exit 0, `UNANCHORED`). If the `.meta` file is left alone, the cut is reported only until the next governed call from a freshly started process; after that, verification passes over the shortened chain. To detect a removal, enable anchoring and run with `--anchors <file>` and `--pubkey <pem>`: a rollback below an anchor then fails with `ANCHOR_MISMATCH`. Without `--pubkey` the anchors are not checked, and the vault still passes as `ANCHOR_UNVERIFIABLE`. `usertrust verify --receipts <file>` also fails (exit 1, `INCOMPLETE`) when a receipt you kept names an event the log no longer holds. An anchor catches the deletion of the records it covers (those up to the tree size it recorded); records appended after the last anchor are still unanchored. Emptying `events.jsonl` while its `.meta` sidecar remains is not silent: the next append continues from the sidecar's hash and verification reports the gap. Enable [external anchoring](https://github.com/usertools-ai/usertrust/blob/master/docs/anchoring.md) if the chain is your evidence. See `LIMITATIONS.md` section 8.

With [external anchoring](https://github.com/usertools-ai/usertrust/blob/master/docs/anchoring.md) enabled, verification goes further: the auditor fetches signed checkpoints from an append-only store the operator cannot rewrite and pins the public key out-of-band — so even a fully re-hashed rewrite of the events an anchor covers fails:

```bash
usertrust anchor init                                     # once: mint identity; record the key somewhere other than the vault
usertrust anchor pubkey > vault-key.pem                  # the key THIS vault holds: compare it with your own copy, never pin from it
usertrust anchor now --sink-file /mnt/worm/anchors.jsonl  # from cron or CI

# or publish straight to S3, after checking the store really refuses deletes
usertrust anchor doctor --sink-s3 bucket=audit-anchors,region=us-east-1
usertrust anchor now    --sink-s3 bucket=audit-anchors,region=us-east-1

npx usertrust-verify .usertrust --anchors anchors.jsonl --pubkey root.pem --require-external-anchor
```

## Uninstall

Removing usertrust is more than `npm uninstall`. What it leaves behind, and where:

- **Per project:** delete `.usertrust/`. It holds the audit chain, receipts, spend ledger, config and, if you gave one to `init`, your provider key in `.usertrust/.env`. It also holds the vault's identity and anchor state; read the anchor-key bullet below before deleting it if you want to continue an anchor chain.
- **Packages:** `npm uninstall usertrust usertrust-server usertrust-verify` (whichever you installed).
- **Anchor signing key:** `usertrust anchor init` writes the private key outside the vault, at `~/.usertrust/keys/<vaultId>.anchor.pem` (mode 600). Deleting `.usertrust/` does not delete it. `usertrust anchor rotate` always writes each new key to `~/.usertrust/keys/<vaultId>.anchor.<timestamp>.pem`, even when the first key was placed elsewhere with `--key-file`; a key at a `--key-file` path stays wherever you put it. Each of these survives removal too. Keeping the keys does not by itself keep the anchor chain: continuing it needs the vault's own identity and anchor state (under `.usertrust/`) as well as the keys, and a reinitialised vault mints a new id and keypair. Delete the keys securely if you are retiring the vault. Also remove any anchor store you created, such as the file given to `--sink-file`.
- **usertrust-server:** stop the process, then delete its `stateDir` (one vault per tenant) and its config and tenant-key files. Versions up to and including 4.1.0 also wrote a `.usertrust/patterns/` folder in the server's working directory, outside `stateDir`; delete it if it is there.
- **Claude Code plugin:** remove the plugin with Claude Code's plugin commands, then delete the configuration file under `~/.config/usertrust/` (it holds the server key), the plugin's state directory (the `stateDir` in the configuration file; with no configuration file, `$UT_CC_STATE_DIR`, else `usertrust-cc` under `$CLAUDE_CONFIG_DIR`, else `~/.claude/usertrust-cc`; and when the file is missing, empty or refused, a session's gap records can fall back to `.claude/usertrust-cc` under the account's home as the system records it, whatever `$CLAUDE_CONFIG_DIR` says), and `~/.local/state/usertrust/` (per-session pins, which can also hold the server key). Each pin in `~/.local/state/usertrust/sessions/` records its session's state directory and keeps it even after the configuration file is gone, so read the pins' `stateDir` fields and delete those directories BEFORE you delete the pins. A later plugin session prunes pins idle for 30 days, so do not wait for that. If the server key may remain on a shared machine, rotate it.

**Where `~` is.** The anchor key lives under the `$HOME` of the account that ran `usertrust anchor init` (Node's `os.homedir()`). The plugin looks for its configuration file and `.local/state/usertrust` under the account's home as the system records it (`os.userInfo().homedir`), which can differ from `$HOME` under `sudo` or in some containers. Find it with `node -p "require('os').userInfo().homedir"` and check both places before concluding the files are gone. The plugin's state directory defaults to `usertrust-cc` under `$CLAUDE_CONFIG_DIR` when that variable is set, and under `~/.claude` otherwise.

## License

Apache 2.0

---

usertrust™ is a trademark of Usertools, Inc.
