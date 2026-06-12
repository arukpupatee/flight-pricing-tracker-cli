# flight-pricing-tracker

Search live flight prices across **all airlines and booking platforms** — with
**zero API cost**. It queries **Google Flights**, which is itself the aggregator:
it pulls real-time fares from airlines *and* online travel agencies (Trip.com,
Agoda, etc.) and shows which seller is cheapest. No API key, no paid plan.

Native **Node.js + TypeScript** (no Python). Built on
[`google-flights-scraper`](https://www.npmjs.com/package/google-flights-scraper).

## How it works (and the honest limitations)

- **What you get for free:** every flight on the route, each airline's headline
  price, full segment/stop/duration info, and a Google Flights URL that opens
  the **"Select where to book"** page listing each seller (airline-direct,
  Trip.com, Agoda, …) with their prices.
- **What no free source gives you:** the exact per-OTA price (e.g. "Agoda =
  X, Trip.com = Y") in the result list. Those live behind each platform's
  anti-bot/login/region walls. The price shown is Google's cheapest published
  fare for that flight; click the booking URL to compare individual sellers.
- Times are returned in **Asia/Bangkok**, including arrivals at foreign airports
  (converted automatically from the airport's local zone using an offline
  7,800-airport timezone dataset — no network).

## Setup

```bash
npm install
```

## Usage

```bash
# Your example scenario, via a config file:
npm run search -- --config ./examples/bkk-pvg.json

# Or with flags:
npm run search -- --from BKK --to PVG --date 2026-09-03 --return 2026-09-08 \
  --direct --airlines "China Eastern,Thai Airways" \
  --dep-from 07:00 --dep-to 11:00 --arr-from 12:00 --arr-to 17:00

# See all options:
npm run search -- --help
```

### Filters

| Filter | Flag | Notes |
|---|---|---|
| From | `--from` | IATA code or city name (`BKK`, `"Shanghai"`) |
| To | `--to` | IATA code or city name |
| Date | `--date` | `YYYY-MM-DD`, outbound |
| Round trip | `--return` | add a return date |
| Direct | `--direct` | nonstop only (or `--max-stops N`) |
| Airlines | `--airlines` | comma list, name match: `"China Eastern,THAI"` |
| Price range | `--min-price` / `--max-price` | in `--currency` |
| Departure time | `--dep-from` / `--dep-to` | `HH:MM`, **Bangkok time** |
| Arrival time | `--arr-from` / `--arr-to` | `HH:MM`, **Bangkok time** |

Extras: `--seat`, `--adults`, `--children`, `--currency`, `--region`,
`--sort price|duration|departure|arrival`, `--limit`, `--json`.

CLI flags override values from `--config`. Config files accept the same options
in camelCase or kebab-case (see [`examples/bkk-pvg.json`](examples/bkk-pvg.json)).

### JSON output

`--json` emits structured data (price, airlines, BKK-localized timestamps,
segments, layovers, carbon, the booking URL) — handy for piping into other
tools or scheduling price checks.

## Interval tracking → CSV history

`npm run track` re-runs the **same search on a schedule** and appends **every
flight matching your filters** (or just the N cheapest, with `--top`) to a **CSV
history file**, so you can watch fares move over time. It accepts every search
flag/`--config` the search CLI does, plus tracker-only options.

```bash
# Poll your saved scenario every 6 hours, append to ./price-history.csv:
npm run track -- --config ./examples/bkk-pvg.json --interval 6h

# Custom file, log the 3 cheapest per run, every 30 minutes, 10 runs then stop:
npm run track -- --config ./examples/bkk-pvg.json \
  --out bkk-pvg.csv --top 3 --interval 30m --max-runs 10

# Single run then exit — ideal for an external cron/launchd schedule:
npm run track -- --config ./examples/bkk-pvg.json --once --out bkk-pvg.csv

# See all options:
npm run track -- --help
```

### Tracker options

| Option | Default | Notes |
|---|---|---|
| `--out <file>` | `./price-history.csv` | CSV file to append to (header written once) |
| `--interval <dur>` | `6h` | Time between runs: `90s`, `30m`, `6h`, or a bare number = minutes. Ignored with `--once` |
| `--top <n>` | `0` (all) | `0` logs **every** flight matching the filters; `N` keeps only the N cheapest per run |
| `--max-runs <n>` | `0` (forever) | Stop after N runs |
| `--once` | — | Run a single search, append, and exit (for cron/launchd) |

The script runs once immediately, then on the interval until interrupted
(Ctrl-C), `--max-runs` is hit, or (with `--once`) after a single run. Network /
CAPTCHA errors on one run are logged and the loop continues to the next interval.

### Price-drop alerts to your phone (free)

Get a **push notification on your phone, at zero cost**, when the cheapest
matching fare drops below a target price. Two channels, both free and using only
the built-in `fetch` (no extra dependencies):

- **ntfy** *(recommended — no account, no secrets)*: install the free
  [ntfy](https://ntfy.sh) app (iOS/Android), pick a topic name (treat it like a
  secret — use a random-ish slug), and *Subscribe* to it. The tracker `POST`s to
  `https://ntfy.sh/<topic>`; tapping the notification opens the booking page.
- **Discord**: in a server you own, create a channel **Webhook**
  (*Server Settings → Integrations → Webhooks → New Webhook → Copy URL*) and
  enable notifications for that channel in the Discord mobile app. The webhook
  URL is a **secret**, so pass it via the `DISCORD_WEBHOOK_URL` env var.

Configure it in your `--config` file under an `alert` block, or with `--alert-*`
flags (flags override config). See
[`examples/bkk-pvg-alert.json`](examples/bkk-pvg-alert.json).

```jsonc
// ntfy (in your config file)
"alert": { "channel": "ntfy", "topic": "bkk-pvg-a8f3x9", "belowPrice": 12000 }

// Discord — URL comes from $DISCORD_WEBHOOK_URL, not the file
"alert": { "channel": "discord", "belowPrice": 12000 }
```

```bash
# Flags-only ntfy alert:
npm run track -- --config ./examples/bkk-pvg.json \
  --alert-below 12000 --alert-channel ntfy --alert-topic bkk-pvg-a8f3x9

# Discord (webhook from env, kept out of the config file):
export DISCORD_WEBHOOK_URL="https://discord.com/api/webhooks/…"
npm run track -- --config ./examples/bkk-pvg-alert.json --alert-channel discord --alert-below 12000
```

| Option | Config key | Notes |
|---|---|---|
| `--alert-below <n>` | `alert.belowPrice` | Notify when the cheapest match is **strictly below** this price (in `--currency`). Required to enable alerts. |
| `--alert-channel` | `alert.channel` | `ntfy` (default) or `discord`. |
| `--alert-topic <s>` | `alert.topic` | ntfy topic you subscribed to. Required for ntfy. |
| `--alert-server <u>` | `alert.server` | ntfy server base URL (default `https://ntfy.sh`). |
| `--alert-webhook <u>` | `alert.webhookUrl` / `$DISCORD_WEBHOOK_URL` | Discord webhook. Required for discord; env var is preferred. |

Alerts fire on the **first drop** below the target and again **only on a new
low**, then **re-arm** once the fare climbs back to/above the target (so a later
drop notifies again). De-dup state is persisted in `<out>.alert.json` so this
holds across separate `--once` cron runs too. A failed send is logged and never
aborts tracking.

**CSV columns:** `timestamp_bkk, from, to, date, return, seat, currency, rank,
price, airlines, stops, duration_min, departure_date, departure_time,
arrival_date, arrival_time, flight_numbers, total_found, booking_url`. Dates are
`yyyy-MM-dd` and times are `HH:mm:ss`, all in Asia/Bangkok. Open it in any
spreadsheet to chart price-over-time. (`*.csv` is git-ignored.)

#### Scheduling with cron

Use `--once` and let cron own the cadence. For example, every 6 hours:

```cron
0 */6 * * *  cd /path/to/flight-pricing-tracker && npm run track -- --config ./examples/bkk-pvg.json --once --out bkk-pvg.csv >> track.log 2>&1
```

## Contributing / extending

See [DEVELOPMENT.md](DEVELOPMENT.md) for architecture, data flow, and how to add
filters or output formats. **Keep docs in sync with code** — any behavior change
should update `README.md`, `DEVELOPMENT.md`, and `CLAUDE.md` in the same change
(see [CLAUDE.md](CLAUDE.md)).

## Notes

- Google may occasionally serve an anti-bot page if you query too fast. The
  fetcher retries automatically; if it still fails it exits with a clear message.
  Space out requests or route through a proxy if you hit this often.
- This is an unofficial scraper of a public page for personal use. It can break
  if Google changes its markup. Respect Google's Terms of Service.
