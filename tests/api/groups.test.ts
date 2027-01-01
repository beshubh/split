import { describe, expect, it } from "vitest";
import type { Group, InvitePreview, Member } from "../../shared/api";
import { uuidv7 } from "../../shared/id";
import { addExpense, addName, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

describe("groups", () => {
  it("creates, renames, archives and rotates the invite", async () => {
    const a = await user("asha");
    const g = await newGroup(a);
    expect(g.invite_code).toMatch(/^[0-9A-Z]{10}$/);
    let r = await a.req<Group>("PATCH", `/groups/${g.id}`, { mutation_id: uuidv7(), name: "goa 2027" });
    expect(r.body.name).toBe("goa 2027");
    expect(r.body.version).toBeGreaterThan(g.version);
    r = await a.req<Group>("PATCH", `/groups/${g.id}`, { mutation_id: uuidv7(), archived: true });
    expect(r.body.archived_at).not.toBeNull();
    r = await a.req<Group>("POST", `/groups/${g.id}/invite/rotate`, { mutation_id: uuidv7() });
    expect(r.body.invite_code).not.toBe(g.invite_code);
    expect((await a.req("GET", `/invites/${g.invite_code}`)).status).toBe(404);
  });

  it("creating twice with the same mutation is a no-op", async () => {
    const a = await user();
    const body = { mutation_id: uuidv7(), id: uuidv7(), member_id: uuidv7(), name: "flat", currency: "INR" };
    expect((await a.req("POST", "/groups", body)).status).toBe(201);
    expect((await a.req("POST", "/groups", body)).status).toBe(200);
    expect((await syncAll(a)).groups.length).toBe(1);
  });

  it("validates input", async () => {
    const a = await user();
    expect((await a.req("POST", "/groups", { mutation_id: uuidv7(), id: uuidv7(), member_id: uuidv7(), name: "" })).status).toBe(400);
    expect((await a.req("POST", "/groups", { mutation_id: uuidv7(), id: "x", member_id: uuidv7(), name: "ok" })).status).toBe(400);
    expect((await a.req("POST", "/groups", { mutation_id: uuidv7(), id: uuidv7(), member_id: uuidv7(), name: "ok", currency: "rupees" })).status).toBe(400);
    expect((await a.req("POST", "/groups", "nope")).status).toBe(400);
  });
});

describe("members", () => {
  it("adds a name and removes it only at zero balance", async () => {
    const a = await user("asha");
    const g = await newGroup(a);
    const rahul = await addName(a, g.id, "Rahul");
    const e = await addExpense(a, g.id, expenseBody(g.my_member_id, [g.my_member_id, rahul], 1000));
    let r = await a.req("DELETE", `/groups/${g.id}/members/${rahul}`, { mutation_id: uuidv7() });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("balance_not_zero");
    await a.req("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: e.version });
    r = await a.req("DELETE", `/groups/${g.id}/members/${rahul}`, { mutation_id: uuidv7() });
    expect(r.status).toBe(200);
    const s = await syncAll(a);
    expect(s.groups[0]!.members.find((m) => m.id === rahul)!.removed_at).not.toBeNull();
  });

  it("adding a name returns the full member, also on replay", async () => {
    const a = await user();
    const g = await newGroup(a);
    const body = { mutation_id: uuidv7(), id: uuidv7(), name: "Rahul" };
    const first = await a.req<Member>("POST", `/groups/${g.id}/members`, body);
    const again = await a.req<Member>("POST", `/groups/${g.id}/members`, body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    for (const r of [first, again]) {
      expect(r.body).toEqual({ id: body.id, group_id: g.id, user_id: null, name: "Rahul", upi_id: null, created_at: expect.any(Number), removed_at: null, balance: 0 });
    }
  });

  it("rejects names that are too long and caps the group at 50", async () => {
    const a = await user();
    const g = await newGroup(a);
    expect((await a.req("POST", `/groups/${g.id}/members`, { mutation_id: uuidv7(), id: uuidv7(), name: "x".repeat(41) })).status).toBe(400);
    const b = await user();
    const bm = await joinGroup(b, g);
    expect((await b.req("DELETE", `/groups/${g.id}/members/${bm}`, { mutation_id: uuidv7() })).status).toBe(200);
    for (let i = 0; i < 49; i++) await addName(a, g.id, `p${i}`);
    expect((await a.req("POST", `/groups/${g.id}/members`, { mutation_id: uuidv7(), id: uuidv7(), name: "one too many" })).status).toBe(409);
    // A former member can't rejoin past the cap either.
    expect((await b.req("POST", `/invites/${g.invite_code}/join`, { mutation_id: uuidv7(), member_id: uuidv7() })).status).toBe(409);
  });

  it("leaving a group puts it in the gone list", async () => {
    const a = await user();
    const b = await user();
    const g = await newGroup(a);
    const bm = await joinGroup(b, g);
    expect((await b.req("DELETE", `/groups/${g.id}/members/${bm}`, { mutation_id: uuidv7() })).status).toBe(200);
    const s = await syncAll(b, { [g.id]: 1 });
    expect(s.gone).toEqual([g.id]);
    expect(s.groups).toEqual([]);
  });
});

describe("invites", () => {
  it("previews and joins, accepting codes typed loosely", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    await addName(a, g.id, "Rahul");
    const loose = `${g.invite_code.slice(0, 5).toLowerCase()}-${g.invite_code.slice(5)}`;
    const p = await b.req<InvitePreview>("GET", `/invites/${loose}`);
    expect(p.status).toBe(200);
    expect(p.body.group.name).toBe("goa trip");
    expect(p.body.unclaimed.map((u) => u.name)).toEqual(["Rahul"]);
    expect(p.body.already_member).toBe(false);
    await joinGroup(b, g);
    expect((await b.req<InvitePreview>("GET", `/invites/${g.invite_code}`)).body.already_member).toBe(true);
    // Joining again is harmless.
    await joinGroup(b, g);
    expect((await syncAll(a)).groups[0]!.members.filter((m) => m.removed_at === null).length).toBe(3);
  });

  it("a claimed name can't be claimed twice", async () => {
    const a = await user();
    const b = await user();
    const c = await user();
    const g = await newGroup(a);
    const rahul = await addName(a, g.id, "Rahul");
    await joinGroup(b, g, rahul);
    const r = await c.req("POST", `/invites/${g.invite_code}/join`, { mutation_id: uuidv7(), member_id: uuidv7(), claim: rahul });
    expect(r.status).toBe(409);
  });

  it("unknown codes are 404", async () => {
    const a = await user();
    expect((await a.req("GET", "/invites/ZZZZZZZZZZ")).status).toBe(404);
    expect((await a.req("GET", "/invites/short")).status).toBe(404);
  });
});

describe("profile", () => {
  it("updates name and UPI ID and bumps their groups so others sync it", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    await joinGroup(b, g);
    const before = await syncAll(b);
    const v = before.groups[0]!.cursor;
    const r = await a.req("PATCH", "/me", { upi_id: "asha@okaxis", name: "Asha K" });
    expect(r.status).toBe(200);
    const after = await syncAll(b, { [g.id]: v });
    const m = after.groups[0]!.members.find((x) => x.id === g.my_member_id)!;
    expect(m.upi_id).toBe("asha@okaxis");
    expect(m.name).toBe("Asha K");
    expect((await a.req("PATCH", "/me", { upi_id: "not a upi" })).status).toBe(400);
  });
});
