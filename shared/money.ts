import { currencyDecimals, currencySymbol } from "./currencies";

/** Symbol and decimals (0, 2 or 3) for any supported currency. */
export function currencyInfo(code: string): { symbol: string; decimals: number } {
  return { symbol: currencySymbol(code), decimals: currencyDecimals(code) };
}

/**
 * Parses what a person typed ("1,234.5", "₹ 99", ".50") into integer minor units.
 * Pure string work, no floating point. Returns null for anything that isn't money.
 */
export function parseMoney(input: string, currency = "INR"): number | null {
  const { decimals } = currencyInfo(currency);
  // A leading symbol ("₹", "A$", "CA$") or code ("CHF 12") is fine.
  const s = input.trim().replace(/^(?:[A-Za-z]{0,3}\p{Sc}|[A-Z]{3}\s)/u, "").replace(/[,\s_]/g, "");
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const [int = "", frac = ""] = s.split(".");
  if (frac.length > decimals) return null;
  const digits = ((int || "0") + frac.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "");
  if (digits.length > 16) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : null;
}

function groupIndian(int: string): string {
  if (int.length <= 3) return int;
  const last3 = int.slice(-3);
  let rest = int.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) {
    parts.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) parts.unshift(rest);
  return `${parts.join(",")},${last3}`;
}

function groupWestern(int: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export interface FormatOptions {
  /** "always" adds + to positive amounts. */
  sign?: "always" | "auto";
  symbol?: boolean;
}

/** 12345650 INR -> "₹1,23,456.50". Integer and string work only. */
export function formatMoney(minor: number, currency = "INR", opts: FormatOptions = {}): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError(`not an integer amount: ${minor}`);
  const { symbol, decimals } = currencyInfo(currency);
  const neg = minor < 0;
  const digits = String(Math.abs(minor)).padStart(decimals + 1, "0");
  const int = decimals ? digits.slice(0, -decimals) : digits;
  const frac = decimals ? digits.slice(-decimals) : "";
  const grouped = currency === "INR" ? groupIndian(int) : groupWestern(int);
  const body = frac ? `${grouped}.${frac}` : grouped;
  const sign = neg ? "-" : opts.sign === "always" && minor > 0 ? "+" : "";
  return `${sign}${opts.symbol === false ? "" : symbol}${body}`;
}

/** Plain editable text for an amount: 123450 -> "1234.50". */
export function moneyToInput(minor: number, currency = "INR"): string {
  const { decimals } = currencyInfo(currency);
  const digits = String(Math.abs(minor)).padStart(decimals + 1, "0");
  if (!decimals) return digits;
  const frac = digits.slice(-decimals).replace(/0+$/, "");
  return frac ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits.slice(0, -decimals);
}

/** For UPI links: 12345 -> "123.45". */
export function minorToDecimal(minor: number, currency = "INR"): string {
  const { decimals } = currencyInfo(currency);
  const digits = String(minor).padStart(decimals + 1, "0");
  return decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits;
}
