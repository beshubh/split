import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { PENDING_COOKIE, PENDING_DAYS, SESSION_COOKIE, SESSION_DAYS } from "../shared/constants";
import { randomToken, sha256hex } from "./crypto";
import * as db from "./db";

type Env = { Bindings: CloudflareBindings };

export const secure = (c: Context) => new URL(c.req.url).protocol === "https:";

const PENDING_PATH = "/api";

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
  clearPending(c);
}

export interface PollToken {
  token: string;
  hash: string;
  expires: number;
}

export async function newPollToken(): Promise<PollToken> {
  const token = randomToken(32);
  return { token, hash: await sha256hex(token), expires: Date.now() + PENDING_DAYS * 864e5 };
}

export function setPending(c: Context, p: PollToken) {
  setCookie(c, PENDING_COOKIE, p.token, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: PENDING_PATH, maxAge: PENDING_DAYS * 86400 });
}

export function clearPending(c: Context) {
  if (getCookie(c, PENDING_COOKIE) !== undefined) deleteCookie(c, PENDING_COOKIE, { path: PENDING_PATH, secure: secure(c) });
}
