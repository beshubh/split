/**
 * Validation shared by the client (before saving) and the server (which never trusts the client).
 */
import type { ExpenseDelete, ExpenseWrite, Share } from "./api";
import { CATEGORIES, LIMITS, SPLIT_MODES } from "./constants";
import { isCurrency } from "./currencies";
import { isUuid } from "./id";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A non-negative safe integer. Rejects strings, booleans, fractions, NaN. */
export function isMinor(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

export function isDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && y >= 2000 && y <= 2100;
}

export function cleanText(v: unknown, max: number, min = 0): Result<string> {
  if (typeof v !== "string") return fail("expected text");
  const s = v.trim().replace(/\s+/g, " ");
  if (s.length < min) return fail(min === 1 ? "can't be empty" : `at least ${min} characters`);
  if (s.length > max) return fail(`at most ${max} characters`);
  return { ok: true, value: s };
}

export const groupName = (v: unknown) => cleanText(v, LIMITS.groupName, 1);
export const memberName = (v: unknown) => cleanText(v, LIMITS.memberName, 1);
export const userName = (v: unknown) => cleanText(v, LIMITS.userName, 1);

export function currency(v: unknown): Result<string> {
  return typeof v === "string" && /^[A-Z]{3}$/.test(v) ? { ok: true, value: v } : fail("currency must be a 3-letter code");
}

export type Fx = { orig_currency: string; orig_amount: number; fx_rate: number } | { orig_currency: null; orig_amount: null; fx_rate: null };
const NO_FX = { orig_currency: null, orig_amount: null, fx_rate: null } as const;

/**
 * An expense paid in another currency carries all three of orig_currency, orig_amount and fx_rate;
 * one in the group's currency carries none. Settlements are always in the group's currency.
 */
export function fx(v: Record<string, unknown>, kind: string, groupCurrency: string | undefined): Result<Fx> {
  const { orig_currency: c, orig_amount: a, fx_rate: r } = v;
  const none = (x: unknown) => x === undefined || x === null;
  if (none(c) && none(a) && none(r)) return { ok: true, value: NO_FX };
  if (none(c) || none(a) || none(r)) return fail("orig_currency, orig_amount and fx_rate go together");
  if (kind !== "expense") return fail("a settlement is in the group's currency");
  if (typeof c !== "string" || !isCurrency(c)) return fail("orig_currency isn't a currency we know");
  if (c === groupCurrency) return fail("orig_currency is the group's own currency: leave it out");
  if (!isMinor(a) || a === 0 || a > LIMITS.maxAmount) return fail("orig_amount must be a positive whole number of minor units, at most 10^12");
  if (typeof r !== "number" || !Number.isFinite(r) || r <= 0 || r > 1e9) return fail("fx_rate must be a positive number");
  return { ok: true, value: { orig_currency: c, orig_amount: a, fx_rate: r } };
}

/** Emails are compared trimmed and lowercased everywhere (allowlist, admins, sessions). */
export const normalizeEmail = (s: string) => s.trim().toLowerCase();

/**
 * Local part: dot-atom characters, no "/" "\\" or controls (it travels in a URL path), no leading,
 * trailing or doubled dot. Domain: two or more labels of letters, digits and inner hyphens.
 */
const EMAIL = /^(?!\.)(?!.*\.\.)[a-z0-9.!#$%&'*+=?^_`{|}~-]{1,64}(?<!\.)@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** An email address for the allowlist: trimmed, lowercased, a plausible shape, at most 254 characters. */
export function email(v: unknown): Result<string> {
  if (typeof v !== "string") return fail("expected an email address");
  const s = normalizeEmail(v);
  if (s.length > 254 || !EMAIL.test(s)) return fail("that doesn't look like an email address");
  return { ok: true, value: s };
}

/** UPI virtual payment address, e.g. name@okbank. Empty string clears it. */
export function upiId(v: unknown): Result<string | null> {
  if (v === null || v === "") return { ok: true, value: null };
  if (typeof v !== "string") return fail("expected text");
  const s = v.trim();
  if (s.length > LIMITS.upiId || !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/.test(s)) return fail("that doesn't look like a UPI ID (name@bank)");
  return { ok: true, value: s };
}

/**
 * Checks share rows against the amount and the allowed members:
 * SUM(paid) = SUM(owed) = amount, integers only, each member once, at most 50.
 */
export function shares(kind: "expense" | "settlement", amount: number, v: unknown, allowed: ReadonlySet<string>): Result<Share[]> {
  if (!Array.isArray(v) || v.length === 0) return fail("shares must be a non-empty list");
  if (v.length > LIMITS.maxMembers) return fail(`at most ${LIMITS.maxMembers} people per expense`);
  const seen = new Set<string>();
  const out: Share[] = [];
  let paid = 0;
  let owed = 0;
  for (const s of v) {
    if (!isObj(s)) return fail("bad share");
    const { member_id, paid: p, owed: o } = s;
    if (!isUuid(member_id) || !allowed.has(member_id)) return fail("share for someone who isn't in this group");
    if (seen.has(member_id)) return fail("a person appears twice");
    seen.add(member_id);
    if (!isMinor(p) || !isMinor(o)) return fail("paid and owed must be non-negative whole numbers");
    paid += p;
    owed += o;
    out.push({ member_id, paid: p, owed: o });
  }
  if (paid !== amount) return fail("what was paid doesn't add up to the amount");
  if (owed !== amount) return fail("what is owed doesn't add up to the amount");
  if (kind === "settlement") {
    const payer = out.filter((s) => s.paid === amount && s.owed === 0);
    const payee = out.filter((s) => s.paid === 0 && s.owed === amount);
    if (out.length !== 2 || payer.length !== 1 || payee.length !== 1) return fail("a settlement is one person paying another");
  }
  return { ok: true, value: out };
}

/** Full check of an expense create or update body. */
export function expenseWrite(v: unknown, allowed: ReadonlySet<string>, opts: { needBase: boolean; currency?: string }): Result<ExpenseWrite> {
  if (!isObj(v)) return fail("expected an object");
  if (!isUuid(v.mutation_id)) return fail("mutation_id must be a UUID");
  if (!isUuid(v.id)) return fail("id must be a UUID");
  const kind = v.kind;
  if (kind !== "expense" && kind !== "settlement") return fail("kind must be expense or settlement");
  const desc = cleanText(v.description, LIMITS.description, kind === "expense" ? 1 : 0);
  if (!desc.ok) return fail(`description: ${desc.error}`);
  const category = v.category;
  if (typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category)) return fail("unknown category");
  const amount = v.amount;
  if (!isMinor(amount) || amount === 0 || amount > LIMITS.maxAmount) return fail("amount must be a positive whole number of minor units, at most 10^12");
  if (!isDate(v.spent_on)) return fail("spent_on must be a real YYYY-MM-DD date");
  const mode = v.split_mode;
  if (typeof mode !== "string" || !(SPLIT_MODES as readonly string[]).includes(mode)) return fail("unknown split mode");
  if (kind === "settlement" && mode !== "exact") return fail("a settlement uses the exact split mode");
  const input = v.split_input;
  if (typeof input !== "string" || input.length > LIMITS.splitInput) return fail("split_input must be a short JSON string");
  try {
    if (!isObj(JSON.parse(input))) return fail("split_input must be a JSON object");
  } catch {
    return fail("split_input must be JSON");
  }
  const sh = shares(kind, amount, v.shares, allowed);
  if (!sh.ok) return sh;
  const money = fx(v, kind, opts.currency);
  if (!money.ok) return money;
  let base: number | undefined;
  if (opts.needBase) {
    if (!isMinor(v.base_version) || v.base_version === 0) return fail("base_version is required");
    base = v.base_version;
  }
  return {
    ok: true,
    value: {
      mutation_id: v.mutation_id,
      id: v.id,
      kind,
      description: desc.value,
      category,
      amount,
      spent_on: v.spent_on,
      split_mode: mode as ExpenseWrite["split_mode"],
      split_input: input,
      shares: sh.value,
      ...money.value,
      ...(base !== undefined ? { base_version: base } : {}),
    },
  };
}

export function expenseDelete(v: unknown): Result<ExpenseDelete> {
  if (!isObj(v)) return fail("expected an object");
  if (!isUuid(v.mutation_id)) return fail("mutation_id must be a UUID");
  if (!isMinor(v.base_version) || v.base_version === 0) return fail("base_version is required");
  return { ok: true, value: { mutation_id: v.mutation_id, base_version: v.base_version } };
}

export function mutationId(v: unknown): Result<string> {
  return isObj(v) && isUuid(v.mutation_id) ? { ok: true, value: v.mutation_id } : fail("mutation_id must be a UUID");
}
