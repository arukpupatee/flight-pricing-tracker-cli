#!/usr/bin/env -S npx tsx
import { parseArgs } from "node:util";
import { appendFileSync, existsSync } from "node:fs";
import { DateTime } from "luxon";
import { type SeatType } from "google-flights-scraper";
import { CaptchaBlockedError } from "./googleFlights.js";
import { stopsOf, BKK_ZONE, type SortKey, type EnrichedFlight } from "./filters.js";
import { type Options, loadConfig, runSearch, type SearchOutcome } from "./search.js";
import {
  type AlertConfig,
  type AlertChannel,
  loadAlertConfig,
  shouldAlert,
  sendAlert,
} from "./notify.js";

/**
 * Interval price tracker. Re-runs the same search on a schedule and appends each
 * run's cheapest (or top-N) flights to a CSV history file, so you can watch a
 * fare move over time. Reuses the exact search+filter pipeline from `search.ts`,
 * so all the same filters/config apply.
 */

interface TrackOptions extends Options {
  /** CSV history file to append to. */
  out: string;
  /** Milliseconds between runs. */
  intervalMs: number;
  /** Cap on how many of the cheapest matching flights to record per run (0 = all). */
  top: number;
  /** Stop after this many runs (0 = run forever). */
  maxRuns: number;
  /** Run a single search and exit (for use under cron/launchd). */
  once: boolean;
  /** Optional mobile price-drop alert (ntfy/Discord), opt-in via config/flags. */
  alert?: AlertConfig;
}

const HELP = `
flights-track — poll a flight search on an interval and log prices to CSV history

USAGE
  npm run track -- --config ./examples/bkk-pvg.json --interval 6h --out history.csv
  npm run track -- --from BKK --to PVG --date 2026-09-03 --interval 30m
  npm run track -- --config ./examples/bkk-pvg.json --once   # single run (for cron)

TRACKER OPTIONS
  --out <file>        CSV file to append to (default ./price-history.csv)
  --interval <dur>    Time between runs: e.g. 90s, 30m, 6h, or a bare number =
                      minutes (default 6h). Ignored with --once.
  --top <n>           Record only the N cheapest matching flights per run
                      (default 0 = log EVERY flight that matches the filters)
  --max-runs <n>      Stop after N runs (default 0 = run until interrupted)
  --once              Run a single search, append, and exit (ignores --interval)

MOBILE ALERT OPTIONS (free push to your phone; opt-in)
  --alert-below <n>   Push a notification when the cheapest matching fare drops
                      below this price. Enables alerting.
  --alert-channel     "ntfy" (default) or "discord".
  --alert-topic <s>   ntfy topic to publish to (install the ntfy app & subscribe
                      to it). Required for the ntfy channel.
  --alert-server <u>  ntfy server base URL (default https://ntfy.sh).
  --alert-webhook <u> Discord webhook URL (or set DISCORD_WEBHOOK_URL env var).
                      Required for the discord channel.

  Alerts fire on the first drop below the target and again only on a new low,
  re-arming once the fare climbs back above the target. De-dup state is kept in
  "<out>.alert.json" so this works across separate --once cron runs too.
  Alerts can also be configured via an "alert" block in --config (see README).

SEARCH OPTIONS
  Everything the search CLI accepts also works here (--from/--to/--date/--return,
  --direct, --airlines, price/time windows, --seat, --currency, etc.). See:
  npm run search -- --help
  Tip: put the route + filters in a --config file and just add tracker flags.

The CSV columns are:
  timestamp_bkk, from, to, date, return, seat, currency, rank, price,
  airlines, stops, duration_min, departure_date, departure_time, arrival_date,
  arrival_time, flight_numbers, total_found, booking_url

  All dates are yyyy-MM-dd and times are HH:mm:ss in Asia/Bangkok.
`;

/** Parse a duration like "90s" / "30m" / "6h"; a bare number is minutes. */
function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i.exec(s.trim());
  if (!m) throw new Error(`--interval must look like 90s, 30m, or 6h (got "${s}")`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "m").toLowerCase();
  const factor = unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : 60_000;
  const ms = n * factor;
  if (ms <= 0) throw new Error(`--interval must be positive (got "${s}")`);
  return ms;
}

function num(v: string | undefined, label: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${label} must be a number, got "${v}"`);
  return n;
}

function resolveOptions(): TrackOptions {
  const { values } = parseArgs({
    options: {
      // search options (mirror cli.ts)
      from: { type: "string" },
      to: { type: "string" },
      date: { type: "string" },
      return: { type: "string" },
      direct: { type: "boolean" },
      "max-stops": { type: "string" },
      airlines: { type: "string" },
      "min-price": { type: "string" },
      "max-price": { type: "string" },
      "dep-from": { type: "string" },
      "dep-to": { type: "string" },
      "arr-from": { type: "string" },
      "arr-to": { type: "string" },
      seat: { type: "string" },
      adults: { type: "string" },
      children: { type: "string" },
      currency: { type: "string" },
      region: { type: "string" },
      sort: { type: "string" },
      limit: { type: "string" },
      config: { type: "string" },
      // tracker options
      out: { type: "string" },
      interval: { type: "string" },
      top: { type: "string" },
      "max-runs": { type: "string" },
      once: { type: "boolean" },
      // alert options
      "alert-below": { type: "string" },
      "alert-channel": { type: "string" },
      "alert-topic": { type: "string" },
      "alert-server": { type: "string" },
      "alert-webhook": { type: "string" },
      help: { type: "boolean" },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const cfg = values.config ? loadConfig(values.config) : {};
  const pick = <T>(cliVal: T | undefined, cfgVal: T | undefined, dflt?: T): T | undefined =>
    cliVal !== undefined ? cliVal : cfgVal !== undefined ? cfgVal : dflt;

  // Alert config: start from the optional `alert` block in --config, then let
  // any --alert-* flag override individual fields.
  let alert = values.config ? loadAlertConfig(values.config) : undefined;
  const alertBelow = num(values["alert-below"], "alert-below");
  if (alertBelow !== undefined || values["alert-channel"] || values["alert-topic"] || values["alert-webhook"]) {
    const channel = (values["alert-channel"] ?? alert?.channel ?? "ntfy") as AlertChannel;
    if (channel !== "ntfy" && channel !== "discord") {
      throw new Error(`--alert-channel must be "ntfy" or "discord"`);
    }
    const belowPrice = alertBelow ?? alert?.belowPrice;
    if (belowPrice === undefined) {
      throw new Error(`--alert-below <price> is required to enable alerts (or set alert.belowPrice in --config)`);
    }
    alert = {
      channel,
      belowPrice,
      topic: values["alert-topic"] ?? alert?.topic,
      server: values["alert-server"] ?? alert?.server ?? "https://ntfy.sh",
      webhookUrl:
        values["alert-webhook"] ?? process.env.DISCORD_WEBHOOK_URL ?? alert?.webhookUrl,
    };
    if (channel === "ntfy" && !alert.topic) {
      throw new Error(`ntfy alerts need --alert-topic (or alert.topic in --config)`);
    }
    if (channel === "discord" && !alert.webhookUrl) {
      throw new Error(`discord alerts need --alert-webhook, DISCORD_WEBHOOK_URL, or alert.webhookUrl`);
    }
  }

  const seat = (pick(values.seat as SeatType, cfg.seat, "economy") ?? "economy") as SeatType;
  const validSeats: SeatType[] = ["economy", "premium-economy", "business", "first"];
  if (!validSeats.includes(seat)) throw new Error(`--seat must be one of ${validSeats.join(", ")}`);

  const sort = (pick(values.sort as SortKey, cfg.sort, "price") ?? "price") as SortKey;
  const validSorts: SortKey[] = ["price", "duration", "departure", "arrival"];
  if (!validSorts.includes(sort)) throw new Error(`--sort must be one of ${validSorts.join(", ")}`);

  const direct = pick(values.direct, cfg.direct);
  const maxStops = direct ? 0 : pick(num(values["max-stops"], "max-stops"), cfg.maxStops);

  const opts: TrackOptions = {
    from: pick(values.from, cfg.from)!,
    to: pick(values.to, cfg.to)!,
    date: pick(values.date, cfg.date)!,
    return: pick(values.return, cfg.return),
    direct,
    maxStops,
    airlines: pick(
      values.airlines ? values.airlines.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      cfg.airlines,
    ),
    minPrice: pick(num(values["min-price"], "min-price"), cfg.minPrice),
    maxPrice: pick(num(values["max-price"], "max-price"), cfg.maxPrice),
    depFrom: pick(values["dep-from"], cfg.depFrom),
    depTo: pick(values["dep-to"], cfg.depTo),
    arrFrom: pick(values["arr-from"], cfg.arrFrom),
    arrTo: pick(values["arr-to"], cfg.arrTo),
    seat,
    adults: pick(num(values.adults, "adults"), cfg.adults, 1) ?? 1,
    children: pick(num(values.children, "children"), cfg.children, 0) ?? 0,
    currency: pick(values.currency, cfg.currency, "THB") ?? "THB",
    region: pick(values.region, cfg.region),
    sort,
    limit: pick(num(values.limit, "limit"), cfg.limit, 30) ?? 30,
    json: false,
    // tracker-only
    out: values.out ?? "./price-history.csv",
    intervalMs: parseDuration(values.interval ?? "6h"),
    top: num(values.top, "top") ?? 0,
    maxRuns: num(values["max-runs"], "max-runs") ?? 0,
    once: values.once ?? false,
    alert,
  };

  for (const k of ["from", "to", "date"] as const) {
    if (!opts[k]) throw new Error(`--${k} is required (or set it in --config). See --help.`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new Error(`--date must be YYYY-MM-DD`);
  if (opts.return && !/^\d{4}-\d{2}-\d{2}$/.test(opts.return))
    throw new Error(`--return must be YYYY-MM-DD`);
  if (opts.top < 0) throw new Error(`--top must be >= 0 (0 = log all matching flights)`);
  return opts;
}

const CSV_HEADER = [
  "timestamp_bkk",
  "from",
  "to",
  "date",
  "return",
  "seat",
  "currency",
  "rank",
  "price",
  "airlines",
  "stops",
  "duration_min",
  "departure_date",
  "departure_time",
  "arrival_date",
  "arrival_time",
  "flight_numbers",
  "total_found",
  "booking_url",
];

/** RFC-4180-ish field escaping: quote when the value contains , " or newline. */
function csvField(value: string | number): string {
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(fields: (string | number)[]): string {
  return fields.map(csvField).join(",") + "\n";
}

function rowFor(
  opts: TrackOptions,
  outcome: SearchOutcome,
  timestamp: string,
  ef: EnrichedFlight,
  rank: number,
): string {
  const { flight, departureBkk, arrivalBkk } = ef;
  const flightNos = flight.segments.map((s) => s.flightNumber).filter(Boolean).join("/");
  return csvRow([
    timestamp,
    outcome.fromCode,
    outcome.toCode,
    opts.date,
    opts.return ?? "",
    opts.seat,
    opts.currency,
    rank,
    flight.price,
    flight.airlines.join("/"),
    stopsOf(flight),
    flight.totalDurationMinutes,
    departureBkk.toFormat("yyyy-MM-dd"),
    departureBkk.toFormat("HH:mm:ss"),
    arrivalBkk.toFormat("yyyy-MM-dd"),
    arrivalBkk.toFormat("HH:mm:ss"),
    flightNos || "—",
    outcome.totalFound,
    outcome.bookingUrl,
  ]);
}

/** Run one search and append rows; returns the cheapest price logged (or null). */
async function runOnce(opts: TrackOptions): Promise<number | null> {
  const stamp = DateTime.now().setZone(BKK_ZONE).toFormat("yyyy-MM-dd HH:mm:ss");
  const outcome = await runSearch(opts);
  // --top 0 (default) logs every matching flight; --top N keeps the N cheapest.
  const picked = opts.top > 0 ? outcome.flights.slice(0, opts.top) : outcome.flights;

  if (picked.length === 0) {
    console.error(
      `[${stamp}] No flights matched filters (${outcome.totalFound} found before filtering) — nothing logged.`,
    );
    return null;
  }

  // Write the header only when creating the file for the first time.
  if (!existsSync(opts.out)) {
    appendFileSync(opts.out, csvRow(CSV_HEADER));
  }
  let lines = "";
  picked.forEach((ef, i) => {
    lines += rowFor(opts, outcome, stamp, ef, i + 1);
  });
  appendFileSync(opts.out, lines);

  const cheapest = picked[0].flight;
  console.error(
    `[${stamp}] ${outcome.fromCode}→${outcome.toCode}: cheapest ${opts.currency} ` +
      `${cheapest.price.toLocaleString("en-US")} (${cheapest.airlines.join("/")}), ` +
      `logged ${picked.length} row(s) → ${opts.out}`,
  );

  await maybeAlert(opts, outcome, cheapest);
  return cheapest.price;
}

/**
 * Send a mobile push when the cheapest fare drops below the configured target.
 * De-dup is handled by {@link shouldAlert} (persisted beside the CSV). A failed
 * send is logged but never aborts tracking — the next run will try again.
 */
async function maybeAlert(
  opts: TrackOptions,
  outcome: SearchOutcome,
  cheapest: EnrichedFlight["flight"],
): Promise<void> {
  if (!opts.alert) return;
  if (!shouldAlert(opts.out, cheapest.price, opts.alert.belowPrice)) return;

  const when = DateTime.now().setZone(BKK_ZONE).toFormat("yyyy-MM-dd HH:mm:ss");
  try {
    await sendAlert(opts.alert, {
      price: cheapest.price,
      currency: opts.currency,
      from: outcome.fromCode,
      to: outcome.toCode,
      date: opts.date,
      return: opts.return,
      airlines: cheapest.airlines.join("/"),
      stops: stopsOf(cheapest),
      bookingUrl: outcome.bookingUrl,
      threshold: opts.alert.belowPrice,
    });
    console.error(
      `[${when}] 🔔 Alert sent (${opts.alert.channel}): ${opts.currency} ` +
        `${cheapest.price.toLocaleString("en-US")} < ${opts.alert.belowPrice.toLocaleString("en-US")}`,
    );
  } catch (err) {
    console.error(`[${when}] ⚠️  Alert failed (${opts.alert.channel}): ${(err as Error).message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const opts = resolveOptions();

  const trip = opts.return ? `round trip, return ${opts.return}` : "one-way";
  const cadence = opts.once ? "single run" : `every ${formatMs(opts.intervalMs)}`;
  const alertLine = opts.alert
    ? `Alert → ${opts.alert.channel} when below ${opts.currency} ${opts.alert.belowPrice.toLocaleString("en-US")}\n`
    : "";
  console.error(
    `\nTracking ${opts.from} → ${opts.to} on ${opts.date} (${trip}, ${opts.seat}) — ${cadence}.\n` +
      `History → ${opts.out}\n` +
      alertLine,
  );

  const safeRun = async (): Promise<void> => {
    try {
      await runOnce(opts);
    } catch (err) {
      const when = DateTime.now().setZone(BKK_ZONE).toFormat("yyyy-MM-dd HH:mm:ss");
      if (err instanceof CaptchaBlockedError) {
        console.error(`[${when}] ⚠️  ${err.message}`);
      } else {
        console.error(`[${when}] Error: ${(err as Error).message}`);
      }
    }
  };

  if (opts.once) {
    await safeRun();
    return;
  }

  let runs = 0;
  // Run immediately, then on the interval until interrupted or --max-runs hit.
  for (;;) {
    await safeRun();
    runs += 1;
    if (opts.maxRuns > 0 && runs >= opts.maxRuns) {
      console.error(`\nReached --max-runs ${opts.maxRuns}. Done.`);
      return;
    }
    await sleep(opts.intervalMs);
  }
}

function formatMs(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

main().catch((err) => {
  console.error(`\nError: ${(err as Error).message}`);
  process.exit(1);
});
