/**
 * Everything the UI reads. Screens never wait on the network: they render these signals,
 * which are loaded from IndexedDB at start and updated by local writes and sync.
 */
import { computed, type ReadonlySignal, signal } from "@preact/signals";
import type { AppUser, Expense, ExpenseWrite, Group, Me, Member } from "../../../shared/api";
import { balances } from "../../../shared/balances";
import { type Payment, simplify } from "../../../shared/simplify";

export interface LocalExpense extends Expense {
  /** Has changes the server hasn't confirmed yet. */
  pending?: boolean;
  conflict?: boolean;
}

export interface Conflict {
  id: string;
  group_id: string;
  /** What this device wanted. null body means a delete. */
  mine: ExpenseWrite | null;
  /** The server's copy at the time, or null if it never existed there. */
  theirs: Expense | null;
  message: string;
  at: number;
}

export type NetState = "idle" | "syncing" | "offline" | "error" | "signed-out";

export const me = signal<Me | null>(null);
export const groups = signal<Record<string, Group>>({});
/** People on the app (see users.ts). */
export const appUsers = signal<AppUser[]>([]);
export const members = signal<Record<string, Member[]>>({});
export const expenses = signal<Record<string, LocalExpense[]>>({});
export const conflicts = signal<Conflict[]>([]);
export const outboxCount = signal(0);
export const net = signal<NetState>("idle");
/** Local data is loaded (or there was none). */
export const loaded = signal(false);
/** Some data has come from the server at least once on this device. */
export const everSynced = signal(false);
export const toast = signal<string | null>(null);
/** Demo data: changes stay in memory and never reach IndexedDB or the server. */
export const memoryOnly = { on: false };
/** Open forms. The update bar never reloads while this is above zero. */
export const formsOpen = signal(0);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function say(msg: string, ms = 2600) {
  toast.value = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = null), ms);
}

/** Newest day first; within a day, newest entry first. */
export function byLedgerOrder(a: Expense, b: Expense): number {
  if (a.spent_on !== b.spent_on) return a.spent_on < b.spent_on ? 1 : -1;
  if (a.created_at !== b.created_at) return b.created_at - a.created_at;
  return a.id < b.id ? 1 : -1;
}

export interface GroupView {
  group: Group;
  members: Member[];
  byId: Record<string, Member>;
  active: Member[];
  /** Live entries, ledger order. */
  entries: LocalExpense[];
  bal: Record<string, number>;
  mine: number;
  payments: Payment[];
}

const views = new Map<string, ReadonlySignal<GroupView | null>>();

/** A cached, derived view of one group. */
export function groupView(id: string): ReadonlySignal<GroupView | null> {
  let v = views.get(id);
  if (!v) {
    v = computed(() => {
      const group = groups.value[id];
      if (!group) return null;
      const ms = members.value[id] ?? [];
      const all = expenses.value[id] ?? [];
      const entries = all.filter((e) => e.deleted_at === null);
      const bal = balances(entries);
      for (const m of ms) bal[m.id] ??= 0;
      const byId: Record<string, Member> = {};
      for (const m of ms) byId[m.id] = m;
      return {
        group,
        members: ms,
        byId,
        active: ms.filter((m) => m.removed_at === null),
        entries,
        bal,
        mine: bal[group.my_member_id] ?? 0,
        payments: simplify(bal),
      };
    });
    views.set(id, v);
  }
  return v;
}

/** Net per currency across all unarchived groups. */
export const totals = computed(() => {
  const out: Record<string, number> = {};
  for (const g of Object.values(groups.value)) {
    if (g.archived_at !== null) continue;
    const v = groupView(g.id).value;
    if (v) out[g.currency] = (out[g.currency] ?? 0) + v.mine;
  }
  return out;
});

export const memberName = (v: GroupView, id: string, you = "you") =>
  id === v.group.my_member_id ? you : (v.byId[id]?.name ?? "someone");
