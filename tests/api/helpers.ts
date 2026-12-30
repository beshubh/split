import { exports } from "cloudflare:workers";
import { expect, vi } from "vitest";
import type { ApiErrorBody, Expense, Group, Share, SyncResponse } from "../../shared/api";
import { uuidv7 } from "../../shared/id";

export const ORIGIN = "http://localhost";

export interface Res<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export interface Client {
  userId: string;
  cookie: string;
  req<T = ApiErrorBody>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Res<T>>;
}

let n = 0;
/** A fresh signed-in user, via the localhost-only dev login. */
export async function user(name = "user", email = `${name}-${Date.now()}-${n++}@test.invalid`): Promise<Client> {
  const r = await exports.default.fetch(`${ORIGIN}/api/auth/dev?email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}`);
  if (r.status !== 200) throw new Error(`dev login failed: ${r.status}`);
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  const { user_id } = (await r.json()) as { user_id: string };
  return client(user_id, cookie);
}

/** A client for an existing session cookie ("" for none). */
export function client(userId: string, cookie: string): Client {
  return {
    userId,
    cookie,
    async req(method, path, body, headers = {}) {
      const res = await exports.default.fetch(`${ORIGIN}/api${path}`, {
        method,
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
    },
  };
}

export async function newGroup(c: Client, name = "goa trip"): Promise<Group> {
  const r = await c.req<Group>("POST", "/groups", { mutation_id: uuidv7(), id: uuidv7(), member_id: uuidv7(), name, currency: "INR" });
  if (r.status !== 201) throw new Error(`create group: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function addName(c: Client, groupId: string, name: string): Promise<string> {
  const id = uuidv7();
  const r = await c.req("POST", `/groups/${groupId}/members`, { mutation_id: uuidv7(), id, name });
  if (r.status !== 201) throw new Error(`add member: ${r.status} ${JSON.stringify(r.body)}`);
  return id;
}

/** Joins via the group's invite code as a new member. */
export async function joinGroup(c: Client, g: Group, claim: string | null = null): Promise<string> {
  const r = await c.req<{ member_id: string }>("POST", `/invites/${g.invite_code}/join`, { mutation_id: uuidv7(), member_id: uuidv7(), claim });
  if (r.status !== 200) throw new Error(`join: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.member_id;
}

export function expenseBody(paidBy: string, owe: string[], amount = 900, over: Record<string, unknown> = {}) {
  const each = Math.floor(amount / owe.length);
  const shares: Share[] = owe.map((m, i) => ({ member_id: m, paid: 0, owed: i === 0 ? amount - each * (owe.length - 1) : each }));
  const payer = shares.find((s) => s.member_id === paidBy);
  if (payer) payer.paid = amount;
  else shares.push({ member_id: paidBy, paid: amount, owed: 0 });
  return {
    mutation_id: uuidv7(),
    id: uuidv7(),
    kind: "expense",
    description: "dinner",
    category: "food",
    amount,
    spent_on: "2026-12-28",
    split_mode: "equal",
    split_input: "{}",
    shares,
    ...over,
  };
}

export async function addExpense(c: Client, groupId: string, body: ReturnType<typeof expenseBody>): Promise<Expense> {
  const r = await c.req<Expense>("POST", `/groups/${groupId}/expenses`, body);
  if (r.status !== 201) throw new Error(`add expense: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function syncAll(c: Client, since: Record<string, number> = {}): Promise<SyncResponse> {
  const r = await c.req<SyncResponse>("POST", "/sync", { groups: since });
  if (r.status !== 200) throw new Error(`sync: ${r.status}`);
  return r.body;
}

// ---------- Google sign-in, with Google's token endpoint stubbed ----------

function b64url(s: string) {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface Login {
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
export async function google(email: string, opts: { next?: string; verified?: boolean; sub?: string } = {}): Promise<Login> {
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

// ---------- OAuth for the MCP server ----------

const enc = new TextEncoder();
const b64urlBytes = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A PKCE pair: a random verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const verifier = b64urlBytes(raw);
  const challenge = b64urlBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
  return { verifier, challenge };
}

export const REDIRECT = "http://localhost:6274/oauth/callback";

export async function registerClient(body: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await exports.default.fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test Client", redirect_uris: [REDIRECT], ...body }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

export async function newClient(name = "Test Client", redirect = REDIRECT): Promise<string> {
  const r = await registerClient({ client_name: name, redirect_uris: [redirect] });
  if (r.status !== 201) throw new Error(`register: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.client_id as string;
}

export interface Consent {
  status: number;
  html: string;
  headers: Headers;
  /** The oauth_csrf cookie set with the page, as "name=value". */
  csrfCookie: string | null;
  /** The form's fields, hidden ones included. */
  fields: Record<string, string>;
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** GET /oauth/authorize with these params, as whoever holds `cookie`. */
export async function authorizePage(cookie: string, params: Record<string, string>): Promise<Consent> {
  const r = await exports.default.fetch(`${ORIGIN}/oauth/authorize?${new URLSearchParams(params)}`, { headers: { Cookie: cookie }, redirect: "manual" });
  const html = await r.text();
  const csrfCookie = r.headers.getSetCookie().find((c) => c.startsWith("oauth_csrf="))?.split(";")[0] ?? null;
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)" \/>/g)) fields[m[1]!] = unescape(m[2]!);
  return { status: r.status, html, headers: r.headers, csrfCookie, fields };
}

/** Submits the consent form. */
export async function submitConsent(cookie: string, fields: Record<string, string>, opts: { origin?: string | null; contentType?: string } = {}) {
  const headers: Record<string, string> = { Cookie: cookie, "Content-Type": opts.contentType ?? "application/x-www-form-urlencoded" };
  if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;
  return exports.default.fetch(`${ORIGIN}/oauth/authorize`, { method: "POST", headers, body: new URLSearchParams(fields).toString(), redirect: "manual" });
}

export function authParams(clientId: string, challenge: string, over: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-123",
    resource: `${ORIGIN}/mcp`,
    ...over,
  };
}

export async function tokenRequest(params: Record<string, string>, type: "form" | "json" = "form") {
  const r = await exports.default.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": type === "form" ? "application/x-www-form-urlencoded" : "application/json" },
    body: type === "form" ? new URLSearchParams(params).toString() : JSON.stringify(params),
  });
  return { status: r.status, headers: r.headers, body: (await r.json()) as Record<string, unknown> };
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  scope: string;
  token_type: string;
  expires_in: number;
}

/** The whole flow for a signed-in user: register, consent, code, tokens. */
export async function connect(c: Client, opts: { scope?: string; access?: "read" | "read_write"; name?: string } = {}): Promise<Tokens & { client_id: string }> {
  const clientId = await newClient(opts.name ?? "Test Client");
  const { verifier, challenge } = await pkce();
  const page = await authorizePage(c.cookie, authParams(clientId, challenge, opts.scope ? { scope: opts.scope } : {}));
  if (page.status !== 200 || !page.csrfCookie) throw new Error(`consent page: ${page.status}`);
  const res = await submitConsent(`${c.cookie}; ${page.csrfCookie}`, { ...page.fields, decision: "approve", access: opts.access ?? (opts.scope === "read" ? "read" : "read_write") });
  const loc = new URL(res.headers.get("location") ?? "");
  const code = loc.searchParams.get("code");
  if (res.status !== 302 || !code) throw new Error(`approve: ${res.status} ${loc}`);
  const t = await tokenRequest({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
  if (t.status !== 200) throw new Error(`token: ${t.status} ${JSON.stringify(t.body)}`);
  return { ...(t.body as unknown as Tokens), client_id: clientId };
}

export interface RpcRes {
  status: number;
  headers: Headers;
  body: any;
}

let rpcId = 0;
/** One JSON-RPC request to /mcp. Pass token null for none. */
export async function rpc(token: string | null, method: string, params?: unknown, headers: Record<string, string> = {}): Promise<RpcRes> {
  const r = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) }),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
}

/** tools/call, returning the result (content, structuredContent, isError). */
export async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; isError: boolean; text: string; data: any; res: RpcRes }> {
  const res = await rpc(token, "tools/call", { name, arguments: args });
  const result = res.body?.result;
  return { status: res.status, isError: result?.isError === true, text: result?.content?.[0]?.text ?? "", data: result?.structuredContent, res };
}
