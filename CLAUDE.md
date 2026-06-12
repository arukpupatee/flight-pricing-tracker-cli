# CLAUDE.md

Guidance for AI assistants (and humans) working in this repo.

## ⚠️ Always keep documentation in sync with code

**Whenever you change anything — code, behavior, CLI flags, files, or
dependencies — update the docs in the SAME change:**

- `README.md` — user-facing usage, flags, examples.
- `DEVELOPMENT.md` — architecture, data flow, gotchas, extension points.
- `CLAUDE.md` (this file) — assistant rules / project conventions.

A change that alters behavior without a matching doc update is **incomplete**.
When adding a filter or flag, update the filter table in both `README.md` and
`DEVELOPMENT.md`.

## What this project is

A zero-API-cost flight price search CLI. It scrapes **Google Flights** (the
aggregator across airlines + OTAs like Trip.com/Agoda). Native Node.js +
TypeScript, run via `tsx`. Two entry points: `src/cli.ts` (one-shot search,
`npm run search`) and `src/track.ts` (interval tracking → CSV history,
`npm run track`). Both share the search pipeline in `src/search.ts`. Full
architecture: see [DEVELOPMENT.md](DEVELOPMENT.md).

## Conventions & gotchas (don't relearn these the hard way)

- **Times are Asia/Bangkok.** All departure/arrival filtering and display is in
  BKK time; foreign-airport arrivals are converted via `src/airports.json`.
- **Stop count:** use `stopsOf(flight)` (= `segments.length - 1`). The library's
  `flight.stopCount` is unreliable (reports 0 for some connections).
- **Google serves "thin" vs "rich" pages non-deterministically.** The same query
  randomly returns either the full result set (both page sections) or a smaller
  curated one that drops cheap carriers (e.g. nonstop China Eastern → only THAI
  survives). `searchGoogleFlights` defends against this: it fetches up to
  `completionAttempts` times (default 5), **spaced by `completionDelayMs`**
  because thin pages cluster in time, stops once a rich page arrives, and returns
  the deduped union (cheapest price per itinerary). Two gotchas: (a) **dedup on
  the segment signature, NOT `bookingToken`** — the token rotates every response,
  so token-keyed dedup logs the same flight N× and inflates the "found" count;
  (b) don't collapse it back to a single fetch — that reintroduces the
  intermittent missing-airline bug. Details in DEVELOPMENT.md → `src/googleFlights.ts`.
- **CAPTCHA workaround lives in `src/googleFlights.ts`.** Don't switch back to
  the library's `fetchFlights()` — it false-positives on legit pages. Keep using
  `fetchFlightsHtml` + manual `ds:1` extraction + `parseFlightsPayload`.
- **Use `transport: "html"`.** The RPC transport returns an empty body here.
- **`airports.json` is generated**, not hand-edited (regen steps in
  DEVELOPMENT.md). Python is build-time only, never a runtime dependency.
- **Shared search core is `src/search.ts`** (`Options`, `loadConfig`,
  `buildQuery`, `runSearch`). Put pipeline changes there, not in an entry point,
  so `cli.ts` and `track.ts` stay in sync. `runSearch` returns flights
  **un-truncated**; each entry point applies its own `--limit`/`--top`.
- **Flags are parsed separately in `cli.ts` and `track.ts`.** A new search flag
  must be wired in **both** (and documented in README + DEVELOPMENT).
- **CSV history (`track.ts`):** keep `CSV_HEADER` and `rowFor()` in lockstep;
  output files (`*.csv`) are git-ignored.
- **Mobile alerts live in `src/notify.ts` and are tracker-only** (not in
  `cli.ts`, which is one-shot). They use the built-in `fetch` — **don't add an
  email/HTTP dependency.** Channels: `ntfy` (no secret) and `discord` (webhook
  URL is a secret → read from `$DISCORD_WEBHOOK_URL`, never commit it). ntfy
  header titles must be ASCII (latin1 headers); keep emoji in `Tags`/body.
  De-dup state is persisted to `<out>.alert.json` (git-ignored, `*.alert.json`).
  A new alert channel needs `AlertChannel` + `sendAlert()` + `loadAlertConfig`
  validation (notify.ts) **and** the `--alert-*` resolution in `track.ts`.

## Checks before finishing

```bash
npm run typecheck          # must pass
npm run search -- --config ./examples/bkk-pvg.json        # search smoke test (needs network)
npm run track  -- --config ./examples/bkk-pvg.json --once # tracker smoke test (needs network)
```
