/**
 * The MCP server at /mcp: the protocol (stateless Streamable HTTP, JSON-RPC 2.0), bearer auth and
 * scopes, and every tool against real D1, with what it writes checked against the app's own API.
 * The dev FX table is on: 1 EUR = 100 INR, 1 USD = 88 INR.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Expense, Group, SyncResponse } from "../../shared/api";
import { uuidv7 } from "../../shared/id";
import { addExpense, addName, call, type Client, connect, expenseBody, joinGroup, newGroup, ORIGIN, rpc, syncAll, user } from "./helpers";

const READ_TOOLS = ["list_groups", "get_group_balances", "list_expenses", "get_expense", "get_spending_summary", "get_group_activity", "get_fx_rate", "list_app_users"];
const WRITE_TOOLS = ["add_expense", "update_expense", "delete_expense", "record_settlement", "create_group", "add_member"];

interface World {
  a: Client;
  b: Client;
  g: Group;
  /** Member ids: asha (a), bo (b), rahul (a name, not on the app). */
  ma: string;
  mb: string;
  mr: string;
  ta: string;
  tb: string;
  /** asha, read only. */
  tread: string;
}

let w = 0;
async function world(): Promise<World> {
  const a = await user("asha");
  const b = await user("bo");
  const g = await newGroup(a, `trip ${w++}`);
  const mb = await joinGroup(b, g);
  const mr = await addName(a, g.id, "rahul");
  const [ta, tb, tread] = await Promise.all([connect(a), connect(b), connect(a, { access: "read" })]);
  return { a, b, g, ma: g.my_member_id, mb, mr, ta: ta.access_token, tb: tb.access_token, tread: tread.access_token };
}

/** A tool call that must succeed. */
async function ok(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await call(token, name, args);
  if (r.status !== 200 || r.isError) throw new Error(`${name}: ${r.status} ${r.text || JSON.stringify(r.res.body)}`);
  expect(JSON.parse(r.text)).toEqual(r.data);
  return r.data;
}

/** A tool call that must fail as a tool error the model can read. */
async function fails(token: string, name: string, args: Record<string, unknown>, message: RegExp) {
  const r = await call(token, name, args);
  expect(r.status, `${name} ${JSON.stringify(args)}`).toBe(200);
  expect(r.isError, `${name} ${JSON.stringify(args)}: ${r.text}`).toBe(true);
  expect(r.text).toMatch(message);
  return r;
}

const share = (e: { shares: { member_id: string; paid: number; owed: number }[] }, id: string) => e.shares.find((s) => s.member_id === id);

describe("protocol", () => {
  it("needs a bearer token, and says where to get one", async () => {
    const r = await rpc(null, "initialize", { protocolVersion: "2025-06-18" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
    expect(r.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    for (const token of ["nope", "x".repeat(43)]) {
      const bad = await rpc(token, "ping");
      expect(bad.status).toBe(401);
      expect(bad.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
    }
    const basic = await rpc(null, "ping", undefined, { Authorization: "Basic YTpi" });
    expect(basic.status).toBe(401);
  });

  it("never takes the session cookie", async () => {
    const a = await user("asha");
    const r = await rpc(null, "tools/list", undefined, { Cookie: a.cookie, Origin: ORIGIN });
    expect(r.status).toBe(401);
  });

  it("refuses an expired access token", async () => {
    const a = await user("asha");
    const t = await connect(a);
    await env.DB.prepare("UPDATE oauth_tokens SET access_expires_at = ?2 WHERE client_id = ?1").bind(t.client_id, Date.now() - 1).run();
    const r = await rpc(t.access_token, "ping");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("answers preflights, and 405 on GET and DELETE (stateless: no stream, no session)", async () => {
    const pre = await exports.default.fetch(`${ORIGIN}/mcp`, { method: "OPTIONS", headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    for (const h of ["Authorization", "Content-Type", "MCP-Protocol-Version", "Mcp-Session-Id"]) expect(pre.headers.get("access-control-allow-headers")).toContain(h);
    for (const method of ["GET", "DELETE"]) {
      const r = await exports.default.fetch(`${ORIGIN}/mcp`, { method });
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST, OPTIONS");
    }
  });

  it("initialize negotiates the protocol version", async () => {
    const { ta } = await world();
    for (const v of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) {
      const r = await rpc(ta, "initialize", { protocolVersion: v, capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("application/json");
      expect(r.body.jsonrpc).toBe("2.0");
      expect(r.body.result).toMatchObject({ protocolVersion: v, capabilities: { tools: {}, prompts: {} }, serverInfo: { name: "split", version: "1.0.0" } });
    }
    expect((await rpc(ta, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion).toBe("2025-06-18");
    expect((await rpc(ta, "initialize", {})).body.result.protocolVersion).toBe("2025-06-18");
  });

  it("accepts notifications with 202 and no body; answers ping", async () => {
    const { ta } = await world();
    const n = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ta}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(n.status).toBe(202);
    expect(await n.text()).toBe("");
    const p = await rpc(ta, "ping");
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ jsonrpc: "2.0", result: {} });
    expect(typeof p.body.id).toBe("number");
  });

  it("speaks JSON-RPC errors properly", async () => {
    const { ta } = await world();
    const raw = (body: string, headers: Record<string, string> = {}) =>
      exports.default.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ta}`, "Content-Type": "application/json", ...headers }, body });
    const parse = await raw("{not json");
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as any).error.code).toBe(-32700);
    const batch = await raw(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as any).error.code).toBe(-32600);
    const v1 = await raw(JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }));
    expect(((await v1.json()) as any).error.code).toBe(-32600);
    const big = await raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(70 * 1024) } }));
    expect(big.status).toBe(413);
    const version = await rpc(ta, "ping", undefined, { "MCP-Protocol-Version": "2099-01-01" });
    expect(version.status).toBe(400);
    expect((await rpc(ta, "ping", undefined, { "MCP-Protocol-Version": "2025-06-18" })).status).toBe(200);
    expect((await rpc(ta, "resources/list")).body.error.code).toBe(-32601);
    expect((await rpc(ta, "tools/call", { name: "drop_tables", arguments: {} })).body.error.code).toBe(-32602);
  });

  it("lists all 14 tools with schemas and accurate annotations, and nothing admin", async () => {
    const { ta } = await world();
    const r = await rpc(ta, "tools/list");
    const tools = r.body.result.tools as { name: string; description: string; inputSchema: any; annotations: any }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.additionalProperties).toBe(false);
      for (const req of t.inputSchema.required) expect(Object.keys(t.inputSchema.properties)).toContain(req);
      expect(t.annotations.openWorldHint).toBe(false);
      const write = WRITE_TOOLS.includes(t.name);
      expect(t.annotations.readOnlyHint).toBe(!write);
      expect(t.annotations.destructiveHint).toBe(t.name === "delete_expense" || t.name === "update_expense");
      expect(typeof t.annotations.idempotentHint).toBe("boolean");
      if (!write) expect(t.annotations.idempotentHint).toBe(true);
      expect(t.name).not.toMatch(/admin|allow/);
    }
    const add = tools.find((t) => t.name === "add_expense")!;
    expect(add.inputSchema.required).toEqual(["group_id", "description", "amount"]);
    expect(add.inputSchema.properties.split_mode.enum).toEqual(["equal", "exact", "percent", "shares"]);
    expect(add.inputSchema.properties.category.enum).toContain("food");
    expect(tools.find((t) => t.name === "delete_expense")!.inputSchema.required).toEqual(["expense_id", "base_version"]);
  });

  it("lists and serves the prompts", async () => {
    const { ta, g, ma } = await world();
    const list = await rpc(ta, "prompts/list");
    const prompts = list.body.result.prompts;
    expect(prompts.map((p: { name: string }) => p.name)).toEqual(["split_receipt", "settle_up_summary"]);
    expect(prompts[0].arguments).toEqual([expect.objectContaining({ name: "group_name", required: false })]);
    expect(prompts[1].arguments).toEqual([expect.objectContaining({ name: "group_id", required: true })]);

    const receipt = await rpc(ta, "prompts/get", { name: "split_receipt", arguments: { group_name: "goa" } });
    expect(receipt.body.result.messages[0].role).toBe("user");
    expect(receipt.body.result.messages[0].content.type).toBe("text");
    expect(receipt.body.result.messages[0].content.text).toContain('"goa"');
    expect(receipt.body.result.messages[0].content.text).toContain("add_expense");
    expect((await rpc(ta, "prompts/get", { name: "split_receipt" })).body.result.messages[0].content.text).toContain("list_groups");

    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const settle = await rpc(ta, "prompts/get", { name: "settle_up_summary", arguments: { group_id: g.id } });
    const text: string = settle.body.result.messages[0].content.text;
    expect(text).toContain(g.name);
    expect(text).toContain("record_settlement");
    expect(text).toContain(ma);
    expect(text).toContain("₹600.00");

    const stranger = await connect(await user("eve"));
    expect((await rpc(stranger.access_token, "prompts/get", { name: "settle_up_summary", arguments: { group_id: g.id } })).body.error.code).toBe(-32602);
    expect((await rpc(ta, "prompts/get", { name: "settle_up_summary", arguments: {} })).body.error.code).toBe(-32602);
    expect((await rpc(ta, "prompts/get", { name: "nope" })).body.error.code).toBe(-32602);
  });
});

describe("scopes", () => {
  it("a read-only token can read but every write tool answers 403 insufficient_scope", async () => {
    const { tread, g } = await world();
    for (const name of WRITE_TOOLS) {
      const r = await call(tread, name, { group_id: g.id });
      expect(r.status, name).toBe(403);
      expect(r.res.headers.get("www-authenticate")).toBe(`Bearer error="insufficient_scope", scope="read_write", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
      expect(r.res.body.error.message).toMatch(/read_write/);
    }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM expenses WHERE group_id = ?1").bind(g.id).first("n")).toBe(0);
    expect((await ok(tread, "list_groups")).groups.length).toBe(1);
    expect((await ok(tread, "get_group_balances", { group_id: g.id })).group.id).toBe(g.id);
  });

  it("a read_write token can write", async () => {
    const { ta, g } = await world();
    const r = await ok(ta, "add_expense", { group_id: g.id, description: "chai", amount: "30" });
    expect(r.expense.amount).toBe(3000);
  });
});

describe("reading", () => {
  it("list_groups: balances summed by SQL, members and former members, archived on request", async () => {
    const { a, ta, tb, g, ma, mb, mr } = await world();
    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    await ok(tb, "add_expense", { group_id: g.id, description: "cab", amount: "300", split_between: [ma, mb] });
    const deleted = await ok(ta, "add_expense", { group_id: g.id, description: "oops", amount: "5000" });
    await ok(ta, "delete_expense", { expense_id: deleted.expense.id, base_version: deleted.expense.version });
    const r = await ok(ta, "list_groups");
    const mine = r.groups.find((x: { id: string }) => x.id === g.id);
    // +900 -300 (own share) -150 (cab share)
    expect(mine).toMatchObject({ name: g.name, currency: "INR", archived: false, my_member_id: ma, my_balance: 45000, my_balance_formatted: "+₹450.00", my_balance_text: "you are owed ₹450.00" });
    expect(mine.members.map((m: { member_id: string }) => m.member_id).sort()).toEqual([ma, mb, mr].sort());
    expect(mine.members.find((m: { member_id: string }) => m.member_id === mr)).toMatchObject({ name: "rahul", on_app: false, is_you: false });
    expect(mine.members.find((m: { member_id: string }) => m.member_id === ma)).toMatchObject({ is_you: true, on_app: true });
    expect(mine.former_members).toEqual([]);

    // Bo's view: owes 300 for dinner, paid 300 for cab and owes 150 of it.
    expect((await ok(tb, "list_groups")).groups.find((x: { id: string }) => x.id === g.id)).toMatchObject({ my_member_id: mb, my_balance: -15000, my_balance_text: "you owe ₹150.00" });

    // Rahul (settled, zero) leaves: a former member. Archive hides the group unless asked.
    const zeroGroup = await newGroup(a, "flat");
    const gone = await addName(a, zeroGroup.id, "old flatmate");
    expect((await a.req("DELETE", `/groups/${zeroGroup.id}/members/${gone}`, { mutation_id: uuidv7() })).status).toBe(200);
    expect((await a.req("PATCH", `/groups/${zeroGroup.id}`, { mutation_id: uuidv7(), archived: true })).status).toBe(200);
    expect((await ok(ta, "list_groups")).groups.map((x: { id: string }) => x.id)).not.toContain(zeroGroup.id);
    const all = await ok(ta, "list_groups", { include_archived: true });
    const archived = all.groups.find((x: { id: string }) => x.id === zeroGroup.id);
    expect(archived.archived).toBe(true);
    expect(archived.former_members).toEqual([expect.objectContaining({ member_id: gone, name: "old flatmate" })]);
    // Archived ones come last.
    expect(all.groups[all.groups.length - 1].id).toBe(zeroGroup.id);
  });

  it("get_group_balances: everyone's balance, the fewest payments, and UPI ids", async () => {
    const { a, ta, g, ma, mb, mr } = await world();
    expect((await a.req("PATCH", "/me", { upi_id: "asha@okaxis" })).status).toBe(200);
    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const r = await ok(ta, "get_group_balances", { group_id: g.id });
    expect(r.group).toEqual({ id: g.id, name: g.name, currency: "INR" });
    expect(r.my_balance).toBe(60000);
    const byId = Object.fromEntries(r.balances.map((b: { member_id: string }) => [b.member_id, b]));
    expect(byId[ma]).toMatchObject({ balance: 60000, balance_formatted: "+₹600.00", upi_id: "asha@okaxis", is_you: true, status: "you are owed ₹600.00" });
    expect(byId[mb]).toMatchObject({ balance: -30000, status: "bo owes ₹300.00" });
    expect(byId[mr]).toMatchObject({ balance: -30000, name: "rahul" });
    expect(r.suggested_payments).toHaveLength(2);
    for (const p of r.suggested_payments) expect(p).toMatchObject({ to_member_id: ma, to_name: "asha", to_upi_id: "asha@okaxis", amount: 30000, amount_formatted: "₹300.00", involves_you: true });
    expect(r.suggested_payments.map((p: { from_member_id: string }) => p.from_member_id).sort()).toEqual([mb, mr].sort());
  });

  it("list_expenses: filters in SQL, newest first, with names, versions and a more flag", async () => {
    const { ta, tb, g, ma, mb } = await world();
    const e1 = await ok(ta, "add_expense", { group_id: g.id, description: "Dinner at Thalassa", amount: "900", category: "food", spent_on: "2026-11-02" });
    await ok(ta, "add_expense", { group_id: g.id, description: "cab to airport", amount: "300", category: "cab", spent_on: "2026-11-05", split_between: [ma] });
    await ok(tb, "add_expense", { group_id: g.id, description: "breakfast", amount: "200", category: "food", spent_on: "2026-12-01", split_between: [mb] });
    await ok(tb, "record_settlement", { group_id: g.id, to_member_id: ma, amount: "100", spent_on: "2026-12-02" });
    const gone = await ok(ta, "add_expense", { group_id: g.id, description: "duplicate dinner", amount: "900", category: "food", spent_on: "2026-11-02" });
    await ok(ta, "delete_expense", { expense_id: gone.expense.id, base_version: gone.expense.version });

    const list = async (args: Record<string, unknown>) => (await ok(ta, "list_expenses", { group_id: g.id, ...args })).expenses.map((e: { description: string }) => e.description);
    expect(await list({})).toEqual(["", "breakfast", "cab to airport", "Dinner at Thalassa"]);
    expect(await list({ category: "food" })).toEqual(["breakfast", "Dinner at Thalassa"]);
    expect(await list({ kind: "settlement" })).toEqual([""]);
    expect(await list({ kind: "expense", after_date: "2026-11-05", before_date: "2026-12-01" })).toEqual(["breakfast", "cab to airport"]);
    expect(await list({ member_id: mb })).toEqual(["", "breakfast", "Dinner at Thalassa"]);
    expect(await list({ search: "DINNER" })).toEqual(["Dinner at Thalassa"]);
    expect((await list({ search: "dinner", include_deleted: true })).sort()).toEqual(["Dinner at Thalassa", "duplicate dinner"]);
    expect(await list({ search: "%" })).toEqual([]);
    const page = await ok(ta, "list_expenses", { group_id: g.id, limit: 2 });
    expect(page.count).toBe(2);
    expect(page.more).toBe(true);
    expect((await ok(ta, "list_expenses", { group_id: g.id, limit: 100 })).more).toBe(false);

    const dinner = (await ok(ta, "list_expenses", { group_id: g.id, search: "thalassa" })).expenses[0];
    expect(dinner).toMatchObject({
      id: e1.expense.id,
      kind: "expense",
      category: "food",
      spent_on: "2026-11-02",
      amount: 90000,
      amount_formatted: "₹900.00",
      currency: "INR",
      paid_in: null,
      split_mode: "equal",
      paid_by: [{ member_id: ma, name: "asha", amount: 90000, amount_formatted: "₹900.00" }],
      your_share: { paid: 90000, owed: 30000, net: 60000, net_formatted: "+₹600.00" },
      created_by: { member_id: ma, name: "asha" },
      deleted: false,
      version: e1.expense.version,
    });
    expect(dinner.shares.find((s: { member_id: string }) => s.member_id === mb)).toEqual({ member_id: mb, name: "bo", paid: 0, owed: 30000, paid_formatted: "₹0.00", owed_formatted: "₹300.00" });
    const settlement = (await ok(ta, "list_expenses", { group_id: g.id, kind: "settlement" })).expenses[0];
    expect(settlement).toMatchObject({ from: { member_id: mb, name: "bo" }, to: { member_id: ma, name: "asha" }, amount: 10000 });

    await fails(ta, "list_expenses", { group_id: g.id, limit: 101 }, /limit must be a whole number from 1 to 100/);
    await fails(ta, "list_expenses", { group_id: g.id, after_date: "2026-02-30" }, /after_date must be a real date/);
    await fails(ta, "list_expenses", { group_id: g.id, category: "drinks" }, /category must be one of/);
    await fails(ta, "list_expenses", { groupId: g.id }, /unknown argument "groupId"/);
  });

  it("get_expense: one in full, for members only", async () => {
    const { ta, tb, g, ma } = await world();
    const { expense } = await ok(tb, "add_expense", { group_id: g.id, description: "museum", amount: "10", currency: "EUR", category: "fun", paid_by: ma });
    const r = await ok(ta, "get_expense", { expense_id: expense.id });
    expect(r.group).toEqual({ id: g.id, name: g.name, currency: "INR" });
    expect(r.expense).toMatchObject({
      id: expense.id,
      description: "museum",
      amount: 100000,
      paid_in: { currency: "EUR", amount: 1000, amount_formatted: "€10.00", fx_rate: 100, rate_text: "1 EUR = 100.00 INR" },
      paid_by: [{ member_id: ma, name: "asha" }],
      created_by: { name: "bo" },
      version: expense.version,
    });
    expect(r.expense.split_input).toMatchObject({ v: 1, payer: ma, mode: "equal", typed: {} });
    await fails(ta, "get_expense", { expense_id: uuidv7() }, /no such expense/);
    await fails(ta, "get_expense", { expense_id: "not-an-id" }, /expense_id must be an id/);
    await fails(ta, "get_expense", {}, /expense_id is required/);
  });

  it("get_spending_summary: SQL totals by category, member and month; settlements and deleted ones don't count", async () => {
    const { ta, tb, g, ma, mb } = await world();
    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900", category: "food", spent_on: "2026-11-05" });
    await ok(tb, "add_expense", { group_id: g.id, description: "cab", amount: "300", category: "cab", spent_on: "2026-12-01", split_between: [ma, mb] });
    await ok(tb, "record_settlement", { group_id: g.id, to_member_id: ma, amount: "50", spent_on: "2026-12-02" });
    const gone = await ok(ta, "add_expense", { group_id: g.id, description: "wrong", amount: "7000", category: "food", spent_on: "2026-12-03" });
    await ok(ta, "delete_expense", { expense_id: gone.expense.id, base_version: gone.expense.version });

    const cat = await ok(ta, "get_spending_summary", { group_id: g.id });
    expect(cat).toMatchObject({
      expense_count: 2,
      total_spent: 120000,
      total_spent_formatted: "₹1,200.00",
      you_paid: 90000,
      your_share: 45000,
      your_share_formatted: "₹450.00",
      group_by: "category",
      from: null,
      to: null,
    });
    expect(cat.breakdown).toEqual([
      { category: "food", count: 1, total: 90000, total_formatted: "₹900.00", percent_of_total: "75%" },
      { category: "cab", count: 1, total: 30000, total_formatted: "₹300.00", percent_of_total: "25%" },
    ]);

    const month = await ok(ta, "get_spending_summary", { group_id: g.id, group_by: "month" });
    expect(month.breakdown.map((r: { month: string; total: number }) => [r.month, r.total])).toEqual([
      ["2026-11", 90000],
      ["2026-12", 30000],
    ]);

    const member = await ok(ta, "get_spending_summary", { group_id: g.id, group_by: "member" });
    const asha = member.breakdown.find((r: { member_id: string }) => r.member_id === ma);
    expect(asha).toMatchObject({ name: "asha", count: 2, share: 45000, paid: 90000, share_formatted: "₹450.00" });
    expect(member.breakdown.find((r: { member_id: string }) => r.member_id === mb)).toMatchObject({ name: "bo", share: 45000, paid: 30000 });

    const dec = await ok(ta, "get_spending_summary", { group_id: g.id, after_date: "2026-12-01", before_date: "2026-12-31" });
    expect(dec).toMatchObject({ expense_count: 1, total_spent: 30000, you_paid: 0, your_share: 15000, from: "2026-12-01", to: "2026-12-31" });
    const none = await ok(ta, "get_spending_summary", { group_id: g.id, after_date: "2030-01-01" });
    expect(none).toMatchObject({ expense_count: 0, total_spent: 0, breakdown: [] });
    await fails(ta, "get_spending_summary", { group_id: g.id, group_by: "week" }, /group_by must be one of: category, member, month/);
  });

  it("get_group_activity: the group's history with names, paged", async () => {
    const { ta, tb, g } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    await ok(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, amount: "1200" });
    await ok(tb, "record_settlement", { group_id: g.id, to_member_id: g.my_member_id });
    const r = await ok(ta, "get_group_activity", { group_id: g.id });
    const summaries = r.items.map((x: { summary: string }) => x.summary);
    expect(summaries[0]).toBe("bo recorded a payment ₹400.00");
    expect(summaries[1]).toBe('asha edited "dinner" ₹1,200.00 (was ₹900.00)');
    expect(summaries[2]).toBe('asha added "dinner" ₹900.00');
    expect(summaries).toContain("asha added rahul");
    expect(summaries).toContain("bo joined");
    expect(summaries[summaries.length - 1]).toBe("asha started the group");
    expect(r.items[0]).toMatchObject({ action: "settlement.create", actor: { name: "bo" } });
    expect(typeof r.items[0].at).toBe("string");
    expect(r.next_before).toBeNull();
    const p1 = await ok(ta, "get_group_activity", { group_id: g.id, limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(p1.next_before).toBe(p1.items[1].created_at);
    const p2 = await ok(ta, "get_group_activity", { group_id: g.id, limit: 2, before: p1.next_before });
    expect(p2.items[0].created_at).toBeLessThan(p1.next_before);
    await fails(ta, "get_group_activity", { group_id: g.id, limit: 51 }, /limit/);
  });

  it("get_fx_rate: the app's rates, crossed", async () => {
    const { ta } = await world();
    const r = await ok(ta, "get_fx_rate", { from: "EUR", to: "INR" });
    expect(r).toMatchObject({ from: "EUR", to: "INR", rate: 100, rate_text: "1 EUR = 100.00 INR", inverse: 0.01, stale: false });
    expect((await ok(ta, "get_fx_rate", { from: "usd", to: "inr", date: "2026-06-01" })).rate).toBe(88);
    await fails(ta, "get_fx_rate", { from: "XYZ", to: "INR" }, /currency code/);
    await fails(ta, "get_fx_rate", { from: "EUR", to: "INR", date: "June 1" }, /date must be a real date/);
    await fails(ta, "get_fx_rate", { from: "EUR" }, /required/);
  });

  it("list_app_users: who's on split, filtered", async () => {
    const { ta, a } = await world();
    const tag = `zz${Date.now()}`;
    const z = await user(`${tag} Zed`);
    const all = await ok(ta, "list_app_users");
    expect(all.users.some((u: { user_id: string; is_you: boolean }) => u.user_id === a.userId && u.is_you)).toBe(true);
    const hit = await ok(ta, "list_app_users", { query: tag.toUpperCase() });
    expect(hit.users).toEqual([expect.objectContaining({ user_id: z.userId, name: `${tag} Zed`, is_you: false })]);
    expect(hit.users[0].email).toContain("@test.invalid");
    expect((await ok(ta, "list_app_users", { query: "@test.invalid" })).count).toBeGreaterThan(1);
  });
});

describe("add_expense", () => {
  it("equal, everyone active by default: shares, SplitInputV1 exactly as the sheet stores it, and new balances", async () => {
    const { ta, g, ma, mb, mr } = await world();
    const r = await ok(ta, "add_expense", { group_id: g.id, description: "  dinner  at   thalassa ", amount: "900", category: "food", spent_on: "2026-12-28" });
    const e = r.expense;
    expect(e).toMatchObject({ description: "dinner at thalassa", category: "food", spent_on: "2026-12-28", amount: 90000, split_mode: "equal", kind: "expense" });
    expect(share(e, ma)).toMatchObject({ paid: 90000, owed: 30000 });
    expect(share(e, mb)).toMatchObject({ paid: 0, owed: 30000 });
    expect(share(e, mr)).toMatchObject({ paid: 0, owed: 30000 });
    const raw = await env.DB.prepare("SELECT split_input, orig_currency FROM expenses WHERE id = ?1").bind(e.id).first<{ split_input: string; orig_currency: string | null }>();
    const input = JSON.parse(raw!.split_input);
    expect(Object.keys(input).sort()).toEqual(["included", "mode", "payer", "typed", "v"]);
    expect(input).toMatchObject({ v: 1, payer: ma, mode: "equal", typed: {} });
    expect([...input.included].sort()).toEqual([ma, mb, mr].sort());
    expect(raw!.orig_currency).toBeNull();
    const bal = Object.fromEntries(r.balances.map((b: { member_id: string; balance: number }) => [b.member_id, b.balance]));
    expect(bal).toEqual({ [ma]: 60000, [mb]: -30000, [mr]: -30000 });
    expect(r.suggested_payments).toHaveLength(2);
  });

  it("defaults: category misc, today (UTC), paid by you", async () => {
    const { tb, g, mb } = await world();
    const { expense } = await ok(tb, "add_expense", { group_id: g.id, description: "snacks", amount: 45.5 });
    expect(expense).toMatchObject({ category: "misc", spent_on: new Date().toISOString().slice(0, 10), amount: 4550 });
    expect(expense.paid_by).toEqual([expect.objectContaining({ member_id: mb })]);
  });

  it("equal between some, with leftover paise by member id, paid by someone else", async () => {
    const { ta, g, ma, mb, mr } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "auto", amount: "100", paid_by: mr, split_between: [mb, ma, ma] });
    expect(expense.shares.reduce((n: number, s: { owed: number }) => n + s.owed, 0)).toBe(10000);
    expect(share(expense, mr)).toMatchObject({ paid: 10000, owed: 0 });
    expect([share(expense, ma)!.owed, share(expense, mb)!.owed].sort()).toEqual([5000, 5000]);
    expect(JSON.parse((await env.DB.prepare("SELECT split_input FROM expenses WHERE id = ?1").bind(expense.id).first<{ split_input: string }>())!.split_input)).toEqual({
      v: 1,
      payer: mr,
      mode: "equal",
      typed: {},
      included: [mb, ma],
    });
    const odd = await ok(ta, "add_expense", { group_id: g.id, description: "3 ways", amount: "100", split_between: [ma, mb, mr] });
    const owed = [ma, mb, mr].sort().map((id) => share(odd.expense, id)!.owed);
    expect(owed).toEqual([3334, 3333, 3333]);
  });

  it("exact, percent and shares: typed values kept as text", async () => {
    const { ta, g, ma, mb, mr } = await world();
    const exact = await ok(ta, "add_expense", { group_id: g.id, description: "groceries", amount: "1000", split_mode: "exact", split_between: { [ma]: "600", [mb]: 400 } });
    expect(share(exact.expense, ma)!.owed).toBe(60000);
    expect(share(exact.expense, mb)!.owed).toBe(40000);
    expect(exact.expense.split_input).toEqual({ v: 1, payer: ma, mode: "exact", typed: { [ma]: "600", [mb]: "400" }, included: [ma, mb] });

    const pct = await ok(ta, "add_expense", { group_id: g.id, description: "villa", amount: "100", split_mode: "percent", split_between: { [ma]: "50", [mb]: 25, [mr]: "25%" } });
    expect([share(pct.expense, ma)!.owed, share(pct.expense, mb)!.owed, share(pct.expense, mr)!.owed]).toEqual([5000, 2500, 2500]);
    expect(pct.expense.split_input.typed).toEqual({ [ma]: "50", [mb]: "25", [mr]: "25%" });

    const thirds = await ok(ta, "add_expense", { group_id: g.id, description: "boat", amount: "100", split_mode: "percent", split_between: { [ma]: "33.34", [mb]: "33.33", [mr]: "33.33" } });
    expect(thirds.expense.shares.reduce((n: number, s: { owed: number }) => n + s.owed, 0)).toBe(10000);

    const sh = await ok(ta, "add_expense", { group_id: g.id, description: "fuel", amount: "10", split_mode: "shares", split_between: { [ma]: 2, [mb]: "1" } });
    expect([share(sh.expense, ma)!.owed, share(sh.expense, mb)!.owed]).toEqual([667, 333]);
    expect(sh.expense.split_input).toMatchObject({ mode: "shares", typed: { [ma]: "2", [mb]: "1" } });
  });

  it("says what's wrong with a split", async () => {
    const { ta, g, ma, mb } = await world();
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "1000", split_mode: "exact", split_between: { [ma]: "600", [mb]: "300" } }, /amounts don't add up to the total/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_mode: "percent", split_between: { [ma]: "50", [mb]: "40" } }, /percentages add up to 90%, not 100%/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_mode: "percent", split_between: { [ma]: "33.333", [mb]: "66.667" } }, /can't read "33.333" for asha/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_mode: "shares", split_between: { [ma]: "1.5" } }, /can't read "1.5"/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_mode: "exact" }, /split_between is required for a exact split/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_mode: "exact", split_between: [ma] }, /maps member id to/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_between: { [ma]: 1 } }, /list of member ids/);
    const stranger = uuidv7();
    const r = await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", split_between: [ma, stranger] }, new RegExp(`member ${stranger} isn't someone`));
    expect(r.text).toContain(`asha (${ma})`);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "100", paid_by: stranger }, /paid_by/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "12.345" }, /can't read the amount "12.345" in INR/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "0" }, /amount must be greater than zero/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "-5" }, /can't read the amount/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "20000000000" }, /at most 10\^12/);
    await fails(ta, "add_expense", { group_id: g.id, description: "   ", amount: "10" }, /description is required/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x".repeat(141), amount: "10" }, /at most 140/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", category: "drinks" }, /category must be one of: food, cab/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", spent_on: "2026-13-01" }, /spent_on must be a real date/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", currency: "XXX" }, /currency code/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", fx_rate: 2 }, /only for an expense paid in a currency other than the group's \(INR\)/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", currency: "EUR", fx_rate: 100, converted_amount: "1000" }, /not both/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", currency: "EUR", fx_rate: -1 }, /fx_rate must be a positive number/);
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", payer: ma }, /unknown argument "payer"/);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM expenses WHERE group_id = ?1").bind(g.id).first("n")).toBe(0);
  });

  it("another currency: the day's rate, a given rate, or a card-statement total", async () => {
    const { ta, g, ma, mb } = await world();
    const auto = await ok(ta, "add_expense", { group_id: g.id, description: "museum", amount: "10", currency: "eur", spent_on: "2026-12-20" });
    expect(auto.expense).toMatchObject({ amount: 100000, paid_in: { currency: "EUR", amount: 1000, fx_rate: 100 } });
    const jpy = await ok(ta, "add_expense", { group_id: g.id, description: "ramen", amount: "1200", currency: "JPY" });
    expect(jpy.expense).toMatchObject({ amount: 66000, paid_in: { currency: "JPY", amount: 1200, fx_rate: 0.55 } });
    const given = await ok(ta, "add_expense", { group_id: g.id, description: "taxi", amount: "10", currency: "EUR", fx_rate: 90.5 });
    expect(given.expense).toMatchObject({ amount: 90500, paid_in: { fx_rate: 90.5 } });
    const card = await ok(ta, "add_expense", { group_id: g.id, description: "hotel", amount: "10", currency: "EUR", converted_amount: "1,023.45" });
    expect(card.expense).toMatchObject({ amount: 102345, paid_in: { currency: "EUR", amount: 1000, fx_rate: 102.345 } });
    // Equal shares are of the converted total.
    expect(card.expense.shares.reduce((n: number, s: { owed: number }) => n + s.owed, 0)).toBe(102345);

    // Exact amounts are typed in the paid currency, add up to what was paid, then carry over in proportion.
    const exact = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "10", currency: "EUR", converted_amount: "1001", split_mode: "exact", split_between: { [ma]: "7", [mb]: "3" } });
    expect(exact.expense.amount).toBe(100100);
    expect(share(exact.expense, ma)!.owed).toBe(70070);
    expect(share(exact.expense, mb)!.owed).toBe(30030);
    expect(exact.expense.split_input).toEqual({ v: 1, payer: ma, mode: "exact", typed: { [ma]: "7", [mb]: "3" }, included: [ma, mb] });
    await fails(ta, "add_expense", { group_id: g.id, description: "x", amount: "10", currency: "EUR", split_mode: "exact", split_between: { [ma]: "700", [mb]: "300" } }, /amounts don't add up/);
  });

  it("writes what the app's API would: it syncs, and the app can edit it with the same body", async () => {
    const { ta, b, g, ma, mb } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "hotel", amount: "10", currency: "EUR", converted_amount: "1001", split_mode: "exact", split_between: { [ma]: "7", [mb]: "3" } });
    const sync = await syncAll(b);
    const synced = sync.groups.find((d) => d.group.id === g.id)!.expenses.find((e) => e.id === expense.id)!;
    expect(synced).toMatchObject({ amount: 100100, orig_currency: "EUR", orig_amount: 1000, fx_rate: impliedRateOf(100100, 1000), split_mode: "exact", version: expense.version });
    expect(synced.shares).toEqual(expense.shares.map((s: { member_id: string; paid: number; owed: number }) => ({ member_id: s.member_id, paid: s.paid, owed: s.owed })));
    expect(JSON.parse(synced.split_input)).toEqual(expense.split_input);
    // Bo edits it in the app: the PUT the sheet sends, from what it read.
    const put = await b.req<Expense>("PUT", `/expenses/${expense.id}`, { ...synced, mutation_id: uuidv7(), description: "hotel (2 nights)", base_version: synced.version });
    expect(put.status).toBe(200);
    expect(put.body.description).toBe("hotel (2 nights)");
  });

  it("isn't possible in someone else's group", async () => {
    const { g } = await world();
    const eve = await connect(await user("eve"));
    await fails(eve.access_token, "add_expense", { group_id: g.id, description: "x", amount: "10" }, /no such group/);
    await fails(eve.access_token, "add_expense", { group_id: uuidv7(), description: "x", amount: "10" }, /no such group/);
  });
});

const impliedRateOf = (groupMinor: number, origMinor: number) => Number((groupMinor / origMinor).toPrecision(6));

describe("update_expense", () => {
  it("changes only what's sent, recomputing shares, and keeps the split", async () => {
    const { ta, tb, g, ma, mb, mr } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900", category: "food", spent_on: "2026-12-01" });
    const r = await ok(tb, "update_expense", { expense_id: expense.id, base_version: expense.version, amount: "1200" });
    expect(r.expense).toMatchObject({ description: "dinner", category: "food", spent_on: "2026-12-01", amount: 120000, updated_by: { member_id: mb } });
    expect(r.expense.version).toBeGreaterThan(expense.version);
    for (const id of [ma, mb, mr]) expect(share(r.expense, id)!.owed).toBe(40000);
    expect(share(r.expense, ma)!.paid).toBe(120000);
    expect(r.expense.split_input).toEqual(expense.split_input);
    expect(r.balances.find((b: { member_id: string }) => b.member_id === ma).balance).toBe(80000);

    const moved = await ok(ta, "update_expense", { expense_id: expense.id, base_version: r.expense.version, paid_by: mb, split_between: [ma, mb], description: "dinner for two", spent_on: "2026-12-02", category: "fun" });
    expect(moved.expense).toMatchObject({ description: "dinner for two", category: "fun", spent_on: "2026-12-02" });
    expect(share(moved.expense, mb)).toMatchObject({ paid: 120000, owed: 60000 });
    expect(share(moved.expense, mr)).toBeUndefined();
    expect(moved.expense.split_input).toMatchObject({ payer: mb, included: [ma, mb] });
  });

  it("switching split mode: exact needs split_between; equal keeps who's included", async () => {
    const { ta, g, ma, mb } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "rent", amount: "1000", split_between: [ma, mb] });
    await fails(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, split_mode: "exact" }, /split_between is required when switching to a exact split/);
    const exact = await ok(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, split_mode: "exact", split_between: { [ma]: "700", [mb]: "300" } });
    expect(share(exact.expense, ma)!.owed).toBe(70000);
    // A new amount with the old exact amounts doesn't add up: said so, nothing changes.
    await fails(ta, "update_expense", { expense_id: expense.id, base_version: exact.expense.version, amount: "1200" }, /amounts don't add up/);
    const back = await ok(ta, "update_expense", { expense_id: expense.id, base_version: exact.expense.version, split_mode: "equal" });
    expect(share(back.expense, ma)!.owed).toBe(50000);
    expect(back.expense.split_input).toEqual({ v: 1, payer: ma, mode: "equal", typed: {}, included: [ma, mb] });
  });

  it("another currency: a new amount keeps the rate, a new currency or day takes that day's", async () => {
    const { ta, g } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "taxi", amount: "10", currency: "EUR", fx_rate: 90 });
    const more = await ok(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, amount: "20" });
    expect(more.expense).toMatchObject({ amount: 180000, paid_in: { amount: 2000, fx_rate: 90 } });
    const usd = await ok(ta, "update_expense", { expense_id: expense.id, base_version: more.expense.version, currency: "USD" });
    expect(usd.expense).toMatchObject({ amount: 176000, paid_in: { currency: "USD", amount: 2000, fx_rate: 88 } });
    const typed = await ok(ta, "update_expense", { expense_id: expense.id, base_version: usd.expense.version, fx_rate: 80 });
    expect(typed.expense).toMatchObject({ amount: 160000, paid_in: { fx_rate: 80 } });
    const newDay = await ok(ta, "update_expense", { expense_id: expense.id, base_version: typed.expense.version, spent_on: "2026-11-11" });
    expect(newDay.expense).toMatchObject({ spent_on: "2026-11-11", amount: 176000, paid_in: { fx_rate: 88 } });
    const card = await ok(ta, "update_expense", { expense_id: expense.id, base_version: newDay.expense.version, converted_amount: "1800" });
    expect(card.expense).toMatchObject({ amount: 180000, paid_in: { fx_rate: 90 } });
    // A card total stays put when only the description changes.
    const named = await ok(ta, "update_expense", { expense_id: expense.id, base_version: card.expense.version, description: "airport taxi" });
    expect(named.expense).toMatchObject({ amount: 180000, paid_in: { amount: 2000, fx_rate: 90 } });
    const local = await ok(ta, "update_expense", { expense_id: expense.id, base_version: named.expense.version, currency: "INR", amount: "1500" });
    expect(local.expense).toMatchObject({ amount: 150000, paid_in: null });
    expect((await env.DB.prepare("SELECT orig_currency AS c FROM expenses WHERE id = ?1").bind(expense.id).first("c"))).toBeNull();
  });

  it("refuses a stale base_version and hands back the current expense", async () => {
    const { ta, tb, g } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const bo = await ok(tb, "update_expense", { expense_id: expense.id, base_version: expense.version, description: "bo's edit" });
    const r = await fails(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, amount: "1" }, /conflict: it changed: it's at version \d+, not base_version \d+/);
    expect(r.data).toMatchObject({ conflict: true, version: bo.expense.version, current: { id: expense.id, description: "bo's edit", version: bo.expense.version } });
    expect((await ok(ta, "get_expense", { expense_id: expense.id })).expense.amount).toBe(90000);
    await fails(ta, "update_expense", { expense_id: expense.id, amount: "1" }, /base_version is required/);
    await fails(ta, "update_expense", { expense_id: expense.id, base_version: bo.expense.version }, /nothing to change/);
  });

  it("works on an expense the app made, and on payments (amount, note, date only)", async () => {
    const { a, ta, g, ma, mb } = await world();
    const made = await addExpense(a, g.id, expenseBody(ma, [ma, mb], 1000));
    const r = await ok(ta, "update_expense", { expense_id: made.id, base_version: made.version, amount: "20" });
    // No split_input from the API helper: it falls back to who owed, equally.
    expect([share(r.expense, ma)!.owed, share(r.expense, mb)!.owed]).toEqual([1000, 1000]);

    const { settlement } = await ok(ta, "record_settlement", { group_id: g.id, to_member_id: mb, amount: "100" });
    const s = await ok(ta, "update_expense", { expense_id: settlement.id, base_version: settlement.version, amount: "150", description: "upi" });
    expect(s.expense).toMatchObject({ kind: "settlement", amount: 15000, description: "upi", from: { member_id: ma }, to: { member_id: mb } });
    await fails(ta, "update_expense", { expense_id: settlement.id, base_version: s.expense.version, split_mode: "equal" }, /a payment can change only amount, description and spent_on/);
  });
});

describe("update_expense on an expense with more than one payer", () => {
  /** ₹9.00, paid ₹6 by asha and ₹3 by bo, owed equally by all three: made in the app's API. */
  async function multiPayer() {
    const wd = await world();
    const { a, g, ma, mb, mr } = wd;
    const e = await addExpense(a, g.id, {
      ...expenseBody(ma, [ma, mb, mr], 900, { description: "groceries", category: "shop" }),
      shares: [
        { member_id: ma, paid: 600, owed: 300 },
        { member_id: mb, paid: 300, owed: 300 },
        { member_id: mr, paid: 0, owed: 300 },
      ],
    });
    return { ...wd, e };
  }
  const paidBy = (x: { shares: { member_id: string; paid: number }[] }) => Object.fromEntries(x.shares.filter((s) => s.paid > 0).map((s) => [s.member_id, s.paid]));

  it("keeps every payer when the total doesn't change", async () => {
    const { ta, g, e, ma, mb, mr } = await multiPayer();
    const before = (await ok(ta, "get_group_balances", { group_id: g.id })).balances;
    const r = await ok(ta, "update_expense", { expense_id: e.id, base_version: e.version, description: "weekly groceries", category: "food", spent_on: "2026-12-29" });
    expect(r.expense).toMatchObject({ description: "weekly groceries", category: "food", spent_on: "2026-12-29", amount: 900 });
    expect(paidBy(r.expense)).toEqual({ [ma]: 600, [mb]: 300 });
    expect([ma, mb, mr].map((id) => share(r.expense, id)!.owed)).toEqual([300, 300, 300]);
    expect((await ok(ta, "get_group_balances", { group_id: g.id })).balances).toEqual(before);

    // A new split with the same total keeps the payers too; so does the same amount typed again.
    const two = await ok(ta, "update_expense", { expense_id: e.id, base_version: r.expense.version, split_between: [ma, mb] });
    expect(paidBy(two.expense)).toEqual({ [ma]: 600, [mb]: 300 });
    expect([share(two.expense, ma)!.owed, share(two.expense, mb)!.owed]).toEqual([450, 450]);
    expect(share(two.expense, mr)).toBeUndefined();
    const same = await ok(ta, "update_expense", { expense_id: e.id, base_version: two.expense.version, amount: "9.00" });
    expect(paidBy(same.expense)).toEqual({ [ma]: 600, [mb]: 300 });
  });

  it("refuses a new total without paid_by, changing nothing; with paid_by, one person pays it", async () => {
    const { ta, e, ma, mb } = await multiPayer();
    const r = await fails(ta, "update_expense", { expense_id: e.id, base_version: e.version, amount: "12" }, /more than one payer \(asha, bo\).*pass paid_by.*or edit it in the app/);
    expect(r.text).toContain("nothing was changed");
    const now = (await ok(ta, "get_expense", { expense_id: e.id })).expense;
    expect(now.version).toBe(e.version);
    expect(paidBy(now)).toEqual({ [ma]: 600, [mb]: 300 });

    const single = await ok(ta, "update_expense", { expense_id: e.id, base_version: e.version, amount: "12", paid_by: mb });
    expect(single.expense.amount).toBe(1200);
    expect(paidBy(single.expense)).toEqual({ [mb]: 1200 });
    expect(single.expense.split_input).toMatchObject({ payer: mb });
  });
});

describe("delete_expense", () => {
  it("soft-deletes with base_version: balances move back, history stays", async () => {
    const { ta, tb, g, ma } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const r = await ok(tb, "delete_expense", { expense_id: expense.id, base_version: expense.version });
    expect(r.deleted).toMatchObject({ id: expense.id, deleted: true });
    expect(typeof r.deleted.deleted_at).toBe("string");
    expect(r.balances.find((b: { member_id: string }) => b.member_id === ma).balance).toBe(0);
    expect((await ok(ta, "get_group_balances", { group_id: g.id })).suggested_payments).toEqual([]);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM expense_shares WHERE expense_id = ?1").bind(expense.id).first("n")).toBeGreaterThan(0);
    const again = await fails(ta, "delete_expense", { expense_id: expense.id, base_version: r.deleted.version }, /conflict: it was deleted/);
    expect(again.data.current.deleted).toBe(true);
    expect((await ok(ta, "get_group_activity", { group_id: g.id })).items[0].summary).toBe('bo deleted "dinner" ₹900.00');
  });

  it("refuses a stale base_version", async () => {
    const { ta, g } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const edited = await ok(ta, "update_expense", { expense_id: expense.id, base_version: expense.version, amount: "901" });
    const r = await fails(ta, "delete_expense", { expense_id: expense.id, base_version: expense.version }, /conflict/);
    expect(r.data.version).toBe(edited.expense.version);
    expect((await ok(ta, "get_expense", { expense_id: expense.id })).expense.deleted).toBe(false);
    await fails(ta, "delete_expense", { expense_id: expense.id }, /base_version is required/);
  });
});

describe("record_settlement", () => {
  it("without an amount, records exactly the suggested payment", async () => {
    const { ta, tb, g, ma, mb, mr } = await world();
    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const r = await ok(tb, "record_settlement", { group_id: g.id, to_member_id: ma });
    expect(r.settlement).toMatchObject({ kind: "settlement", amount: 30000, split_mode: "exact", category: "misc", description: "", from: { member_id: mb }, to: { member_id: ma } });
    expect(r.settlement.split_input).toBeNull();
    expect(await env.DB.prepare("SELECT split_input FROM expenses WHERE id = ?1").bind(r.settlement.id).first("split_input")).toBe("{}");
    expect(Object.fromEntries(r.balances.map((b: { member_id: string; balance: number }) => [b.member_id, b.balance]))).toEqual({ [ma]: 30000, [mb]: 0, [mr]: -30000 });
    const again = await fails(tb, "record_settlement", { group_id: g.id, to_member_id: ma }, /no suggested payment from bo to asha, so send an amount/);
    expect(again.text).toMatch(/rahul pays asha ₹300.00/);
    // Even an expense involving only two members returns every member's balance so the list sums to zero.
    const two = await ok(ta, "add_expense", { group_id: g.id, description: "tea", amount: "100", split_between: [ma, mb] });
    expect(Object.fromEntries(two.balances.map((b: { member_id: string; balance: number }) => [b.member_id, b.balance]))).toEqual({ [ma]: 35000, [mb]: -5000, [mr]: -30000 });
  });

  it("an amount, for someone else, on a day, with a note", async () => {
    const { ta, g, ma, mr } = await world();
    await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const r = await ok(ta, "record_settlement", { group_id: g.id, from_member_id: mr, to_member_id: ma, amount: "100.50", spent_on: "2026-12-30", description: "cash" });
    expect(r.settlement).toMatchObject({ amount: 10050, spent_on: "2026-12-30", description: "cash", from: { member_id: mr, name: "rahul" } });
    expect(r.balances.find((b: { member_id: string }) => b.member_id === mr).balance).toBe(-30000 + 10050);
    await fails(ta, "record_settlement", { group_id: g.id, to_member_id: ma }, /no suggested payment from asha to asha|can't pay themselves/);
    await fails(ta, "record_settlement", { group_id: g.id, to_member_id: uuidv7() }, /to_member_id/);
    await fails(ta, "record_settlement", { group_id: g.id, to_member_id: mr, amount: "abc" }, /can't read the amount/);
    await fails(ta, "record_settlement", { group_id: g.id, to_member_id: mr, amount: "0" }, /amount must be greater than zero/);
    await fails(ta, "record_settlement", { group_id: g.id }, /to_member_id is required/);
  });
});

describe("create_group and add_member", () => {
  it("create_group: you're in it, with people by account and by name, and an invite code", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const ta = (await connect(a)).access_token;
    const r = await ok(ta, "create_group", { name: "  europe   trip ", currency: "eur", members: [{ user_id: b.userId }, { name: "meera" }, { user_id: a.userId }, { user_id: b.userId }] });
    expect(r.group).toMatchObject({ name: "europe trip", currency: "EUR" });
    expect(r.group.invite_code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    expect(r.group.members.map((m: { name: string }) => m.name).sort()).toEqual(["asha", "bo", "meera"]);
    expect(r.group.members.find((m: { name: string }) => m.name === "bo").on_app).toBe(true);
    expect(r.group.members.find((m: { name: string }) => m.name === "meera").on_app).toBe(false);
    // Bo sees it on their next sync: linked to their account.
    const sync = await syncAll(b);
    expect(sync.groups.map((d) => d.group.id)).toContain(r.group.id);
    expect((await ok(ta, "list_groups")).groups[0].id).toBe(r.group.id);
    expect((await ok(ta, "create_group", { name: "default" })).group.currency).toBe("INR");
  });

  it("create_group: checks everyone first, so a bad member makes no group", async () => {
    const a = await user("asha");
    const ta = (await connect(a)).access_token;
    const before = await env.DB.prepare("SELECT count(*) AS n FROM groups WHERE created_by = ?1").bind(a.userId).first("n");
    await fails(ta, "create_group", { name: "x", members: [{ name: "ok" }, { user_id: uuidv7(), name: "both" }] }, /exactly one of user_id/);
    await fails(ta, "create_group", { name: "x", members: [{}] }, /exactly one of user_id/);
    await fails(ta, "create_group", { name: "x", members: [{ user_id: uuidv7() }] }, /isn't on split/);
    await fails(ta, "create_group", { name: "x", members: [{ name: "x".repeat(41) }] }, /at most 40/);
    await fails(ta, "create_group", { name: "x", members: "bo" }, /members must be a list/);
    await fails(ta, "create_group", { name: "" }, /name: can't be empty/);
    await fails(ta, "create_group", { name: "x", currency: "ABC" }, /currency/);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM groups WHERE created_by = ?1").bind(a.userId).first("n")).toBe(before);
  });

  it("add_member: by name or by account; already in is fine; exactly one", async () => {
    const { ta, b, g, mb } = await world();
    const c = await user("cy");
    const byName = await ok(ta, "add_member", { group_id: g.id, name: "meera" });
    expect(byName).toMatchObject({ added: true, member: { name: "meera", on_app: false } });
    const linked = await ok(ta, "add_member", { group_id: g.id, user_id: c.userId });
    expect(linked).toMatchObject({ added: true, member: { name: "cy", on_app: true, user_id: c.userId } });
    expect((await syncAll(c)).groups.map((d) => d.group.id)).toContain(g.id);
    const already = await ok(ta, "add_member", { group_id: g.id, user_id: b.userId });
    expect(already).toMatchObject({ added: false, member: { member_id: mb }, note: "they were already in the group" });
    expect(linked.group.members.map((m: { name: string }) => m.name).sort()).toEqual(["asha", "bo", "cy", "meera", "rahul"]);
    await fails(ta, "add_member", { group_id: g.id }, /exactly one of user_id/);
    await fails(ta, "add_member", { group_id: g.id, user_id: c.userId, name: "x" }, /exactly one of user_id/);
    await fails(ta, "add_member", { group_id: g.id, user_id: uuidv7() }, /isn't on split/);
  });
});

describe("isolation", () => {
  async function everyTool(token: string, g: Group, expenseId: string, version: number, someone: string) {
    const group = { group_id: g.id };
    for (const [name, args] of [
      ["get_group_balances", group],
      ["list_expenses", group],
      ["get_spending_summary", group],
      ["get_group_activity", group],
      ["add_expense", { ...group, description: "x", amount: "10" }],
      ["record_settlement", { ...group, to_member_id: someone, amount: "10" }],
      ["add_member", { ...group, name: "intruder" }],
    ] as const) {
      await fails(token, name, args, /no such group: it doesn't exist or you're not in it/);
    }
    for (const [name, args] of [
      ["get_expense", { expense_id: expenseId }],
      ["update_expense", { expense_id: expenseId, base_version: version, description: "hacked" }],
      ["delete_expense", { expense_id: expenseId, base_version: version }],
    ] as const) {
      await fails(token, name, args, /no such expense: it doesn't exist or you're not in its group/);
    }
    expect((await ok(token, "list_groups", { include_archived: true })).groups.map((x: { id: string }) => x.id)).not.toContain(g.id);
    expect((await rpc(token, "prompts/get", { name: "settle_up_summary", arguments: { group_id: g.id } })).body.error.code).toBe(-32602);
  }

  it("a stranger finds nothing, and changes nothing", async () => {
    const { ta, g, ma } = await world();
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "dinner", amount: "900" });
    const eve = await connect(await user("eve"));
    await everyTool(eve.access_token, g, expense.id, expense.version, ma);
    const now = (await ok(ta, "get_expense", { expense_id: expense.id })).expense;
    expect(now).toMatchObject({ description: "dinner", version: expense.version, deleted: false });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM members WHERE group_id = ?1 AND name = 'intruder'").bind(g.id).first("n")).toBe(0);
  });

  it("someone who left the group loses it too", async () => {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a, "flat");
    const mb = await joinGroup(b, g);
    const tb = (await connect(b)).access_token;
    const ta = (await connect(a)).access_token;
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "plant", amount: "100", split_between: [g.my_member_id] });
    expect((await ok(tb, "get_expense", { expense_id: expense.id })).expense.id).toBe(expense.id);
    expect((await a.req("DELETE", `/groups/${g.id}/members/${mb}`, { mutation_id: uuidv7() })).status).toBe(200);
    await everyTool(tb, g, expense.id, expense.version, g.my_member_id);
  });
});

describe("the app and the MCP server see the same data", () => {
  it("an expense from the app reads the same through MCP, and MCP changes reach /api/sync", async () => {
    const { a, b, ta, g, ma, mb, mr } = await world();
    const made = await addExpense(a, g.id, expenseBody(ma, [ma, mb, mr], 900, { description: "from the app" }));
    const got = (await ok(ta, "get_expense", { expense_id: made.id })).expense;
    expect(got).toMatchObject({ id: made.id, amount: 900, version: made.version, description: "from the app" });
    expect(got.shares.map((s: { member_id: string; paid: number; owed: number }) => ({ member_id: s.member_id, paid: s.paid, owed: s.owed }))).toEqual(made.shares);

    const before = (await syncAll(b)).groups.find((d) => d.group.id === g.id)!.cursor;
    const { expense } = await ok(ta, "add_expense", { group_id: g.id, description: "via mcp", amount: "300" });
    await ok(ta, "delete_expense", { expense_id: made.id, base_version: made.version });
    const delta: SyncResponse = await syncAll(b, { [g.id]: before });
    const changed = delta.groups.find((d) => d.group.id === g.id)!;
    expect(changed.expenses.map((e) => e.id).sort()).toEqual([expense.id, made.id].sort());
    expect(changed.expenses.find((e) => e.id === made.id)!.deleted_at).not.toBeNull();
    expect(changed.group.version).toBeGreaterThan(before);
  });

  it("MCP never reaches /api/admin", async () => {
    const admin = await user("root", "root@admin.test");
    const t = await connect(admin);
    const r = await exports.default.fetch(`${ORIGIN}/api/admin/allowlist`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    expect(r.status).toBe(404);
    const names = (await rpc(t.access_token, "tools/list")).body.result.tools.map((x: { name: string }) => x.name).join(" ");
    expect(names).not.toMatch(/admin|allowlist/);
  });
});
