import type { Context } from "hono";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { AccessLink, AccessLinkPreview, AccessRequestState } from "../shared/api";
import { ACCESS_LINK_MINUTES, PENDING_COOKIE } from "../shared/constants";
import { uuidv7 } from "../shared/id";
import { mayEnter } from "./access";
import { randomToken, sha256hex } from "./crypto";
import * as db from "./db";
import { sendAccessRequest } from "./email";
import { ApiError, notFound } from "./errors";
import { clearPending, newPollToken, setPending, startSession } from "./session";

type Env = { Bindings: CloudflareBindings };

export const MAX_LIVE_LINKS_PER_USER = 20;
const KEEP_EXPIRED_MS = 864e5;
const LINK_MS = ACCESS_LINK_MINUTES * 60_000;
const LINK_TOKEN_BYTES = 18;
const TOKEN_RE = new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((LINK_TOKEN_BYTES * 4) / 3)}}$`);

const isLinkToken = (v: string | undefined): v is string => v !== undefined && TOKEN_RE.test(v);

export type LinkLookup = { kind: "live"; link: db.AccessLinkRow } | { kind: "expired"; link: db.AccessLinkRow } | { kind: "missing" };

export async function findLink(d: D1Database, token: string | undefined, now: number): Promise<LinkLookup> {
  if (!isLinkToken(token)) return { kind: "missing" };
  const link = await db.accessLink(d, await sha256hex(token));
  if (!link) return { kind: "missing" };
  return link.expires_at > now ? { kind: "live", link } : { kind: "expired", link };
}

export type LinkResult = { kind: "created"; link: AccessLink } | { kind: "cap_reached" };

export async function createLink(d: D1Database, userId: string): Promise<LinkResult> {
  const token = randomToken(LINK_TOKEN_BYTES);
  const now = Date.now();
  const expiresAt = now + LINK_MS;
  await db.pruneAccessLinks(d, now - KEEP_EXPIRED_MS);
  const made = await db.createAccessLink(d, { id: uuidv7(), tokenHash: await sha256hex(token), userId, expiresAt }, now, MAX_LIVE_LINKS_PER_USER);
  switch (made.kind) {
    case "created":
      return { kind: "created", link: { token, expires_at: expiresAt } };
    case "cap_reached":
      return made;
    default: {
      const never: never = made;
      return never;
    }
  }
}

export const invitePath = (token: string) => (isLinkToken(token) ? `/invite/${token}` : "/invite/invalid");

export interface Requester {
  email: string;
  sub: string;
  name: string;
}

export type WaitOutcome = { kind: "waiting" } | { kind: "back_to_invite"; token: string } | { kind: "not_invited" };

export async function waitForApproval(c: Context<Env>, who: Requester, invite: string | undefined): Promise<WaitOutcome> {
  const now = Date.now();
  const found = await findLink(c.env.DB, invite, now);
  const poll = await newPollToken();
  if (invite !== undefined && found.kind === "live") {
    const r = await db.requestAccess(
      c.env.DB,
      {
        id: uuidv7(),
        email: who.email,
        sub: who.sub,
        name: who.name,
        invitedBy: found.link.created_by,
        invitedByName: found.link.invited_by,
        pollHash: poll.hash,
        pollExpires: poll.expires,
      },
      now,
    );
    switch (r.kind) {
      case "newly_pending":
        c.executionCtx.waitUntil(
          sendAccessRequest(c.env, { id: r.id, email: who.email, name: who.name, google_sub: who.sub, invited_by_name: found.link.invited_by, created_at: r.created_at }),
        );
        setPending(c, poll);
        return { kind: "waiting" };
      case "already_pending":
        setPending(c, poll);
        return { kind: "waiting" };
      case "decided_meanwhile":
        return { kind: "back_to_invite", token: invite };
      default: {
        const never: never = r;
        return never;
      }
    }
  }
  if (await db.refreshPendingRequest(c.env.DB, who.email, who.sub, poll.hash, poll.expires)) {
    setPending(c, poll);
    return { kind: "waiting" };
  }
  return invite === undefined ? { kind: "not_invited" } : { kind: "back_to_invite", token: invite };
}

async function polled(c: Context<Env>): Promise<{ hash: string; request: db.PolledRequest | null } | null> {
  const token = getCookie(c, PENDING_COOKIE);
  if (!token) return null;
  const hash = await sha256hex(token);
  return { hash, request: await db.requestByPoll(c.env.DB, hash, Date.now()) };
}

export const publicAccessRoutes = new Hono<Env>();

publicAccessRoutes.get("/access-links/:token", async (c) => {
  const found = await findLink(c.env.DB, c.req.param("token"), Date.now());
  switch (found.kind) {
    case "missing":
      throw notFound("no such invite link");
    case "expired":
      throw new ApiError(410, "expired", "this invite link has expired");
    case "live":
      return c.json({ invited_by: found.link.invited_by, expires_at: found.link.expires_at } satisfies AccessLinkPreview);
    default: {
      const never: never = found;
      return never;
    }
  }
});

publicAccessRoutes.get("/access-request/status", async (c) => {
  const r = (await polled(c))?.request;
  if (!r || (r.status === "approved" && !(await mayEnter(c.env, r.email)))) {
    clearPending(c);
    return c.json({ status: "none" } satisfies AccessRequestState);
  }
  return c.json({ status: r.status, email: r.email, invited_by: r.invited_by_name } satisfies AccessRequestState);
});

publicAccessRoutes.post("/access-request/activate", async (c) => {
  const p = await polled(c);
  const notYet = new ApiError(409, "not_approved", "not approved yet");
  if (!p?.request || p.request.status !== "approved" || !(await mayEnter(c.env, p.request.email))) throw notYet;
  const used = await db.consumeApproved(c.env.DB, p.hash, Date.now());
  if (!used) throw notYet;
  const userId = await db.upsertUser(c.env.DB, { id: uuidv7(), sub: used.google_sub, email: used.email, name: used.name }, Date.now());
  await startSession(c, userId);
  return c.json({ ok: true });
});

publicAccessRoutes.post("/access-request/cancel", (c) => {
  clearPending(c);
  return c.json({ ok: true });
});
