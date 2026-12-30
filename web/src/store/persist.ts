/** Writing a Change into IndexedDB, inside a transaction the caller owns. */
import type { RW } from "./idb";
import { type Change, keepLocal, memberPending, screenServer } from "./local";
import type { Meta } from "./idb";

export async function persist(tx: RW, change: Change) {
  const c = screenServer(change);
  for (const g of c.groups ?? []) await tx.objectStore("groups").put(g);
  for (const list of Object.values(c.members ?? {})) for (const m of list) if (!(c.fromServer && memberPending(m))) await tx.objectStore("members").put(m);
  for (const m of c.member ?? []) await tx.objectStore("members").put(m);
  for (const id of c.dropMembers ?? []) await tx.objectStore("members").delete(id);
  const ex = tx.objectStore("expenses");
  for (const e of c.expenses ?? []) {
    if (c.fromServer && keepLocal(await ex.get(e.id))) continue;
    await ex.put(e);
  }
  if (c.dropGroups?.length) {
    const cursors = ((await tx.objectStore("meta").get("cursors")) as Meta["cursors"] | undefined) ?? {};
    for (const gid of c.dropGroups) {
      await tx.objectStore("groups").delete(gid);
      for (const s of ["members", "expenses"] as const) {
        const store = tx.objectStore(s);
        for (const key of await store.index("group").getAllKeys(gid)) await store.delete(key);
      }
      delete cursors[gid];
    }
    await tx.objectStore("meta").put(cursors, "cursors");
  }
}
