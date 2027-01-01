import type { Share } from "../../shared/api";

export interface LedgerEntry {
  deleted_at: number | null;
  shares: Share[];
}

/** Net per member: SUM(paid - owed) over live entries. Positive means they are owed money. */
export function balances(entries: Iterable<LedgerEntry>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) {
    if (e.deleted_at !== null) continue;
    for (const s of e.shares) out[s.member_id] = (out[s.member_id] ?? 0) + s.paid - s.owed;
  }
  return out;
}
