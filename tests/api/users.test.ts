/**
 * People on the app, and adding one of them straight to a group (no invite link).
 * The test config has DEV_AUTH=1 on localhost, so dev-login accounts count as people on the app;
 * Google accounts count while they're an admin or on the allowlist.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ApiErrorBody, Member, UsersResponse } from "../../shared/api";
import { uuidv7 } from "../../shared/id";
import { addExpense, addName, client, expenseBody, newGroup, syncAll, user } from "./helpers";

/** A Google-made account, as the callback would have stored it. */
async function googleUser(email: string, name: string): Promise<string> {
  const id = uuidv7();
  await env.DB.prepare(`INSERT INTO users (id, google_sub, email, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(id, `google-${id}`, email, name, Date.now())
    .run();
  return id;
}

const allow = (email: string) => env.DB.prepare(`INSERT INTO allowed_emails (email, created_at) VALUES (?1, ?2)`).bind(email, Date.now()).run();
const disallow = (email: string) => env.DB.prepare(`DELETE FROM allowed_emails WHERE email = ?1`).bind(email).run();

const addUser = (c: Awaited<ReturnType<typeof user>>, gid: string, userId: string, over: Record<string, unknown> = {}) =>
  c.req<Member & ApiErrorBody>("POST", `/groups/${gid}/members`, { mutation_id: uuidv7(), id: uuidv7(), name: "ignored", user_id: userId, ...over });

describe("GET /users", () => {
  it("needs a session", async () => {
    expect((await client("", "").req("GET", "/users")).status).toBe(401);
  });

  it("lists who can sign in: id, name and email only; someone taken off the allowlist drops out", async () => {
    const a = await user("asha");
    const tag = `${Date.now()}`;
    const friend = `friend-${tag}@gmail.test`;
    const gone = `gone-${tag}@gmail.test`;
    const stranger = `stranger-${tag}@gmail.test`;
    const admin = await googleUser("Root@Admin.Test", "root");
    const fid = await googleUser(friend, "friend");
    const gid = await googleUser(gone, "gone");
    const sid = await googleUser(stranger, "stranger");
    await allow(friend);
    await allow(gone);
    await disallow(gone);

    const r = await a.req<UsersResponse>("GET", "/users");
    expect(r.status).toBe(200);
    const ids = r.body.users.map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining([a.userId, admin, fid]));
    expect(ids).not.toContain(gid);
    expect(ids).not.toContain(sid);
    for (const u of r.body.users) expect(Object.keys(u).sort()).toEqual(["email", "id", "name"]);
    expect(r.body.users.find((u) => u.id === fid)).toEqual({ id: fid, name: "friend", email: friend });
  });

  it("filters by query on name or email, escapes LIKE wildcards, and caps results", async () => {
    const a = await user("asha");
    const tag = `${Date.now()}`;
    const email = `special_${tag}@gmail.test`;
    const id = await googleUser(email, `Zara%${tag}`);
    await allow(email);

    const byName = await a.req<UsersResponse>("GET", `/users?q=${encodeURIComponent(`zara%${tag}`)}`);
    expect(byName.status).toBe(200);
    expect(byName.body.users).toEqual([{ id, name: `Zara%${tag}`, email }]);

    const byEmail = await a.req<UsersResponse>("GET", `/users?q=${encodeURIComponent(`special_${tag}`)}`);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.users).toEqual([{ id, name: `Zara%${tag}`, email }]);

    // '%' and '_' are literal characters, not SQL wildcards.
    const wildcard = await a.req<UsersResponse>("GET", `/users?q=${encodeURIComponent(`%${tag}_nope`)}`);
    expect(wildcard.status).toBe(200);
    expect(wildcard.body.users).toEqual([]);
  });
});

describe("adding someone on the app to a group", () => {
  it("links their account: the group shows up in their sync, with their upi id", async () => {
    const a = await user("asha");
    const b = await user("bo");
    await b.req("PATCH", "/me", { upi_id: "bo@okbank" });
    const g = await newGroup(a);
    const r = await addUser(a, g.id, b.userId);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ group_id: g.id, user_id: b.userId, name: "bo", upi_id: "bo@okbank", removed_at: null });

    const s = await syncAll(b);
    const mine = s.groups.find((x) => x.group.id === g.id);
    expect(mine?.group.my_member_id).toBe(r.body.id);
    expect(mine?.members.find((m) => m.id === r.body.id)?.upi_id).toBe("bo@okbank");
    // And for asha, bo is a joined member.
    const theirs = (await syncAll(a)).groups.find((x) => x.group.id === g.id)!;
    expect(theirs.members.find((m) => m.user_id === b.userId)?.id).toBe(r.body.id);
  });

  it("is safe to repeat: a retry or a second add returns the same row", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    const body = { mutation_id: uuidv7(), id: uuidv7(), name: "bo", user_id: b.userId };
    const first = await a.req<Member>("POST", `/groups/${g.id}/members`, body);
    expect(first.status).toBe(201);
    const retry = await a.req<Member>("POST", `/groups/${g.id}/members`, body);
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    const again = await addUser(a, g.id, b.userId);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const members = (await syncAll(a)).groups.find((x) => x.group.id === g.id)!.members;
    expect(members.filter((m) => m.user_id === b.userId)).toHaveLength(1);
  });

  it("brings back the row of someone who left, with their history", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    const first = await addUser(a, g.id, b.userId);
    const bo = first.body.id;
    // Bo pays for his own snack: in the history, balance still zero.
    const snack = await addExpense(a, g.id, expenseBody(bo, [bo], 500));
    expect((await b.req("DELETE", `/groups/${g.id}/members/${bo}`, { mutation_id: uuidv7() })).status).toBe(200);
    expect((await syncAll(b)).groups.find((x) => x.group.id === g.id)).toBeUndefined();

    const back = await addUser(a, g.id, b.userId);
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ id: bo, user_id: b.userId, removed_at: null });
    const s = (await syncAll(b)).groups.find((x) => x.group.id === g.id)!;
    expect(s.group.my_member_id).toBe(bo);
    expect(s.expenses.find((e) => e.id === snack.id)?.shares.map((x) => x.member_id)).toEqual([bo]);
  });

  it("refuses ids that aren't people on the app", async () => {
    const a = await user("asha");
    const g = await newGroup(a);
    const tag = `${Date.now()}`;
    const gone = await googleUser(`gone-${tag}@gmail.test`, "gone");
    const never = await googleUser(`never-${tag}@gmail.test`, "never");
    await allow(`gone-${tag}@gmail.test`);
    await disallow(`gone-${tag}@gmail.test`);

    expect((await addUser(a, g.id, "not-a-uuid")).status).toBe(400);
    for (const id of [uuidv7(), gone, never]) {
      const r = await addUser(a, g.id, id);
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe("no_such_user");
    }
  });

  it("only works from inside the group", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const c = await user("cy");
    const g = await newGroup(a);
    expect((await addUser(c, g.id, b.userId)).status).toBe(404);
  });

  it("respects the 50-person limit, also when bringing someone back", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const c = await user("cy");
    const g = await newGroup(a);
    const cy = (await addUser(a, g.id, c.userId)).body.id;
    expect((await c.req("DELETE", `/groups/${g.id}/members/${cy}`, { mutation_id: uuidv7() })).status).toBe(200);
    for (let i = 0; i < 49; i++) await addName(a, g.id, `p${i}`);

    const full = await addUser(a, g.id, b.userId);
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("group_full");
    const back = await addUser(a, g.id, c.userId);
    expect(back.status).toBe(409);
    expect((await syncAll(b)).groups.find((x) => x.group.id === g.id)).toBeUndefined();
  });
});
