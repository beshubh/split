import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Expense, ExpensePage, FriendExpenses, Group, SyncResult } from "../../shared/api";
import { LEDGER_HEAD, LEDGER_PAGE, SYNC_DIFF_MAX } from "../../shared/constants";
import { uuidv7 } from "../../shared/id";
import { ledgerKey } from "../../shared/replica";
import * as db from "../../worker/db";
import { type Answer, type Body, random, type Server, simulate, tally } from "../sim/device";
import { addExpense, addName, type Client, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

afterEach(() => void vi.restoreAllMocks());

const stored = async (gid: string) =>
  Object.fromEntries((await env.DB.prepare(`SELECT id, balance FROM members WHERE group_id = ?1`).bind(gid).all<{ id: string; balance: number }>()).results.map((m) => [m.id, m.balance]));
const summed = async (gid: string) => {
  const { results } = await env.DB.prepare(
    `SELECT m.id, COALESCE((SELECT SUM(s.paid - s.owed) FROM expense_shares s JOIN expenses e ON e.id = s.expense_id WHERE s.member_id = m.id AND e.deleted_at IS NULL), 0) AS balance
       FROM members m WHERE m.group_id = ?1`,
  ).bind(gid).all<{ id: string; balance: number }>();
  return Object.fromEntries(results.map((m) => [m.id, m.balance]));
};
const groupRow = (gid: string) => env.DB.prepare(`SELECT version, balance_version FROM groups WHERE id = ?1`).bind(gid).first<{ version: number; balance_version: number | null }>();
const counts = (gid: string) =>
  env.DB.prepare(
    `SELECT (SELECT count(*) FROM expenses WHERE group_id = ?1) AS e, (SELECT count(*) FROM expense_shares WHERE group_id = ?1) AS s, (SELECT count(*) FROM activity WHERE group_id = ?1) AS a, (SELECT count(*) FROM mutations) AS m,
            (SELECT version FROM groups WHERE id = ?1) AS v`,
  ).bind(gid).first();
const sync2 = async (c: Client, groups: Record<string, number> = {}, waiting: string[] = []) => {
  const r = await c.req<SyncResult>("POST", "/sync", { v: 2, groups, waiting });
  expect(r.status).toBe(200);
  return r.body;
};
const change = (c: Client, e: Expense, over: Record<string, unknown>) =>
  c.req<Expense>("PUT", `/expenses/${e.id}`, { ...e, mutation_id: uuidv7(), base_version: e.version, ...over });
const remove = (c: Client, e: Expense, base = e.version) => c.req<Expense>("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: base });

/** Entries written straight to the tables, as they were before balances were stored. */
async function seed(gid: string, payer: string, people: string[], n: number, day = (i: number) => `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`) {
  const from = (await groupRow(gid))!.version;
  for (let at = 0; at < n; at += 200) {
    const stmts = [];
    for (let i = at; i < Math.min(n, at + 200); i++) {
      const id = uuidv7();
      stmts.push(
        env.DB.prepare(
          `INSERT INTO expenses (id, group_id, kind, description, category, amount, spent_on, split_mode, created_by, updated_by, created_at, updated_at, version)
           VALUES (?1, ?2, 'expense', ?3, 'misc', ?4, ?5, 'equal', ?6, ?6, ?7, ?7, ?8)`,
        ).bind(id, gid, `old ${i}`, 100 * people.length, day(i), payer, 1_700_000_000_000 + i, from + i + 1),
        ...people.map((m) => env.DB.prepare(`INSERT INTO expense_shares VALUES (?1, ?2, ?3, ?4, 100)`).bind(id, m, gid, m === payer ? 100 * people.length : 0)),
      );
    }
    await env.DB.batch(stmts);
  }
  await env.DB.prepare(`UPDATE groups SET version = ?2 WHERE id = ?1`).bind(gid, from + n).run();
}
const unfill = (gid: string) => env.DB.batch([env.DB.prepare(`UPDATE groups SET balance_version = NULL WHERE id = ?1`).bind(gid), env.DB.prepare(`UPDATE members SET balance = 0 WHERE group_id = ?1`).bind(gid)]);

describe("stored balances", () => {
  it("follow every create, edit, payment and delete, and retries and conflicts change nothing", async () => {
    const a = await user();
    const g = await newGroup(a);
    const me = g.my_member_id;
    const [bo, cy] = [await addName(a, g.id, "bo"), await addName(a, g.id, "cy")];
    const body = expenseBody(me, [me, bo, cy], 900);
    const e = await addExpense(a, g.id, body);
    expect(await stored(g.id)).toEqual({ [me]: 600, [bo]: -300, [cy]: -300 });
    expect((await a.req("POST", `/groups/${g.id}/expenses`, body)).status).toBe(200);
    expect(await stored(g.id)).toEqual({ [me]: 600, [bo]: -300, [cy]: -300 });

    const edited = (await change(a, e, { amount: 1000, shares: [{ member_id: bo, paid: 1000, owed: 400 }, { member_id: cy, paid: 0, owed: 600 }] })).body;
    expect(await stored(g.id)).toEqual({ [me]: 0, [bo]: 600, [cy]: -600 });
    expect((await change(a, e, { description: "late" })).status).toBe(409);
    expect((await remove(a, e)).status).toBe(409);
    expect(await stored(g.id)).toEqual({ [me]: 0, [bo]: 600, [cy]: -600 });

    await addExpense(a, g.id, expenseBody(cy, [bo], 600, { kind: "settlement", split_mode: "exact" }));
    expect(await stored(g.id)).toEqual({ [me]: 0, [bo]: 0, [cy]: 0 });
    expect((await remove(a, edited)).status).toBe(200);
    expect(await stored(g.id)).toEqual({ [me]: 0, [bo]: -600, [cy]: 600 });
    expect(await stored(g.id)).toEqual(await summed(g.id));
  });

  it("a write that wouldn't leave the group at zero is refused whole, for create, edit and delete", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const a = await user();
    const g = await newGroup(a);
    const me = g.my_member_id;
    const bo = await addName(a, g.id, "bo");
    const e = await addExpense(a, g.id, expenseBody(me, [me, bo], 1000));
    const ctx = [env.DB, a.userId] as const;
    const before = { rows: await counts(g.id), balances: await stored(g.id) };
    // Past the API's own checks, straight at the write: shares that don't add up.
    const lopsided = { ...expenseBody(me, [me], 500), kind: "expense" as const, split_mode: "exact" as const, shares: [{ member_id: me, paid: 500, owed: 100 }] };
    await expect(db.createExpense(...ctx, g.id, me, lopsided, uuidv7(), Date.now())).rejects.toThrow(/mutations\.balanced/);
    await expect(db.updateExpense(...ctx, me, e, { ...lopsided, id: e.id, base_version: e.version }, uuidv7(), Date.now())).rejects.toThrow(/mutations\.balanced/);
    expect({ rows: await counts(g.id), balances: await stored(g.id) }).toEqual(before);

    // History that itself doesn't add up can't be repaired by recomputing: still refused.
    await env.DB.prepare(`UPDATE expense_shares SET owed = owed + 7 WHERE expense_id = ?1 AND member_id = ?2`).bind(e.id, bo).run();
    const f = await counts(g.id);
    expect((await a.req("POST", `/groups/${g.id}/expenses`, expenseBody(me, [me, bo], 300))).status).toBe(201);
    await env.DB.prepare(`UPDATE members SET balance = balance + 1 WHERE id = ?1`).bind(bo).run();
    const r = await a.req("POST", `/groups/${g.id}/expenses`, expenseBody(me, [me, bo], 300));
    expect(r.status).toBe(500);
    expect((await counts(g.id)) as { e: number }).toMatchObject({ e: (f as { e: number }).e + 1 });
  });

  it("a write into a group whose balances were wrong repairs them first, then goes through once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const a = await user();
    const g = await newGroup(a);
    const bo = await addName(a, g.id, "bo");
    await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id, bo], 1000));
    await env.DB.prepare(`UPDATE members SET balance = balance + 50 WHERE id = ?1`).bind(bo).run();
    await addExpense(a, g.id, expenseBody(bo, [g.my_member_id, bo], 400));
    expect(await stored(g.id)).toEqual({ [g.my_member_id]: 300, [bo]: -300 });
    expect(await stored(g.id)).toEqual(await summed(g.id));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("write refused"), { groupId: g.id });
  });

  it("only people at zero can be removed, by the stored balance", async () => {
    const a = await user();
    const g = await newGroup(a);
    const bo = await addName(a, g.id, "bo");
    await seed(g.id, g.my_member_id, [g.my_member_id, bo], 3);
    await unfill(g.id);
    expect((await a.req("DELETE", `/groups/${g.id}/members/${bo}`, { mutation_id: uuidv7() })).body).toMatchObject({ error: { code: "balance_not_zero" } });
    await addExpense(a, g.id, expenseBody(bo, [g.my_member_id], 300, { kind: "settlement", split_mode: "exact" }));
    expect((await a.req("DELETE", `/groups/${g.id}/members/${bo}`, { mutation_id: uuidv7() })).status).toBe(200);
  });
});

describe("filling and checking balances", () => {
  const LIMITS = { maxGroups: 3, maxRows: 1e9, recheck: false, everyMs: 20 * 3600_000 };

  it("fills old groups a few at a time, and a reader fills the one it needs first", async () => {
    const a = await user();
    const gs: Group[] = [];
    for (let i = 0; i < 5; i++) {
      const g = await newGroup(a, `old ${i}`);
      await seed(g.id, g.my_member_id, [g.my_member_id, await addName(a, g.id, "bo")], 10);
      await unfill(g.id);
      gs.push(g);
    }
    await db.groupLedger(env.DB, gs[4]!.id);
    expect(await stored(gs[4]!.id)).toEqual(await summed(gs[4]!.id));
    const left = async () => (await Promise.all(gs.map((g) => groupRow(g.id)))).filter((g) => g!.balance_version === null).length;
    expect(await left()).toBe(4);
    expect(await db.checkBalances(env.DB, Date.now(), LIMITS)).toMatchObject({ groups: 3, drifted: 0 });
    expect(await left()).toBe(1);
    // A tight row budget still makes progress, one group a run.
    await unfill(gs[0]!.id);
    expect(await db.checkBalances(env.DB, Date.now(), { ...LIMITS, maxRows: 1 })).toMatchObject({ groups: 1 });
    await db.checkBalances(env.DB, Date.now(), LIMITS);
    for (const g of gs) expect(await stored(g.id)).toEqual(await summed(g.id));
    // Filling isn't a change anyone has to sync.
    expect((await groupRow(gs[1]!.id))!.version).toBe((await groupRow(gs[1]!.id))!.balance_version);
  });

  it("doesn't correct from a reading that a write has overtaken", async () => {
    const a = await user();
    const g = await newGroup(a);
    const bo = await addName(a, g.id, "bo");
    await seed(g.id, g.my_member_id, [g.my_member_id, bo], 5);
    await unfill(g.id);
    let raced = false;
    const racing = { prepare: env.DB.prepare.bind(env.DB), batch: async (s: D1PreparedStatement[]) => {
      const r = await env.DB.batch(s);
      // Right after the group was read: someone adds an expense.
      if (!raced) {
        raced = true;
        await addExpense(a, g.id, expenseBody(bo, [g.my_member_id, bo], 400));
      }
      return r;
    } } as unknown as D1Database;
    await db.fillGroups(racing, [g.id], Date.now());
    expect(await stored(g.id)).toEqual(await summed(g.id));
    expect((await groupRow(g.id))!.balance_version).toBe((await groupRow(g.id))!.version);
  });

  it("corrects drift that still adds up to zero, tells devices, and checks a group at most once a night", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.prepare(`UPDATE groups SET balance_version = version, balances_checked_at = ?1`).bind(Date.now()).run();
    const a = await user();
    const g = await newGroup(a);
    const bo = await addName(a, g.id, "bo");
    await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id, bo], 1000));
    const good = await stored(g.id);
    const drift = () => env.DB.batch([[g.my_member_id, 70], [bo, -70]].map(([id, n]) => env.DB.prepare(`UPDATE members SET balance = balance + ?2 WHERE id = ?1`).bind(id, n)));
    await drift();
    const v = (await groupRow(g.id))!.version;
    const night = { ...LIMITS, recheck: true };
    expect((await db.checkBalances(env.DB, Date.now(), LIMITS)).groups).toBe(0);
    expect(await db.checkBalances(env.DB, Date.now(), night)).toMatchObject({ groups: 1, drifted: 2 });
    expect(await stored(g.id)).toEqual(good);
    expect((await groupRow(g.id))!.version).toBe(v + 1);
    await addExpense(a, g.id, expenseBody(bo, [bo], 10));
    expect((await db.checkBalances(env.DB, Date.now(), night)).groups).toBe(0);
    expect((await db.checkBalances(env.DB, Date.now() + 21 * 3600_000, night)).groups).toBe(1);
    expect((await db.checkBalances(env.DB, Date.now() + 42 * 3600_000, night)).groups).toBe(0);
  });
});

describe("sync for devices that hold part of the history", () => {
  it("starts with balances and the newest entries, then sends only what changed", async () => {
    const a = await user();
    const g = await newGroup(a);
    const bo = await addName(a, g.id, "bo");
    await seed(g.id, g.my_member_id, [g.my_member_id, bo], 80);
    await unfill(g.id);
    const s = (await sync2(a)).groups[0]!;
    expect(s).toMatchObject({ reset: true, cursor: s.group.version });
    expect(s.expenses).toHaveLength(LEDGER_HEAD);
    expect(s.floor).toBe(ledgerKey(s.expenses.reduce((x, y) => (ledgerKey(x) < ledgerKey(y) ? x : y))));
    expect(Object.fromEntries(s.members.map((m) => [m.id, m.balance]))).toEqual(await summed(g.id));
    expect(s.group.touched_at).toBe(1_700_000_000_079);
    expect((await sync2(a, { [g.id]: s.cursor })).groups).toEqual([]);

    const e = await addExpense(a, g.id, expenseBody(bo, [g.my_member_id, bo], 500));
    const d = (await sync2(a, { [g.id]: s.cursor })).groups[0]!;
    expect(d).toMatchObject({ reset: false, cursor: e.version });
    expect(d.expenses.map((x) => x.id)).toEqual([e.id]);
    expect(Object.fromEntries(d.members.map((m) => [m.id, m.balance]))).toEqual(await summed(g.id));
  });

  it("after too many changes starts over, with the server's copies of entries being edited", async () => {
    const a = await user();
    const g = await newGroup(a);
    const old = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id], 100, { spent_on: "2020-01-01" }));
    const gone = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id], 100, { spent_on: "2020-01-02" }));
    await remove(a, gone);
    const other = await newGroup(a, "other");
    const elsewhere = await addExpense(a, other.id, expenseBody(other.my_member_id, [other.my_member_id], 100));
    const v = (await groupRow(g.id))!.version;
    await seed(g.id, g.my_member_id, [g.my_member_id], SYNC_DIFF_MAX);
    const own = async () => (await sync2(a, { [g.id]: v, [other.id]: (await groupRow(other.id))!.version }, [old.id, gone.id, elsewhere.id])).groups.find((x) => x.group.id === g.id)!;
    expect(await own()).toMatchObject({ reset: false });
    await seed(g.id, g.my_member_id, [g.my_member_id], 1);
    const s = await own();
    expect(s.reset).toBe(true);
    expect(s.expenses).toHaveLength(LEDGER_HEAD + 2);
    expect(s.expenses.find((e) => e.id === gone.id)!.deleted_at).not.toBeNull();
    expect(s.expenses.some((e) => e.id === old.id)).toBe(true);
  });

  it("still gives app copies that haven't updated the whole history", async () => {
    const a = await user();
    const g = await newGroup(a);
    await seed(g.id, g.my_member_id, [g.my_member_id], 60);
    expect((await syncAll(a)).groups[0]!.expenses).toHaveLength(60);
  });
});

describe("pages of history", () => {
  const page = (c: Client, gid: string, before = "") => c.req<ExpensePage>("GET", `/groups/${gid}/expenses${before && `?before=${before}`}`);

  it("walks the whole ledger in order with no gaps or repeats, whatever is added at the top", async () => {
    const a = await user();
    const g = await newGroup(a);
    await seed(g.id, g.my_member_id, [g.my_member_id], 130);
    const want = (await syncAll(a)).groups[0]!.expenses.map(ledgerKey).sort().reverse();
    const got: string[] = [];
    let before = "";
    do {
      const p = (await page(a, g.id, before)).body;
      expect(p.expenses.length).toBeLessThanOrEqual(LEDGER_PAGE);
      got.push(...p.expenses.map(ledgerKey));
      before = p.floor;
      await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id], 5, { spent_on: "2030-01-01" }));
    } while (before);
    expect(got).toEqual(want);
  });

  it("is only for people in the group, and single entries too", async () => {
    const [a, b] = [await user(), await user()];
    const g = await newGroup(a);
    const e = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id]));
    expect((await a.req<Expense>("GET", `/expenses/${e.id}`)).body).toEqual(e);
    expect((await page(a, g.id, "nonsense")).status).toBe(400);
    for (const path of [`/groups/${g.id}/expenses`, `/expenses/${e.id}`, `/expenses/${uuidv7()}`]) expect((await b.req("GET", path)).status).toBe(404);
  });
});

describe("a friend's history", () => {
  const friend = (c: Client, id: string, before = "") => c.req<FriendExpenses>("GET", `/friends/${id}/expenses${before && `?before=${before}`}`);
  const walk = async (c: Client, id: string) => {
    const out: Expense[] = [];
    let pages = 0;
    for (let next: string | null = ""; next !== null; pages++) {
      const r = await friend(c, id, next);
      expect(r.status).toBe(200);
      expect(r.body.expenses.length).toBeLessThanOrEqual(LEDGER_PAGE);
      if (r.body.next !== null && next) expect(r.body.next < next).toBe(true);
      out.push(...r.body.expenses);
      next = r.body.next;
    }
    return { out, pages };
  };

  it("merges the groups you share, newest first, leaving out entries without both of you", async () => {
    const [a, b] = [await user("asha"), await user("bo")];
    const want: string[] = [];
    for (let i = 0; i < 3; i++) {
      const g = await newGroup(a, `shared ${i}`);
      const bo = await joinGroup(b, g);
      const cy = await addName(a, g.id, "cy");
      // One dense, one where they rarely meet, one in between.
      await seed(g.id, g.my_member_id, [g.my_member_id, bo], [90, 2, 30][i]!);
      await seed(g.id, g.my_member_id, [g.my_member_id, cy], [10, 450, 200][i]!, (n) => `2025-${String(1 + (n % 12)).padStart(2, "0")}-01`);
      await seed(g.id, g.my_member_id, [g.my_member_id, bo], 3, () => "2024-01-01");
      const all = (await env.DB.prepare(`SELECT id, spent_on, created_at FROM expenses e WHERE group_id = ?1 AND EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.member_id = ?2)`).bind(g.id, bo).all<{ id: string; spent_on: string; created_at: number }>()).results;
      want.push(...all.map(ledgerKey));
    }
    const { out } = await walk(a, b.userId);
    expect(out.map(ledgerKey)).toEqual(want.sort().reverse());
    expect((await walk(b, a.userId)).out.map(ledgerKey)).toEqual(want);
  });

  it("reads a bounded slice of each group through the ledger index, however long the history", async () => {
    const [a, b] = [await user("asha"), await user("bo")];
    const g = await newGroup(a);
    const bo = await joinGroup(b, g);
    const cy = await addName(a, g.id, "cy");
    const reads = async () => {
      const real = env.DB.batch.bind(env.DB);
      let n = 0;
      const spy = { ...env.DB, prepare: env.DB.prepare.bind(env.DB), batch: async (s: D1PreparedStatement[]) => {
        const r = await real(s);
        for (const x of r) n += x.meta.rows_read;
        return r;
      } } as unknown as D1Database;
      await db.friendExpenses(spy, a.userId, b.userId, null);
      return n;
    };
    await seed(g.id, g.my_member_id, [g.my_member_id, bo], 1, () => "2020-01-01");
    await seed(g.id, g.my_member_id, [g.my_member_id, cy], 300);
    const small = await reads();
    await seed(g.id, g.my_member_id, [g.my_member_id, cy], 1500);
    expect(await reads()).toBe(small);
    expect(small).toBeLessThan(1200);
    expect((await walk(a, b.userId)).out).toHaveLength(1);
  });

  it("knows people who haven't joined by their name in one group, and skips archived groups", async () => {
    const [a, b] = [await user("asha"), await user("bo")];
    const g = await newGroup(a);
    const cy = await addName(a, g.id, "cy");
    await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id, cy]));
    expect((await friend(a, cy)).body.expenses).toHaveLength(1);
    expect((await friend(b, cy)).status).toBe(404);
    expect((await friend(a, b.userId)).status).toBe(404);
    await a.req("PATCH", `/groups/${g.id}`, { mutation_id: uuidv7(), archived: true });
    expect((await friend(a, cy)).status).toBe(404);
  });
});

/** The same simulation as tests/unit/replica.test.ts, against the real routes and D1. */
describe("the offline simulation against the real server", () => {
  const sameShape = (body: Body) => ({ ...expenseBody("", [], 1), ...body, mutation_id: uuidv7(), split_mode: "exact", shares: body.shares });
  const answer = (r: { status: number; body: unknown }): Answer => {
    if (r.status < 300) return { ok: true, row: r.body as Expense };
    expect(r.status).toBe(409);
    return { ok: false, current: (r.body as { error: { current: Expense | null } }).error.current };
  };

  it.each([1, 2, 3, 4])("seed %i", { timeout: 60_000 }, async (seedNo) => {
    const a = await user("asha");
    const g = await newGroup(a);
    const people = [g.my_member_id, await addName(a, g.id, "bo"), await addName(a, g.id, "cy")];
    await seed(g.id, people[0]!, people, seedNo % 2 ? 60 : 230);
    await unfill(g.id);
    const rnd = random(seedNo);
    const server: Server = {
      members: people,
      create: async (b) => answer(await a.req("POST", `/groups/${g.id}/expenses`, sameShape(b))),
      update: async (b, base) => answer(await a.req("PUT", `/expenses/${b.id}`, { ...sameShape(b), base_version: base })),
      remove: async (id, base) => answer(await a.req("DELETE", `/expenses/${id}`, { mutation_id: uuidv7(), base_version: base })),
      async pull(v, waiting) {
        const d = (await sync2(a, { [g.id]: v }, waiting)).groups[0];
        return d ? { delta: d, balances: Object.fromEntries(d.members.map((m) => [m.id, m.balance])) } : null;
      },
      page: async (before) => (await a.req<ExpensePage>("GET", `/groups/${g.id}/expenses?before=${before}`)).body,
      async history() {
        const rows: Expense[] = [];
        for (let since = 0; ; ) {
          const d = (await syncAll(a, { [g.id]: since })).groups[0];
          if (!d) return { version: since, rows };
          rows.push(...d.expenses);
          since = d.cursor;
        }
      },
    };
    const count = tally();
    await simulate(server, g.id, rnd, uuidv7, 250, count);
    expect(count.checks).toBeGreaterThan(200);
    expect(await stored(g.id)).toEqual(await summed(g.id));
  });
});
