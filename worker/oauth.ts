/**
 * OAuth 2.1 authorization server for the MCP server at /mcp: discovery (RFC 9728, RFC 8414),
 * dynamic client registration (RFC 7591, public clients only), the authorization code flow with
 * PKCE S256, refresh token rotation, and revocation (RFC 7009). Mounted on the root app, beside
 * /api: the token endpoints are called cross-origin by apps, and the consent form has its own
 * Origin + CSRF checks. Codes and tokens are random 32 bytes; only their SHA-256 is stored.
 */
import { type Context, Hono, type Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Me, OAuthScope } from "../shared/api";
import { APP_NAME, SESSION_COOKIE } from "../shared/constants";
import { uuidv7 } from "../shared/id";
import { cleanText } from "../shared/rules";
import { adminEmails } from "./access";
import { isLocalHost } from "./auth";
import { randomToken, safeEqual, sha256b64url, sha256hex } from "./crypto";
import * as db from "./db";

type Env = { Bindings: CloudflareBindings };
type C = Context<Env>;

export const SCOPES = ["read", "read_write"] as const satisfies readonly OAuthScope[];
export const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 90 * 864e5;
const CODE_TTL_MS = 60_000;
const CSRF_COOKIE = "oauth_csrf";
const MAX_REGISTER = 16 * 1024;
const MAX_FORM = 16 * 1024;
const MAX_REDIRECT_URIS = 10;
const MAX_URI = 512;
const MAX_STATE = 512;
const CLIENT_NAME_MAX = 120;
const DEFAULT_CLIENT_NAME = "MCP Client";
/** Clients with no grant and no code are pruned after this long unused, and beyond this many. */
const CLIENT_IDLE_MS = 30 * 864e5;
const MAX_IDLE_CLIENTS = 500;
const MAX_GRANTS_PER_USER = 25;

export const originOf = (c: Context) => new URL(c.req.url).origin;
export const resourceOf = (c: Context) => `${originOf(c)}/mcp`;
export const resourceMetadataOf = (c: Context) => `${originOf(c)}/.well-known/oauth-protected-resource`;
/** The localhost dev login is on, so the accounts it made count as people who may sign in. */
export const devLogin = (env: { DEV_AUTH?: string }, url: string) => env.DEV_AUTH === "1" && isLocalHost(url);
const secure = (c: Context) => new URL(c.req.url).protocol === "https:";
const sha = sha256hex;

/** May this user sign in right now? Admins, the allowlist, or a dev account while dev login is on. */
export async function userMayEnter(c: C, userId: string): Promise<boolean> {
  return (await db.appUsers(c.env.DB, adminEmails(c.env), devLogin(c.env, c.req.url), userId)).length > 0;
}

// ---------- scopes, redirect URIs, client names ----------

/**
 * A requested scope, normalized: read_write if asked for anywhere, else read. Nothing asked:
 * read_write. Unknown scopes are ignored ("offline_access" too: refresh tokens are always issued),
 * but asking only for unknown ones is an error rather than a silent grant.
 */
export function parseScope(v: string | undefined): OAuthScope | null {
  const asked = (v ?? "").split(/\s+/).filter(Boolean);
  if (asked.includes("read_write")) return "read_write";
  if (asked.includes("read")) return "read";
  return asked.every((s) => s === "offline_access") ? "read_write" : null;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes that run code, read local data, or don't navigate anywhere. */
const BLOCKED_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "about", "filesystem", "view-source", "ws", "wss", "ftp"]);

/** Why a redirect URI can't be registered, or null if it can. */
export function redirectUriProblem(v: unknown): string | null {
  if (typeof v !== "string" || v === "") return "each redirect URI must be a non-empty string";
  if (v.length > MAX_URI) return `redirect URIs are at most ${MAX_URI} characters`;
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(v)) return "a redirect URI can't contain spaces, backslashes or control characters";
  if (v.includes("#")) return "a redirect URI can't have a fragment (#)";
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(v)?.[1]?.toLowerCase();
  if (!scheme) return "a redirect URI must be absolute, with a scheme";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "that isn't a valid URI";
  }
  if (scheme === "https" || scheme === "http") {
    if (!u.hostname) return "an https redirect URI needs a host";
    if (u.username || u.password) return "a redirect URI can't carry a username or password";
    if (scheme === "http" && !LOOPBACK.has(u.hostname)) return "http redirect URIs are only for localhost, 127.0.0.1 or [::1]: use https";
    return null;
  }
  if (BLOCKED_SCHEMES.has(scheme)) return `${scheme}: redirect URIs aren't allowed`;
  return null;
}

/** The registered name, tidied; the default when none is given. */
export function clientName(v: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: DEFAULT_CLIENT_NAME };
  if (typeof v !== "string") return { ok: false, error: "client_name must be text" };
  const r = cleanText(v, CLIENT_NAME_MAX);
  if (!r.ok) return { ok: false, error: `client_name: ${r.error}` };
  if (/[\u0000-\u001f\u007f-\u009f]/.test(r.value)) return { ok: false, error: "client_name can't contain control characters" };
  return { ok: true, value: r.value || DEFAULT_CLIENT_NAME };
}

// ---------- bodies ----------

type Params = { ok: true; p: Map<string, string>; dup: boolean } | { ok: false; status: 400 | 413; error: string };

async function bodyText(c: C, max: number): Promise<string | null> {
  if (Number(c.req.header("Content-Length") ?? 0) > max) return null;
  const t = await c.req.text();
  return t.length > max ? null : t;
}

/** A form-urlencoded body, or a JSON object of strings (some clients send JSON). */
async function readParams(c: C, max: number, allowJson: boolean): Promise<Params> {
  const text = await bodyText(c, max);
  if (text === null) return { ok: false, status: 413, error: "request body too large" };
  const type = (c.req.header("Content-Type") ?? "").toLowerCase();
  const p = new Map<string, string>();
  let dup = false;
  if (allowJson && type.startsWith("application/json")) {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      return { ok: false, status: 400, error: "body isn't valid JSON" };
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, status: 400, error: "body must be a JSON object" };
    for (const [k, x] of Object.entries(v)) if (typeof x === "string") p.set(k, x);
    return { ok: true, p, dup };
  }
  if (!type.startsWith("application/x-www-form-urlencoded")) return { ok: false, status: 400, error: "send application/x-www-form-urlencoded" };
  for (const [k, x] of new URLSearchParams(text)) {
    if (p.has(k)) dup = true;
    p.set(k, x);
  }
  return { ok: true, p, dup };
}

// ---------- the open endpoints: discovery, register, token, revoke ----------

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache", "X-Content-Type-Options": "nosniff" };

/** Callable from any origin (apps run anywhere), never with cookies: no Allow-Credentials. */
const open = (methods: string) => async (c: C, next: Next) => {
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...NO_STORE,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": `${methods}, OPTIONS`,
        "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  await next();
  for (const [k, v] of Object.entries(NO_STORE)) c.res.headers.set(k, v);
  c.res.headers.set("Access-Control-Allow-Origin", "*");
};

type OAuthStatus = 400 | 401 | 413 | 500;
const oauthError = (c: C, status: OAuthStatus, error: string, description: string) => c.json({ error, error_description: description }, status);

export const oauth = new Hono<Env>();

oauth.onError((err, c) => {
  console.error(err);
  if (c.req.path === "/oauth/authorize") return errorPage(c, 500, "something went wrong", "try again in a moment.");
  return oauthError(c, 500, "server_error", "something went wrong");
});

oauth.use("/.well-known/*", open("GET"));
oauth.use("/oauth/register", open("POST"));
oauth.use("/oauth/token", open("POST"));
oauth.use("/oauth/revoke", open("POST"));

const protectedResource = (c: C) =>
  c.json({ resource: resourceOf(c), authorization_servers: [originOf(c)], scopes_supported: SCOPES, bearer_methods_supported: ["header"] });

oauth.get("/.well-known/oauth-protected-resource", protectedResource);
oauth.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

oauth.get("/.well-known/oauth-authorization-server", (c) => {
  const o = originOf(c);
  return c.json({
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
  });
});

oauth.post("/oauth/register", async (c) => {
  const text = await bodyText(c, MAX_REGISTER);
  if (text === null) return oauthError(c, 413, "invalid_client_metadata", "registration is at most 16 KB");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError(c, 400, "invalid_client_metadata", "body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return oauthError(c, 400, "invalid_client_metadata", "body must be a JSON object");
  const { redirect_uris: uris, client_name } = body as Record<string, unknown>;
  if (!Array.isArray(uris) || uris.length === 0) return oauthError(c, 400, "invalid_redirect_uri", "redirect_uris must be a non-empty list");
  if (uris.length > MAX_REDIRECT_URIS) return oauthError(c, 400, "invalid_redirect_uri", `at most ${MAX_REDIRECT_URIS} redirect URIs`);
  for (const u of uris) {
    const problem = redirectUriProblem(u);
    if (problem) return oauthError(c, 400, "invalid_redirect_uri", problem);
  }
  const name = clientName(client_name);
  if (!name.ok) return oauthError(c, 400, "invalid_client_metadata", name.error);
  const now = Date.now();
  // Only public clients with PKCE: whatever auth method or grant types were asked for, these are
  // what the client gets (RFC 7591 lets the server substitute them, and says so in the answer).
  const client: db.OAuthClient = { client_id: uuidv7(now), client_name: name.value, redirect_uris: [...new Set(uris as string[])] };
  await db.registerClient(c.env.DB, client, now, { idleBefore: now - CLIENT_IDLE_MS, maxIdle: MAX_IDLE_CLIENTS });
  return c.json(
    {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(now / 1000),
    },
    201,
  );
});

// ---------- token ----------

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The resource a token request names, if any, must be this server's MCP endpoint. */
function resourceOk(c: C, v: string | undefined): boolean {
  return v === undefined || v.replace(/\/+$/, "") === resourceOf(c);
}

async function tokenResponse(c: C, a: { grantId?: string; clientId: string; userId: string; scope: OAuthScope; resource: string | null; rotate?: string }) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const now = Date.now();
  const accessExpires = now + ACCESS_TTL_S * 1000;
  const refreshExpires = now + REFRESH_TTL_MS;
  if (a.rotate) {
    const r = await db.rotateTokens(c.env.DB, {
      oldRefreshHash: a.rotate,
      clientId: a.clientId,
      accessHash: await sha(access),
      refreshHash: await sha(refresh),
      scope: a.scope,
      now,
      accessExpires,
      refreshExpires,
    });
    if (!r) return oauthError(c, 400, "invalid_grant", "that refresh token was already used or revoked");
  } else {
    await db.issueTokens(
      c.env.DB,
      {
        id: uuidv7(now),
        client_id: a.clientId,
        user_id: a.userId,
        access_hash: await sha(access),
        refresh_hash: await sha(refresh),
        scope: a.scope,
        resource: a.resource,
        now,
        access_expires_at: accessExpires,
        refresh_expires_at: refreshExpires,
      },
      MAX_GRANTS_PER_USER,
    );
  }
  return c.json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: a.scope });
}

oauth.post("/oauth/token", async (c) => {
  const r = await readParams(c, MAX_FORM, true);
  if (!r.ok) return oauthError(c, r.status, "invalid_request", r.error);
  if (r.dup) return oauthError(c, 400, "invalid_request", "a parameter appears more than once");
  const p = (k: string) => r.p.get(k) || undefined;
  const grant = p("grant_type");
  const clientId = p("client_id");
  if (!resourceOk(c, p("resource"))) return oauthError(c, 400, "invalid_target", `the only resource here is ${resourceOf(c)}`);
  const admins = adminEmails(c.env);
  const dev = devLogin(c.env, c.req.url);

  if (grant === "authorization_code") {
    const code = p("code");
    const redirectUri = p("redirect_uri");
    const verifier = p("code_verifier");
    if (!code || !clientId || !redirectUri || !verifier) return oauthError(c, 400, "invalid_request", "code, client_id, redirect_uri and code_verifier are required");
    // Used up whatever happens next: a code is good for one try.
    const row = await db.consumeAuthCode(c.env.DB, await sha(code), admins, dev);
    if (!row || row.expires_at <= Date.now()) return oauthError(c, 400, "invalid_grant", "that code is unknown, expired or already used");
    if (row.client_id !== clientId) return oauthError(c, 400, "invalid_grant", "that code was issued to another client");
    if (row.redirect_uri !== redirectUri) return oauthError(c, 400, "invalid_grant", "redirect_uri doesn't match the authorization request");
    if (!VERIFIER.test(verifier) || !safeEqual(await sha256b64url(verifier), row.code_challenge)) {
      return oauthError(c, 400, "invalid_grant", "code_verifier doesn't match the code_challenge");
    }
    if (!row.allowed) return oauthError(c, 400, "invalid_grant", `this account can't sign in to ${APP_NAME} any more`);
    return tokenResponse(c, { clientId, userId: row.user_id, scope: row.scope, resource: row.resource });
  }

  if (grant === "refresh_token") {
    const refresh = p("refresh_token");
    if (!refresh || !clientId) return oauthError(c, 400, "invalid_request", "refresh_token and client_id are required");
    const hash = await sha(refresh);
    const g = await db.grantByRefresh(c.env.DB, hash, admins, dev);
    if (!g || g.client_id !== clientId) return oauthError(c, 400, "invalid_grant", "that refresh token is unknown, used or revoked");
    if (g.refresh_expires_at <= Date.now() || !g.allowed) {
      await db.deleteGrant(c.env.DB, g.id);
      return oauthError(c, 400, "invalid_grant", g.allowed ? "that refresh token expired" : `this account can't sign in to ${APP_NAME} any more`);
    }
    // A narrower scope may be asked for, never a wider one.
    let scope = g.scope;
    if (p("scope") !== undefined) {
      const asked = parseScope(p("scope"));
      if (!asked || (asked === "read_write" && g.scope === "read")) return oauthError(c, 400, "invalid_scope", `this grant is limited to: ${g.scope}`);
      scope = asked;
    }
    return tokenResponse(c, { clientId, userId: g.user_id, scope, resource: g.resource, rotate: hash });
  }

  return oauthError(c, 400, grant ? "unsupported_grant_type" : "invalid_request", grant ? "grant_type must be authorization_code or refresh_token" : "grant_type is required");
});

oauth.post("/oauth/revoke", async (c) => {
  const r = await readParams(c, MAX_FORM, true);
  if (!r.ok) return oauthError(c, r.status, "invalid_request", r.error);
  const token = r.p.get("token");
  if (!token) return oauthError(c, 400, "invalid_request", "token is required");
  // RFC 7009: unknown or already revoked tokens are answered the same way.
  await db.revokeToken(c.env.DB, await sha(token), r.p.get("client_id") || null);
  return c.json({});
});

// ---------- authorize: consent ----------

interface AuthRequest {
  client: db.OAuthClient;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  scope: OAuthScope;
  resource: string | null;
}

const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

/** The redirect back to the app, with `extra` (code, or error) and the state. */
function back(c: C, req: { redirect_uri: string; state: string | null }, extra: Record<string, string>) {
  const u = new URL(req.redirect_uri);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  if (req.state !== null) u.searchParams.set("state", req.state);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.redirect(u.toString(), 302);
}

/**
 * Checks an authorization request. Until the client and its exact redirect URI are known good,
 * problems get an error page here: never a redirect to a URI nobody registered.
 */
async function checkAuthorize(c: C, params: Map<string, string>, dup: Set<string>): Promise<{ ok: true; req: AuthRequest } | { ok: false; res: Response }> {
  const p = (k: string) => params.get(k) || undefined;
  const clientId = p("client_id");
  if (!clientId || dup.has("client_id")) return { ok: false, res: errorPage(c, 400, "this link isn't right", "the app didn't say who it is (client_id). go back to the app and connect again.") };
  const client = await db.oauthClient(c.env.DB, clientId);
  if (!client) return { ok: false, res: errorPage(c, 400, "unknown app", "this app isn't registered with split, or its registration expired. go back to the app and connect again.") };
  const redirectUri = p("redirect_uri");
  if (!redirectUri || dup.has("redirect_uri") || !client.redirect_uris.includes(redirectUri)) {
    return { ok: false, res: errorPage(c, 400, "this link isn't right", "the address to send you back to (redirect_uri) isn't one this app registered.") };
  }
  const state = p("state") ?? null;
  const fail = (error: string, description: string) => ({ ok: false as const, res: back(c, { redirect_uri: redirectUri, state: state !== null && state.length <= MAX_STATE ? state : null }, { error, error_description: description }) });
  if (dup.size) return fail("invalid_request", "a parameter appears more than once");
  if (state !== null && state.length > MAX_STATE) return fail("invalid_request", `state is at most ${MAX_STATE} characters`);
  if (p("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  if (p("code_challenge_method") !== "S256") return fail("invalid_request", "PKCE is required, with code_challenge_method S256");
  const challenge = p("code_challenge");
  if (!challenge || !CHALLENGE.test(challenge)) return fail("invalid_request", "code_challenge must be 43 to 128 base64url characters");
  const scope = parseScope(p("scope"));
  if (!scope) return fail("invalid_scope", `scope must be ${SCOPES.join(" or ")}`);
  const resource = p("resource");
  if (!resourceOk(c, resource)) return fail("invalid_target", `the only resource here is ${resourceOf(c)}`);
  return { ok: true, req: { client, redirect_uri: redirectUri, state, code_challenge: challenge, scope, resource: resource === undefined ? null : resourceOf(c) } };
}

async function sessionUser(c: C): Promise<Me | null> {
  const token = getCookie(c, SESSION_COOKIE);
  return token ? db.userBySession(c.env.DB, await sha(token), Date.now()) : null;
}

const notInvited = (c: C) => errorPage(c, 403, "not invited", `this google account can't sign in to ${APP_NAME}, so it can't connect apps either.`);

oauth.get("/oauth/authorize", async (c) => {
  const url = new URL(c.req.url);
  const params = new Map<string, string>();
  const dup = new Set<string>();
  for (const [k, v] of url.searchParams) {
    if (params.has(k)) dup.add(k);
    params.set(k, v);
  }
  const r = await checkAuthorize(c, params, dup);
  if (!r.ok) return r.res;
  const user = await sessionUser(c);
  if (!user) {
    c.header("Cache-Control", "no-store");
    return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
  }
  if (!(await userMayEnter(c, user.id))) return notInvited(c);
  const csrf = randomToken(32);
  setCookie(c, CSRF_COOKIE, csrf, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/oauth", maxAge: 600 });
  return c.html(consentPage(r.req, user, csrf), 200, PAGE_HEADERS);
});

oauth.post("/oauth/authorize", async (c) => {
  // The consent form posts to itself: anything else is another site trying to approve for them.
  if (c.req.header("Origin") !== originOf(c)) return errorPage(c, 403, "request from another site", "go back to the app and connect again.");
  const form = await readParams(c, MAX_FORM, false);
  const csrf = getCookie(c, CSRF_COOKIE);
  deleteCookie(c, CSRF_COOKIE, { path: "/oauth", secure: secure(c) });
  if (!form.ok) return errorPage(c, form.status, "this didn't work", "go back to the app and connect again.");
  const sent = form.p.get("csrf") ?? "";
  if (!csrf || !sent || !safeEqual(csrf, sent)) return errorPage(c, 403, "this page expired", "go back to the app and connect again.");
  if (form.dup) return errorPage(c, 400, "this didn't work", "go back to the app and connect again.");
  const params = new Map(form.p);
  for (const k of ["csrf", "decision", "access"]) params.delete(k);
  const r = await checkAuthorize(c, params, new Set());
  if (!r.ok) return r.res;
  const user = await sessionUser(c);
  if (!user) return errorPage(c, 401, "you're signed out", `sign in to ${APP_NAME}, then go back to the app and connect again.`);
  if (!(await userMayEnter(c, user.id))) return notInvited(c);

  const decision = form.p.get("decision");
  if (decision === "deny") return back(c, r.req, { error: "access_denied", error_description: "the user said no" });
  if (decision !== "approve") return errorPage(c, 400, "this didn't work", "pick approve or deny.");
  // They may grant less than the app asked for, never more.
  const access = form.p.get("access") ?? r.req.scope;
  if (access !== "read" && access !== "read_write") return errorPage(c, 400, "this didn't work", "pick what the app may do.");
  if (access === "read_write" && r.req.scope === "read") return errorPage(c, 400, "this didn't work", "the app only asked to read.");

  const code = randomToken(32);
  const now = Date.now();
  await db.createAuthCode(c.env.DB, {
    code_hash: await sha(code),
    client_id: r.req.client.client_id,
    user_id: user.id,
    redirect_uri: r.req.redirect_uri,
    code_challenge: r.req.code_challenge,
    scope: access,
    resource: r.req.resource,
    created_at: now,
    expires_at: now + CODE_TTL_MS,
  });
  return back(c, r.req, { code });
});

// ---------- pages (server-rendered, no script) ----------

const PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // same-origin, not no-referrer: with no-referrer the browser sends "Origin: null" on the form post.
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** For text and for attribute values (always double-quoted). */
export const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ESC[ch]!);

/** The look of /privacy: the app's mono font and colours, dark or light. */
function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${esc(title)} — ${APP_NAME}</title>
    <meta name="robots" content="noindex" />
    <meta name="color-scheme" content="dark light" />
    <meta name="theme-color" content="#0f100e" media="(prefers-color-scheme: dark)" />
    <meta name="theme-color" content="#f5f3ec" media="(prefers-color-scheme: light)" />
    <link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32.png" />
    <style>
      @font-face { font-family: "split mono"; src: url("/fonts/mono-400.woff2") format("woff2"); font-weight: 400; font-display: swap; }
      @font-face { font-family: "split mono"; src: url("/fonts/mono-700.woff2") format("woff2"); font-weight: 700; font-display: swap; }
      :root {
        --bg: #0f100e; --fg: #e7e4da; --dim: #8f8d85; --line: #2b2c28; --accent: #e3b55b; --on-accent: #0f100e;
        --mono: "split mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        color-scheme: dark;
      }
      @media (prefers-color-scheme: light) {
        :root { --bg: #f5f3ec; --fg: #1c1c1a; --dim: #5c5b55; --line: #d6d3c8; --accent: #87560a; --on-accent: #f5f3ec; color-scheme: light; }
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg); color: var(--fg); font: 400 15px/24px var(--mono); font-variant-ligatures: none; }
      main { max-width: 520px; margin: 0 auto; padding: calc(env(safe-area-inset-top, 0px) + 32px) 16px calc(env(safe-area-inset-bottom, 0px) + 48px); }
      h1 { font-size: 18px; font-weight: 700; margin: 16px 0 8px; overflow-wrap: anywhere; }
      h2 { font-size: 14px; font-weight: 700; color: var(--dim); margin: 24px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
      p { margin: 10px 0; }
      a { color: var(--accent); text-underline-offset: 3px; }
      .logo { font-weight: 700; }
      .dim { color: var(--dim); }
      .b { font-weight: 700; }
      .wrap { overflow-wrap: anywhere; }
      label.opt { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; border-bottom: 1px solid var(--line); cursor: pointer; }
      label.opt input { margin: 5px 0 0; accent-color: var(--accent); }
      .row { display: flex; gap: 12px; margin-top: 24px; }
      button { flex: 1; font: 700 15px/24px var(--mono); padding: 10px 12px; border-radius: 0; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
      button.go { order: 2; background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
      button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    </style>
  </head>
  <body>
    <main>
      <div class="logo">${APP_NAME}</div>
${body}
    </main>
  </body>
</html>
`;
}

function errorPage(c: C, status: 400 | 401 | 403 | 413 | 500, title: string, message: string) {
  return c.html(page(title, `      <h1>${esc(title)}</h1>\n      <p>${esc(message)}</p>\n      <p><a href="/">open ${APP_NAME}</a></p>`), status, PAGE_HEADERS);
}

/** Where the app will send them back to: its host, or the whole URI for app schemes. */
function destination(uri: string): string {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.host : uri;
  } catch {
    return uri;
  }
}

export function consentPage(req: AuthRequest, user: Me, csrf: string): string {
  const hidden: [string, string | null][] = [
    ["client_id", req.client.client_id],
    ["redirect_uri", req.redirect_uri],
    ["response_type", "code"],
    ["code_challenge", req.code_challenge],
    ["code_challenge_method", "S256"],
    ["scope", req.scope],
    ["resource", req.resource],
    ["state", req.state],
    ["csrf", csrf],
  ];
  const fields = hidden
    .filter((h): h is [string, string] => h[1] !== null)
    .map(([k, v]) => `        <input type="hidden" name="${k}" value="${esc(v)}" />`)
    .join("\n");
  const name = esc(req.client.client_name);
  const write = req.scope === "read_write";
  const options = [
    write
      ? `        <label class="opt"><input type="radio" name="access" value="read_write" checked /><span><span class="b">read &amp; write</span><br /><span class="dim">see your groups, balances and expenses; add, edit and delete expenses, record payments, start groups and add people.</span></span></label>`
      : "",
    `        <label class="opt"><input type="radio" name="access" value="read"${write ? "" : " checked"} /><span><span class="b">read only</span><br /><span class="dim">see your groups, balances, expenses and activity. nothing changes.</span></span></label>`,
  ]
    .filter(Boolean)
    .join("\n");
  return page(
    `connect ${req.client.client_name}`,
    `      <h1>connect <span class="wrap">${name}</span> to your ${APP_NAME} account?</h1>
      <p class="dim">signed in as <span class="b">${esc(user.name)}</span> (${esc(user.email)})</p>
      <form method="post" action="/oauth/authorize">
${fields}
        <h2>${name} may</h2>
${options}
        <p class="dim wrap">it acts as you, in every group you're in. the name "${name}" was chosen by the app, not checked by ${APP_NAME}. you'll go back to <span class="b">${esc(destination(req.redirect_uri))}</span>.</p>
        <div class="row">
          <button type="submit" class="go" name="decision" value="approve">approve</button>
          <button type="submit" name="decision" value="deny">deny</button>
        </div>
      </form>
      <p class="dim">disconnect it any time under connected apps on <a href="/me">your profile</a>.</p>`,
  );
}
