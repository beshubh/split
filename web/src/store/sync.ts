/**
 * Pulling changes from the server into IndexedDB and the signals.
 * Runs on open, when the app becomes visible, when the network returns, after the outbox
 * drains, and every 20 s while a group is on screen. (iOS has no Background Sync.)
 */
import type { Activity, Expense, SyncResponse } from "../../../shared/api";
import { api } from "./api";
import { getMeta, rw, wipe } from "./idb";
import { apply, type Change } from "./local";
import { kick, onDrained, settleConflict } from "./outbox";
import { persist } from "./persist";
import { resetDevice, sessionReady } from "./session";
import { isPending } from "./pending";
import { conflicts, everSynced, me, net, outboxCount } from "./state";
import { refreshUsers } from "./users";
import { refreshFx } from "./fx";

let running: Promise<void> | null = null;
let again = false;

/** Runs a sync, or joins the one in progress (and runs once more after it). */
export function syncNow(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        await pullAll();
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

async function pullAll() {
  // Never pull before the account on this device is confirmed (see session.ts).
  await sessionReady;
  if (!navigator.onLine) {
    net.value = "offline";
    return;
  }
  if (net.value !== "signed-out") net.value = "syncing";
  for (let page = 0; page < 100; page++) {
    const cursors = (await getMeta("cursors")) ?? {};
    const r = await api<SyncResponse>("POST", "/sync", { groups: cursors });
    if (!r.ok) {
      net.value = r.status === 0 ? "offline" : r.status === 401 ? "signed-out" : "error";
      return;
    }
    if (!(await absorb(r.data))) continue;
    if (!r.data.more) break;
  }
  everSynced.value = true;
  net.value = "idle";
  void refreshUsers();
  void refreshFx();
}

/**
 * Folds one sync page into local state; local edits that haven't reached the server win for now.
 * Returns false if the device was reset (another account) and the pull must start over.
 */
async function absorb(res: SyncResponse): Promise<boolean> {
  if (me.value && res.me.id !== me.value.id) {
    // A different account signed in on this device: start clean, in place.
    await resetDevice(res.me);
    return false;
  }
  const change: Change = { groups: [], members: {}, expenses: [], dropGroups: res.gone, fromServer: true };
  for (const d of res.groups) {
    change.groups!.push(d.group);
    change.members![d.group.id] = d.members;
    change.expenses!.push(...(d.expenses as Expense[]));
  }
  const tx = await rw();
  await persist(tx, change);
  const meta = tx.objectStore("meta");
  const cursors = ((await meta.get("cursors")) as Record<string, number> | undefined) ?? {};
  for (const d of res.groups) cursors[d.group.id] = d.cursor;
  for (const id of res.gone) delete cursors[id];
  await meta.put(cursors, "cursors");
  // An unsent profile change wins until the server confirms it.
  const keepMe = isPending("me");
  if (!keepMe) await meta.put(res.me, "me");
  await tx.done;
  if (!keepMe) me.value = res.me;
  apply(change);
  return true;
}

// ---------- triggers ----------

let started = false;
let isGroupVisible: () => boolean = () => false;

export function startSync(groupVisible: () => boolean) {
  isGroupVisible = groupVisible;
  if (started) return;
  started = true;
  onDrained(() => void syncNow());
  // Send first; the outbox calls syncNow when it drains, so a pull never races unsent changes.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") kick();
  });
  addEventListener("online", kick);
  addEventListener("offline", () => (net.value = "offline"));
  setInterval(() => {
    if (document.visibilityState === "visible" && isGroupVisible() && outboxCount.value === 0) void syncNow();
  }, 20_000);
  // Sends anything queued from last time; when it drains, sync runs.
  kick();
}

// ---------- activity, cached so the screen never waits ----------

export async function cachedActivity(gid: string, before: number | null, onCached: (a: Activity[]) => void) {
  if (before === null) {
    const c = await getMeta(`activity:${gid}`);
    if (c) onCached(c.items);
  }
  const r = await api<{ items: Activity[]; next_before: number | null }>("GET", `/groups/${gid}/activity${before ? `?before=${before}` : ""}`);
  if (!r.ok) return null;
  if (before === null) {
    const tx = await rw();
    await tx.objectStore("meta").put(r.data, `activity:${gid}`);
    await tx.done;
  }
  return r.data;
}

// ---------- conflicts and sign-out ----------

export function resolveConflict(id: string, pick: "mine" | "theirs") {
  void settleConflict(id, pick);
}

/** Ends the session and deletes everything on this device. The UI warns first if the outbox isn't empty. */
/** `next`: where to go after signing in again (e.g. back to an invite, as another account). */
export async function signOut(next?: string) {
  await api("POST", "/auth/logout");
  await wipe();
  conflicts.value = [];
  location.replace(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
}
