/**
 * The rules for a device's partial copy of a group. Pure: the app runs them on IndexedDB and on
 * what's in memory, and tests/sim runs the same code against a server while edits, retries,
 * scrolling and syncs overlap.
 *
 * A device holds, per group:
 *   - every member with their balance, as the server had it at version `mark.v`;
 *   - the newest entries down to `mark.floor`, with no gaps ("" = the whole history);
 *   - its own changes the server's balances don't include yet ("local" rows), wherever they fall.
 * A local row carries `base`: the server's copy of it at `mark.v` (null: it had none). So the
 * balance to show is always the server's, plus what each local row changes.
 */
import type { Expense, Member } from "./api";

export interface LocalExpense extends Expense {
  /** Has changes the server hasn't confirmed yet. */
  pending?: boolean;
  conflict?: boolean;
  /** Local rows only: the server's copy at the group's mark, null if it had none. */
  base?: Expense | null;
  /** Local rows only: the group id, so IndexedDB can index just these. */
  local?: string;
}

/** How much of a group this device holds. No mark: a group the server hasn't sent in this form yet. */
export interface Mark {
  v: number;
  floor: string;
}

export type LedgerKey = Pick<Expense, "spent_on" | "created_at" | "id">;

/** Where an entry sits in the ledger. Compares as text: a greater key is a newer entry. */
export const ledgerKey = (e: LedgerKey) => `${e.spent_on}_${String(e.created_at).padStart(15, "0")}_${e.id}`;

export function parseLedgerKey(k: string): LedgerKey | null {
  const m = /^(\d{4}-\d\d-\d\d)_(\d{15})_([0-9a-f-]{36})$/.exec(k);
  return m && { spent_on: m[1]!, created_at: Number(m[2]), id: m[3]! };
}

const unsent = (r: LocalExpense) => r.pending === true || r.conflict === true;
export const isLocal = (r: LocalExpense) => r.local !== undefined || unsent(r);

function plain(r: LocalExpense): Expense {
  const { pending: _p, conflict: _c, base: _b, local: _l, ...e } = r;
  return e;
}

/** The server's copy of a stored row at the group's mark. */
export const serverCopy = (r: LocalExpense): Expense | null => (isLocal(r) ? (r.base ?? null) : plain(r));

/** A row the server's balances already include, kept only inside the window. */
const settled = (e: Expense, floor: string): Expense | null => (e.deleted_at === null && ledgerKey(e) >= floor ? e : null);

/**
 * A change made here (an edit, its confirmation, a conflict): the row to store over `cur`, or null
 * to store none. `cur` is what's stored now, or the server's copy for an entry outside the window.
 */
export function writeLocal(cur: LocalExpense | undefined, next: LocalExpense, mark: Mark | undefined): LocalExpense | null {
  const base = cur ? serverCopy(cur) : null;
  const row = { ...plain(next), version: Math.max(next.version, cur?.version ?? 0) };
  // Confirmed, but the last sync already brought this or something newer: an answer can come late.
  if (!unsent(next) && mark && base && base.version >= next.version) return settled(base, mark.floor);
  return { ...row, ...(next.pending ? { pending: true } : {}), ...(next.conflict ? { conflict: true } : {}), base, local: row.group_id };
}

/** What a sync says about one group. */
export interface Delta {
  cursor: number;
  /** The window starts over: `expenses` has the newest entries, plus the copies asked for in `waiting`. */
  reset: boolean;
  /** For a reset: how far down the new window goes. */
  floor: string;
  expenses: Expense[];
}

export interface Patch {
  /** Delete every stored row of the group first. */
  clear: boolean;
  put: LocalExpense[];
  drop: string[];
  mark: Mark;
}

/**
 * Applies a sync to the stored rows. `have` must include every local row of the group. `sent` is
 * what the request said: the version it asked from, and the ids whose server copies it asked for.
 * Null if this device moved on since the request: ask again.
 */
export function absorb(have: LocalExpense[], mark: Mark | undefined, d: Delta, sent: { v: number; waiting: ReadonlySet<string> }): Patch | null {
  if ((mark?.v ?? 0) !== sent.v || (!mark && !d.reset)) return null;
  const local = have.filter(isLocal);
  // A reset skips over changes, so a local row's base is only known if it was asked for.
  if (d.reset && local.some((r) => !sent.waiting.has(r.id))) return null;
  const floor = d.reset ? d.floor : mark!.floor;
  const server = new Map(d.expenses.map((e) => [e.id, e]));
  const put: LocalExpense[] = [];
  const drop: string[] = [];
  for (const r of local) {
    const s = server.get(r.id);
    if (!s && !d.reset) continue;
    // Confirmed, and these balances include it: the server's copy takes over.
    if (!unsent(r) && r.version <= d.cursor) {
      if (!s) drop.push(r.id);
      continue;
    }
    put.push({ ...r, base: s ?? null, local: r.group_id });
    server.delete(r.id);
  }
  for (const s of server.values()) {
    const keep = settled(s, floor);
    if (keep) put.push(keep);
    else drop.push(s.id);
  }
  return { clear: d.reset, put, drop, mark: { v: d.cursor, floor } };
}

/** A page of older entries, as the server had them at `version`. */
export interface Page {
  version: number;
  floor: string;
  expenses: Expense[];
}

/** Extends the window down. Null unless the page starts at the floor and is as new as the balances. */
export function addPage(local: ReadonlySet<string>, mark: Mark | undefined, before: string, p: Page): Patch | null {
  if (!mark || mark.v !== p.version || mark.floor !== before) return null;
  return { clear: false, put: p.expenses.filter((e) => !local.has(e.id)), drop: [], mark: { v: mark.v, floor: p.floor } };
}

/** What everyone's balance is, this device's own changes included. */
export function shownBalances(members: Pick<Member, "id" | "balance">[], rows: LocalExpense[], marked: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of members) out[m.id] = marked ? (m.balance ?? 0) : 0;
  const add = (e: Expense | null, sign: 1 | -1) => {
    if (e && e.deleted_at === null) for (const s of e.shares) out[s.member_id] = (out[s.member_id] ?? 0) + sign * (s.paid - s.owed);
  };
  for (const r of rows) {
    // Without a mark the device made the group itself, or holds its whole history: the rows are all there is.
    if (marked && !isLocal(r)) continue;
    add(r, 1);
    if (marked) add(r.base ?? null, -1);
  }
  return out;
}
