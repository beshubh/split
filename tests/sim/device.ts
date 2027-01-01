/**
 * A device and the people around it, driven at random. The device stores and shows entries through
 * shared/replica.ts, the code the app runs; requests and answers are separate steps, so edits,
 * other people's changes and syncs land between them the way they do on a slow connection.
 *
 * After every step: the balances on screen must be what you'd get by adding up the server's
 * history as of the last sync with this device's own changes in it, and the loaded part of the
 * ledger must match that history with no gaps.
 */
import type { Expense, Share } from "../../shared/api";
import { absorb, addPage, type Delta, isLocal, ledgerKey, type LocalExpense, type Mark, type Page, type Patch, serverCopy, shownBalances, writeLocal } from "../../shared/replica";

export type Body = Pick<Expense, "id" | "spent_on" | "amount" | "shares">;
export type Answer = { ok: true; row: Expense } | { ok: false; current: Expense | null };

export interface Server {
  members: string[];
  create(b: Body): Promise<Answer>;
  update(b: Body, base: number): Promise<Answer>;
  remove(id: string, base: number): Promise<Answer>;
  pull(v: number, waiting: string[]): Promise<{ delta: Delta; balances: Record<string, number> } | null>;
  page(before: string): Promise<Page>;
  /** The whole history, deleted entries included, and the group's version. */
  history(): Promise<{ version: number; rows: Expense[] }>;
}

/** Repeatable randomness (mulberry32). */
export function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return Math.floor((((z ^ (z >>> 14)) >>> 0) / 4294967296) * n);
  };
}

interface Op {
  t: "create" | "update" | "delete";
  body: Body;
  base: number;
  tried: boolean;
}

export interface Tally {
  checks: number;
  waiting: number;
  diffs: number;
  resets: number;
  stale: number;
  pages: number;
  conflicts: number;
}
export const tally = (): Tally => ({ checks: 0, waiting: 0, diffs: 0, resets: 0, stale: 0, pages: 0, conflicts: 0 });

const TEMPLATE = {
  kind: "expense", description: "x", category: "misc", split_mode: "exact", split_input: "{}", created_by: "", updated_by: "",
  updated_at: 0, deleted_at: null, orig_currency: null, orig_amount: null, fx_rate: null,
} as const;

const effects = (members: string[], rows: Iterable<Expense>) => {
  const out: Record<string, number> = Object.fromEntries(members.map((m) => [m, 0]));
  for (const r of rows) if (r.deleted_at === null) for (const s of r.shares) out[s.member_id]! += s.paid - s.owed;
  return out;
};

export async function simulate(server: Server, gid: string, rnd: (n: number) => number, newId: () => string, steps: number, count: Tally) {
  const rows = new Map<string, LocalExpense>();
  const outbox: Op[] = [];
  let mark: Mark | undefined;
  let balances: Record<string, number> = {};
  /** The server's history at the version the device last synced to. */
  let truth: { version: number; rows: Expense[] } = { version: 0, rows: [] };
  /** Up to two at once, answered in any order: two tabs share what's stored. */
  const pulling: { sent: { v: number; waiting: Set<string> }; got: NonNullable<Awaited<ReturnType<Server["pull"]>>>; truth: typeof truth }[] = [];
  let sending: { op: Op; answer: Answer } | null = null;
  let paging: { before: string; page: Page } | null = null;
  let clock = 1;

  const day = () => `2026-${String(1 + rnd(4)).padStart(2, "0")}-${String(1 + rnd(28)).padStart(2, "0")}`;
  const body = (id: string): Body => {
    const amount = 100 + rnd(900);
    const payer = server.members[rnd(server.members.length)]!;
    const who = server.members.filter(() => rnd(3) > 0);
    if (!who.length) who.push(payer);
    const each = Math.floor(amount / who.length);
    const shares = new Map<string, Share>(who.map((m, i) => [m, { member_id: m, paid: 0, owed: i ? each : amount - each * (who.length - 1) }]));
    shares.set(payer, { member_id: payer, owed: shares.get(payer)?.owed ?? 0, paid: amount });
    return { id, spent_on: day(), amount, shares: [...shares.values()] };
  };

  const write = (next: LocalExpense) => {
    const row = writeLocal(rows.get(next.id), next, mark);
    if (row) rows.set(next.id, row);
    else rows.delete(next.id);
  };
  const patch = (p: Patch) => {
    if (p.clear) rows.clear();
    for (const id of p.drop) rows.delete(id);
    for (const e of p.put) rows.set(e.id, e);
    mark = p.mark;
  };

  /** Folds an edit into an unsent one on the same entry, as commit.ts does. */
  const queue = (op: Op) => {
    const i = outbox.findLastIndex((o) => o.body.id === op.body.id);
    const prev = outbox[i];
    if (!prev || prev.tried) return void outbox.push(op);
    if (prev.t === "create" && op.t === "delete") {
      outbox.splice(i, 1);
      rows.delete(op.body.id);
    } else outbox[i] = { ...op, t: prev.t === "create" ? "create" : op.t, base: prev.base };
  };

  const step = {
    async others() {
      const live = (await server.history()).rows.filter((r) => r.deleted_at === null);
      const r = live[rnd(live.length)];
      if (!r || rnd(3) === 0) await server.create(body(newId()));
      else if (rnd(2)) await server.update(body(r.id), r.version);
      else await server.remove(r.id, r.version);
    },
    edit() {
      const live = [...rows.values()].filter((r) => r.deleted_at === null && !r.conflict);
      const cur = live[rnd(live.length)];
      if (!cur || rnd(3) === 0) {
        const b = body(newId());
        write({ ...TEMPLATE, ...b, group_id: gid, created_at: clock++, version: 0, pending: true });
        return queue({ t: "create", body: b, base: 0, tried: false });
      }
      if (rnd(3) === 0) {
        write({ ...cur, deleted_at: clock++, pending: true });
        return queue({ t: "delete", body: cur, base: cur.version, tried: false });
      }
      const b = body(cur.id);
      write({ ...cur, ...b, pending: true });
      queue({ t: "update", body: b, base: cur.version, tried: false });
    },
    async send() {
      const op = outbox[0];
      if (sending || !op) return;
      op.tried = true;
      const base = op.base || (rows.get(op.body.id)?.version ?? 0);
      const answer: Answer =
        op.t !== "create" && base === 0 ? { ok: false, current: null } : op.t === "create" ? await server.create(op.body) : op.t === "update" ? await server.update(op.body, base) : await server.remove(op.body.id, base);
      sending = { op, answer };
    },
    answered() {
      if (!sending) return;
      const { op, answer } = sending;
      sending = null;
      outbox.splice(outbox.indexOf(op), 1);
      const local = rows.get(op.body.id);
      if (answer.ok) {
        const queued = outbox.some((o) => o.body.id === op.body.id);
        return write(queued && local ? { ...local, version: answer.row.version } : answer.row);
      }
      count.conflicts++;
      if (local) write({ ...local, conflict: true, pending: false });
      theirs.set(op.body.id, answer.current);
    },
    /** Settles a conflict, as settleConflict does. */
    decide() {
      const c = [...rows.values()].find((r) => r.conflict && !outbox.some((o) => o.body.id === r.id));
      if (!c) return;
      const base = serverCopy(c);
      const told = theirs.get(c.id) ?? null;
      const now = told && !(base && base.version > told.version) ? told : base;
      if (!now) return void rows.delete(c.id);
      if (now.deleted_at !== null || rnd(2)) return write(now);
      const b = body(c.id);
      write({ ...now, ...b, pending: true });
      queue({ t: "update", body: b, base: now.version, tried: false });
    },
    async ask() {
      if (pulling.length === 2) return;
      const sent = { v: mark?.v ?? 0, waiting: new Set([...rows.values()].filter(isLocal).map((r) => r.id)) };
      const got = await server.pull(sent.v, [...sent.waiting]);
      if (got) pulling.push({ sent, got, truth: await server.history() });
    },
    synced() {
      const [p] = pulling.splice(rnd(pulling.length), 1);
      if (!p) return;
      const out = absorb([...rows.values()].filter((r) => isLocal(r) || rnd(2)), mark, p.got.delta, p.sent);
      if (!out) return void count.stale++;
      if (p.got.delta.reset) count.resets++;
      else count.diffs++;
      patch(out);
      balances = p.got.balances;
      truth = p.truth;
    },
    async scroll() {
      if (mark?.floor && !paging) paging = { before: mark.floor, page: await server.page(mark.floor) };
    },
    scrolled() {
      if (!paging) return;
      const { before, page } = paging;
      paging = null;
      const out = addPage(new Set([...rows.values()].filter(isLocal).map((r) => r.id)), mark, before, page);
      if (!out) return void count.stale++;
      count.pages++;
      patch(out);
    },
  };
  const theirs = new Map<string, Expense | null>();

  const check = () => {
    if (!mark) return;
    count.checks++;
    const local = [...rows.values()].filter(isLocal);
    if (local.length) count.waiting++;
    const mine = new Set(local.map((r) => r.id));
    const all = [...truth.rows.filter((r) => !mine.has(r.id)), ...local];
    const shown = shownBalances(server.members.map((id) => ({ id, balance: balances[id]! })), [...rows.values()], true);
    const want = effects(server.members, all);
    for (const m of server.members) if (shown[m] !== want[m]) throw new Error(`balance of ${m}: shows ${shown[m]}, should be ${want[m]}`);
    if (Object.values(shown).reduce((a, b) => a + b, 0) !== 0) throw new Error("balances don't add up to zero");
    const list = (rs: Expense[]) => rs.map((r) => `${ledgerKey(r)}@${r.version}`).sort().join("\n");
    const loaded = list([...rows.values()].filter((r) => !isLocal(r)));
    const part = list(truth.rows.filter((r) => r.deleted_at === null && !mine.has(r.id) && ledgerKey(r) >= mark!.floor));
    if (loaded !== part) throw new Error(`the loaded part of the ledger doesn't match the server:\n${loaded}\n---\n${part}`);
    for (const r of local) {
      const s = truth.rows.find((x) => x.id === r.id);
      if ((r.base?.version ?? 0) !== (s?.version ?? 0)) throw new Error(`base of ${r.id}: has ${r.base?.version}, should be ${s?.version}`);
    }
  };

  const names = ["others", "others", "others", "edit", "edit", "edit", "send", "send", "answered", "answered", "ask", "ask", "synced", "synced", "scroll", "scrolled", "decide"] as const;
  for (let i = 0; i < steps; i++) {
    await step[names[rnd(names.length)]!]();
    check();
  }

  // Back online, everything sent and settled: the screen shows exactly what the server has.
  for (let i = 0; i < 200; i++) {
    for (const s of ["synced", "scrolled", "answered", "send", "answered", "decide"] as const) {
      await step[s]();
      check();
    }
    await step.ask();
    while (pulling.length) step.synced();
    check();
    if (!outbox.length && !sending && ![...rows.values()].some(isLocal)) break;
  }
  const end = await server.history();
  const left = [...rows.values()].filter(isLocal);
  if (left.length || outbox.length) throw new Error(`still waiting after syncing: ${JSON.stringify(left)}`);
  if (mark?.v !== end.version) throw new Error(`stopped at version ${mark?.v}, server is at ${end.version}`);
  const want = effects(server.members, end.rows);
  for (const m of server.members) if (balances[m] !== want[m]) throw new Error(`stored balance of ${m}: ${balances[m]}, history says ${want[m]}`);
  while (mark!.floor) {
    await step.scroll();
    step.scrolled();
    check();
  }
  if (rows.size !== end.rows.filter((r) => r.deleted_at === null).length) throw new Error("scrolling to the end didn't load everything");
}
