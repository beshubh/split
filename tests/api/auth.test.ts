import { exports, env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeNext } from "../../worker/auth";
import app from "../../worker/index";
import { ORIGIN, user } from "./helpers";

describe("dev login", () => {
  it("works on localhost with DEV_AUTH=1", async () => {
    const r = await exports.default.fetch(`${ORIGIN}/api/auth/dev?email=a@b.c`);
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toMatch(/split_sid=.+HttpOnly/i);
  });
  it("is a 404 on any other host", async () => {
    const r = await exports.default.fetch("https://split.example.com/api/auth/dev?email=a@b.c");
    expect(r.status).toBe(404);
    expect(r.headers.get("set-cookie")).toBeNull();
  });
  it("is a 404 when DEV_AUTH isn't 1, even on localhost", async () => {
    for (const DEV_AUTH of ["", "0", "true"]) {
      const r = await app.fetch(new Request(`${ORIGIN}/api/auth/dev?email=a@b.c`), { ...env, DEV_AUTH });
      expect(r.status).toBe(404);
    }
  });
});

describe("sessions", () => {
  it("stores only the hash of the cookie, with a 90-day lifetime", async () => {
    const c = await user("hash");
    const token = c.cookie.split("=")[1]!;
    const rows = await env.DB.prepare("SELECT token_hash, expires_at - created_at AS life FROM sessions WHERE user_id = ?").bind(c.userId).all<{ token_hash: string; life: number }>();
    expect(rows.results[0]!.token_hash).not.toBe(token);
    expect(rows.results[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows.results[0]!.life).toBe(90 * 864e5);
  });
  it("logout ends the session", async () => {
    const c = await user("bye");
    expect((await c.req("GET", "/me")).status).toBe(200);
    expect((await c.req("POST", "/auth/logout")).status).toBe(200);
    expect((await c.req("GET", "/me")).status).toBe(401);
  });
  it("needs a session everywhere but auth", async () => {
    const r = await exports.default.fetch(`${ORIGIN}/api/me`);
    expect(r.status).toBe(401);
  });
});

describe("origin check", () => {
  it("rejects mutating requests from other origins or with no origin", async () => {
    const c = await user("origin");
    expect((await c.req("PATCH", "/me", { name: "x" }, { Origin: "https://evil.example" })).status).toBe(403);
    const r = await exports.default.fetch(`${ORIGIN}/api/me`, { method: "PATCH", headers: { Cookie: c.cookie }, body: '{"name":"x"}' });
    expect(r.status).toBe(403);
    expect((await c.req("PATCH", "/me", { name: "fine" })).status).toBe(200);
  });
});

describe("safeNext", () => {
  it("allows only same-origin relative paths", () => {
    expect(safeNext("/g/abc?x=1#y")).toBe("/g/abc?x=1#y");
    for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "evil", "", null, undefined, "/\tx"]) expect(safeNext(bad)).toBe("/");
  });

  it("never sends someone back to the login screen (it would loop)", () => {
    for (const loop of ["/login", "/login/", "/login?next=/login", "/login?error=cancelled", "/login#x"]) expect(safeNext(loop)).toBe("/");
    expect(safeNext("/logins")).toBe("/logins");
  });
});

describe("google", () => {
  afterEach(() => vi.restoreAllMocks());

  async function start(next = "/join/ABCDE") {
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/google?next=${encodeURIComponent(next)}`), env);
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location")!);
    const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
    return { loc, cookie };
  }

  function idToken(claims: Record<string, unknown>) {
    const b = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    return `${b({ alg: "RS256" })}.${b(claims)}.sig`;
  }

  async function finish(cookie: string, state: string, claims: Record<string, unknown>) {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id_token: idToken(claims) }));
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?code=abc&state=${state}`, { headers: { Cookie: cookie } }), env);
    return { r, spy };
  }

  it("redirects to Google with PKCE, state and nonce", async () => {
    const { loc, cookie } = await start();
    expect(loc.origin + loc.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(loc.searchParams.get("state")).toBeTruthy();
    expect(loc.searchParams.get("nonce")).toBeTruthy();
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(cookie).toMatch(/^oauth_tx=/);
  });

  it("signs in with a valid token and returns to the same-origin path", async () => {
    const { loc, cookie } = await start("/join/ABCDE");
    const claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: Date.now() / 1000 + 300, nonce: loc.searchParams.get("nonce"), sub: "g-123", email: "root@admin.test", email_verified: true, name: "Asha" };
    const { r, spy } = await finish(cookie, loc.searchParams.get("state")!, claims);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/join/ABCDE");
    expect(r.headers.get("set-cookie")).toMatch(/split_sid=/);
    const sent = spy.mock.calls[0]![1]!.body as URLSearchParams;
    expect(sent.get("code_verifier")).toBeTruthy();
    expect(sent.get("grant_type")).toBe("authorization_code");
  });

  for (const [what, bad] of [
    ["issuer", { iss: "https://evil.example" }],
    ["audience", { aud: "someone-else" }],
    ["expiry", { exp: Date.now() / 1000 - 10 }],
    ["nonce", { nonce: "wrong" }],
  ] as const) {
    it(`rejects a token with the wrong ${what}`, async () => {
      const { loc, cookie } = await start();
      const claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: Date.now() / 1000 + 300, nonce: loc.searchParams.get("nonce"), sub: "g-1", email: "g@x.com", email_verified: true, ...bad };
      const { r } = await finish(cookie, loc.searchParams.get("state")!, claims);
      expect(r.headers.get("location")).toBe("/login?error=token&next=%2Fjoin%2FABCDE");
      expect(r.headers.get("set-cookie") ?? "").not.toMatch(/split_sid=[^;]/);
    });
  }

  it("rejects a token without email_verified: true", async () => {
    const { loc, cookie } = await start();
    const claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: Date.now() / 1000 + 300, nonce: loc.searchParams.get("nonce"), sub: "g-2", email: "g@x.com" };
    const { r } = await finish(cookie, loc.searchParams.get("state")!, claims);
    expect(r.headers.get("location")).toBe("/login?error=token&next=%2Fjoin%2FABCDE");
  });

  it("keeps where they were going when they cancel at Google's account picker", async () => {
    const { loc, cookie } = await start("/join/ABCDE-FGHJK");
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?error=access_denied&state=${loc.searchParams.get("state")}`, { headers: { Cookie: cookie } }), env);
    expect(r.headers.get("location")).toBe("/login?error=cancelled&next=%2Fjoin%2FABCDE-FGHJK");
  });

  it("keeps next when the code exchange fails or the state is wrong", async () => {
    let { loc, cookie } = await start("/g/abc");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 400 }));
    let r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?code=abc&state=${loc.searchParams.get("state")}`, { headers: { Cookie: cookie } }), env);
    expect(r.headers.get("location")).toBe("/login?error=exchange&next=%2Fg%2Fabc");
    ({ loc, cookie } = await start("/g/abc"));
    r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?code=abc&state=wrong`, { headers: { Cookie: cookie } }), env);
    expect(r.headers.get("location")).toBe("/login?error=state&next=%2Fg%2Fabc");
  });

  it("drops a next that points at the login screen", async () => {
    const { loc, cookie } = await start("/login?next=/login");
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?error=access_denied&state=${loc.searchParams.get("state")}`, { headers: { Cookie: cookie } }), env);
    expect(r.headers.get("location")).toBe("/login?error=cancelled");
  });

  it("rejects a malformed id token without a 500", async () => {
    const { loc, cookie } = await start();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id_token: "not.base64!!!.x" }));
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/callback?code=abc&state=${loc.searchParams.get("state")}`, { headers: { Cookie: cookie } }), env);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/login?error=token&next=%2Fjoin%2FABCDE");
  });

  it("won't start sign-in without both client id and secret", async () => {
    const r = await app.fetch(new Request(`${ORIGIN}/api/auth/google`), { ...env, GOOGLE_CLIENT_SECRET: "" });
    expect(r.status).toBe(500);
    expect(r.headers.get("location")).toBeNull();
  });

  it("rejects a mismatched state", async () => {
    const { cookie } = await start();
    const { r } = await finish(cookie, "forged", {});
    expect(r.headers.get("location")).toBe("/login?error=state&next=%2Fjoin%2FABCDE");
  });
});
