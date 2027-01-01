import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AccessApproveResponse, AccessLink, AccessRequestsResponse, Allowlist, ApiErrorBody, Expense, Group, Me, MePatch, OAuthGrantsResponse, UsersResponse, WaitlistDecideResponse, WaitlistResponse } from "../shared/api";
import { ACTIVITY_PAGE, LIMITS, SESSION_COOKIE } from "../shared/constants";
import { isUuid, uuidv7 } from "../shared/id";
import { normalizeInvite } from "../shared/invite";
import { type LedgerKey, parseLedgerKey } from "../shared/replica";
import * as rules from "../shared/rules";
import { adminEmails, isAdmin } from "./access";
import { auth } from "./auth";
import { newInviteCode, sha256hex } from "./crypto";
import * as db from "./db";
import { flushEmailQueue, flushWaitlistEmails, sendAccessApproved, sendInvite, unsubscribePage, verifyUnsubscribe } from "./email";
import { ApiError, badRequest, notFound } from "./errors";
import { fxRates } from "./fx";
import { createLink, MAX_LIVE_LINKS_PER_USER, publicAccessRoutes } from "./invites";
import { mcp } from "./mcp";
import { devLogin, oauth } from "./oauth";
import { PRIVACY_HTML } from "./privacy";

type AppEnv = { Bindings: CloudflareBindings; Variables: { user: Required<Me> } };
type C = Context<AppEnv>;

const MAX_BODY = 64 * 1024;

const root = new Hono<AppEnv>();

root.onError((err, c) => {
  if (err instanceof ApiError) {
    const body: ApiErrorBody = { error: { code: err.code, message: err.message } };
    if (err.current !== undefined) body.error.current = err.current;
    return c.json(body, err.status);
  }
  console.error(err);
  return c.json({ error: { code: "internal", message: "something went wrong" } } satisfies ApiErrorBody, 500);
});

const privacyHeaders = {
  "Cache-Control": "public, max-age=3600",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

root.get("/privacy", (c) => c.html(PRIVACY_HTML, 200, privacyHeaders));
root.get("/privacy/", (c) => c.html(PRIVACY_HTML, 200, privacyHeaders));

// GET only asks (link scanners and prefetchers follow GETs); POST turns emails off. The POST is
// also RFC 8058 one-click: mail apps send u and sig in the query, "List-Unsubscribe=One-Click" as the body.

const unsubHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" };

const signedFor = async (c: C, u: string | undefined, sig: string | undefined): Promise<string | null> =>
  u && sig && isUuid(u) && (await verifyUnsubscribe(c.env.GOOGLE_CLIENT_SECRET, u, sig)) ? u : null;

root.get("/unsubscribe", async (c) => {
  const u = c.req.query("u");
  const sig = c.req.query("sig");
  if (!(await signedFor(c, u, sig))) return c.html(unsubscribePage("invalid"), 400, unsubHeaders);
  return c.html(unsubscribePage("confirm", u, sig), 200, unsubHeaders);
});

root.post("/unsubscribe", async (c) => {
  let u = c.req.query("u");
  let sig = c.req.query("sig");
  const small = Number(c.req.header("Content-Length") ?? 0) <= 4096;
  if ((!u || !sig) && small && (c.req.header("Content-Type") ?? "").includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams((await c.req.text()).slice(0, 4096));
    u ||= form.get("u") ?? undefined;
    sig ||= form.get("sig") ?? undefined;
  }
  const userId = await signedFor(c, u, sig);
  if (!userId) return c.html(unsubscribePage("invalid"), 400, unsubHeaders);
  await db.unsubscribe(c.env.DB, userId);
  return c.html(unsubscribePage("done"), 200, unsubHeaders);
});

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

// Cross-site requests can't change anything: every mutating request must come from our own origin.
app.use("*", async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD" && c.req.header("Origin") !== new URL(c.req.url).origin) {
    throw new ApiError(403, "bad_origin", "request from another site");
  }
  return next();
});

app.route("/auth", auth);
app.route("/", publicAccessRoutes);

// Lightweight in-isolate rate limit for the public waitlist form (10 submissions per IP per 10 min).
const waitlistHits = new Map<string, number[]>();
const WAITLIST_WINDOW_MS = 10 * 60_000;
const WAITLIST_MAX_HITS = 10;

function allowWaitlistHit(ip: string, now: number): boolean {
  if (waitlistHits.size > 5000) waitlistHits.clear();
  const kept = (waitlistHits.get(ip) ?? []).filter((t) => now - t < WAITLIST_WINDOW_MS);
  if (kept.length >= WAITLIST_MAX_HITS) {
    waitlistHits.set(ip, kept);
    return false;
  }
  kept.push(now);
  waitlistHits.set(ip, kept);
  return true;
}

app.post("/waitlist", async (c) => {
  const body = await json(c);
  // Honeypot: bots filling the hidden field get a quiet 200 without touching D1.
  if (typeof body.website === "string" && body.website.trim() !== "") return c.json({ ok: true });
  const ip = c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ?? "";
  const now = Date.now();
  if (ip && !allowWaitlistHit(ip, now)) throw new ApiError(429, "rate_limited", "too many requests — try again in a few minutes");
  const email = ok(rules.email(body.email), "email");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!isAdmin(c.env, email)) {
    await db.joinWaitlist(c.env.DB, { id: uuidv7(now), email, name, now });
  }
  return c.json({ ok: true });
});

async function sessionUser(c: C): Promise<Required<Me> | null> {
  const token = getCookie(c, SESSION_COOKIE);
  const user = token ? await db.userBySession(c.env.DB, await sha256hex(token), Date.now()) : null;
  return user && { ...user, is_admin: isAdmin(c.env, user.email) };
}

// Registered before the general session check: anyone who isn't an admin, signed in or not,
// gets the same 404 as a route that doesn't exist.

const admin = new Hono<AppEnv>();

admin.use("*", async (c, next) => {
  const user = await sessionUser(c);
  if (!user?.is_admin) throw notFound();
  c.set("user", user);
  return next();
});

async function allowlist(c: C): Promise<Allowlist> {
  return { admins: adminEmails(c.env), allowed: await db.allowedEmails(c.env.DB) };
}

admin.get("/allowlist", async (c) => c.json(await allowlist(c)));

admin.post("/allowlist", async (c) => {
  const email = ok(rules.email((await json(c)).email), "email");
  if (isAdmin(c.env, email)) throw badRequest("that's an admin: admins can always sign in");
  const by = c.get("user");
  const byEmail = rules.normalizeEmail(by.email);
  const now = Date.now();
  const { added, approved } = await db.allowAndApprove(c.env.DB, email, byEmail, now);
  if (approved) {
    c.executionCtx.waitUntil(sendAccessApproved(c.env, approved, now));
  } else if (added) {
    c.executionCtx.waitUntil(sendInvite(c.env, email, { name: by.name, email: byEmail }, now));
  }
  return c.json(await allowlist(c));
});

admin.delete("/allowlist/:email", async (c) => {
  const email = ok(rules.email(c.req.param("email")), "email");
  if (isAdmin(c.env, email)) throw badRequest("admins can't be removed: they're set in ADMIN_EMAILS");
  await db.disallowEmail(c.env.DB, email);
  return c.json(await allowlist(c));
});

const requests = async (c: C) => db.pendingRequests(c.env.DB);

admin.get("/access-requests", async (c) => c.json({ requests: await requests(c) } satisfies AccessRequestsResponse));

function decided(d: db.Decision): db.DecidedRequest | null {
  switch (d.kind) {
    case "decided":
      return d.request;
    case "already_decided":
      return null;
    case "missing":
      throw notFound("no such request");
    default: {
      const never: never = d;
      return never;
    }
  }
}

admin.post("/access-requests/:id/approve", async (c) => {
  const now = Date.now();
  const r = decided(await db.approveRequest(c.env.DB, uuidParam(c.req.param("id")), rules.normalizeEmail(c.get("user").email), now));
  if (r) c.executionCtx.waitUntil(sendAccessApproved(c.env, r, now));
  return c.json({ requests: await requests(c), allowlist: await allowlist(c) } satisfies AccessApproveResponse);
});

admin.post("/access-requests/:id/reject", async (c) => {
  decided(await db.rejectRequest(c.env.DB, uuidParam(c.req.param("id")), rules.normalizeEmail(c.get("user").email), Date.now()));
  return c.json({ requests: await requests(c) } satisfies AccessRequestsResponse);
});

admin.get("/waitlist", async (c) => {
  const raw = c.req.query("after");
  const after = raw ? db.parseWaitlistCursor(raw) : null;
  if (raw && !after) throw badRequest("after must be the cursor a page returned");
  const limRaw = c.req.query("limit");
  const limit = limRaw ? Number.parseInt(limRaw, 10) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("limit must be between 1 and 100");
  return c.json((await db.pendingWaitlist(c.env.DB, after, limit)) satisfies WaitlistResponse);
});

admin.post("/waitlist/decide", async (c) => {
  const body = await json(c);
  const action = body.action;
  if (action !== "approve" && action !== "reject") throw badRequest("action must be approve or reject");
  const hasCount = body.count !== undefined;
  const hasIds = body.ids !== undefined;
  if (hasCount === hasIds) throw badRequest("send either count or ids");
  let count: number | undefined;
  let ids: string[] | undefined;
  if (hasCount) {
    if (typeof body.count !== "number" || !Number.isInteger(body.count) || body.count < 1 || body.count > 500) {
      throw badRequest("count must be an integer between 1 and 500");
    }
    count = body.count;
  } else {
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500 || !body.ids.every((x) => isUuid(x))) {
      throw badRequest("ids must be 1 to 500 UUIDs");
    }
    ids = [...new Set(body.ids as string[])];
  }
  const now = Date.now();
  const by = rules.normalizeEmail(c.get("user").email);
  const n = await db.decideWaitlist(c.env.DB, { action, count, ids, by, now });
  if (action === "approve" && n > 0) c.executionCtx.waitUntil(flushWaitlistEmails(c.env, now));
  const page = await db.pendingWaitlist(c.env.DB, null, 50);
  const res: WaitlistDecideResponse = { decided: n, ...page, ...(action === "approve" ? { allowlist: await allowlist(c) } : {}) };
  return c.json(res);
});

app.route("/admin", admin);

app.use("*", async (c, next) => {
  const user = await sessionUser(c);
  if (!user) throw new ApiError(401, "unauthenticated", "sign in first");
  c.set("user", user);
  return next();
});

async function json(c: C): Promise<Record<string, unknown>> {
  const len = Number(c.req.header("Content-Length") ?? 0);
  if (len > MAX_BODY) throw new ApiError(413, "too_large", "request body too large");
  const text = await c.req.text();
  if (text.length > MAX_BODY) throw new ApiError(413, "too_large", "request body too large");
  let v: unknown;
  try {
    v = text ? JSON.parse(text) : {};
  } catch {
    throw badRequest("body must be JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw badRequest("body must be a JSON object");
  return v as Record<string, unknown>;
}

function ok<T>(r: rules.Result<T>, field?: string): T {
  if (!r.ok) throw badRequest(field ? `${field}: ${r.error}` : r.error);
  return r.value;
}

const uuidParam = (v: string | undefined) => {
  if (!isUuid(v)) throw notFound();
  return v;
};

/** The caller's view of the group. Missing and forbidden look the same: 404. */
async function visibleGroup(c: C, id: string): Promise<Group> {
  const g = await db.groupForUser(c.env.DB, uuidParam(id), c.get("user").id);
  if (!g) throw notFound("no such group");
  return g;
}

/**
 * A guarded write came back rejected. Work out why: a replay of our own mutation (fine),
 * someone else's mutation id, or a failed precondition.
 */
async function replayed(c: C, mutationId: string): Promise<boolean> {
  const owner = await db.mutationOwner(c.env.DB, mutationId);
  if (owner === null) return false;
  if (owner !== c.get("user").id) throw new ApiError(409, "duplicate_mutation", "that mutation id was already used");
  return true;
}

app.post("/sync", async (c) => {
  const body = await json(c);
  const raw = body.groups;
  const since: Record<string, number> = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (isUuid(k) && rules.isMinor(v)) since[k] = v;
  }
  const user = c.get("user");
  const waiting = Array.isArray(body.waiting) ? body.waiting.filter((x) => isUuid(x)) : [];
  // App copies from before paged history send no `v` and get the whole history, as they expect.
  const res = body.v === 2 ? await db.syncWindow(c.env.DB, user.id, since, waiting, Date.now()) : await db.sync(c.env.DB, user.id, since);
  // Assembled by hand: the expense JSON comes from SQLite and is passed through untouched.
  const out = `{"me":${JSON.stringify(user)},"groups":[${res.groupsJson.join(",")}],"gone":${JSON.stringify(res.gone)},"more":${res.more}}`;
  return c.body(out, 200, { "Content-Type": "application/json" });
});

app.get("/me", (c) => c.json(c.get("user")));

app.post("/access-links", async (c) => {
  const r = await createLink(c.env.DB, c.get("user").id);
  switch (r.kind) {
    case "created":
      return c.json(r.link satisfies AccessLink, 201);
    case "cap_reached":
      throw new ApiError(429, "too_many_links", `you can have at most ${MAX_LIVE_LINKS_PER_USER} invite links working at once`);
    default: {
      const never: never = r;
      return never;
    }
  }
});

app.patch("/me", async (c) => {
  const body = await json(c);
  const patch: MePatch = {};
  if (body.name !== undefined) patch.name = ok(rules.userName(body.name), "name");
  if (body.upi_id !== undefined) patch.upi_id = ok(rules.upiId(body.upi_id), "upi_id");
  if (body.email_notifications !== undefined) {
    if (typeof body.email_notifications !== "boolean") throw badRequest("email_notifications must be true or false");
    patch.email_notifications = body.email_notifications;
  }
  if (!Object.keys(patch).length) throw badRequest("nothing to change");
  return c.json({ ...(await db.updateMe(c.env.DB, c.get("user").id, patch)), is_admin: c.get("user").is_admin });
});

app.get("/users", async (c) => {
  const q = c.req.query("q")?.trim().slice(0, 100) || undefined;
  return c.json({ users: await db.appUsers(c.env.DB, adminEmails(c.env), devLogin(c.env, c.req.url), { q, limit: q ? 20 : 50 }) } satisfies UsersResponse);
});

app.get("/oauth/grants", async (c) => c.json({ grants: await db.oauthGrants(c.env.DB, c.get("user").id, Date.now()) } satisfies OAuthGrantsResponse));

app.delete("/oauth/grants/:id", async (c) => {
  if (!(await db.revokeGrant(c.env.DB, c.get("user").id, uuidParam(c.req.param("id"))))) throw notFound("no such connected app");
  return c.json({ ok: true });
});

app.get("/fx", async (c) => {
  const date = c.req.query("date");
  if (date !== undefined && !rules.isDate(date)) throw badRequest("date must be a real YYYY-MM-DD date");
  const r = await fxRates(c.env, date ?? null, Date.now(), { dev: devLogin(c.env, c.req.url) });
  if (!r) throw new ApiError(503, "fx_unavailable", "exchange rates aren't available right now");
  return c.json(r);
});

app.post("/groups", async (c) => {
  const body = await json(c);
  const user = c.get("user");
  const mutationId = ok(rules.mutationId(body));
  if (!isUuid(body.id) || !isUuid(body.member_id)) throw badRequest("id and member_id must be UUIDs");
  const name = ok(rules.groupName(body.name), "name");
  const currency = ok(rules.currency(body.currency ?? "INR"), "currency");
  const memberName = user.name.slice(0, 40).trim() || "me";
  for (let attempt = 0; attempt < 2; attempt++) {
    const done = await db.createGroup(
      c.env.DB,
      { mutationId, userId: user.id, groupId: body.id, memberId: body.member_id, name, currency, memberName, inviteCode: newInviteCode(), activityId: uuidv7() },
      Date.now(),
    );
    if (done || (await replayed(c, mutationId))) {
      const g = await db.groupForUser(c.env.DB, body.id, user.id);
      if (g) return c.json(g, done ? 201 : 200);
      break;
    }
    // Most likely an invite code collision; a taken group id fails again and lands below.
  }
  throw new ApiError(409, "id_taken", "that group id is already in use");
});

app.patch("/groups/:id", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  const name = body.name === undefined ? undefined : ok(rules.groupName(body.name), "name");
  if (body.archived !== undefined && typeof body.archived !== "boolean") throw badRequest("archived must be true or false");
  const archived = body.archived;
  if (name === undefined && archived === undefined) throw badRequest("nothing to change");
  const done = await db.updateGroup(
    c.env.DB,
    { mutationId, userId: c.get("user").id, groupId: g.id, memberId: g.my_member_id, name, archived, activityId: uuidv7() },
    Date.now(),
  );
  if (!done && !(await replayed(c, mutationId))) throw new ApiError(403, "forbidden", "you are no longer in this group");
  return c.json(await visibleGroup(c, g.id));
});

app.post("/groups/:id/invite/rotate", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const mutationId = ok(rules.mutationId(await json(c)));
  for (let attempt = 0; attempt < 2; attempt++) {
    const done = await db.rotateInvite(
      c.env.DB,
      { mutationId, userId: c.get("user").id, groupId: g.id, memberId: g.my_member_id, code: newInviteCode(), activityId: uuidv7() },
      Date.now(),
    );
    if (done || (await replayed(c, mutationId))) return c.json(await visibleGroup(c, g.id));
  }
  throw new ApiError(403, "forbidden", "you are no longer in this group");
});

app.post("/groups/:id/members", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  if (!isUuid(body.id)) throw badRequest("id must be a UUID");
  if (body.user_id !== undefined && body.user_id !== null) return addAppUser(c, g, { id: body.id, user_id: body.user_id }, mutationId);
  const name = ok(rules.memberName(body.name), "name");
  const done = await db.addMember(
    c.env.DB,
    { mutationId, userId: c.get("user").id, groupId: g.id, byMemberId: g.my_member_id, memberId: body.id, name, activityId: uuidv7() },
    Date.now(),
  );
  if (!done && !(await replayed(c, mutationId))) throw new ApiError(409, "group_full", "the group is full or that id is taken");
  const m = await db.memberById(c.env.DB, body.id, g.id);
  if (!m) throw new ApiError(409, "duplicate_mutation", "that mutation id was already used");
  return c.json(m, done ? 201 : 200);
});

async function addAppUser(c: C, g: Group, body: { id: string; user_id: unknown }, mutationId: string): Promise<Response> {
  if (!isUuid(body.user_id)) throw badRequest("user_id must be a UUID");
  const [target] = await db.appUsers(c.env.DB, adminEmails(c.env), devLogin(c.env, c.req.url), { id: body.user_id });
  if (!target) throw new ApiError(404, "no_such_user", "that person isn't on split");
  const name = ok(rules.memberName(target.name.slice(0, 40).trim() || "friend"), "name");
  let r = await db.addAppUser(
    c.env.DB,
    { mutationId, userId: c.get("user").id, groupId: g.id, byMemberId: g.my_member_id, memberId: body.id, targetUserId: target.id, name, activityId: uuidv7() },
    Date.now(),
  );
  if (!r) {
    await replayed(c, mutationId);
    const held = await db.memberByUser(c.env.DB, target.id, g.id);
    if (!held || held.removed_at !== null) throw new ApiError(409, "group_full", `a group can have at most ${LIMITS.maxMembers} people`);
    r = { id: held.id, changed: false };
  }
  const m = await db.memberById(c.env.DB, r.id, g.id);
  if (!m) throw new ApiError(409, "group_full", `a group can have at most ${LIMITS.maxMembers} people`);
  return c.json(m, r.changed ? 201 : 200);
}

app.delete("/groups/:id/members/:mid", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const memberId = uuidParam(c.req.param("mid"));
  const mutationId = ok(rules.mutationId(await json(c)));
  const target = await db.memberInGroup(c.env.DB, memberId, g.id);
  if (!target) throw notFound("no such member");
  if (target.removed_at !== null) return c.json({ ok: true });
  const done = await db.removeMember(
    c.env.DB,
    { mutationId, userId: c.get("user").id, groupId: g.id, byMemberId: g.my_member_id, memberId, activityId: uuidv7() },
    Date.now(),
  );
  if (!done && !(await replayed(c, mutationId))) {
    const bal = await db.memberBalance(c.env.DB, memberId);
    if (bal !== 0) throw new ApiError(409, "balance_not_zero", "settle up first: only people at zero can be removed");
    throw new ApiError(403, "forbidden", "you are no longer in this group");
  }
  return c.json({ ok: true });
});

const inviteParam = (v: string) => {
  const code = normalizeInvite(v);
  if (!code) throw notFound("no such invite");
  return code;
};

app.get("/invites/:code", async (c) => {
  const p = await db.invitePreview(c.env.DB, inviteParam(c.req.param("code")), c.get("user").id);
  if (!p) throw notFound("no such invite");
  return c.json(p);
});

app.post("/invites/:code/join", async (c) => {
  const code = inviteParam(c.req.param("code"));
  const user = c.get("user");
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  const claim = body.claim ?? null;
  if (claim !== null && !isUuid(claim)) throw badRequest("claim must be a member id");
  if (!isUuid(body.member_id)) throw badRequest("member_id must be a UUID");
  const g = await db.groupByInvite(c.env.DB, code);
  if (!g) throw notFound("no such invite");
  const memberId = await db.join(
    c.env.DB,
    { mutationId, userId: user.id, groupId: g.id, claim, newMemberId: body.member_id, name: user.name.slice(0, 40).trim() || "friend", activityId: uuidv7() },
    Date.now(),
  );
  if (memberId === null) {
    if (await replayed(c, mutationId)) {
      const mine = await db.groupForUser(c.env.DB, g.id, user.id);
      if (mine) return c.json({ group_id: g.id, member_id: mine.my_member_id });
    }
    throw new ApiError(409, "claim_taken", "someone already claimed that name, or the group is full");
  }
  return c.json({ group_id: g.id, member_id: memberId });
});

/** Replays and rejected guards share this ending: 200 with current state, 403, or 409 with the server copy. */
async function expenseRejected(c: C, mutationId: string, expenseId: string, groupId: string): Promise<Response> {
  if (await replayed(c, mutationId)) {
    const cur = await db.expenseById(c.env.DB, expenseId);
    if (cur && cur.group_id === groupId) return c.json(cur);
    throw new ApiError(409, "duplicate_mutation", "that mutation id was already used");
  }
  if (!(await db.groupForUser(c.env.DB, groupId, c.get("user").id))) throw new ApiError(403, "forbidden", "you are no longer in this group");
  throw new ApiError(409, "conflict", "this expense changed since you opened it", await db.expenseById(c.env.DB, expenseId));
}

app.post("/groups/:id/expenses", async (c) => {
  const groupId = uuidParam(c.req.param("id"));
  const user = c.get("user");
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  const ctx = await db.writeContext(c.env.DB, { groupId, expenseId: isUuid(body.id) ? body.id : uuidv7(), userId: user.id, mutationId });
  if (!ctx.me) throw notFound("no such group");
  if (ctx.mutationBy !== null) {
    // A replay of our own create in this group returns what's stored; anything else reused the id.
    if (ctx.mutationBy === user.id && ctx.existing?.group_id === groupId) return c.json(ctx.existing);
    throw new ApiError(409, "duplicate_mutation", "that mutation id was already used");
  }
  const w = ok(rules.expenseWrite(body, ctx.active, { needBase: false, currency: ctx.currency ?? undefined }));
  if (ctx.existing) throw new ApiError(409, "id_taken", "an expense with that id already exists", ctx.existing.group_id === groupId ? ctx.existing : null);
  const created = await db.createExpense(c.env.DB, user.id, groupId, ctx.me, w, uuidv7(), Date.now());
  if (!created) return expenseRejected(c, mutationId, w.id, groupId);
  return c.json(created, 201);
});

async function loadForChange(c: C) {
  const id = uuidParam(c.req.param("id"));
  const user = c.get("user");
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  const ctx = await db.writeContext(c.env.DB, { groupId: null, expenseId: id, userId: user.id, mutationId });
  if (!ctx.existing || !ctx.me) throw notFound("no such expense");
  if (ctx.mutationBy !== null) {
    if (ctx.mutationBy !== user.id) throw new ApiError(409, "duplicate_mutation", "that mutation id was already used");
    return { done: ctx.existing } as const;
  }
  return { id, body, mutationId, me: ctx.me, existing: ctx.existing, active: ctx.active, currency: ctx.currency ?? undefined } as const;
}

function assertFresh(existing: Expense, base: number) {
  if (existing.deleted_at !== null) throw new ApiError(409, "conflict", "this expense was deleted", existing);
  if (existing.version !== base) throw new ApiError(409, "conflict", "this expense changed since you opened it", existing);
}

app.put("/expenses/:id", async (c) => {
  const r = await loadForChange(c);
  if ("done" in r) return c.json(r.done);
  // People already on the expense stay allowed even if they've since left the group.
  const allowed = new Set([...r.active, ...r.existing.shares.map((s) => s.member_id)]);
  const w = ok(rules.expenseWrite(r.body, allowed, { needBase: true, currency: r.currency }));
  if (w.id !== r.id) throw badRequest("id in the body doesn't match the URL");
  if (w.kind !== r.existing.kind) throw badRequest("can't turn an expense into a settlement or back");
  const base = w.base_version!;
  assertFresh(r.existing, base);
  const updated = await db.updateExpense(c.env.DB, c.get("user").id, r.me, r.existing, { ...w, base_version: base }, uuidv7(), Date.now());
  if (!updated) return expenseRejected(c, r.mutationId, r.id, r.existing.group_id);
  return c.json(updated);
});

app.delete("/expenses/:id", async (c) => {
  const r = await loadForChange(c);
  if ("done" in r) return c.json(r.done);
  const d = ok(rules.expenseDelete(r.body));
  assertFresh(r.existing, d.base_version);
  const deleted = await db.deleteExpense(c.env.DB, c.get("user").id, r.me, r.existing, d.mutation_id, d.base_version, uuidv7(), Date.now());
  if (!deleted) return expenseRejected(c, r.mutationId, r.id, r.existing.group_id);
  return c.json(deleted);
});

function beforeParam(c: C): LedgerKey | null {
  const q = c.req.query("before");
  if (!q) return null;
  const k = parseLedgerKey(q);
  if (!k) throw badRequest("before must be the key a page returned");
  return k;
}

const rawJson = (c: C, out: string) => c.body(out, 200, { "Content-Type": "application/json" });

app.get("/groups/:id/expenses", async (c) => {
  const p = await db.ledgerPage(c.env.DB, uuidParam(c.req.param("id")), c.get("user").id, beforeParam(c));
  if (!p) throw notFound("no such group");
  return rawJson(c, `{"expenses":${p.json},"floor":${JSON.stringify(p.floor)},"version":${p.version}}`);
});

app.get("/expenses/:id", async (c) => {
  const e = await db.expenseById(c.env.DB, uuidParam(c.req.param("id")));
  if (!e || !(await db.groupForUser(c.env.DB, e.group_id, c.get("user").id))) throw notFound("no such expense");
  return c.json(e);
});

app.get("/friends/:id/expenses", async (c) => {
  const p = await db.friendExpenses(c.env.DB, c.get("user").id, uuidParam(c.req.param("id")), beforeParam(c));
  if (!p) throw notFound("you don't share a group with them");
  return rawJson(c, `{"expenses":[${p.json.join(",")}],"next":${JSON.stringify(p.next)}}`);
});

app.get("/groups/:id/activity", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const q = c.req.query("before");
  const before = q === undefined ? Number.MAX_SAFE_INTEGER : Number(q);
  if (!rules.isMinor(before)) throw badRequest("before must be a timestamp");
  const items = await db.activity(c.env.DB, g.id, before);
  const full = items.length === ACTIVITY_PAGE;
  return c.json({ items, next_before: full ? items[items.length - 1]!.created_at : null });
});

app.all("*", () => {
  throw notFound("no such route");
});

root.route("/api", app);

// OAuth and MCP sit beside /api, not in it: apps call them cross-origin with bearer tokens, and the
// consent form makes its own Origin and CSRF checks. /api/admin/* is never reachable from them.
root.route("/", oauth);
root.route("/mcp", mcp);

/** Each 15-minute run fills or checks a few groups' balances; checks only run at night (UTC 20:00 to midnight). */
const BALANCE_RUN = { maxGroups: 20, maxRows: 200_000, everyMs: 20 * 3600_000 };

async function scheduled(controller: ScheduledController, env: CloudflareBindings, ctx: ExecutionContext) {
  const now = controller.scheduledTime;
  ctx.waitUntil(flushEmailQueue(env, Date.now()).catch((e: unknown) => console.error("email: flush failed", e)));
  ctx.waitUntil(flushWaitlistEmails(env, Date.now()).catch((e: unknown) => console.error("email: waitlist flush failed", e)));
  const recheck = new Date(now).getUTCHours() >= 20;
  ctx.waitUntil(db.checkBalances(env.DB, now, { ...BALANCE_RUN, recheck }).catch((e: unknown) => console.error("balances: check failed", e)));
}

export default { fetch: root.fetch, scheduled } satisfies ExportedHandler<CloudflareBindings>;
