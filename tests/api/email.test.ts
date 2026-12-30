/**
 * Email notifications: what gets queued (inside the write's own guarded batch), the 15-minute digest
 * (re-checks, claims, retries, headers), the allowlist invite, the /me switch, and /unsubscribe.
 * The test config has RESEND_API_KEY "": tests that send pass a key and a stand-in for fetch.
 */
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Expense, Me, Member } from "../../shared/api";
import { uuidv7 } from "../../shared/id";
import { sha256hex } from "../../worker/crypto";
import { FROM, flushEmailQueue, MAX_ATTEMPTS, REPLY_TO, RESEND_URL, signUnsubscribe, verifyUnsubscribe } from "../../worker/email";
import worker from "../../worker/index";
import { addExpense, addName, type Client, expenseBody, joinGroup, newGroup, ORIGIN, syncAll, user } from "./helpers";

const KEY = "re_test_0123456789abcdef";
const live = { ...env, RESEND_API_KEY: KEY };
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

interface Sent {
  url: string;
  headers: Headers;
  body: { from: string; reply_to: string; to: string[]; subject: string; text: string; html: string; headers?: Record<string, string> };
}

/** A stand-in for fetch that answers like Resend and remembers every request. */
function resend(answer: () => Response | Promise<Response> = () => Response.json({ id: "email-id" })) {
  const sent: Sent[] = [];
  const fetcher = (async (u: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(u), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Sent["body"] });
    return answer();
  }) as typeof fetch;
  return { sent, fetcher, to: (email: string) => sent.filter((s) => s.body.to.includes(email)) };
}

interface Person extends Client {
  email: string;
}

let k = 0;
/** A signed-in user who may sign in for real (allowlisted), so they can be emailed. */
async function person(name: string): Promise<Person> {
  const email = `${name}-${Date.now()}-${k++}@mail.test`;
  const c = await user(name, email);
  await env.DB.prepare(`INSERT INTO allowed_emails (email, added_by, created_at) VALUES (?1, NULL, 0) ON CONFLICT DO NOTHING`).bind(email).run();
  return { ...c, email };
}

interface Row {
  id: string;
  user_id: string;
  group_id: string;
  kind: string;
  mutation_id: string;
  ref_id: string | null;
  payload: string;
  claimed_at: number | null;
  attempts: number;
  last_error: string | null;
  sent_at: number | null;
}

async function queued(userId: string): Promise<(Row & { p: Record<string, unknown> })[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM email_queue WHERE user_id = ?1 ORDER BY created_at, id`).bind(userId).all<Row>();
  return results.map((r) => ({ ...r, p: JSON.parse(r.payload) as Record<string, unknown> }));
}

const addUser = (c: Client, groupId: string, userId: string, body: Record<string, unknown> = {}) =>
  c.req<Member>("POST", `/groups/${groupId}/members`, { mutation_id: uuidv7(), id: uuidv7(), user_id: userId, ...body });

const settlementBody = (from: string, to: string, amount: number) => ({
  ...expenseBody(from, [to], amount),
  kind: "settlement",
  split_mode: "exact",
  description: "",
  category: "misc",
  shares: [
    { member_id: from, paid: amount, owed: 0 },
    { member_id: to, paid: 0, owed: amount },
  ],
});

/** asha's group with bo (on the app, joined), cy (on the app, joined) and dev (just a name). */
async function trip() {
  const [a, b, c] = [await person("asha"), await person("bo"), await person("cy")];
  const g = await newGroup(a);
  const [me, bo, cy] = [g.my_member_id, await joinGroup(b, g), await joinGroup(c, g)];
  const dev = await addName(a, g.id, "dev");
  return { a, b, c, g, me, bo, cy, dev };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM email_queue").run();
});
afterEach(() => vi.restoreAllMocks());

describe("queueing: adding someone on the app", () => {
  it("queues one 'added you' for them, never for the one adding, and not again on a replay or when already in", async () => {
    const [a, b] = [await person("asha"), await person("bo")];
    const g = await newGroup(a, "goa trip");
    const body = { mutation_id: uuidv7(), id: uuidv7(), user_id: b.userId };
    expect((await addUser(a, g.id, b.userId, body)).status).toBe(201);
    const rows = await queued(b.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "member.add", group_id: g.id, mutation_id: body.mutation_id, ref_id: body.id, sent_at: null, attempts: 0 });
    expect(rows[0]!.p).toEqual({ actor: "asha", group: "goa trip" });
    expect(await queued(a.userId)).toHaveLength(0);

    // The same request again, then a new request while they're already in: nothing more.
    expect((await addUser(a, g.id, b.userId, body)).status).toBe(200);
    expect((await addUser(a, g.id, b.userId)).status).toBe(200);
    expect(await queued(b.userId)).toHaveLength(1);
  });

  it("queues again when someone who'd left is added back", async () => {
    const [a, b] = [await person("asha"), await person("bo")];
    const g = await newGroup(a);
    const m = (await addUser(a, g.id, b.userId)).body;
    expect((await a.req("DELETE", `/groups/${g.id}/members/${m.id}`, { mutation_id: uuidv7() })).status).toBe(200);
    const back = await addUser(a, g.id, b.userId);
    expect(back.status).toBe(201);
    expect(back.body.id).toBe(m.id);
    const rows = await queued(b.userId);
    expect(rows.map((r) => [r.kind, r.ref_id])).toEqual([
      ["member.add", m.id],
      ["member.add", m.id],
    ]);
  });

  it("never for a name that isn't anyone's account, for yourself, or for someone with emails off", async () => {
    const [a, b] = [await person("asha"), await person("bo")];
    const g = await newGroup(a);
    await addName(a, g.id, "dev");
    expect((await addUser(a, g.id, a.userId)).status).toBe(200);
    expect((await b.req<Me>("PATCH", "/me", { email_notifications: false })).status).toBe(200);
    expect((await addUser(a, g.id, b.userId)).status).toBe(201);
    const n = await env.DB.prepare(`SELECT count(*) AS n FROM email_queue WHERE group_id = ?1`).bind(g.id).first<number>("n");
    expect(n).toBe(0);
  });

  it("nothing is queued when the add itself is refused", async () => {
    const [a, b, x] = [await person("asha"), await person("bo"), await person("x")];
    const g = await newGroup(a);
    // x isn't in the group: 404 before anything is written.
    expect((await addUser(x, g.id, b.userId)).status).toBe(404);
    // A mutation id someone else already used: the guarded batch rolls back.
    const used = uuidv7();
    await a.req("POST", `/groups/${g.id}/members`, { mutation_id: used, id: uuidv7(), name: "dev" });
    expect((await addUser(a, g.id, b.userId, { mutation_id: used })).status).toBe(409);
    expect(await queued(b.userId)).toHaveLength(0);
  });
});

describe("queueing: expenses and settlements", () => {
  it("queues for each person on the app who's on the expense, but not whoever added it, with their own share", async () => {
    const { a, b, c, g, me, bo, dev } = await trip();
    const body = expenseBody(me, [me, bo, dev], 90000, { description: "dinner" });
    const e = await addExpense(a, g.id, body);
    expect(await queued(a.userId)).toHaveLength(0);
    // cy isn't on this expense; dev is a name only.
    expect(await queued(c.userId)).toHaveLength(0);
    const rows = await queued(b.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "expense.create", group_id: g.id, mutation_id: body.mutation_id, ref_id: e.id });
    expect(rows[0]!.p).toEqual({
      actor: "asha",
      group: "goa trip",
      currency: "INR",
      description: "dinner",
      amount: 90000,
      paid: 0,
      owed: 30000,
      orig_currency: null,
      orig_amount: null,
      from: null,
      to: null,
      third_party: 0,
    });

    // A replay returns the stored expense and queues nothing new.
    expect((await a.req<Expense>("POST", `/groups/${g.id}/expenses`, body)).status).toBe(200);
    expect(await queued(b.userId)).toHaveLength(1);
  });

  it("someone who only paid is told too; an expense in another currency keeps the original amount", async () => {
    const { a, b, g, me, bo } = await trip();
    // bo paid €50.00 (₹5,000.00 at 100), split between asha only.
    await addExpense(a, g.id, expenseBody(bo, [me], 500000, { orig_currency: "EUR", orig_amount: 5000, fx_rate: 100 }));
    const [row] = await queued(b.userId);
    expect(row!.p).toMatchObject({ amount: 500000, paid: 500000, owed: 0, orig_currency: "EUR", orig_amount: 5000 });
  });

  it("a settlement goes to the other party, or to both when someone else recorded it", async () => {
    const { a, b, c, g, me, bo } = await trip();
    await addExpense(a, g.id, settlementBody(me, bo, 50000));
    const [toBo] = await queued(b.userId);
    expect(toBo).toMatchObject({ kind: "settlement.create" });
    expect(toBo!.p).toMatchObject({ actor: "asha", from: "asha", to: "bo", paid: 0, owed: 50000, third_party: 0 });
    expect(await queued(a.userId)).toHaveLength(0);

    await addExpense(c, g.id, settlementBody(bo, me, 20000));
    expect((await queued(a.userId)).map((r) => r.p)).toEqual([expect.objectContaining({ actor: "cy", from: "bo", to: "asha", owed: 20000, third_party: 1 })]);
    expect((await queued(b.userId)).map((r) => r.p.paid)).toEqual([0, 20000]);
    expect(await queued(c.userId)).toHaveLength(0);
  });

  it("edits and deletes don't queue anything", async () => {
    const { a, b, g, me, bo } = await trip();
    const e = await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const put = await a.req<Expense>("PUT", `/expenses/${e.id}`, { ...expenseBody(me, [me, bo], 1200), id: e.id, base_version: e.version });
    expect(put.status).toBe(200);
    expect((await a.req("DELETE", `/expenses/${e.id}`, { mutation_id: uuidv7(), base_version: put.body.version })).status).toBe(200);
    expect(await queued(b.userId)).toHaveLength(1);
  });
});

describe("the digest", () => {
  it("does nothing at all without a key: no request, the queue untouched", async () => {
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const r = resend();
    for (const e of [env, { ...env, RESEND_API_KEY: undefined }, { ...env, GOOGLE_CLIENT_SECRET: "", RESEND_API_KEY: KEY }]) {
      expect(await flushEmailQueue(e, Date.now(), { fetcher: r.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 0 });
    }
    expect(r.sent).toHaveLength(0);
    expect(await queued(b.userId)).toEqual([expect.objectContaining({ claimed_at: null, attempts: 0, sent_at: null })]);
  });

  it("sends each person one digest of everything queued for them, with the right sender and headers", async () => {
    const { a, b, c, g, me, bo, cy } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo, cy], 90000, { description: "dinner" }));
    await addExpense(a, g.id, expenseBody(me, [me, bo], 2000, { description: "chai" }));
    const other = await newGroup(a, "flat");
    await addUser(a, other.id, b.userId);
    const now = Date.now();
    const r = resend();
    expect(await flushEmailQueue(live, now, { fetcher: r.fetcher })).toEqual({ sent: 2, failed: 0, deferred: 0 });

    const [toBo] = r.to(b.email);
    const [toCy] = r.to(c.email);
    expect(r.sent).toHaveLength(2);
    expect(toBo!.url).toBe(RESEND_URL);
    expect(toBo!.headers.get("Authorization")).toBe(`Bearer ${KEY}`);
    expect(toBo!.headers.get("Content-Type")).toBe("application/json");
    expect(toBo!.body).toMatchObject({ from: FROM, reply_to: REPLY_TO, to: [b.email], subject: "split: 3 new updates" });
    expect(FROM).toBe("Split <split@funlabs.systems>");
    expect(REPLY_TO).toBe("shubh@funlabs.systems");
    expect(toBo!.body.text).toContain('asha added "dinner" · ₹900.00 · your share ₹300.00');
    expect(toBo!.body.text).toContain('asha added "chai" · ₹20.00 · your share ₹10.00');
    expect(toBo!.body.text).toContain("asha added you to flat");
    expect(toBo!.body.html).toContain(`https://split.funlabs.systems/g/${g.id}`);
    expect(toBo!.body.html).toContain(`https://split.funlabs.systems/g/${other.id}`);
    expect(toCy!.body.subject).toBe('split: asha added "dinner" in goa trip');

    // The idempotency key is the sha256 of the queued row ids: a retry of this batch can't send twice.
    const ids = (await queued(b.userId)).map((x) => x.id).sort();
    expect(toBo!.headers.get("Idempotency-Key")).toBe(`digest/${await sha256hex(ids.join(","))}`);

    // RFC 8058 one-click unsubscribe, with a link signed for this person.
    const lu = toBo!.body.headers!["List-Unsubscribe"]!;
    expect(toBo!.body.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const link = new URL(lu.slice(1, -1));
    expect(link.origin + link.pathname).toBe("https://split.funlabs.systems/unsubscribe");
    expect(link.searchParams.get("u")).toBe(b.userId);
    expect(await verifyUnsubscribe(env.GOOGLE_CLIENT_SECRET, b.userId, link.searchParams.get("sig")!)).toBe(true);
    expect(toBo!.body.text).toContain(link.href);

    for (const row of [...(await queued(b.userId)), ...(await queued(c.userId))]) expect(row).toMatchObject({ sent_at: now, claimed_at: null, last_error: null });
    // Sent is sent.
    expect(await flushEmailQueue(live, now + 15 * MIN, { fetcher: r.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 0 });
    expect(r.sent).toHaveLength(2);
  });

  it("drops events for an expense that's since been deleted", async () => {
    const { a, b, g, me, bo } = await trip();
    const gone = await addExpense(a, g.id, expenseBody(me, [me, bo], 900, { description: "oops" }));
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900, { description: "kept" }));
    expect((await a.req("DELETE", `/expenses/${gone.id}`, { mutation_id: uuidv7(), base_version: gone.version })).status).toBe(200);
    const r = resend();
    await flushEmailQueue(live, Date.now(), { fetcher: r.fetcher });
    const [mail] = r.to(b.email);
    expect(mail!.body.text).toContain('"kept"');
    expect(mail!.body.text).not.toContain('"oops"');
    expect((await queued(b.userId)).map((x) => x.ref_id)).not.toContain(gone.id);
  });

  it("drops everything for someone no longer in the group", async () => {
    const [a, b] = [await person("asha"), await person("bo")];
    const g = await newGroup(a);
    const m = (await addUser(a, g.id, b.userId)).body;
    await a.req("DELETE", `/groups/${g.id}/members/${m.id}`, { mutation_id: uuidv7() });
    const r = resend();
    expect(await flushEmailQueue(live, Date.now(), { fetcher: r.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 0 });
    expect(r.to(b.email)).toHaveLength(0);
    expect(await queued(b.userId)).toHaveLength(0);
  });

  it("drops everything for someone who turned emails off, or can't sign in any more; admins always can", async () => {
    const { a, b, c, g, me, bo, cy } = await trip();
    const admin = await user("root", "root@admin.test");
    const adminMember = await joinGroup(admin, g);
    await addExpense(a, g.id, expenseBody(me, [me, bo, cy, adminMember], 1200));
    await env.DB.prepare(`UPDATE users SET email_notifications = 0 WHERE id = ?1`).bind(b.userId).run();
    await env.DB.prepare(`DELETE FROM allowed_emails WHERE email = ?1`).bind(c.email).run();
    const r = resend();
    expect(await flushEmailQueue(live, Date.now(), { fetcher: r.fetcher })).toEqual({ sent: 1, failed: 0, deferred: 0 });
    expect(r.sent.map((s) => s.body.to)).toEqual([["root@admin.test"]]);
    expect(await queued(b.userId)).toHaveLength(0);
    expect(await queued(c.userId)).toHaveLength(0);
  });

  it("a failed send is retried on the next run, with the same idempotency key, up to the limit; the key never leaks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const now = Date.now();
    let fail = true;
    const r = resend(() => (fail ? new Response(`{"message":"bad key ${KEY}"}`, { status: 500 }) : Response.json({ id: "ok" })));
    expect(await flushEmailQueue(live, now, { fetcher: r.fetcher })).toEqual({ sent: 0, failed: 1, deferred: 0 });
    let [row] = await queued(b.userId);
    expect(row).toMatchObject({ attempts: 1, claimed_at: null, sent_at: null });
    expect(row!.last_error).toContain("resend 500");
    expect(row!.last_error).not.toContain(KEY);

    fail = false;
    expect(await flushEmailQueue(live, now + 15 * MIN, { fetcher: r.fetcher })).toEqual({ sent: 1, failed: 0, deferred: 0 });
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1]!.headers.get("Idempotency-Key")).toBe(r.sent[0]!.headers.get("Idempotency-Key"));
    [row] = await queued(b.userId);
    expect(row).toMatchObject({ attempts: 1, sent_at: now + 15 * MIN, last_error: null });
  });

  it("Resend's rate limit defers everyone left to the next run, without using up an attempt", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, b, c, g, me, bo, cy } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo, cy], 900));
    const now = Date.now();
    const busy = resend(() => new Response('{"name":"rate_limit_exceeded"}', { status: 429 }));
    expect(await flushEmailQueue(live, now, { fetcher: busy.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 2 });
    // It stopped at the first 429 rather than hammering on.
    expect(busy.sent).toHaveLength(1);
    for (const row of [...(await queued(b.userId)), ...(await queued(c.userId))]) expect(row).toMatchObject({ attempts: 0, claimed_at: null, sent_at: null });
    const ok = resend();
    expect(await flushEmailQueue(live, now + 15 * MIN, { fetcher: ok.fetcher })).toEqual({ sent: 2, failed: 0, deferred: 0 });
  });

  it("gives up after the attempt limit, and an unreachable Resend counts as a failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const now = Date.now();
    const down = resend(() => {
      throw new Error(`connect failed with ${KEY}`);
    });
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await flushEmailQueue(live, now + i * 15 * MIN, { fetcher: down.fetcher });
    expect(down.sent).toHaveLength(MAX_ATTEMPTS);
    const [row] = await queued(b.userId);
    expect(row).toMatchObject({ attempts: MAX_ATTEMPTS, sent_at: null, claimed_at: null });
    expect(row!.last_error).toContain("resend unreachable");
    expect(row!.last_error).not.toContain(KEY);
    // Abandoned rows are pruned after a week, like sent ones.
    await flushEmailQueue(live, now + 8 * DAY, { fetcher: down.fetcher });
    expect(await queued(b.userId)).toHaveLength(0);
  });

  it("prunes sent rows after a week", async () => {
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const now = Date.now();
    await flushEmailQueue(live, now, { fetcher: resend().fetcher });
    await flushEmailQueue(live, now + 6 * DAY, { fetcher: resend().fetcher });
    expect(await queued(b.userId)).toHaveLength(1);
    await flushEmailQueue(live, now + 8 * DAY, { fetcher: resend().fetcher });
    expect(await queued(b.userId)).toHaveLength(0);
  });

  it("overlapping runs don't send twice; a claim left by a run that died is picked up after 10 minutes", async () => {
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const now = Date.now();
    // The first run claims and then hangs inside Resend; the second, meanwhile, finds nothing to send.
    let release: () => void = () => undefined;
    const slow = resend(() => new Promise<Response>((res) => (release = () => res(Response.json({ id: "ok" })))));
    const first = flushEmailQueue(live, now, { fetcher: slow.fetcher });
    await vi.waitFor(() => expect(slow.sent).toHaveLength(1));
    const other = resend();
    expect(await flushEmailQueue(live, now + MIN, { fetcher: other.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 0 });
    release();
    expect(await first).toEqual({ sent: 1, failed: 0, deferred: 0 });
    expect(other.sent).toHaveLength(0);

    // A claim that was never finished (the run died) is taken over once it's stale.
    await addExpense(a, g.id, expenseBody(me, [me, bo], 400, { description: "tea" }));
    await env.DB.prepare(`UPDATE email_queue SET claimed_at = ?2 WHERE user_id = ?1 AND sent_at IS NULL`).bind(b.userId, now - 5 * MIN).run();
    expect(await flushEmailQueue(live, now, { fetcher: other.fetcher })).toEqual({ sent: 0, failed: 0, deferred: 0 });
    await env.DB.prepare(`UPDATE email_queue SET claimed_at = ?2 WHERE user_id = ?1 AND sent_at IS NULL`).bind(b.userId, now - 11 * MIN).run();
    expect(await flushEmailQueue(live, now, { fetcher: other.fetcher })).toEqual({ sent: 1, failed: 0, deferred: 0 });
    expect(other.to(b.email)[0]!.body.text).toContain('"tea"');
  });
});

describe("scheduled()", () => {
  it("flushes the queue on the cron trigger, and sends nothing without a key", async () => {
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const calls: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== RESEND_URL) return real(input, init);
      calls.push(String(init?.body));
      return Response.json({ id: "ok" });
    });
    const controller = createScheduledController({ scheduledTime: Date.now(), cron: "*/15 * * * *" });

    let ctx = createExecutionContext();
    await worker.scheduled(controller, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(calls).toHaveLength(0);
    expect(await queued(b.userId)).toEqual([expect.objectContaining({ sent_at: null, attempts: 0 })]);

    ctx = createExecutionContext();
    await worker.scheduled(controller, live, ctx);
    await waitOnExecutionContext(ctx);
    expect(calls.filter((b0) => b0.includes(b.email))).toHaveLength(1);
    expect((await queued(b.userId))[0]!.sent_at).not.toBeNull();
  });
});

describe("the allowlist invite", () => {
  // Not root@admin.test: a sign-in keeps the name chosen first, and another test signs root in as "root".
  const ADMIN = "second@admin.test";

  /** POST /api/admin/allowlist through the worker itself, so its waitUntil can be awaited. */
  async function allow(admin: Client, email: string, e: CloudflareBindings) {
    const ctx = createExecutionContext();
    const req = new Request(`${ORIGIN}/api/admin/allowlist`, {
      method: "POST",
      headers: { Cookie: admin.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const res = await worker.fetch(req, e, ctx);
    await waitOnExecutionContext(ctx);
    return res.status;
  }

  function spyResend() {
    const bodies: Sent["body"][] = [];
    const keys: (string | null)[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== RESEND_URL) return real(input, init);
      bodies.push(JSON.parse(String(init?.body)) as Sent["body"]);
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      return Response.json({ id: "ok" });
    });
    return { bodies, keys };
  }

  it("emails someone newly allowed, once, saying who invited them", async () => {
    const admin = await user("shubh", ADMIN);
    const spy = spyResend();
    const email = `new-${Date.now()}-${k++}@mail.test`;
    expect(await allow(admin, email.toUpperCase(), live)).toBe(200);
    expect(spy.bodies).toHaveLength(1);
    expect(spy.bodies[0]).toMatchObject({ from: FROM, reply_to: REPLY_TO, to: [email], subject: "split: shubh invited you" });
    expect(spy.bodies[0]!.text).toContain(`shubh (${ADMIN}) invited you`);
    expect(spy.bodies[0]!.text).toContain("https://split.funlabs.systems");
    expect(spy.keys[0]).toMatch(/^invite\/[0-9a-f]{64}$/);

    // Already on the list: no second email.
    expect(await allow(admin, email, live)).toBe(200);
    expect(spy.bodies).toHaveLength(1);
  });

  it("sends nothing without a key", async () => {
    const admin = await user("shubh", ADMIN);
    const spy = spyResend();
    expect(await allow(admin, `new-${Date.now()}-${k++}@mail.test`, env)).toBe(200);
    expect(spy.bodies).toHaveLength(0);
  });
});

describe("PATCH /api/me: email_notifications", () => {
  it("is on by default, in /me and /sync, and can be turned off and on without touching the groups", async () => {
    const { a, b, g, me, bo } = await trip();
    expect((await b.req<Me>("GET", "/me")).body.email_notifications).toBe(true);
    expect((await syncAll(b)).me.email_notifications).toBe(true);
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    const version = (await syncAll(b)).groups.find((d) => d.group.id === g.id)!.group.version;

    const off = await b.req<Me>("PATCH", "/me", { email_notifications: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ id: b.userId, email_notifications: false, is_admin: false });
    expect((await b.req<Me>("GET", "/me")).body.email_notifications).toBe(false);
    const s = await syncAll(b);
    expect(s.me.email_notifications).toBe(false);
    // A private preference: no group changed.
    expect(s.groups.find((d) => d.group.id === g.id)!.group.version).toBe(version);
    // What was waiting is dropped, and nothing new is queued.
    expect(await queued(b.userId)).toHaveLength(0);
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    expect(await queued(b.userId)).toHaveLength(0);

    expect((await b.req<Me>("PATCH", "/me", { email_notifications: true })).body.email_notifications).toBe(true);
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    expect(await queued(b.userId)).toHaveLength(1);
  });

  it("a name change still reaches the groups, and keeps the preference", async () => {
    const { b, g } = await trip();
    const before = (await syncAll(b)).groups.find((d) => d.group.id === g.id)!.group.version;
    await b.req<Me>("PATCH", "/me", { email_notifications: false });
    const r = await b.req<Me>("PATCH", "/me", { name: "bo kumar" });
    expect(r.body).toMatchObject({ name: "bo kumar", email_notifications: false });
    expect((await syncAll(b)).groups.find((d) => d.group.id === g.id)!.group.version).toBe(before + 1);
  });

  it("must be true or false", async () => {
    const b = await person("bo");
    for (const v of ["false", 0, 1, null, {}, []]) {
      const r = await b.req("PATCH", "/me", { email_notifications: v });
      expect(r.status, JSON.stringify(v)).toBe(400);
    }
    expect((await b.req<Me>("GET", "/me")).body.email_notifications).toBe(true);
  });
});

describe("/unsubscribe", () => {
  const url = (q: string) => `${ORIGIN}/unsubscribe${q}`;
  const prefOf = async (id: string) => env.DB.prepare(`SELECT email_notifications AS n FROM users WHERE id = ?1`).bind(id).first<number>("n");

  async function queuedFor() {
    const { a, b, g, me, bo } = await trip();
    await addExpense(a, g.id, expenseBody(me, [me, bo], 900));
    return { b, sig: await signUnsubscribe(env.GOOGLE_CLIENT_SECRET, b.userId) };
  }

  it("GET with a valid link only asks: a form that posts back, and nothing changes", async () => {
    const { b, sig } = await queuedFor();
    const r = await exports.default.fetch(url(`?u=${b.userId}&sig=${sig}`));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await r.text();
    expect(html).toContain('<form method="post" action="/unsubscribe">');
    expect(html).toContain(`value="${b.userId}"`);
    expect(html).toContain(`value="${sig}"`);
    expect(await prefOf(b.userId)).toBe(1);
    expect(await queued(b.userId)).toHaveLength(1);
  });

  it("GET refuses a missing, wrong or someone else's signature", async () => {
    const { b, sig } = await queuedFor();
    const other = await person("x");
    for (const q of ["", `?u=${b.userId}`, `?u=${b.userId}&sig=${sig.slice(1)}A`, `?u=${other.userId}&sig=${sig}`, `?u=not-a-uuid&sig=${sig}`]) {
      const r = await exports.default.fetch(url(q));
      expect(r.status, q).toBe(400);
      expect(await r.text()).toContain("isn't valid");
    }
    expect(await prefOf(b.userId)).toBe(1);
  });

  it("POST one-click (RFC 8058): turns emails off and drops what's queued, from any origin", async () => {
    const { b, sig } = await queuedFor();
    const r = await exports.default.fetch(url(`?u=${b.userId}&sig=${sig}`), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://mail.example" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("unsubscribed");
    expect(await prefOf(b.userId)).toBe(0);
    expect(await queued(b.userId)).toHaveLength(0);
    expect((await b.req<Me>("GET", "/me")).body.email_notifications).toBe(false);
  });

  it("POST from the confirm page's form works the same", async () => {
    const { b, sig } = await queuedFor();
    const r = await exports.default.fetch(url(""), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ u: b.userId, sig }).toString(),
    });
    expect(r.status).toBe(200);
    expect(await prefOf(b.userId)).toBe(0);
    expect(await queued(b.userId)).toHaveLength(0);
  });

  it("POST refuses a bad signature and changes nothing", async () => {
    const { b, sig } = await queuedFor();
    const other = await person("x");
    for (const q of [`?u=${b.userId}&sig=${"A".repeat(43)}`, `?u=${other.userId}&sig=${sig}`, ""]) {
      const r = await exports.default.fetch(url(q), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
      expect(r.status, q).toBe(400);
    }
    expect(await prefOf(b.userId)).toBe(1);
    expect(await prefOf(other.userId)).toBe(1);
    expect(await queued(b.userId)).toHaveLength(1);
  });
});
