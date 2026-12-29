# AGENTS.md

Instructions for coding agents and human contributors working in this repository.

This file is the single source of truth for architecture, invariants, and conventions. Read it
before changing anything under `packages/`. Everything here is verifiable against the code; where a
rule exists to prevent a specific failure, the failure is stated.

---

## What usertrust is

usertrust is a financial-governance SDK for AI agents. A single call — `trust(client)` — wraps a
provider SDK client (Anthropic, OpenAI, Google) in a JavaScript `Proxy` so that every governed LLM
call becomes a two-phase, double-entry ledger transaction plus an entry in a tamper-evident,
hash-chained audit log. A separate zero-dependency package, `usertrust-verify`, lets an auditor
recompute and verify that log without trusting the SDK that produced it.

The product claim is *independent verifiability*. Most of the invariants below exist to keep that
claim true.

Two entry points:

- `trust(client, opts)` — wraps a provider SDK. Full governance: policy, PII, prompt-injection
  detection, ledger, audit, receipts.
- `createGovernor(opts)` (`usertrust/headless`) — SDK-free `authorize` / `settle` / `abort` for
  callers who own their own HTTP path. Deliberately thinner: **no injection detection, no
  redact-on-egress, no `audit.failClosed` enforcement**, and settlement **re-resolves** rates from
  the authorize-captured model and endpoint instead of carrying the authorize-time resolution.

---

## Repository layout

Monorepo, npm workspaces (`packages/*`). `site/` is a Next.js app and is **not** a workspace.

| Directory | npm name | Notes |
|---|---|---|
| `packages/core` | `usertrust` | The SDK. `bin: usertrust`. Exports exactly `.`, `./headless`, `./pricing`, `./receipt`. |
| `packages/verify` | `usertrust-verify` | Zero-dependency standalone verifier. `bin: usertrust-verify`. |
| `packages/openclaw` | `usertrust-openclaw` | OpenClaw plugin integration. |
| `packages/server` | `usertrust-server` | HTTP server surface. |
| `packages/acs-adapter` | `usertrust-acs-adapter` | ACS adapter. |
| `packages/ui` | `usertrust-ui` | Visual ledger (bundled front end; `build` = `tsc && vite build`). |
| `packages/monte-cristo` | `usertrust-monte-cristo` | Simulation engine. Not in the release lockstep. |
| `packages/claude-code-plugin` | `usertrust-claude-code` | `private: true`. Ships `hooks/*.mjs`; no `src/`. The workspace name is internal; the plugin is published as `usertrust` (`/plugin install usertrust --marketplace usertools-ai/usertrust`). |

The first six are version-locked and released together. `monte-cristo` and `claude-code-plugin`
are not. Each of the six names any other it depends on at exactly its own version, never a range
such as `"*"`: the release sets and checks those pins (docs/releasing.md, "Sibling dependencies
are pinned").

**No brand asset is committed to this repository**, with ONE settled exception: no font file of any
kind (Usertools Sans and every other face, first-party or OFL), no logo or mark, no lattice code.
The exception is `packages/ui/brand/usertrust-mark.svg`, the logo `usertrust-ui` bundles into its
header so the dashboard shows it offline, and `packages/ui/brand/LICENSE` beside it. It is NOT
Apache-2.0 (the LICENSE there and `TRADEMARKS.md` say so). `site/scripts/no-brand-assets.test.mts`
allows those two paths by exact name (`BRAND_EXCEPTIONS`); a third file in that folder, or a second
mark anywhere, fails it, and `packages/ui/tests/brand-mark.test.ts` pins the mark's sha256 so a
modified mark fails too. A fork that modifies the mark must remove it (`TRADEMARKS.md`). `site/` loads them at
runtime from the brand kit, `https://usertrust.ai/kit/`, served with `access-control-allow-origin: *`:
`site/app/globals.css` and `site/app/r/brand.css` point `@font-face` at `kit/fonts/` with
`font-display: swap` and system fallback stacks, and server-rendered images (`/og`, the receipt
share card) use the sha384-pinned loader `site/app/r/lib/kit-fonts.ts`. The guard is
`site/scripts/no-font-files.test.mts`, in the site's `npm test` and so in `site-build`: it fails
on any `.woff`, `.woff2`, `.ttf`, `.otf` or `.eot` that `git ls-files` lists anywhere in the repo,
and on any site source that names a font URL other than the kit's. A legitimate non-brand fixture
is allowlisted there by exact path, with its reason. A face the kit does not serve yet is added to
the kit first, never committed here.

### `packages/core/src` map

| Area | Files |
|---|---|
| Governance | `govern.ts`, `headless.ts`, `streaming.ts`, `detect.ts`, `default-deny.ts`, `config.ts`, `proxy.ts` |
| Ledger | `ledger/{client,engine,pricing}.ts` |
| Audit | `audit/{chain,canonical,merkle,verify,read,dead-letters,rotation,entropy,quarantine}.ts` |
| Anchoring | `audit/{anchor,anchor-verify,anchor-doctor,anchor-setup,anchor-last-run,s3-sink,sigv4}.ts` |
| Policy | `policy/{gate,default-rules,pii,pii-content,injection,canary,decay}.ts` |
| Board | `board/{board,director,concerns}.ts` |
| Budget | `budget/{allocation,attribution,context,runway}.ts` |
| Runtime | `resilience/{circuit,scope}.ts`, `memory/patterns.ts`, `snapshot/checkpoint.ts` |
| Other | `anomaly/`, `export/`, `receipt/` (the `usertrust/receipt` entry point: `formatReceipt` and the figure formatters, no Node imports), `supply-chain/`, `vault/`, `shared/`, `cli/` |

---

## How a governed call flows

`client.messages.create(...)` on a client returned by `trust()`:

1. **Classify the endpoint.** `classifyEndpoint()` resolves `{ class: "cloud" | "local", runtime }`
   from an explicit override, then `client.baseURL`, then `config.endpoints[]`, then loopback
   autodetect. It never throws; the default is `{ class: "cloud", runtime: "unknown" }`.
2. **Price once — for settlement.** The single `rateResolution` taken at authorize is the only one
   that touches money: it prices the hold, both settlement paths, and every `receipt.meter`, and
   settle never re-resolves it. Note the precise claim, because `resolveRates` itself is *not*
   called once: the anomaly detector's `costCalculator` re-invokes it per streamed event to price
   the velocity signal, and `createGovernor` re-invokes it inside `settle()`. Neither of those
   results may reach a hold or a posted amount.
3. **Authorize under a mutex.** `AsyncMutex` serializes budget check + hold so concurrent calls
   cannot both pass a budget check.
4. **Policy gate.** `evaluatePolicy(mergePolicies(DEFAULT_RULES, userRules), context)`. Then PII
   (`warn` / `redact` / `block`), then injection detection.
5. **PENDING hold.** `engine.spendPending({ transferId, amount: estimatedCost })` creates a
   TigerBeetle pending transfer debiting a funded, `debits_must_not_exceed_credits` wallet and
   crediting the treasury. Which wallet is `params.debitAccountId ?? holdingId`: the per-session
   holding wallet by default, the `(parent, cost center)` **envelope** wallet on an attributed call
   (see the attribution invariant below). Both carry that same flag, so the enforcement claim is
   identical either way. Over-budget is rejected *by the ledger*, atomically, and surfaces as
   `InsufficientBalanceError`. Mutex released.
6. **Forward** to the provider.
7. **Extract usage**, compute the actual cost via `costFromRates`.
8. **Audit first.** The `llm_call` event is appended to the hash chain **before** the budget commit
   and before the ledger POST, so a `failClosed` deployment never settles an unaudited spend.
9. **Settle.** `finalizeOnce("settle")` claims the single terminal outcome, then the budget commits
   and `engine.postPendingSpend(transferId, actualCost)` posts `min(actual, reserved)` — TigerBeetle
   REJECTS (never caps) a post above the pending amount, so the factories cap it and return the
   truncation, which the governor audits as `settlement_shortfall` and reports as
   `receipt.postedCost`. `receipt.cost` stays the true metered cost.
10. **Or void.** Any failure path routes to `finalizeOnce("void")` → `voidPendingSpend`.

A **denial** exits before step 6 and never reaches steps 7-10. Any of steps 4-5 that
refuses — a policy rule, PII, injection, an unpriceable model, or the ledger's own
rejection of the hold — throws out to its flow's **denial boundary**, which appends a
`policy_denied` or `ledger_rejected` chain event, attaches that event's hash to the error
as `auditEventHash`, and rethrows. The boundary is a `catch` wrapped **around** the
try/finally that releases the budget mutex, so the append runs with the lock already
released; and it ends **lexically before** the provider call in step 6, so a provider that
throws a same-typed error is never audited as a governor decision. There are **seven append
sites**: the mutex-section boundary in each of the three flows, a pre-mutex unknown-model
site in `interceptCall` and in headless `authorize` (actions have no model to price, so
`governActionImpl` has only the mutex one), the pre-mutex entry refusal at the top of
`interceptCall` (`entryRefusal`: a request option off the governed list, `movedRequestOptions`,
or a request that cannot be serialized, `unserializableRequestError`; before anything is held,
scanned or sent), and
`refuseUngovernedMethod`, which records a call default-deny refuses (an ungoverned SDK method,
a call through the raw client, a Google automatic-function-calling refusal, or a
`withOptions()` client whose transport changed) before any of it reaches a flow.
Four of the seven are `catch (denialErr)` blocks. The exceptions are headless's pre-mutex
unknown-model site, `interceptCall`'s entry refusal and `refuseUngovernedMethod`,
which append inline before an unconditional `throw`, because the throw is right there and
needs no catch to intercept it. Grepping `catch (denialErr)` therefore finds four, not seven.
Payloads and rationale live in `audit/denial-events.ts`.

`destroy()` waits up to 5s, one deadline for all of them, for the terminals still working (a
settle's POST, an abort or release parked on its void). At the deadline it takes every remaining
hold in ONE synchronous step, before its first await: it records each abort or release still in
flight, and voids and records (`hold_released`, `governor destroyed`) each hold still held. Then it
voids the engine's remaining pending transfers, and flushes and releases the audit writer. Every
teardown step (that drain, the sweep, the flush, the release, then the engine's `close()`, awaited,
or its `destroy()` for an engine without one, and the proxy destroy) always runs, through `runTeardownSteps`: a step that throws skips none after it, and destroy()
rejects with its error (several as one `AggregateError`, in step order) only once the last has run. An
`authorize()` refuses from destroy()'s start, and one still reserving registers no hold: it gives
back its accounting and fails, and sends no void (the engine sweep, or the ledger's pending timeout
within 300 s of its reserve, releases the reservation). While destroy() drains, a `settle()`, `abort()` or `release()` runs as
before and is waited for (a settle carries a charge); from the claim at its deadline (`sweeping`)
they refuse at entry. **Callers must call it** or the process hangs on the TigerBeetle client.
A `process.on("beforeExit")` handler calls it too, but that is a net, not a substitute: `beforeExit`
fires only once the event loop drains, and an open TigerBeetle client is precisely what keeps it
from draining. The net catches a governor whose client is already closed; it cannot catch the case
the rule exists for.
**`destroy()` never rejects because an audit lock was left behind** (its file unreadable or its
unlink failed — callers often call `destroy()` without await or catch, and an unhandled rejection
kills the process); it emits a process warning with code `USERTRUST_AUDIT_LOCK_LEFT` naming each
lock path and its error code, and tears the engine down regardless.

Streams: settlement runs in a `finally`, so a consumer breaking out of `for await` settles the
consumed cost exactly like a clean end. Only a *thrown* error voids. For Anthropic `MessageStream`,
governance taps the multicast emitter (`streamEvent` / `finalMessage` / `error` / `abort` / `end`) —
it never iterates the stream, because that would steal the caller's single-owner iterator.

---

## Invariants

Each rule states the failure it prevents. Do not weaken any of these without understanding the
failure it encodes.

### Money

**Exactly one ledger mutation per hold, claimed synchronously.**
`finalizeOnce("settle" | "void")` is a one-shot gate. The first terminal signal wins; every later
signal returns `false` and must not touch the ledger. Every new stream surface's emitter, iterator,
error and abort listener must route through it.
*Prevents:* six stream consumption modes plus abort/error/end paths double-settling, or
settle-then-void leaving the ledger holding a debit its accounting does not.

**The settle/void asymmetry is deliberate. Do not "make it consistent."**
- Usage-extraction failure *after a successful provider call* settles at the estimate, never voids.
- A clean SSE close with no `message_stop` settles rather than dangling: at no less than the
  estimate, nor than the counts the stream showed.
- A consumer-initiated abort settles the partial; it does **not** void, and must **not** record a
  circuit-breaker failure. A partial that lacks input or output is an incomplete report: it costs
  max(metered estimate, its counts) and publishes no `usage`.
- A governance anomaly cutoff voids.
- A post-commit `failClosed` throw must **not** void an already-posted transfer.

**A give-back is not a failure, and not a success either.** Headless has three terminals: `settle`
(a circuit-breaker success), `abort` (a failed call: a breaker failure and `llm_call_failed`), and
`release` (a hold given back: neither, and a `hold_released` record). usertrust-server's TTL sweep
and shutdown release; `POST /v1/release` (capability `release`) exposes it, and answers 200 only
when the governor says it ended the hold (`{ released: true }`), else 404 `unknown transferId`.
A settle that arrives for a hold the governor no longer has is recorded, never dropped:
`Governor.recordUnheldSettlement()` appends `settlement_unrecoverable` (the id as its SHA-256, the
caller's reported usage, no cost) and **only** that: it never reserves, posts, voids or re-opens a hold,
touches no budget counter and prices nothing. `POST /v1/settle` answers it as `410`, with `409
already_settled` for a retry of a settle that went through in this process (bounded memory of 10 000,
FIFO; past it a retry is recorded again, a duplicate record and never a lost one).
*In usertrust-server, ONE function (`claim`) is the only way an entry leaves `pending`:* settle, abort,
release, the TTL sweep and shutdown all go through it, and it registers the terminal in `claimed` in the
same synchronous step, so a settle that finds the entry gone waits on whatever terminal holds it (bounded)
instead of polling; it refuses (`NOT_CLAIMED`) unless the entry is still the one in `pending`, so shutdown's snapshot loop
cannot claim a hold a client terminal already took. A route that took an entry out on its own left a settle racing a slow client
release or abort nothing to wait on: it answered a 409 the plugin reads as "claimed", and the usage was
neither charged nor recorded (the same class as the sweep race, patched by handler once). Pinned by
`tests/claim.test.ts` (exactly one delete call on `pending`, no clear call) and by red-first rows for a
settle racing a slow release and a slow abort. `usertrust-verify --tx <id>` matches a
`settlement_unrecoverable` record by the SHA-256 of the queried id, since the record stores no id.
*Prevents:* a TTL-swept or restarted hold turning a client's real provider spend into a bare `404` that
nothing records, and the opposite mistake of "recovering" it by moving money from a record. The record
is deliberately UNATTRIBUTED (`actor: "local"`, no `costCenter`): its hold is gone, so there is no
capture to read an attribution from, and inventing one from request text would break the structural
attribution rule above. At most 1 000 new records per minute per governor
(`UnheldSettlementRateLimitedError`, `429`), because each is an fsync'd append.
`abort()` answers the same way (`{ aborted: true }` or `{ aborted: false }`, a refused void named in
`voidError`), and `POST /v1/abort` keeps the same 200/404 rule. An abort or release is in flight
from its synchronous claim until its record starts (`inFlight`): `destroy()` waits for it, and
records one still in flight at its deadline, taking the record from it so it writes no second. A
void that TigerBeetle answers `pending_transfer_expired` is a success in both `createTBEngine`
factories: the ledger has already returned the funds. `settle()` reads every `SettleParams`
field ONCE, FIRST, before it claims the hold, so a getter that ends the hold is the first terminal
(settle is then refused) and one that throws changes nothing. It OWNS the hold from its synchronous
claim to its end (`settling`, under `try`/`finally`), so what it still reads afterwards (the
handle's own fields) cannot end the hold under it, and a settle that throws before its POST hands
the hold back, voidable again. A re-check after the budget lock is not a substitute: an attributed
hold takes no lock, and a fast POST can drop `settling` before the lock is acquired.
*Prevents:* routine give-backs and expiries opening a tenant's breaker (#238) and reading as failed
calls on the chain (#204); a release counted as a success closing a breaker that real failures
opened; an expired hold's engine entry staying behind until `destroy()`; a POST and a VOID for one
hold when a `SettleParams` getter released or aborted it mid-settle; `/v1/abort` answering 200 for a
hold it did not abort (#240); `destroy()` voiding a hold under a terminal parked on it, or ending a
hold with no record (#243).

**Settle never exceeds the hold — and never silently fails because of it.** The hold's input side
is a chars/4 × 1.5 heuristic (`pricing.ts`), so real usage CAN price above the reserve. Both
`createTBEngine` factories cap the post at the reserved amount (`pendingMap` carries
`heldAmount`) and return `{ posted, shortfall }`; `ledger/engine.ts` reaches the same semantics
reactively (status-31 → re-post via `amount_max`). A shortfall is recorded as a
`settlement_shortfall` audit event and `receipt.postedCost`; `settled` stays true.
*Prevents:* the pre-hardening behavior — TigerBeetle rejecting the post, the call reporting
`settled:false` with the hold stranded PENDING until destroy/300s timeout, and the wallet
ultimately charged ZERO for a successful call while receipt and chain recorded the full cost.

**TigerBeetle `exists` IS SUCCESS.**
On `createTransfers`/`createAccounts`, `CreateTransferStatus.exists` / `CreateAccountStatus.exists`
means the operation committed. Every `exists_with_different_*` status and every other status remains
a hard failure. This holds only because transfer ids are minted *outside* the `withReconnect`
closure, so a reconnect retry resubmits the same id and TigerBeetle deduplicates on it.
*Prevents:* a socket reset mid-`postTransfer` reporting a failed settlement for money that already
moved — then voiding an already-posted transfer. The converse is the likelier mistake: mint the
transfer id *inside* the `withReconnect` closure and a retry submits a **fresh** id, TigerBeetle has
nothing to deduplicate against, and the caller double-spends.
*Caller-supplied ids extend this across restarts.* `createPendingTransfer({ transferId })`,
`postTransfer(id, amount, { transferId })` and `voidTransfer(id, { transferId })` accept an id the
caller derives from its own durable key — `TrustTBClient.deriveTransferId(key, role)`, which hashes
`"usertrust:transfer:v1"` ‖ u32be(|key|) ‖ key ‖ u32be(|role|) ‖ role (first 16 bytes; a third
prefix-free domain tag). A replay after a process restart then resubmits the SAME id, and `exists`
means the earlier attempt of that intent committed. The caller's obligation is to replay with
**identical fields** — a different amount under the same id is `exists_with_different_amount`,
which still throws. **`exists` is verified for a caller-supplied id**, as defence in depth: the
client looks the stored transfer up and compares every field the caller set (a field TigerBeetle
inherits from the pending transfer is skipped); any difference is a `TransferReplayMismatchError`.
Measured against a real TigerBeetle 0.17.9 (`packages/core/tests/integration/replay.tb.test.ts`),
the server itself refuses every amount-changing post replay with `exists_with_different_amount` —
a larger amount after a full post, and `amount_max` after a partial one; the only amount it answers
plain `exists` for is `amount_max` after a FULL post, which is the same intent. **A failed id is retired:** once an
id's first attempt fails, every later attempt answers `id_already_failed`
(`TransferIdRetiredError`), so a derived `(key, role)` that failed can never succeed — derive a new
role for a new attempt. **A pending replay is never a reservation:** a pending transfer's stored
record is immutable — posting, voiding or expiring the hold changes nothing on the row TigerBeetle
returns — so a verified `exists` for a caller-supplied PENDING id cannot tell a live hold from one
already spent, released or expired. `createPendingTransfer` throws `PendingReplayError` instead of
returning the id; the caller re-reserves under a new role (e.g. `"reserve#2"`) or denies, and may
void the old id if it holds it (that void fails harmlessly once the hold is no longer pending).
Reporting it as reserved would be an overspend path. *Accepted residue (it fails closed):* a lost
reply on a hold that DID commit also yields `PendingReplayError` although the hold is live, so a
re-reserve holds the amount twice until the first hold leaves — at its timeout, or, with
`timeoutSeconds: 0` (no expiry), only when the caller voids it; such a caller must void the old id
itself. Post and void replays are unaffected. All three
error types are exported from the package entry. Omitted, every call mints a fresh `tbId()` exactly
as before, and a minted id's `exists` needs no lookup (its only replay is an identical reconnect
retry). 0, negatives,
2^128 − 1 (reserved by TigerBeetle) and anything wider than 128 bits are refused at the door with a
`RangeError`, before the ledger is touched.
*Two exceptions, both requiring `created`:* `createTreasury`, and `createFundedBudgetWallet`. The
latter's id comes from `tbId()` — **random, not derived** — so the precondition above does not hold
for it: an `exists` there is a genuine id collision, not a retry. Accepting it would return someone
else's account and then re-run the seeding `immediateTransfer`, double-funding a balance-enforced
wallet.
*Corollary:* never wrap `createUserWallet` in a blanket `try/catch` "to handle already exists" — a
broad catch swallows `exists_with_different_flags`, i.e. an account missing its
`debits_must_not_exceed_credits` enforcement. No catch is strictly better than a broad one.

**A destroyed ledger client stays destroyed.** `TrustTBClient.destroy()` sets `closed` first, and
from then on nothing reconnects and no request reaches a native client. An operation in flight at
`destroy()` fails with its own error. Two checks do the rest, and they have different jobs:
- **At an operation's entry**, `assertOpen()` is every public ledger operation's first statement. It
  runs before the operation's own input checks and before any shortcut that answers without the
  ledger (a cached wallet id), so an operation started after `destroy()` fails with
  `LedgerClientClosedError` whatever its arguments. A caller can tell shutdown from a refused input.
  `close()` is the one exception: it is internal teardown (`destroy()` after an eviction probe), and
  after `destroy()` it returns, as a second `destroy()` does. A governor's teardown awaits it, and a
  finished shutdown must not turn into a rejection.
- **At each request**, `native()` checks `closed` at the moment the request is made, because an
  await lets `destroy()` land between an operation's steps, or between a reconnect and its retry.
  `withReconnect()` calls `native()` for the request and for its retry, and hands the client to a
  closure that makes its one request at once. `close()` calls it once, for its probe, which goes
  through `send()` (so an eviction marks the client) but not through `withReconnect()` (a shutdown
  probe must never reconnect). `native()` still checks `closed` there, and `close()` does not use
  the reference after its await: the `destroy()` that follows reads the client again. A native
  destroy that throws leaves its client open, and this check is what keeps requests off it.

The rest of the closed state:
- `ping()` reports unhealthy.
- `reconnect()` is refused, even while a finished reconnect is still cached.
- `_doReconnect()` checks before every attempt, so a reconnect waiting out its backoff builds nothing.
- Once the native destroy returns, `destroy()` replaces the native client with `CLOSED_CLIENT`,
  which refuses every request. If the native destroy throws, the client stays in place, for a second
  `destroy()` to retry.
- The synchronous accessors (`setTreasuryId`, `setAccountMapping`, `getAccountId`, `getTreasuryId`)
  touch only this object's memory and are not refused.

The tests hold this. Two parse `client.ts` and fail in any of these cases:
- a public async method other than `ping()` and `close()` does not open with `this.assertOpen()`;
- anything but the constructor, `native()`, `_doReconnect()` and `destroy()` reads the native client;
- anything but `withReconnect()` (and `close()`, once, for its probe) calls `native()`;
- a request closure is anything but `(native) => native.<request>(…)`.

Another set runs every operation with `destroy()` landing at each of its await boundaries.

The native client cannot make this call: its `ERR_CLIENT_CLOSED` also comes from our own reconnect,
which closes the old client, and an operation in flight on THAT one must still retry.
*Prevents:* a reconnect after shutdown building a native client nothing destroys, which keeps the
process alive (#249). A POST that committed but lost its reply at `destroy()` is therefore no longer
retried into an `exists` success: it fails, and a settle records `settlement_ambiguous`. Its charge
stands on the ledger.

**Ordinary wallet ids and escrow labels share one namespace, and collide only safely.**
`deriveAccountId(userId)` is `SHA-256("wallet:" + userId)`, read as a u128 from the digest's first 16
bytes. Two kinds of name hash into that one namespace: ordinary wallet ids and **escrow labels** —
`ensureEscrowAccount` derives from the raw label, so `ensureEscrowAccount("alice")` and
`createUserWallet("alice")` compute the same account id, and collide *safely* only because their
differing flags (escrow carries no `debits_must_not_exceed_credits`) make TigerBeetle answer
`exists_with_different_flags` rather than silently sharing a balance.

Cost-center ids are **no longer** a third member of this namespace, which is why `createUserWallet`
no longer takes a `{ derived: true }` opt-in: it takes one argument. See the next invariant for what
replaced that reservation — and the one after it for why `::` is still refused anyway, on entirely
different grounds.

**`::` is QUARANTINED out of the `wallet:` namespace — a legacy-name refusal, not a derivation
reservation.** Every id that hashes through `deriveAccountId` refuses it: `createUserWallet`,
`ensureEscrowAccount`, and (via the shared `parentUserIdRefusal` in `shared/ids.ts`) every
`parentUserId` reaching `createCostCenterWallet` or `costCenterUserId`. A **single** `:` stays legal
everywhere a parent id is — `acct:123`, `acme:eu:prod` — which is what issue #64 actually asked for.
Only the doubled separator is quarantined.
*Prevents:* on a cluster upgraded from v2.x, an unreclaimed cost center still occupies
`deriveAccountId("parent::cc")` — the account the retired joined-string derivation funded — carrying
`CODE_USER_WALLET` and **exactly** an ordinary wallet's flags. Without the refusal, v3
`createUserWallet("parent::cc")` hashes straight onto it and TigerBeetle answers bare `exists`, not
`exists_with_different_flags`; the door reads that as success per the `exists` IS SUCCESS invariant
above, and a brand-new wallet silently **adopts** the stranded legacy balance under a different
owner's name. Nothing errors on either side. The documented reclaim-before-upgrade migration does
not close this on its own: a hold that was pending at upgrade time and is voided afterwards returns
its funds to the legacy account, re-stranding a balance in an account a clean migration had already
emptied.
*Why refusal rather than a read-fallback or a migration framework:* a legacy read-fallback would
have to resolve `parent::cc` in two namespaces at once, reintroducing exactly the ambiguity the tuple
hash removed; a migration framework is heavyweight for names that were **never legal** — `::` was
refused at these same doors on every released version before v3, so quarantining it costs no
existing caller anything.
*Escrow's flags differ from a wallet's today*, so `ensureEscrowAccount("parent::cc")` would in fact
hit `exists_with_different_flags` and throw. The refusal is there anyway, because that is a property
of the current account codes and not of the names: an escrow account created with wallet flags — or
a legacy one predating the current escrow flags — turns the mismatch back into a bare `exists`. The
quarantine holds at *every* door into the namespace, not only where a flag mismatch happens to save
us.
*The CLI mirrors it.* `cli/budget.ts` carries `LEGACY_COST_CENTER_SEPARATOR` beside its
`PARENT_USER_ID` charset mirror, both held byte-identical to `shared/ids.ts` by the source-parity
test. The charset alone is **not** the rule: `::` matches `PARENT_USER_ID_PATTERN` and is refused
anyway, so a CLI mirroring only the regex would admit parent ids the ledger rejects. Both refusal
messages are deliberately distinct for the same reason — quoting the charset at an operator who
passed `acme::billing` describes a rule that plainly admits their id.

**Cost-center account ids hash the `(parent, costCenter)` TUPLE, in a domain of their own.**
`TrustTBClient.deriveCostCenterAccountId(parentUserId, costCenter)` is

```
sha256( "usertrust:cost-center:v1" ‖ u32be(byteLen(parent)) ‖ parent ‖ u32be(byteLen(cc)) ‖ cc )
```

read big-endian as a u128 from the digest's **first 16 BYTES**. Bytes, not hex characters: the
implementation spells that as `digest("hex").slice(0, 32)`, and 32 hex chars *are* the first 16
bytes — a reimplementation that sliced 16 hex characters would build every account id out of 8 bytes
of entropy. Nothing joins the pair into a string, and no cost-center account is the hash of any
single name. The known answers in `packages/core/tests/ledger/client.test.ts` are spelled out rather
than recomputed from the static, so an edit to the tag, the prefix width, or the truncation point
breaks that suite instead of being silently absorbed by it.

*The domain tag is the entire separation mechanism, and it must stay prefix-disjoint from
`"wallet:"`.* Cost-center wallets and ordinary wallets carry identical flags and the same
`CODE_USER_WALLET`, so TigerBeetle cannot tell them apart; `exists_with_different_flags` protects
nothing here. Neither tag being a prefix of the other is what makes the two preimage sets disjoint.
*Prevents:* a `"wallet:"`-prefixed cost-center tag, under which a caller-chosen `userId` could
reproduce a cost center's preimage exactly — `createUserWallet` would be answered `exists`, not
`exists_with_different_flags`, and two owners would share one balance-enforced wallet in silence.
*Policy for any future tag* (a `v2` encoding, or a second derived namespace): it must be prefix-free
against every existing tag, or two domains can share preimages.

*Length prefixes count UTF-8 BYTES.* The prefixes are what make `("ab","c")` and `("a","bc")`
distinct regardless of charset — which is exactly why `PARENT_USER_ID_PATTERN` may now admit `:`
(issue #64) where the retired joined-string derivation could not. Code-unit counts would be
injective too, so this is not a correctness choice *within* one implementation; it is an interop one.
*Prevents:* a second implementation — another-language SDK, an external auditor's tool — reading
"length" as code units, and deriving a different account for every multibyte parent: silent
cross-implementation divergence, money in two places, no error anywhere. The multibyte known answer
pins the byte reading shut.

*The derivation is pure and total over strings; validation lives at the doors.* It never validates
and never normalizes: NFC `"é"` and NFD `"é"` are canonically equivalent, byte-different, and derive
different ids on purpose — normalizing here would alias two byte strings onto one account. ASCII is
*door* policy, not a property of the hash: `createCostCenterWallet` and `costCenterUserId` each
enforce `parentUserIdRefusal` / `COST_CENTER_PATTERN` from `shared/ids.ts` (authoritative), which is
what keeps a control character out of a wallet the audit trail then quotes. `parentUserIdRefusal` is
the *single* parent rule — `PARENT_USER_ID_PATTERN` **and** no `::` — and it returns the reason
rather than a boolean so each door can prefix its own wording without re-deciding the rule.
`cli/budget.ts` carries a display-side mirror of **both** halves, held byte-identical by a
source-parity test — widen the charset in `shared/ids.ts` and copy it across, or the CLI refuses ids
the ledger accepts. That drift was introduced once already during the issue-#64 work, which is why
the parity test exists.

*One static, five call sites.* Creation (`createCostCenterWallet`), the transfer path
(`resolveAccounts`, for `allocateBudget` and `reclaimBudget`), the per-envelope read path
(`getBudgetStatus`, which bypasses `resolveAccounts` because a read has no parent account to
resolve and no self-transfer to refuse), the batched read path (`budgetContext`, same reasoning),
and the spend path (`resolveEnvelope` in `govern.ts`, shared by both governors) must all go through
`deriveCostCenterAccountId`. `createCostCenterWallet` deliberately writes no `accountMap` entry: the
id is derived, never looked up, and a cache would only be a second source of truth that a client in
another process does not share.
*Prevents:* one of the five drifting from the others — a hand-rolled join, a second hash, a cached
id — so allocation funds an account that reclaim, status and the hold never read: every cost center
reporting a zero balance forever, a governance read that fails open, and — now that
`resolveEnvelope` is on the list — a PENDING hold debiting an account nobody allocated to.

*The `parent::costCenter` string is a display and audit label, never an account id.*
`costCenterUserId` builds it and `data.costCenterUserId` carries it into the audit chain; no money is
derived from it. What it must still be is **injective** over legal pairs, and it is because
`COST_CENTER_PATTERN` stays colon-free and non-empty: the cost center is exactly the label's maximal
colon-free suffix, so the pair reads back uniquely. That is the only reason the parent may now carry
`:` and the cost center may not — do not widen `COST_CENTER_PATTERN`.
*Prevents:* parent `a` + cost center `:b` and parent `a:` + cost center `b` both rendering as
`a:::b` — two cost centers, different accounts, different money, one label, so the chain cannot say
whose budget moved. (Under the retired joined-string derivation the same ambiguity was worse: it put
both pairs on one *account*.)

*128-bit truncation is a ~64-bit birthday bound*, the same bound `deriveAccountId` already accepts:
a collision needs on the order of 2^64 distinct cost centers, which no plausible deployment reaches.

**Cost-center attribution comes from CODE STRUCTURE, never from request content.** A governed call
debits a cost-center envelope only because it executed inside a `withCostCenter(cc, fn, opts?)`
scope (`budget/attribution.ts`), carried by the repo's one `AsyncLocalStorage`. That scope is
*dynamic, not lexical* — a helper the callback calls, and any continuation awaited inside it, is
attributed too, which is the whole reason attribution rides ALS rather than a threaded parameter.
Both halves of the envelope id are structural, never caller text: `cc` comes from the scope and is
validated against `COST_CENTER_PATTERN` at scope entry, pre-I/O; `parentUserId` is declared once, on
`TrustConfigSchema` and `TrustOpts` (`GovernorOpts` inherits it), is validated by
`parentUserIdRefusal` at parse time, and is **operator-trusted** on the same boundary as `budget`
and `customRates` — whoever constructs a governor already holds the TigerBeetle client. Never derive
either half from end-user or request data, and never add a request-body path into `cost_center`: all
three policy sites re-assert it *after* the caller-params spread, `undefined` included (see the
re-assertion table below). An active scope with no `parentUserId` **throws** in `resolveEnvelope`,
at the governor's entry point, before the circuit breaker and before any I/O. There is deliberately
no fallback to the session holding wallet.
*Prevents:* an agent relabelling its own calls onto the fattest envelope and draining a budget that
was never delegated to it — which is the entire reason to attribute spend at all. The
silent-fallback variant is quieter and no better: the caller believes the spend came out of the
envelope, the envelope's balance never moves, `getBudgetStatus` keeps reporting a full allocation,
and every policy tier keyed on `budgetFractionRemaining` fails open. Nothing in the system reports
that; only the throw does.

*One ALS read per call, at the governor's synchronous entry point — closure or handle capture
everywhere after.* The storage is module-private, and there are exactly **three** legitimate
`getCurrentCostCenter()` call sites: `interceptCall` and `governActionImpl` in `govern.ts`, and
`authorize` in `headless.ts`. Each is the top of an entry point the caller invokes synchronously
from inside its own scope, so the caller's async context is still the current one there. Everything
downstream reads that single capture — `trust()` by closure (the five `MessageStream` emitter
listeners, `createGovernedStream`'s completion/error/chunk callbacks, the non-stream settle, the
outer-catch void), `createGovernor()` off its own internal per-call record. Same propagation shape as
`rateResolution` under "price once", for the same reason.
*Prevents:* a read from inside a terminal silently answering with a *later, unrelated* call's scope,
or with nothing — never loudly. `AsyncLocalStorage` follows a chain of async continuations; it does
**not** follow an `EventEmitter` listener from its `on()`-time context into its `emit()`-time
context, because `emit()` runs listeners synchronously in whatever context called `emit()`, and the
SDK's SSE-pump ticks fire strictly after the entry point has returned.
`tests/budget/attribution.test.ts` pins exactly that as a negative case. Headless is the starker
version of the same rule: `settle()` routinely runs on a different task, after the scope has exited,
so there is no store to read at all — `authorize` stores an immutable capture in `activeAuths`,
keyed by `transferId`, and `settle`/`abort` read the attribution from **that**, which is what
guarantees an attributed hold gets an attributed settle.
*Not from the `Authorization` handle*, which is the caller's own object: `activeAuths` holds that
same reference, so establishing `has(transferId)` and then reading `auth.costCenter`/`auth.envelope`
let a caller relabel the settle/abort audit record and the receipt between the two phases — and,
since the receipt's balance snapshot reads whatever account the envelope names, put an arbitrary
account's balance on a receipt. `Authorization.costCenter` / `.envelope` remain on the handle as
reporting, frozen, and the governor never reads them back.

*The session's own accounting tracks SESSION-WALLET money only.* `budgetSpent` and the in-flight
hold total describe the per-session holding wallet — they gate every unattributed call, they are
what `receipt.budgetRemaining` reports, and `budgetSpent` is persisted and re-seeds that wallet as
`max(0, budget − budgetSpent)` on the next run. An attributed hold debits the envelope and never
touches the holding wallet, so both governors skip those counters (and the persist) for it, on the
increment and the matching release alike.
*Prevents:* charging the session for money it never paid — unattributed calls hard-denied against a
wallet TigerBeetle would still have held against, attributed receipts reporting a session remaining
decremented by envelope money, and the shortfall surviving the restart. Fail-closed, so it is a
silent over-deny rather than a loss, which is exactly why nothing else reports it. The flag is
recorded where the hold actually lands, not inferred from the scope: a dry-run or engine-less
attributed call places no envelope hold at all, and the session numbers stay its only — and honest —
accounting, matching the numbers its policy gate saw.

*Every audit record an attributed call emits carries `costCenter`, from that same capture* — not
from params, and on the failure terminals as well as the settle ones (`llm_call`, `<action.kind>`,
`llm_call_failed`, `<action.kind>_failed`, `stream_partial_delivery`, `settlement_ambiguous`,
`settlement_shortfall`, `hold_released`, `injection_detected`, `anomaly_detected`,
`policy_denied`, `ledger_rejected`). An attributed hold must leave an attributed forensic trail whichever way it
ends — including the way where it never became a hold at all. Unattributed calls spread an empty
object, so their records stay byte-identical to what they were before envelopes existed.

*One field, two spellings, deliberately.* The policy context spells it `cost_center` — snake_case,
beside `estimated_cost`, `budget_remaining` and `action_kind`, because a rule file is what reads it
— while every TypeScript surface spells the same thing `costCenter`: the audit data above,
`TrustReceipt.budget.costCenter`, `EnvelopeStatus.costCenter`, and `withCostCenter`'s own argument.
`policy/gate.ts` states this where the field is declared. Do not "unify" them.

*The two visibility surfaces are OBSERVATIONS, never authority.* `receipt.budget` (push, on settled
receipts only) and `budgetContext()`'s `EnvelopeStatus` (pull, batched) both report the envelope's
ledger `available` **read at call time**, so both race every concurrent settlement against the same
envelope — by design, exactly as any balance read races the ledger it reads from. Neither says what
*this* call cost (that is `receipt.cost`), and neither is verifier-derivable: `TrustReceipt` is
never persisted into the vault and `packages/verify` never sees either shape, so nothing recomputes
these numbers from the chain. The attribution *label* is in the chain (the `costCenter` field on the
records above); the balance snapshot is not, and must never be presented as if it were.
`EnvelopeStatus.remaining` is the **raw ledger balance**, not `allocated − spent`: `spent` is
derived back out of it as `max(0, allocated − remaining)`, so the two agree only under the ledger
invariant that a cost-center wallet is funded solely via `allocateBudget`. Fund one any other way
and `remaining` stays honest while `spent`, `fraction` and `runwayHours` silently do not.
`receipt.budget` is also allowed to be simply ABSENT — unattributed call, unsettled (estimated)
stream handle, or a post-settle read that did not answer. That read failing is deliberately silent:
a receipt is a report, and degrading a report must never unwind or re-decide committed money.

**The `withCostCenter` scope itself stays operator-authored even where the `cc` string is
selected by agent activity.** `packages/openclaw`'s `deriveAttribution` (`src/attribution.ts`)
picks *which* operator-declared cost center a call's `withCostCenter` scope opens by reading the
trailing, correlated, non-error tool-result run out of the caller-supplied context — never from
message text — but the only strings it can ever return are values already present in the
plugin's frozen `tools`/`default` config, both validated at construction through this same
`withCostCenter` door (§ above) before any call runs. The scope-opens-from-code-structure
invariant is intact: what changed is that the code choosing the argument now reads agent
activity instead of being hardcoded, and that choice is bounded to envelopes the operator
explicitly delegated. Full security-model treatment — the bounded-delegation argument, the
plugin-vs-programmatic evidence-trust boundary, and the documented residual — lives in
`packages/openclaw/README.md`'s "Security model" section (verbatim from the ship's design spec),
not duplicated here.

**1 usertoken = $0.0001 USD, everywhere.** All pricing rates are usertokens per 1,000 LLM tokens.
This constant is duplicated in `packages/verify` on purpose.

**A reported usage count above the plausibility ceiling is NOT priced.**
`sanitizeUsage` returns an `"estimated"` snapshot with an `implausible` record when any tier exceeds
`MAX_PLAUSIBLE_TOKENS_PER_TIER` (100,000,000); the call settles at the estimate and a `usage_implausible` event is appended
AFTER its `llm_call` (the first event carrying a transferId is how `verifyTransaction` finds the settlement). With a ledger
the session counter keeps the METERED cost (the budget enforces what the provider charges; the ledger's shortfall event records any gap), and
`isPersistableSpend` refuses to write a cumulative spend above `Number.MAX_SAFE_INTEGER`; `usertrust health` reports a runaway
persisted spend. Recovery is `docs/runaway-spend.md`.
*Prevents:* one finite-but-absurd provider figure (10^12 tokens priced to 2.77e18 UT) being added to the counter, persisted,
and refusing every later call in the vault until the file was hand-edited. The ledger already capped the posted money at the
hold; the earlier "overstatement is fail-safe" reasoning held for money and not for availability.

**A provider tool fee is one more term of the call's exact sum, never a second charge.**
`ledger/tool-fees.ts` holds the web search rates (usertokens per 1,000 searches), reads the count and sizes the hold; `costFromRates`
takes the fee as extra terms of the same `exactSum`, so tokens and fee are rounded up once. A record that was charged a fee carries a ROOT
`toolFees: [{ tool, count, ratePer1k, source }]` and names `chargeFormula: "exact-ceil-1+tool-fees"`; a record with no fee carries
neither and stays byte for byte what it was (`tests/govern/no-search-records.test.ts` and `tests/headless/no-search-records.test.ts`
hold fixtures written before each change). `trust()` charges it at a cloud endpoint, for an Anthropic client and for OpenAI's Responses
API, only for a model that is that provider's own (`providerOwnsModel`: the fee follows the model's maker, and any other id is neither
held nor charged), and only when a complete provider usage report priced the call. The headless controller charges it by the same
functions from what its caller STATES (`AuthorizeParams.webSearch`, `SettleParams.webSearches`): the provider is the model's maker
(`webSearchProviderOf`), the plan is fixed at authorize and kept on the capture, and the server, openclaw and the Claude Code plugin
only pass the two fields on (the server behind the `web-search-fees` capability). A new caller reuses `planStatedWebSearch` and
`statedWebSearches`; it never writes a second copy of a rate or a bound. The rate of a stated call is `webSearchSettleRate`'s, as in `trust()`:
fixed at authorize when the caller names its tool (`webSearch.tool`; Anthropic's is always fixed), else that of the tool the response lists, which
a settle states as `webSearchTool` and a reading carries as `listed`. A path that reads a response passes `listed` on; it never drops it. A stream's count is a running total: the largest reading stands, never the sum. A count that is not a
whole number `>= 0`, or is above `MAX_TOOL_USES_PER_RESPONSE` (10,000), charges no fee and is recorded on a `usage_implausible` event
with `toolFee: "none"` (and no `charged`, unless the token counts were refused too); the raw figure never reaches `canonicalize()`.
The bound is per response: a headless settle that states `responses` sums that many, so its count is held to `toolUseCeiling(responses)`,
which scales by the rule the token ceilings scale by (`aggregatedResponses`), and a refused one records that bound as `ceilingToolUses`.
`trust()` reads one response. An authorize does not know the settle's `responses`, so a stated `maxSearches` is held as stated.
The hold grows only when the REQUEST declares a web search tool; the metered pre-call estimate, which is what a call with no usage
report is charged, never includes it. `packages/verify`'s printout, `packages/ui`'s charge and the weekly report each read `toolFees`
on their own: change the record and all three change with it.
*Prevents:* a fee rounded apart from its tokens (one usertoken of drift per call), a cumulative stream count charged several times,
and a reader that knows only `exact-ceil-1` recomputing a cost that holds a term it cannot see.

**Cost is floored at 1 usertoken and clamped against non-finite input.**
`costFromRates` treats any token count that is not a finite number `> 0` as `0`, then returns
`Math.max(1, Math.ceil(...))`.
*Prevents:* a `NaN` permanently poisoning budget state; and zero-amount TigerBeetle transfers, which
are invalid. The floor is what makes a `{0,0}`-rate local call settle at exactly 1 nominal
usertoken.

**Budget account ids are derived, never looked up.** `resolveAccounts` derives *both* with pure
statics — `TrustTBClient.deriveAccountId` for the parent, `TrustTBClient.deriveCostCenterAccountId`
for the child. Never route a money path through `getAccountId`.
*Prevents:* `getAccountId` reads an in-process map populated only by a `createUserWallet` call in
the *same* process, so it rejects on a freshly constructed client even when the wallet exists in
TigerBeetle. A child id colliding with its own parent is still refused — it would debit and credit
one account and report a no-op as a funded allocation. Now that the two ids live in disjoint hash
domains that takes a truncated-hash collision rather than a punctuation trick; the guard stays
because it costs one comparison.
*Deliberate consequence, worth stating out loud:* `setAccountMapping` is a public setter that the
budget path **ignores** — both ids are derived, and `createCostCenterWallet` never reads or writes
`accountMap` at all — while `ledger/engine.ts` still **honours** it through `getAccountId`. One
setter, honoured on one money path and ignored on the other, and on the parent id that divergence is
silent.
*What the allocation cross-check is, honestly:* `allocateBudget` compares `createCostCenterWallet`'s
returned id against `resolveAccounts`' derived child id and throws on a mismatch. Both sides now call
the same static, so it cannot fire against the real client — its residual value is against a
substituted or subclassed `tb` whose creation path answers with some other id, which is exactly what
the mocked-client test for it does. Keep it; do not read it as a live guard against
`setAccountMapping`.

**No check-then-act on the allocation path.** Allocation never reads the parent balance before
transferring; TigerBeetle's atomic `debits_must_not_exceed_credits` rejection *is* the check.
Reclaim must know how much to move, so it reads first and treats a stale read as a benign race.
**Neither `allocateBudget` nor `reclaimBudget` is idempotent** — read the ledger balance before
retrying an ambiguous transport failure. A cost-center wallet must be funded *only* via
`allocateBudget`, or spent/burn/runway are silently wrong.

**Money-path numeric coercions are asymmetric, and both directions fail closed.**
`allocated`: non-finite or negative → `0`. `spent`: non-finite → `allocated` (fully consumed),
negative → `0`. `periodStartMs` / `nowMs`: non-finite → **throw**, never substitute.
*Prevents:* an unusable allocation fabricating headroom; an unusable spend coerced to `0` being
byte-identical to a cost center that has spent nothing, so a `budgetFractionRemaining lt 0.3` tier
never fires; and a non-finite threshold silently making every `lt`/`lte`/`gte` comparison false,
which reads as "no limit tripped" and quietly disables governance. No field of `Runway` is ever
`NaN` or `Infinity`.

**Endpoint classification fails expensive.** Unknown, absent, or malformed `baseURL` → cloud. The
*endpoint class*, not the model string, picks the metering regime. Matchers are origin-equality,
`*.`-prefixed hostname *suffix*, or bare hostname equality — never raw string prefixing.
*Prevents:* under-charging a paid endpoint (unrecoverable, unlike over-charging); model-name
spoofing (`ollama cp llama3.2 gpt-4o`) changing the regime; and
`http://gpu-box:8000.evil.com` matching a `gpu-box:8000` entry. Never wire classification to
end-user or request input; set `local.autoDetectLoopback: false` in multi-tenant deployments, since
loopback inside a container may be a forwarding sidecar to a paid API.

**The Claude Code plugin carries a generated copy of the price table.** It runs without an install step,
so it cannot import core. `packages/claude-code-plugin/hooks/prices.mjs` is written from
`ledger/pricing.ts` by `packages/claude-code-plugin/tests/daily-prices.test.ts`, which fails when the two
differ. After any change to the prices, run that test with `--update` and commit the file.

**Absent cache rates price at `inputPer1k` — never zero, and never a silent discount (D1).**
`ModelRates.cacheReadPer1k` / `cacheWritePer1k` are optional; an entry that omits either means the
provider publishes no rate for that tier, not that the tier is free. `costFromRates` resolves an
absent (or non-finite/negative) cache rate to the model's `inputPer1k`, and that resolution happens
in exactly one place — `effectiveCacheRate` in `ledger/pricing.ts`. Never inline
`rate ?? rates.inputPer1k` (or equivalent) anywhere else; a second resolution site is exactly how a
silent discount gets introduced. `resolveAppliedRates` (published on `receipt.pricing.appliedRates`)
goes through the same function, so the rates an auditor sees are the rates the cost was computed
with. It returns a FROZEN snapshot and each record surface gets its own copy: one resolved object
reaches the caller's receipt, the chain event and (for streams) the pre-settle handle, so a shared
mutable object would let a caller rewrite the rates the chain records without touching the cost.

**The 1-hour cache-write tier is a SUBSET of the write total, and its receipt field is at the ROOT.**
`cacheWriteTokens` stays the TOTAL written; `cacheWrite1hTokens` is how much of it was the 1-hour
kind (`NormalizedUsage`, `SettleParams`, `POST /v1/settle` with capability `cache-write-1h`). Cost
is `(total - 1h) x cacheWritePer1k + 1h x cacheWrite1hPer1k` through the one `tieredCostSum` (exact whole-number arithmetic, `ledger/exact.ts`), the
1-hour count clamped to the total in `sanitizeUsage` and again in the cost, so it can never be
summed into a larger bill than the provider reported. `cacheWrite1hPer1k` is explicit on every
Anthropic row; an absent one resolves in `effectiveCacheWrite1hRate` (the one site) to the dearer of
the 5-minute write and 2x input. The receipt carries `cacheWrite1h: { tokens, ratePer1k }` at the
root, present only when 1h tokens > 0, built by `resolveCacheWrite1h` (frozen) and spread beside
`usage` by `publishableUsageFields`. Not inside `usage` or `pricing.appliedRates`: the v2 schema closes
both, so a field there makes every v2 validator reject every receipt. An older server strips the
`cacheWrite1hTokens` key, so a client (the Claude Code plugin) sends it only when `/v1/health`
lists `cache-write-1h`.
*Prevents:* 1-hour writes billed at 1.25x while the provider bills 2x (#203), and a recorded cost
no auditor can reproduce from the record.
*The request is serialized ONCE, and what is scanned is what is sent.* `serializeRequest` runs
`JSON.stringify` on the request a single time, parses that text back to plain data, and scans the
data for a `cache_control` with `ttl: "1h"`. `trust()` then reads that body everywhere (hold
verdict, PII and injection scans, redaction) and forwards it, so a getter or `toJSON` that answers
5-minute to a scan and 1-hour to the SDK has nothing left to flip: the SDK never sees the original.
A request that cannot be serialized to a JSON object (a cycle, a BigInt, a throwing hook) is
REFUSED at entry (`unserializableRequestError`), before anything is held or sent: forwarding it
as given let a hook that throws once and then answers send what no scan saw. Google is the
named exception to forwarding the body: its SDK reads callable members off the request, so the
original goes through; Google has no 1-hour tier and its extractor never reports a 1-hour share, so
a flip cannot under-hold there. *Prevents:* the property-walk scan this replaced, which had to
enumerate every way `JSON.stringify` reads a value (accessors, `toJSON` on objects, arrays and
built-ins, inherited array entries) and was found incomplete in seven consecutive review rounds.
Do not reintroduce a walk over the live request.
*The stream helper's parse hook is grafted back onto the snapshot, and that graft has a declared
fidelity contract.* The forwarded request is plain JSON data, which drops the SDK-only `parse` function
on a structured-output format (`zodOutputFormat`) that `messages.stream()` / `beta.messages.stream()`
read to build `parsed_output`. `graftParseHooks` gives that one function back, non-enumerable and bound
to the ORIGINAL format, once, onto the object finally forwarded (after redaction). A function is not
wire data, so the bytes sent are still the bytes scanned. The contract is that the SDK's parsers read
exactly three things off a format: `'parse' in format` (a `has` check a non-enumerable property
satisfies), `format.type` (wire data the snapshot carries) and `format.parse(content)` (a method call,
hence the bound receiver); the format sits at `params.output_config.format`, or beta
`params.output_format ?? params.output_config.format`. `tests/govern/parse-hook-contract.test.ts` drives
the real SDK parsers against a Proxy that records every trap and fails if that set changes (verified
against `@anthropic-ai/sdk` 0.116.0), so an SDK that starts reading anything else gets this graft
re-reviewed instead of silently returning `parsed_output: null`. Forwarding the original `format`
by reference instead was rejected: it would take that subtree out of PII redaction and out of the
scanned bytes.
*DECLARED RESIDUE (a decision, not an omission):* a PARTIAL `cache_creation` breakdown (one TTL
field) prices its unattributed remainder (flat total minus the named count) at the dearer 1-hour
rate, and the stream accumulators only rise, so a stream whose early event is partial and whose
later event is complete keeps that inferred share. It OVERSTATES, and overstatement is still
inaccuracy; it is accepted because the real API emits BOTH TTL fields with a sum equal to the flat
total (`tests/ledger/real-cache-creation-shapes.test.ts`: 73,292 captured blocks, 0 violations, and
the API reference). The structural fix, tracking reported 5m/1h separately from the flat total and
deriving the remainder at settlement, is a follow-up; if that test ever sees a partial block, the
premise is false and the rework is no longer optional.

**New receipt fields go at the ROOT, never inside `meter`.** `receipt.v1.schema.json` is frozen
and declares `meter` with `additionalProperties: false` while leaving the receipt root open. A
field added inside `meter` therefore makes every v1 validator reject every receipt usertrust
emits — a compatibility break with no error message. This is why the D5 rate surface is
`receipt.pricing`, a sibling of `meter`, and it binds anything added later.
*Prevents:* the failure this whole ship exists to kill — a 1.14B-cache-read day billed at zero
because a two-tier `ModelRates`/extractor pair had nowhere to price cache tokens, understating spend
~7-8x. Overstatement is the fail-safe direction: a mispriced call costs too much, never too little,
so budgets can only deplete faster than the true invoice, never slower.

**Hold sizing reserves the write-premium case, not just the input case (D3).**
A cache WRITE (Anthropic 1.25x/2x; provider-specific elsewhere) can price above a plain
input-priced hold, so "cold-cache worst case" was false wherever a write premium applies — a
headless caller supplying an exact `estimatedInputTokens` had no margin, and the capped-settle
machinery (above) would then post `min(actual, held)`, silently under-debiting the envelope and
leaving scarcity numbers falsely high. Both hold-sizing sites — the govern-path authorize estimate
and the headless authorize estimate — reserve the input leg at
`max(inputPer1k, effectiveCacheWriteRate(rates))` instead of `inputPer1k` alone.
*The 1-hour write (2x input, `cacheWrite1hPer1k`) joins that max for the worst case THIS REQUEST
can produce:* `trust()` reads the request (`requestDeclares1hCache`: a `cache_control` block with
`ttl: "1h"` anywhere in its serialization, failing dearest when it cannot be serialized) and adds the 1-hour
rate only then; headless `authorize()` cannot see the TTLs, so it holds the dearest write rate for
the input leg and any stated write estimate (`holdInputRate` / `holdCacheWriteRate`, the one site).
Only a row that EXPLICITLY publishes a 1-hour rate holds it, so a TABLE model with no 1-hour tier
holds as before; the exception is OPERATOR-OWNED rates (a customRates row, a local rate, the
fallback, i.e. `rateSource !== "table"`) with no explicit 1-hour rate, which hold the derived 2x input
because settlement meters their 1-hour tokens at that derived rate
(`holdInputRate(rates, include1h, operatorOwned)`). ONE predicate, `supportsCacheWrite1h`, decides
both halves (`tests/harden/one-hour-tier-single-decider.test.ts` fails if any file outside a short
allowlist reads the per-model 1-hour rate, or prices a 1-hour count without routing it through the
predicate, and plants a violation as its own positive control): a built-in table row with no explicit 1-hour rate is a model with NO such tier, so its
hold reserves none AND settlement IGNORES a reported 1-hour share (`withSupported1hTier`: the write
total prices at the single write rate and no `cacheWrite1h` is recorded), so the two cannot disagree. *Prevents:* a 1-hour write settling above its hold and being capped, which under-debits.
*Documented consequence:* holds on headless Anthropic calls run ~60% fatter on the input leg, so a
402 near the budget comes sooner; the same trade as below.
*Documented consequence:* holds on cache-writing workloads run ~25% fatter than before; warm
(cache-hit-heavy) workloads settle far below the hold and release the difference back, so this is
conservative, not a leak. A warm-but-cold-held call can see `budget_remaining_after` over-deny —
the fail-safe trade the invariant above already accepts.
*A headless caller that KNOWS its cache split says so.* `AuthorizeParams.estimatedCacheReadTokens`
/ `estimatedCacheWriteTokens` (and the same keys on `/v1/authorize`, advertised as the
`authorize-cache-tiers` capability) size each cache tier at its OWN rate. Only the fresh-input
estimate keeps the write premium above, because it is the one half of the estimate that cannot know
which of its tokens will be written to cache. The cache tiers resolve from the UN-inflated rates via
`resolveAppliedRates`, the same resolution settle meters with: a model with no published cache-read
rate holds its reads at the real `inputPer1k` (D1), never at the inflated hold rate. The un-inflated
`meteredEstimate` uses the same four tiers. Omitted tiers are 0, so an old client's hold is
unchanged. The hold is still ONE pending transfer of the computed amount
(`tests/integration/authorize-cache-tiers.tb.test.ts`).
*Prevents:* a mostly-cache-READ window (a Claude Code session) being reserved at the cache-WRITE
rate. On Sonnet, 84,150 prompt tokens held at 37.5/1k is 3,156 usertokens against an input side
that costs ~327, which is a false 402 near a budget.

**Documented pricing approximations — verbatim, also published at `/docs/api/pricing`:**
1-hour cache writes are priced at the 1-hour rate only when the provider reports the 5m/1h split
(a flat write total, or a host with no TTL split, bills at the 5-minute rate); long-context, service-tier, regional, modality, and cache-STORAGE charges (Gemini
hourly storage, prompt-size-dependent rates; `gpt-5.6-sol`'s >272k long-context uplift, 2× in / 1.5× out) not modeled — fixed
per-model rates by design, except `claude-haiku-5-5` and the xAI rows, which are priced per request by prompt length
(see "Per-request prompt tiers" at `/docs/api/pricing`); fast mode is not priced (Opus 5.6 and Opus 5.5 fast are $8 / $40, Opus 5 and
Opus 4.8 fast $10 / $50; `speed` is a usage field, not a model id); per-call `ceil` + 1-UT floor
differs from provider-side aggregation. Estimates never model cache state.

**A principal is a label, never a payer.** `AuthorizeParams.principal`
(`{ id?, type?, origin?, unit?, role? }`, `shared/principal.ts`) says WHO the work was for: the agent
instance and kind, where it came from (a client and its session), the business unit, and the role. It never selects the account a hold debits and never enters the policy gate — that is
`withCostCenter`'s job, and the two stay separate fields on purpose. A `unit` that should also be a
budget is a deliberate `withCostCenter` scope beside it, never an implicit one.
*Prevents:* a reporting label moving money — routing a hold to an envelope nobody funded, or
gating a call against a balance that was never allocated to it.

*Captured once, read from the capture.* `authorize` reads `actor` and `principal` exactly once —
the principal through `capturePrincipal`, which validates each field (1–128 characters of
`[A-Za-z0-9._:-]`, `principalFieldRefusal`), rebuilds and freezes the object, and throws a
`TypeError` before any I/O — and stores both on the governor's own `activeAuths` capture. Every
headless record then names `capture.actor` and spreads `principal` (key ABSENT when there is none):
`policy_denied`, `ledger_rejected`, `llm_call`, `llm_call_failed`, `hold_released`,
`settlement_ambiguous`, `settlement_shortfall`, and the rotated receipt. `packages/server` validates the wire field with the
same `principalFieldRefusal` and refuses an unknown key rather than stripping it, and publishes
`"principal"` in `/v1/health` `capabilities`: an older server strips the key, so a client sends a
principal only to a server that lists it.
*Prevents:* the settle-side records hard-coding `actor: "local"` — which threw away who did the
work exactly where the money was recorded — and a caller relabelling a spend between the two phases
through its own object or the handle.

*The principal's ledger tags are an INDEX, not an identity.* The PENDING hold carries
`principalLedgerTags(principal)`: `id` → `user_data_128`, `unit` → `user_data_64`, `role` →
`user_data_32` (the slot widths follow the dimensions' cardinality; `type` and `origin` stay in the
chain only).
Each tag is the leading bytes of `SHA-256("usertrust/ledger-tag/v1\n" ‖ dimension ‖ "\n" ‖ value)`,
with zero mapped to 1. The post and void deliberately write ZERO `user_data`: TigerBeetle then
copies the pending transfer's values onto them, so the settlement inherits the tags natively and the
post path is unchanged (`tests/integration/principal-tags.tb.test.ts` pins this against a real
cluster). `query_transfers` filters on the tags (intersection), so work can be rolled up by agent,
unit and role from the ledger alone. A tag query returns the PENDING hold AND its post or void, so a
SPEND roll-up sums only the posted transfers (`post_pending_transfer`) — summing every match counts
each settled call twice and a voided reserve as spend. And a tag is a hash: the label is in the audit chain, and a
ledger roll-up is a candidate set to confirm there (the 32-bit role slot is the most exposed to
collisions). An untagged call passes no `userData`, so its hold is created exactly as before.
*Scope:* the headless governor (and so `packages/server`). `trust()` has no `AuthorizeParams`
surface and still records `actor: "local"`. `ledger/engine.ts` — which has no production importer
(see Known drift) — predates this scheme with its own `deriveUserId64`/`fnv1a32` tags; if it is ever
wired in, it must adopt `principalLedgerTags`, or one ledger will carry two incompatible schemes.

**A job is a label, never a payer.** `AuthorizeParams.job` (`shared/job.ts`) says WHICH JOB a
spend was for, so per-job cost is a query over the chain. It never selects the account a hold
debits, never enters the policy gate and is never a pricing input. It is validated by
`principalFieldRefusal` (one rule for the governor and the wire), and it takes no `user_data` tag:
all three slots belong to the principal. `jobState: "invalid"` says the caller's job state could not
be trusted, so a record with no `job` and that state reads "unknown", not "no job"; it is exclusive
with `job`. `usageFrom` / `usageTo` are the window of USAGE a record covers (ISO-8601 UTC), never the
time the record was appended.

*Captured once, read from the capture.* `authorize` captures `job`, `jobState` and `usageFrom`
exactly once (`captureJob`: read once, validated, frozen, a `TypeError` before any I/O) into
`capture.jobAudit`, and every record the hold produces spreads it: `llm_call`, `llm_call_failed`,
`hold_released` (a release, a TTL expiry, `destroy()`), `settlement_ambiguous`,
`settlement_shortfall`, `policy_denied`, `ledger_rejected`, and the rotated receipt. Release and
expiry take no input of their own and inherit the hold's labels from the capture. A settle adds only
`usageTo` (`captureUsageTo`, validated BEFORE the claim, so a bad value changes nothing);
`Authorization.job` is reporting only and the governor never reads it back.
*Prevents:* a caller relabelling a spend between the two phases through its own object or handle,
and a release or expiry record losing the job its hold was reserved for.

*A job's TYPE is a second label with the same standing (capability `job-type`).* `jobType` is one of
the CLOSED list `JOB_TYPES` (`feature | bugfix | review | test | docs | ops | research | other`) and
`typeSource` is `explicit` or `agent` (`TYPE_SOURCES`); a new type is a deliberate change to that list
with a CHANGELOG line, never free text and never inferred. `captureJob` captures both ONCE with `job`;
a type needs a `job`, `typeSource` needs a `jobType`, `jobState: "invalid"` excludes both (a
`TypeError` before any I/O). Every record that spreads `capture.jobAudit` carries them, and BOTH
denial builders in `audit/denial-events.ts` list them by name (they select fields; they do not spread),
so `DenialEventFields` carries them too. The keys are ABSENT when untyped: an untyped record serializes
exactly as it did. `SettleParams` has NO job or type fields: a settle cannot relabel a hold, and
`Authorization.jobType` / `.typeSource` (like `.job`) are ordinary writable properties on the handle:
reporting copies of the frozen capture. Assigning to them changes only the handle, never any record,
because the governor reads its own internal capture and never the handle. Over HTTP a
settle may repeat `jobType` / `typeSource` (alone, without `job`) only to be CHECKED against the server's
own authorize copy (`PendingEntry.labels`), refused 400 BEFORE the claim on a difference, and the echoes
are taken out of the usage passed on, exactly as `job` / `jobState` are; a settle for an unknown hold
ignores them. A type is a DECLARATION, not evidence: `agent` is a claim by whatever called the CLI.
*Prevents:* a type read from the caller's handle or a later settle relabelling spend; a typed record
that the denial builders silently dropped; and `explicit` being read as proof that a person chose it.

*usertrust-server's rules (capability `job`).* `/v1/authorize` accepts `job`, `jobState` and
`usageFrom`; `/v1/settle` accepts `usageTo`, and `job` / `jobState` only to CHECK them. The server
keeps its own copy of the authorize labels and refuses (400, nothing written, the hold still
settleable) a settle that names a different job, or a `usageTo` before the hold's `usageFrom`; a settle
that states `usageFrom` is refused outright. The usage START has exactly one source, the authorize
capture, so no record can carry two different "from" values and a coverage check never has to choose.
*Prevents:* the silent strip: zod drops unknown keys, so an older server records none of these and
answers 200. A client therefore sends them only to a server that lists `"job"` in `/v1/health`
`capabilities`, and a coverage check treats an untagged record as untagged, never as covered.

*The Claude Code plugin's side* (`hooks/job-log.mjs`) is where the job comes from: a per-session,
append-only log (`<state>/jobs/<session_id>.jsonl`) written by the `usertrust-job` CLI and the
SessionStart hook with NO lock: every write is ONE complete line appended with ONE O_APPEND write, which POSIX
places at the end of the file atomically on a local filesystem (declared residual: a non-local filesystem such
as NFS). The ORDER of a log is the POSITION of its lines, not their stamps: a line's effective time is the
running maximum of the stamps so far, so a late-stamped line can never be placed before a line that precedes it.
The reader is the authority and only reads: a partial line followed by more lines, a torn last line, a repeated
`session-start` or an unknown op make the log INVALID (`jobState: "invalid"` on the records, a named known gap
in coverage), and nothing ever truncates, repairs or reorders it. A hook that sees a torn last line looks once
more after a short pause (an append may be in flight) and otherwise treats THAT call's job as unknown; the next
call reads afresh. `capability.json` is replaced atomically (a temp file, then `rename(2)`). A record's job is the one
open at the time its USAGE happened (a hold: its PreToolUse; a transcript message: its own
timestamp), never the one open at settle time, so a remainder spanning a switch settles once per job.
`jobCoverage()` in that module is a DIAGNOSTIC, not a certification: it reports the job's tagged cost and a
list of KNOWN GAPS, named reasons the figure may be incomplete, each with its evidence. An empty list means
only that none of its checks found anything. Nothing in this repository, `usertrust-job coverage` and anything
that reads its output included, may label a job's cost exact, complete or certified; a sound certification
needs a scope decision (which sessions could hold the job?) that has not been made, and the check was a
deny-list over evidence shapes that kept leaking new shapes. Its generators: a record tagged with the job
that lies outside an interval of the job in a valid log of its own session (a session with none, or no
usable log, puts all of them outside); a gap, a deferral (a `deferred` watch record: the breaker was open, and
its usage is posted at a later settle point or never), `would_block`, untagged call or unrecognised record that cannot
be placed elsewhere through a valid log of its own session (a log-less session's usage is a gap for every
job, wherever it falls); an incomplete usage window; an invalid job state; a denied request of the job; a
transfer known only through `settlement_*` metadata or with more than one `llm_call`; a released hold
without `releaseClass: "unused"`; an interval with no stop yet (the job is still running); an evidence line
that could not be parsed (never a silent drop); and a contributing session without a usable log. An interval
is (start, stop], matching how the hooks resolve a time (a line applies strictly after its own ts), and
cost counts each transfer once, from its `llm_call`. Every kind of evidence (an `llm_call`, a give-back, a denial, a `would_block`, a gap, a deferral,
anything else) goes through ONE placement function: its own session's valid log places it, a tag it carries is a claim
and never a placement (a foreign tag inside this job's interval is a gap for this job), and one whose session has no
usable log is a gap for every job. A test fails if anything else decides where evidence falls.

*A release states WHY, as a closed set.* `/v1/release` and `Governor.release()` take an optional
`releaseClass`: `unused` (no call ran under the hold, so no usage hides behind it), `call-unconfirmed`
(its call may have run and never reported back) or `call-ran` (it ran, and its one settle went unanswered, or was
never sent because PostToolUse found the breaker open).
The client derives it from its own hold state, never from the reason text; the governor records it
verbatim on `hold_released`. A release that states none (a TTL expiry, a shutdown, an older client) proves
nothing, and the coverage diagnostic reports it as a released hold whose usage is unconfirmed. The plugin
sends `unused` only where it KNOWS no call ran: a superseded or never-recorded hold, a transcript-mode hold
with no assigned usage (its call's usage is posted by message), a resumed call's earlier hold. An estimate
hold still `.json` at Stop never reached PostToolUse (a failed or interrupted call): it is
`call-unconfirmed` (a tool the user DENIES at the permission prompt leaves such a hold too, and cannot be told
apart from a crash, so it reads the same, correctly), and one left `.settling` is `call-ran`; both are also written to `watch.jsonl` as a gap
record, because a give-back of a hold whose call ran is metering the ledger cannot vouch for.
A hold claimed only to END a deferred call's earlier hold is renamed straight into `.releasing`, a name that
carries the intent (never `.settling` and then a mark), so Stop gives it back as `unused` with no gap. Every
`watch.jsonl` record states its own `started` (the call's start, or `null` when unknown, which counts against every
job); the shared writer has no default of its own, because the hook that writes a record is not always the hook
that began the call. A stale `.settling` estimate hold swept by the journal writes its gap first. A job log whose
latest stamp is more than a clock step AHEAD of the hook's clock makes that call's job unknown.
Declared residuals: (1) usage that names no session (a vault shared with non-plugin clients) is a known gap for EVERY job,
at any time, because no log can place it; the trade-off is the same as for a log-less session. (2) A clock fast by more
than a second when a job op is written, then corrected, is detected only while the fast stamp is still ahead of the
reading clock. Every labeller goes through ONE function (`labelsFor`), which then labels the call unknown, and a suspect
read leaves a durable time-less gap record (once per session and latest stamp) that counts against every job. A skew that
NO hook observed while it lasted (no PreToolUse or Stop ran before the stamp passed) can still write a wrong job label; a
real fix needs writer-side information (a monotonic stamp). (3) SessionStart creates the log O_EXCL and then writes its one line: a kill between the two leaves an empty
log, which reads as none (job tagging is off for that session; it fails honest, never wrong). (4) Two server URLs updating `capability.json`
at once can lose one bit, which yields untagged calls and so gaps, never a false clean.

**A hold's life is published, as a duration on one clock.** Both `createTBEngine` factories pass
the pending transfer's `timeout` explicitly: the life the authorize asked for (`holdTtlMs`, clamped to
[`LEDGER_HOLD_TIMEOUT_MS`, the governor's `maxHoldTtlMs`] and rounded up to whole seconds, never past
the ceiling, which is itself in whole seconds), else `LEDGER_HOLD_TIMEOUT_MS`. A headless
`Authorization` publishes the value used as `holdTimeoutMs` (absent in dry run).
`usertrust-server` answers every authorize with `expiresInMs` (capability `hold-expiry`): the longest
the hold can still be pending, the shorter of its own sweep life (`pendingTtlMs`, or the life its
authorize asked for, capability `hold-ttl`, clamped to the server's ceiling) and that timeout, minus
the hold's age (`remainingLifeMs`). The server's clamp, its `/v1/health` `maxHoldTtlMs` and each
tenant's governor share one ceiling (`maxHoldLife`), so the ledger and the sweep agree. A settle, a void or a restart can end the hold sooner; no expiry can.
- The sweep ends a hold when that life reaches 0, so the sweep and the answer are one rule.
- A ledger hold whose handle does not state its timeout gets NO `expiresInMs` (an absence is never read
  as "no limit"), and the sweep falls back to `pendingTtlMs` for it.
- The answer and the sweep read a hold's age on the MONOTONIC clock: `startedMono`, read as the request
  arrives and so before the reserve. No wall-clock step moves either, so the sweep never voids a hold
  before its advertised life. That is the unsafe direction: a hold still in use would get a 404, and in
  enforce mode its re-authorize could be refused after the work ran.
- Declared: the monotonic clock does not count a host's sleep, and the ledger's timeout does. A hold
  of life L, aged a when a sleep of length D begins, keeps counting past its real end for min(D, L − a)
  after wake: at most one hold life (L ≤ T, 300 s by default), plus up to one sweep interval (30 s).
  Meanwhile it counts against the budget, which in enforce mode can mean false denials: the safe
  direction, since nothing is charged and the ledger releases the funds on time. Two clocks cannot tell
  a sleep from a forward step. A TigerBeetle-state probe for this case is a follow-up (#241).
- Only durations leave the process (`expiresInMs`, `holdTimeoutMs`). The answer's `createdAt` is a
  wall-clock time for display.
- A client adds `expiresInMs` to its own clock reading taken before it sent the request. That is never
  later than the real expiry, whatever the offset between the clocks.
- `tests/integration/hold-timeout.tb.test.ts` reads the stored `timeout` back from a real cluster.

*Prevents:* a client guessing a hold's life from the defaults (under a short `pendingTtlMs` it would
reuse a swept hold, and an enforce-mode call would run unchecked). It also prevents a wall-clock step
on the server from lengthening an advertised life or delaying the sweep.

### Audit

**Persist the canonical bytes, not `JSON.stringify` output.** The hash pre-image is
`canonicalize(event)`; the verifier recomputes `sha256(canonicalize(persisted − hash))`.
`canonicalize` is idempotent over its own output.
*Prevents:* for any value with a `toJSON` (e.g. `Buffer`), `JSON.stringify` diverges from
`canonicalize` and an untampered event verifies as TAMPERED.

**Canonicalization order is load-bearing.** Keys sorted alphabetically at every nesting level;
object-value `undefined` stripped (key absent, never null); `null` preserved; array order
preserved; **array holes and in-array `undefined` encode as `null`** via an index loop (`Array.map`
skips holes; `join` turns a hole or `undefined` element into an empty slot, which is not JSON);
top-level `undefined` is `null`; `Date` → ISO string; `NaN`, `±Infinity`, **functions and symbols
throw**. The writer `JSON.parse`s the canonical bytes before the fsync and refuses them if they do
not parse.
*Prevents:* persisting `{arr:[1,,2]}` or `{"f":undefined}` as an audit line no reader can parse;
`JSON.stringify` silently coercing `NaN`/`Infinity` to `null`, breaking the hash pre-image.

**Merkle hashing is RFC 6962 domain-separated.** Leaves `SHA-256(0x00 ‖ data)`, internal nodes
`SHA-256(0x01 ‖ left ‖ right)`. **Odd nodes are promoted, not duplicated** — this avoids
CVE-2012-2459.

**An inclusion proof is validated for PATH TOPOLOGY before it is folded.** The fold alone proves
only that *some* path of these siblings reaches the root; it says nothing about *where* the leaf
sits. `verifyInclusionProof` therefore derives the expected per-level sibling orientation from
`(leafIndex, treeSize)` — walking the levels under the promotion semantics above, never a
`ceil(log2(treeSize))` shortcut, because a promoted node has **no** sibling at its level and its
path is correspondingly shorter — and requires the supplied sibling count and every `position` to
match that sequence exactly. `leafIndex` is zero-based, both it and `treeSize` must be
`Number.isSafeInteger` (`2**53` passes `Number.isInteger`; a non-finite size never leaves the
derivation loop, since `ceil(Infinity / 2)` is `Infinity`), and `0 ≤ leafIndex < treeSize`. The
proof is untrusted input, so every structural defect returns `false` and the function never throws.
The two copies — `core/src/audit/merkle.ts` and `verify/src/verify.ts` — carry byte-identical
validation blocks and identical early-return order (treeSize, root, then topology).

*Every field of the proof is read EXACTLY ONCE, into a local, and the fold walks a materialized
array of checked hashes plus the **derived** orientation — never `proof.siblings` a second time, and
never `sibling.position`, which the loop above already proved equal to `expected[level]`. Do not
"simplify" the fold back onto `for (const sibling of proof.siblings)`.
*Prevents:* a hostile in-memory proof — a `get position()` that answers differently on its second
read, or an array with an overridden `Symbol.iterator` — passing validation on one path and then
folding a different one. The first cut of this fix validated by index and re-read the object to fold
it; a genuine leaf-0 proof verified at a forged `leafIndex` of 2 through that gap, by both routes.
Not reachable through JSON-parsed input or any shipped caller — a parsed proof carries plain data
properties — but `verifyInclusionProof` is an **exported** function whose contract says "untrusted
input", so it must hold against objects a caller built by hand.

*The `proof` argument itself is inside that contract.* It is guarded for object-ness (`null`,
`undefined` and primitives return false), and **both** groups of extraction reads — the five
top-level fields, and the per-level sibling index/`hash`/`position` reads — sit inside a
`try`/`catch` that returns false. The catch spans only the reads; the hashing is deliberately left
outside every catch, so a genuine crypto fault can never be swallowed into a silent verdict.
*Prevents:* `verifyInclusionProof(null, …)`, a throwing accessor, or a revoked `Proxy` throwing out
of a function this same section documents as never throwing — the contract contradicting itself.
This is not a hypothetical tidy-up: the first two rounds of this work shipped the "never throws"
wording while a bare `null` still threw on `proof.treeSize`, and wrapping only the top-level reads
still let a hand-built array's throwing index getter escape.
*Prevents:* a forged `leafIndex` riding an otherwise-valid fold, which is what lets a tampered
receipt claim a different event's position in an anchored tree; padded, truncated or reordered
sibling paths; and — the case no amount of hashing can catch — the **equal-hash flip**, where two
identical leaves make `hashInternal(sibling, self)` and `hashInternal(self, sibling)` the same
value, so swapping a sibling's side refolds to the very same published root. Strict position
matching is load-bearing on its own: the fold reads every non-`"left"` value as `"right"`, so an
unvalidated `position` field is a free right-hand step.
*What this function still does NOT authenticate,* deliberately: `version` and `segmentId` (changing
either still verifies), and the binding of `leafHash` to an externally expected event — that is the
caller's job. Hash-string *encoding* is likewise unvalidated beyond `typeof === "string"`; Node's
hex decoder is permissive, and tightening it needs its own compatibility analysis.

**Audit-write failure degrades; it never unwinds committed money.** The writer dead-letters to
`.usertrust/dlq/dead-letters.jsonl` (dir `0700`, file `0600`, fsync'd) and **re-throws**; governance
call sites catch it and mark the call audit-degraded. A failed append must not unwind the transfer,
must not retry it, and must not surface as a rejection a caller could read as "the money did not
move." The only escalation is opt-in `config.audit.failClosed` (default `false`), which aborts the
call *before* money moves.
*Prevents:* lying to a caller about a spend that happened, in either direction.
`failClosed: false` means "settle anyway", never "say nothing". A degraded write is reported on
four surfaces, and a change must keep all four: the receipt's `auditDegraded`; the dead letter
(which carries the event's `eventHash` when its bytes reached the chain before the failure, e.g. a
`.meta` sidecar failure after the fsync); a `USERTRUST_AUDIT_DEGRADED` process warning from the
governor's writer handle, at its first failure and, with the count, at its release (once, not per
call: a storm of identical warnings gets muted; a release that finds appends still queued reports
their count when the last of them finishes, and appends after the release are counted and reported
when they drain); and `usertrust verify` / `usertrust health`,
which read the dead letters against the chain (`audit/dead-letters.ts`). A dead-lettered chain
event that is not on the chain makes the vault INCOMPLETE: verify keeps `valid` (integrity) true,
reports `complete: false`, and exits 1; health's chain line is critical. A dead-letter queue that
cannot be read is reported as unknown, never as "nothing missing". The reader trusts a dead letter
only as far as it can check it: its `checksum` is recomputed exactly as the writer computed it
(`canonicalize`, or `JSON.stringify` where canonicalize refused the record), and a record that
fails it, has none, or cannot be serialized again (nested past the serializer's depth), is
unreadable and counts as missing whatever its `source` says; a dead letter counts as on the chain
only when the event at its `eventHash` IS it (the same kind, actor and data). `verify --receipts`
checks the caller's own receipts against the chain, the count the queue cannot give: a receipt is
audited only when its `auditHash` is its OWN event, one whose `data.transferId` is its transfer and
whose kind records its spend (`llm_call`, or the action's `actionKind`, which must name a governed
action kind or the receipt is unreadable); another event of the same
transfer, such as a detection, is not its spend record. A degraded receipt (`auditHash:
"AUDIT_DEGRADED"` from `trust()`, or `auditDegraded: true` with a headless governor's placeholder
hash) is audited only when the verified chain holds its own event, by its transfer and its kind (a
string kind only: an array or an object is never a receipt's own event):
the primary append's `.meta` update failed after its bytes landed, or a follow-up event failed
after the primary landed. The dead-letter queue plays no part in the receipt check: it is not
tamper-evident, and an event can reach the chain with no dead letter at all. A dead letter is written as the bytes its checksum
covers (canonical, or the `JSON.stringify` form where canonicalize refused the record), so a
value whose two forms differ (a Buffer) still reads back whole. When the queue is not empty and does not end in a newline (a short write, or a crash, left a line unterminated), the writer starts the next dead letter with one, in the same write, so two records never share a line. If the read-write open the check needs fails for any reason, the writer opens the queue for appending only, as it always did, and treats the tail as unreadable (a newline first); it is never worse than that plain open, and a failure of the plain open is logged, as before.
*Prevents:* a vault with half its audit events dead-lettered verifying `valid: true` and reading
"Chain integrity: verified [ok]": a chain with an event missing still verifies link by link, so
the hash walk alone can never see a gap.

**A denial's chain event is appended at a FLOW BOUNDARY, outside the budget mutex, and before
the guarded call.** Two kinds: `policy_denied` for a decision the governor made, `ledger_rejected`
for the ledger's atomic refusal of a hold. Three placement rules, each preventing a different
failure:
- *Outside the lock.* The boundary `catch` sits around the try/**finally** that releases the budget
  mutex, never inside it. *Prevents:* holding the money lock across an fsync, so a denial storm
  stalls unrelated ALLOWED calls behind refusals that never touched a provider.
- *Ending before the guarded call.* Each catch closes lexically before the provider invocation
  (`govern.ts`) and before `execute()` (`governAction`). *Prevents:* a provider or an action
  callback that throws its own `PolicyDeniedError`/`InsufficientBalanceError` being recorded as a
  decision this governor made — a forged governance record, in the one log an auditor trusts.
- *Context in a closure local, never on the error.* Rule matches, PII types and budget numbers
  travel in a per-invocation `DenialRecord` in the flow's own closure. Non-enumerable would not be
  enough. *Prevents:* prompt-adjacent context reachable from the caught error via a descriptor read
  or a symbol key — i.e. the no-prompt-on-disk invariant dying at the caller's own log line.

The append-failure contract is deliberately FLAT, `audit.failClosed` included: every mode rethrows
the ORIGINAL typed denial with `auditDegraded: true` after the writer's DLQ attempt, and the hash is
attached to the thrown instance with `defineProperty` — never a reconstructed error, which would
break the same-object identity `envelope-threading.test.ts` pins.

*A rejected append has not necessarily written nothing.* `appendEvent` fsyncs `events.jsonl` and
only then writes the `.meta` sidecar, so a sidecar failure rejects for an event that IS on the
chain. The writer records that event's hash on the rejection under a module-private SYMBOL
(`readDurableEventHash`, a symbol so it is invisible to `JSON.stringify`/`Object.keys` and cannot
collide), and the denial boundary reports **both** `auditEventHash` and `auditDegraded: true`.
*Prevents:* discarding a usable correlation handle for a record an auditor can still read and
verify — the one failure mode where the hash is known. The pair means "on-chain at this hash AND
the write reported failure", which is strictly more than either field alone.
*Prevents:* `failClosed` replacing an actionable denial with an `AuditDegradedError` that hides
*why* the call was refused. `failClosed` exists to stop an unaudited SPEND from settling; a denial
has already refused the call and moved no money, so it has nothing left to fail closed about.
This covers a denial whose append fails DURING the call. A `trust()` client whose writer is already
degraded when a call starts is refused under `failClosed` before any gate runs
(`refuseIfAuditDegradedAtStart`): no policy is evaluated, so there is no denial to report, and
nothing is held, called or appended.

`decision: "deny"` on both kinds is load-bearing — it is what `entropy.ts` counts. That filter
selects denial kinds by NAME as well as by the `"policy"` substring, because `ledger_rejected` does
not contain it and would otherwise be the one class `usertrust health` could not see.

**The budget money path degrades under a different contract — keep both.** `appendBudgetEvent` does
**not** re-throw. It warns and returns `{ audited: false, auditFailed: true, auditFailureReason }`,
which rides out on the `allocateBudget` / `reclaimBudget` result. `auditWriter` is *optional* on
both, which is why `audited: false` alone is ambiguous and `auditFailed` exists to separate "no
writer was supplied" from "the writer threw" — and why the reason string is carried rather than
dropped.
*Prevents:* `.catch(() => {})` — the dominant idiom in `govern.ts`, a dozen occurrences — being
tidied onto this path in the name of house style. That reintroduces the exact silent drop already
fixed once: a committed transfer with no record of which allocation lost its event, and no reason
for the loss.

**The DLQ checksum is corruption detection, NOT tamper-evidence.** Do not "upgrade" it to a keyed
MAC: the previous path-derived HMAC key was forgeable from public inputs and implied an integrity
guarantee it could not provide. When `canonicalize` throws on `NaN`, the DLQ falls back to
`JSON.stringify` — a `NaN` payload is exactly why the operation failed and must still be persisted.
Note what a dead letter *contains*: `payload` is the entire `AppendEventInput`, verbatim. The DLQ is
therefore the one place where "no prompt or response body lands on disk" (below) could be broken by
a change made somewhere else — add a prompt-bearing field to any audit event and the DLQ writes it
in the clear, with no hash chain over it. `0600` is the only thing protecting it.

**Single-writer audit semantics.** In-process `AsyncMutex` + an advisory
lock file (created complete, by hard link: below) + an owner registry that distinguishes a crashed same-PID writer (reclaimable) from a live
sibling (refused). Every append writes EVERY byte (`writeFully`: a short `writeSync` is looped, and
one that makes no progress throws, so nothing is claimed durable and the cached tail is dropped),
then `fsyncSync` + `closeSync`. The `.meta` sidecar is replaced atomically: a temp file, fsync,
rename, then a directory fsync (only an UNSUPPORTED directory fsync is best effort). Reclaiming a *live* sibling's lock forks the chain, because each writer caches its
own tail. There is **no** cross-process protection beyond this advisory lock.

**One writer per vault per PROCESS, shared by every governor.** `trust()` and `createGovernor()`
never make a writer of their own: each takes a handle from `openSharedAuditWriter(vaultPath)`, and
every handle on one vault appends through the process's ONE writer for it. The vault is resolved
ONCE, when the handle is opened, with `realpathSync.native` (the on-disk names, symlinks followed,
in the directory's own case; the JS `realpathSync` where realpath(3) fails, as on musl without
`/proc`, and only when its answer is the directory the path opens, by `dev:ino`: it folds a `..` in
a symlink's target lexically, so a mismatch is refused at open), and the writer is built from those
canonical, absolute paths; the
map key is the `dev:ino` of the `.usertrust` and audit directories, the identity the lock registry
already trusts. Every spelling of one vault (a symlink, a relative path, another case, a firmlinked
path) is one writer, and no later `chdir` moves a handle (`trust()` and `createGovernor()` also
make `vaultBase` absolute at creation). Out of scope, as for the lock: a directory replaced while a
handle on it is open, and filesystems whose `dev:ino` is not stable. A handle joins at its first append
(when its own writer would have taken the lock), the last handle's `release()` releases the writer
and the lock, and a handle's `isDegraded()` / `getWriteFailures()` count only its own appends, so
one client's failure never trips another's `failClosed`. Every append also holds the writer for
itself until it finishes, and an append after a handle's release (a call that finished past its
governor's `destroy()`) holds only that: *prevents* a release that lands while an append is still
queued from releasing the writer under it (the append then re-takes the lock on a writer nothing
will release), and a destroyed governor's late call re-taking a handle nothing will ever release —
either kept the writer and its lock after every open client had been destroyed. `createAuditWriter` itself is unchanged
and still exclusive: two writers of their own on one vault in one process still conflict, by
design (the quarantine and the tests rely on that).
*Prevents:* the README's own two-client pattern (`trust(new Anthropic())` and `trust(new OpenAI())`
on one vault) sending every audit event of the second client to the dead-letter queue on
`AuditWriterLockHeldError` — a live sibling writer in this process — while its calls settled:
half the spend off the chain, and invisible to `verify` and `health`, which never read the queue.
*Scope:* module scope is process scope only for ONE installed copy of usertrust in ONE realm (ESM
keeps one instance per resolved file, and `require()` of the ES module returns it). Two installed
copies, or worker threads, each have their own map — and their own lock registry, which is the
pre-existing hazard LIMITATIONS.md names.

**The lock file appears complete, by hard link.** `createLock` writes the full content (a write
loop) and fsyncs it to a private temp file, `.audit-writer.lock.<writerId>.tmp`, created
`O_EXCL|O_NOFOLLOW`. Its `fstat` inode becomes the lock's create-time identity. The temp file is then
`link`ed to the lock's name (EEXIST means taken) and removed on every path, and the directory is
fsync'd (best effort, reported, never fatal). *Prevents:* the create-then-write window, in which
another process read the lock empty, judged it corrupt, and unlinked a LIVE writer's lock. Do not
"simplify" back to `open(O_EXCL)` + write. Three rules come with it:
- `link` unsupported (`EPERM`/`ENOTSUP`/`EOPNOTSUPP`/`EXDEV`/`ENOSYS`) fails the acquire **closed**,
  keeping the code. Any fallback reopens the window.
- Only the exact name `.audit-writer.lock` is ever read as a lock, and never through a symlink
  (`O_NOFOLLOW`; a symlink there throws `ELOOP`).
- A writer that has just taken the lock sweeps leftover temp files over a minute old. That age is a
  housekeeping judgement, never a lock's: removing a live creator's temp file can only fail its link.

A writer that already holds a lock verifies it with one read per append, so an append creates no
temp file.

**Staleness is judged on one kernel, failing toward live.** `tryCleanStaleLock` judges another
process's lock. The lock records `bootId` (Linux `/proc/sys/kernel/random/boot_id`; macOS
`kern.bootsessionuuid`, one `sysctl` call per process, lower-cased, never an uptime or boot-time
estimate) and `pidNs` (`/proc/self/ns/pid`) where they can be read. In order:
1. The same PID in the same namespace (or a lock that names none) is a crashed earlier instance of
   this PID, and is reclaimed.
2. A lock from another namespace, or one whose namespace cannot be compared, is HELD, whatever its
   boot id — with ONE exception: another namespace's lock whose LEASE has expired (below) is
   reclaimed.
3. A lock whose boot id and this boot's are both known and differ EXACTLY is reclaimed.
4. Otherwise `kill(pid, 0)` decides, as before.

**The lease is the only proof of a dead holder that crosses PID namespaces.** A writer that records
its `pidNs` also declares `leaseRenewMs` (5 s) in its lock, and renews the lock file's mtime on that
interval with `futimes`, through an fd proven to be its own lock (create-time inode AND writerId,
read through that fd) — never by path, so a holder that lost its lock can never renew the lock that
replaced it. It declares the lease only if `futimes` succeeded on the lock's own inode at create;
a filesystem that cannot set an mtime gets a lock with no lease. Another namespace's lock with a
lease is reclaimed only when BOTH hold:
- its mtime is more than `max(60 s, 6 × leaseRenewMs)` behind `Date.now()` — the lease's own wall
  time; a monotonic clock restarts at every boot and cannot be compared with a file's timestamp. An
  mtime ahead of the clock is fresh.
- THIS process has seen that same file at that same mtime for at least `max(30 s, 3 × leaseRenewMs)`
  of its own monotonic clock (`performance.now()`). The first look at a lease starts the window; a
  renewal, or another file, starts it over; the acquire that completes it reclaims.

The second condition is what makes the first safe. One kernel has one monotonic clock, and it stops
during a suspend; Node's timers run on it. After a host suspend, or a wall-clock step forward (WSL
corrects its clock after a resume), every lease reads as expired at once, but a LIVE holder is awake
whenever the observer is, and renews within one interval of the observer's window. The wall-clock
margin makes an observer wait well past a brief stall of the holder's renewals (a long GC pause); a
holder stalled past its own 20 s bound gives the lock up itself (below). A lock with no lease, or a
malformed one, is held as before.

*Split brain.* A lease cannot be atomic with the append, and Node has no kernel lock to fence with,
so the residual window is stated rather than hidden. A holder loses its lock only after it has not
renewed for 60 s of wall time AND 30 s of the taker's awake time: frozen (SIGSTOP, a paused
container, a debugger) or blocked. Every append re-verifies the lock (one read: inode AND writerId)
before it writes, and everything from that check to the fsync is synchronous, so a holder that was
frozen anywhere else finds the taker's lock at its next append and is refused (the taker's lease is
fresh). Only a holder frozen INSIDE that synchronous span, between its check and its write, can land
one more event after the taker has appended — one event, chained from a stale tail, which `verify`
reports as a broken chain; its next append is refused. The renewal timer is `unref()`d and runs only
while a leased lock is held.

**A holder whose renewals FAIL stops writing before anyone can reclaim.** A live, active holder whose
`futimes` keeps failing (EMFILE on the open, EIO) would otherwise keep appending while its lease
expired, and an append in flight across the takeover forks the chain. Each held lease keeps
`renewedAt`, the monotonic time read BEFORE the call that set the mtime others see (the create's
write, a successful renewal's `futimes`); a failed renewal never moves it. Past
`LEASE_HOLDER_BOUND_MS` (20 s) without a success, the lease has LAPSED: the timer gives the lock up
instead of renewing it, and the append's own check (in the same synchronous span as its ownership
check, before the write) does the same if the timer has not run. Either way the append that meets it
is refused with `AuditLeaseLapsedError` — degraded and dead-lettered like any failed append — and
the lock is unlinked if it is still this lock. The next append takes the vault afresh: a new lock
(leased only if `futimes` works then), and the tail re-read from the log. A renewal that succeeds
after the bound never revives the lapsed lease. Two edges: a lapsed lock whose file cannot be
removed STAYS registered, marked lapsed, as the cleanup record (never renewed, never an owner, never
a write; each append retries the removal and the first that succeeds goes on, and `release()`
reports it if it still cannot); and a lapse is reported as that ACQUISITION's, not the writer's: an
acquire that finds a healthy newer acquisition of this writer at the vault (the writer lost the old
one while stalled and took the vault again) drops the report, so it never refuses an append under
the newer one. An acquisition whose file is not at the path last seen (lost, superseded, or moved
with a renamed vault) keeps its entry, marked lapsed, so `release()` still finds a lock that moved
with its vault through the caller's current spelling.
*The margin.* An observer reclaims only after its OWN monotonic observation of an unchanged mtime for
`max(30 s, 3 × leaseRenewMs)`, and it cannot see an mtime before it is set, so no observer reclaims
earlier than `renewedAt + 30 s`. Its wall-clock condition gives the holder nothing (a clock step makes
it true at once), so the bound is set against the 30 s, never the 60 s. 20 s leaves 10 s for the
append's synchronous span, and at a 5 s interval three renewals in a row may fail (or run late) before
the bound. The tests pin `holderBound < confirm` (and so `< stale`).

Two rules keep that bound true:
- **Only a holder whose every write goes through `appendEvent` leases.** `withAuditWriterLock` (a
  snapshot restore renames files under it, across awaits) and the torn-tail quarantine
  (`createUnleasedAuditWriter`: it cuts the log) never declare a lease. Paused past the threshold,
  either would otherwise resume and overwrite or cut the events a new holder appended meanwhile. Their
  locks are held from another namespace, as before.
- **`lockOwner()` re-reads the lock file, and names the ACQUISITION, not the writer.** The registry
  keeps a lost lock's entry until release, so "registered" is not "holds it now"; a former holder that
  still answered `lockOwner()` would publish `effective-budget.json` over the new holder's record. And
  a holder that lost its lock and took it back keeps its writerId: had `lockOwner()` returned that,
  the budget registration would read "already published under this owner" and leave the interim
  holder's record standing. Every acquisition gets a fresh random id. A read that fails answers "not
  the owner".

*Prevents:*
- A previous boot's lock whose PID a live, unrelated process now carries reading as held forever.
- A sibling container's live writer being reclaimed: containers on one host share the boot id, and
  each often runs its writer as PID 1, so its lock would pass as a same-PID crash.
- A host and a systemd-nspawn container (or two of them) reclaiming each other's LIVE locks: nspawn
  gives each container a PRIVATE boot id on the host's kernel. That is why step 2 comes before step
  3; do not reorder them.
- A writer in a PID namespace that is new at every boot (WSL2 gives each boot a new one, and its
  shutdown kills the writer without a release) finding its own previous boot's lock held forever:
  its lease stops being renewed, and it is reclaimed.
- A live holder's lock being reclaimed after a host suspend or a clock step: the monotonic
  confirmation window. Do not reclaim on the wall-clock age alone.

Rules:
- An unknown boot id on either side is never stale.
- Never reclaim on a time estimate; an uptime-derived boot time moves with the wall clock. A lease is
  not an estimate: it is the holder's own renewal, observed unrenewed by this process on its
  monotonic clock.
- Cache only a SUCCESSFUL identity read.
- A lock file's fields are untrusted text. Print them only through `describeLockPid` (a non-negative
  safe integer, else `<invalid>`) or `describeLockField` (the value when it has its shape, else
  `<invalid>`) — never `String(pid)` or a raw `${pid}`: a restored vault's lock can carry a `pid`
  string full of terminal controls.

A crashed container restarted into a new PID namespace therefore finds its old lock held until its
lease has expired and been confirmed (about a minute after its last renewal); a lock with no lease
(written before leases, or on a filesystem that cannot set an mtime) stays held until it is removed
by hand (LIMITATIONS §5). Every refusal of another namespace's lock prints the safe recovery steps.
That is the price of never reclaiming a live sibling's lock. A vault shared between kernels is
outside the model: its processes share neither a monotonic clock nor a suspend.

**The lock's threat model: accidental concurrent writers, not an adversary.** The lock stops two
processes, or two writers in one process, from appending to one vault at once. It does not defend
against someone who can rename or recreate the audit directory: that actor can already write the
chain directly. Pathname races under a CONCURRENT directory replacement are therefore out of scope,
and they cannot be closed in this design. Node has no atomic, inode-bound unlink, so every
check-then-unlink by path has a window in which the directory can be swapped underneath it. That
covers stale-lock cleanup, release, and the rollback of a create that will not be reported. What is
checked narrows the window without closing it: an acquire reports success only if, after its
create, the requested path still holds the very file that create made (its inode and the writer's
id). Otherwise it throws `AuditWriterLockHeldError`. A kernel advisory lock held on an open fd
(flock/fcntl) would remove the dependence on pathnames (see issue #288). Holding a file descriptor
open for the writer's lifetime was rejected earlier, because the lock's semantics are the lock
file's existence at its path; an open fd adds no exclusion except together with such a kernel lock.
*Prevents:* a review round "fixing" another pathname race inside this model. Every such fix leaves
a sibling window, because the window is the model, not a bug. Change the mechanism (#288) instead.

**Nothing is appended onto a torn tail, and the quarantine is the ONE repair.** A log whose last byte
is not `\n` ends in a torn line, and `appendEvent` refuses it (`AuditTornTailError`) with nothing
written. `audit/quarantine.ts` (`usertrust audit quarantine-tail`) repairs exactly one state:
unparseable bytes after the last newline, on a single, singly-linked `events.jsonl` that verifies from
genesis with a `.meta` anchor at the head or one behind (absent only for a chain of at most one
event). Under the vault's writer lock (`lockAtCreate`) it fsyncs the log and brings an anchor one
behind, or absent, to the verified head BEFORE anything is appended, moves the bytes to `audit/quarantine/<sha256>-<offset>.torn`,
cuts the log, and records a chained `audit.quarantine.torn_tail` naming that file. Anything else is
refused with nothing changed. A cut's identity is its digest AND offset, in the file name and the
record alike: a digest alone let an earlier record of identical bytes suppress a later cut's.
Every refusal (`AuditQuarantineRefusedError`, "Nothing was changed") comes before the first write:
from the read-only analysis, or from the link check on the log's own descriptor immediately before
the first repair write. So a refusal changes nothing.
*The one exception, and how it is reported:* a hard link made to the log AFTER that check, before
the cut — another actor working on the vault mid-repair, the same class as the directory
replacement in the lock's threat model, and not closable without an atomic check-and-truncate. The
cut-time check then throws `AuditQuarantineInterruptedError`, never a refusal: it does not cut, its
message and `done` name what was already done (the anchor brought to the head, the evidence saved),
and never claim that nothing changed. That state is one the next run finishes from once the extra
name is removed. A link made between the cut-time check and the truncate itself cannot be seen at
all, and the truncate then cuts both names.
`tests/audit/quarantine-crash-sweep.test.ts` holds these properties: it crashes the repair at each
durable step, from each start state, and requires the next run to converge (verifies, anchor at the
head, one record per cut); every refusal must leave the log, `.meta` and `quarantine/` byte-identical;
and a hard link planted before each fs call of the repair must give a refusal before the first
write, an interrupted repair from it up to the cut, and convergence once the link is removed.
*Prevents:* a new line concatenated onto torn bytes, burying them mid-file as an unparseable line
inside the chain; and a "repair" that chooses which evidence is true. `quarantine/` is a
subdirectory and `.torn` is not `.jsonl`, so no segment gatherer ever reads evidence as a segment.

**Nothing is appended after a last line that is not an event with a sequence.** One reading of the
log's text, `tailVerdict` in `audit/chain.ts`, decides it for both places that ask: a last line
that parses but is not a JSON object whose `sequence` the writer can count on from
(`isContinuableSequence`: a safe integer of at least 1 whose successor is a safe integer too) is
refused with `AuditSequencelessTailError` (`logPath`, and `line` numbered among the non-blank lines
as `verify.ts` numbers them), and nothing is written. That covers an event without a sequence, one
with `2.5`, `0`, `-1`, `1e20` or `Number.MAX_SAFE_INTEGER`, and `42`, `[]`, `"x"`, `true`, `null`.
The rule is the WRITER's: `verify.ts` (and `packages/verify`) keep `typeof sequence === "number"`,
and walk such a number as a sequence (a non-integer or a gap is named there as a gap); do not
tighten the verifier to match without a decision of its own. The check
runs at OPEN in the three public entry points, `createAuditWriter`, `createUnleasedAuditWriter` and
`openSharedAuditWriter` (after `resolveSharedVault`), before any directory is made or lock taken,
so `trust()`, `createGovernor()`, the `usertrust secret` subcommands that append (`add`, `rm`,
`rotate`, `get`) and `quarantine-tail` refuse where a person sees it (`secret ls` never appends,
opens no writer, and keeps working); and again in `getLastEvent` at every read of the tail by an append, for a log that changed
after the open (that refusal takes the ordinary degraded path: counted, dead-lettered, rethrown).
Both read only the END of the log (`readTailText`: the last 8 KiB, the window doubled back until
the text holds the last non-blank line, blank as `trim()` reads it, with non-blank text before it,
so trimming never reaches into that line; decoded only from offset 0 or just after a 0x0A byte,
never inside a character), and read the whole log only to number the line of a refusal, judged
again on that whole text (`readTailVerdict`), so an open on a large log is not a full read of it.
Never put the open check in `createAuditWriterAt` or `joinSharedWriter`: the shared writer is made
inside a handle's append before its `try`, so a throw there skips the handle's failure report and
the dead letter. The open check leaves a torn tail, an unparseable last line, an absent or
unreadable log and a non-regular file to the append, as before: the torn-tail repair opens a writer
on a torn log, and reading a FIFO would block the open. Out of scope, and pinned as continued: a
sequenced last line after an earlier sequence-less one (refusing it needs a full check at open).
*Prevents:* a log in which no event has a sequence (the legacy shape `verify.ts` walks in file
order) turned into a mixed log that never passes again, by sequenced events counted on from its
line count; a non-object last line continued with its next event linked to GENESIS; and a last
sequence such as `2.5` counted on from (`3.5`).

**Readers and verifiers never write to the vault.** `packages/verify/src`,
`packages/core/src/audit/read.ts`, `packages/core/src/audit/effective-budget.ts`, `packages/core/src/audit/dead-letters.ts`, and
`packages/core/src/audit/verify.ts` contain zero filesystem write calls. Keep it that way — a verifier that mutates its subject is not a verifier.

**A vault reader's budget is the one the governor ENFORCES.** `createGovernor` and `trust()` resolve the budget from
`opts.budget`, `opts.configPath`, the vault's `usertrust.config.json` or the default, then record the result in
`.usertrust/effective-budget.json` (`budget/effective-record.ts`; advisory, never throws; a failed write removes any
earlier record). `loadBudgetConfig` reads that record first, then the vault config, and returns `source: "governor" |
"config" | "several" | "unreadable" | "unpublished"`, the record's `writtenAt` and, for `unreadable`, its `reason`. The
last three are an UNKNOWN budget, each said as itself (never "no budget configured": every governor enforces one), and
a reader shows no remaining figure for them. Wherever a budget is SHOWN, its provenance is shown with it, in the one wording
`describeBudgetSource` gives: only a governor record reads as the enforced figure, always "as of" its `writtenAt` (so a
record that outlived a failed removal reads as old, never as current); a config budget says "not confirmed as
enforced". The ledger UI, `inspect`, `health` and `report` all read it; never add a reader that parses the config file
alone, or a surface that shows the figure without its provenance.
The governor registers LAST in both constructors, once it has fully started (a failed start enforces nothing), and every step of the record's failure path is non-throwing. An existing record is REPLACED only while this process holds the vault's audit writer lock, which a governor takes lazily at its first append (`AuditWriter.lockOwner`, `openSharedAuditWriter`'s `onAppended`), so a second process, whose appends fail on the lock, never overwrites the holder's record. Before its first append a governor publishes WITHOUT the lock, at its start, but only into an EMPTY slot (no record at all: a new vault, or one only 5.0.0 wrote, which never published one), and only while NO writer lock file (`audit/.audit-writer.lock`) exists: a lock this process does not hold is another writer's, possibly a 5.0.0 process enforcing a budget of its own that it never publishes, so nothing is published beside it and readers stay `unpublished` (a stale lock counts too; the first append sorts it out). The lock is checked last, right before the link; declared residual: a writer that takes the lock after that check, which includes an older-release process already running but not yet appended (it takes the lock lazily), is not seen. That publish stages the record whole and LINKS it into place (a hard link fails if a record appeared meanwhile; never a rename, which would replace one), never moves, replaces or removes anything at the path, even this process's own record, and never warns. An existing record (an earlier run's, a lock holder's, or an unlocked one) stands, read "as of" its `writtenAt`, until the lock holder's first append replaces it. So a vault reads `unpublished` only while no governor of a release that writes the record has started on it. Several live governors on one vault are aggregated in-process (`registerEnforcedBudget`): the record is the agreed budget, or `budget: null` with the governor count when they differ, which every reader shows as unknown (`source: "several"`); it is rewritten on every start and every destroy while the lock is held, and again when a new writer takes the lock, never stored as a flag. Readers stat the record before opening it (a FIFO would block them). The ledger UI re-reads it when it or the vault config changes. Snapshots do not capture the record: it is derived, and a restore must not bring back an older run's budget.

**`vaultPath` means two different directories.** `createAuditWriter(vaultPath)` joins
`vaultPath/.usertrust/audit` — it takes the **project root**. `verifyVault`, `readLedgerEvents`,
`verifyVaultWithAnchors`, and `gatherOrderedEventHashes` join `vaultPath/audit` — they take the
**`.usertrust` directory**. CLI commands pass `join(root, VAULT_DIR)`. Easy to get wrong; check
which convention a function uses before calling it.

**A `.meta` sidecar that exists but is unparseable fails closed.** It is reported as corrupt, never
silently ignored. `verifyVault` walks one continuous chain across `events.jsonl` and every rotated
segment, ordered by global `sequence`, so whole-segment deletion surfaces as a sequence gap rather
than an indistinguishable hash mismatch.

**Anchoring state is monotonic and is never rolled back.** `audit/anchors/` is neither captured nor
restored by snapshots — not even from snapshots taken before the exclusion existed. Durability order
is: fsync'd outbox entry **first**, then the mirror append, then the high-water bump.
*Prevents:* rolling back the `anchorSeq` high-water re-mints occupied positions in an append-only
external store — permanent, unrewritable fork evidence. The reverse write order strands a
mirrored-but-never-published record, i.e. a permanent anchor-chain gap that verifies as tampering. A
crash after only the outbox write self-heals; the reverse does not. The mirror is a *cache*; trust
comes from the external store. A missing or corrupt mirror means refuse to emit and tell the
operator to resume — never re-mint.

**A scheduler-driven anchor emit must never reject into the void.** An unhandled rejection (KMS
outage, ENOSPC, a self-check throw) would crash the host process the emitter is embedded in.
Failures are captured as a degraded signal. The timer is `unref()`'d.

**Anchor trust never comes from the vault under audit.** The caller pins the genesis root PEM
out-of-band. An anchor record that fails verification against that pin fails the vault **closed**
(`ANCHOR_INVALID`); it is never dropped as advisory.

### Policy and safety

**Deny wins; there is no `allow` effect.** `PolicyEffect` is `"deny" | "warn"`. `mergePolicies` is a
plain concat `[...defaults, ...userRules]` with **no** id-based override and **no** `enabled: false`
escape hatch. User policy can only *add* rules.
*Prevents:* a user policy file replacing rather than merging with defaults, silently removing
`block-budget-overshoot` — the non-disableable pre-spend hard deny that stops single-call overshoot
before the ledger's `debits_must_not_exceed_credits` ever engages.

**Hard rules fail closed; soft rules stay lenient.** An indeterminate condition (missing or
mistyped guarded field) is treated as *satisfied* for a hard rule, so the guard still fires. This
holds for **every** value operator. It previously held for only `gt`/`gte`/`lt`/`lte`: `eq`, `in`,
`contains` and `regex` returned a bare `false` on input they could not read, which `ruleMatches`
reads as "did not match" rather than "could not evaluate". `exists`/`not_exists` are the deliberate
exception: an unresolved field is what they measure, so for them absence is a determinate answer. An
unknown operator is refused at load, and is indeterminate at runtime for a rule built in code.
`undefined` means the path did not resolve and is unanswerable; an explicit `null` is a value the
document carries and compares determinately.

**A policy file that cannot be honoured is refused, never silently emptied.** `loadPolicies` throws
`PolicyLoadError`; `validatePolicyFile` reports every problem in one pass. It is all-or-nothing —
one bad rule loads none of them, because loading the survivors would enforce a policy nobody wrote.
An **absent** file stays legal (no policy is a valid deployment); a present-but-unreadable one does
not, and the two are told apart by ENOENT rather than by an `existsSync` preflight, which answers
false for a file inside a directory it cannot traverse. An explicit `null` document is refused —
only a genuinely blank file is an empty policy. The document ROOT is strict as well as each rule and
each condition, so a key placed outside the thing it was meant to apply to is refused rather than
dropped, and an operand that could never match — a non-finite number as an operand for any operator (inside the array for `in` or `not_in` it is not refused), a map or list
for an identity comparison — is refused rather than accepted as a rule that cannot enforce.
*Prevents:* the pre-fix behaviour, where unparseable or unrecognised input resolved to an empty rule
set with no throw and no log.

**`usertrust policy validate` is the pre-flight, and `health` reports rule COUNT.** The loader
refusing to start is only survivable if an operator can find out why before deploying, so
`validatePolicyFile` reports every problem in one pass behind that command. It resolves its target
exactly as the governor does — the configured value verbatim, no `existsSync` preflight — because a
diagnostic that resolves a different file than the thing it diagnoses can pass while the deployment
fails. `health` reports loaded AND ACTIVE counts, since `enabled: false` rules load and never fire:
a violation count alone cannot distinguish an enforced policy from an unloaded one.

**Host-owned policy-context fields are STRIPPED BEFORE the request-body spread.** Every
`evaluatePolicy` call site builds context as `{ ...sanitizePolicyContext(callerParams),
...trustedFields }`. The explicit assignments after the spread still say what each trusted field is,
but they are no longer what makes it safe: a field someone forgets to re-assert is now simply
**absent** rather than caller-chosen, and absent is the fail-closed answer.

`HOST_CONTROLLED_POLICY_FIELDS` in `policy/gate.ts` is the stripped set.
`CALLER_SUPPLIED_POLICY_FIELDS` is the deliberate complement, and
`tests/harden/policy-context-fields.test.ts` reads the `PolicyContext` interface out of the source
and requires every declared field to appear in exactly one of the two — so a newly added field
cannot be left unclassified. *Why a mechanism and not one more literal:* the hand-maintained list
had already been found incomplete once (`timestamp`, PR #95).

**`scope` is host-owned.** The operator declares it on `TrustConfig.scope` / `TrustOpts.scope`
(same trusted-operator boundary as `parentUserId` / `budget`). All three `evaluatePolicy` sites
assert `config.scope` after `sanitizePolicyContext(...)`, **including `undefined` when the operator
declared none**. `scope` is in `HOST_CONTROLLED_POLICY_FIELDS`, so a request body /
`params.params.scope` cannot volunteer a match. `ruleMatches` still requires a non-empty
`context.scope` for any rule carrying `scopePatterns`: if the operator sets no `scope`, a scoped
rule never matches (it does not "narrow a live rule"). An absent `scopePatterns` still matches all
calls. Do not move `scope` back to `CALLER_SUPPLIED_POLICY_FIELDS` — that was the hole
where a remote tenant could satisfy the docs' flagship production-only deny and an honest host
never could.

There are exactly three call sites, and **their field sets differ** — check against this list, do
not assume they are the same:

| Call site | Re-asserted after the spread |
|---|---|
| `govern.ts` — LLM path | `model`, `tier`, `estimated_cost`, `budget_remaining`, `budget_remaining_after`, `budgetFractionRemaining`, `budgetRunwayHours`, `timestamp`, `cost_center`, `scope` |
| `govern.ts` — `governAction` | `action_kind`, `action_name`, `estimated_cost`, `budget_remaining`, `budget_remaining_after`, `tier`, `budgetFractionRemaining`, `budgetRunwayHours`, `timestamp`, `cost_center`, `scope` (**no `model`**) |
| `headless.ts` — `authorize` | same set as the LLM path |

`timestamp` is on that list because it is the gate's CLOCK: `ruleMatches` evaluates a rule's
`timeWindows` against `context.timestamp ?? new Date()`, so a request body that sets it decides
whether a curfew rule fires. All three sites assert it `undefined`, which sends the gate back to the
real clock — read in LOCAL time by contract (`isWithinTimeWindow` uses `getDay`/`getHours`, and
changing that would silently re-time every deployed window). A host calling `evaluatePolicy`
directly may still supply its own timestamp; it owns its clock.

**A time window may WRAP midnight, and `startHour > endHour` is how you say so.** A wrapping window
matches `hour >= startHour || hour < endHour`; a non-wrapping one applies each bound independently.
`startHour === endHour` is zero-width and matches nothing — read it as "no hours", not "all hours".
The `daysOfWeek` gate applies to the timestamp's OWN local day, so an overnight window restricted to
Monday covers Monday 22:00–23:59 and Monday 00:00–05:59, not Tuesday's small hours. *Prevents:* the
pre-fix behaviour, where the two bounds were applied independently, so a window whose `startHour`
exceeded its `endHour` was unsatisfiable at every hour and imposed no constraint.

The obligation runs in **both** directions. New governance field on `PolicyContext` → classify it in
`HOST_CONTROLLED_POLICY_FIELDS` or `CALLER_SUPPLIED_POLICY_FIELDS` (the parity test fails until you
do), and re-assert it at every one of the three sites, **including asserting `undefined` when the
honest value is unknown.** New call site → `sanitizePolicyContext` the caller's params *first*, then
assert the whole set; a site that spreads raw params, or spreads last, is the failure below.
*Prevents:* a client POSTing `{"model": "...", "budgetFractionRemaining": 0.95}` and walking through
a hard deny rule. Asserting `undefined` means the rule simply does not match — fail closed, rather
than matching a number the caller chose. (An `exists`-guard alone makes this *worse*: only the
attacker's request satisfies it.)

**Four of those fields are ENVELOPE-SCOPED on a call that actually places an envelope hold — the
gate always describes the wallet the hold will debit.** A set `cost_center` is necessary but not
sufficient. On a call inside a `withCostCenter` scope that will actually place a ledger hold,
`budget_remaining` is that envelope's live TigerBeetle `available` (one batched read at
authorize), and `budgetFractionRemaining` / `budgetRunwayHours` are computed from it against the
`{ allocated, periodStartMs }` the scope declared — or are explicitly `undefined` when it declared
none, because there is no cost-center registry and the SDK will not invent an envelope's size.
Every other call keeps the session numbers, unchanged: unattributed, dry-run and no-engine calls
place no envelope hold, so there is no envelope truth to be had.

Two consequences that are easy to "tidy" into bugs:

- **`budget_remaining_after` is UNFLOORED on both paths.** It is `budget_remaining − estimate` and
  it must be allowed to go negative. `block-budget-overshoot` is the non-disableable hard `lt 0`
  deny, so flooring the field at zero would structurally disarm that rule — on attributed calls
  first, and it would fork one field's semantics across the two paths.
- **An attributed call whose envelope balance cannot be read is REFUSED**, with the
  ledger-unavailable classification, *before* the gate: `evaluatePolicy` never runs and no hold is
  attempted. The read now runs INSIDE the budget mutex (see the paragraph below), so the refusal
  releases the lock on its way out — but the gate and the hold are still never reached. Not a fall
  back to the session numbers — the overshoot rule would then clear the call against a wallet its
  money never came from, in the one record an auditor reads. Not "continue with the fields absent"
  either — an indeterminate `budget_remaining_after` makes that same hard rule deny anyway, naming
  the wrong cause. Refusing costs almost no availability: the preflight and the hold share one
  TigerBeetle transport, under the client's own reconnect machinery, so a read that genuinely failed
  means the hold was doomed too.

The preflight is a *report* that feeds the policy tiers, and it is taken INSIDE the budget mutex —
the same lock that serialises the hold. That is what lets the envelope's fractional/runway tiers
(`budgetFractionRemaining`, `budgetRunwayHours`) be enforced under single-governor concurrency: a
concurrent attributed call to the same envelope cannot slip its hold between this read and the gate,
so the second call gates on a balance that already reflects the first hold — exactly as the session
path's budget check reads in-process counters mutated under this same mutex. Cross-governor
(multi-process) concurrency still relies only on TigerBeetle's atomic `debits_must_not_exceed_credits`
rejection of the hold — an OVERSHOOT, never a fractional/runway tier — the same limitation the
session path has, and a stale cross-process read can still only under-deny. Moving the read under the
lock is not check-then-act: the money decision stays the hold's atomic rejection; the read only makes
the policy record consistent with the wallet the hold will debit.

**`budgetFractionRemaining` is computed before the call's own hold, and excludes its estimated
cost** — only `budget_remaining_after` is estimate-inclusive, so the fraction/runway tiers gate on
the balance as it stood before this call, never on where this call's own spend would leave it.
`receipt.budget` and `budgetContext()` are likewise POST-SETTLE snapshots, so any monitoring surface
built on either one reads one call behind the gate. The practical consequence: an `lt` tier denies
starting with the call *after* the one whose settle actually crossed the threshold, not the crossing
call itself — a fraction that lands exactly on the boundary is read by `lt` as still inside it. Use
`lte` where the tier must also catch that edge call.

**Policy regexes are structurally ReDoS-guarded.** Patterns over 200 characters, with adjacent
nested quantifiers (`a+*`), or with a quantified group whose body contains a quantifier or
alternation (`(a+)+`, `(.*)*`, `(a|a)*`) are rejected at compile time. Invalid syntax is treated as
non-matching, never thrown. This eliminates the exponential-backtracking class deterministically
rather than by timeout.
There is a second, blunter layer with a governance consequence of its own: `MAX_REGEX_INPUT = 4096`
truncates the resolved value *before* matching, so a `matches` rule can never see past a field's
first 4096 characters. That is a control that fails **open** on long input — never write a `matches`
rule that has to catch something an attacker can push past that boundary.

**Only SHA-256 hashes of prompts are ever stored.** Audit events, receipts, and pattern memory carry
hashes and metadata only. No prompt or response body lands on disk. Budget audit events carry
`{ costCenter, amount, costCenterUserId }` and nothing else — caller input is never spread into an
audit payload, because the proof must not become a channel for credentials or prompt text. This
invariant is only as strong as the event shapes themselves: the DLQ persists whatever an event
carried, verbatim (see the DLQ note above).

**Redaction never mutates the caller's object, and it rewrites content only.** `redactPII` deep-clones;
`redactContent` (`policy/pii-content.ts`) copies only the containers on the way to a replaced value and
passes everything else by reference. `"block"` decides on BOTH scans: `detectPII` over every string in the
prompt fields, control values included (`extractPromptParts`), and the content scan, which reads
what the SDK sends (decoded JSON `arguments`, hidden Google text parts); never drop either, or
`"block"` lets out what one of them refuses. A closed per-provider schema in
`policy/pii-content.ts` names the content fields `"redact"` rewrites; every control field
(credentials, headers, ids, `metadata`, tool declarations, replayed reasoning) is sent as written,
and a field the schema does not name is not rewritten and is reported once per governor under
`USERTRUST_PII_UNLISTED_FIELD`. That is what makes `pii: "redact"` safe: the copy is scanned again,
and PII the scan still finds in it (a value redaction leaves as written) refuses the call as
`"block"` does, so PII the scan finds never egresses (see LIMITATIONS.md, section 11). A field added to a provider's request type
belongs in that schema, and `tests/policy/pii-content-sdk-types.test-d.ts` fails until it is there.
`"block"` throws before any egress; `"warn"` forwards verbatim and redacts only the audit copy.

**Signature trust is anchored by the operator's publisher→key registry, never by the embedded key.**
A key embedded in a skill manifest is accepted only if it is in `config.supplyChain.publisherKeys`
for that publisher. An empty registered-key list fails closed **when signature verification runs at
all** — the whole check is nested under `requireSignature || isTrusted`, so with
`requireSignature: false` and an untrusted publisher it is skipped entirely and the manifest goes on
unsigned to the `entryHash` and permission checks. The trusted-publisher permission bypass is
reachable only *after* signature verification.
*Prevents:* a self-signed manifest verifying against its own embedded key.

**Untrusted text echoed to a terminal is control-character sanitized BEFORE truncation.** Sanitize
first, clip second.
*Prevents:* JSON keys from a `--bundle`, or anchor record fields, carrying ANSI escapes that
repaint the terminal of the auditor running the command — forging a passing verdict, which is the
entire product for a verification tool.

There are **nineteen** sanitizers, in two variants: **fifteen** neutralise C1 and **four** do not. Do
not consolidate them onto the weaker one — and note that the two counts are pinned SEPARATELY,
because swapping a stronger sanitizer for a weaker one moves both by one and leaves the total
untouched. A total is not an inventory.

**WHAT THE COUNT GUARD CLAIMS, AND WHAT IT DOES NOT.** It counts constructs matching the sanitizer
SHAPES documented here. It does **not** certify that any of them neutralises anything. A green run
means *the inventory has not drifted*; it never means *the terminal is safe*. The distinction is
not pedantic — it was unwritten for twenty-two review rounds, during which the guard was measured
against what its filename suggested (`false-ok.test.ts`) rather than against any stated claim, and
acquired an ambition a static matcher cannot fulfil. **A source-text matcher cannot enforce a
behavioural property**: `/[\x00-\x1f\x7f-\x9f](?=\w)/g` satisfies every structural check and every
fixed probe context, and still leaves ESC untouched in `\x1b[2J`. There is no fixed point to reach,
so the claim is bounded instead. Known limits, all of which let a NON-sanitizer be counted: a
replacement argument that preserves or re-emits (`"$&"`, `(ch) => ch`), a ternary whose result is
never appended, an `if` whose taken branch appends the character through a call (`s.charAt(i)`,
`s.slice(from, i + 1)`), an identifier resolved file-wide rather than by scope, and context-dependent
patterns as above. Behavioural safety is established by the tests that exercise these paths, not
here.

**A whole-repo command asserts over A TREE, not THE REPO.** This repo is worked in through several
git worktrees at once, so `packages/*/src` means something different depending on where the command
ran. The sanitizer count is 11 on one branch and 13 on another and BOTH are correct — they are
counting different trees. The same class produced a false "master is red" alarm from a `biome check`
run at a root that swept in sibling worktrees' configs. Scope a global assertion to the tree that
owns it: the count guard derives its root from its own file location, so it compares a tree's
sanitizers against that tree's AGENTS.md, never one against the other.

The total is pinned by `core/tests/harden/false-ok.test.ts`, which counts what a sanitizer DOES —
the C1 comparison for the stronger variant, the control-character class for the weaker — rather
than matching known function or constant names. Two earlier versions matched names — first the function names, then the
`CONTROL_CHARS` binding — and each reported a smaller inventory than existed the moment a copy
landed under a different name. So a new copy is counted whatever it is called, and whatever its
constant is called: add a bullet here and update the total.

The entries below are deliberately NOT numbered. They used to be ("a seventh", "an eighth"), and
adding one meant renumbering every later entry — so a new copy was added and the ordinals silently
stopped matching the count. Adding a sanitizer means: add a bullet, and update the total above.

- Four identical copies of `CONTROL_CHARS = /[\x00-\x1f\x7f]/g` plus a clip at 80, in
  `core/src/cli/verify.ts`, `verify/src/cli.ts`, and the `anchor-verify.ts`
  pair. These must move together. The
  `biome-ignore lint/suspicious/noControlCharactersInRegex` on each is intentional — do not "fix" it.
- A **mirrored pair** of the stronger variant, `scrubForError`, in
  `core/src/audit/verify.ts` and `verify/src/index.ts`. `verifyVault`'s
  audit-directory enumeration error embeds a CALLER-SUPPLIED vault path, and the non-JSON CLI
  prints it — so an escape sequence in that path could repaint the FAILED verdict the error exists
  to produce. These two must move together, like the six above.
- One more of the stronger variant, in `core/src/cli/snapshot.ts`. `createSnapshot`'s
  enumeration failure embeds the VAULT PATH in its message and the human branch prints it through
  `picocolors`, which wraps a string in SGR codes without sanitizing it. Copied rather than imported
  from `cli/budget.ts`: that module statically imports `TrustTBClient` and therefore the native
  `tigerbeetle-node` binding, and the snapshot command must not pull that in to print an error.
- The stronger variant in the audit writer: `scrubForWarning` in `core/src/audit/chain.ts`, applied
  to the teardown warning `destroy()` emits when an audit lock is left behind
  (`USERTRUST_AUDIT_LOCK_LEFT`, on `process.emitWarning` and `console.warn`). That warning names
  each lock's path, and a vault directory's name can carry escapes. Only the PRINTED text is
  scrubbed: `AuditLockReleaseError.left` keeps the real path, which a substitution would corrupt.
  A local copy, not an import from `cli/`: the audit writer must not depend on the CLI.
- The stronger variant again: `forDisplay` in `verify/src/receipt.ts`, applied to
  every untrusted string the `--tx` receipt prints (model, error, transferId, timestamp, both
  chain hashes, and the `renderNotFound` txId, which is argv). The receipt reads `events.jsonl` —
  a file the party under audit owns — and prints it at the auditor. The unknown-model denial is
  the sharpest edge: the model string is CALLER-supplied and the governor copies it into the
  event's `error` text, so one hostile value arrives through two fields. C1 coverage matters here
  for the same reason it does in `budget.ts`. The UI is deliberately NOT patched: it renders
  these into DOM text nodes, where escapes are inert, and it displays this same already-scrubbed
  receipt string. The standalone CLI (`verify/src/cli.ts`) imports this same function for its
  verdict output — every chain-error line, `First event:`/`Last event:`, the latest anchor's keyId
  and timestamp, the witness error, each anchoring warning, and the argv/caught-error echoes —
  because those, too, are strings the audited vault (or argv) controls, printed at the auditor.
  It is an import, not a copy: the count above is unchanged.
  Beyond C0, DEL and C1 it also replaces every character that reorders or hides text without a glyph:
  Unicode's format-character category, tested by its property (`/^\p{Cf}$/u` in `isInvisibleFormat`), never
  by a hand list of ranges, which missed nine members of the class. The zero-width joiner is included, so an
  emoji sequence shows its parts joined by `?`.
- The stronger variant once more: `plain` in `core/src/receipt/format.ts`, applied to every string
  `formatReceipt` prints (model, provider, transfer id, timestamp, audit hash, chain path and receipt url). A
  receipt's model name is the caller's request parameter and its paths come from the filesystem, and the CLI's output
  is read by people and by agents that follow it. It also replaces Unicode format characters (the bidirectional
  overrides among them). A local copy, not an import: this module is the browser-safe `usertrust/receipt` entry
  and must carry no Node imports, and `scrubForTerminal` lives in the CLI.
- Independent and deliberately **stronger**: `forDisplay` in `core/src/cli/budget.ts`. It
  also covers `0x80–0x9f`, the C1 range holding the 8-bit CSI/OSC introducers that the regex above
  does not match; it substitutes `?` rather than stripping; and it clips at 120.

- Two more of the stronger variant, `scrubForTerminal` in `core/src/cli/policy.ts` and
  `core/src/cli/health.ts`. Both quote operator-authored text back at a terminal: a policy file's
  key names arrive inside zod issue messages, and the `policies` config value arrives as the path.
  Each clips at 200 rather than 80 — a validation message cut to 80 loses the field path that makes
  it actionable. **Neither applies to `--json`:** those paths escape C1 as `\uXXXX` at
  serialization instead, via a local `toSafeJson`, because substituting or clipping would corrupt a
  machine-readable field a consumer has to parse back. Escaping and scrubbing are not
  interchangeable, and the choice belongs at the render site, not at the value's source — applying
  the terminal scrubber inside the loader corrupted the JSON diagnostic in exactly that way before
  it was moved.
- The stronger variant in a SHIPPED HOOK rather than a `src/` tree: `sanitizeReason` in
  `claude-code-plugin/hooks/lib.mjs`. It is the one sanitizer behind that package's ONE writer:
  `say` for every stderr line and `announce` for every `systemMessage` (the session-start
  banner, and PreToolUse's rejected-key notice), both sanitize-then-clip, plus the
  permission-decision reason (`deny`, and the daily limit's question, `ask` in `daily-limit.mjs`).
  `tests/terminal-sinks.test.ts` walks
  every shipped `hooks/*.mjs` and fails on any other write to stderr, stdout or a `systemMessage`,
  with an injected raw write as its positive control. The writer replaced per-site sanitizing
  after review found the same class six times across two rounds. `sanitizeReason` was invisible
  to the count guard for its entire existence, because the traversal walked `packages/*/src` and that
  package has no `src/` — it ships `hooks/*.mjs`. It is listed last because it is the newest entry
  to the *inventory*, not the newest code: it predates the guard that failed to see it. **Scope a
  source-wide assertion by what SHIPS, not by the directory layout the other packages happen to
  use** — that is the same lesson as the worktree note above, one level out.
- The stronger variant again: `scrubForTerminal` in `core/src/cli/target.ts`. `usertrust verify <path>`
  prints the absolute path of the vault it verified, and every command that takes no path echoes
  the stray argument it refused — both are argv or a resolved path reaching an operator's terminal.
  It substitutes `?` and does **not** clip: a clipped path is not the path that was verified, and
  naming the subject of a verdict is the point. The `--json` side escapes C1 as `\uXXXX` after
  serialization (`toSafeJson`, same file) instead, so `data.vaultPath` parses back to the real path.
- The stronger variant for a STORED record: `sanitizeReleaseReason` in `core/src/headless.ts`.
  A `hold_released` record's `reason` is caller text (a `/v1/release` body), and the `--tx`
  receipt later prints it at an auditor. It STRIPS C0, DEL and C1 rather than substituting `?`,
  because a stored reason is data, not a render, and then clips at 200 code points. It is
  exported so usertrust-server's `released` event carries exactly the text the chain recorded.
- The stronger variant in usertrust-server's CLI: `scrubForStderr` in `server/src/cli/scrub.ts`,
  applied where `cli/main.ts` prints `usertrust-server failed to start: …` (and the configured
  host in its `listening on` line). That message carries configured values (a ledger address, a
  config path) and the ledger probe child's quoted stderr. It removes whole escape sequences,
  7-bit and 8-bit, then STRIPS C0, DEL and C1 line by line, keeping only the line breaks a
  multi-line refusal needs; then clips at 4096 code points, after sanitizing. Only the printed
  text is scrubbed: `probeLedger()` throws the raw message, for an embedder that renders it its
  own way. A local copy, not an import: `scrubForTerminal` is not a public export of `usertrust`.
- The stronger variant beside it: `sanitizeMapped` in `server/src/cli/scrub.ts`, which the server's
  error log redaction reads. It sanitizes as `scrubForStderr` does, never clips, and records where
  each kept character stood, so a credential found in either text is replaced in the printed one.
  It is written as a loop with an `if` statement: the predicate is bound to a `const`, keeps the
  line feed (`code !== 0x0a && ...`), and the character is dropped by copying the text before it
  and moving past it. The count guard counts that form: an `if` testing the predicate whose taken
  branch does not append the character back. It missed it at first, because an `if` was a
  residual the guard argued was safe (removing one would make the total read low) and that is
  true only of one already counted.
- The stronger variant in the PII scan: `scrubForWarning` in `core/src/policy/pii-content.ts`
  (a local function of the same name as the audit writer's), applied to the field path in the
  `USERTRUST_PII_UNLISTED_FIELD` warning, which goes to `console.warn` and `process.emitWarning`.
  The path is built from the caller's request, so it substitutes `?` for C0, DEL and C1, and does
  not clip. A key or type tag in the path is shown only when it is identifier-shaped (at most 64
  characters) and holds no PII, and is otherwise replaced by `<not shown>`, so the scrub is a
  second line behind that rule rather than the only one.

**THE INVENTORY'S SCOPE IS DECLARED HERE, and the guard matches this sentence.** It covers
`packages/*/src` — the TypeScript build inputs, which are what `files: ["dist"]` publishes — plus
`packages/*/hooks`, the directory the plugin package actually ships. Everything else is **out of
scope by decision**: `packages/core/bin/govern.ts` is dead code (see below), and demos, build
configs and tests are not shipped. Three review rounds tried to infer this scope from the tree and
produced, in order, too narrow, then too narrow again, then too wide — a scope that can be argued
in both directions is one that has to be written down rather than derived. A file added outside
this scope is invisible to the count guard; if it ships, widen this sentence and the guard together.

That C1 coverage is not an accident of style. `budget.ts` quotes attacker-controlled argv back to
the operator in every invalid-value message, and its own comment names the attack
(`--allocated $'\x1b]0;pwned\x07\x1b[2J'`). "Unifying" it onto the six-copy regex would silently
drop C1 handling on the one CLI that most needs it.

**Untrusted values reaching a spreadsheet are formula-neutralized.** In CSV export, any free-text
cell beginning with `=`, `+`, `-`, or `@` is prefixed with an apostrophe *and* always quoted (a bare
leading apostrophe parses inconsistently). Cost columns stay unquoted numerics so spreadsheets sum
them without coercion.

**Money-command CLI flags fail closed.** Every flag is validated; nothing that scopes a report has a
silent default. `requireValue` refuses any leading dash after a space-separated flag, so
`--flag=value` is the only way to pass a value that begins with `-` (note `-cc-` is a *legal* parent
id, which is why the escape exists). Dates must be a real ISO-8601 instant with an explicit
timezone — `Date.parse` alone is not enough. The unknown-argument guard is a catch-all, not a
`--`-prefix match. The resolved wallet is echoed in both output modes, and **every echoed value goes
through `forDisplay` first** — an echoed flag value is argv, the caller may be an agent, and
picocolors adds SGR codes without sanitizing anything it wraps.
*Prevents:* `--parent -x` silently reporting on the cost center `-x::research`; `--period-start 0`
passing `Date.parse` as Jan 2000 and turning a one-hour window into 26 years; and a rejected flag
value turning its own error message into a terminal-repaint on the operator who typed it.

**A CLI command uses an argument or refuses it — it never ignores one.** `usertrust verify <path>`
verifies THAT path (the project root, as the cwd is), names the real directory it read
(`Vault: <abs>`, `data.vaultPath`, the REAL path of the `.usertrust` read, symlinks resolved), and refuses a path it cannot use instead of falling back to the
cwd. A single-dash token is an error (exit 2), never "probably a flag": there are no short flags, and `verify -vault` once ignored it and verified the cwd. Commands that take no path (`inspect`, `health`, `pricing`, `init`, `export`) refuse a stray
positional — or any dash token that is not a global flag or the command's own flag — through `refuseStrayPositional` (`cli/target.ts`), called per command in `main.ts`; a
new such command needs the same line. Exit codes: a path that cannot be used is 1 (as "No trust vault
found" always was), an argument of the wrong shape is 2. `tests/cli/verify-target.test.ts` drives the
real entry point from a cwd that is itself a valid vault.
The vault named is the PHYSICAL directory the OS opens: the argument and the `.usertrust` entry
are resolved once, with `realpathSync.native`, after the existence checks, and nothing normalises a
path that can still hold a link — `path.join`/`resolve` and JS `realpathSync` collapse `..`
lexically, but the OS applies `..` after following the link before it, so `work/link/../vault`
(`link -> other/subdir`) is `other/vault`, not `work/vault`. A relative argument is concatenated onto
the cwd, not resolved against it. The global flags (`--json`, `--skip-verify`, `--reconfigure`) have
one definition, `GLOBAL_FLAGS` in `cli/flags.ts`; `tests/cli/global-flags.test.ts` fails on a second
spelling. No untrusted argument reaches the terminal as a control byte or a raw C1 in `--json`:
`tests/cli/terminal-echo.test.ts` drives every command with an ESC/C1/BEL/DEL argument in every
position and fails on any raw byte out, so a new echo site is caught by running it, not by a grep.
*Prevents:* `verify <vault-a>` run inside vault-b printing vault-b's chain as the verdict —
`run(undefined, …)` dropped the argument and `rootDir ?? process.cwd()` answered for the wrong vault,
exit 0. A verifier that certifies the wrong subject is the worst failure it can have.

### Client detection

Detection stays duck-typed, and provider SDKs stay optional peers. `detect.ts` imports types only.
The ONE exception: `packages/core/src/google-request.ts` may `import()` the optional peer
`@google/genai`, only to obtain the `Models` pipeline the behavioural probe accepts; if it is absent
or fails the probe, every governed Google call is refused. Nothing else imports a provider SDK at
runtime: `packages/core/tests/detect/no-runtime-provider-import.test.ts` fails on any other runtime
reference, including a specifier held in a variable. The reason: usertrust never runs a client's own,
unverified `Models` before authorization; the SDK exports no request converters or transport hook,
so its own pipeline is the only way to build the exact request it sends.
`@anthropic-ai/sdk`, `openai` and `@google/genai` are **optional** peer dependencies. Their floors
(`>=0.116.0 <2`, `>=7.4.0`, `>=1.52.0`; the anthropic range is two-sided, and CI runs the suite on both the 0.116 floor and the 1.x line named in `CLASSIFIED_SDK_VERSIONS`) are `CLASSIFIED_SDK_VERSIONS` in `default-deny.ts`: the
versions the default-deny free list was classified on. Moving a floor means re-running that
classification against the new SDK, and `default-deny.test.ts` fails if the floor and the
constant disagree.

**The governance boundary is documented in `detect.ts`.** Governed: Anthropic
`messages.create/stream/parse` (and the `beta.messages` equivalents when feature-detected), OpenAI
`chat.completions.create` and `responses.create` when present, Google `models.generateContent`
and `models.generateContentStream`.
**Every client is default-deny** (`default-deny.ts`): every other function-valued
SDK member reached off the governed client, at any depth, is refused through ONE function,
`refuseUngovernedMethod` in `trust()` (the same one Google's AFC refusals use, below), which first runs
the degraded-audit preflight (under `failClosed`, a writer already degraded refuses with
`AuditDegradedError` before anything is recorded), then writes `policy_denied` at the denial boundary
and rejects. The exceptions are the free list in `default-deny.ts`, built by ONE rule: every method whose
requests are all GET or DELETE, plus POSTs named with a reason, minus GET/DELETE methods named as
exceptions. Each entry cites its SDK source line and verb; they run with the RAW resource as
`this`, because `this._client` through the boundary is a refusing stand-in, and
`default-deny.test.ts` calls every entry and fails on a POST its `FREE_POSTS` does not name and `trust({ allowUngoverned })` (audited as
`ungoverned_call`). `_client` and the client's raw HTTP members are refused by name; `withOptions`
is re-wrapped by the same governor, unless an option outside `GOVERNED_WITH_OPTIONS_KEYS` (an
allow-list) changes the transport, when the new client is a refusing stand-in. A POST is freed only with a reason it cannot start billable work, written in both places; a create that can
allocate storage is not free. If you add a governed surface, update that doc block and the free list.
A method wrapper is cached per (path, raw target, name), so a method keeps its identity across
reads; a refused wrapper builds a fresh error per call.
**Google clients are default-deny through the same boundary**, with four Google rules in
`default-deny.ts`:
- members are read with the RAW target as receiver, so the `interactions` / `webhooks` getters run
  on the raw client (they call `this.getNextGenClient()` and cache on `this`);
- the raw transport is a refusing stand-in BY NAME, matched before anything else: `apiClient`
  (client and every namespace), `_client`, `_nextGenClient`, and `auth` / `webSocketFactory`
  under `live` (`GOOGLE_RAW_MEMBERS`, `GOOGLE_TRANSPORT_OBJECTS`);
- a resource is recognised by SHAPE (`isResource`): it carries `apiClient` or `_client`, or it is a
  non-array object with a function member or an accessor, own or inherited below
  `Object.prototype`, read through descriptors so no getter runs. A duck-typed client's namespaces
  are guarded too; plain data (`httpOptions`) is returned as it is, unexamined;
- a method is decided by its PATH: `chats.modelsModule` (the raw `Models`) and the cached
  `_interactions` / `_webhooks` are guarded at their own paths, where nothing is free.
`FREE_METHODS.google` cites `dist/node/index.mjs:LINE VERB path` per entry.
`GOOGLE_REFUSED_METHODS` in `govern.ts` is a HINT table only (its names get the governAction() hint);
it refuses nothing itself. With automatic
function calling (decided by the SDK itself: `google-request.ts` runs the SDK's own request pipeline
over the request against a transport stand-in that sends nothing, and the plain-data copy of what
it read, checked per call by a second run, is what is forwarded),
`models.generateContent` runs the loop itself, each round its own governed call
(`runGovernedAfc`, which calls the SDK's own `generateContentInternal` on the RAW `models`), and
`models.generateContentStream` is refused (a streamed loop is not metered per round yet).
`google-default-deny.test.ts` pins the classification: it walks a real Gemini and Vertex client and
fails on a function the table does not name, or a callable object left raw. If you add a governed
or free Google surface, update `detect.ts`, the free list and that table.

---

## The `packages/verify` parity contract

`usertrust-verify` is an **independent reimplementation** of the verification path. Core *produces*
the hashes in a vault; verify *recomputes* them without importing core. If the two share code, the
verifier verifies nothing.

**Two rules, both required:**

1. **Zero dependencies, no core import.** `packages/verify/package.json` has `"dependencies": {}`,
   no peer or optional deps, and its `tsconfig.json` has no `references`. Every import specifier in
   `packages/verify/src/*.ts` is `node:crypto`, `node:fs`, `node:path`, or a `./`-relative sibling.
2. **Byte-identical logic.** The duplicated modules must stay indistinguishable — down to error
   strings.

**Never "DRY up" this duplication.** Mirror every change into both packages.

### Mirrored files

| Core | Verify | Enforced by |
|---|---|---|
| `core/src/audit/anchor-verify.ts` | `verify/src/anchor-verify.ts` | file-diff test (differs in exactly 2 lines per side: the `GENESIS_HASH` import, and `./merkle.js` vs `./verify.js`) |
| `core/src/cli/verify.ts` → the `--bundle` helpers (`CONTROL_CHARS`, `clipKey`, `parseBundle`, `readArtifact`, `readPinnedPem`, …) | `verify/src/cli.ts` | **behavioral only, and only on the `--bundle` path** — one test drives both CLIs against a hostile bundle key. No file-diff rule covers this pair, and the two files are not whole-file mirrors. |
| `core/src/audit/canonical.ts` | `verify/src/canonical.ts` | behavioral tests only — **weakest link; hand-check it**. Code-identical (differ only in comments). Corrected together on `ship/canonicalize-guard` against receipt-spec §13: top-level `undefined` → `null`; in-array `undefined` and holes → `null`; functions/symbols throw. Remaining known divergence vs the harness oracle is **invalid-Date error identity** (`RangeError` from `toISOString` vs the harness's named throw) — not this cut. |
| `core/src/audit/verify.ts` → `verifyChain` | `verify/src/verify.ts` | differential tests |
| `core/src/audit/verify.ts` → `verifyVault`, `verifyVaultReading`, `verifyVaultWithAnchors`, `verifyVaultWithAnchorsReading`, `exitCodeForAnchored` | `verify/src/index.ts` | differential tests |
| `core/src/audit/merkle.ts` → all 7 Merkle functions | `verify/src/verify.ts` (there is **no** `merkle.ts` in verify) | differential tests |
| `verify/src/receipt.ts` → `detectProvider` | mirrored *into* `core/src/export/markdown.ts` and `ui/src/shared/rows.ts` | comment only (verify is the source here) |
| *(no core counterpart)* | `verify/src/receipt-verify.ts`, `verify/src/receipt-cli.ts` | **not mirrored, by design.** Core never mints a ut1 receipt-spec document — that is the proxy's job — so there is nothing on the core side to keep in lockstep. Both files still sit inside the parity contract above (zero deps, `node:*`/`./`-relative imports only) and reuse `verify.ts`'s Merkle functions, `anchor-verify.ts`'s exported `verifySignatureRaw` + key parsing, and `canonical.ts`'s `canonicalize` (see the row above for its known §13 non-conformance — inherited here, not introduced here) rather than duplicating them a second time inside `packages/verify` itself. Recorded here so the next auditor does not go hunting a phantom `core/src` mirror for it. |

Note the trap: `verify.ts` exists in **both** packages but they are different files with different
contents.

### The exact file-diff rule

```ts
const strip = (s: string): string =>
    s.split("\n").filter((l) => !l.includes('from "')).join("\n");
expect(strip(coreCopy)).toBe(strip(pkgCopy));
```

Drop every line whose raw text contains `from "`, then require exact string equality. Consequences:

- It is a **line filter, not an import parser**. A doc comment containing `from "` would be silently
  exempted. Do not introduce one.
- Everything not dropped must match byte-for-byte — comments, blank lines, ordering included.
- For a multi-line import, only the closing `} from "./x.js";` line is dropped. The named-binding
  lines **are** compared, so both packages must import the same names in the same order and may
  differ only in the module path.

Additional mechanical guards: `packages/verify/src/*.ts` total line count must stay under 10500 (a
vendoring tripwire, raised 3200→4200→6500→7200→7500→7800→8400→8700→8900→9200→9600→9900→10000→10100→10200→10300→10500 (2026-10-12) on this line as
`packages/verify` grew legitimate node-builtins-only surface, with master separately raising
4200→4300→4320 for its own receipt-hardening work over the same period — both lineages are folded
in here and both are recorded in `packages/core/tests/harden/anchoring/anchor-additive.test.ts`
assertion 6, which holds the full raise history and rationale. The assertion there is the
AUTHORITY and this line MUST be resynced whenever it moves; the number living in TWO places is
why. Raising it again should prompt "what was added?"), and the differential suites assert
that core and verify produce identical verdicts *and identical error strings* on clean,
tail-truncated, segment-deleted, rotated, `toJSON`-bearing, and hand-tampered vaults.

**Why this is CVE-class.** If verify accepts what core would reject, the standalone auditor tool
blesses a tampered vault — a silent authenticity bypass on the one artifact the whole trust story
rests on. If verify rejects what core accepts, false alarms destroy the signal and break operator
CI pipelines on good data.

---

## Conventions

### TypeScript

ESM-only, strict, TypeScript 5.9. `tsconfig.base.json` sets exactly:

```
target ES2022 | module NodeNext | moduleResolution NodeNext
strict | noUncheckedIndexedAccess | exactOptionalPropertyTypes | isolatedModules
declaration | declarationMap | sourceMap | esModuleInterop | skipLibCheck
forceConsistentCasingInFileNames | resolveJsonModule
```

- **`.js` extensions on every relative import.** `NodeNext` requires it.
- **No `require()`.** Every package is `"type": "module"`.
- Under `exactOptionalPropertyTypes`, an optional field declared without `| undefined` breaks
  assignability across package boundaries — and local incremental build state masks it. Verify
  against a clean `npm ci` before concluding it compiles.
- `core`, `verify`, `ui`, and `monte-cristo` are `composite: true`. `server`, `acs-adapter`, and
  `ui` all reference `core`; `ui` also references `verify`. **Project references forbid
  `--noEmit`**: `npx tsc -b --noEmit` fails with `TS6310: Referenced project ... may not disable
  emit`. Use `npm run typecheck`.
- Not enabled (deliberately, or at least currently): `noImplicitOverride`, `noUnusedLocals`,
  `noUnusedParameters`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`,
  `verbatimModuleSyntax`. Unused code is surfaced by Biome as a warning instead.

**A public API is dead unless its argument types are reachable from a declared export.**
`packages/core` exposes exactly `.`, `./headless`, and `./pricing`. Anything a consumer needs in
order to *construct* an exported function's arguments must itself be exported from one of them.
*Prevents:* the budget write API once shipped fully exported while `TrustTBClient` — its required
first argument — was exported from no entry point, so consumers could import the functions but could
not name or construct the argument.

### Formatting and linting — Biome 2

`biome.json` configures only two formatter options: `indentStyle: "tab"` and `lineWidth: 100`.
Everything else is Biome 2.5 defaults. Linter preset is `recommended`; assist (import sorting) is on
by default, so `biome check` also sorts imports.

The repo currently carries 39 pre-existing warnings: 22 unused imports, 9 unused suppressions, 7
unused variables, 1 unused function parameter. **CI fails on errors only** — warnings do not fail
the build. Do not bulk-"fix" unrelated warnings in a feature PR. This is the one place that count
lives; the rest of this file refers back here.

### Tests — Vitest 4

- `globals: false`. **Import `describe` / `it` / `expect` / `vi` explicitly from `"vitest"`** in
  every test file.
- Test files live at `packages/<pkg>/tests/**/*.test.ts` — mirroring the `src/` subdirectory layout
  (`tests/ledger/`, `tests/audit/`, `tests/policy/`, …). `tests/harden/` holds the security and
  parity regression suites; `tests/e2e/` and `tests/integration/` hold the wider ones.
- **Mock `tigerbeetle-node` at module level**, before imports resolve:
  ```ts
  vi.mock("tigerbeetle-node", () => ({ /* createClient, AccountFlags, TransferFlags, … */ }));
  ```
- Type-surface guards are `*.test-d.ts` under `packages/core/tests/` and are compiled by a
  **separate** tsconfig (`packages/core/tsconfig.type-tests.json`). A bare `tsc -b` never compiles
  them. They are deliberately excluded from the vitest `include` glob.
- Coverage thresholds are a **hard CI gate**: lines 92, branches 84, functions 90, **statements 92**.
  The `statements` threshold is asserted in CI only — `vitest.config.ts` carries the other three —
  so a local `--coverage` run can pass while CI fails. Headroom on statements is thin.
- Coverage excludes `packages/*/src/cli/**`, `packages/verify/src/cli.ts`,
  `packages/ui/src/app/**`, and `packages/ui/src/server/main.ts`.
- Vitest aliases `usertrust`, `usertrust/headless`, and `usertrust-verify` to **source**, not
  `dist`, because `dist/` may not exist in CI.

### Source headers

New files under `packages/*/src` open with:

```ts
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.
```

In the four executable entry points that begin with `#!/usr/bin/env node`, the shebang stays on line
1 and the header follows on lines 2-3. Check the first three lines, not the first one, before
concluding a file is missing its header.

This is convention, not machine-enforced. Every TypeScript and JavaScript source under
`packages/*/src` (`.ts .tsx .mts .js .mjs`) opens with both lines, never one alone; the last gap,
`packages/acs-adapter/src/`, was closed when those files were next touched. Other assets there
(HTML, CSS) take no `//` header: it is not a comment in CSS, and it would sit before an HTML
doctype. Keep it that way: a new source file opens with the header.

### Comment style

The house style is to explain the constraint and the failure it prevents — not what the code does.
Where a line is load-bearing, say why, and name the concrete thing that broke. Most of the
invariants above survive only because someone wrote them down next to the code.

---

## Commands

```bash
npm ci                 # install (CI uses npm; the repo is npm-lockfile-based)

npm run typecheck      # tsc -b && tsc -p packages/core/tsconfig.type-tests.json
npm run lint           # biome check .
npm run lint:fix       # biome check --write .
npm test               # vitest run
npm run test:watch     # vitest

npx vitest run --coverage
npx vitest run packages/core/tests/audit/chain.test.ts   # single file
```

`npm run typecheck` is the real command. `npx tsc -b --noEmit` **fails** (TS6310) and a bare
`npx tsc -b` silently skips the `.test-d.ts` type-surface guards.

**`npm test` is load-sensitive locally.** Vitest saturates every core, and parts of the vault and
CLI suites are CPU-bound on scrypt at `N = 2^17` against the 5s default timeout — `secret.test.ts`'s
`rotate + get` runs ~1.3s idle and ~2.8s under moderate contention on an 8-core machine, so a busy
one can push it past 5s. A timeout that passes when you re-run the file alone is that, not a
regression: re-run it in isolation, or `npx vitest run --retry=3`. Do not "fix" it by raising the
timeout in the test — the number is not the problem. CI's test jobs run on 16-vCPU runners for pushes and for pull requests from this repository, and
rarely see this; the release workflow's build legs run on GitHub's standard `ubuntu-latest` runners and
can, so it is not only a local problem. The one documented
exception is the explicit 30 s budget on the "within four doubles of a six-place decimal" test in
`packages/core/tests/ledger/exact.test.ts`: it timed out on the release rebuild leg twice, at 5.1 s
and 5.3 s, against 1.4 to 2.7 s in CI. Any other load-sensitive timeout is a re-run, not a longer one.

There is no root `build` script; each package builds itself (`npm run build -w usertrust`, etc.).

**CI** (`.github/workflows/ci.yml`) runs nine jobs on Node 22, on every push to `master`, every push to a
`candidate/**` branch and every **non-draft** PR: `agent-config` (the agent-config check, described below), `lint`, `typecheck`,
`test` (coverage, with the thresholds above), `scan-linear` (the detectors' linearity timings in
`packages/core/tests/harden/scan-linear.test.ts`, run alone and without coverage; `test` excludes
that file), `openclaw-contract` (the host contract, described below), `tb-integration` (a real
single-node TigerBeetle cluster, sha256-pinned binary), and `site-build` (the site's own install,
tests and production build), then `tested-tree`, which needs the other eight and, only when all of them
passed, stamps the run with one annotation, `tested-tree <the commit it tested>`
(`scripts/tested-tree-verdict.mjs`). A `candidate/**` branch holds a merge commit of master and a pull
request (or a stack of them) that a merge tool tests before merging, so the tree that lands is a tree
whose run passed; it is graded like that pull request's merge commit. A pull request's superseded run is
cancelled; a push run never is. There is **no path filter**: every non-draft PR runs all nine
regardless of what changed. A draft PR runs `agent-config` alone.

The TigerBeetle server version in CI is pinned to match `tigerbeetle-node` in `packages/core` and
must be bumped in lockstep — **never `latest`**. The client must never be newer than the server. The
downloaded release zip is `sha256sum -c`'d before execution; recompute the hash when the version
moves.

---

## Commits and pull requests

**Every commit must be signed off (DCO).**

```bash
git commit -s -m "feat(ledger): ..."
git commit --amend -s          # fix a commit that is missing it
```

The `dco` workflow checks **every commit on the PR** against
`Signed-off-by: .+ <.+>` — a single missing line fails the branch and requires a history rewrite.
See `CONTRIBUTING.md`.

**Conventional commits:** `type(scope): lowercase subject`. Types in use, by frequency: `feat`,
`fix`, `release`, `chore`, `ci`, `test`, `docs`, `refactor`, `deps` — the last two have one commit
each. Scopes are area names (`site`, `core`, `ci`, `cli`, `verify`, `ui`, `audit`, `budget`,
`ledger`, `anchor`, `release`, `repo`, …). Not machine-enforced beyond the Dependabot prefixes.

Commit bodies are long-form and explanatory: state *why*, name the concrete failure mode, and record
deliberate deviations from the plan. This is the house style, not an accident — it is where most of
this document's content came from.

**Branching:** single-branch flow. `master` is the only long-lived branch. Branch from
`origin/master`, open a PR against `master`, squash-merge. Stage specific files (`git add <path>`);
avoid `git add -A` / `git add .`.

All changes require review (`.github/CODEOWNERS`).

**Agent config is refused (the `agent-config` check).** Agent config is what a coding agent
runs, or obeys, when it opens a checkout: Claude Code's `.claude/`, an `.mcp.json`, and the Grok
and Codex CLIs' `.grok/` and `.codex/`, at any depth, matched as a case-insensitive filesystem
opens them.
- No change may add, edit or remove agent config that `.github/agent-config-allowlist.json` does
  not name. Here the allowlist is empty. An exact entry may pin its file's `sha256`, for that path
  as it is written; a file in the tree under another spelling of a pinned path fails.
  A pin is checked when a change touches its path. A pin that does not hold on the base is noticed at the next edit of that path, which it refuses; it never admits anything.
  Validating every pin on every run is a follow-up: usertrust#275.
- Every path a change adds, anywhere in the repository, must be one name to every filesystem. Each
  segment holds only `A-Z a-z 0-9 . _ - [ ]`, unless the allowlist's `nonportable` list names the
  path by its exact bytes. And no name it makes, a file's or a directory's, may fold to another
  name in the change's tree (macOS opens `Readme.md` as `README.md`, and `.mcp.jſon` as
  `.mcp.json`). The set is closed because the aliases are not: every Unicode way to spell one name
  twice, and Windows' streams (`:`) and short names (`~`), need a character outside it.
- Agent config is checked out as it is stored: no `working-tree-encoding`, `filter` or `ident`
  attribute may apply to it, as git matches its patterns with case or without, and an attributes
  file is spelled `.gitattributes`, and is a regular file (git before 2.32 reads a symlinked one
  through its link, and git reads no rules from a submodule). No attributes file may give one of
  them the literal value `unset` or `unspecified`, which `check-attr` prints as no value, or hold
  a NUL byte, where git stops reading it. And no such attribute may apply to an attributes file,
  at any depth: checkout writes each as it is stored, so git reads at checkout the rules the
  check read.
- A submodule is another repository, and its own tree can hold agent config: one a change adds,
  or moves to another commit, must be named by the allowlist, wherever it is.
- A committed Claude Code settings file may hold only `$schema`, and `permissions.deny` /
  `permissions.ask`. Any other key fails, including one this guard has never heard of.
- The guard (`scripts/agent-config-guard.mjs`) and the allowlist are read from the BASE
  (`.github/agent-config.sh`), so a change cannot allowlist itself. A widening merges on its own,
  before the change that needs it.
- What is checked is what lands: a pull request as the merge commit GitHub tests (`github.sha`),
  against its first parent; a push, tip to tip.
- The launcher counts the guard's exit 0 only beside its own `agent-config: OK (...)` line, its
  last word: a guard that exits 0 without checking fails.
- Only the checkout runs before the guard: no setup step (a package manager's cache, whose path
  a change's `.npmrc` sets, could restore files into the checkout), the runner's own node, and
  the launcher read from the graded commit's object, never from the working tree.
- Its tests: `node --test scripts/agent-config-guard.test.mjs`.

---

## What NOT to flag in code review

These look like defects and are not. Flagging them wastes review cycles.

| Pattern | Why it is correct |
|---|---|
| **Duplicated logic between `packages/core` and `packages/verify`** | Deliberate and mechanically enforced. `usertrust-verify` must be an independent, zero-dependency reimplementation; sharing code would void the verification guarantee. Do not propose extracting a shared module. |
| **The two-phase PENDING → POST/VOID lifecycle as "unnecessary complexity"** | It is the product. A hold that is neither posted nor voided is an accounting hole; the ledger is what enforces the budget, atomically. |
| **`finalizeOnce` and the "redundant" idempotence checks around it** | Six stream consumption modes plus abort/error/end can all reach a terminal path. The gate is what makes exactly one of them win. |
| **The Board of Directors being heuristic pattern-matching rather than LLM-backed** | Intentional. `board/` makes **no** model calls. Do not "improve" it by adding one. |
| **TigerBeetle status handling that treats `exists` as success** | Correct — see the invariant above. Changing it to throw reports a failed settlement for money that already moved. |
| **`allocateBudget` comparing `createCostCenterWallet`'s id against `resolveAccounts`' derived id** | Not "comparing a function to itself". Both sides call `deriveCostCenterAccountId`, so the throw is unreachable in this repo *by design*; it is the assertion that keeps them on one static, and it fires against a substituted or subclassed `tb`. Deleting it lets allocation fund an account reclaim and status never read. |
| **`biome-ignore lint/suspicious/noControlCharactersInRegex`** | The control-character strip is a terminal-injection defense; the regex must match control characters. |
| **Asserting `undefined` for policy-context fields "that could just be omitted"** | Explicit `undefined` after the spread is what stops a request body from supplying the value. Omitting the assertion reintroduces the shadow. |
| **The settle-vs-void asymmetry on streams** | Enumerated above. Each branch is a separate, deliberate decision. |
| **`ledger/engine.ts` appearing unused** | Accurate observation, not a bug to fix silently — see Known drift. |
| **The pre-existing Biome warnings** | Counted and characterised under *Formatting and linting* above. CI fails on errors only. |
| **The "redundant" nested `try { try { … } finally { release() } } catch { … }` at each denial boundary** | The nesting IS the design. A `catch` on the same `try` as the `finally` runs BEFORE it — i.e. with the budget mutex still held across the append's fsync. Flattening it reintroduces exactly the stall the boundary exists to avoid. |
| **`audit.failClosed` not escalating a failed DENIAL append** | Deliberate, and documented in the invariant above. The call is already refused and no money moved; escalating would replace a typed denial with an `AuditDegradedError` and hide the reason. |

Automated review tools do not have this context by default. Treat their findings on the rows above
as noise unless they identify a *specific* concrete failure.

---

## Known drift and hazards

Real, verified, and worth knowing before you touch the surrounding code.

- **`ledger/engine.ts` has no production importer.** Only `packages/core/tests/` imports it. Its
  `TrustEngine` **class** collides by name with the `TrustEngine` **interface** in `govern.ts`,
  which is what the runtime actually uses. The live engine is built by a `createTBEngine` factory
  that is **duplicated** between `govern.ts` and `headless.ts` — change both in lockstep.
  `createLedgerEngine`, promised in comments in both files, does not exist anywhere in the repo.
  That lockstep is now mechanically pinned: `tests/harden/engine-factory-parity.test.ts` extracts
  `createTBEngine`, `isTBInsufficientBalance` and `isTBDebitAccountNotFound` from both files, strips
  comments and blank lines (the two copies carry deliberately different prose), and requires the
  code to be identical. Fix a failure there by copying the edit across, never by relaxing the test.
- **`packages/core/bin/govern.ts` is dead code** — outside `include: ["src"]` and outside
  `files: ["dist"]`. The live CLI is `src/cli/main.ts`.
- **Remote-governance ("proxy") mode is removed.** `connectProxy()` always throws and `TrustOpts.proxy`
  throws at construction. The `ProxyConnection` interface survives only so dead branches typecheck.
- **Anchoring is not self-driving.** There is no `anchoring` key in `TrustConfigSchema`, and neither
  `trust()` nor `createGovernor()` starts an emitter. Anchoring is a CLI/cron surface
  (`usertrust anchor init|now|status|export|export-bundle|doctor|rotate|resume`).
- **`headless.ts` is a thinner governor than `trust()`** — no injection detection, no
  redact-on-egress, no `failClosed` enforcement. It also meters differently in shape: `settle()`
  calls `resolveRates` a second time — from the authorize-captured model and endpoint — instead of
  carrying the authorize-time resolution the way `trust()` does. Same inputs, so the same answer
  today; but the guarantee rests on `resolveRates` staying a pure function of
  `(model, endpointClass, config)`, whereas on the `trust()` path it rests on nothing at all.
- **The `core/src/budget/` primitives now have a consumer, but only for ATTRIBUTED traffic.** A
  governed call made inside a `withCostCenter(cc, fn)` scope places its PENDING hold against the
  very wallet `allocateBudget` funds, so `getBudgetStatus` and `budgetContext` report that cost
  center's real `spent`, and a policy tier keyed on `budgetFractionRemaining` trips on real burn —
  the gap this bullet used to record is closed for that traffic. A call made outside every scope
  still spends from the per-session funded holding wallet, unchanged and deliberately so, which
  means an agent that never opens a scope still reads as `spent: 0` while it burns the session
  budget. That residue is an INSTRUMENTATION gap, not an enforcement one: the session wallet's own
  `debits_must_not_exceed_credits` bounds that spend either way.
- **`packages/openclaw/src` is still not typechecked by CI.** The package is absent from the root
  `tsconfig.json` references and is not `composite`, so `tsc -b` does not cover it. What *is*
  covered: `npm run typecheck` now also runs `tsc -p packages/openclaw/tsconfig.type-tests.json`,
  which compiles the host-contract type assertions and, through them, `src/types.ts`. Errors
  anywhere else under `src/` still surface only at release time (`cd packages/openclaw && npx tsc`).
- **The openclaw host contract is split across two CI jobs, because openclaw is not installed.**
  `openclaw` is an OPTIONAL PEER of `packages/openclaw`, never a devDependency, and `npm ci` does
  not install optional peers — so no ordinary job has it on disk. The pi-ai half of the contract
  (`tests/contract.test-d.ts`) compiles in `typecheck` on every push. The openclaw half
  (`tests/contract-openclaw.test-d.ts` + the `contract.test.ts` host smoke) runs only in the
  required `openclaw-contract` job, which installs the pinned version out-of-tree and sets
  `USERTRUST_OPENCLAW_CONTRACT=1` — the flag that turns an absent or mismatched openclaw from a
  loud skip into a hard failure. **The pin lives in exactly one file,
  `packages/openclaw/openclaw-contract.env`; never inline the version anywhere else.** The split is
  two tsconfigs rather than one conditional include because `tsc` cannot skip a file whose import
  does not resolve.
- **`site/` IS built by CI now — in its own job, off its own lockfile.** `site-build` checks out,
  runs `npm ci` / `npm test` / `npm run build` with `working-directory: site`, and caches on
  `site/package-lock.json`. That last step is `npm run build`, never a bare `next build`, because
  only the npm script fires the `prebuild` check-facts gate — the same command Vercel runs. The job
  needs no TigerBeetle and no secrets: every evidence fixture under `site/app/evidence/` is
  committed, so the build is public-safe under the workflow-level `contents: read`.
  The install is separate on purpose: `site/` is **not** a workspace and carries its own
  `package-lock.json`, so a root `npm ci` leaves `site/node_modules` empty and no other job in the
  pipeline can compile it. Note the site's `tsconfig.json` is standalone and has neither
  `noUncheckedIndexedAccess` nor `exactOptionalPropertyTypes`, and `site-build` runs `next build`'s
  own typecheck rather than the root `typecheck` job's stricter one.
  This job exists because of a real production break: a Dependabot PR raised `fumadocs-mdx` to a
  version whose peer range demands a **major** bump of `fumadocs-core`, passed every CI job there
  was at the time, merged, and broke the deploy — the failure surfaced at `vercel --prod`, after the
  release had shipped. A green CI run is now evidence that the site builds; it was not before.
- **`packages/claude-code-plugin` is typechecked by nothing** (no tsconfig, no `src/`).
- **`package-lock.json` lags the package versions.** The release workflow commits only
  `packages/*/package.json`, so the lockfile records the previous version numbers. Harmless in
  practice; do not "fix" it by hand mid-PR.
- **`packageManager` is npm — keep it npm.** The *name* is what matters: Dependabot selects its
  updater from this field, and while it declared pnpm (with no root `pnpm-lock.yaml`) it produced
  manifest-only bumps whose stale `package-lock.json` failed `npm ci` in every CI job (#60, #69).
  The pinned version+hash is regenerated with `corepack use npm@<version>` — bump it freely, just
  never change the name back. `dependabot.yml` also ignores TypeScript semver-majors — a TS major
  is a deliberate compiler migration, never a weekly bump. That ignore is updater-wide (evaluated
  before grouping) for version updates. It does not mute a security-update PR, even for a fix that
  ships only in an ignored major: a security-update job applies only an ignore's explicit
  `versions` (dependabot-core, `IgnoreCondition#ignored_versions`).
- **Vercel builds `site/` with npm.** `site/` carries exactly one lockfile — `package-lock.json` —
  so Vercel's lockfile detection falls through to npm, and production installs the same tree the
  pre-merge gate above tests. The preview that made the flip logged `Skipping build cache since
  Package Manager changed from "pnpm" to "npm"` → `Running "npm run build"`; the production build
  before it logged `Detected pnpm-lock.yaml` → `Running "pnpm run build"`. That history is why the
  alert backlog looks the way it does: until 2026-08 `site/` carried both lockfiles and production
  installed from the pnpm one the gate never tested — `autoInstallPeers: true` let unmet peers pass
  silently there that the npm tree hard-fails on, and the dependency graph read the pnpm file as
  authoritative, attributing 29 of the repo's 40 open Dependabot alerts to a tree nothing shipped.
  Two differences from the gate survive the flip: Vercel installs with `npm install`, not `npm ci`,
  so a lockfile that has drifted from `package.json` is repaired in production where the gate
  hard-fails on it; and the linux builder resolves a few more platform-specific optional deps than a
  macOS `npm ci` (290 packages vs 285). Note also that the Vercel project's Root Directory is
  `site`, so a CLI deploy runs from the **repo root** — `vercel deploy` from inside `site/` fails
  looking for `site/site`.
- **`biome.json` has a `**/scripts/**` lint override for a directory that no longer exists.** Nine
  of the pre-existing warnings are `suppressions/unused` — inline `biome-ignore` comments for rules
  the config already disables. Three sit in two `site/app/components/` files (`before-after.tsx`
  twice, `governance-receipt.tsx` once); the other six are in tests, under `packages/core/tests/`
  and `packages/claude-code-plugin/tests/`. It is not a `site/`-only artifact.
