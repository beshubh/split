/**
 * The OAuth 2.1 authorization server for the MCP server: discovery, dynamic client registration,
 * consent (sign-in bounce, allowlist, escaping, CSRF), PKCE, refresh rotation, revocation, and the
 * grants people can see and disconnect from /me. Real D1; Google's token endpoint is stubbed.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OAuthGrantsResponse } from "../../shared/api";
import { safeNext } from "../../worker/auth";
import { parseScope, redirectUriProblem } from "../../worker/oauth";
import {
  authorizePage,
  authParams,
  client,
  connect,
  google,
  newClient,
  ORIGIN,
  pkce,
  REDIRECT,
  registerClient,
  rpc,
  submitConsent,
  tokenRequest,
  user,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

const ADMIN = "root@admin.test";
let k = 0;
const fresh = (tag: string) => `${tag}-${Date.now()}-${k++}@example.com`;
const get = (path: string, init: RequestInit = {}) => exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });

function expectOpen(r: Response) {
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect(r.headers.get("access-control-allow-origin")).toBe("*");
  expect(r.headers.get("access-control-allow-credentials")).toBeNull();
}

/** Consent for `cookie`, then approve or deny; returns the redirect and the verifier. */
async function consent(cookie: string, clientId: string, opts: { decision?: string; access?: string; over?: Record<string, string> } = {}) {
  const { verifier, challenge } = await pkce();
  const page = await authorizePage(cookie, authParams(clientId, challenge, opts.over));
  expect(page.status).toBe(200);
  const res = await submitConsent(`${cookie}; ${page.csrfCookie}`, { ...page.fields, decision: opts.decision ?? "approve", ...(opts.access ? { access: opts.access } : {}) });
  return { res, location: new URL(res.headers.get("location") ?? "about:blank"), verifier, page };
}

async function codeFor(cookie: string, clientId: string, over: Record<string, string> = {}) {
  const r = await consent(cookie, clientId, { over });
  expect(r.res.status).toBe(302);
  return { code: r.location.searchParams.get("code")!, verifier: r.verifier };
}

const exchange = (clientId: string, code: string, verifier: string, over: Record<string, string> = {}) =>
  tokenRequest({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, ...over });

const count = async (sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).first<{ n: number }>())!.n;

describe("discovery", () => {
  it("serves protected resource metadata at the root and the /mcp path", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expectOpen(r);
      expect(await r.json()).toEqual({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
        scopes_supported: ["read", "read_write"],
        bearer_methods_supported: ["header"],
      });
    }
  });

  it("serves authorization server metadata", async () => {
    const r = await get("/.well-known/oauth-authorization-server");
    expect(r.status).toBe(200);
    expectOpen(r);
    expect(await r.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["read", "read_write"],
    });
  });

  it("answers CORS preflights on every open endpoint, without credentials", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/oauth/register", "/oauth/token", "/oauth/revoke"]) {
      const r = await get(path, { method: "OPTIONS", headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" } });
      expect(r.status).toBe(204);
      expectOpen(r);
      expect(r.headers.get("access-control-allow-headers")).toContain("Authorization");
    }
  });
});

describe("dynamic client registration", () => {
  it("registers a public client: RFC 7591 answer, stored as sent", async () => {
    const r = await registerClient({ client_name: "  Claude   Desktop ", redirect_uris: [REDIRECT, "https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "client_secret_post" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      client_name: "Claude Desktop",
      redirect_uris: [REDIRECT, "https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(r.body.client_secret).toBeUndefined();
    expect(typeof r.body.client_id).toBe("string");
    expect(Math.abs((r.body.client_id_issued_at as number) - Date.now() / 1000)).toBeLessThan(60);
    const row = await env.DB.prepare("SELECT client_name, redirect_uris FROM oauth_clients WHERE client_id = ?1").bind(r.body.client_id).first<{ client_name: string; redirect_uris: string }>();
    expect(row!.client_name).toBe("Claude Desktop");
    expect(JSON.parse(row!.redirect_uris)).toEqual([REDIRECT, "https://claude.ai/api/mcp/auth_callback"]);
  });

  it("names it MCP Client when no name is given", async () => {
    const r = await registerClient({ client_name: undefined });
    expect(r.body.client_name).toBe("MCP Client");
    expect((await registerClient({ client_name: "   " })).body.client_name).toBe("MCP Client");
  });

  it("allows https, loopback http, and native app schemes", async () => {
    const ok = [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://example.com:8443/cb?x=1",
      "http://localhost:6274/oauth/callback",
      "http://localhost/cb",
      "http://127.0.0.1:33418/",
      "http://[::1]:8080/callback",
      "cursor://anysphere.cursor-retrieval/oauth/user-split/callback",
      "claude://claude.ai/settings/connectors",
      "vscode://vscode.github-authentication/did-authenticate",
      "com.example.app:/oauth2redirect",
    ];
    for (const u of ok) {
      expect(redirectUriProblem(u), u).toBeNull();
      expect((await registerClient({ redirect_uris: [u] })).status, u).toBe(201);
    }
  });

  it("refuses anything else, and saves nothing", async () => {
    const bad: unknown[] = [
      "http://example.com/cb",
      "http://localhost.evil.com/cb",
      "http://127.0.0.1.nip.io/cb",
      "https://example.com/cb#frag",
      "http://localhost:3000/cb#",
      "cursor://x/cb#a",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/uuid",
      "/relative/cb",
      "example.com/cb",
      "https://exa mple.com/cb",
      "https://user:pw@example.com/cb",
      "https://example.com/\\evil",
      `https://example.com/${"a".repeat(600)}`,
      "",
      42,
      null,
    ];
    const before = await count("SELECT count(*) AS n FROM oauth_clients");
    for (const u of bad) {
      const r = await registerClient({ redirect_uris: [REDIRECT, u] });
      expect(r.status, String(u)).toBe(400);
      expect(r.body.error, String(u)).toBe("invalid_redirect_uri");
      expect(typeof r.body.error_description).toBe("string");
    }
    for (const uris of [[], "https://example.com/cb", undefined, Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`)]) {
      const r = await registerClient({ redirect_uris: uris });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("invalid_redirect_uri");
    }
    expect(await count("SELECT count(*) AS n FROM oauth_clients")).toBe(before);
  });

  it("checks client_name and the body", async () => {
    expect((await registerClient({ client_name: 7 })).body.error).toBe("invalid_client_metadata");
    expect((await registerClient({ client_name: "x".repeat(121) })).body.error).toBe("invalid_client_metadata");
    expect((await registerClient({ client_name: "bad\u0000name" })).status).toBe(400);
    expect((await registerClient({ client_name: "x".repeat(120) })).status).toBe(201);
    const notJson = await get("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{nope" });
    expect(notJson.status).toBe(400);
    const big = await get("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], pad: "x".repeat(17 * 1024) }) });
    expect(big.status).toBe(413);
    expectOpen(big);
  });

  it("prunes idle clients over 30 days old, keeping ones with grants or codes", async () => {
    const old = Date.now() - 31 * 864e5;
    const idle = crypto.randomUUID();
    const granted = crypto.randomUUID();
    const pending = crypto.randomUUID();
    const recent = crypto.randomUUID();
    const u = await user("pruner");
    for (const [id, t] of [[idle, old], [granted, old], [pending, old], [recent, Date.now() - 29 * 864e5]] as const) {
      await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, last_used_at) VALUES (?1, 'x', '[]', ?2, ?2)").bind(id, t).run();
    }
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (id, client_id, user_id, access_hash, refresh_hash, scope, created_at, access_expires_at, refresh_expires_at, last_used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'read', ?6, ?6, ?6, ?6)`,
    )
      .bind(crypto.randomUUID(), granted, u.userId, crypto.randomUUID(), crypto.randomUUID(), Date.now() + 864e5)
      .run();
    await env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, created_at, expires_at) VALUES (?1, ?2, ?3, 'x', 'x', 'read', ?4, ?5)`,
    )
      .bind(crypto.randomUUID(), pending, u.userId, Date.now(), Date.now() + 60_000)
      .run();
    expect((await registerClient()).status).toBe(201);
    const left = async (id: string) => count("SELECT count(*) AS n FROM oauth_clients WHERE client_id = ?1", id);
    expect(await left(idle)).toBe(0);
    expect(await left(granted)).toBe(1);
    expect(await left(pending)).toBe(1);
    expect(await left(recent)).toBe(1);
  });

  it("caps idle clients so registration can't fill the database", async () => {
    // Enough idle rows to pass the cap: the oldest go first.
    const t = Date.now() - 864e5;
    const stmts = [];
    for (let i = 0; i < 510; i++) {
      stmts.push(env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, last_used_at) VALUES (?1, 'spam', '[]', ?2, ?2)").bind(`spam-${i}-${crypto.randomUUID()}`, t + i));
    }
    await env.DB.batch(stmts);
    const r = await registerClient();
    expect(r.status).toBe(201);
    const idle = await count(
      `SELECT count(*) AS n FROM oauth_clients c WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
         AND NOT EXISTS (SELECT 1 FROM oauth_codes k WHERE k.client_id = c.client_id)`,
    );
    expect(idle).toBeLessThanOrEqual(500);
    expect(await count("SELECT count(*) AS n FROM oauth_clients WHERE client_id = ?1", r.body.client_id)).toBe(1);
  });
});

describe("authorization request checks", () => {
  it("shows a 400 page, never a redirect, for an unknown client or an unregistered redirect_uri", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { challenge } = await pkce();
    const cases: Record<string, string>[] = [
      { client_id: "nope" },
      { client_id: "" },
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: `${REDIRECT}/` },
      { redirect_uri: "" },
    ];
    for (const over of cases) {
      for (const cookie of [a.cookie, ""]) {
        const p = await authorizePage(cookie, authParams(clientId, challenge, over));
        expect(p.status, JSON.stringify(over)).toBe(400);
        expect(p.headers.get("location")).toBeNull();
        expect(p.headers.get("content-type")).toContain("text/html");
        expect(p.headers.get("x-frame-options")).toBe("DENY");
        expect(p.html).not.toContain("evil.example");
      }
    }
  });

  it("redirects other problems back to the app, with the state", async () => {
    const clientId = await newClient();
    const { challenge } = await pkce();
    const cases: [Record<string, string>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: "" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge: `${challenge}!` }, "invalid_request"],
      [{ scope: "admin" }, "invalid_scope"],
      [{ resource: "https://evil.example/mcp" }, "invalid_target"],
      [{ resource: `${ORIGIN}/api` }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const r = await get(`/oauth/authorize?${new URLSearchParams(authParams(clientId, challenge, over))}`);
      expect(r.status, JSON.stringify(over)).toBe(302);
      const loc = new URL(r.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
      expect(loc.searchParams.get("error"), JSON.stringify(over)).toBe(error);
      expect(loc.searchParams.get("state")).toBe("st-123");
      expect(loc.searchParams.get("code")).toBeNull();
    }
    // A parameter sent twice is refused.
    const dup = await get(`/oauth/authorize?${new URLSearchParams(authParams(clientId, challenge))}&scope=read&scope=read_write`);
    expect(new URL(dup.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  it("normalizes scopes", () => {
    expect(parseScope(undefined)).toBe("read_write");
    expect(parseScope("")).toBe("read_write");
    expect(parseScope("read")).toBe("read");
    expect(parseScope("read_write")).toBe("read_write");
    expect(parseScope("read read_write")).toBe("read_write");
    expect(parseScope("offline_access read")).toBe("read");
    expect(parseScope("offline_access")).toBe("read_write");
    expect(parseScope("admin")).toBeNull();
    expect(parseScope("read admin")).toBe("read");
  });

  it("accepts the resource with or without a trailing slash", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { challenge } = await pkce();
    expect((await authorizePage(a.cookie, authParams(clientId, challenge, { resource: `${ORIGIN}/mcp/` }))).status).toBe(200);
    const none = authParams(clientId, challenge);
    delete none.resource;
    expect((await authorizePage(a.cookie, none)).status).toBe(200);
  });
});

describe("the authorization code flow", () => {
  it("bounces to sign-in, enforces the allowlist through Google, and comes back to consent", async () => {
    const clientId = await newClient("Claude");
    const { verifier, challenge } = await pkce();
    const qs = new URLSearchParams(authParams(clientId, challenge));
    const path = `/oauth/authorize?${qs}`;

    // Not signed in: to the login screen, which keeps the whole request in next.
    const bounce = await get(path);
    expect(bounce.status).toBe(302);
    const loc = new URL(bounce.headers.get("location")!, ORIGIN);
    expect(loc.pathname).toBe("/login");
    const next = loc.searchParams.get("next")!;
    expect(next).toBe(path);
    expect(safeNext(next)).toBe(path);

    // Someone not invited is turned away by Google sign-in, next intact.
    const stranger = await google(fresh("stranger"), { next });
    expect(stranger.session).toBeNull();
    expect(stranger.query?.get("error")).toBe("not_invited");
    expect(stranger.query?.get("next")).toBe(path);

    // Once allowed, sign-in lands straight back on the authorization request.
    const email = fresh("friend");
    const admin = await user("root", ADMIN);
    expect((await admin.req("POST", "/admin/allowlist", { email })).status).toBe(200);
    const login = await google(email, { next });
    expect(login.location).toBe(path);
    const page = await authorizePage(login.session!, Object.fromEntries(qs));
    expect(page.status).toBe(200);
    expect(page.html).toContain("connect <span class=\"wrap\">Claude</span>");
    expect(page.html).toContain(email);

    const res = await submitConsent(`${login.session}; ${page.csrfCookie}`, { ...page.fields, decision: "approve", access: "read_write" });
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const t = await exchange(clientId, code, verifier);
    expect(t.status).toBe(200);
    expect(t.body.scope).toBe("read_write");
  });

  it("renders consent with everything escaped, framing denied, and a short-lived CSRF cookie", async () => {
    const a = await user(`<img src=x onerror=alert(1)>`);
    const clientId = await newClient(`"><script>alert('pwn')</script>`);
    const { challenge } = await pkce();
    const page = await authorizePage(a.cookie, authParams(clientId, challenge, { state: `"><script>alert(2)</script>` }));
    expect(page.status).toBe(200);
    expect(page.html).not.toContain("<script>");
    expect(page.html).not.toContain("<img src=x");
    expect(page.html).toContain("&lt;script&gt;alert(&#39;pwn&#39;)&lt;/script&gt;");
    expect(page.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(page.fields.state).toBe(`"><script>alert(2)</script>`);
    expect(page.fields.redirect_uri).toBe(REDIRECT);
    expect(page.html).toContain("localhost:6274");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    const set = page.headers.getSetCookie().find((c) => c.startsWith("oauth_csrf="))!;
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).toMatch(/Path=\/oauth/);
    expect(set).toMatch(/Max-Age=600/);
    expect(page.csrfCookie!.length).toBeGreaterThan("oauth_csrf=".length + 40);
    // Both choices when the app asks to write; read & write first.
    expect(page.html).toMatch(/value="read_write" checked/);
    expect(page.html).toContain('value="read"');
  });

  it("offers only read access when only read was asked for", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { challenge } = await pkce();
    const page = await authorizePage(a.cookie, authParams(clientId, challenge, { scope: "read" }));
    expect(page.html).not.toContain('value="read_write"');
    expect(page.html).toMatch(/value="read" checked/);
  });

  it("refuses the consent post from another site, or without the matching CSRF token", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { challenge } = await pkce();
    const page = await authorizePage(a.cookie, authParams(clientId, challenge));
    const both = `${a.cookie}; ${page.csrfCookie}`;
    const approve = { ...page.fields, decision: "approve" };
    const attempts: [string, Record<string, string>, { origin?: string | null }][] = [
      [both, approve, { origin: null }],
      [both, approve, { origin: "https://evil.example" }],
      [both, approve, { origin: "null" }],
      [a.cookie, approve, {}],
      [both, { ...approve, csrf: "" }, {}],
      [both, { ...approve, csrf: `${page.fields.csrf}x` }, {}],
      [`${a.cookie}; oauth_csrf=forged`, { ...approve, csrf: "forged-but-different" }, {}],
    ];
    for (const [cookie, fields, opts] of attempts) {
      const r = await submitConsent(cookie, fields, opts);
      expect(r.status).toBe(403);
      expect(r.headers.get("location")).toBeNull();
      expect(await r.text()).toContain("<html");
    }
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE client_id = ?1", clientId)).toBe(0);
    // The real one still works, and the CSRF cookie is cleared.
    const ok = await submitConsent(both, approve);
    expect(ok.status).toBe(302);
    expect(ok.headers.getSetCookie().some((c) => c.startsWith("oauth_csrf=") && /Max-Age=0/i.test(c))).toBe(true);
  });

  it("re-checks the request on the post: no swapped redirect, no wider scope, still signed in", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { challenge } = await pkce();
    const page = await authorizePage(a.cookie, authParams(clientId, challenge, { scope: "read" }));
    const both = `${a.cookie}; ${page.csrfCookie}`;
    const swapped = await submitConsent(both, { ...page.fields, redirect_uri: "https://evil.example/cb", decision: "approve" });
    expect(swapped.status).toBe(400);
    expect(swapped.headers.get("location")).toBeNull();
    const wider = await submitConsent(both, { ...page.fields, decision: "approve", access: "read_write" });
    expect(wider.status).toBe(400);
    const nonsense = await submitConsent(both, { ...page.fields, decision: "maybe" });
    expect(nonsense.status).toBe(400);
    const signedOut = await submitConsent(`${page.csrfCookie}`, { ...page.fields, decision: "approve" });
    expect(signedOut.status).toBe(401);
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE client_id = ?1", clientId)).toBe(0);
  });

  it("deny sends access_denied back with the state, and issues nothing", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const r = await consent(a.cookie, clientId, { decision: "deny" });
    expect(r.res.status).toBe(302);
    expect(`${r.location.origin}${r.location.pathname}`).toBe(REDIRECT);
    expect(r.location.searchParams.get("error")).toBe("access_denied");
    expect(r.location.searchParams.get("state")).toBe("st-123");
    expect(r.location.searchParams.get("code")).toBeNull();
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE client_id = ?1", clientId)).toBe(0);
  });

  it("approve stores only a hash of a one-minute code, and the code works once with the right verifier", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { code, verifier } = await codeFor(a.cookie, clientId);
    expect(code.length).toBeGreaterThanOrEqual(43);
    const row = await env.DB.prepare("SELECT code_hash, scope, resource, expires_at - created_at AS ttl FROM oauth_codes WHERE client_id = ?1").bind(clientId).first<{ code_hash: string; scope: string; resource: string; ttl: number }>();
    expect(row!.code_hash).not.toContain(code);
    expect(row!.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.ttl).toBe(60_000);
    expect(row!.scope).toBe("read_write");
    expect(row!.resource).toBe(`${ORIGIN}/mcp`);

    const t = await exchange(clientId, code, verifier);
    expect(t.status).toBe(200);
    expectOpen(new Response(null, { headers: t.headers }));
    expect(t.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read_write" });
    expect(typeof t.body.access_token).toBe("string");
    expect(typeof t.body.refresh_token).toBe("string");
    expect(t.body.access_token).not.toBe(t.body.refresh_token);
    const stored = await env.DB.prepare("SELECT access_hash, refresh_hash, access_expires_at - created_at AS a, refresh_expires_at - created_at AS r FROM oauth_tokens WHERE client_id = ?1").bind(clientId).first<{ access_hash: string; refresh_hash: string; a: number; r: number }>();
    expect(stored!.access_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored!.access_hash).not.toBe(t.body.access_token);
    expect(stored!.a).toBe(3600_000);
    expect(stored!.r).toBe(90 * 864e5);
    expect((await rpc(t.body.access_token as string, "ping")).status).toBe(200);

    // Replay: the code is gone.
    const replay = await exchange(clientId, code, verifier);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("refuses a wrong verifier, and the code is then used up", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { code, verifier } = await codeFor(a.cookie, clientId);
    const other = await pkce();
    const wrong = await exchange(clientId, code, other.verifier);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");
    expect((await exchange(clientId, code, verifier)).body.error).toBe("invalid_grant");
  });

  it("refuses a mismatched redirect_uri, another client's id, a malformed verifier or an expired code", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const otherClient = await newClient();
    {
      const { code, verifier } = await codeFor(a.cookie, clientId);
      expect((await exchange(clientId, code, verifier, { redirect_uri: "http://localhost:6274/other" })).body.error).toBe("invalid_grant");
    }
    {
      const { code, verifier } = await codeFor(a.cookie, clientId);
      expect((await exchange(otherClient, code, verifier)).body.error).toBe("invalid_grant");
    }
    {
      const { code } = await codeFor(a.cookie, clientId);
      expect((await exchange(clientId, code, "short")).body.error).toBe("invalid_grant");
    }
    {
      const { code, verifier } = await codeFor(a.cookie, clientId);
      await env.DB.prepare("UPDATE oauth_codes SET expires_at = ?2 WHERE client_id = ?1").bind(clientId, Date.now() - 1).run();
      expect((await exchange(clientId, code, verifier)).body.error).toBe("invalid_grant");
    }
    {
      const { code, verifier } = await codeFor(a.cookie, clientId);
      expect((await exchange(clientId, code, verifier, { resource: "https://evil.example/mcp" })).body.error).toBe("invalid_target");
      // invalid_target is checked before the code is touched: it still works.
      expect((await exchange(clientId, code, verifier)).status).toBe(200);
    }
  });

  it("takes JSON token requests too, and says what's missing", async () => {
    const a = await user("asha");
    const clientId = await newClient();
    const { code, verifier } = await codeFor(a.cookie, clientId);
    const t = await tokenRequest({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }, "json");
    expect(t.status).toBe(200);
    expect((await tokenRequest({ grant_type: "authorization_code", client_id: clientId })).body.error).toBe("invalid_request");
    expect((await tokenRequest({ grant_type: "password", username: "x" })).body.error).toBe("unsupported_grant_type");
    expect((await tokenRequest({})).body.error).toBe("invalid_request");
    const text = await get("/oauth/token", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "grant_type=refresh_token" });
    expect(text.status).toBe(400);
  });

  it("lets the user grant read only when the app asked for read & write", async () => {
    const a = await user("asha");
    const t = await connect(a, { access: "read" });
    expect(t.scope).toBe("read");
  });
});

describe("refresh tokens", () => {
  it("rotate: new pair each time, the old refresh and access tokens stop working", async () => {
    const a = await user("asha");
    const t1 = await connect(a);
    const r1 = await tokenRequest({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: t1.client_id });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read_write" });
    expect(r1.body.access_token).not.toBe(t1.access_token);
    expect(r1.body.refresh_token).not.toBe(t1.refresh_token);
    expect((await rpc(t1.access_token, "ping")).status).toBe(401);
    expect((await rpc(r1.body.access_token as string, "ping")).status).toBe(200);
    // The rotated-out refresh token is refused, and doesn't disturb the live one.
    const again = await tokenRequest({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: t1.client_id });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe("invalid_grant");
    const r2 = await tokenRequest({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token as string, client_id: t1.client_id });
    expect(r2.status).toBe(200);
    // Still one grant.
    expect(await count("SELECT count(*) AS n FROM oauth_tokens WHERE client_id = ?1", t1.client_id)).toBe(1);
  });

  it("only one of two racing refreshes wins", async () => {
    const a = await user("asha");
    const t = await connect(a);
    const both = await Promise.all([1, 2].map(() => tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it("checks the client, expiry and scope", async () => {
    const a = await user("asha");
    const t = await connect(a);
    const other = await newClient();
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: other })).body.error).toBe("invalid_grant");
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token })).body.error).toBe("invalid_request");
    // Narrowing works; widening back doesn't.
    const narrow = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id, scope: "read" });
    expect(narrow.body.scope).toBe("read");
    const wide = await tokenRequest({ grant_type: "refresh_token", refresh_token: narrow.body.refresh_token as string, client_id: t.client_id, scope: "read_write" });
    expect(wide.body.error).toBe("invalid_scope");
    await env.DB.prepare("UPDATE oauth_tokens SET refresh_expires_at = ?2 WHERE client_id = ?1").bind(t.client_id, Date.now() - 1).run();
    const expired = await tokenRequest({ grant_type: "refresh_token", refresh_token: narrow.body.refresh_token as string, client_id: t.client_id });
    expect(expired.body.error).toBe("invalid_grant");
    expect(await count("SELECT count(*) AS n FROM oauth_tokens WHERE client_id = ?1", t.client_id)).toBe(0);
  });
});

describe("revocation", () => {
  it("revokes the whole grant by access or refresh token; unknown tokens are fine", async () => {
    const a = await user("asha");
    const t1 = await connect(a);
    const r = await get("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t1.access_token }).toString() });
    expect(r.status).toBe(200);
    expectOpen(r);
    expect(await r.json()).toEqual({});
    expect((await rpc(t1.access_token, "ping")).status).toBe(401);
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: t1.client_id })).body.error).toBe("invalid_grant");

    const t2 = await connect(a);
    const byRefresh = await get("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: t2.refresh_token, token_type_hint: "refresh_token" }) });
    expect(byRefresh.status).toBe(200);
    expect((await rpc(t2.access_token, "ping")).status).toBe(401);

    const unknown = await get("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "token=never-issued" });
    expect(unknown.status).toBe(200);
    const missing = await get("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" });
    expect(missing.status).toBe(400);
  });

  it("doesn't revoke another client's token when a client says who it is", async () => {
    const a = await user("asha");
    const t = await connect(a);
    const other = await newClient();
    await get("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t.access_token, client_id: other }).toString() });
    expect((await rpc(t.access_token, "ping")).status).toBe(200);
  });
});

describe("taking someone off the allowlist", () => {
  it("kills their MCP access, refresh tokens and pending codes at once", async () => {
    const admin = await user("root", ADMIN);
    const email = fresh("leaver");
    await admin.req("POST", "/admin/allowlist", { email });
    const login = await google(email);
    const them = client("", login.session!);
    const t = await connect(them);
    const pendingClient = await newClient();
    await codeFor(them.cookie, pendingClient);
    const id = (await env.DB.prepare("SELECT id FROM users WHERE email = ?1").bind(email).first<{ id: string }>())!.id;
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE user_id = ?1", id)).toBe(1);
    expect((await rpc(t.access_token, "ping")).status).toBe(200);

    const del = await admin.req("DELETE", `/admin/allowlist/${encodeURIComponent(email)}`);
    expect(del.status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM oauth_tokens WHERE user_id = ?1", id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE user_id = ?1", id)).toBe(0);
    const r = await rpc(t.access_token, "ping");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id })).body.error).toBe("invalid_grant");
  });

  it("refuses tokens and codes of someone who can't sign in any more, even if rows were left behind", async () => {
    const admin = await user("root", ADMIN);
    const email = fresh("ghost");
    await admin.req("POST", "/admin/allowlist", { email });
    const them = client("", (await google(email)).session!);
    const t = await connect(them);
    const c2 = await newClient();
    const { code, verifier } = await codeFor(them.cookie, c2);
    // Off the list, but nothing else cleaned up.
    await env.DB.prepare("DELETE FROM allowed_emails WHERE email = ?1").bind(email).run();
    expect((await rpc(t.access_token, "ping")).status).toBe(401);
    expect((await exchange(c2, code, verifier)).body.error).toBe("invalid_grant");
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id })).body.error).toBe("invalid_grant");
    // And the consent page turns them away.
    const { challenge } = await pkce();
    expect((await authorizePage(them.cookie, authParams(c2, challenge))).status).toBe(403);
  });
});

describe("connected apps on /me", () => {
  it("lists the caller's grants, without secrets, and disconnects one", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const t1 = await connect(a, { name: "Claude" });
    const t2 = await connect(a, { name: "ChatGPT", access: "read" });
    await connect(b, { name: "Bo's app" });
    const list = await a.req<OAuthGrantsResponse>("GET", "/oauth/grants");
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(list.body.grants.map((g) => [g.client_name, g.scope]).sort()).toEqual([
      ["ChatGPT", "read"],
      ["Claude", "read_write"],
    ]);
    for (const g of list.body.grants) {
      expect(Object.keys(g).sort()).toEqual(["client_name", "created_at", "id", "last_used_at", "scope"]);
      expect(JSON.stringify(g)).not.toContain(t1.access_token);
    }
    const claude = list.body.grants.find((g) => g.client_name === "Claude")!;
    // Someone else can't disconnect it, or see that it exists.
    expect((await b.req("DELETE", `/oauth/grants/${claude.id}`)).status).toBe(404);
    expect((await a.req("DELETE", `/oauth/grants/not-a-uuid`)).status).toBe(404);
    // Not from another site.
    expect((await a.req("DELETE", `/oauth/grants/${claude.id}`, undefined, { Origin: "https://evil.example" })).status).toBe(403);
    const del = await a.req<{ ok: boolean }>("DELETE", `/oauth/grants/${claude.id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    expect((await rpc(t1.access_token, "ping")).status).toBe(401);
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: t1.client_id })).body.error).toBe("invalid_grant");
    expect((await rpc(t2.access_token, "ping")).status).toBe(200);
    expect((await a.req("DELETE", `/oauth/grants/${claude.id}`)).status).toBe(404);
    expect((await a.req<OAuthGrantsResponse>("GET", "/oauth/grants")).body.grants.map((g) => g.client_name)).toEqual(["ChatGPT"]);
    expect((await client("", "").req("GET", "/oauth/grants")).status).toBe(401);
  });

  it("marks a grant used when the MCP server is called, at most every five minutes", async () => {
    const a = await user("asha");
    const t = await connect(a);
    const old = Date.now() - 10 * 60_000;
    await env.DB.prepare("UPDATE oauth_tokens SET last_used_at = ?2 WHERE client_id = ?1").bind(t.client_id, old).run();
    await rpc(t.access_token, "ping");
    const after = await env.DB.prepare("SELECT last_used_at AS n FROM oauth_tokens WHERE client_id = ?1").bind(t.client_id).first<{ n: number }>();
    expect(after!.n).toBeGreaterThan(old);
    const recent = Date.now() - 60_000;
    await env.DB.prepare("UPDATE oauth_tokens SET last_used_at = ?2 WHERE client_id = ?1").bind(t.client_id, recent).run();
    await rpc(t.access_token, "ping");
    expect((await env.DB.prepare("SELECT last_used_at AS n FROM oauth_tokens WHERE client_id = ?1").bind(t.client_id).first<{ n: number }>())!.n).toBe(recent);
  });
});

describe("what OAuth can't reach", () => {
  it("bearer tokens open nothing under /api, admin included", async () => {
    const admin = await user("root", ADMIN);
    const t = await connect(admin);
    for (const path of ["/api/admin/allowlist", "/api/me", "/api/oauth/grants"]) {
      const r = await get(path, { headers: { Authorization: `Bearer ${t.access_token}` } });
      expect([401, 404]).toContain(r.status);
    }
  });
});
