/**
 * A remote MCP server: Streamable HTTP, stateless. Each POST /mcp carries one JSON-RPC 2.0 message
 * and gets one JSON answer; there are no sessions and no server-sent events. Callers authenticate
 * with an OAuth bearer token from ./oauth (never a cookie). A read-only token can call only the read tools.
 */
import { type Context, Hono } from "hono";
import { adminEmails } from "./access";
import { sha256hex } from "./crypto";
import * as db from "./db";
import { findTool, getPrompt, PROMPTS, PromptError, runTool, type ToolCtx, ToolError, toolList } from "./mcp-tools";
import { devLogin, resourceMetadataOf, resourceOf } from "./oauth";

type Env = { Bindings: CloudflareBindings };
type C = Context<Env>;

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_VERSION = "2025-06-18";
const MAX_BODY = 64 * 1024;
/** last_used_at is written at most this often per grant. */
const TOUCH_MS = 5 * 60 * 1000;

const INSTRUCTIONS =
  "split is an expense splitter for groups of friends. Start with list_groups: it gives group ids, your member_id in each, and members' ids. " +
  'Amounts go in as text in major units ("2400", "45.50"); results give minor units (paise, cents) plus formatted text. ' +
  "Positive balances mean someone is owed money, negative that they owe. To edit or delete an expense, pass the version you last read as base_version. " +
  "Changes are seen by everyone in the group: confirm with the user before adding, editing or deleting anything.";

type Id = string | number;

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
};

function reply(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...(body === null ? {} : { "Content-Type": "application/json" }), ...extra },
  });
}

const rpcError = (id: Id | null, code: number, message: string, status = 200, extra: Record<string, string> = {}) =>
  reply({ jsonrpc: "2.0", id, error: { code, message } }, status, extra);

const challenge = (c: C, error?: string, more = "") =>
  `Bearer ${error ? `error="${error}", ` : ""}${more}resource_metadata="${resourceMetadataOf(c)}"`;

export const mcp = new Hono<Env>();

mcp.onError((err) => {
  console.error(err);
  return rpcError(null, -32603, "internal error");
});

mcp.options("/", () =>
  reply(null, 204, {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
    "Access-Control-Max-Age": "86400",
  }),
);

// Stateless: no server-to-client stream to open, and no session to end.
mcp.on(["GET", "DELETE", "PUT", "PATCH"], "/", () => reply({ error: "method_not_allowed", error_description: "POST JSON-RPC messages to /mcp" }, 405, { Allow: "POST, OPTIONS" }));

/** Who's calling: the grant behind the bearer token, or the 401 to send. */
async function authenticate(c: C): Promise<{ ok: true; grant: db.AccessGrant } | { ok: false; res: Response }> {
  const m = /^Bearer[ \t]+([A-Za-z0-9._~+/-]+=*)[ \t]*$/i.exec(c.req.header("Authorization") ?? "");
  if (!m) {
    return { ok: false, res: reply({ error: "unauthorized", error_description: "send an OAuth access token: Authorization: Bearer <token>" }, 401, { "WWW-Authenticate": challenge(c) }) };
  }
  const now = Date.now();
  const grant = await db.grantByAccess(c.env.DB, await sha256hex(m[1]!), now, adminEmails(c.env), devLogin(c.env, c.req.url));
  const bad = (why: string) => ({ ok: false as const, res: reply({ error: "invalid_token", error_description: why }, 401, { "WWW-Authenticate": challenge(c, "invalid_token") }) });
  if (!grant) return bad("the access token is unknown, expired or revoked");
  if (!grant.allowed) {
    // They can't sign in any more: the grant is no good to anyone.
    await db.deleteGrant(c.env.DB, grant.id);
    return bad("this account can't sign in to split any more");
  }
  if (grant.resource !== null && grant.resource !== resourceOf(c)) return bad("the access token is for another resource");
  if (grant.last_used_at < now - TOUCH_MS) await db.touchGrant(c.env.DB, grant.id, now, now - TOUCH_MS);
  return { ok: true, grant };
}

mcp.post("/", async (c) => {
  const auth = await authenticate(c);
  if (!auth.ok) return auth.res;
  const { grant } = auth;

  const version = c.req.header("MCP-Protocol-Version");
  if (version !== undefined && !PROTOCOL_VERSIONS.includes(version)) {
    return rpcError(null, -32600, `unsupported MCP-Protocol-Version: ${version}. supported: ${PROTOCOL_VERSIONS.join(", ")}`, 400);
  }
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_BODY) return rpcError(null, -32600, "request too large", 413);
  const text = await c.req.text();
  if (text.length > MAX_BODY) return rpcError(null, -32600, "request too large", 413);
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, "parse error: the body isn't JSON", 400);
  }
  if (Array.isArray(msg)) return rpcError(null, -32600, "send one JSON-RPC message per request: batches aren't supported", 400);
  if (typeof msg !== "object" || msg === null) return rpcError(null, -32600, "invalid request", 400);
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const hasId = "id" in m && m.id !== undefined;
  const id = typeof m.id === "string" || (typeof m.id === "number" && Number.isFinite(m.id)) ? m.id : null;
  if (m.jsonrpc !== "2.0") return rpcError(id, -32600, 'invalid request: jsonrpc must be "2.0"', 400);
  // A notification, or a response to something we never asked: accepted, nothing to say.
  if (typeof m.method !== "string") return hasId && ("result" in m || "error" in m) ? reply(null, 202) : rpcError(id, -32600, "invalid request: no method", 400);
  if (!hasId) return reply(null, 202);
  if (id === null) return rpcError(null, -32600, "invalid request: id must be a string or a number", 400);
  const params = typeof m.params === "object" && m.params !== null && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : {};
  const ok = (result: unknown) => reply({ jsonrpc: "2.0", id, result });

  const ctx: ToolCtx = { env: c.env, user: grant.user, now: Date.now(), dev: devLogin(c.env, c.req.url), admins: adminEmails(c.env) };

  switch (m.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return ok({
        protocolVersion: typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : DEFAULT_VERSION,
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: "split", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: toolList() });
    case "tools/call": {
      const name = params.name;
      const tool = typeof name === "string" ? findTool(name) : undefined;
      if (!tool) return rpcError(id, -32602, `unknown tool: ${String(name)}`);
      if (tool.write && grant.scope !== "read_write") {
        return rpcError(id, -32003, `${tool.name} changes things: it needs the read_write scope, and this connection is read only`, 403, {
          "WWW-Authenticate": challenge(c, "insufficient_scope", 'scope="read_write", '),
        });
      }
      const args = params.arguments ?? {};
      if (typeof args !== "object" || args === null || Array.isArray(args)) return ok(toolFailure(new ToolError("arguments must be an object")));
      try {
        const result = await runTool(ctx, tool, args as Record<string, unknown>);
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result });
      } catch (e) {
        if (e instanceof ToolError) return ok(toolFailure(e));
        throw e;
      }
    }
    case "prompts/list":
      return ok({ prompts: PROMPTS });
    case "prompts/get": {
      const args = typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
      try {
        return ok(await getPrompt(ctx, typeof params.name === "string" ? params.name : "", args));
      } catch (e) {
        if (e instanceof PromptError) return rpcError(id, -32602, e.message);
        throw e;
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${m.method}`);
  }
});

/** An error the model can read and act on, as a tool result. */
function toolFailure(e: ToolError) {
  const text = e.data ? `${e.message}\n\n${JSON.stringify(e.data, null, 2)}` : e.message;
  return { content: [{ type: "text", text }], isError: true, ...(e.data ? { structuredContent: { error: e.message, ...e.data } } : {}) };
}
