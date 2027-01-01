/**
 * Applying a change made on this device (or the server's answer to one) to what's in memory.
 * persist.ts does the same to IndexedDB. What a sync brings goes to IndexedDB first and is loaded
 * from there (window.ts).
 */
import { batch } from "@preact/signals";
import type { Group, Member } from "../../../shared/api";
import { writeLocal } from "../../../shared/replica";
import { isPending } from "./pending";
import { byLedgerOrder, expenses, groups, type LocalExpense, members, opened, windows } from "./state";

export interface Change {
  groups?: Group[];
  /** Upserts single members. Their balance stays what the last sync said. */
  member?: Member[];
  expenses?: LocalExpense[];
  dropGroups?: string[];
  /** Member ids to forget: a stand-in id the server replaced with the person's older row. */
  dropMembers?: string[];
  /** Entries that never reached the server, to delete without a trace. */
  forget?: { gid: string; eid: string }[];
}

/** A member with an unsent add or removal, or my own row while a profile change is unsent. */
export const memberPending = (m: Member, mine: string | undefined) => isPending(`member:${m.id}`) || (isPending("me") && mine === m.id);

export function apply(c: Change) {
  batch(() => {
    if (c.groups?.length || c.dropGroups?.length) {
      const g = { ...groups.value };
      for (const x of c.groups ?? []) g[x.id] = { ...g[x.id], ...x };
      for (const id of c.dropGroups ?? []) delete g[id];
      groups.value = g;
    }
    if (c.member?.length || c.dropGroups?.length || c.dropMembers?.length) {
      const m = { ...members.value };
      for (const x of c.member ?? []) {
        const cur = (m[x.group_id] ?? []).find((y) => y.id === x.id);
        m[x.group_id] = [...(m[x.group_id] ?? []).filter((y) => y !== cur), { ...x, balance: cur?.balance ?? 0 }];
      }
      for (const id of c.dropGroups ?? []) delete m[id];
      if (c.dropMembers?.length) {
        const drop = new Set(c.dropMembers);
        for (const [gid, list] of Object.entries(m)) if (list.some((x) => drop.has(x.id))) m[gid] = list.filter((x) => !drop.has(x.id));
      }
      members.value = m;
    }
    if (c.expenses?.length || c.dropGroups?.length || c.forget?.length) {
      const e = { ...expenses.value };
      const touched = new Map<string, Map<string, LocalExpense>>();
      const rows = (gid: string) => {
        let byId = touched.get(gid);
        if (!byId) touched.set(gid, (byId = new Map((e[gid] ?? []).map((y) => [y.id, y]))));
        return byId;
      };
      for (const x of c.expenses ?? []) {
        const byId = rows(x.group_id);
        const row = writeLocal(byId.get(x.id) ?? opened.value[x.id], x, windows.value[x.group_id]);
        if (row) byId.set(x.id, row);
        else byId.delete(x.id);
      }
      for (const { gid, eid } of c.forget ?? []) rows(gid).delete(eid);
      for (const [gid, byId] of touched) e[gid] = [...byId.values()].sort(byLedgerOrder);
      for (const id of c.dropGroups ?? []) delete e[id];
      expenses.value = e;
    }
    if (c.dropGroups?.length) {
      const w = { ...windows.value };
      for (const id of c.dropGroups) delete w[id];
      windows.value = w;
    }
  });
}
