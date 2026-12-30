/**
 * The expense form's split, as typed: what the app's expense sheet stores in split_input, and how
 * it turns into owed amounts. The sheet and the MCP server both build expenses through here, so an
 * expense added by either opens for editing in the other exactly as it was entered.
 */
import type { SplitMode } from "./constants";
import { convertSplit } from "./fx";
import { parseMoney } from "./money";
import { split, type SplitResult } from "./splits";

/** expenses.split_input for an expense (a settlement's is "{}"). */
export interface SplitInputV1 {
  v: 1;
  payer: string;
  mode: SplitMode;
  /** What was typed per member, as text, to refill the form exactly. Empty for equal splits. */
  typed: Record<string, string>;
  included: string[];
}

/** "33.33" -> 3333 basis points, by string work. */
export function parsePercent(s: string): number | null {
  const t = s.trim().replace(/%$/, "");
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(t)) return null;
  const [i = "0", f = ""] = t.split(".");
  return Number(i) * 100 + Number(f.padEnd(2, "0"));
}

/** One person's typed value as the split's integer input: minor units, basis points or a weight. */
export function parseSplitValue(mode: SplitMode, text: string, currency: string): number | null {
  const t = text.trim();
  if (mode === "exact") return parseMoney(t, currency);
  if (mode === "percent") return parsePercent(t);
  if (mode === "shares") return /^\d{1,4}$/.test(t) ? Number(t) : null;
  return 1;
}

export interface SplitForm {
  /** The total in the group's currency (minor units): what balances count. */
  amount: number;
  /** Paid in another currency: what was paid, in that currency's minor units. Null otherwise. */
  origAmount: number | null;
  /** The currency exact amounts are typed in: the one it was paid in. */
  typedCurrency: string;
  mode: SplitMode;
  included: Iterable<string>;
  typed: Record<string, string>;
  /** Who may be on it; anyone else in `included` is skipped. */
  allowed: ReadonlySet<string>;
  name: (memberId: string) => string;
}

/**
 * Owed amounts in the group's currency. Exact amounts on a foreign-currency expense are typed in
 * the paid currency: they must add up to what was paid, then carry over in proportion.
 */
export function splitOwed(f: SplitForm): SplitResult {
  const input: Record<string, number> = {};
  for (const id of f.included) {
    if (!f.allowed.has(id)) continue;
    if (f.mode === "equal") {
      input[id] = 1;
      continue;
    }
    const t = (f.typed[id] ?? "").trim();
    if (!t) continue;
    const n = parseSplitValue(f.mode, t, f.typedCurrency);
    if (n === null) return { ok: false, error: `can't read "${t}" for ${f.name(id)}` };
    input[id] = n;
  }
  const foreignExact = f.origAmount !== null && f.mode === "exact";
  const r = split(foreignExact ? f.origAmount! : f.amount, f.mode, input);
  if (!r.ok) return r;
  return { ok: true, owed: foreignExact ? convertSplit(f.amount, r.owed) : r.owed };
}
