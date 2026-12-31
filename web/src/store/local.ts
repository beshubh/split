/**
 * Applying changes to local state. Every local write and every sync result goes through `apply`.
 */
import { batch } from "@preact/signals";
import type { Group, Member } from "../../../shared/api";
import { isPending } from "./pending";
import { byLedgerOrder, expenses, groups, type LocalExpense, members } from "./state";

export interface Change {
  groups?: Group[];
  /** Members by group, upserted. The server never hard-deletes a member, so nothing local is dropped. */
  members?: Record<string, Member[]>;
  /** Upserts single members. */
  member?: Member[];
  expenses?: LocalExpense[];
  dropGroups?: string[];
  /** Member ids to forget: a stand-in id the server replaced with the person's older row. */
  dropMembers?: string[];
  /**
   * From a sync: never overwrites an expense this device has unsent edits to, or a conflict on.
   * (Checked when applied, so an edit made while the sync was in flight still wins.)
   */
  fromServer?: boolean;
}

export const keepLocal = (cur: LocalExpense | undefined) => !!cur && (cur.pending === true || cur.conflict === true);

/** A member with an unsent add or removal, or my own row while a profile change is unsent. */
export const memberPending = (m: Member) =>
  isPending(`member:${m.id}`) || (isPending("me") && groups.value[m.group_id]?.my_member_id === m.id);

/** Drops what a sync must not touch: groups I'm leaving, and pending group renames keep their local fields. */
export function screenServer(c: Change): Change {
  if (!c.fromServer) return c;
  const leaving = (gid: string) => isPending(`leave:${gid}`);
  return {
    ...c,
    groups: (c.groups ?? [])
      .filter((g) => !leaving(g.id))
      .map((g) => {
        const local = groups.value[g.id];
        return isPending(`group:${g.id}`) && local ? { ...g, name: local.name, archived_at: local.archived_at, invite_code: local.invite_code || g.invite_code } : g;
      }),
    members: Object.fromEntries(Object.entries(c.members ?? {}).filter(([gid]) => !leaving(gid))),
    expenses: (c.expenses ?? []).filter((e) => !leaving(e.group_id)),
  };
}

export function apply(change: Change) {
  const c = screenServer(change);
  batch(() => {
    if (c.groups?.length || c.dropGroups?.length) {
      const g = { ...groups.value };
      for (const x of c.groups ?? []) g[x.id] = x;
      for (const id of c.dropGroups ?? []) delete g[id];
      groups.value = g;
    }
    if (c.members || c.member?.length || c.dropGroups?.length || c.dropMembers?.length) {
      const m = { ...members.value };
      for (const [gid, list] of Object.entries(c.members ?? {})) {
        const byId = new Map((m[gid] ?? []).map((x) => [x.id, x]));
        for (const x of list) if (!(c.fromServer && memberPending(x))) byId.set(x.id, x);
        m[gid] = [...byId.values()];
      }
      for (const x of c.member ?? []) {
        const list = (m[x.group_id] ?? []).filter((y) => y.id !== x.id);
        list.push(x);
        m[x.group_id] = list;
      }
      for (const id of c.dropGroups ?? []) delete m[id];
      if (c.dropMembers?.length) {
        const drop = new Set(c.dropMembers);
        for (const [gid, list] of Object.entries(m)) if (list.some((x) => drop.has(x.id))) m[gid] = list.filter((x) => !drop.has(x.id));
      }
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
        if (c.fromServer && keepLocal(byId.get(x.id))) continue;
        byId.set(x.id, x);
      }
      for (const [gid, byId] of touched) e[gid] = [...byId.values()].sort(byLedgerOrder);
      for (const id of c.dropGroups ?? []) delete e[id];
      expenses.value = e;
    }
  });
}
