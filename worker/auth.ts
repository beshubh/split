/**
 * Google sign-in (authorization code + PKCE, full-page redirect) and our own session cookie.
 */
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { Hono } from "hono";
import { LIMITS, SESSION_COOKIE, SESSION_DAYS } from "../shared/constants";
import { uuidv7 } from "../shared/id";
import { normalizeEmail } from "../shared/rules";
import { mayEnter } from "./access";
import { randomToken, sha256b64url, sha256hex } from "./crypto";
import * as db from "./db";
import { ApiError } from "./errors";

type Env = { Bindings: CloudflareBindings };

const OAUTH_COOKIE = "oauth_tx";
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

/** Only same-origin relative paths: "/x" but never "//evil" or "/\evil". */
export function safeNext(v: string | undefined | null): string {
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\") || /[\u0000-\u001f]/.test(v)) return "/";
  try {
    const u = new URL(v, "https://x.invalid");
    // Never back to the login screen itself: /login?next=/login would loop.
    if (u.origin !== "https://x.invalid" || u.pathname.replace(/\/+$/, "") === "/login") return "/";
    return u.pathname + u.search + u.hash;
  } catch {
    return "/";
  }
}

export const isLocalHost = (url: string) => {
  const h = new URL(url).hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
};

const secure = (c: Context) => new URL(c.req.url).protocol === "https:";

export async function startSession(c: Context<Env>, userId: string) {
  const token = randomToken(32);
  const now = Date.now();
  await db.createSession(c.env.DB, await sha256hex(token), userId, now, now + SESSION_DAYS * 864e5);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 86400,
  });
}

interface OAuthTx {
  state: string;
  verifier: string;
  nonce: string;
  next: string;
}

interface IdTokenClaims {
  iss?: string;
  aud?: string;
  exp?: number;
  nonce?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

function decodeJwtPayload(jwt: string): IdTokenClaims {
  const part = jwt.split(".")[1];
  if (!part) throw new Error("malformed id token");
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as IdTokenClaims;
}

const displayName = (name: string | undefined, email: string) => {
  const n = (name ?? "").trim() || email.split("@")[0] || "friend";
  return n.slice(0, LIMITS.userName);
};

/** Back to the login screen with what went wrong, keeping where they were going (e.g. an invite link). */
function toLogin(c: Context<Env>, error: string, next?: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({ error, ...extra });
  const n = safeNext(next);
  if (n !== "/") q.set("next", n);
  return c.redirect(`/login?${q}`, 302);
}

export const auth = new Hono<Env>();

auth.get("/google", async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) throw new ApiError(500, "not_configured", "Google sign-in isn't configured yet");
  const tx: OAuthTx = { state: randomToken(16), verifier: randomToken(32), nonce: randomToken(16), next: safeNext(c.req.query("next")) };
  {
    const origin = new URL(c.req.url).origin;
    const url = new URL(GOOGLE_AUTH);
    url.search = new URLSearchParams({
      client_id: c.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${origin}/api/auth/callback`,
      response_type: "code",
      scope: "openid email profile",
      state: tx.state,
      nonce: tx.nonce,
      code_challenge: await sha256b64url(tx.verifier),
      code_challenge_method: "S256",
      prompt: "select_account",
    }).toString();
    setCookie(c, OAUTH_COOKIE, btoa(JSON.stringify(tx)), {
      httpOnly: true,
      secure: secure(c),
      sameSite: "Lax",
      path: "/api/auth",
      maxAge: 600,
    });
    return c.redirect(url.toString(), 302);
  }
});

auth.get("/callback", async (c) => {
  const raw = getCookie(c, OAUTH_COOKIE);
  deleteCookie(c, OAUTH_COOKIE, { path: "/api/auth", secure: secure(c) });
  let tx: OAuthTx;
  try {
    tx = JSON.parse(atob(raw ?? "")) as OAuthTx;
  } catch {
    return c.redirect("/login?error=expired", 302);
  }
  const code = c.req.query("code");
  if (c.req.query("error") || !code) return toLogin(c, "cancelled", tx.next);
  if (!tx.state || c.req.query("state") !== tx.state) return toLogin(c, "state", tx.next);

  const origin = new URL(c.req.url).origin;
  const res = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${origin}/api/auth/callback`,
      grant_type: "authorization_code",
      code_verifier: tx.verifier,
    }),
  });
  if (!res.ok) return toLogin(c, "exchange", tx.next);
  const { id_token } = (await res.json()) as { id_token?: string };
  if (!id_token) return toLogin(c, "exchange", tx.next);

  // The token came straight from Google over TLS, so checking the claims is enough.
  let claims: IdTokenClaims;
  try {
    claims = decodeJwtPayload(id_token);
  } catch {
    return toLogin(c, "token", tx.next);
  }
  const ok =
    GOOGLE_ISSUERS.has(claims.iss ?? "") &&
    claims.aud === c.env.GOOGLE_CLIENT_ID &&
    typeof claims.exp === "number" &&
    claims.exp * 1000 > Date.now() &&
    claims.nonce === tx.nonce &&
    typeof claims.sub === "string" &&
    typeof claims.email === "string" &&
    claims.email_verified === true;
  if (!ok) return toLogin(c, "token", tx.next);

  // Invite-only: check before anything is created. Not allowed means no user row and no session.
  // The login screen names the account and offers another one; `next` survives, so a group invite
  // link still works after switching accounts.
  const email = normalizeEmail(claims.email!);
  if (!(await mayEnter(c.env, email))) {
    return toLogin(c, "not_invited", tx.next, { email });
  }

  const userId = await db.upsertUser(
    c.env.DB,
    { id: uuidv7(), sub: claims.sub!, email: claims.email!, name: displayName(claims.name, claims.email!) },
    Date.now(),
  );
  await startSession(c, userId);
  return c.redirect(safeNext(tx.next), 302);
});

/** Local development only: DEV_AUTH=1 in .dev.vars AND a localhost host. Anything else is a 404. */
auth.get("/dev", async (c) => {
  if (c.env.DEV_AUTH !== "1" || !isLocalHost(c.req.url)) throw new ApiError(404, "not_found", "no such route");
  const email = (c.req.query("email") ?? "dev@example.com").toLowerCase().slice(0, 100);
  const userId = await db.upsertUser(
    c.env.DB,
    { id: uuidv7(), sub: `dev:${email}`, email, name: displayName(c.req.query("name"), email) },
    Date.now(),
  );
  await startSession(c, userId);
  const next = c.req.query("next");
  return next === undefined ? c.json({ user_id: userId }) : c.redirect(safeNext(next), 302);
});

auth.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await db.deleteSession(c.env.DB, await sha256hex(token));
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: secure(c) });
  return c.json({ ok: true });
});
