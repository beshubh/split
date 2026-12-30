/**
 * Start-up: load everything from IndexedDB into signals first (so the app opens instantly,
 * also in airplane mode), then find out who we are if we don't know yet, then start syncing.
 */
import type { Me, Member } from "../../../shared/api";
import { api } from "./api";
import { ALL, db, setMeta } from "./idb";
import { apply } from "./local";
import { loadConflicts } from "./outbox";
import { everSynced, loaded, me } from "./state";
import { startSync } from "./sync";

export async function boot(groupVisible: () => boolean) {
  try {
    const tx = (await db()).transaction(ALL, "readonly");
    const [gs, ms, es, storedMe, cursors] = await Promise.all([
      tx.objectStore("groups").getAll(),
      tx.objectStore("members").getAll(),
      tx.objectStore("expenses").getAll(),
      tx.objectStore("meta").get("me"),
      tx.objectStore("meta").get("cursors"),
    ]);
    const byGroup: Record<string, Member[]> = {};
    for (const m of ms) (byGroup[m.group_id] ??= []).push(m);
    apply({ groups: gs, members: byGroup, expenses: es });
    if (storedMe) me.value = storedMe as Me;
    everSynced.value = cursors !== undefined;
    await loadConflicts();
  } catch (e) {
    // Storage blocked (some private modes): run from memory only.
    console.warn("IndexedDB unavailable", e);
  }
  loaded.value = true;
  // The first frame painted with local data: what the warm-start budget measures.
  requestAnimationFrame(() => performance.mark("split:ready"));

  if (!me.value) {
    const r = await api<Me>("GET", "/me");
    if (!r.ok) return; // Signed out, or offline before the first sign-in: the login screen shows.
    me.value = r.data;
    await setMeta("me", r.data).catch(() => undefined);
  }
  startSync(groupVisible);
}
