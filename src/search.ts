import { readFileSync } from "node:fs";
import {
  buildSearchUrl,
  type SeatType,
  type StructuredQueryInput,
  type FlightsSearchResult,
} from "google-flights-scraper";
import { searchGoogleFlights } from "./googleFlights.js";
import { resolveAirport } from "./airports.js";
import {
  applyFilters,
  sortFlights,
  type FlightFilters,
  type SortKey,
  type EnrichedFlight,
} from "./filters.js";

/**
 * Resolved search options, shared by the one-shot CLI (`cli.ts`) and the
 * interval tracker (`track.ts`). Both build this from flags + an optional
 * `--config` file, then hand it to {@link runSearch}.
 */
export interface Options {
  from: string;
  to: string;
  date: string;
  return?: string;
  direct?: boolean;
  maxStops?: number;
  airlines?: string[];
  minPrice?: number;
  maxPrice?: number;
  depFrom?: string;
  depTo?: string;
  arrFrom?: string;
  arrTo?: string;
  seat: SeatType;
  adults: number;
  children: number;
  currency: string;
  region?: string;
  sort: SortKey;
  limit: number;
  json: boolean;
}

/** Load options from a JSON config file. Accepts kebab-case and camelCase keys. */
export function loadConfig(path: string): Partial<Options> {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const get = (...keys: string[]) => {
    for (const k of keys) if (raw[k] !== undefined) return raw[k];
    return undefined;
  };
  const asNum = (v: unknown) => (v === undefined ? undefined : Number(v));
  const asArr = (v: unknown) =>
    v === undefined ? undefined : Array.isArray(v) ? (v as string[]) : String(v).split(",");
  return {
    from: get("from") as string | undefined,
    to: get("to") as string | undefined,
    date: get("date") as string | undefined,
    return: get("return", "returnDate") as string | undefined,
    direct: get("direct") as boolean | undefined,
    maxStops: asNum(get("maxStops", "max-stops")),
    airlines: asArr(get("airlines")),
    minPrice: asNum(get("minPrice", "min-price")),
    maxPrice: asNum(get("maxPrice", "max-price")),
    depFrom: get("depFrom", "dep-from") as string | undefined,
    depTo: get("depTo", "dep-to") as string | undefined,
    arrFrom: get("arrFrom", "arr-from") as string | undefined,
    arrTo: get("arrTo", "arr-to") as string | undefined,
    seat: get("seat") as SeatType | undefined,
    adults: asNum(get("adults")),
    children: asNum(get("children")),
    currency: get("currency") as string | undefined,
    region: get("region") as string | undefined,
    sort: get("sort") as SortKey | undefined,
    limit: asNum(get("limit")),
    json: get("json") as boolean | undefined,
  } as Partial<Options>;
}

/** Build the library's structured query from resolved options + IATA codes. */
export function buildQuery(opts: Options, from: string, to: string): StructuredQueryInput {
  const flights = [{ date: opts.date, fromAirport: from, toAirport: to, maxStops: opts.maxStops }];
  if (opts.return) {
    flights.push({ date: opts.return, fromAirport: to, toAirport: from, maxStops: opts.maxStops });
  }
  return {
    flights,
    trip: opts.return ? "round-trip" : "one-way",
    seat: opts.seat,
    passengers: { adults: opts.adults, children: opts.children },
    currency: opts.currency,
    ...(opts.region ? { region: opts.region } : {}),
    ...(opts.maxStops !== undefined ? { maxStops: opts.maxStops } : {}),
  };
}

/** The full result of one search: resolved codes, the query, and filtered+sorted flights. */
export interface SearchOutcome {
  fromCode: string;
  toCode: string;
  query: StructuredQueryInput;
  /** Filtered + sorted, NOT yet truncated — callers apply their own limit/top. */
  flights: EnrichedFlight[];
  totalFound: number;
  metadata: FlightsSearchResult["metadata"];
  bookingUrl: string;
}

/**
 * Run a single search end-to-end: resolve airports, fetch from Google Flights,
 * apply filters, sort. Throws on network / CAPTCHA / parse errors so callers can
 * decide whether to abort (CLI) or log-and-retry-next-interval (tracker).
 */
export async function runSearch(opts: Options): Promise<SearchOutcome> {
  const fromCode = resolveAirport(opts.from);
  const toCode = resolveAirport(opts.to);
  const query = buildQuery(opts, fromCode, toCode);

  const result = await searchGoogleFlights(query);

  const filters: FlightFilters = {
    airlines: opts.airlines,
    minPrice: opts.minPrice,
    maxPrice: opts.maxPrice,
    maxStops: opts.maxStops,
    depFrom: opts.depFrom,
    depTo: opts.depTo,
    arrFrom: opts.arrFrom,
    arrTo: opts.arrTo,
  };
  const flights = sortFlights(applyFilters(result.flights, filters), opts.sort);

  return {
    fromCode,
    toCode,
    query,
    flights,
    totalFound: result.flights.length,
    metadata: result.metadata,
    bookingUrl: buildSearchUrl(query),
  };
}
