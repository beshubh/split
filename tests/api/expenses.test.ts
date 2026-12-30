import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Activity, Expense } from "../../shared/api";
import { balances } from "../../shared/balances";
import { uuidv7 } from "../../shared/id";
import { split, toShares } from "../../shared/splits";
import { addExpense, addName, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

const count = async (sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).first<number>("n"))!;

describe("expenses", () => {
  it("₹100 split 3 ways is 33.34 / 33.33 / 33.33 and the group nets to zero", async () => {
    const a = await user("asha");
    const g = await newGroup(a);
    const b = await addName(a, g.id, "bo");
    const c = await addName(a, g.id, "cy");
    const r = split(10000, "equal", { [g.my_member_id]: 1, [b]: 1, [c]: 1 });
    if (!r.ok) throw new Error(r.error);
    const e = await addExpense(a, g.id, { ...expenseBody(g.my_member_id, []), amount: 10000, shares: toShares({ [g.my_member_id]: 10000 }, r.owed) });
    expect(e.shares.map((s) => s.owed).sort()).toEqual([3333, 3333, 3334]);
    const s = await syncAll(a);
    const bal = balances(s.groups[0]!.expenses);
    expect(Object.values(bal).reduce((x, y) => x + y, 0)).toBe(0);
  });

  it("replaying the same request creates no duplicate", async () => {
    const a = await user();
    const g = await newGroup(a);
    const body = expenseBody(g.my_member_id, [g.my_member_id]);
    const first = await a.req<Expense>("POST", `/groups/${g.id}/expenses`, body);
    const again = await a.req<Expense>("POST", `/groups/${g.id}/expenses`, body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(await count("SELECT count(*) n FROM expenses WHERE group_id = ?", g.id)).toBe(1);
    expect(await count("SELECT count(*) n FROM activity WHERE group_id = ? AND action = 'expense.create'", g.id)).toBe(1);

    const upd = { ...body, mutation_id: uuidv7(), description: "edited", base_version: first.body.version };
    const u1 = await a.req<Expense>("PUT", `/expenses/${body.id}`, upd);
    const u2 = await a.req<Expense>("PUT", `/expenses/${body.id}`, upd);
    expect(u1.status).toBe(200);
    expect(u2.status).toBe(200);
    expect(u2.body.version).toBe(u1.body.version);
  });

  it("replaying a create against another group is refused", async () => {
    const a = await user();
    const g1 = await newGroup(a);
    const g2 = await newGroup(a, "other");
    const body = expenseBody(g1.my_member_id, [g1.my_member_id]);
    await addExpense(a, g1.id, body);
    const r = await a.req("POST", `/groups/${g2.id}/expenses`, { ...body, shares: [{ member_id: g2.my_member_id, paid: 900, owed: 900 }] });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("duplicate_mutation");
  });

  it("someone else's mutation id is refused", async () => {
    const a = await user();
    const b = await user();
    const g = await newGroup(a);
    await joinGroup(b, g);
    const body = expenseBody(g.my_member_id, [g.my_member_id]);
    await addExpense(a, g.id, body);
    const r = await b.req("POST", `/groups/${g.id}/expenses`, { ...expenseBody(g.my_member_id, [g.my_member_id]), mutation_id: body.mutation_id });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("duplicate_mutation");
  });

  it("two people editing the same expense: the second gets a conflict with the server copy", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    const bm = await joinGroup(b, g);
    const body = expenseBody(g.my_member_id, [g.my_member_id, bm], 1000);
    const e = await addExpense(a, g.id, body);
    const ea = await a.req<Expense>("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), description: "asha's edit", base_version: e.version });
    expect(ea.status).toBe(200);
    const eb = await b.req("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), description: "bo's edit", base_version: e.version });
    expect(eb.status).toBe(409);
    expect(eb.body.error.code).toBe("conflict");
    expect(eb.body.error.current!.description).toBe("asha's edit");
    // Bo keeps his version and resubmits on top of the server copy.
    const again = await b.req<Expense>("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), description: "bo's edit", base_version: eb.body.error.current!.version });
    expect(again.status).toBe(200);
    expect(again.body.description).toBe("bo's edit");
    const hist = await a.req<{ items: Activity[] }>("GET", `/groups/${g.id}/activity`);
    const edits = hist.body.items.filter((x) => x.action === "expense.update");
    expect(edits.length).toBe(2);
    expect(JSON.parse(edits[0]!.detail).before.description).toBe("asha's edit");
  });

  it("deletes softly, keeps shares, and refuses edits to a deleted expense", async () => {
    const a = await user();
    const g = await newGroup(a);
    const body = expenseBody(g.my_member_id, [g.my_member_id]);
    const e = await addExpense(a, g.id, body);
    const d = await a.req<Expense>("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: e.version });
    expect(d.status).toBe(200);
    expect(d.body.deleted_at).not.toBeNull();
    expect(d.body.shares.length).toBe(1);
    const r = await a.req("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), base_version: d.body.version });
    expect(r.status).toBe(409);
    const s = await syncAll(a);
    expect(s.groups[0]!.expenses.find((x) => x.id === e.id)!.deleted_at).not.toBeNull();
  });

  it("a stale delete is a conflict", async () => {
    const a = await user();
    const g = await newGroup(a);
    const body = expenseBody(g.my_member_id, [g.my_member_id]);
    const e = await addExpense(a, g.id, body);
    await a.req("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), amount: 900, base_version: e.version });
    const r = await a.req("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: e.version });
    expect(r.status).toBe(409);
    expect(r.body.error.current!.deleted_at).toBeNull();
  });

  it("records settlements on the same ledger", async () => {
    const a = await user();
    const g = await newGroup(a);
    const rahul = await addName(a, g.id, "Rahul");
    await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id, rahul], 1000));
    await addExpense(a, g.id, {
      ...expenseBody(rahul, [g.my_member_id], 500),
      kind: "settlement",
      split_mode: "exact",
      description: "",
      shares: [{ member_id: rahul, paid: 500, owed: 0 }, { member_id: g.my_member_id, paid: 0, owed: 500 }],
    });
    const s = await syncAll(a);
    expect(balances(s.groups[0]!.expenses)).toEqual({ [g.my_member_id]: 0, [rahul]: 0 });
  });

  it("the server reruns the rules", async () => {
    const a = await user();
    const g = await newGroup(a);
    const bad = [
      { amount: "900" },
      { amount: 900.5 },
      { amount: 1e13 },
      { spent_on: "2026-02-31" },
      { description: "" },
      { shares: [{ member_id: g.my_member_id, paid: 900, owed: 899 }] },
      { shares: [{ member_id: uuidv7(), paid: 900, owed: 900 }] },
      { kind: "settlement" },
    ];
    for (const over of bad) {
      const r = await a.req("POST", `/groups/${g.id}/expenses`, expenseBody(g.my_member_id, [g.my_member_id], 900, over));
      expect(r.status, JSON.stringify(over)).toBe(400);
    }
    expect(await count("SELECT count(*) n FROM expenses WHERE group_id = ?", g.id)).toBe(0);
  });

  it("activity pages 50 at a time, newest first", async () => {
    const a = await user();
    const g = await newGroup(a);
    for (let i = 0; i < 55; i++) await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id], 100 + i));
    const p1 = await a.req<{ items: Activity[]; next_before: number }>("GET", `/groups/${g.id}/activity`);
    expect(p1.body.items.length).toBe(50);
    expect(p1.body.next_before).not.toBeNull();
    const p2 = await a.req<{ items: Activity[]; next_before: number | null }>("GET", `/groups/${g.id}/activity?before=${p1.body.next_before}`);
    expect(p2.body.items.length).toBeGreaterThan(0);
    expect(p2.body.items.length).toBeLessThan(50);
    expect(p2.body.items.every((x) => x.created_at < p1.body.next_before)).toBe(true);
    expect(p2.body.next_before).toBeNull();
  });
});
