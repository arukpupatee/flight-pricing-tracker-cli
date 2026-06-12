import { readFileSync, writeFileSync, existsSync } from "node:fs";

/**
 * Zero-cost mobile price-drop alerts for the interval tracker.
 *
 * Two pluggable channels, both delivering a real push to your phone for free
 * and using only the built-in `fetch` (no extra dependencies):
 *
 *  - "ntfy":    POST to https://ntfy.sh/<topic>. Install the ntfy app and
 *              subscribe to <topic>. No account, no secrets — the topic slug is
 *              the only addressing, so pick a random-ish one.
 *  - "discord": POST a rich embed to a Discord channel webhook. The webhook URL
 *              is a SECRET, so it comes from the DISCORD_WEBHOOK_URL env var (or
 *              `alert.webhookUrl` in config) rather than being required inline.
 *
 * De-duplication is persisted next to the CSV (see {@link AlertState}) so alerts
 * fire on the first drop below the threshold and again only on a new low, and
 * re-arm once the fare climbs back above the threshold — even across separate
 * `--once` cron invocations.
 */

export type AlertChannel = "ntfy" | "discord";

export interface AlertConfig {
  channel: AlertChannel;
  /** Notify when the cheapest matching fare is strictly below this price. */
  belowPrice: number;
  // ntfy
  /** ntfy topic to publish to (treat like a secret). */
  topic?: string;
  /** ntfy server base URL (default https://ntfy.sh). */
  server?: string;
  // discord
  /** Discord webhook URL. Prefer the DISCORD_WEBHOOK_URL env var over config. */
  webhookUrl?: string;
}

/** Everything a notification message needs about the cheapest fare found. */
export interface AlertPayload {
  price: number;
  currency: string;
  from: string;
  to: string;
  date: string;
  return?: string;
  airlines: string;
  stops: number;
  bookingUrl: string;
  threshold: number;
}

/**
 * Read the optional `alert` block from a tracker config file. Returns undefined
 * when the file has no `alert` key (alerts are opt-in). Throws on a malformed
 * block so misconfiguration surfaces immediately rather than silently swallowing
 * price drops.
 */
export function loadAlertConfig(path: string): AlertConfig | undefined {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const a = raw.alert as Record<string, unknown> | undefined;
  if (a === undefined) return undefined;

  const channel = a.channel as AlertChannel | undefined;
  if (channel !== "ntfy" && channel !== "discord") {
    throw new Error(`alert.channel must be "ntfy" or "discord" (got ${JSON.stringify(a.channel)})`);
  }
  const belowPrice = Number(a.belowPrice ?? a["below-price"]);
  if (!Number.isFinite(belowPrice) || belowPrice <= 0) {
    throw new Error(`alert.belowPrice must be a positive number (got ${JSON.stringify(a.belowPrice)})`);
  }

  const cfg: AlertConfig = {
    channel,
    belowPrice,
    topic: a.topic as string | undefined,
    server: (a.server as string | undefined) ?? "https://ntfy.sh",
    // Env var wins over config so the webhook secret can stay out of the file.
    webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? (a.webhookUrl as string | undefined),
  };

  if (channel === "ntfy" && !cfg.topic) {
    throw new Error(`alert.channel "ntfy" requires alert.topic (the topic you subscribed to in the ntfy app)`);
  }
  if (channel === "discord" && !cfg.webhookUrl) {
    throw new Error(
      `alert.channel "discord" requires a webhook URL — set DISCORD_WEBHOOK_URL env var or alert.webhookUrl`,
    );
  }
  return cfg;
}

interface AlertState {
  /** Cheapest price we last alerted on; null when re-armed (fare is above threshold). */
  lastAlertedPrice: number | null;
}

/** State file lives beside the CSV history, e.g. price-history.csv → price-history.csv.alert.json */
function stateFile(csvOut: string): string {
  return `${csvOut}.alert.json`;
}

function readState(csvOut: string): AlertState {
  const file = stateFile(csvOut);
  if (!existsSync(file)) return { lastAlertedPrice: null };
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as Partial<AlertState>;
    return { lastAlertedPrice: typeof s.lastAlertedPrice === "number" ? s.lastAlertedPrice : null };
  } catch {
    return { lastAlertedPrice: null };
  }
}

function writeState(csvOut: string, state: AlertState): void {
  writeFileSync(stateFile(csvOut), JSON.stringify(state) + "\n");
}

/**
 * Decide whether `price` warrants an alert, persisting de-dup state next to the
 * CSV. Alerts fire on the first crossing below the threshold and again only when
 * a new low is set; once the fare rises back to/above the threshold the alert
 * re-arms so the next drop notifies again.
 */
export function shouldAlert(csvOut: string, price: number, threshold: number): boolean {
  const state = readState(csvOut);

  if (price >= threshold) {
    // Re-arm: a future drop below the threshold should notify again.
    if (state.lastAlertedPrice !== null) writeState(csvOut, { lastAlertedPrice: null });
    return false;
  }

  const isNewLow = state.lastAlertedPrice === null || price < state.lastAlertedPrice;
  if (isNewLow) {
    writeState(csvOut, { lastAlertedPrice: price });
    return true;
  }
  return false;
}

function money(n: number, currency: string): string {
  return `${currency} ${n.toLocaleString("en-US")}`;
}

function describe(p: AlertPayload): { title: string; body: string } {
  const route = `${p.from}→${p.to}`;
  const trip = p.return ? `${p.date} → ${p.return}` : p.date;
  const stops = p.stops === 0 ? "direct" : `${p.stops} stop${p.stops > 1 ? "s" : ""}`;
  return {
    title: `✈️ ${route} ${money(p.price, p.currency)}`,
    body:
      `${money(p.price, p.currency)} on ${p.airlines} (${stops})\n` +
      `${route} ${trip}\n` +
      `below your ${money(p.threshold, p.currency)} target`,
  };
}

async function sendNtfy(cfg: AlertConfig, p: AlertPayload): Promise<void> {
  const { title, body } = describe(p);
  const url = `${(cfg.server ?? "https://ntfy.sh").replace(/\/+$/, "")}/${cfg.topic}`;
  // HTTP headers are latin1-only, so strip non-ASCII (e.g. the ✈️) from the
  // title; the `Tags` header re-adds emoji on the ntfy side. The body is the
  // UTF-8 request payload and keeps its emoji.
  const headerTitle = title.replace(/[^\x20-\x7E]/g, "").trim();
  const res = await fetch(url, {
    method: "POST",
    body,
    headers: {
      Title: headerTitle,
      Priority: "high",
      Tags: "money_with_wings,airplane",
      // Tapping the notification opens the Google Flights booking page.
      Click: p.bookingUrl,
    },
  });
  if (!res.ok) throw new Error(`ntfy POST failed: ${res.status} ${res.statusText}`);
}

async function sendDiscord(cfg: AlertConfig, p: AlertPayload): Promise<void> {
  const { title, body } = describe(p);
  const payload = {
    embeds: [
      {
        title,
        description: body,
        url: p.bookingUrl,
        color: 0x2ecc71, // green
        fields: [
          { name: "Price", value: money(p.price, p.currency), inline: true },
          { name: "Target", value: money(p.threshold, p.currency), inline: true },
          { name: "Airline", value: p.airlines || "—", inline: true },
        ],
      },
    ],
  };
  const res = await fetch(cfg.webhookUrl!, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Discord webhook POST failed: ${res.status} ${res.statusText}`);
}

/** Dispatch the alert over the configured channel. Throws on transport failure. */
export async function sendAlert(cfg: AlertConfig, payload: AlertPayload): Promise<void> {
  if (cfg.channel === "ntfy") return sendNtfy(cfg, payload);
  return sendDiscord(cfg, payload);
}
