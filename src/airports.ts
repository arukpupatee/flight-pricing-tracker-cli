import { readFileSync } from "node:fs";

export interface AirportRecord {
  tz: string;
  city: string;
  name: string;
  country: string;
}

// Offline IATA -> timezone/city dataset (7,800+ airports), generated from the
// `airportsdata` project. No network, no API cost.
const DB: Record<string, AirportRecord> = JSON.parse(
  readFileSync(new URL("./airports.json", import.meta.url), "utf8"),
);

export function airportInfo(code: string): AirportRecord | undefined {
  return DB[code.toUpperCase()];
}

/** IANA timezone for an IATA code, or undefined if unknown. */
export function timezoneOf(code: string): string | undefined {
  return DB[code.toUpperCase()]?.tz;
}

/**
 * Resolve a user-supplied origin/destination into an IATA code.
 * - A valid 3-letter IATA code is returned as-is (uppercased).
 * - Otherwise we treat the input as a city name and match against the dataset.
 *   Exactly one match -> that code. Multiple -> throw with candidates listed so
 *   the user can disambiguate (e.g. "Bangkok" -> BKK or DMK).
 */
export function resolveAirport(input: string): string {
  const raw = input.trim();
  const upper = raw.toUpperCase();
  if (/^[A-Z]{3}$/.test(upper) && DB[upper]) return upper;

  const needle = raw.toLowerCase();
  const matches = Object.entries(DB).filter(
    ([, r]) => r.city.toLowerCase() === needle,
  );
  if (matches.length === 1) return matches[0][0];
  if (matches.length > 1) {
    const list = matches
      .map(([code, r]) => `${code} (${r.name})`)
      .join(", ");
    throw new Error(
      `"${raw}" matches multiple airports — use a specific IATA code: ${list}`,
    );
  }
  // Fall back to a loose contains-match to help with partial names.
  const loose = Object.entries(DB).filter(([, r]) =>
    r.city.toLowerCase().includes(needle),
  );
  if (loose.length === 1) return loose[0][0];
  if (loose.length > 1 && loose.length <= 12) {
    const list = loose.map(([code, r]) => `${code} (${r.city})`).join(", ");
    throw new Error(`"${raw}" is ambiguous — use a specific IATA code: ${list}`);
  }
  throw new Error(
    `Could not resolve "${raw}" to an airport. Use a 3-letter IATA code (e.g. BKK, PVG).`,
  );
}
