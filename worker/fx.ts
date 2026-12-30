/**
 * Exchange rates from Open Exchange Rates (USD-based, the free plan), cached in D1:
 * a past date is fetched once and kept for good; "latest" is reused for 6 hours.
 * If the upstream fails, the newest cached rates are served, marked stale.
 * The app id never appears in a response or a log line.
 */
import { isCurrency } from "../shared/currencies";
import type { FxResponse, Rates } from "../shared/fx";
import * as db from "./db";
import { devRates } from "./fx-dev";

const FRESH_MS = 6 * 60 * 60 * 1000;
const OXR = "https://openexchangerates.org/api";

export const todayUtc = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Keeps only valid, positive rates for currencies we know. Skipping an oddball or deprecated
 * upstream entry keeps the rest of the table working; an empty table or missing USD is refused.
 */
export function cleanRates(v: unknown): Rates | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const out: Rates = {};
  for (const [k, x] of Object.entries(v)) {
    if (!isCurrency(k) || typeof x !== "number" || !Number.isFinite(x) || x <= 0) continue;
    out[k] = x;
  }
  return out.USD ? out : null;
}

async function upstream(appId: string, date: string | null, fetcher: typeof fetch): Promise<Rates | null> {
  const url = date ? `${OXR}/historical/${date}.json?app_id=${encodeURIComponent(appId)}` : `${OXR}/latest.json?app_id=${encodeURIComponent(appId)}`;
  try {
    const res = await fetcher(url, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      console.warn(`fx: upstream answered ${res.status}`);
      return null;
    }
    const rates = cleanRates(((await res.json()) as { rates?: unknown }).rates);
    if (!rates) console.warn("fx: upstream sent rates that aren't all positive numbers");
    return rates;
  } catch {
    console.warn("fx: upstream unreachable");
    return null;
  }
}

export interface FxEnv {
  DB: D1Database;
  OXR_APP_ID?: string;
}

/**
 * Rates for `date` (null or today or later: the latest). `dev`: the localhost dev login is on,
 * so with no app id a built-in table is served. Null when there's nothing at all to give.
 */
export async function fxRates(env: FxEnv, date: string | null, now: number, opts: { dev: boolean; fetcher?: typeof fetch }): Promise<FxResponse | null> {
  const today = todayUtc(now);
  const past = date !== null && date < today ? date : null;
  if (!env.OXR_APP_ID && opts.dev) return { date: past ?? today, base: "USD", rates: devRates() };

  const key = past ?? "latest";
  const cached = await db.fxCached(env.DB, key);
  const dayOf = (row: { date: string; fetched_at: number }) => (row.date === "latest" ? todayUtc(row.fetched_at) : row.date);
  if (cached && (past || now - cached.fetched_at < FRESH_MS)) return { date: dayOf(cached), base: "USD", rates: JSON.parse(cached.rates_json) as Rates };

  const fresh = env.OXR_APP_ID ? await upstream(env.OXR_APP_ID, past, opts.fetcher ?? fetch) : null;
  if (fresh) {
    await db.fxStore(env.DB, key, JSON.stringify(fresh), now);
    return { date: past ?? today, base: "USD", rates: fresh };
  }
  const fallback = cached ?? (await db.fxNewest(env.DB));
  return fallback ? { date: dayOf(fallback), base: "USD", rates: JSON.parse(fallback.rates_json) as Rates, stale: true } : null;
}
