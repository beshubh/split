/**
 * Bringing this device up to date: asks for what changed since the version it has of each group,
 * stores it, then shows it. Sending changes is the outbox's job (outbox.ts).
 */
import type { Activity, SyncRequest, SyncResult } from "../../../shared/api";
import { api } from "./api";
import { getMeta, rw, wipe } from "./idb";
import { kick, onDrained } from "./outbox";
import { isPending } from "./pending";
import { apply } from "./local";
import { persist, persistSynced, readMarks } from "./persist";
import { serial } from "./serial";
import { resetDevice, sessionReady } from "./session";
import { conflicts, everSynced, groups, me, net, opened, outboxCount, windows } from "./state";
import { refreshUsers } from "./users";
import { refreshFx } from "./fx";
import { loadGroups, topUp } from "./window";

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
    if (net.value === "idle") void topUp();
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
  let left = false;
  for (let page = 0; page < 100; page++) {
    const req = await serial(request);
    // Unsent changes from the first version of sync go out first; the sync after them switches over.
    if (!req) return;
    const r = await api<SyncResult>("POST", "/sync", req);
    if (!r.ok) {
      net.value = r.status === 0 ? "offline" : r.status === 401 ? "signed-out" : "error";
      return;
    }
    const all = await serial(() => store(r.data, req));
    left = r.data.more || !all;
    if (!left) break;
  }
  if (!left) await serial(switched);
  everSynced.value = true;
  net.value = "idle";
  void refreshUsers();
  void refreshFx();
}

/**
 * What to ask for. Null on a device that still has the first version's data and changes waiting in
 * its outbox: those are sent as they are, and nothing is converted until they're through.
 */
async function request(): Promise<SyncRequest | null> {
  const tx = await rw();
  const ex = tx.objectStore("expenses");
  const marks = await readMarks(tx);
  const gs = await tx.objectStore("groups").getAll();
  const waiting = new Set([...(await ex.index("local").getAll()).map((e) => e.id), ...Object.keys(opened.value)]);
  if ((await tx.objectStore("meta").get("cursors")) !== undefined) {
    if ((await tx.objectStore("outbox").count()) > 0) {
      await tx.done;
      return null;
    }
    for (const e of await ex.getAll()) {
      if (e.conflict) waiting.add(e.id);
      // Made and deleted before it was ever sent: nothing is waiting to confirm it.
      else if (e.pending && !e.local) await ex.delete(e.id);
    }
  }
  await tx.done;
  // Another tab may have synced: catch up with what's stored before asking for more.
  const behind = gs.filter((g) => windows.value[g.id]?.v !== marks[g.id]?.v || !groups.value[g.id]).map((g) => g.id);
  if (behind.length) await loadGroups(behind);
  // Version 0: made here, and the server doesn't know it yet.
  return { v: 2, groups: Object.fromEntries(gs.filter((g) => g.version > 0).map((g) => [g.id, marks[g.id]?.v ?? 0])), waiting: [...waiting] };
}

/** Stores a sync and shows it. False if part of it has to be asked for again. */
async function store(res: SyncResult, req: SyncRequest): Promise<boolean> {
  if (me.value && res.me.id !== me.value.id) {
    await resetDevice(res.me);
    return false;
  }
  const waiting = new Set(req.waiting);
  let all = true;
  const done: SyncResult["groups"] = [];
  const tx = await rw();
  const meta = tx.objectStore("meta");
  await persist(tx, { dropGroups: res.gone });
  const marks = await readMarks(tx);
  for (const d of res.groups) {
    if (isPending(`leave:${d.group.id}`)) continue;
    if (await persistSynced(tx, marks, d, { v: req.groups[d.group.id] ?? 0, waiting })) done.push(d);
    else all = false;
  }
  await meta.put(marks, "marks");
  const keepMe = isPending("me");
  if (!keepMe) await meta.put(res.me, "me");
  await tx.done;

  if (!keepMe) me.value = res.me;
  freshen(done);
  apply({ dropGroups: res.gone });
  if (done.length) await loadGroups(done.map((d) => d.group.id));
  return all;
}

/** Entries held open get the server's new copy along with their group's balances. */
function freshen(done: SyncResult["groups"]) {
  const held = { ...opened.value };
  let changed = false;
  for (const d of done) {
    const now = new Map(d.expenses.map((e) => [e.id, e]));
    for (const e of Object.values(held)) {
      if (e.group_id !== d.group.id) continue;
      const s = now.get(e.id);
      if (s) held[e.id] = s;
      else if (d.reset) delete held[e.id];
      else continue;
      changed = true;
    }
  }
  if (changed) opened.value = held;
}

/** Every group here is in the new form now. */
async function switched() {
  if ((await getMeta("cursors")) === undefined) return;
  const tx = await rw();
  await tx.objectStore("meta").delete("cursors");
  await tx.done;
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
