import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WaitlistDecideResponse, WaitlistResponse } from "../../shared/api";
import { flushWaitlistEmails } from "../../worker/email";
import { client, google, user } from "./helpers";

const ADMIN = "root@admin.test";
const asAdmin = () => user("root", ADMIN);
const anon = () => client("", "");

let n = 0;
const email = (tag: string) => `${tag}-${Date.now()}-${n++}@gmail.com`;

afterEach(() => vi.restoreAllMocks());

describe("public POST /api/waitlist", () => {
  it("accepts valid emails idempotently, rejects invalid emails, and ignores honeypot/admin/allowed", async () => {
    await env.DB.prepare("DELETE FROM waitlist").run();
    const a = anon();
    expect((await a.req("POST", "/waitlist", { email: "not-an-email" })).status).toBe(400);

    const e = email("Alice");
    expect((await a.req("POST", "/waitlist", { email: `  ${e.toUpperCase()}  `, name: "Alice" })).status).toBe(200);
    // Resubmitting updates name if blank->set, without duplicating.
    expect((await a.req("POST", "/waitlist", { email: e, name: "" })).status).toBe(200);
    const rows = await env.DB.prepare("SELECT email, name, status FROM waitlist WHERE email = ?1").bind(e.toLowerCase()).all();
    expect(rows.results).toEqual([{ email: e.toLowerCase(), name: "Alice", status: "pending" }]);

    // Honeypot silently returns 200 without writing.
    const bot = email("bot");
    expect((await a.req("POST", "/waitlist", { email: bot, website: "https://spam.example" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM waitlist WHERE email = ?1").bind(bot).first("n")).toBe(0);

    // Admin email silently returns 200 without queuing.
    expect((await a.req("POST", "/waitlist", { email: ADMIN })).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM waitlist WHERE email = ?1").bind(ADMIN).first("n")).toBe(0);
  });
});

describe("admin waitlist batch approve & reject", () => {
  it("is hidden (404) from non-admins and signed-out callers", async () => {
    const regular = await user("asha");
    expect((await anon().req("GET", "/admin/waitlist")).status).toBe(404);
    expect((await regular.req("GET", "/admin/waitlist")).status).toBe(404);
    expect((await regular.req("POST", "/admin/waitlist/decide", { action: "approve", count: 5 })).status).toBe(404);
  });

  it("paginates oldest-first (FIFO) and batch-approves / rejects by count and by ids", async () => {
    await env.DB.prepare("DELETE FROM waitlist").run();
    const admin = await asAdmin();
    const a = anon();
    const list: string[] = [];
    for (let i = 0; i < 12; i++) {
      const e = email(`u${String(i).padStart(2, "0")}`);
      list.push(e);
      await env.DB.prepare("INSERT INTO waitlist (id, email, name, status, created_at) VALUES (?1, ?2, ?3, 'pending', ?4)")
        .bind(crypto.randomUUID(), e, `User ${i}`, 1_700_000_000_000 + i * 1000)
        .run();
    }

    // Cursor pagination oldest-first.
    const p1 = await admin.req<WaitlistResponse>("GET", "/admin/waitlist?limit=5");
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(12);
    expect(p1.body.entries.map((x) => x.email)).toEqual(list.slice(0, 5));
    expect(p1.body.next).toBeTruthy();

    const p2 = await admin.req<WaitlistResponse>("GET", `/admin/waitlist?limit=5&after=${encodeURIComponent(p1.body.next!)}`);
    expect(p2.status).toBe(200);
    expect(p2.body.entries.map((x) => x.email)).toEqual(list.slice(5, 10));

    // Approve oldest 5 in one batch.
    const app5 = await admin.req<WaitlistDecideResponse>("POST", "/admin/waitlist/decide", { action: "approve", count: 5 });
    expect(app5.status).toBe(200);
    expect(app5.body.decided).toBe(5);
    expect(app5.body.total).toBe(7);
    expect(app5.body.entries.map((x) => x.email)).toEqual(list.slice(5));
    // Every approved email is now on allowed_emails and can sign in via Google.
    const allowed = new Set(app5.body.allowlist!.allowed.map((x) => x.email));
    for (const e of list.slice(0, 5)) expect(allowed.has(e)).toBe(true);
    expect(allowed.has(list[5]!)).toBe(false);
    expect((await google(list[0]!)).session).toBeTruthy();
    expect((await google(list[5]!)).session).toBeNull();

    // Reject oldest 2 by count.
    const rej2 = await admin.req<WaitlistDecideResponse>("POST", "/admin/waitlist/decide", { action: "reject", count: 2 });
    expect(rej2.status).toBe(200);
    expect(rej2.body.decided).toBe(2);
    expect(rej2.body.total).toBe(5);
    // Rejected person re-submitting does not re-enter pending.
    await a.req("POST", "/waitlist", { email: list[5]! });
    expect((await admin.req<WaitlistResponse>("GET", "/admin/waitlist")).body.total).toBe(5);

    // Approve 2 specific selected IDs.
    const pickIds = [rej2.body.entries[1]!.id, rej2.body.entries[3]!.id];
    const pickEmails = [rej2.body.entries[1]!.email, rej2.body.entries[3]!.email];
    const byIds = await admin.req<WaitlistDecideResponse>("POST", "/admin/waitlist/decide", { action: "approve", ids: pickIds });
    expect(byIds.status).toBe(200);
    expect(byIds.body.decided).toBe(2);
    expect(byIds.body.total).toBe(3);
    for (const e of pickEmails) expect((await google(e)).session).toBeTruthy();

    // Manually allowing someone via /admin/allowlist also clears their pending waitlist row.
    const manualEmail = byIds.body.entries[0]!.email;
    expect((await admin.req("POST", "/admin/allowlist", { email: manualEmail })).status).toBe(200);
    expect((await admin.req<WaitlistResponse>("GET", "/admin/waitlist")).body.total).toBe(2);
  });

  it("flushes welcome emails in bounded batches and respects 429 rate limits", async () => {
    await env.DB.prepare("DELETE FROM waitlist").run();
    const admin = await asAdmin();
    for (let i = 0; i < 4; i++) {
      await env.DB.prepare("INSERT INTO waitlist (id, email, name, status, created_at) VALUES (?1, ?2, ?3, 'pending', ?4)")
        .bind(crypto.randomUUID(), email(`mail${i}`), `M${i}`, 1_700_000_000_000 + i * 1000)
        .run();
    }
    await admin.req("POST", "/admin/waitlist/decide", { action: "approve", count: 4 });

    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      if (calls === 3) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ id: `em_${calls}` }), { status: 200 });
    };
    const fakeEnv = { ...env, RESEND_API_KEY: "re_test_key" };
    const r1 = await flushWaitlistEmails(fakeEnv, Date.now(), { fetcher, max: 10 });
    expect(r1).toEqual({ sent: 2, failed: 0, deferred: 2 });

    // Next run finishes the remaining 2 without losing any.
    const r2 = await flushWaitlistEmails(fakeEnv, Date.now() + 1000, { fetcher: async () => new Response("{}", { status: 200 }), max: 10 });
    expect(r2).toEqual({ sent: 2, failed: 0, deferred: 0 });
  });
});
