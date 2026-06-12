import { DateTime } from "luxon";
import type { FlightResult, FlightTimestamp } from "google-flights-scraper";
import { timezoneOf } from "./airports.js";

export const BKK_ZONE = "Asia/Bangkok";

export interface FlightFilters {
  airlines?: string[]; // case-insensitive substring match against carrier names
  minPrice?: number;
  maxPrice?: number;
  maxStops?: number;
  /** Departure window in BKK local time, "HH:MM". */
  depFrom?: string;
  depTo?: string;
  /** Arrival window in BKK local time, "HH:MM". */
  arrFrom?: string;
  arrTo?: string;
}

/** A flight enriched with BKK-localized departure/arrival instants. */
export interface EnrichedFlight {
  flight: FlightResult;
  /** First segment departure, converted to Asia/Bangkok. */
  departureBkk: DateTime;
  /** Last segment arrival, converted to Asia/Bangkok. */
  arrivalBkk: DateTime;
}

function toDateTime(ts: FlightTimestamp, airportCode: string): DateTime {
  const zone = timezoneOf(airportCode) ?? BKK_ZONE;
  return DateTime.fromObject(
    {
      year: ts.date.year,
      month: ts.date.month,
      day: ts.date.day,
      hour: ts.time.hour,
      minute: ts.time.minute,
    },
    { zone },
  );
}

export function enrich(flight: FlightResult): EnrichedFlight {
  const first = flight.segments[0];
  const last = flight.segments[flight.segments.length - 1];
  return {
    flight,
    departureBkk: toDateTime(first.departure, first.fromAirport.code).setZone(BKK_ZONE),
    arrivalBkk: toDateTime(last.arrival, last.toAirport.code).setZone(BKK_ZONE),
  };
}

/**
 * Physical number of stops, derived from segment count. Google's own
 * `stopCount` field is unreliable for some "through" itineraries (it can report
 * 0 for a flight with a connecting segment), so we count segments instead.
 */
export function stopsOf(flight: FlightResult): number {
  return Math.max(0, flight.segments.length - 1);
}

function minutesOfDay(dt: DateTime): number {
  return dt.hour * 60 + dt.minute;
}

function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`Invalid time "${s}" — expected HH:MM (24h).`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`Invalid time "${s}".`);
  return h * 60 + min;
}

/** Inclusive window; supports overnight ranges where `from` > `to`. */
function inWindow(value: number, from?: string, to?: string): boolean {
  const lo = from === undefined ? undefined : parseHHMM(from);
  const hi = to === undefined ? undefined : parseHHMM(to);
  if (lo === undefined && hi === undefined) return true;
  if (lo !== undefined && hi !== undefined) {
    return lo <= hi
      ? value >= lo && value <= hi
      : value >= lo || value <= hi; // overnight wrap
  }
  if (lo !== undefined) return value >= lo;
  return value <= hi!;
}

function matchesAirline(flight: FlightResult, wanted: string[]): boolean {
  const hay = flight.airlines.map((a) => a.toLowerCase());
  return wanted.some((w) => {
    const needle = w.trim().toLowerCase();
    return hay.some((name) => name.includes(needle) || needle.includes(name));
  });
}

export function applyFilters(
  flights: FlightResult[],
  f: FlightFilters,
): EnrichedFlight[] {
  return flights
    .map(enrich)
    .filter(({ flight, departureBkk, arrivalBkk }) => {
      if (f.maxStops !== undefined && stopsOf(flight) > f.maxStops) return false;
      if (f.minPrice !== undefined && flight.price < f.minPrice) return false;
      if (f.maxPrice !== undefined && flight.price > f.maxPrice) return false;
      if (f.airlines?.length && !matchesAirline(flight, f.airlines)) return false;
      if (!inWindow(minutesOfDay(departureBkk), f.depFrom, f.depTo)) return false;
      if (!inWindow(minutesOfDay(arrivalBkk), f.arrFrom, f.arrTo)) return false;
      return true;
    });
}

export type SortKey = "price" | "duration" | "departure" | "arrival";

export function sortFlights(
  rows: EnrichedFlight[],
  key: SortKey,
): EnrichedFlight[] {
  const cmp: Record<SortKey, (a: EnrichedFlight, b: EnrichedFlight) => number> = {
    price: (a, b) => a.flight.price - b.flight.price,
    duration: (a, b) =>
      a.flight.totalDurationMinutes - b.flight.totalDurationMinutes,
    departure: (a, b) => a.departureBkk.toMillis() - b.departureBkk.toMillis(),
    arrival: (a, b) => a.arrivalBkk.toMillis() - b.arrivalBkk.toMillis(),
  };
  return [...rows].sort(cmp[key]);
}
