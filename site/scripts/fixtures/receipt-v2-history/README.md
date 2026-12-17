# receipt.v2 as each release published it

`receipt.v2.schema.json` has had five distinct published byte sequences, the last of them the one v6.0.0 shipped; the file in `public/schemas/` is a sixth once it changes again. Each file here is
that file as the FIRST release carrying those bytes shipped it (`git show <tag>:site/public/schemas/receipt.v2.schema.json`):

| File | First release | What changed from the one before |
|------|---------------|----------------------------------|
| `v3.3.0.schema.json` | v3.3.0 | the first receipt.v2 |
| `v4.1.0.schema.json` | v4.1.0 | optional root `cacheWrite1h` |
| `v5.0.0.schema.json` | v5.0.0 | wording only |
| `v5.0.4.schema.json` | v5.0.4 | wording only |
| `v6.0.0.schema.json` | v6.0.0 | optional root `chargeFormula` |

`receipt-schema.test.mts` replays them: each release's example receipts (its schema's `examples`, cut down to the
required fields, and with `cacheWrite1h` from the release that added it) must be accepted by every later release's
schema and by the current file, and a structural check refuses a newly required, dropped, closed or narrowed property, and a property newly declared on an open object (the receipt root is one) unless the release that declares it is the first to write it. When a release changes `receipt.v2.schema.json`, add its bytes here under its tag; if it declares a new property that an earlier release may already have written, the check refuses it, and a property that release is the first to write is listed in `FIRST_WRITTEN` in the test, with that release's tag.
