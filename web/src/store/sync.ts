import type { Activity, SyncResponse } from "../../../shared/api";
import { api } from "./api";
import { getMeta, rw, wipe } from "./idb";
import { apply, type Change } from "./local";
import { kick, onDrained } from "./outbox";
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

async function absorb(res: SyncResponse): Promise<boolean> {
  if (me.value && res.me.id !== me.value.id) {
    await resetDevice(res.me);
    return false;
  }
  const change: Change = {
    groups: res.groups.map((d) => d.group),
    members: Object.fromEntries(res.groups.map((d) => [d.group.id, d.members])),
    expenses: res.groups.flatMap((d) => d.expenses),
    dropGroups: res.gone,
    fromServer: true,
  };
  const tx = await rw();
  await persist(tx, change);
  const meta = tx.objectStore("meta");
  const cursors = ((await meta.get("cursors")) as Record<string, number> | undefined) ?? {};
  for (const d of res.groups) cursors[d.group.id] = d.cursor;
  for (const id of res.gone) delete cursors[id];
  await meta.put(cursors, "cursors");
  const keepMe = isPending("me");
  if (!keepMe) await meta.put(res.me, "me");
  await tx.done;
  if (!keepMe) me.value = res.me;
  apply(change);
  return true;
}

export function startSync(isGroupVisible: () => boolean) {
  onDrained(() => void syncNow());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") kick();
  });
  addEventListener("online", kick);
  addEventListener("offline", () => (net.value = "offline"));
  setInterval(() => {
    if (document.visibilityState === "visible" && isGroupVisible() && outboxCount.value === 0) void syncNow();
  }, 20_000);
  kick();
}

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

export async function signOut(next?: string) {
  await api("POST", "/auth/logout");
  await wipe();
  conflicts.value = [];
  location.replace(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
}
