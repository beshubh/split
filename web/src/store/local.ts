/**
 * Applying changes to local state. Every local write and every sync result goes through `apply`.
 */
import { batch } from "@preact/signals";
import type { Group, Member } from "../../../shared/api";
import { byLedgerOrder, expenses, groups, type LocalExpense, members } from "./state";

export interface Change {
  groups?: Group[];
  /** Replaces the full member list of each group mentioned. */
  members?: Record<string, Member[]>;
  /** Upserts single members. */
  member?: Member[];
  expenses?: LocalExpense[];
  dropGroups?: string[];
}

export function apply(c: Change) {
  batch(() => {
    if (c.groups?.length || c.dropGroups?.length) {
      const g = { ...groups.value };
      for (const x of c.groups ?? []) g[x.id] = x;
      for (const id of c.dropGroups ?? []) delete g[id];
      groups.value = g;
    }
    if (c.members || c.member?.length || c.dropGroups?.length) {
      const m = { ...members.value };
      for (const [gid, list] of Object.entries(c.members ?? {})) m[gid] = list;
      for (const x of c.member ?? []) {
        const list = (m[x.group_id] ?? []).filter((y) => y.id !== x.id);
        list.push(x);
        m[x.group_id] = list;
      }
      for (const id of c.dropGroups ?? []) delete m[id];
      members.value = m;
    }
    if (c.expenses?.length || c.dropGroups?.length) {
      const e = { ...expenses.value };
      const touched = new Map<string, Map<string, LocalExpense>>();
      for (const x of c.expenses ?? []) {
        let byId = touched.get(x.group_id);
        if (!byId) {
          byId = new Map((e[x.group_id] ?? []).map((y) => [y.id, y]));
          touched.set(x.group_id, byId);
        }
        byId.set(x.id, x);
      }
      for (const [gid, byId] of touched) e[gid] = [...byId.values()].sort(byLedgerOrder);
      for (const id of c.dropGroups ?? []) delete e[id];
      expenses.value = e;
    }
  });
}
