/**
 * Sends queued changes in order, one at a time. Survives restarts (it lives in IndexedDB),
 * retries with backoff, and never drops anything silently: a conflict or rejection is
 * parked for the person to decide.
 */
import type { Expense, Group, Me, Member } from "../../../shared/api";
import { uuidv7 } from "../../../shared/id";
import { api, type ApiResult } from "./api";
import { rw } from "./idb";
import type { Op, OutboxEntry } from "./ops";
import { clearPending, rebuildPending } from "./pending";
import { addExpense } from "./actions";
import { commit } from "./commit";
import { persist } from "./persist";
import { apply, type Change } from "./local";
import { conflicts, expenses, groups, type LocalExpense, me, net, outboxCount, say } from "./state";

let running = false;
let again = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let backoff = 0;
const listeners: (() => void)[] = [];

/** Called whenever the outbox empties, so sync can run right after. */
export function onDrained(fn: () => void) {
  listeners.push(fn);
}

function drained() {
  for (const fn of listeners) fn();
}

export function kick() {
  clearTimeout(retryTimer);
  if (running) {
    again = true;
    return;
  }
  void runLocked();
}

async function runLocked() {
  running = true;
  try {
    // One tab sends at a time. Others skip: the holder will get to their entries too.
    if (navigator.locks) await navigator.locks.request("outbox", { ifAvailable: true }, async (lock) => (lock ? run() : drained()));
    else await run();
  } finally {
    running = false;
  }
  if (again) {
    again = false;
    kick();
  }
}

async function first(): Promise<OutboxEntry | undefined> {
  const tx = await rw();
  const c = await tx.objectStore("outbox").openCursor();
  return c?.value;
}

function findLocal(gid: string, eid: string): LocalExpense | undefined {
  return (expenses.value[gid] ?? []).find((e) => e.id === eid);
}

type Sent =
  | { k: "ok"; data: unknown }
  | { k: "retry" }
  | { k: "offline" }
  | { k: "auth" }
  | { k: "conflict"; current: Expense | null; message: string }
  | { k: "rejected"; status: number; message: string };

function classify(r: ApiResult<unknown>): Sent {
  if (r.ok) return { k: "ok", data: r.data };
  if (r.status === 0) return { k: "offline" };
  if (r.status === 401) return { k: "auth" };
  if (r.status >= 500 || r.status === 429) return { k: "retry" };
  if (r.status === 409 && r.code === "conflict") return { k: "conflict", current: r.body?.error.current ?? null, message: r.message };
  return { k: "rejected", status: r.status, message: r.message };
}

/** The base version for an edit queued before its create was confirmed: the version the server gave the create. */
function fillBase(op: Op & { t: "expense.update" | "expense.delete" }): number | null {
  if (op.body.base_version > 0) return op.body.base_version;
  const v = findLocal(op.gid, op.eid)?.version ?? 0;
  return v > 0 ? v : null;
}

async function send(op: Op): Promise<Sent> {
  switch (op.t) {
    case "group.create":
      return classify(await api("POST", "/groups", op.body));
    case "group.update":
      return classify(await api("PATCH", `/groups/${op.gid}`, op.body));
    case "invite.rotate":
      return classify(await api("POST", `/groups/${op.gid}/invite/rotate`, op.body));
    case "member.add":
      return classify(await api("POST", `/groups/${op.gid}/members`, op.body));
    case "member.remove":
      return classify(await api("DELETE", `/groups/${op.gid}/members/${op.mid}`, op.body));
    case "expense.create":
      return classify(await api("POST", `/groups/${op.gid}/expenses`, op.body));
    case "expense.update": {
      const base = fillBase(op);
      if (base === null) return { k: "rejected", status: 409, message: "the original expense didn't sync" };
      return classify(await api("PUT", `/expenses/${op.eid}`, { ...op.body, base_version: base }));
    }
    case "expense.delete": {
      const base = fillBase(op);
      if (base === null) return { k: "rejected", status: 409, message: "the original expense didn't sync" };
      return classify(await api("DELETE", `/expenses/${op.eid}`, { ...op.body, base_version: base }));
    }
    case "me.update":
      return classify(await api("PATCH", "/me", op.body));
  }
}

/** Are there still queued ops for this expense (besides `seq`)? */
async function stillQueued(eid: string, seq: number): Promise<boolean> {
  const tx = await rw();
  for (const e of await tx.objectStore("outbox").getAll()) if (e.seq !== seq && "eid" in e.op && e.op.eid === eid) return true;
  return false;
}

/** The server accepted an op: record what it now holds. */
async function acked(entry: OutboxEntry, data: unknown) {
  const op = entry.op;
  const seq = entry.seq!;
  if (op.t === "expense.create" || op.t === "expense.update" || op.t === "expense.delete") {
    const server = data as Expense;
    const local = findLocal(op.gid, op.eid);
    // Newer local edits still waiting keep their content; they only learn the new version.
    const next: LocalExpense = (await stillQueued(op.eid, seq)) && local ? { ...local, version: server.version } : server;
    const tx = await rw();
    await persist(tx, { expenses: [next] });
    await tx.objectStore("outbox").delete(seq);
    await tx.done;
    apply({ expenses: [next] });
    return;
  }
  const tx = await rw();
  let swapped = false;
  if (op.t === "group.create" || op.t === "group.update" || op.t === "invite.rotate") {
    const g = data as Group;
    await persist(tx, { groups: [g] });
    if (op.t === "group.create") {
      // The server knows this group now: sync it from the start.
      const cursors = ((await tx.objectStore("meta").get("cursors")) as Record<string, number> | undefined) ?? {};
      cursors[g.id] ??= 0;
      await tx.objectStore("meta").put(cursors, "cursors");
    }
    apply({ groups: [g] });
  } else if (op.t === "member.add") {
    const m = data as Member;
    const temp = op.body.id;
    const change: Change = { member: [m] };
    if (m.id !== temp) {
      // The server brought back this person's older row: its id replaces the stand-in everywhere.
      swapped = true;
      const swap = <T>(x: T): T => JSON.parse(JSON.stringify(x).replaceAll(temp, m.id)) as T;
      const box = tx.objectStore("outbox");
      for (const e of await box.getAll()) if (e.seq !== seq && JSON.stringify(e.op).includes(temp)) await box.put(swap(e));
      change.expenses = (expenses.value[op.gid] ?? []).filter((e) => JSON.stringify(e).includes(temp)).map(swap);
      change.dropMembers = [temp];
    }
    await persist(tx, change);
    apply(change);
  } else if (op.t === "me.update") {
    me.value = data as Me;
    await tx.objectStore("meta").put(data, "me");
  }
  await tx.objectStore("outbox").delete(seq);
  const rest = swapped ? await tx.objectStore("outbox").getAll() : null;
  await tx.done;
  if (rest) rebuildPending(rest.map((e) => e.op));
}

/** An expense write the server refused: keep this device's version and ask the person. */
async function park(entry: OutboxEntry, current: Expense | null, message: string) {
  const op = entry.op as Op & { t: "expense.create" | "expense.update" | "expense.delete" };
  const mine = op.t === "expense.delete" ? null : op.body;
  const conflict = { id: op.eid, group_id: op.gid, mine, theirs: current, message, at: Date.now() };
  const local = findLocal(op.gid, op.eid);
  const tx = await rw();
  await tx.objectStore("conflicts").put(conflict);
  if (local) await persist(tx, { expenses: [{ ...local, conflict: true, pending: false }] });
  await tx.objectStore("outbox").delete(entry.seq!);
  await tx.done;
  conflicts.value = [...conflicts.value.filter((c) => c.id !== conflict.id), conflict];
  if (local) apply({ expenses: [{ ...local, conflict: true, pending: false }] });
}

/** A group-level op the server refused. Say so, and resync that group from scratch to undo it locally. */
async function refuse(entry: OutboxEntry, message: string) {
  const op = entry.op;
  say(`couldn't sync: ${message}`, 6000);
  const tx = await rw();
  await tx.objectStore("outbox").delete(entry.seq!);
  if ("gid" in op) {
    const cursors = ((await tx.objectStore("meta").get("cursors")) as Record<string, number> | undefined) ?? {};
    if (op.gid in cursors) cursors[op.gid] = 0;
    else if (op.t === "group.create") {
      // The group never reached the server: take it off this device.
      await persist(tx, { dropGroups: [op.gid] });
      apply({ dropGroups: [op.gid] });
    }
    await tx.objectStore("meta").put(cursors, "cursors");
  }
  await tx.done;
}

async function run() {
  for (;;) {
    const entry = await first();
    if (!entry) {
      outboxCount.value = 0;
      backoff = 0;
      drained();
      return;
    }
    // Offline: don't touch the entry, so later offline edits can still fold into it.
    if (!navigator.onLine) {
      net.value = "offline";
      return;
    }
    // Mark it as sent at least once before sending, so it is never merged into afterwards.
    const tx = await rw();
    await tx.objectStore("outbox").put({ ...entry, attempts: entry.attempts + 1 });
    outboxCount.value = await tx.objectStore("outbox").count();
    await tx.done;

    const res = await send(entry.op);
    if (res.k !== "offline" && res.k !== "retry" && res.k !== "auth") clearPending(entry.op);
    switch (res.k) {
      case "ok":
        backoff = 0;
        if (net.value === "offline" || net.value === "error") net.value = "idle";
        await acked(entry, res.data);
        break;
      case "conflict":
        await park(entry, res.current, res.message);
        break;
      case "rejected":
        if (entry.op.t.startsWith("expense.")) await park(entry, null, res.message);
        else await refuse(entry, res.message);
        break;
      case "auth":
        net.value = "signed-out";
        return;
      case "offline":
      case "retry": {
        net.value = res.k === "offline" ? "offline" : "error";
        backoff = Math.min(60_000, backoff ? backoff * 2 : 1000);
        retryTimer = setTimeout(kick, backoff + Math.random() * 300);
        return;
      }
    }
    outboxCount.value = await (await rw()).objectStore("outbox").count();
  }
}

/** "keep mine" or "keep theirs" for a parked conflict. */
export async function settleConflict(id: string, pick: "mine" | "theirs") {
  const c = conflicts.value.find((x) => x.id === id);
  if (!c) return;
  const local = findLocal(c.group_id, c.id);
  const theirsLive = c.theirs && c.theirs.deleted_at === null ? c.theirs : null;
  const tx = await rw();
  await tx.objectStore("conflicts").delete(id);
  await tx.done;
  conflicts.value = conflicts.value.filter((x) => x.id !== id);

  if (pick === "theirs") {
    if (c.theirs) await commit({ expenses: [c.theirs] }, null);
    else if (local) await commit({ expenses: [{ ...local, deleted_at: Date.now(), conflict: false, pending: false }] }, null);
    return;
  }
  if (c.mine === null) {
    // Mine was a delete.
    if (theirsLive && local) {
      await commit({ expenses: [{ ...theirsLive, deleted_at: Date.now(), pending: true }] }, { t: "expense.delete", gid: c.group_id, eid: c.id, body: { mutation_id: uuidv7(), base_version: theirsLive.version } });
    } else if (c.theirs) await commit({ expenses: [c.theirs] }, null);
    return;
  }
  const { mutation_id: _m, base_version: _b, id: _i, ...draft } = c.mine;
  if (theirsLive) {
    // Put mine on top of theirs.
    const next: LocalExpense = { ...theirsLive, ...draft, pending: true, conflict: false };
    await commit({ expenses: [next] }, { t: "expense.update", gid: c.group_id, eid: c.id, body: { ...draft, id: c.id, mutation_id: uuidv7(), base_version: theirsLive.version } });
  } else {
    // Theirs is gone (deleted, or never existed): bring mine back as a new expense.
    if (local) await commit({ expenses: [{ ...local, deleted_at: Date.now(), conflict: false, pending: false }] }, null);
    const g = groups.value[c.group_id];
    if (!g) return;
    addExpense(c.group_id, draft);
  }
}

export async function loadConflicts() {
  const tx = await rw();
  conflicts.value = await tx.objectStore("conflicts").getAll();
  const queued = await tx.objectStore("outbox").getAll();
  rebuildPending(queued.map((e) => e.op));
  outboxCount.value = queued.length;
}
