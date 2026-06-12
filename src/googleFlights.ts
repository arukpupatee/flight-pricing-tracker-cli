import { runInNewContext } from "node:vm";
import {
  fetchFlightsHtml,
  parseFlightsPayload,
  type FlightResult,
  type FlightsSearchResult,
  type StructuredQueryInput,
  type FetchFlightsOptions,
} from "google-flights-scraper";

/**
 * The library's `fetchFlights()` runs an over-eager CAPTCHA heuristic that
 * flags ANY page containing the substring "recaptcha" — but legitimate Google
 * Flights result pages embed reCAPTCHA Enterprise scripts, so real results get
 * thrown away as false positives.
 *
 * We sidestep it: `fetchFlightsHtml()` returns the raw HTML without that check,
 * then we extract the `ds:1` bootstrap payload ourselves and hand it to the
 * library's own (exported) `parseFlightsPayload()`. We only declare a real
 * CAPTCHA when the bootstrap payload is genuinely absent AND a strong anti-bot
 * marker is present.
 */

const DS1_MARKERS = [
  "AF_initDataCallback({key: 'ds:1'",
  'AF_initDataCallback({key:"ds:1"',
];
// Strong markers only — "recaptcha" alone is NOT one, since it appears on
// legitimate pages.
const HARD_CAPTCHA_MARKERS = [
  "Our systems have detected unusual traffic",
  "/sorry/index",
];
const SCRIPT_TAG = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

export class CaptchaBlockedError extends Error {
  constructor() {
    super(
      "Google returned an anti-bot / CAPTCHA page. Try again later, lower request rate, " +
        "or route through a residential IP / proxy (FetchFlightsOptions.proxy).",
    );
    this.name = "CaptchaBlockedError";
  }
}

function extractDs1Payload(html: string): unknown[] {
  const hasMarker = DS1_MARKERS.some((m) => html.includes(m));
  if (!hasMarker) {
    if (HARD_CAPTCHA_MARKERS.some((m) => html.includes(m))) {
      throw new CaptchaBlockedError();
    }
    throw new Error("Could not find the ds:1 bootstrap payload in Google Flights HTML.");
  }

  SCRIPT_TAG.lastIndex = 0;
  let script: string | undefined;
  for (let m = SCRIPT_TAG.exec(html); m !== null; m = SCRIPT_TAG.exec(html)) {
    const body = m[1] ?? "";
    if (DS1_MARKERS.some((mk) => body.includes(mk))) {
      script = body;
      break;
    }
  }
  if (!script) throw new Error("ds:1 marker present but no matching <script> body found.");

  let chunk: { data?: unknown } | undefined;
  try {
    runInNewContext(
      script,
      { AF_initDataCallback: (value: { data?: unknown }) => { chunk = value; } },
      { timeout: 200 },
    );
  } catch (err) {
    throw new Error(`Failed to evaluate ds:1 script: ${(err as Error).message}`, { cause: err });
  }
  if (!chunk || !Array.isArray(chunk.data)) {
    throw new Error("ds:1 script did not expose an array payload.");
  }
  return chunk.data;
}

/**
 * Stable identity for an itinerary, so we can union results across multiple
 * fetch attempts without double-counting. It is a signature of each segment's
 * flight number + departure instant.
 *
 * NOTE: we deliberately DO NOT key on `flight.bookingToken` — Google rotates
 * that token on every response, so the same physical flight gets a different
 * token each fetch and would never dedupe across attempts (that bug showed up
 * as the same THAI flight logged 4× with an inflated "found" count). The
 * signature is also price-free: the same itinerary seen at two slightly
 * different prices collapses to one entry (we keep the cheaper — see merge).
 */
function itineraryKey(flight: FlightResult): string {
  return flight.segments
    .map((s) => {
      const d = s.departure.date;
      const t = s.departure.time;
      return `${s.flightNumber}:${d.year}-${d.month}-${d.day}:${t.hour}:${t.minute}`;
    })
    .join("|");
}

const DEFAULT_COMPLETION_ATTEMPTS = 5;
/**
 * Pause between completion attempts. Thin pages arrive in short *time-clustered*
 * bursts, so back-to-back fetches tend to land in the same burst; spacing them
 * out crosses the cluster boundary and lands on a rich page much sooner.
 */
const DEFAULT_COMPLETION_DELAY_MS = 700;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface SearchGoogleFlightsOptions extends FetchFlightsOptions {
  /**
   * Google Flights serves the SAME query as two non-deterministic page
   * variants: a "rich" one with both the best-flights and other-flights
   * sections, and a "thin" one with a single, smaller, differently-curated
   * section that can omit cheap carriers entirely (e.g. nonstop China Eastern
   * on BKK–PVG). The variants are even partly complementary AND thin pages
   * cluster in time. To avoid the coin-flip, we fetch up to this many times,
   * stop as soon as a rich page arrives, and return the deduped union of
   * everything seen. Set to 1 to disable (single fetch, legacy behavior).
   */
  completionAttempts?: number;
  /** Delay between completion attempts, in ms. See {@link DEFAULT_COMPLETION_DELAY_MS}. */
  completionDelayMs?: number;
}

/**
 * Robust fetch + parse for Google Flights, immune to the reCAPTCHA false
 * positive. Returns the same `FlightsSearchResult` shape the library exposes.
 *
 * Fetches up to `completionAttempts` times (spaced by `completionDelayMs` to
 * escape thin-page bursts), breaking early once Google returns a "rich" page
 * (one whose secondary section actually contributes flights), and returns the
 * deduped union across attempts so an unlucky "thin" response can't silently
 * drop carriers like China Eastern. See {@link SearchGoogleFlightsOptions}.
 */
export async function searchGoogleFlights(
  query: StructuredQueryInput,
  options: SearchGoogleFlightsOptions = {},
): Promise<FlightsSearchResult> {
  const {
    completionAttempts = DEFAULT_COMPLETION_ATTEMPTS,
    completionDelayMs = DEFAULT_COMPLETION_DELAY_MS,
    ...fetchOptions
  } = options;
  const attempts = Math.max(1, completionAttempts);

  const merged = new Map<string, FlightResult>();
  let metadata: FlightsSearchResult["metadata"] | undefined;
  let bestCount = -1;
  let sawRichPage = false;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0 && completionDelayMs > 0) await sleep(completionDelayMs);

    let result: FlightsSearchResult;
    try {
      const html = await fetchFlightsHtml(query, {
        transport: "html",
        retry: { attempts: 3, baseDelayMs: 800 },
        ...fetchOptions,
      });
      const payload = extractDs1Payload(html);
      result = parseFlightsPayload(payload, { includeSecondarySection: true });

      // A "rich" page is one where the secondary section actually adds flights
      // the primary section didn't — the signal that Google served the complete
      // result set rather than the thin curated variant.
      const primaryOnly = parseFlightsPayload(payload, { includeSecondarySection: false });
      if (result.flights.length > primaryOnly.flights.length) sawRichPage = true;
    } catch (err) {
      // A genuine CAPTCHA won't clear by retrying the same way — surface it.
      if (err instanceof CaptchaBlockedError) throw err;
      lastError = err;
      continue;
    }

    // Keep the metadata from the response that carried the most flights.
    if (result.flights.length > bestCount) {
      bestCount = result.flights.length;
      metadata = result.metadata;
    }

    for (const flight of result.flights) {
      const key = itineraryKey(flight);
      const existing = merged.get(key);
      if (!existing || flight.price < existing.price) merged.set(key, flight);
    }

    // Got a complete page — no need to keep rolling the dice.
    if (sawRichPage) break;
  }

  if (merged.size === 0 && lastError) throw lastError;

  if (!sawRichPage && attempts > 1) {
    // Stayed inside a thin-page burst for every attempt; results may be missing
    // cheaper carriers. Warn on stderr (won't corrupt --json stdout).
    console.warn(
      `[google-flights] Only got "thin" result pages after ${attempts} attempts — ` +
        `the cheapest carriers may be missing. Try again in a moment.`,
    );
  }

  return { flights: [...merged.values()], metadata: metadata! };
}
