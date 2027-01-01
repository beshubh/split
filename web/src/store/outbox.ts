/**
 * Sends queued changes in order, one at a time. Survives restarts (it lives in IndexedDB),
 * retries with backoff, and never drops anything silently: a conflict or rejection is
 * parked for the person to decide.
 */
import type { Expense, Group, Me, Member } from "../../../shared/api";
import { uuidv7 } from "../../../shared/id";
import { api, type ApiResult } from "./api";
import { ro, rw } from "./idb";
import type { Op, OutboxEntry } from "./ops";
import { clearPending, rebuildPending } from "./pending";
import { addExpense, findExpense } from "./actions";
import { commit } from "./commit";
import { persist, readMarks } from "./persist";
import type { Change } from "./local";
import { applySaved, serial } from "./serial";
import { conflicts, groups, type LocalExpense, me, net, outboxCount, say } from "./state";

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

async function fillBase(op: Op & { t: "expense.update" | "expense.delete" }): Promise<number | null> {
  if (op.body.base_version > 0) return op.body.base_version;
  const v = (await (await ro()).objectStore("expenses").get(op.eid))?.version ?? 0;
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
      const base = await fillBase(op);
      if (base === null) return { k: "rejected", status: 409, message: "the original expense didn't sync" };
      return classify(await api("PUT", `/expenses/${op.eid}`, { ...op.body, base_version: base }));
    }
    case "expense.delete": {
      const base = await fillBase(op);
      if (base === null) return { k: "rejected", status: 409, message: "the original expense didn't sync" };
      return classify(await api("DELETE", `/expenses/${op.eid}`, { ...op.body, base_version: base }));
    }
    case "me.update":
      return classify(await api("PATCH", "/me", op.body));
  }
}

/** The server took it: store its answer and take the op off the queue. Inside serial(). */
async function acked(entry: OutboxEntry, data: unknown) {
  const op = entry.op;
  const seq = entry.seq!;
  if (op.t === "expense.create" || op.t === "expense.update" || op.t === "expense.delete") {
    const server = data as Expense;
    const tx = await rw();
    const local = await tx.objectStore("expenses").get(op.eid);
    const queued = (await tx.objectStore("outbox").getAll()).some((e) => e.seq !== seq && "eid" in e.op && e.op.eid === op.eid);
    const change: Change = { expenses: [queued && local ? { ...local, version: server.version } : server] };
    await persist(tx, change);
    await tx.objectStore("outbox").delete(seq);
    await tx.done;
    applySaved(change);
    return;
  }
  const tx = await rw();
  const change: Change = {};
  let swapped = false;
  if (op.t === "group.create" || op.t === "group.update" || op.t === "invite.rotate") {
    change.groups = [data as Group];
  } else if (op.t === "member.add") {
    const m = data as Member;
    const temp = op.body.id;
    change.member = [m];
    if (m.id !== temp) {
      // The server brought back this person's older row: its id replaces the stand-in everywhere.
      swapped = true;
      const swap = <T>(x: T): T => JSON.parse(JSON.stringify(x).replaceAll(temp, m.id)) as T;
      const box = tx.objectStore("outbox");
      for (const e of await box.getAll()) if (e.seq !== seq && JSON.stringify(e.op).includes(temp)) await box.put(swap(e));
      change.expenses = (await tx.objectStore("expenses").index("group").getAll(op.gid)).filter((e) => JSON.stringify(e).includes(temp)).map(swap);
      change.dropMembers = [temp];
    }
  } else if (op.t === "me.update") {
    me.value = data as Me;
    await tx.objectStore("meta").put(data, "me");
  }
  await persist(tx, change);
  await tx.objectStore("outbox").delete(seq);
  const rest = swapped ? await tx.objectStore("outbox").getAll() : null;
  await tx.done;
  applySaved(change);
  if (rest) rebuildPending(rest.map((e) => e.op));
  else clearPending(op);
}

/** An expense write the server refused: keep this device's version and ask the person. Inside serial(). */
async function park(entry: OutboxEntry, current: Expense | null, message: string) {
  const op = entry.op as Op & { t: "expense.create" | "expense.update" | "expense.delete" };
  const mine = op.t === "expense.delete" ? null : op.body;
  const conflict = { id: op.eid, group_id: op.gid, mine, theirs: current, message, at: Date.now() };
  const tx = await rw();
  const local = await tx.objectStore("expenses").get(op.eid);
  const parked: LocalExpense | undefined = local && { ...local, conflict: true, pending: false };
  await tx.objectStore("conflicts").put(conflict);
  if (parked) await persist(tx, { expenses: [parked] });
  await tx.objectStore("outbox").delete(entry.seq!);
  await tx.done;
  conflicts.value = [...conflicts.value.filter((c) => c.id !== conflict.id), conflict];
  if (parked) applySaved({ expenses: [parked] });
}

/** Anything else the server refused: say so, and go back to what it has. Inside serial(). */
async function refuse(entry: OutboxEntry, message: string) {
  const op = entry.op;
  say(`couldn't sync: ${message}`, 6000);
  const tx = await rw();
  await tx.objectStore("outbox").delete(entry.seq!);
  if ("gid" in op) {
    if (op.t === "group.create") {
      // The group never reached the server: take it off this device.
      await persist(tx, { dropGroups: [op.gid] });
      applySaved({ dropGroups: [op.gid] });
    } else {
      const marks = await readMarks(tx);
      const mark = marks[op.gid];
      if (mark) await tx.objectStore("meta").put({ ...marks, [op.gid]: { ...mark, v: 0 } }, "marks");
    }
  }
  await tx.done;
  clearPending(op);
}

async function run() {
  for (;;) {
    const head = await first();
    if (!head) {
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
    // Read again in the same transaction: an edit may have folded into it since.
    const tx = await rw();
    const entry = await tx.objectStore("outbox").get(head.seq!);
    if (entry) await tx.objectStore("outbox").put({ ...entry, attempts: entry.attempts + 1 });
    outboxCount.value = await tx.objectStore("outbox").count();
    await tx.done;
    if (!entry) continue;

    const res = await send(entry.op);
    switch (res.k) {
      case "ok":
        backoff = 0;
        if (net.value === "offline" || net.value === "error") net.value = "idle";
        await serial(() => acked(entry, res.data));
        break;
      case "conflict":
        await serial(() => park(entry, res.current, res.message));
        break;
      case "rejected":
        await serial(() => (entry.op.t.startsWith("expense.") ? park(entry, null, res.message) : refuse(entry, res.message)));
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
  const local = findExpense(c.group_id, c.id);
  // A sync since then may have brought a newer copy, or the only one (a refusal doesn't include it).
  const base = local?.base ?? null;
  const theirs = c.theirs && !(base && base.version > c.theirs.version) ? c.theirs : base;
  const theirsLive = theirs && theirs.deleted_at === null ? theirs : null;
  const forget = { forget: [{ gid: c.group_id, eid: c.id }] };
  const tx = await rw();
  await tx.objectStore("conflicts").delete(id);
  await tx.done;
  conflicts.value = conflicts.value.filter((x) => x.id !== id);

  if (pick === "theirs") {
    await commit(theirs ? { expenses: [theirs] } : forget, null);
    return;
  }
  if (c.mine === null) {
    if (theirsLive && local) {
      await commit({ expenses: [{ ...theirsLive, deleted_at: Date.now(), pending: true }] }, { t: "expense.delete", gid: c.group_id, eid: c.id, body: { mutation_id: uuidv7(), base_version: theirsLive.version } });
    } else if (theirs) await commit({ expenses: [theirs] }, null);
    return;
  }
  const { mutation_id: _m, base_version: _b, id: _i, ...draft } = c.mine;
  if (theirsLive) {
    const next: LocalExpense = { ...theirsLive, ...draft, pending: true, conflict: false };
    await commit({ expenses: [next] }, { t: "expense.update", gid: c.group_id, eid: c.id, body: { ...draft, id: c.id, mutation_id: uuidv7(), base_version: theirsLive.version } });
  } else {
    if (local) await commit(theirs ? { expenses: [theirs] } : forget, null);
    if (groups.value[c.group_id]) addExpense(c.group_id, draft);
  }
}

export async function loadConflicts() {
  const tx = await rw();
  conflicts.value = await tx.objectStore("conflicts").getAll();
  const queued = await tx.objectStore("outbox").getAll();
  rebuildPending(queued.map((e) => e.op));
  outboxCount.value = queued.length;
}
