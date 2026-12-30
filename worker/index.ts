import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Allowlist, ApiErrorBody, Expense, Group, Me, MePatch, OAuthGrantsResponse, UsersResponse } from "../shared/api";
import { ACTIVITY_PAGE, LIMITS, SESSION_COOKIE } from "../shared/constants";
import { isUuid, uuidv7 } from "../shared/id";
import { normalizeInvite } from "../shared/invite";
import * as rules from "../shared/rules";
import { adminEmails, isAdmin } from "./access";
import { auth, isLocalHost } from "./auth";
import { newInviteCode, sha256hex } from "./crypto";
import * as db from "./db";
import { flushEmailQueue, sendInvite, unsubscribePage, verifyUnsubscribe } from "./email";
import { ApiError, badRequest, notFound } from "./errors";
import { fxRates } from "./fx";
import { mcp } from "./mcp";
import { oauth } from "./oauth";
import { PRIVACY_HTML } from "./privacy";

type AppEnv = { Bindings: CloudflareBindings; Variables: { user: Me } };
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

// ---------- unsubscribe: the signed link in every email ----------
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

/** The signed-in person, or null. `is_admin` is worked out here so every response that returns Me carries it. */
async function sessionUser(c: C): Promise<Me | null> {
  const token = getCookie(c, SESSION_COOKIE);
  const user = token ? await db.userBySession(c.env.DB, await sha256hex(token), Date.now()) : null;
  return user && { ...user, is_admin: isAdmin(c.env, user.email) };
}

// ---------- admin: who may sign in ----------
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
  const now = Date.now();
  // Only someone new on the list gets the invite email, sent after the response.
  if (await db.allowEmail(c.env.DB, email, rules.normalizeEmail(by.email), now)) {
    c.executionCtx.waitUntil(sendInvite(c.env, email, { name: by.name, email: rules.normalizeEmail(by.email) }, now));
  }
  return c.json(await allowlist(c));
});

admin.delete("/allowlist/:email", async (c) => {
  const email = ok(rules.email(c.req.param("email")), "email");
  if (isAdmin(c.env, email)) throw badRequest("admins can't be removed: they're set in ADMIN_EMAILS");
  await db.disallowEmail(c.env.DB, email);
  return c.json(await allowlist(c));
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

// ---------- sync ----------

app.post("/sync", async (c) => {
  const body = await json(c);
  const raw = body.groups;
  const since: Record<string, number> = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (isUuid(k) && rules.isMinor(v)) since[k] = v;
  }
  const user = c.get("user");
  const res = await db.sync(c.env.DB, user.id, since);
  // Assembled by hand: the expense JSON comes from SQLite and is passed through untouched.
  const out = `{"me":${JSON.stringify(user)},"groups":[${res.groupsJson.join(",")}],"gone":${JSON.stringify(res.gone)},"more":${res.more}}`;
  return c.body(out, 200, { "Content-Type": "application/json" });
});

// ---------- me ----------

app.get("/me", (c) => c.json(c.get("user")));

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
  return c.json({ ...(await db.updateMe(c.env.DB, c.get("user").id, patch)), is_admin: c.get("user").is_admin === true });
});

// ---------- people on the app ----------

/** The localhost dev login is on, so the accounts it makes count as people on the app. */
const devOpen = (c: C) => c.env.DEV_AUTH === "1" && isLocalHost(c.req.url);

// ---------- apps connected over OAuth (the MCP server) ----------

app.get("/oauth/grants", async (c) => c.json({ grants: await db.oauthGrants(c.env.DB, c.get("user").id, Date.now()) } satisfies OAuthGrantsResponse));

app.delete("/oauth/grants/:id", async (c) => {
  if (!(await db.revokeGrant(c.env.DB, c.get("user").id, uuidParam(c.req.param("id"))))) throw notFound("no such connected app");
  return c.json({ ok: true });
});

app.get("/users", async (c) => c.json({ users: await db.appUsers(c.env.DB, adminEmails(c.env), devOpen(c)) } satisfies UsersResponse));

// ---------- exchange rates ----------

app.get("/fx", async (c) => {
  const date = c.req.query("date");
  if (date !== undefined && !rules.isDate(date)) throw badRequest("date must be a real YYYY-MM-DD date");
  const r = await fxRates(c.env, date ?? null, Date.now(), { dev: devOpen(c) });
  if (!r) throw new ApiError(503, "fx_unavailable", "exchange rates aren't available right now");
  return c.json(r);
});

// ---------- groups ----------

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
  const archived = body.archived as boolean | undefined;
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

// ---------- members ----------

app.post("/groups/:id/members", async (c) => {
  const g = await visibleGroup(c, c.req.param("id"));
  const body = await json(c);
  const mutationId = ok(rules.mutationId(body));
  if (!isUuid(body.id)) throw badRequest("id must be a UUID");
  if (body.user_id !== undefined && body.user_id !== null) return addAppUser(c, g, body, mutationId);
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

/** Adding someone who's on the app: linked to their account, or their old row back if they'd left. */
async function addAppUser(c: C, g: Group, body: Record<string, unknown>, mutationId: string): Promise<Response> {
  if (!isUuid(body.user_id)) throw badRequest("user_id must be a UUID");
  const [target] = await db.appUsers(c.env.DB, adminEmails(c.env), devOpen(c), body.user_id);
  if (!target) throw new ApiError(404, "no_such_user", "that person isn't on split");
  const name = ok(rules.memberName(target.name.slice(0, 40).trim() || "friend"), "name");
  const args = { mutationId, userId: c.get("user").id, groupId: g.id, byMemberId: g.my_member_id, memberId: body.id as string, targetUserId: target.id, name, activityId: uuidv7() };
  const r = await db.addAppUser(c.env.DB, args, Date.now());
  let id = r?.id;
  if (!r) {
    // Refused. A retry of this same add, or someone adding them at the same moment, means
    // they're in either way; otherwise the group is full (or we're not in it any more).
    await replayed(c, mutationId);
    const held = await db.memberByUser(c.env.DB, target.id, g.id);
    if (held?.removed_at !== null) throw new ApiError(409, "group_full", `a group can have at most ${LIMITS.maxMembers} people`);
    id = held.id;
  }
  const m = await db.memberById(c.env.DB, id!, g.id);
  if (!m) throw new ApiError(409, "group_full", `a group can have at most ${LIMITS.maxMembers} people`);
  return c.json(m, r?.changed ? 201 : 200);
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

// ---------- invites ----------

const inviteParam = (v: string | undefined) => {
  const code = normalizeInvite(v ?? "");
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

// ---------- expenses ----------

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

// ---------- activity ----------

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

/** Every 15 minutes (wrangler.jsonc triggers): send the email digests. */
async function scheduled(_controller: ScheduledController, env: CloudflareBindings, ctx: ExecutionContext) {
  ctx.waitUntil(
    flushEmailQueue(env, Date.now()).then(
      () => undefined,
      (e: unknown) => console.error("email: flush failed", e),
    ),
  );
}

export default { fetch: root.fetch, scheduled } satisfies ExportedHandler<CloudflareBindings>;
