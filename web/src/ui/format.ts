import type { Category } from "../../../shared/constants";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "2026-12-28" -> "28 dec", with the year when it isn't this year. */
export function dayLabel(d: string): string {
  const [y, m, day] = d.split("-");
  const label = `${Number(day)} ${MONTHS[Number(m) - 1]}`;
  return Number(y) === new Date().getFullYear() ? label : `${label} ${y}`;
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

/** Text meter like [####------]. */
export function meter(value: number, max: number, width: number): { fill: string; rest: string } {
  const n = max <= 0 ? 0 : Math.max(value === 0 ? 0 : 1, Math.round((Math.abs(value) / max) * width));
  return { fill: "#".repeat(Math.min(width, n)), rest: "-".repeat(Math.max(0, width - n)) };
}
