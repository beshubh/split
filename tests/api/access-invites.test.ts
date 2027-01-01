import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessApproveResponse, AccessLink, AccessLinkPreview, AccessRequestState, AccessRequestsResponse, Allowlist, ApiErrorBody, AppUser, Me } from "../../shared/api";
import { ACCESS_LINK_MINUTES, PENDING_COOKIE } from "../../shared/constants";
import { uuidv7 } from "../../shared/id";
import { sha256hex } from "../../worker/crypto";
import { adminEmails } from "../../worker/access";
import { FROM, renderAccessApproved, renderAccessRequest, RESEND_URL } from "../../worker/email";
import { MAX_LIVE_LINKS_PER_USER } from "../../worker/invites";
import worker from "../../worker/index";
import { type Client, client, ORIGIN, user } from "./helpers";

const ADMINS = [...adminEmails(env)].sort();
const KEY = "re_test_0123456789abcdef";
const live: CloudflareBindings = { ...env, RESEND_API_KEY: KEY };

let k = 0;
const fresh = (tag: string) => `${tag}-${Date.now()}-${k++}@example.com`;

interface Mail {
  to: string[];
  from: string;
  subject: string;
  text: string;
  html: string;
}

let mails: Mail[] = [];
let idToken = "";

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function isMail(v: unknown): v is Mail {
  return typeof v === "object" && v !== null && "to" in v && Array.isArray(v.to) && "subject" in v && typeof v.subject === "string" && "text" in v && typeof v.text === "string";
}

beforeEach(() => {
  mails = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ id_token: idToken });
    if (url === RESEND_URL) {
      const body: unknown = JSON.parse(String(init?.body));
      if (!isMail(body)) throw new Error("not an email");
      mails.push(body);
      return Response.json({ id: "ok" });
    }
    return real(input, init);
  });
});

afterEach(() => vi.restoreAllMocks());

const mailsTo = (email: string) => mails.filter((m) => m.to.includes(email));

async function send(req: Request, e: CloudflareBindings = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

interface Res<T> {
  status: number;
  body: T;
  headers: Headers;
}

async function call<T = ApiErrorBody>(method: string, path: string, cookie: string, o: { env?: CloudflareBindings; origin?: string } = {}): Promise<Res<T>> {
  const res = await send(new Request(`${ORIGIN}/api${path}`, { method, headers: { Cookie: cookie, Origin: o.origin ?? ORIGIN } }), o.env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

function sentCookie(headers: Headers, name: string): string | null {
  const c = headers.getSetCookie().find((x) => x.startsWith(`${name}=`) && !/max-age=0/i.test(x));
  return c ? c.split(";")[0]! : null;
}
const cleared = (headers: Headers, name: string) => headers.getSetCookie().some((x) => x.startsWith(`${name}=`) && /max-age=0/i.test(x));

interface Login {
  status: number;
  location: string;
  session: string | null;
  pending: string | null;
  headers: Headers;
}

async function google(email: string, o: { invite?: string; next?: string; env?: CloudflareBindings; beforeCallback?: () => Promise<void>; cookie?: string; sub?: string } = {}): Promise<Login> {
  const q = new URLSearchParams({ next: o.next ?? "/" });
  if (o.invite !== undefined) q.set("invite", o.invite);
  const start = await send(new Request(`${ORIGIN}/api/auth/google?${q}`, { redirect: "manual" }), o.env);
  expect(start.status).toBe(302);
  const tx = sentCookie(start.headers, "oauth_tx");
  if (!tx) return { status: start.status, location: start.headers.get("location") ?? "", session: null, pending: null, headers: start.headers };
  const auth = new URL(start.headers.get("location")!);
  idToken = `${b64url('{"alg":"RS256"}')}.${b64url(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: "test-client",
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: auth.searchParams.get("nonce"),
      sub: o.sub ?? `google-${email.toLowerCase()}`,
      email,
      email_verified: true,
      name: email.split("@")[0],
    }),
  )}.sig`;
  await o.beforeCallback?.();
  const cb = await send(
    new Request(`${ORIGIN}/api/auth/callback?code=c0de&state=${auth.searchParams.get("state")}`, { headers: { Cookie: [tx, o.cookie].filter(Boolean).join("; ") }, redirect: "manual" }),
    o.env,
  );
  return { status: cb.status, location: cb.headers.get("location") ?? "", session: sentCookie(cb.headers, "split_sid"), pending: sentCookie(cb.headers, PENDING_COOKIE), headers: cb.headers };
}

async function newLink(c: Client): Promise<AccessLink> {
  const r = await call<AccessLink>("POST", "/access-links", c.cookie);
  expect(r.status).toBe(201);
  return r.body;
}

const status = async (pending: string) => (await call<AccessRequestState>("GET", "/access-request/status", pending)).body;

async function usersWithEmail(email: string) {
  const r = await env.DB.prepare("SELECT count(*) AS n FROM users WHERE lower(email) = ?1").bind(email.toLowerCase()).first<{ n: number }>();
  return r?.n ?? 0;
}

async function requestRow(email: string) {
  return env.DB.prepare("SELECT id, status, invited_by, invited_by_name, decided_by FROM access_requests WHERE email = ?1")
    .bind(email)
    .first<{ id: string; status: string; invited_by: string | null; invited_by_name: string; decided_by: string | null }>();
}

const expireLink = async (token: string, by = 1) =>
  env.DB.prepare("UPDATE access_links SET expires_at = ?2 WHERE token_hash = ?1").bind(await sha256hex(token), Date.now() - by).run();

const asAdmin = () => user("root", ADMINS[0]);

async function waiting(inviter: Client, e: CloudflareBindings = env) {
  const email = fresh("guest");
  const link = await newLink(inviter);
  const r = await google(email, { invite: link.token, env: e });
  expect(r.location).toBe("/waiting");
  return { email, link, pending: r.pending!, id: (await requestRow(email))!.id };
}

describe("POST /api/access-links", () => {
  it("anyone signed in, admin or not, gets a 15-minute link; only its hash is stored", async () => {
    for (const c of [await user("asha"), await asAdmin()]) {
      const before = Date.now();
      const link = await newLink(c);
      expect(link.token).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(link.expires_at).toBeGreaterThanOrEqual(before + ACCESS_LINK_MINUTES * 60_000);
      expect(link.expires_at).toBeLessThanOrEqual(Date.now() + ACCESS_LINK_MINUTES * 60_000);
      const row = await env.DB.prepare("SELECT token_hash, created_by FROM access_links WHERE token_hash = ?1").bind(await sha256hex(link.token)).first<{ created_by: string }>();
      expect(row?.created_by).toBe(c.userId);
      expect((await env.DB.prepare("SELECT count(*) AS n FROM access_links WHERE token_hash = ?1").bind(link.token).first<{ n: number }>())?.n).toBe(0);
    }
  });

  it("needs a session, and our own origin", async () => {
    expect((await call("POST", "/access-links", "")).status).toBe(401);
    const asha = await user("asha");
    const r = await call("POST", "/access-links", asha.cookie, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
  });

  it(`caps each person at ${MAX_LIVE_LINKS_PER_USER} working links; expired ones don't count, and old ones are pruned`, async () => {
    const asha = await user("asha");
    const tokens: string[] = [];
    for (let i = 0; i < MAX_LIVE_LINKS_PER_USER; i++) tokens.push((await newLink(asha)).token);
    const over = await call("POST", "/access-links", asha.cookie);
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe("too_many_links");
    await newLink(await user("bo"));

    await expireLink(tokens[0]!);
    await newLink(asha);
    await expireLink(tokens[1]!, 2 * 864e5);
    await newLink(await user("cy"));
    expect((await call("GET", `/access-links/${tokens[0]}`, "")).status).toBe(410);
    expect((await call("GET", `/access-links/${tokens[1]}`, "")).status).toBe(404);
  });
});

describe("GET /api/access-links/:token", () => {
  it("says who invited, to anyone; 410 once expired; 404 for anything else", async () => {
    const asha = await user("asha");
    const link = await newLink(asha);
    const r = await call<AccessLinkPreview>("GET", `/access-links/${link.token}`, "");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ invited_by: "asha", expires_at: link.expires_at });

    await expireLink(link.token);
    const gone = await call("GET", `/access-links/${link.token}`, "");
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe("expired");

    for (const t of ["A".repeat(24), "A".repeat(25), "short", "a%20b"]) {
      const miss = await call("GET", `/access-links/${t}`, "");
      expect(miss.status).toBe(404);
      expect(miss.body.error.code).toBe("not_found");
    }
  });
});

describe("Google sign-in through a link", () => {
  it("checks the link before going to Google: a dead one goes back to its page", async () => {
    const link = await newLink(await user("asha"));
    const ok = await send(new Request(`${ORIGIN}/api/auth/google?invite=${link.token}`, { redirect: "manual" }));
    expect(new URL(ok.headers.get("location")!).origin).toBe("https://accounts.google.com");
    await expireLink(link.token);
    const cases: [string, string][] = [
      [link.token, `/invite/${link.token}`],
      ["nope", "/invite/invalid"],
      [`${"x".repeat(5000)}\r\nSet-Cookie: a=b`, "/invite/invalid"],
    ];
    for (const [t, to] of cases) {
      const r = await send(new Request(`${ORIGIN}/api/auth/google?invite=${encodeURIComponent(t)}`, { redirect: "manual" }));
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe(to);
      expect(sentCookie(r.headers, "oauth_tx")).toBeNull();
    }
  });

  it("someone uninvited waits: no users row, no session, a pending cookie, and every admin emailed once", async () => {
    const asha = await user("asha");
    const email = fresh("guest");
    const link = await newLink(asha);
    const r = await google(email, { invite: link.token, env: live });
    expect(r.status).toBe(302);
    expect(r.location).toBe("/waiting");
    expect(r.session).toBeNull();
    expect(r.pending).not.toBeNull();
    expect(r.headers.getSetCookie().find((c) => c.startsWith(`${PENDING_COOKIE}=`))).toMatch(/HttpOnly/i);
    expect(await usersWithEmail(email)).toBe(0);
    expect(await requestRow(email)).toMatchObject({ status: "pending", invited_by: asha.userId, invited_by_name: "asha" });

    expect(mails.map((m) => m.to[0]).sort()).toEqual(ADMINS);
    for (const m of mails) {
      expect(m.from).toBe(FROM);
      expect(m.subject).toBe(`split: access request from ${email.split("@")[0]}`);
      expect(m.text).toContain(`(${email})`);
      expect(m.text).toContain("asha's invite link");
      expect(m.text).toContain("https://split.funlabs.systems/admin");
    }
    expect(await status(r.pending!)).toEqual({ status: "pending", email, invited_by: "asha" });

    const again = await google(email, { invite: (await newLink(await user("bo"))).token, env: live });
    expect(again.location).toBe("/waiting");
    expect(mails).toHaveLength(2);
    expect((await status(r.pending!)).status).toBe("none");
    expect((await status(again.pending!)).status).toBe("pending");
  });

  it("someone already waiting signs in without a link: back to waiting, nobody emailed", async () => {
    const w = await waiting(await user("asha"), live);
    expect(mails).toHaveLength(2);
    const r = await google(w.email, { env: live });
    expect(r.location).toBe("/waiting");
    expect(r.session).toBeNull();
    expect((await status(r.pending!)).status).toBe("pending");
    expect(mails).toHaveLength(2);
  });

  it("a link that expires while they're at Google sends them back to it; no link and no wait is not_invited", async () => {
    const link = await newLink(await user("asha"));
    const email = fresh("slow");
    const r = await google(email, { invite: link.token, beforeCallback: () => expireLink(link.token).then(() => undefined) });
    expect(r.location).toBe(`/invite/${link.token}`);
    expect(r.pending).toBeNull();
    expect(await requestRow(email)).toBeNull();

    const plain = await google(fresh("stranger"));
    expect(plain.location).toMatch(/^\/login\?error=not_invited/);
    expect(plain.pending).toBeNull();
  });

  it("someone already allowed signs in as usual through a link, and never lands on /invite or /waiting", async () => {
    const link = await newLink(await user("asha"));
    for (const next of ["/waiting", `/invite/${link.token}`, "/g/x"]) {
      const r = await google(ADMINS[1]!, { invite: link.token, next, cookie: `${PENDING_COOKIE}=stale` });
      expect(r.session).not.toBeNull();
      expect(r.location).toBe(next === "/g/x" ? "/g/x" : "/");
      expect(cleared(r.headers, PENDING_COOKIE)).toBe(true);
    }
    expect(await requestRow(ADMINS[1]!)).toBeNull();
  });
});

describe("the waiting browser", () => {
  it("status is none without a cookie, or with one that isn't any request's", async () => {
    expect(await status("")).toEqual({ status: "none" });
    expect(await status(`${PENDING_COOKIE}=nonsense`)).toEqual({ status: "none" });
  });

  it("can't activate while pending; once approved, activates once into a session", async () => {
    const w = await waiting(await user("asha"));
    const early = await call("POST", "/access-request/activate", w.pending);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("not_approved");

    const admin = await asAdmin();
    const ok = await call<AccessRequestsResponse>("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie);
    expect(ok.status).toBe(200);
    expect((await status(w.pending)).status).toBe("approved");

    expect((await call("POST", "/access-request/activate", w.pending, { origin: "https://evil.example" })).status).toBe(403);
    const r = await call<{ ok: boolean }>("POST", "/access-request/activate", w.pending);
    expect(r.status).toBe(200);
    const session = sentCookie(r.headers, "split_sid");
    expect(session).not.toBeNull();
    expect(cleared(r.headers, PENDING_COOKIE)).toBe(true);
    const me = await call<Me>("GET", "/me", session!);
    expect(me.body).toMatchObject({ email: w.email, name: w.email.split("@")[0], is_admin: false });
    expect(await usersWithEmail(w.email)).toBe(1);

    expect((await call("POST", "/access-request/activate", w.pending)).status).toBe(409);
    expect((await status(w.pending)).status).toBe("none");
    expect((await google(w.email)).session).not.toBeNull();
    expect(await usersWithEmail(w.email)).toBe(1);
  });

  it("sees a rejection, and can't activate", async () => {
    const w = await waiting(await user("asha"));
    const admin = await asAdmin();
    expect((await call("POST", `/admin/access-requests/${w.id}/reject`, admin.cookie)).status).toBe(200);
    expect(await status(w.pending)).toMatchObject({ status: "rejected", email: w.email });
    expect((await call("POST", "/access-request/activate", w.pending)).status).toBe(409);
    expect((await google(w.email)).location).toMatch(/^\/login\?error=not_invited/);
  });

  it("cancel clears the cookie", async () => {
    const w = await waiting(await user("asha"));
    const r = await call("POST", "/access-request/cancel", w.pending);
    expect(r.status).toBe(200);
    expect(cleared(r.headers, PENDING_COOKIE)).toBe(true);
    expect((await call("POST", "/access-request/cancel", w.pending, { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("admins decide", () => {
  it("is a 404 for anyone else, signed in or not", async () => {
    const w = await waiting(await user("asha"));
    const asha = await user("asha");
    for (const cookie of ["", asha.cookie]) {
      expect((await call("GET", "/admin/access-requests", cookie)).status).toBe(404);
      expect((await call("POST", `/admin/access-requests/${w.id}/approve`, cookie)).status).toBe(404);
      expect((await call("POST", `/admin/access-requests/${w.id}/reject`, cookie)).status).toBe(404);
    }
    expect((await requestRow(w.email))?.status).toBe("pending");
  });

  it("lists pending requests newest first", async () => {
    const asha = await user("asha");
    const a = await waiting(asha);
    const b = await waiting(asha);
    const r = await call<AccessRequestsResponse>("GET", "/admin/access-requests", (await asAdmin()).cookie);
    expect(r.status).toBe(200);
    const ids = r.body.requests.map((x) => x.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    expect(r.body.requests.find((x) => x.id === a.id)).toEqual({ id: a.id, email: a.email, name: a.email.split("@")[0], invited_by_name: "asha", created_at: expect.any(Number) });
  });

  it("approving puts them on the allowlist and emails them; a second tap changes nothing", async () => {
    const w = await waiting(await user("asha"), live);
    const admin = await asAdmin();
    const r = await call<AccessApproveResponse>("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie, { env: live });
    expect(r.status).toBe(200);
    expect(r.body.requests.map((x) => x.id)).not.toContain(w.id);
    expect(r.body.allowlist.allowed.map((a) => a.email)).toContain(w.email);
    expect(await requestRow(w.email)).toMatchObject({ status: "approved", decided_by: ADMINS[0] });
    const sent = mailsTo(w.email);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("split: access approved");
    expect(sent[0]!.text).toContain("https://split.funlabs.systems");

    const twice = await call<AccessApproveResponse>("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie, { env: live });
    expect(twice.status).toBe(200);
    expect(mailsTo(w.email)).toHaveLength(1);
    expect((await call("POST", `/admin/access-requests/${w.id}/reject`, admin.cookie)).status).toBe(200);
    expect((await requestRow(w.email))?.status).toBe("approved");
  });

  it("rejecting takes them off the list without allowing them", async () => {
    const w = await waiting(await user("asha"), live);
    const r = await call<AccessRequestsResponse>("POST", `/admin/access-requests/${w.id}/reject`, (await asAdmin()).cookie, { env: live });
    expect(r.status).toBe(200);
    expect(r.body.requests.map((x) => x.id)).not.toContain(w.id);
    expect("allowlist" in r.body).toBe(false);
    expect(mailsTo(w.email)).toHaveLength(0);
    expect((await env.DB.prepare("SELECT 1 AS x FROM allowed_emails WHERE email = ?1").bind(w.email).first())).toBeNull();
  });

  it("an unknown or malformed id is a 404", async () => {
    const admin = await asAdmin();
    for (const id of [uuidv7(), "nope"]) {
      expect((await call("POST", `/admin/access-requests/${id}/approve`, admin.cookie)).status).toBe(404);
      expect((await call("POST", `/admin/access-requests/${id}/reject`, admin.cookie)).status).toBe(404);
    }
  });

  it("someone rejected who opens a new link waits again, and admins are told again", async () => {
    const asha = await user("asha");
    const w = await waiting(asha, live);
    await call("POST", `/admin/access-requests/${w.id}/reject`, (await asAdmin()).cookie);
    const r = await google(w.email, { invite: (await newLink(asha)).token, env: live });
    expect(r.location).toBe("/waiting");
    expect((await status(r.pending!)).status).toBe("pending");
    expect(mails).toHaveLength(4);
  });
});

describe("the allowlist and requests", () => {
  async function allow(admin: Client, email: string, e: CloudflareBindings) {
    return send(
      new Request(`${ORIGIN}/api/admin/allowlist`, { method: "POST", headers: { Cookie: admin.cookie, Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify({ email }) }),
      e,
    );
  }

  it("allowing someone who's waiting approves them, with the approval email rather than the invite", async () => {
    const w = await waiting(await user("asha"), live);
    const admin = await asAdmin();
    expect((await allow(admin, w.email.toUpperCase(), live)).status).toBe(200);
    expect(await requestRow(w.email)).toMatchObject({ status: "approved", decided_by: ADMINS[0] });
    expect(mailsTo(w.email).map((m) => m.subject)).toEqual(["split: access approved"]);
    expect((await status(w.pending)).status).toBe("approved");
    expect((await call("POST", "/access-request/activate", w.pending)).status).toBe(200);
  });

  it("removing someone stops an approved wait from activating, and kills the links they made", async () => {
    const asha = await user("asha");
    const w = await waiting(asha);
    const admin = await asAdmin();
    await call("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie);
    expect((await call<Allowlist>("DELETE", `/admin/allowlist/${encodeURIComponent(w.email)}`, admin.cookie)).status).toBe(200);
    expect((await status(w.pending)).status).toBe("none");
    expect((await call("POST", "/access-request/activate", w.pending)).status).toBe(409);
    expect(await usersWithEmail(w.email)).toBe(0);

    const bo = fresh("bo");
    await allow(admin, bo, env);
    const boLogin = await google(bo);
    const link = await newLink(client("", boLogin.session!));
    expect((await call("GET", `/access-links/${link.token}`, "")).status).toBe(200);
    await call("DELETE", `/admin/allowlist/${encodeURIComponent(bo)}`, admin.cookie);
    expect((await call("GET", `/access-links/${link.token}`, "")).status).toBe(404);
  });
});

describe("dev login with ?invite", () => {
  const dev = (q: Record<string, string>, e: CloudflareBindings = env) => send(new Request(`${ORIGIN}/api/auth/dev?${new URLSearchParams(q)}`, { redirect: "manual" }), e);

  it("walks the same flow, but nobody is emailed about a made-up account", async () => {
    const link = await newLink(await user("asha"));
    const email = fresh("devguest");
    const r = await dev({ email, name: "dev guest", invite: link.token }, live);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/waiting");
    expect(sentCookie(r.headers, "split_sid")).toBeNull();
    const pending = sentCookie(r.headers, PENDING_COOKIE)!;
    expect(await status(pending)).toMatchObject({ status: "pending", email });
    expect(await usersWithEmail(email)).toBe(0);
    expect(mails).toHaveLength(0);

    const w = (await requestRow(email))!;
    await call("POST", `/admin/access-requests/${w.id}/approve`, (await asAdmin()).cookie, { env: live });
    expect(mails).toHaveLength(0);
    expect((await call("POST", "/access-request/activate", pending)).status).toBe(200);
  });

  it("a dead link goes back to its page; an admin signs straight in; no invite is the old dev login", async () => {
    const link = await newLink(await user("asha"));
    await expireLink(link.token);
    const dead = await dev({ email: fresh("late"), invite: link.token });
    expect(dead.headers.get("location")).toBe(`/invite/${link.token}`);

    const live2 = await newLink(await user("asha"));
    const adm = await dev({ email: ADMINS[1]!, invite: live2.token, next: "/waiting" });
    expect(adm.headers.get("location")).toBe("/");
    expect(sentCookie(adm.headers, "split_sid")).not.toBeNull();

    const plain = await dev({ email: fresh("plain") });
    expect(plain.status).toBe(200);
    expect(sentCookie(plain.headers, "split_sid")).not.toBeNull();
  });
});

describe("security", () => {
  it("a replayed approve at the same instant never puts back an email taken off the allowlist", async () => {
    const w = await waiting(await user("asha"));
    const admin = await asAdmin();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now());
      expect((await call("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie)).status).toBe(200);
      expect((await call("DELETE", `/admin/allowlist/${encodeURIComponent(w.email)}`, admin.cookie)).status).toBe(200);
      const again = await call<AccessApproveResponse>("POST", `/admin/access-requests/${w.id}/approve`, admin.cookie);
      expect(again.status).toBe(200);
      expect(again.body.allowlist.allowed.map((a) => a.email)).not.toContain(w.email);
    } finally {
      vi.useRealTimers();
    }
    expect(await env.DB.prepare("SELECT 1 AS x FROM allowed_emails WHERE email = ?1").bind(w.email).first()).toBeNull();
    expect((await google(w.email)).session).toBeNull();
  });

  it("a browser holding only the pending cookie, waiting or approved, can reach nothing else", async () => {
    const asha = await user("asha");
    const pendingOnly = await waiting(asha);
    const approvedOnly = await waiting(asha);
    await call("POST", `/admin/access-requests/${approvedOnly.id}/approve`, (await asAdmin()).cookie);
    for (const w of [pendingOnly, approvedOnly]) {
      for (const [method, path] of [
        ["GET", "/me"],
        ["POST", "/sync"],
        ["GET", "/users"],
        ["POST", "/groups"],
        ["POST", "/access-links"],
      ] as const) {
        expect((await call(method, path, w.pending)).status, `${method} ${path}`).toBe(401);
      }
      for (const path of ["/admin/allowlist", "/admin/access-requests"]) expect((await call("GET", path, w.pending)).status, path).toBe(404);
      const seen = await call<{ users: AppUser[] }>("GET", "/users", asha.cookie);
      expect(seen.body.users.map((u) => u.email)).not.toContain(w.email);
      expect(await usersWithEmail(w.email)).toBe(0);
    }
  });

  it("status clears a pending cookie that no longer leads anywhere; logout clears it too", async () => {
    const none = await call<AccessRequestState>("GET", "/access-request/status", `${PENDING_COOKIE}=nonsense`);
    expect(none.body).toEqual({ status: "none" });
    expect(cleared(none.headers, PENDING_COOKIE)).toBe(true);

    const w = await waiting(await user("asha"));
    const still = await call("GET", "/access-request/status", w.pending);
    expect(cleared(still.headers, PENDING_COOKIE)).toBe(false);
    const out = await call("POST", "/auth/logout", w.pending);
    expect(out.status).toBe(200);
    expect(cleared(out.headers, PENDING_COOKIE)).toBe(true);
  });

  it("signing in again while waiting keeps the request on the account Google says now", async () => {
    const w = await waiting(await user("asha"));
    const r = await google(w.email, { sub: "google-new-sub" });
    expect(r.location).toBe("/waiting");
    const row = await env.DB.prepare("SELECT google_sub FROM access_requests WHERE email = ?1").bind(w.email).first<{ google_sub: string }>();
    expect(row?.google_sub).toBe("google-new-sub");
  });

  it("the dev login normalizes the email before using it", async () => {
    const link = await newLink(await user("asha"));
    const raw = `  MiXed-${Date.now()}-${k++}@Dev.Test `;
    const r = await send(new Request(`${ORIGIN}/api/auth/dev?${new URLSearchParams({ email: raw, invite: link.token })}`, { redirect: "manual" }));
    expect(r.headers.get("location")).toBe("/waiting");
    const email = raw.trim().toLowerCase();
    const row = await env.DB.prepare("SELECT google_sub FROM access_requests WHERE email = ?1").bind(email).first<{ google_sub: string }>();
    expect(row?.google_sub).toBe(`dev:${email}`);
  });

  it("the access emails escape names in HTML and keep subjects on one line", () => {
    const name = '<img src=x onerror="alert(1)">\r\nBcc: evil@example.com';
    const req = renderAccessRequest("root@admin.test", { id: uuidv7(), email: "guest@example.com", name, google_sub: "g", invited_by_name: "<b>asha</b>\nX-Evil: 1", created_at: 1 });
    const ok = renderAccessApproved("guest@example.com", name);
    for (const m of [req, ok]) {
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(m.html).not.toContain("<img");
      expect(m.html).not.toContain("<b>asha");
      expect(m.text).not.toMatch(/\r/);
    }
    expect(req.subject).toBe('split: access request from <img src=x onerror="alert(1)"> Bcc: evil@example.com');
    expect(req.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(req.html).toContain("&lt;b&gt;asha&lt;/b&gt;");
    expect(ok.html).toContain("&lt;img");
  });
});
