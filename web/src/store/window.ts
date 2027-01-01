/**
 * Which part of each group's ledger is in memory. Starts with the newest entries and grows as
 * someone scrolls: first from IndexedDB, then a page at a time from the server.
 */
import { batch } from "@preact/signals";
import type { Expense, ExpensePage, Group, Member } from "../../../shared/api";
import { LEDGER_HEAD, LEDGER_PAGE } from "../../../shared/constants";
import { addPage, type LedgerKey, ledgerKey, type Mark, parseLedgerKey, serverCopy } from "../../../shared/replica";
import { api } from "./api";
import { type RO, ro, rw } from "./idb";
import { apply } from "./local";
import { readMarks, writePatch } from "./persist";
import { serial, unsaved } from "./serial";
import { byLedgerOrder, expenses, groups, type LocalExpense, members, opened, windows } from "./state";
import { syncNow } from "./sync";

/** A few more than home shows from one group, so a deletion or two doesn't leave it short. */
const LOAD = LEDGER_HEAD + 10;

const at = (gid: string, k: LedgerKey): [string, string, number, string] => [gid, k.spent_on, k.created_at, k.id];
/** All of a group's keys in the ledger index sort between these. */
const range = (gid: string, from: string, below?: string) => {
  const lo = parseLedgerKey(from);
  const hi = below ? parseLedgerKey(below) : null;
  return IDBKeyRange.bound(lo ? at(gid, lo) : [gid], hi ? at(gid, hi) : [gid, []], false, hi !== null);
};

/** The newest `n` stored entries of a group older than `below`, and how far down that goes. */
async function newest(tx: RO, gid: string, mark: Mark, n: number, below?: string): Promise<{ rows: LocalExpense[]; floor: string }> {
  const ledger = tx.objectStore("expenses").index("ledger");
  const ids = await ledger.getAllKeys(range(gid, mark.floor, below));
  const last = ids.length > n ? await tx.objectStore("expenses").get(ids[ids.length - n]!) : undefined;
  const floor = last ? ledgerKey(last) : mark.floor;
  return { rows: await ledger.getAll(range(gid, floor, below)), floor };
}

/**
 * Loads groups from IndexedDB into memory, as far down as they were loaded before. Call inside
 * serial(), so nothing is stored between reading and showing it.
 */
export async function loadGroups(gids?: string[]) {
  const tx = await ro();
  const marks = await readMarks(tx);
  const gs = gids ? await Promise.all(gids.map((id) => tx.objectStore("groups").get(id))) : await tx.objectStore("groups").getAll();
  const ex = tx.objectStore("expenses");
  const read = await Promise.all(
    gs
      .filter((g): g is Group => g !== undefined)
      .map(async (group) => {
        const gid = group.id;
        const mark = marks[gid];
        const ms: Member[] = await tx.objectStore("members").index("group").getAll(gid);
        if (!mark) return { group, ms, rows: await ex.index("group").getAll(gid), win: undefined };
        const was = windows.value[gid]?.floor;
        const part =
          was !== undefined && was >= mark.floor
            ? { rows: await ex.index("ledger").getAll(range(gid, was)), floor: was }
            : await newest(tx, gid, mark, LOAD);
        // Our own changes show wherever they fall, loaded part or not: balances count on them.
        const rows = new Map([...part.rows, ...(await ex.index("local").getAll(gid))].map((e) => [e.id, e]));
        return { group, ms, rows: [...rows.values()], win: { v: mark.v, floor: part.floor, disk: mark.floor } };
      }),
  );
  batch(() => {
    const next = { g: { ...groups.value }, m: { ...members.value }, e: { ...expenses.value }, w: { ...windows.value } };
    for (const { group, ms, rows, win } of read) {
      const gid = group.id;
      next.g[gid] = group;
      next.m[gid] = ms;
      // Stored before multi-currency: these keys are missing, not null.
      next.e[gid] = rows.map((e) => (e.orig_currency === undefined ? { ...e, orig_currency: null, orig_amount: null, fx_rate: null } : e)).sort(byLedgerOrder);
      if (win) next.w[gid] = win;
      else delete next.w[gid];
    }
    groups.value = next.g;
    members.value = next.m;
    windows.value = next.w;
    expenses.value = next.e;
    for (const c of unsaved) apply(c);
  });
}

/** Adds entries below what's loaded. */
function extend(gid: string, rows: LocalExpense[], floor: string, disk: string) {
  batch(() => {
    const have = expenses.value[gid] ?? [];
    const ids = new Set(have.map((e) => e.id));
    expenses.value = { ...expenses.value, [gid]: [...have, ...rows.filter((e) => !ids.has(e.id))].sort(byLedgerOrder) };
    windows.value = { ...windows.value, [gid]: { ...windows.value[gid]!, floor, disk } };
  });
}

const loading = new Map<string, Promise<"ok" | "offline">>();

/** Loads the next older entries of a group. "offline": they aren't on this device and the server can't be reached. */
export function older(gid: string): Promise<"ok" | "offline"> {
  let p = loading.get(gid);
  if (!p) loading.set(gid, (p = loadOlder(gid).finally(() => loading.delete(gid))));
  return p;
}

async function loadOlder(gid: string): Promise<"ok" | "offline"> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const win = windows.value[gid];
    if (!win?.floor) return "ok";
    if (win.floor !== win.disk) {
      await serial(async () => {
        const cur = windows.value[gid];
        if (!cur || cur.floor === cur.disk) return;
        const part = await newest(await ro(), gid, { v: cur.v, floor: cur.disk }, LEDGER_PAGE, cur.floor);
        extend(gid, part.rows, part.floor, cur.disk);
      });
      return "ok";
    }
    const r = await api<ExpensePage>("GET", `/groups/${gid}/expenses?before=${win.floor}`);
    if (!r.ok) return "offline";
    const added = await serial(async () => {
      const tx = await rw();
      const marks = await readMarks(tx);
      const local = new Set(await tx.objectStore("expenses").index("local").getAllKeys(gid));
      const patch = addPage(local, marks[gid], win.floor, r.data);
      if (patch) {
        await writePatch(tx, gid, patch);
        await tx.objectStore("meta").put({ ...marks, [gid]: patch.mark }, "marks");
      }
      await tx.done;
      if (!patch) return false;
      if (windows.value[gid]?.floor === win.floor) extend(gid, patch.put, patch.mark.floor, patch.mark.floor);
      else await loadGroups([gid]);
      return true;
    });
    if (added) return "ok";
    // The group changed since our last sync: catch up, then ask again.
    await syncNow();
  }
  return "offline";
}

/** After a sync: groups left with few entries (deletions, mostly) get a page, so home's latest list is right. */
export async function topUp() {
  for (const [gid, w] of Object.entries(windows.value)) {
    const live = (expenses.value[gid] ?? []).filter((e) => e.deleted_at === null).length;
    if (w.floor && live < LEDGER_HEAD && (await older(gid)) === "offline") return;
  }
}

const hold = (e: Expense) => (opened.value = { ...opened.value, [e.id]: e });

/**
 * Makes one entry available to its form, wherever it is in the ledger, and keeps it there even if
 * a sync moves it out of the loaded part while the form is open.
 */
export async function openExpense(gid: string, eid: string): Promise<"ready" | "deleted" | "missing" | "offline"> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = (expenses.value[gid] ?? []).find((e) => e.id === eid) ?? (await serial(async () => (await ro()).objectStore("expenses").get(eid)));
    if (stored) {
      const copy = serverCopy(stored);
      if (copy && windows.value[gid]) hold(copy);
      return "ready";
    }
    const r = await api<Expense>("GET", `/expenses/${eid}`);
    if (!r.ok) return r.status === 404 ? "missing" : "offline";
    if (r.data.group_id !== gid) return "missing";
    if (r.data.deleted_at !== null) return "deleted";
    const win = windows.value[gid];
    if (win && r.data.version <= win.v) {
      hold(r.data);
      return "ready";
    }
    // Newer than our balances: catch up first, so edits start from a copy they include.
    await syncNow();
  }
  return "offline";
}

