# Developer Guide

> **📌 Keep docs in sync.** Whenever you change code, behavior, files, or
> dependencies, update the relevant Markdown in the same change:
> this file (`DEVELOPMENT.md`), `README.md` (user-facing usage), and
> `CLAUDE.md` (assistant rules). A PR/commit that changes behavior without
> updating docs is incomplete.

This document explains how the project is put together so you can extend it
quickly. For *usage*, see [README.md](README.md).

## What this project does

Searches live flight prices with **no API cost** by scraping **Google Flights**
(the aggregator across airlines + OTAs like Trip.com/Agoda). Pure Node.js +
TypeScript, run directly with `tsx` (no build step needed for normal use).

## Tech stack

| Concern | Choice | Why |
|---|---|---|
| Language | TypeScript (ESM, `"type": "module"`) | Native Node, strict types |
| Runner | [`tsx`](https://www.npmjs.com/package/tsx) | Run `.ts` directly, no compile step |
| Data source | [`google-flights-scraper`](https://www.npmjs.com/package/google-flights-scraper) | Native (undici+zod), maintained, rich structured output |
| Time math | [`luxon`](https://moment.github.io/luxon/) | Timezone-aware DateTime |
| Airport TZ | `src/airports.json` (offline) | IATA→IANA timezone, no network |

`protobufjs` and `cheerio` are listed in `package.json` from an earlier
hand-rolled approach but are **not currently imported** by the code. Safe to
remove if you want to slim dependencies (verify with a grep first).

## File map & data flow

```
CLI args / --config
        │
        ├──────────────┐
        ▼              ▼
  src/cli.ts     src/track.ts ─── interval loop; appends cheapest/top-N to CSV
   (one-shot,     (recurring,
    table/JSON)    CSV history)
        │              │
        └──────┬───────┘  both parse options, then call ↓
               ▼
  src/search.ts ───────────── runSearch(): resolve airports, fetch, filter, sort
        │  shared pipeline +   (also owns Options, loadConfig, buildQuery)
        │  StructuredQueryInput
        ▼
  src/googleFlights.ts ────── fetches Google Flights HTML, extracts ds:1
        │  returns FlightsSearchResult     payload, parses it (CAPTCHA-safe)
        ▼
  src/filters.ts ──────────── converts times to BKK, applies all filters, sorts
        │  uses
        ▼
  src/airports.ts ─────────── IATA→timezone/city lookup + city→IATA resolution

  src/notify.ts ───────────── (track.ts only) free mobile price-drop alerts:
                              ntfy / Discord push via fetch + persisted de-dup
        │  reads
        ▼
  src/airports.json ───────── offline 7,800+ airport dataset
```

### `src/search.ts`
Shared search core used by **both** entry points. Owns:
- The `Options` interface, `loadConfig()` (kebab/camelCase JSON config), and
  `buildQuery()` (→ `StructuredQueryInput`).
- `runSearch(opts)`: resolve from/to via `resolveAirport`, call
  `searchGoogleFlights`, then `applyFilters` + `sortFlights`. Returns a
  `SearchOutcome` (resolved codes, query, filtered+sorted flights — **not yet
  truncated**, so callers apply their own `--limit`/`--top` — plus `totalFound`,
  `metadata`, `bookingUrl`). It **throws** on network/CAPTCHA/parse errors so the
  caller decides: `cli.ts` aborts, `track.ts` logs and waits for the next run.

### `src/cli.ts`
One-shot entry point. Responsibilities:
- Parse flags with Node's built-in `util.parseArgs` (no arg-parsing dep).
- Optionally load a JSON `--config` file; **CLI flags override config values**.
- Call `runSearch()`, slice to `--limit`.
- Render a fixed-width table or `--json`, plus the Google Flights booking URL
  (via the library's `buildSearchUrl`) where per-seller prices can be compared.

### `src/track.ts`
Recurring entry point — interval price tracking to CSV history. Responsibilities:
- Same flag/`--config` parsing as `cli.ts` (it reuses `Options`/`loadConfig`),
  plus tracker-only flags: `--out`, `--interval` (`90s`/`30m`/`6h`/bare=minutes,
  parsed by `parseDuration`), `--top`, `--max-runs`, `--once`.
- Loop: `runOnce()` calls `runSearch()` and `appendFileSync`s one CSV row per
  matching flight. By default (`--top 0`) it logs **every** flight that passed
  the filters; `--top N` keeps only the N cheapest. The header row is written
  only when the file doesn't yet exist. Then `sleep(intervalMs)` and repeat,
  until `--max-runs` or interrupt; `--once` runs exactly once (for external cron).
- A search failure in one iteration is caught and logged (timestamped); the loop
  continues to the next interval rather than crashing.
- CSV fields are escaped RFC-4180-style (`csvField`): values containing `,`,
  `"`, or newlines are quoted with `""` doubling. Timestamps are BKK local.
- **Mobile alerts** (opt-in): after logging, `maybeAlert()` checks the cheapest
  fare against the configured threshold via `shouldAlert()` and, if warranted,
  dispatches through `src/notify.ts`. Alert config comes from an `alert` block in
  `--config` (`loadAlertConfig`) and/or `--alert-*` flags (flags override). A
  failed send is logged but never aborts the loop.

### `src/notify.ts`
Tracker-only free mobile price-drop alerts. No new dependencies — uses the
built-in `fetch`.
- **Channels:** `"ntfy"` (`POST https://ntfy.sh/<topic>`; no account/secret — the
  topic is the only addressing) and `"discord"` (`POST` a rich embed to a channel
  webhook; the URL is a **secret**, read from `$DISCORD_WEBHOOK_URL` in
  preference to config). HTTP headers are latin1-only, so the ntfy `Title` header
  is ASCII-stripped — emoji come back via the `Tags` header; the UTF-8 body keeps
  its emoji.
- **De-dup / re-arm** (`shouldAlert`): alerts fire on the first drop below the
  threshold and again only on a **new low**; once the fare reaches/exceeds the
  threshold the state re-arms. State is persisted to `<out>.alert.json` next to
  the CSV, so de-dup survives separate `--once` cron invocations.
- **To add a channel:** add it to `AlertChannel`, branch in `sendAlert()`, and
  extend the `channel` validation in `loadAlertConfig()` (notify.ts) and the
  `--alert-*` resolution in `track.ts`.

### `src/googleFlights.ts`
Wraps the scraper library and **works around three of its problems**:
1. **CAPTCHA false-positive** — the library's `fetchFlights()` rejects any page
   containing the substring `"recaptcha"`, but legitimate Google Flights pages
   embed reCAPTCHA Enterprise scripts. We instead call `fetchFlightsHtml()`
   (which skips that check), extract the `ds:1` bootstrap JSON ourselves, and
   feed it to the library's exported `parseFlightsPayload()`. We only raise
   `CaptchaBlockedError` on *strong* markers (`"/sorry/index"`, "unusual
   traffic").
2. **RPC transport is unusable here** — `transport: "rpc"` returns an empty
   ~326-byte body (needs a Google session/cookies). We force `transport: "html"`.
3. **Non-deterministic "thin" pages** — for the *same* query Google
   intermittently serves either a **rich** page (both the best-flights and
   other-flights sections, i.e. the full result set) or a **thin** page (a
   single, smaller, differently-curated section). The thin variant silently
   drops cheap carriers — e.g. nonstop China Eastern on BKK–PVG vanishes, leaving
   only THAI — and the two variants are partly *complementary*. A single fetch is
   therefore a coin flip. Two empirical facts shaped the fix:
   - **Thin pages cluster in time.** They come in short bursts, so back-to-back
     fetches tend to land in the same burst. `searchGoogleFlights` therefore
     **spaces attempts** by `completionDelayMs` (default 700ms) to cross the
     burst boundary. (`maxStops` in the query does *not* control this — both
     `maxStops:0` and unrestricted queries go thin together.)
   - **The booking token rotates on every response.** So cross-attempt dedup
     keys on the **segment signature** (flight number + departure instant per
     segment), NOT `bookingToken` — keying on the token never merged and logged
     the same flight N× with an inflated "found" count.

   `searchGoogleFlights` fetches up to `completionAttempts` times (default
   **5**), **breaks early as soon as a rich page arrives** (detected when parsing
   *with* the secondary section yields more flights than *without* it), and
   returns the **deduped union** across attempts (keeping the cheapest price per
   itinerary). If every attempt was thin it `console.warn`s on stderr (won't
   corrupt `--json` stdout). Pass `completionAttempts: 1` to restore single-fetch
   behavior. A real `CaptchaBlockedError` aborts the loop immediately (retrying
   won't help).

### `src/filters.ts`
- `enrich()` converts each flight's first-segment departure and last-segment
  arrival into **Asia/Bangkok** `DateTime`s using each airport's own timezone
  (foreign arrivals are converted correctly).
- `stopsOf()` returns `segments.length - 1`. **Do not trust the library's
  `flight.stopCount`** — it reports `0` for some connecting itineraries. All
  stop filtering and display uses `stopsOf()`.
- `applyFilters()` applies airlines (case-insensitive substring), price range,
  max stops, and BKK-time departure/arrival windows. Time windows support
  overnight wrap (`from` > `to`).
- `sortFlights()` sorts by `price | duration | departure | arrival`.

### `src/airports.ts`
- `timezoneOf(code)`, `airportInfo(code)`.
- `resolveAirport(input)` accepts a 3-letter IATA code or a city name. A city
  with multiple airports (e.g. "Bangkok" → BKK/DMK) throws with candidates so
  the user disambiguates.

### `src/airports.json`
Offline IATA → `{ tz, city, name, country }`. Generated from the Python
[`airportsdata`](https://pypi.org/project/airportsdata/) package. To regenerate:

```bash
python3 -m pip install airportsdata
python3 - <<'PY'
import airportsdata, json
ap = airportsdata.load("IATA")
out = {c: {"tz": d["tz"], "city": d["city"], "name": d["name"], "country": d["country"]}
       for c, d in ap.items() if c and d.get("tz")}
json.dump(out, open("src/airports.json", "w"), ensure_ascii=False, separators=(",", ":"))
print(len(out), "airports")
PY
```
(Python is only used offline to build this JSON; it is **not** a runtime dependency.)

## Running & checking

```bash
npm install
npm run search -- --config ./examples/bkk-pvg.json   # one-shot search
npm run search -- --help                              # all search options
npm run track  -- --config ./examples/bkk-pvg.json --once   # one tracker run → CSV
npm run track  -- --help                              # all tracker options
npm run typecheck                                     # tsc --noEmit
```

## Known limitations

- **Per-OTA prices** (exact Trip.com vs Agoda numbers) are not in the result
  list — only Google's cheapest published fare per flight + the booking URL.
  Getting them would require following each flight's `bookingToken` to Google's
  booking page (a second request) or scraping each OTA (heavy anti-bot).
- **Round-trip** queries return fewer rows (Google's "best" section); one-way
  returns more.
- **Markup drift** — if Google changes the `ds:1` shape, parsing breaks. The
  failure surfaces as a `ParseFlightsError` from the library.

## Common extension points

- **Per-seller prices:** follow `flight.bookingToken` to Google's booking page.
- **Watch / price history:** ✅ implemented in `src/track.ts` (interval loop +
  CSV append). To change what's logged, edit `CSV_HEADER` and `rowFor()` together.
- **Price-drop alerts:** ✅ implemented in `src/notify.ts` (ntfy/Discord push,
  opt-in via `alert` config block or `--alert-*` flags). Add a channel by
  extending `AlertChannel` + `sendAlert()` (see notify.ts section above).
- **More output formats (Slack, SQLite, …):** for one-shot output add a renderer
  in `cli.ts` alongside the table/JSON branches; for recurring output add a sink
  in `track.ts` alongside the CSV writer. Both share `runSearch()` from
  `search.ts`, so a new format only needs to consume a `SearchOutcome`.
- **New filter:** add the field to `FlightFilters` in `filters.ts`, enforce it
  in `applyFilters`, then wire the flag/config key in **both** `cli.ts` and
  `track.ts` (they parse flags independently).
  **Remember to document it in `README.md` and here.**
