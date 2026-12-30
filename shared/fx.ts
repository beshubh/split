/**
 * Converting an expense paid in another currency into the group's. Rates are USD-based, as Open
 * Exchange Rates gives them: rates[X] is how many X one US dollar buys.
 * Balances never see a rate: the converted amount is stored in the group currency's minor units.
 */
import { currencyDecimals } from "./currencies";
import { apportion } from "./splits";

export type Rates = Record<string, number>;

/** What the server sends from /api/fx. */
export interface FxResponse {
  date: string;
  base: "USD";
  rates: Rates;
  /** The upstream was unreachable; these are the newest rates we had. */
  stale?: boolean;
}

/** 1 `from` = this many `to`, or null if either is unknown. Rounded to 6 significant digits. */
export function crossRate(rates: Rates, from: string, to: string): number | null {
  if (from === to) return 1;
  const a = from === "USD" ? 1 : rates[from];
  const b = to === "USD" ? 1 : rates[to];
  if (!a || !b || !(a > 0) || !(b > 0)) return null;
  return tidyRate(b / a);
}

/** Six significant digits: what's shown is exactly what's stored and used. */
export const tidyRate = (r: number) => Number(r.toPrecision(6));

/**
 * origMinor of origCur at `rate` (1 origCur = rate groupCur, in major units), in groupCur's minor
 * units. Never 0 for a real amount: a tiny expense still counts as the smallest unit.
 */
export function convertMinor(origMinor: number, origCur: string, groupCur: string, rate: number): number {
  if (origMinor <= 0 || !Number.isFinite(rate) || rate <= 0) return 0;
  const v = Math.round(origMinor * rate * 10 ** (currencyDecimals(groupCur) - currencyDecimals(origCur)));
  return Number.isSafeInteger(v) ? Math.max(1, v) : 0;
}

/** The rate a converted total implies, e.g. from a card statement: total / original, in major units. */
export function impliedRate(origMinor: number, origCur: string, groupMinor: number, groupCur: string): number {
  return tidyRate((groupMinor / origMinor) * 10 ** (currencyDecimals(origCur) - currencyDecimals(groupCur)));
}

/**
 * Exact amounts typed in the expense's own currency, carried over to the group's: in proportion,
 * leftover minor units by largest remainder, so they always add up to `groupMinor` exactly.
 */
export function convertSplit(groupMinor: number, owedOrig: Record<string, number>): Record<string, number> {
  return apportion(
    groupMinor,
    Object.entries(owedOrig).filter(([, v]) => v > 0),
  );
}

/** For display: "90.4" -> "90.40", "0.00561234" stays. */
export function rateText(r: number): string {
  const s = String(tidyRate(r));
  if (r >= 1 && !s.includes("e")) {
    const [i, f = ""] = s.split(".");
    return `${i}.${f.padEnd(2, "0")}`;
  }
  return s;
}
