import { describe, expect, it } from "vitest";
import type { Expense } from "../../shared/api";
import { ledgerKey, parseLedgerKey } from "../../shared/replica";
import { type Answer, type Body, random, type Server, simulate, tally } from "../sim/device";

const GID = "g";
const MEMBERS = ["a", "b", "c", "d"];
const BASE = { group_id: GID, kind: "expense", description: "x", category: "misc", split_mode: "exact", split_input: "{}", created_by: "a", updated_by: "a", updated_at: 0, deleted_at: null, orig_currency: null, orig_amount: null, fx_rate: null } as const;

/** The server's side of the contract (worker/db.ts), with small pages so every path is hit often. */
function model(opts: { head: number; page: number; diff: number; breaks?: "waiting" | "floor" }): Server {
  const rows = new Map<string, Expense>();
  let version = 1;
  let now = 1_000;
  const balances: Record<string, number> = Object.fromEntries(MEMBERS.map((m) => [m, 0]));
  const move = (r: Expense | undefined, sign: number) => {
    if (r && r.deleted_at === null) for (const s of r.shares) balances[s.member_id]! += sign * (s.paid - s.owed);
  };
  const put = (next: Expense): Answer => {
    move(rows.get(next.id), -1);
    const row = { ...next, version: ++version };
    rows.set(row.id, row);
    move(row, 1);
    return { ok: true, row };
  };
  const fresh = (id: string, base: number) => {
    const r = rows.get(id);
    return r && r.deleted_at === null && r.version === base ? r : null;
  };
  const live = () => [...rows.values()].filter((r) => r.deleted_at === null).sort((x, y) => (ledgerKey(x) < ledgerKey(y) ? 1 : -1));
  const top = (list: Expense[], n: number) => ({ expenses: list.slice(0, n), floor: list.length > n ? ledgerKey(list[n - 1]!) : "" });
  return {
    members: MEMBERS,
    create: async (b: Body) => put({ ...BASE, ...b, created_at: now++, version: 0 }),
    update: async (b, base) => {
      const r = fresh(b.id, base);
      return r ? put({ ...r, ...b }) : { ok: false, current: rows.get(b.id) ?? null };
    },
    remove: async (id, base) => {
      const r = fresh(id, base);
      return r ? put({ ...r, deleted_at: now++ }) : { ok: false, current: rows.get(id) ?? null };
    },
    async pull(v, waiting) {
      if (v === version) return null;
      const changed = [...rows.values()].filter((r) => r.version > v);
      if (v && changed.length <= opts.diff) return { delta: { cursor: version, reset: false, floor: "", expenses: changed }, balances: { ...balances } };
      const head = top(live(), opts.head);
      const asked = opts.breaks === "waiting" ? [] : waiting.map((id) => rows.get(id)).filter((r) => r !== undefined);
      return { delta: { cursor: version, reset: true, floor: opts.breaks === "floor" ? "" : head.floor, expenses: [...head.expenses, ...asked] }, balances: { ...balances } };
    },
    page: async (before) => ({ version, ...top(live().filter((r) => ledgerKey(r) < before), opts.page) }),
    history: async () => ({ version, rows: [...rows.values()] }),
  };
}

const SMALL = { head: 8, page: 5, diff: 3 };
let ids = 0;
const run = async (seed: number, opts: Parameters<typeof model>[0], count = tally()) => {
  const rnd = random(seed);
  const server = model(opts);
  for (let i = 0; i < 25; i++) await server.create({ id: `s${ids++}`, spent_on: `2026-02-${String(1 + rnd(28)).padStart(2, "0")}`, amount: 100, shares: [{ member_id: "a", paid: 100, owed: 0 }, { member_id: "b", paid: 0, owed: 100 }] });
  await simulate(server, GID, rnd, () => `n${ids++}`, 120, count);
  return count;
};

describe("a device that holds part of the history", () => {
  it("shows the right balances and an unbroken ledger through 3,000 random offline histories", { timeout: 120_000 }, async () => {
    const count = tally();
    for (let seed = 1; seed <= 3000; seed++) {
      await run(seed, SMALL, count).catch((e: Error) => {
        throw new Error(`seed ${seed}: ${e.message}`);
      });
    }
    // Every path was really taken, and mostly with edits waiting.
    for (const n of Object.values(count)) expect(n).toBeGreaterThan(1000);
    expect(count.waiting / count.checks).toBeGreaterThan(0.5);
  });

  // If the server broke its side, would the simulation notice?
  it.each(["waiting", "floor"] as const)("catches a server that gets a reset's %s wrong", async (breaks) => {
    const all = Promise.all(Array.from({ length: 30 }, (_, i) => run(i + 1, { ...SMALL, breaks })));
    await expect(all).rejects.toThrow(/balance of|base of|doesn't match/);
  });
});

describe("ledger keys", () => {
  it("sort as the ledger does and survive a round trip", () => {
    const id = "01941b7e-0000-7000-8000-00000000000";
    const keys = [
      { spent_on: "2026-12-30", created_at: 9, id: `${id}1` },
      { spent_on: "2026-12-30", created_at: 1_798_000_000_000, id: `${id}1` },
      { spent_on: "2026-12-30", created_at: 1_798_000_000_000, id: `${id}2` },
      { spent_on: "2026-12-31", created_at: 1, id: `${id}0` },
    ];
    const text = keys.map(ledgerKey);
    expect([...text].sort()).toEqual(text);
    expect(text.map(parseLedgerKey)).toEqual(keys);
    for (const bad of ["", "2026-12-30", "x_y_z", `${text[0]}'`]) expect(parseLedgerKey(bad)).toBeNull();
  });
});
