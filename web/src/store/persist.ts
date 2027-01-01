/** Writing to IndexedDB: this device's own changes, and what a sync brings. */
import type { SyncedGroup } from "../../../shared/api";
import { absorb, isLocal, type Mark, type Patch, writeLocal } from "../../../shared/replica";
import type { RO, RW } from "./idb";
import { type Change, memberPending } from "./local";
import { isPending } from "./pending";
import { opened } from "./state";

export async function readMarks(tx: RO | RW): Promise<Record<string, Mark>> {
  return ((await tx.objectStore("meta").get("marks")) as Record<string, Mark> | undefined) ?? {};
}

/** The same rules as apply() in local.ts, against what's stored. */
export async function persist(tx: RW, c: Change) {
  const gs = tx.objectStore("groups");
  const ms = tx.objectStore("members");
  const ex = tx.objectStore("expenses");
  for (const g of c.groups ?? []) await gs.put({ ...(await gs.get(g.id)), ...g });
  for (const m of c.member ?? []) await ms.put({ ...m, balance: (await ms.get(m.id))?.balance ?? 0 });
  for (const id of c.dropMembers ?? []) await ms.delete(id);
  for (const { eid } of c.forget ?? []) await ex.delete(eid);
  if (!c.expenses?.length && !c.dropGroups?.length) return;
  const marks = await readMarks(tx);
  for (const e of c.expenses ?? []) {
    const row = writeLocal((await ex.get(e.id)) ?? opened.value[e.id], e, marks[e.group_id]);
    await (row ? ex.put(row) : ex.delete(e.id));
  }
  for (const gid of c.dropGroups ?? []) {
    await gs.delete(gid);
    for (const key of await ms.index("group").getAllKeys(gid)) await ms.delete(key);
    await clearLedger(tx, gid);
    delete marks[gid];
  }
  if (c.dropGroups?.length) await tx.objectStore("meta").put(marks, "marks");
}

async function clearLedger(tx: RW, gid: string) {
  const ex = tx.objectStore("expenses");
  await Promise.all((await ex.index("group").getAllKeys(gid)).map((k) => ex.delete(k)));
}

export async function writePatch(tx: RW, gid: string, p: Patch) {
  const ex = tx.objectStore("expenses");
  if (p.clear) await clearLedger(tx, gid);
  await Promise.all([...p.drop.map((id) => ex.delete(id)), ...p.put.map((e) => ex.put(e))]);
}

/** Stores one group from a sync. False if this device changed since it asked, so it must ask again. */
export async function persistSynced(tx: RW, marks: Record<string, Mark>, d: SyncedGroup, sent: { v: number; waiting: ReadonlySet<string> }): Promise<boolean> {
  const gid = d.group.id;
  const ex = tx.objectStore("expenses");
  const have = marks[gid] ? await ex.index("local").getAll(gid) : (await ex.index("group").getAll(gid)).filter(isLocal);
  const patch = absorb(have, marks[gid], d, sent);
  // An entry open in a form is kept as fresh as the balances, so a reset must include it too.
  const missed = d.reset && Object.values(opened.value).some((e) => e.group_id === gid && !sent.waiting.has(e.id));
  if (!patch || missed) return false;
  await writePatch(tx, gid, patch);
  marks[gid] = patch.mark;
  const local = await tx.objectStore("groups").get(gid);
  const kept = local && isPending(`group:${gid}`) ? { name: local.name, archived_at: local.archived_at, invite_code: local.invite_code || d.group.invite_code } : {};
  await tx.objectStore("groups").put({ ...d.group, ...kept });
  const ms = tx.objectStore("members");
  await Promise.all(
    d.members.map(async (m) => {
      const mine = memberPending(m, d.group.my_member_id) ? await ms.get(m.id) : undefined;
      await ms.put(mine ? { ...mine, balance: m.balance } : m);
    }),
  );
  return true;
}
