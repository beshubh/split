import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { ApiErrorBody, Me, SyncRequest } from "../shared/api";
import { SESSION_COOKIE } from "../shared/constants";
import { sha256hex } from "./crypto";
import * as db from "./db";
import { ApiError } from "./errors";

type AppEnv = { Bindings: CloudflareBindings; Variables: { user: Me } };

const app = new Hono<AppEnv>().basePath("/api");

app.onError((err, c) => {
  if (err instanceof ApiError) {
    const body: ApiErrorBody = { error: { code: err.code, message: err.message } };
    if (err.current !== undefined) body.error.current = err.current;
    return c.json(body, err.status);
  }
  console.error(err);
  return c.json({ error: { code: "internal", message: "internal error" } } satisfies ApiErrorBody, 500);
});

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/auth/")) return next();
  const token = getCookie(c, SESSION_COOKIE);
  const user = token ? await db.userBySession(c.env.DB, await sha256hex(token), Date.now()) : null;
  if (!user) throw new ApiError(401, "unauthenticated", "sign in first");
  c.set("user", user);
  return next();
});

app.post("/sync", async (c) => {
  const body = await c.req.json<SyncRequest>();
  const since = body && typeof body.groups === "object" && body.groups !== null ? body.groups : {};
  const user = c.get("user");
  const res = await db.sync(c.env.DB, user.id, since);
  // Assembled by hand: the expense JSON comes from SQLite and is passed through untouched.
  const out = `{"me":${JSON.stringify(user)},"groups":[${res.groupsJson.join(",")}],"gone":${JSON.stringify(res.gone)},"more":${res.more}}`;
  return c.body(out, 200, { "Content-Type": "application/json" });
});

app.all("*", () => {
  throw new ApiError(404, "not_found", "no such route");
});

export default app;
