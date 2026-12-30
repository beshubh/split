/**
 * Exchange rates on the device, so an expense in another currency converts at once, also
 * offline. The latest rates live in a signal and IndexedDB, refreshed quietly at most every
 * 6 hours; past days are kept in memory, and the 30 most recent in IndexedDB too.
 */
import { signal } from "@preact/signals";
import type { FxResponse, Rates } from "../../../shared/fx";
import { api } from "./api";
import { getMeta, setMeta } from "./idb";
import { sessionReady } from "./session";

export interface LatestRates {
  date: string;
  rates: Rates;
  /** When this device fetched them. */
  at: number;
}

export const fxLatest = signal<LatestRates | null>(null);

const FRESH_MS = 6 * 60 * 60 * 1000;
const KEEP_DAYS = 30;
let inflight: Promise<void> | null = null;
const days = new Map<string, Rates>();

export function refreshFx(force = false): Promise<void> {
  if (inflight) return inflight;
  const cur = fxLatest.value;
  if (!force && cur && Date.now() - cur.at < FRESH_MS) return Promise.resolve();
  inflight = (async () => {
    try {
      await sessionReady;
      if (!navigator.onLine) return;
      const r = await api<FxResponse>("GET", "/fx");
      if (!r.ok) return;
      // Stale rates from the server are still better than none, but don't hold off a retry.
      const v: LatestRates = { date: r.data.date, rates: r.data.rates, at: r.data.stale ? cur?.at ?? 0 : Date.now() };
      fxLatest.value = v;
      await setMeta("fx:latest", v).catch(() => undefined);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * Rates for `date`. Today or later: the latest. A past day: from memory, this device, or the
 * server. Offline or failing, the latest stand in (`exact: false`). Null if nothing is known.
 */
export async function ratesFor(date: string, today: string): Promise<{ rates: Rates; exact: boolean } | null> {
  if (date >= today) {
    await refreshFx();
    const l = fxLatest.value;
    return l ? { rates: l.rates, exact: true } : null;
  }
  const mem = days.get(date);
  if (mem) return { rates: mem, exact: true };
  const stored = (await getMeta("fx:days").catch(() => undefined)) ?? {};
  if (stored[date]) {
    days.set(date, stored[date]);
    return { rates: stored[date], exact: true };
  }
  if (navigator.onLine) {
    const r = await api<FxResponse>("GET", `/fx?date=${date}`);
    if (r.ok && !r.data.stale) {
      days.set(date, r.data.rates);
      const keep = Object.fromEntries(
        Object.entries({ ...stored, [date]: r.data.rates })
          .sort(([a], [b]) => (a < b ? 1 : -1))
          .slice(0, KEEP_DAYS),
      );
      await setMeta("fx:days", keep).catch(() => undefined);
      return { rates: r.data.rates, exact: true };
    }
  }
  const l = fxLatest.value;
  return l ? { rates: l.rates, exact: false } : null;
}
