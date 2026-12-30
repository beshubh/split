/**
 * Invite-only sign-in: admins from ADMIN_EMAILS plus the allowlist, enforced in the Google callback.
 * The test config sets ADMIN_EMAILS to " Root@Admin.Test ,second@admin.test,, ".
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Allowlist, ApiErrorBody, Me, SyncResponse } from "../../shared/api";
import { client, ORIGIN, user } from "./helpers";

const ADMIN = "root@admin.test";

function b64url(s: string) {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface Login {
  status: number;
  location: string;
  /** The session cookie, if one was set. */
  session: string | null;
  /** The /login query, if sent there. */
  query: URLSearchParams | null;
}

/**
 * The real Google flow through our routes: /auth/google issues state + nonce in its redirect and cookie;
 * Google's token endpoint is stubbed to return an ID token for `email`.
 */
async function google(email: string, opts: { next?: string; verified?: boolean; sub?: string } = {}): Promise<Login> {
  const start = await exports.default.fetch(`${ORIGIN}/api/auth/google?next=${encodeURIComponent(opts.next ?? "/")}`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const tx = (start.headers.get("set-cookie") ?? "").split(";")[0]!;
  const auth = new URL(start.headers.get("location")!);
  expect(auth.searchParams.get("prompt")).toBe("select_account");
  const claims = {
    iss: "https://accounts.google.com",
    aud: "test-client",
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: auth.searchParams.get("nonce"),
    sub: opts.sub ?? `google-${email.toLowerCase()}`,
    email,
    email_verified: opts.verified ?? true,
    name: email.split("@")[0],
  };
  const idToken = `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify(claims))}.sig`;
  const real = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ id_token: idToken });
    return real(input, init);
  });
  try {
    const cb = await exports.default.fetch(`${ORIGIN}/api/auth/callback?code=c0de&state=${auth.searchParams.get("state")}`, { headers: { Cookie: tx }, redirect: "manual" });
    expect(spy).toHaveBeenCalled();
    const location = cb.headers.get("location") ?? "";
    const cookies = cb.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith("split_sid=") && !/max-age=0/i.test(c))?.split(";")[0] ?? null;
    return { status: cb.status, location, session, query: location.startsWith("/login?") ? new URLSearchParams(location.slice(7)) : null };
  } finally {
    spy.mockRestore();
  }
}

async function usersWithEmail(email: string) {
  const r = await env.DB.prepare("SELECT count(*) AS n FROM users WHERE lower(email) = ?1").bind(email.toLowerCase()).first<{ n: number }>();
  return r!.n;
}

let k = 0;
const fresh = (tag: string) => `${tag}-${Date.now()}-${k++}@example.com`;

const asAdmin = () => user("root", ADMIN);

afterEach(() => vi.restoreAllMocks());

describe("Google sign-in is invite-only", () => {
  it("turns away an account that isn't invited: no user row, no session, names the account, keeps next", async () => {
    const email = fresh("Stranger").replace("Stranger", "StRanger");
    const r = await google(email, { next: "/join/ABCDE-FGHJK" });
    expect(r.status).toBe(302);
    expect(r.session).toBeNull();
    expect(r.query?.get("error")).toBe("not_invited");
    expect(r.query?.get("email")).toBe(email.toLowerCase());
    expect(r.query?.get("next")).toBe("/join/ABCDE-FGHJK");
    expect(await usersWithEmail(email)).toBe(0);
  });

  it("never carries an unsafe next through the rejection", async () => {
    for (const next of ["//evil.example/x", "https://evil.example/", "/\\evil.example"]) {
      const r = await google(fresh("x"), { next });
      expect(r.query?.get("error")).toBe("not_invited");
      // An unsafe next is dropped; the login screen then defaults to "/".
      expect(r.query?.has("next")).toBe(false);
    }
  });

  it("lets an admin in whatever the case, and marks them admin", async () => {
    const r = await google("ROOT@Admin.TEST", { next: "/g/somewhere" });
    expect(r.location).toBe("/g/somewhere");
    expect(r.session).not.toBeNull();
    const me = await client("", r.session!).req<Me>("GET", "/me");
    expect(me.status).toBe(200);
    expect(me.body.is_admin).toBe(true);
    const second = await google("second@admin.test");
    expect(second.session).not.toBeNull();
  });

  it("lets in an allowlisted email, case-insensitively, as a non-admin", async () => {
    const admin = await asAdmin();
    const email = fresh("friend");
    const add = await admin.req<Allowlist>("POST", "/admin/allowlist", { email: `  ${email.toUpperCase()}  ` });
    expect(add.status).toBe(200);
    expect(add.body.allowed.map((a) => a.email)).toContain(email);

    const r = await google(email.replace("friend", "Friend"), { next: "/join/ABCDE-FGHJK" });
    expect(r.location).toBe("/join/ABCDE-FGHJK");
    expect(r.session).not.toBeNull();
    const friend = client("", r.session!);
    expect((await friend.req<Me>("GET", "/me")).body.is_admin).toBe(false);
    expect((await friend.req<SyncResponse>("POST", "/sync", { groups: {} })).body.me.is_admin).toBe(false);
  });

  it("still requires a verified email, even for an admin", async () => {
    const r = await google(ADMIN, { verified: false });
    expect(r.session).toBeNull();
    expect(r.query?.get("error")).toBe("token");
  });

  it("switching to another account after a rejection works and lands on next", async () => {
    const outsider = fresh("personal");
    const work = fresh("work");
    await (await asAdmin()).req("POST", "/admin/allowlist", { email: work });
    const first = await google(outsider, { next: "/join/ABCDE-FGHJK" });
    expect(first.query?.get("error")).toBe("not_invited");
    // The login screen sends them back through /auth/google with the same next.
    const second = await google(work, { next: first.query!.get("next")! });
    expect(second.location).toBe("/join/ABCDE-FGHJK");
    expect(second.session).not.toBeNull();
  });

  it("the localhost dev login is unaffected", async () => {
    const u = await user("dev-only");
    expect((await u.req<Me>("GET", "/me")).status).toBe(200);
  });
});

describe("admin: the allowlist", () => {
  it("lists admins (parsed from ADMIN_EMAILS) and allowed emails", async () => {
    const admin = await asAdmin();
    const r = await admin.req<Allowlist>("GET", "/admin/allowlist");
    expect(r.status).toBe(200);
    expect(r.body.admins).toEqual(["root@admin.test", "second@admin.test"]);
    expect(Array.isArray(r.body.allowed)).toBe(true);
  });

  it("adds emails trimmed and lowercased, once, recording who added them", async () => {
    const admin = await asAdmin();
    const email = fresh("Mixed");
    await admin.req("POST", "/admin/allowlist", { email: ` ${email} ` });
    const again = await admin.req<Allowlist>("POST", "/admin/allowlist", { email: email.toUpperCase() });
    expect(again.status).toBe(200);
    const rows = again.body.allowed.filter((a) => a.email === email.toLowerCase());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.added_by).toBe(ADMIN);
    expect(typeof rows[0]!.created_at).toBe("number");
    const sorted = [...again.body.allowed.map((a) => a.email)].sort();
    expect(again.body.allowed.map((a) => a.email)).toEqual(sorted);
  });

  it("rejects things that aren't email addresses, including ones that would break the DELETE path", async () => {
    const admin = await asAdmin();
    for (const email of ["", "nope", "a@b", "a b@c.com", "a@b.com,c@d.com", 42, null, `${"x".repeat(250)}@e.com`, "a@b.c/d", "a/b@c.com", "a\\b@c.com", "a@..b", "a@b..c", "a..b@c.com", ".a@b.com", "a.@b.com", "a@-b.com", "a@b-.com", "a@b.c?x", "a@b.c#x", "a\u0000@b.com"]) {
      const r = await admin.req("POST", "/admin/allowlist", { email });
      expect(r.status, String(email)).toBe(400);
    }
  });

  it("protects admins: can't be added or removed, in any case", async () => {
    const admin = await asAdmin();
    expect((await admin.req("POST", "/admin/allowlist", { email: "Second@Admin.Test" })).status).toBe(400);
    for (const e of ["root@admin.test", "ROOT@ADMIN.TEST", " root@admin.test "]) {
      const r = await admin.req<ApiErrorBody>("DELETE", `/admin/allowlist/${encodeURIComponent(e)}`);
      expect(r.status, e).toBe(400);
    }
    expect((await admin.req<Me>("GET", "/me")).body.is_admin).toBe(true);
    expect((await google(ADMIN)).session).not.toBeNull();
  });

  it("removing an email signs that person out everywhere, at once, and keeps them out", async () => {
    const admin = await asAdmin();
    const email = fresh("revoked");
    await admin.req("POST", "/admin/allowlist", { email });
    // Two devices; Google reports the address with different case than the list.
    const phone = client("", (await google(email.toUpperCase())).session!);
    const laptop = client("", (await google(email)).session!);
    const bystander = await user("bystander");
    expect((await phone.req("GET", "/me")).status).toBe(200);
    expect((await laptop.req("GET", "/me")).status).toBe(200);

    const r = await admin.req<Allowlist>("DELETE", `/admin/allowlist/${encodeURIComponent(email.replace("revoked", "Revoked"))}`);
    expect(r.status).toBe(200);
    expect(r.body.allowed.map((a) => a.email)).not.toContain(email);

    expect((await phone.req("GET", "/me")).status).toBe(401);
    expect((await laptop.req("POST", "/sync", { groups: {} })).status).toBe(401);
    expect((await bystander.req("GET", "/me")).status).toBe(200);
    expect((await admin.req("GET", "/me")).status).toBe(200);
    const back = await google(email);
    expect(back.session).toBeNull();
    expect(back.query?.get("error")).toBe("not_invited");
  });

  it("an address with unusual but valid characters can be added and removed again", async () => {
    const admin = await asAdmin();
    const odd = `o'brien+x#1?y-${Date.now()}@mail.example.co.in`;
    expect((await admin.req<Allowlist>("POST", "/admin/allowlist", { email: odd })).body.allowed.map((a) => a.email)).toContain(odd);
    const r = await admin.req<Allowlist>("DELETE", `/admin/allowlist/${encodeURIComponent(odd)}`);
    expect(r.status).toBe(200);
    expect(r.body.allowed.map((a) => a.email)).not.toContain(odd);
  });

  it("removing an email that isn't listed is harmless", async () => {
    const admin = await asAdmin();
    const r = await admin.req<Allowlist>("DELETE", `/admin/allowlist/${encodeURIComponent(fresh("never"))}`);
    expect(r.status).toBe(200);
  });

  it("is_admin comes back on /me, /sync and PATCH /me", async () => {
    const admin = await asAdmin();
    expect((await admin.req<Me>("GET", "/me")).body.is_admin).toBe(true);
    expect((await admin.req<SyncResponse>("POST", "/sync", { groups: {} })).body.me.is_admin).toBe(true);
    expect((await admin.req<Me>("PATCH", "/me", { upi_id: "root@okaxis" })).body.is_admin).toBe(true);
    const plain = await user("plain");
    expect((await plain.req<Me>("GET", "/me")).body.is_admin).toBe(false);
    expect((await plain.req<Me>("PATCH", "/me", { name: "plain" })).body.is_admin).toBe(false);
  });
});

describe("admin routes are invisible to everyone else", () => {
  const routes: [string, string, unknown?][] = [
    ["GET", "/admin/allowlist"],
    ["POST", "/admin/allowlist", { email: "sneaky@example.com" }],
    ["DELETE", `/admin/allowlist/${encodeURIComponent("sneaky@example.com")}`],
    ["DELETE", `/admin/allowlist/${encodeURIComponent("root@admin.test")}`],
    ["GET", "/admin/anything-else"],
  ];

  it("404 for a signed-in non-admin, even one on the allowlist", async () => {
    const admin = await asAdmin();
    const email = fresh("listed");
    await admin.req("POST", "/admin/allowlist", { email });
    const listed = client("", (await google(email)).session!);
    for (const who of [await user("nobody"), listed]) {
      for (const [m, p, b] of routes) {
        const r = await who.req<ApiErrorBody>(m, p, b);
        expect(r.status, `${m} ${p}`).toBe(404);
        expect(r.body.error.code).toBe("not_found");
      }
    }
    const list = await admin.req<Allowlist>("GET", "/admin/allowlist");
    expect(list.body.allowed.map((a) => a.email)).not.toContain("sneaky@example.com");
  });

  it("404 for a stranger with no session or a made-up one", async () => {
    for (const cookie of ["", "split_sid=not-a-real-session"]) {
      for (const [m, p, b] of routes) {
        const r = await client("", cookie).req(m, p, b);
        expect(r.status, `${m} ${p} ${cookie}`).toBe(404);
      }
    }
  });

  it("an admin's writes still need our Origin", async () => {
    const admin = await asAdmin();
    const email = fresh("csrf");
    for (const origin of ["https://evil.example", ""]) {
      const headers = origin ? { Origin: origin } : { Origin: "null" };
      expect((await admin.req("POST", "/admin/allowlist", { email }, headers)).status).toBe(403);
    }
    await admin.req("POST", "/admin/allowlist", { email });
    expect((await admin.req("DELETE", `/admin/allowlist/${encodeURIComponent(email)}`, undefined, { Origin: "https://evil.example" })).status).toBe(403);
    const list = await admin.req<Allowlist>("GET", "/admin/allowlist");
    expect(list.body.allowed.map((a) => a.email)).toContain(email);
  });
});
