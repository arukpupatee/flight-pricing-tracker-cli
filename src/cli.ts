#!/usr/bin/env -S npx tsx
import { parseArgs } from "node:util";
import { type SeatType } from "google-flights-scraper";
import { CaptchaBlockedError } from "./googleFlights.js";
import { stopsOf, type SortKey, type EnrichedFlight } from "./filters.js";
import { type Options, loadConfig, runSearch } from "./search.js";

const HELP = `
flights — free flight price search across airlines & booking platforms (via Google Flights)

USAGE
  npm run search -- --from BKK --to PVG --date 2026-09-03 [options]
  npm run search -- --config ./examples/bkk-pvg.json

REQUIRED
  --from <city|IATA>       Origin (e.g. BKK, "Bangkok")
  --to <city|IATA>         Destination (e.g. PVG, "Shanghai")
  --date <YYYY-MM-DD>      Outbound date

OPTIONAL
  --return <YYYY-MM-DD>    Return date (makes it a round trip)
  --direct                 Nonstop flights only
  --max-stops <n>          Max stops (overridden by --direct)
  --airlines <list>        Comma list, name match e.g. "China Eastern,THAI"
  --min-price <n>          Minimum price (in --currency)
  --max-price <n>          Maximum price
  --dep-from <HH:MM>       Earliest departure, BANGKOK time
  --dep-to <HH:MM>         Latest departure, BANGKOK time
  --arr-from <HH:MM>       Earliest arrival, BANGKOK time
  --arr-to <HH:MM>         Latest arrival, BANGKOK time
  --seat <type>            economy | premium-economy | business | first  (default economy)
  --adults <n>             Default 1
  --children <n>           Default 0
  --currency <code>        Default THB
  --region <code>          Market region, e.g. TH, US
  --sort <key>             price | duration | departure | arrival  (default price)
  --limit <n>              Max rows to show (default 30)
  --json                   Output JSON instead of a table
  --config <file>          Load options from a JSON file (CLI flags override)
  --help

All time filters are interpreted in Asia/Bangkok time, including arrivals at
foreign airports (converted automatically).
`;

function num(v: string | undefined, label: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${label} must be a number, got "${v}"`);
  return n;
}

function resolveOptions(): Options {
  const { values } = parseArgs({
    options: {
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
      json: { type: "boolean" },
      config: { type: "string" },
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

  const seat = (pick(values.seat as SeatType, cfg.seat, "economy") ?? "economy") as SeatType;
  const validSeats: SeatType[] = ["economy", "premium-economy", "business", "first"];
  if (!validSeats.includes(seat)) throw new Error(`--seat must be one of ${validSeats.join(", ")}`);

  const sort = (pick(values.sort as SortKey, cfg.sort, "price") ?? "price") as SortKey;
  const validSorts: SortKey[] = ["price", "duration", "departure", "arrival"];
  if (!validSorts.includes(sort)) throw new Error(`--sort must be one of ${validSorts.join(", ")}`);

  const direct = pick(values.direct, cfg.direct);
  const maxStops = direct ? 0 : pick(num(values["max-stops"], "max-stops"), cfg.maxStops);

  const opts: Options = {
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
    json: pick(values.json, cfg.json, false) ?? false,
  };

  for (const k of ["from", "to", "date"] as const) {
    if (!opts[k]) throw new Error(`--${k} is required (or set it in --config). See --help.`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new Error(`--date must be YYYY-MM-DD`);
  if (opts.return && !/^\d{4}-\d{2}-\d{2}$/.test(opts.return))
    throw new Error(`--return must be YYYY-MM-DD`);
  return opts;
}

function fmtMoney(n: number, currency: string): string {
  return `${currency} ${n.toLocaleString("en-US")}`;
}

function fmtDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h}h${m.toString().padStart(2, "0")}`;
}

function printTable(rows: EnrichedFlight[], opts: Options, fromCode: string, toCode: string) {
  const lines = rows.map(({ flight, departureBkk, arrivalBkk }) => {
    const route =
      flight.segments.map((s) => s.fromAirport.code).join("-") +
      "-" +
      flight.segments[flight.segments.length - 1].toAirport.code;
    const dayOffset = arrivalBkk.startOf("day").diff(departureBkk.startOf("day"), "days").days;
    const arrSuffix = dayOffset > 0 ? ` +${dayOffset}d` : "";
    const stops = stopsOf(flight);
    return {
      price: fmtMoney(flight.price, opts.currency),
      airlines: flight.airlines.join("/"),
      route: `${route} (${stops === 0 ? "nonstop" : stops === 1 ? "1 stop" : stops + " stops"})`,
      dep: departureBkk.toFormat("LLL d HH:mm"),
      arr: arrivalBkk.toFormat("LLL d HH:mm") + arrSuffix,
      dur: fmtDuration(flight.totalDurationMinutes),
      no: flight.segments.map((s) => s.flightNumber).filter(Boolean).join(",") || "—",
    };
  });

  const cols: { key: keyof (typeof lines)[number]; head: string }[] = [
    { key: "price", head: "PRICE" },
    { key: "airlines", head: "AIRLINE(S)" },
    { key: "route", head: "ROUTE" },
    { key: "dep", head: "DEP (BKK)" },
    { key: "arr", head: "ARR (BKK)" },
    { key: "dur", head: "DUR" },
    { key: "no", head: "FLIGHT#" },
  ];
  const width: Record<string, number> = {};
  for (const c of cols)
    width[c.key] = Math.max(c.head.length, ...lines.map((l) => String(l[c.key]).length));

  const pad = (s: string, w: number) => s.padEnd(w);
  console.log(cols.map((c) => pad(c.head, width[c.key])).join("  "));
  console.log(cols.map((c) => "─".repeat(width[c.key])).join("  "));
  for (const l of lines)
    console.log(cols.map((c) => pad(String(l[c.key]), width[c.key])).join("  "));
}

async function main() {
  const opts = resolveOptions();

  if (!opts.json) {
    const trip = opts.return ? `round trip, return ${opts.return}` : "one-way";
    console.error(
      `\nSearching ${opts.from} → ${opts.to} on ${opts.date} (${trip}, ${opts.seat})…\n`,
    );
  }

  let outcome;
  try {
    outcome = await runSearch(opts);
  } catch (err) {
    if (err instanceof CaptchaBlockedError) {
      console.error("⚠️  " + err.message);
      process.exit(2);
    }
    throw err;
  }

  const { fromCode, toCode, metadata, bookingUrl, totalFound } = outcome;
  const filtered = outcome.flights.slice(0, opts.limit);

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          query: { ...opts, from: fromCode, to: toCode },
          totalFound,
          shown: filtered.length,
          currency: opts.currency,
          airlinesOnRoute: metadata.airlines.map((a) => a.name),
          bookingUrl,
          flights: filtered.map(({ flight, departureBkk, arrivalBkk }) => ({
            price: flight.price,
            currency: opts.currency,
            airlines: flight.airlines,
            stops: stopsOf(flight),
            durationMinutes: flight.totalDurationMinutes,
            departureBkk: departureBkk.toISO(),
            arrivalBkk: arrivalBkk.toISO(),
            segments: flight.segments.map((s) => ({
              from: s.fromAirport.code,
              to: s.toAirport.code,
              flightNumber: s.flightNumber,
              carrier: s.operatingCarrier,
              departureLocal: s.departure,
              arrivalLocal: s.arrival,
            })),
            layovers: flight.layovers,
            carbonGrams: flight.carbon?.emission,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (filtered.length === 0) {
    console.log("No flights matched your filters.");
    console.log(`(${totalFound} flights were found before filtering.)`);
  } else {
    printTable(filtered, opts, fromCode, toCode);
    console.log(
      `\n${filtered.length} shown of ${totalFound} found · prices in ${opts.currency} · times in Asia/Bangkok`,
    );
  }

  console.log(
    `\nAirlines on this route: ${metadata.airlines.map((a) => a.name).join(", ") || "—"}`,
  );
  console.log(
    `\n💺 Book / compare sellers (airline-direct, Trip.com, Agoda, etc.) on Google Flights:\n   ${bookingUrl}`,
  );
}

main().catch((err) => {
  console.error(`\nError: ${(err as Error).message}`);
  process.exit(1);
});
