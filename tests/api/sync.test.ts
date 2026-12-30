import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { uuidv7 } from "../../shared/id";
import { addExpense, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

describe("sync", () => {
  it("returns only what changed since the given version", async () => {
    const a = await user();
    const g = await newGroup(a);
    const e1 = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id]));
    const s1 = await syncAll(a);
    expect(s1.groups[0]!.expenses.map((e) => e.id)).toEqual([e1.id]);
    const cursor = s1.groups[0]!.cursor;
    expect(cursor).toBe(s1.groups[0]!.group.version);
    expect((await syncAll(a, { [g.id]: cursor })).groups).toEqual([]);
    const e2 = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id]));
    const s2 = await syncAll(a, { [g.id]: cursor });
    expect(s2.groups[0]!.expenses.map((e) => e.id)).toEqual([e2.id]);
    expect(s2.groups[0]!.members.length).toBe(1);
  });

  it("pages 200 expenses at a time in version order, including deleted ones", async () => {
    const a = await user();
    const g = await newGroup(a);
    const now = Date.now();
    // Seed 450 expenses directly for speed.
    const stmts = [];
    for (let i = 0; i < 450; i++) {
      const id = uuidv7();
      stmts.push(
        env.DB.prepare(
          `INSERT INTO expenses (id, group_id, kind, description, category, amount, spent_on, split_mode, split_input, created_by, updated_by, created_at, updated_at, deleted_at, version)
           VALUES (?1, ?2, 'expense', 'x', 'misc', 100, '2026-12-01', 'equal', '{}', ?3, ?3, ?4, ?4, ?5, ?6)`,
        ).bind(id, g.id, g.my_member_id, now, i % 10 === 0 ? now : null, i + 2),
        env.DB.prepare(`INSERT INTO expense_shares VALUES (?1, ?2, ?3, 100, 100)`).bind(id, g.my_member_id, g.id),
      );
    }
    stmts.push(env.DB.prepare(`UPDATE groups SET version = 451 WHERE id = ?1`).bind(g.id));
    await env.DB.batch(stmts);

    const seen: number[] = [];
    let since = 0;
    for (let page = 0; page < 5; page++) {
      const s = await syncAll(a, { [g.id]: since });
      const d = s.groups[0];
      if (!d) break;
      expect(d.expenses.length).toBeLessThanOrEqual(200);
      seen.push(...d.expenses.map((e) => e.version));
      since = d.cursor;
      if (!s.more) break;
    }
    expect(seen.length).toBe(450);
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
    expect(since).toBe(451);
  });

  it("sends groups missing from the request from version 0, and lists groups we can't see as gone", async () => {
    const a = await user();
    const b = await user();
    const g = await newGroup(a);
    await joinGroup(b, g);
    const stranger = await newGroup(a, "private");
    const s = await syncAll(b, { [stranger.id]: 3 });
    expect(s.groups.map((x) => x.group.id)).toEqual([g.id]);
    expect(s.gone).toEqual([stranger.id]);
    expect(s.me.id).toBe(b.userId);
  });
});
