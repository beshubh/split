/**
 * Non-members can't read or write a group through any route. One test per route.
 * Each runs as a stranger and as a former member.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Expense, Group } from "../../shared/api";
import { uuidv7 } from "../../shared/id";
import { addExpense, addName, type Client, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

let owner: Client;
let g: Group;
let e: Expense;
let body: ReturnType<typeof expenseBody>;
let rahul: string;
const outsiders: [string, Client][] = [];

beforeAll(async () => {
  owner = await user("owner");
  g = await newGroup(owner, "secret");
  rahul = await addName(owner, g.id, "Rahul");
  body = expenseBody(g.my_member_id, [g.my_member_id, rahul], 1000);
  e = await addExpense(owner, g.id, body);
  const stranger = await user("stranger");
  const former = await user("former");
  const fm = await joinGroup(former, g);
  expect((await former.req("DELETE", `/groups/${g.id}/members/${fm}`, { mutation_id: uuidv7() })).status).toBe(200);
  outsiders.push(["stranger", stranger], ["former member", former]);
});

const each = (name: string, fn: (c: Client) => Promise<void>) =>
  describe(name, () => {
    for (const i of [0, 1]) it(`as ${["stranger", "former member"][i]}`, async () => fn(outsiders[i]![1]));
  });

each("POST /sync", async (c) => {
  const s = await syncAll(c, { [g.id]: 0 });
  expect(s.groups.find((x) => x.group.id === g.id)).toBeUndefined();
  expect(s.gone).toContain(g.id);
  expect(JSON.stringify(s)).not.toContain(e.id);
});

each("PATCH /groups/:id", async (c) => {
  expect((await c.req("PATCH", `/groups/${g.id}`, { mutation_id: uuidv7(), name: "pwned" })).status).toBe(404);
});

each("POST /groups/:id/invite/rotate", async (c) => {
  expect((await c.req("POST", `/groups/${g.id}/invite/rotate`, { mutation_id: uuidv7() })).status).toBe(404);
});

each("POST /groups/:id/members", async (c) => {
  expect((await c.req("POST", `/groups/${g.id}/members`, { mutation_id: uuidv7(), id: uuidv7(), name: "x" })).status).toBe(404);
});

each("DELETE /groups/:id/members/:mid", async (c) => {
  expect((await c.req("DELETE", `/groups/${g.id}/members/${rahul}`, { mutation_id: uuidv7() })).status).toBe(404);
});

each("POST /groups/:id/expenses", async (c) => {
  expect((await c.req("POST", `/groups/${g.id}/expenses`, expenseBody(g.my_member_id, [g.my_member_id]))).status).toBe(404);
});

each("POST /groups/:id/expenses (replaying the owner's mutation id)", async (c) => {
  const r = await c.req("POST", `/groups/${g.id}/expenses`, body);
  expect(r.status).toBe(404);
  expect(JSON.stringify(r.body)).not.toContain("dinner");
});

each("PUT /expenses/:id", async (c) => {
  const r = await c.req("PUT", `/expenses/${e.id}`, { ...body, mutation_id: uuidv7(), description: "pwned", base_version: e.version });
  expect(r.status).toBe(404);
  expect(JSON.stringify(r.body)).not.toContain("dinner");
});

each("DELETE /expenses/:id", async (c) => {
  expect((await c.req("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: e.version })).status).toBe(404);
});

each("GET /groups/:id/activity", async (c) => {
  expect((await c.req("GET", `/groups/${g.id}/activity`)).status).toBe(404);
});

each("POST /groups (reusing the group's id)", async (c) => {
  const r = await c.req("POST", "/groups", { mutation_id: uuidv7(), id: g.id, member_id: uuidv7(), name: "mine now" });
  expect(r.status).toBe(409);
  expect((await syncAll(c)).groups.find((x) => x.group.id === g.id)).toBeUndefined();
});

each("POST /groups/:id/expenses (reusing an expense id from another group)", async (c) => {
  const mine = await newGroup(c, "mine");
  const r = await c.req("POST", `/groups/${mine.id}/expenses`, { ...expenseBody(mine.my_member_id, [mine.my_member_id]), id: e.id });
  expect(r.status).toBe(409);
  expect(JSON.stringify(r.body)).not.toContain("dinner");
});

each("GET /invites/:code and join with a rotated code", async (c) => {
  const old = g.invite_code;
  const rotated = await owner.req<Group>("POST", `/groups/${g.id}/invite/rotate`, { mutation_id: uuidv7() });
  g = rotated.body;
  expect((await c.req("GET", `/invites/${old}`)).status).toBe(404);
  expect((await c.req("POST", `/invites/${old}/join`, { mutation_id: uuidv7(), member_id: uuidv7() })).status).toBe(404);
});

it("the owner still sees everything untouched", async () => {
  const s = await syncAll(owner);
  const d = s.groups.find((x) => x.group.id === g.id)!;
  expect(d.group.name).toBe("secret");
  expect(d.expenses.map((x) => x.id)).toEqual([e.id]);
  expect(d.expenses[0]!.description).toBe("dinner");
  expect(d.expenses[0]!.deleted_at).toBeNull();
});
