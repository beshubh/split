import type { Share } from "./api";
import type { SplitMode } from "./constants";

export type SplitResult = { ok: true; owed: Record<string, number> } | { ok: false; error: string };

/**
 * What the person typed, per member:
 *  equal:   any value > 0 means included
 *  exact:   minor units, must sum to amount
 *  percent: basis points (33.33% = 3333), must sum to 10000
 *  shares:  positive integer weights
 */
export type SplitInput = Record<string, number>;

const cmpId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Divides `amount` by integer weights. Leftover minor units go by largest remainder,
 * ties broken by member id, so every device gets the same answer. Always sums to amount.
 */
export function apportion(amount: number, weights: [string, number][]): Record<string, number> {
  const A = BigInt(amount);
  let W = 0n;
  for (const [, w] of weights) W += BigInt(w);
  const parts = weights.map(([id, w]) => {
    const p = A * BigInt(w);
    return { id, q: p / W, r: p % W };
  });
  let left = A;
  for (const p of parts) left -= p.q;
  const order = [...parts].sort((a, b) => (a.r === b.r ? cmpId(a.id, b.id) : a.r > b.r ? -1 : 1));
  for (let i = 0; left > 0n; i++, left--) order[i % order.length]!.q += 1n;
  const out: Record<string, number> = {};
  for (const p of parts) out[p.id] = Number(p.q);
  return out;
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function split(amount: number, mode: SplitMode, input: SplitInput): SplitResult {
  if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: "amount must be a positive whole number of minor units" };
  const entries = Object.entries(input);
  for (const [, v] of entries) if (!isNonNegInt(v)) return { ok: false, error: "every split value must be a non-negative whole number" };
  const used = entries.filter(([, v]) => v > 0).sort(([a], [b]) => cmpId(a, b));
  if (used.length === 0) return { ok: false, error: "pick at least one person" };

  switch (mode) {
    case "equal":
      return { ok: true, owed: apportion(amount, used.map(([id]) => [id, 1])) };
    case "shares":
      return { ok: true, owed: apportion(amount, used) };
    case "percent": {
      const total = used.reduce((s, [, v]) => s + v, 0);
      if (total !== 10000) return { ok: false, error: `percentages add up to ${total / 100}%, not 100%` };
      return { ok: true, owed: apportion(amount, used) };
    }
    case "exact": {
      const total = used.reduce((s, [, v]) => s + v, 0);
      if (total !== amount) return { ok: false, error: "amounts don't add up to the total" };
      return { ok: true, owed: Object.fromEntries(used) };
    }
  }
}

/** Merges who paid and who owes into share rows, sorted by member id, without empty rows. */
export function toShares(paid: Record<string, number>, owed: Record<string, number>): Share[] {
  const ids = new Set([...Object.keys(paid), ...Object.keys(owed)]);
  return [...ids]
    .sort(cmpId)
    .map((member_id) => ({ member_id, paid: paid[member_id] ?? 0, owed: owed[member_id] ?? 0 }))
    .filter((s) => s.paid > 0 || s.owed > 0);
}

/** Shares for a settlement of `amount` from `from` to `to`. */
export function settlementShares(from: string, to: string, amount: number): Share[] {
  return toShares({ [from]: amount }, { [to]: amount });
}
