import { exports } from "cloudflare:workers";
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
