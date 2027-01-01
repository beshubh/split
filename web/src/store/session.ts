/**
 * Who this device is signed in as, confirmed with the server once per start.
 * IndexedDB may hold another account's data (someone switched Google accounts without
 * signing out); nothing account-specific should act until this has settled.
 */
import { batch } from "@preact/signals";
import type { Me } from "../../../shared/api";
import { setMeta, wipe } from "./idb";
import { rebuildPending } from "./pending";
import { appUsers, conflicts, everSynced, expenses, groups, me, members, opened, outboxCount, windows } from "./state";

let settle: () => void = () => undefined;
/** Resolves once the server has confirmed (or couldn't be asked about) the signed-in account. */
export const sessionReady: Promise<void> = new Promise((r) => (settle = r));
export const markSessionReady = () => settle();

/**
 * Another account is signed in now: everything on this device belongs to the previous one.
 * Clears it in place, without a reload, and switches to `next` in the same render.
 */
export async function resetDevice(next: Me) {
  await wipe();
  rebuildPending([]);
  batch(() => {
    groups.value = {};
    members.value = {};
    appUsers.value = [];
    expenses.value = {};
    windows.value = {};
    opened.value = {};
    conflicts.value = [];
    outboxCount.value = 0;
    everSynced.value = false;
    me.value = next;
  });
  await setMeta("me", next).catch(() => undefined);
}
