import type { Category } from "../../../shared/constants";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The longest of some texts as a CSS width, for a column that has to fit them. `px` is the size
 * they're set in: columns are measured in the page's own 15 px characters.
 */
export const fitCh = (texts: string[], px = 15, max = Infinity) =>
  `calc(${(Math.min(max, texts.reduce((n, t) => Math.max(n, t.length), 0)) * px) / 15}ch + 2px)`;

/** "2026-12-28" -> "28 dec", with the year when it isn't this year. */
export function dayLabel(d: string): string {
  const [y, m, day] = d.split("-");
  const label = `${Number(day)} ${MONTHS[Number(m) - 1]}`;
  return Number(y) === new Date().getFullYear() ? label : `${label} ${y}`;
}

/** A moment as this device's calendar day: "2026-12-28". */
export function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "just now", "4 min ago", "3 h ago", then the day. */
export function ago(ms: number, now = Date.now()): string {
  const min = Math.floor((now - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  return min < 24 * 60 ? `${Math.floor(min / 60)} h ago` : dayLabel(dayOf(ms));
}

const GUESS: [RegExp, Category][] = [
  [/\b(cab|uber|ola|auto|taxi|metro|bus|train|petrol|fuel|parking|toll|rapido|airport)\b/i, "cab"],
  [/\b(rent|deposit|maintenance|villa|hotel|airbnb|stay|room|hostel)\b/i, "rent"],
  [/\b(food|dinner|lunch|breakfast|chai|coffee|tea|snacks?|pizza|thali|biryani|drinks?|beer|bar|restaurant|cafe|zomato|swiggy|shack|brunch)\b/i, "food"],
  [/\b(grocer(y|ies)|vegetables|milk|blinkit|zepto|bigbasket|amazon|flipkart|shopping|clothes)\b/i, "shop"],
  [/\b(flight|tickets?|trip|scooter|bike|rental|tour|visa)\b/i, "trip"],
  [/\b(movie|concert|game|party|club|netflix|show)\b/i, "fun"],
  [/\b(wifi|internet|electricity|power|water|gas|bill|recharge|phone|mobile)\b/i, "bills"],
];

export function guessCategory(desc: string): Category | null {
  for (const [re, c] of GUESS) if (re.test(desc)) return c;
  return null;
}

export function meter(value: number, max: number, width: number): { fill: string; rest: string } {
  const n = max <= 0 ? 0 : Math.max(value === 0 ? 0 : 1, Math.round((Math.abs(value) / max) * width));
  return { fill: "#".repeat(Math.min(width, n)), rest: "-".repeat(Math.max(0, width - n)) };
}
