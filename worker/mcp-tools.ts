/**
 * The MCP server's tools and prompts. Every tool acts as the signed-in user, through the same
 * rules (shared/rules.ts) and writes (worker/db.ts) as the app's API: an expense added here syncs to
 * phones like any other, and opens in the app's expense sheet exactly as it was entered.
 * Balances and summaries are summed by SQLite; nothing loads a whole expense table.
 */
import { describeActivity } from "../shared/activity";
import type { Expense, ExpenseKind, ExpenseWrite, Group, Me, Share } from "../shared/api";
import { ACTIVITY_PAGE, CATEGORIES, LIMITS, SPLIT_MODES, type SplitMode } from "../shared/constants";
import { isCurrency } from "../shared/currencies";
import { convertMinor, crossRate, impliedRate, rateText } from "../shared/fx";
import { uuidv7 } from "../shared/id";
import { formatInvite } from "../shared/invite";
import { formatMoney, moneyToInput, parseMoney } from "../shared/money";
import * as rules from "../shared/rules";
import { simplify } from "../shared/simplify";
import { type SplitInputV1, splitOwed } from "../shared/splitform";
import { settlementShares, toShares } from "../shared/splits";
import { newInviteCode } from "./crypto";
import * as db from "./db";
import { fxRates, todayUtc } from "./fx";

export interface ToolCtx {
  env: CloudflareBindings;
  user: Me;
  now: number;
  /** The localhost dev login is on (dev accounts count as people on the app, dev FX table). */
  dev: boolean;
  admins: string[];
}

/** A problem the model can act on: shown to it as a tool result with isError. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

// ---------- arguments ----------

/** Reads tool arguments, each check failing with a message that says what to send instead. */
class Args {
  constructor(
    private readonly a: Json,
    allowed: readonly string[],
  ) {
    for (const k of Object.keys(a)) {
      if (!allowed.includes(k)) throw new ToolError(`unknown argument "${k}". this tool takes: ${allowed.join(", ") || "nothing"}`);
    }
  }

  has(k: string): boolean {
    return this.a[k] !== undefined && this.a[k] !== null;
  }

  raw(k: string): unknown {
    return this.has(k) ? this.a[k] : undefined;
  }

  uuid(k: string): string | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
      throw new ToolError(`${k} must be an id (a UUID) as returned by another tool, e.g. list_groups`);
    }
    return v.toLowerCase();
  }

  needUuid(k: string): string {
    const v = this.uuid(k);
    if (v === undefined) throw new ToolError(`${k} is required`);
    return v;
  }

  str(k: string, max: number): string | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new ToolError(`${k} must be text`);
    if (v.length > max) throw new ToolError(`${k} is at most ${max} characters`);
    return v;
  }

  date(k: string): string | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (!rules.isDate(v)) throw new ToolError(`${k} must be a real date as YYYY-MM-DD (years 2000-2100)`);
    return v;
  }

  int(k: string, min: number, max: number): number | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new ToolError(`${k} must be a whole number from ${min} to ${max}`);
    return v;
  }

  bool(k: string): boolean | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") throw new ToolError(`${k} must be true or false`);
    return v;
  }

  oneOf<T extends string>(k: string, values: readonly T[]): T | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new ToolError(`${k} must be one of: ${values.join(", ")}`);
    return v as T;
  }

  /** Money as typed in major units: "2400", "45.50" (a plain number is taken too). */
  money(k: string): string | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(v);
    if (typeof v !== "string" || v.length > 40) throw new ToolError(`${k} must be an amount as text in major units, like "2400" or "45.50"`);
    return v;
  }

  currency(k: string): string | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    const code = typeof v === "string" ? v.trim().toUpperCase() : "";
    if (!isCurrency(code)) throw new ToolError(`${k} must be a 3-letter currency code we know, like INR, USD or EUR`);
    return code;
  }

  rate(k: string): number | undefined {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1e9) throw new ToolError(`${k} must be a positive number: 1 unit of the paid currency in the group's currency`);
    return v;
  }
}

// ---------- shaping results ----------

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

type Names = Map<string, db.MemberRef>;
const namesOf = (members: db.MemberRef[]): Names => new Map(members.map((m) => [m.id, m]));
const nameIn = (names: Names, id: string) => names.get(id)?.name ?? "someone";

/** "asha is owed ₹1,200.00", "you owe ₹300.00", "rahul is settled up". */
function standing(who: string, you: boolean, minor: number, cur: string): string {
  if (minor > 0) return `${who} ${you ? "are" : "is"} owed ${formatMoney(minor, cur)}`;
  if (minor < 0) return `${who} ${you ? "owe" : "owes"} ${formatMoney(-minor, cur)}`;
  return `${who} ${you ? "are" : "is"} settled up`;
}

function parseSplitInput(s: string): Partial<SplitInputV1> | null {
  try {
    const v = JSON.parse(s) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length ? (v as Partial<SplitInputV1>) : null;
  } catch {
    return null;
  }
}

export function expenseOut(e: Expense, names: Names, cur: string, me: string) {
  const ref = (id: string) => ({ member_id: id, name: nameIn(names, id) });
  const mine = e.shares.find((s) => s.member_id === me);
  const net = (mine?.paid ?? 0) - (mine?.owed ?? 0);
  return {
    id: e.id,
    kind: e.kind,
    description: e.description,
    category: e.category,
    spent_on: e.spent_on,
    currency: cur,
    amount: e.amount,
    amount_formatted: formatMoney(e.amount, cur),
    paid_in:
      e.orig_currency && e.orig_amount !== null && e.fx_rate !== null
        ? {
            currency: e.orig_currency,
            amount: e.orig_amount,
            amount_formatted: formatMoney(e.orig_amount, e.orig_currency),
            fx_rate: e.fx_rate,
            rate_text: `1 ${e.orig_currency} = ${rateText(e.fx_rate)} ${cur}`,
          }
        : null,
    split_mode: e.split_mode,
    ...(e.kind === "settlement"
      ? {
          from: ref(e.shares.find((s) => s.paid > 0)?.member_id ?? ""),
          to: ref(e.shares.find((s) => s.owed > 0)?.member_id ?? ""),
        }
      : { paid_by: e.shares.filter((s) => s.paid > 0).map((s) => ({ ...ref(s.member_id), amount: s.paid, amount_formatted: formatMoney(s.paid, cur) })) }),
    shares: e.shares.map((s) => ({
      ...ref(s.member_id),
      paid: s.paid,
      owed: s.owed,
      paid_formatted: formatMoney(s.paid, cur),
      owed_formatted: formatMoney(s.owed, cur),
    })),
    your_share: mine ? { paid: mine.paid, owed: mine.owed, net, net_formatted: formatMoney(net, cur, { sign: "always" }) } : null,
    split_input: parseSplitInput(e.split_input),
    created_by: ref(e.created_by),
    updated_by: ref(e.updated_by),
    created_at: iso(e.created_at),
    updated_at: iso(e.updated_at),
    deleted: e.deleted_at !== null,
    deleted_at: iso(e.deleted_at),
    version: e.version,
  };
}

function membersOut(members: db.MemberRef[], me: string) {
  const out = (m: db.MemberRef) => ({ member_id: m.id, name: m.name, is_you: m.id === me, on_app: m.user_id !== null });
  return { members: members.filter((m) => m.removed_at === null).map(out), former_members: members.filter((m) => m.removed_at !== null).map(out) };
}

function balancesOut(members: db.MemberRef[], balances: Record<string, number>, cur: string, me: string) {
  return members
    .filter((m) => m.removed_at === null || (balances[m.id] ?? 0) !== 0)
    .map((m) => {
      const b = balances[m.id] ?? 0;
      return {
        member_id: m.id,
        name: m.name,
        is_you: m.id === me,
        active: m.removed_at === null,
        upi_id: m.upi_id,
        balance: b,
        balance_formatted: formatMoney(b, cur, { sign: "always" }),
        status: m.id === me ? standing("you", true, b, cur) : standing(m.name, false, b, cur),
      };
    });
}

function paymentsOut(balances: Record<string, number>, names: Names, cur: string, me: string) {
  return simplify(balances).map((p) => ({
    from_member_id: p.from,
    from_name: nameIn(names, p.from),
    to_member_id: p.to,
    to_name: nameIn(names, p.to),
    to_upi_id: names.get(p.to)?.upi_id ?? null,
    amount: p.amount,
    amount_formatted: formatMoney(p.amount, cur),
    involves_you: p.from === me || p.to === me,
  }));
}

async function ledger(ctx: ToolCtx, g: Group) {
  const { members, balances } = await db.groupLedger(ctx.env.DB, g.id);
  const names = namesOf(members);
  return {
    members,
    names,
    balances,
    out: {
      group: { id: g.id, name: g.name, currency: g.currency },
      my_member_id: g.my_member_id,
      my_balance: balances[g.my_member_id] ?? 0,
      my_balance_formatted: formatMoney(balances[g.my_member_id] ?? 0, g.currency, { sign: "always" }),
      balances: balancesOut(members, balances, g.currency, g.my_member_id),
      suggested_payments: paymentsOut(balances, names, g.currency, g.my_member_id),
    },
  };
}

/** Balances of just these members, after a write. */
async function balancesFor(ctx: ToolCtx, g: Group, ids: Iterable<string>) {
  const want = new Set(ids);
  const l = await ledger(ctx, g);
  return {
    balances: l.out.balances.filter((b) => want.has(b.member_id)),
    suggested_payments: l.out.suggested_payments,
  };
}

// ---------- access ----------

const NO_GROUP = "no such group: it doesn't exist or you're not in it. list_groups shows yours";
const NO_EXPENSE = "no such expense: it doesn't exist or you're not in its group";

async function myGroup(ctx: ToolCtx, groupId: string): Promise<Group> {
  const g = await db.groupForUser(ctx.env.DB, groupId, ctx.user.id);
  if (!g) throw new ToolError(NO_GROUP);
  return g;
}

/** Fails naming the people who could be meant. */
function checkMember(id: string, allowed: ReadonlySet<string>, names: Names, what: string) {
  if (allowed.has(id)) return;
  const list = [...allowed].map((m) => `${nameIn(names, m)} (${m})`).join(", ");
  throw new ToolError(`${what} ${id} isn't someone who can be on this. members: ${list}`);
}

// ---------- building an expense, the way the app's expense sheet does ----------

type FxChoice = { kind: "auto" } | { kind: "rate"; rate: number } | { kind: "total"; text: string };

interface Draft {
  description: string;
  category: string;
  spent_on: string;
  /** Paid in this currency; the group's unless it was paid in another. */
  currency: string;
  /** The amount as typed, in `currency`. */
  amountText: string;
  /** Foreign currency only: the day's rate, a given rate, or a given total in the group's currency. */
  fx: FxChoice;
  payer: string;
  /**
   * An existing expense with more than one payer: what each paid, kept as it is. Only while the
   * total stays the same; a new total needs a new paid_by.
   */
  paid?: Record<string, number>;
  mode: SplitMode;
  included: string[];
  typed: Record<string, string>;
}

type Built = Omit<ExpenseWrite, "mutation_id" | "id" | "base_version">;

async function buildExpense(ctx: ToolCtx, d: Draft, groupCur: string, allowed: ReadonlySet<string>, names: Names): Promise<Built> {
  const foreign = d.currency !== groupCur;
  const origMinor = parseMoney(d.amountText, d.currency);
  if (!origMinor) throw new ToolError(`can't read the amount "${d.amountText}" in ${d.currency}: send major units like "2400" or "45.50" (at most ${moneyToInput(1, d.currency).split(".")[1]?.length ?? 0} decimals)`);
  let amount = origMinor;
  let fx: Pick<ExpenseWrite, "orig_currency" | "orig_amount" | "fx_rate"> = { orig_currency: null, orig_amount: null, fx_rate: null };
  if (foreign) {
    let rate: number;
    if (d.fx.kind === "total") {
      const total = parseMoney(d.fx.text, groupCur);
      if (!total) throw new ToolError(`can't read converted_amount "${d.fx.text}" in ${groupCur}`);
      amount = total;
      rate = impliedRate(origMinor, d.currency, total, groupCur);
    } else {
      if (d.fx.kind === "rate") rate = d.fx.rate;
      else {
        const r = await fxRates(ctx.env, d.spent_on, ctx.now, { dev: ctx.dev });
        const day = r ? crossRate(r.rates, d.currency, groupCur) : null;
        if (!day) throw new ToolError(`no exchange rate for ${d.currency} to ${groupCur} right now: pass fx_rate, or converted_amount (the total in ${groupCur}, e.g. from a card statement)`);
        rate = day;
      }
      amount = convertMinor(origMinor, d.currency, groupCur, rate);
      if (!amount) throw new ToolError("that amount and rate don't make a usable total");
    }
    fx = { orig_currency: d.currency, orig_amount: origMinor, fx_rate: rate };
  }
  if (d.paid) {
    const paidTotal = Object.values(d.paid).reduce((n, v) => n + v, 0);
    if (paidTotal !== amount) {
      const who = Object.keys(d.paid).map((id) => nameIn(names, id)).sort().join(", ");
      throw new ToolError(
        `this expense has more than one payer (${who}), so its total can't change here without saying who paid: pass paid_by to make one person the payer of the new total, or edit it in the app. nothing was changed.`,
      );
    }
  }
  const r = splitOwed({
    amount,
    origAmount: foreign ? origMinor : null,
    typedCurrency: d.currency,
    mode: d.mode,
    included: d.included,
    typed: d.typed,
    allowed,
    name: (id) => nameIn(names, id),
  });
  if (!r.ok) throw new ToolError(r.error);
  const splitInput: SplitInputV1 = { v: 1, payer: d.payer, mode: d.mode, typed: d.mode === "equal" ? {} : d.typed, included: [...d.included] };
  return {
    kind: "expense",
    description: d.description,
    category: d.category,
    amount,
    spent_on: d.spent_on,
    split_mode: d.mode,
    split_input: JSON.stringify(splitInput),
    shares: toShares(d.paid ?? { [d.payer]: amount }, r.owed),
    ...fx,
  };
}

/** split_between as sent: a list of member ids for equal splits, member id -> value otherwise. */
function readSplit(a: Args, mode: SplitMode, allowed: ReadonlySet<string>, names: Names): { included: string[]; typed: Record<string, string> } | undefined {
  const v = a.raw("split_between");
  if (v === undefined) return undefined;
  if (mode === "equal") {
    if (!Array.isArray(v) || v.length === 0) throw new ToolError("for an equal split, split_between is a list of member ids, e.g. [\"<member_id>\", \"<member_id>\"]");
    const ids: string[] = [];
    for (const x of v) {
      if (typeof x !== "string") throw new ToolError("split_between must hold member ids");
      const id = x.toLowerCase();
      checkMember(id, allowed, names, "member");
      if (!ids.includes(id)) ids.push(id);
    }
    return { included: ids, typed: {} };
  }
  const how = mode === "exact" ? "the amount each owes, in the currency it was paid in" : mode === "percent" ? "each one's percent, adding up to 100" : "each one's whole-number shares";
  if (typeof v !== "object" || Array.isArray(v) || Object.keys(v as object).length === 0) {
    throw new ToolError(`for a ${mode} split, split_between maps member id to ${how}, e.g. {"<member_id>": "60", "<member_id>": "40"}`);
  }
  if (Object.keys(v as object).length > LIMITS.maxMembers) throw new ToolError(`at most ${LIMITS.maxMembers} people`);
  const typed: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Json)) {
    const id = k.toLowerCase();
    checkMember(id, allowed, names, "member");
    if (typeof x === "number" && Number.isFinite(x) && x >= 0) typed[id] = String(x);
    else if (typeof x === "string" && x.length <= 40) typed[id] = x.trim();
    else throw new ToolError(`split_between values are text or numbers: ${how}`);
  }
  return { included: Object.keys(typed), typed };
}

function checkWrite(body: Json, allowed: ReadonlySet<string>, opts: { needBase: boolean; currency: string }): ExpenseWrite {
  const r = rules.expenseWrite(body, allowed, opts);
  if (!r.ok) throw new ToolError(r.error);
  return r.value;
}

function conflict(e: Expense, names: Names, cur: string, me: string, base: number): never {
  const current = expenseOut(e, names, cur, me);
  const why = e.deleted_at !== null ? "it was deleted" : `it changed: it's at version ${e.version}, not base_version ${base}`;
  throw new ToolError(`conflict: ${why}. nothing was changed. here's the expense as it stands now; check it with the user, then retry with base_version ${e.version} if it should still change.`, {
    conflict: true,
    current,
    version: e.version,
  });
}

// ---------- the tools ----------

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  write: boolean;
  destructive: boolean;
  idempotent: boolean;
  run(ctx: ToolCtx, a: Args): Promise<Json>;
}

const id = (description: string) => ({ type: "string", format: "uuid", description });
const date = (description: string) => ({ type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description });
const money = (description: string) => ({ type: "string", maxLength: 40, description });
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const SPLIT_BETWEEN = {
  description:
    'Who shares it. equal: a list of member ids (default: every active member). exact: {member_id: amount owed, in the currency it was paid in, e.g. "600"}, adding up to the amount. percent: {member_id: percent, e.g. "33.33"}, adding up to 100. shares: {member_id: whole-number weight, e.g. 2}.',
  anyOf: [
    { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: LIMITS.maxMembers },
    { type: "object", additionalProperties: { type: ["string", "number"] }, minProperties: 1, maxProperties: LIMITS.maxMembers },
  ],
};

const EXPENSE_FIELDS = {
  description: { type: "string", minLength: 1, maxLength: LIMITS.description, description: "What it was for, e.g. \"dinner at thalassa\"." },
  amount: money('The total, in major units of the currency it was paid in, as text: "2400" or "45.50".'),
  currency: { type: "string", pattern: "^[A-Za-z]{3}$", description: "The currency it was paid in (ISO code). Default: the group's currency." },
  fx_rate: { type: "number", exclusiveMinimum: 0, description: "Paid in another currency: 1 unit of it in the group's currency. Default: that day's rate." },
  converted_amount: money("Paid in another currency: the total in the group's currency (e.g. from a card statement). Sets the rate it implies. Don't send together with fx_rate."),
  category: { type: "string", enum: CATEGORIES, description: 'One of the app\'s categories. Default "misc".' },
  spent_on: date("The day it was spent, YYYY-MM-DD. Default: today (UTC)."),
  paid_by: id("The member_id of who paid (from list_groups). Default: you."),
  split_mode: { type: "string", enum: SPLIT_MODES, description: 'How to split it. Default "equal".' },
  split_between: SPLIT_BETWEEN,
};

const TOOLS: Tool[] = [
  {
    name: "list_groups",
    title: "List groups",
    description:
      "Your groups, each with your balance in it (positive: you're owed; negative: you owe), its currency, your member_id and its members. Start here: other tools take the group_id and member_ids it returns.",
    inputSchema: obj({ include_archived: { type: "boolean", description: "Include archived groups. Default false." } }),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const groups = await db.groupsOverview(ctx.env.DB, ctx.user.id, a.bool("include_archived") ?? false);
      return {
        groups: groups.map((g) => ({
          id: g.id,
          name: g.name,
          currency: g.currency,
          archived: g.archived_at !== null,
          created_at: iso(g.created_at),
          my_member_id: g.my_member_id,
          my_balance: g.my_balance,
          my_balance_formatted: formatMoney(g.my_balance, g.currency, { sign: "always" }),
          my_balance_text: standing("you", true, g.my_balance, g.currency),
          ...membersOut(g.members, g.my_member_id),
        })),
      };
    },
  },
  {
    name: "get_group_balances",
    title: "Group balances",
    description: "Everyone's balance in a group, and the fewest payments that would settle it up (with UPI ids where people set one).",
    inputSchema: obj({ group_id: id("The group, from list_groups.") }, ["group_id"]),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const g = await myGroup(ctx, a.needUuid("group_id"));
      return (await ledger(ctx, g)).out;
    },
  },
  {
    name: "list_expenses",
    title: "List expenses",
    description: "Expenses and payments in a group, newest first, with who paid, who owes what, and the version to pass when editing. Dates are inclusive.",
    inputSchema: obj(
      {
        group_id: id("The group, from list_groups."),
        limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many. Default 25." },
        after_date: date("Only on or after this day."),
        before_date: date("Only on or before this day."),
        category: { type: "string", enum: CATEGORIES, description: "Only this category." },
        kind: { type: "string", enum: ["expense", "settlement"], description: "Only expenses, or only payments (settlements)." },
        member_id: id("Only ones this member paid or owes part of."),
        search: { type: "string", maxLength: 100, description: "Only ones whose description contains this (any case)." },
        include_deleted: { type: "boolean", description: "Include deleted ones. Default false." },
      },
      ["group_id"],
    ),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const g = await myGroup(ctx, a.needUuid("group_id"));
      const search = a.str("search", 100)?.trim() || null;
      const r = await db.findExpenses(ctx.env.DB, g.id, {
        after: a.date("after_date") ?? null,
        before: a.date("before_date") ?? null,
        category: a.oneOf("category", CATEGORIES) ?? null,
        kind: a.oneOf<ExpenseKind>("kind", ["expense", "settlement"]) ?? null,
        memberId: a.uuid("member_id") ?? null,
        search,
        includeDeleted: a.bool("include_deleted") ?? false,
        limit: a.int("limit", 1, 100) ?? 25,
      });
      const names = namesOf(await db.groupMembers(ctx.env.DB, g.id));
      return {
        group: { id: g.id, name: g.name, currency: g.currency },
        count: r.items.length,
        more: r.more,
        expenses: r.items.map((e) => expenseOut(e, names, g.currency, g.my_member_id)),
      };
    },
  },
  {
    name: "get_expense",
    title: "Get an expense",
    description: "One expense or payment in full: shares, the rate if it was paid in another currency, and its version (needed to edit or delete it).",
    inputSchema: obj({ expense_id: id("The expense, from list_expenses.") }, ["expense_id"]),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const e = await db.expenseById(ctx.env.DB, a.needUuid("expense_id"));
      const g = e && (await db.groupForUser(ctx.env.DB, e.group_id, ctx.user.id));
      if (!e || !g) throw new ToolError(NO_EXPENSE);
      const names = namesOf(await db.groupMembers(ctx.env.DB, g.id));
      return { group: { id: g.id, name: g.name, currency: g.currency }, expense: expenseOut(e, names, g.currency, g.my_member_id) };
    },
  },
  {
    name: "get_spending_summary",
    title: "Spending summary",
    description: "What a group spent (expenses only, not payments): the total, how many, a breakdown by category, member or month, and what you paid and owe. Dates are inclusive.",
    inputSchema: obj(
      {
        group_id: id("The group, from list_groups."),
        after_date: date("From this day."),
        before_date: date("Up to this day."),
        group_by: { type: "string", enum: ["category", "member", "month"], description: 'Break it down by this. Default "category". By member: what each one owes of it, and paid.' },
      },
      ["group_id"],
    ),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const g = await myGroup(ctx, a.needUuid("group_id"));
      const by = a.oneOf<db.SummaryBy>("group_by", ["category", "member", "month"]) ?? "category";
      const after = a.date("after_date") ?? null;
      const before = a.date("before_date") ?? null;
      const s = await db.spendingSummary(ctx.env.DB, g.id, g.my_member_id, { after, before, by });
      const names = by === "member" ? namesOf(await db.groupMembers(ctx.env.DB, g.id)) : null;
      const cur = g.currency;
      const pct = (n: number) => (s.total ? `${Math.round((n * 1000) / s.total) / 10}%` : "0%");
      return {
        group: { id: g.id, name: g.name, currency: cur },
        from: after,
        to: before,
        expense_count: s.count,
        total_spent: s.total,
        total_spent_formatted: formatMoney(s.total, cur),
        you_paid: s.my_paid,
        you_paid_formatted: formatMoney(s.my_paid, cur),
        your_share: s.my_owed,
        your_share_formatted: formatMoney(s.my_owed, cur),
        group_by: by,
        breakdown: s.rows.map((r) => ({
          ...(names ? { member_id: r.key, name: nameIn(names, r.key) } : { [by]: r.key }),
          count: r.count,
          [names ? "share" : "total"]: r.total,
          [names ? "share_formatted" : "total_formatted"]: formatMoney(r.total, cur),
          ...(names ? { paid: r.paid ?? 0, paid_formatted: formatMoney(r.paid ?? 0, cur) } : {}),
          percent_of_total: pct(r.total),
        })),
      };
    },
  },
  {
    name: "get_group_activity",
    title: "Group activity",
    description: "The group's history, newest first: who added, edited or deleted what, joins and payments. Page back with next_before.",
    inputSchema: obj(
      {
        group_id: id("The group, from list_groups."),
        before: { type: "integer", minimum: 0, description: "Only entries before this time (milliseconds since 1970): next_before from the last page." },
        limit: { type: "integer", minimum: 1, maximum: ACTIVITY_PAGE, description: `At most this many. Default 20, at most ${ACTIVITY_PAGE}.` },
      },
      ["group_id"],
    ),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const g = await myGroup(ctx, a.needUuid("group_id"));
      const limit = a.int("limit", 1, ACTIVITY_PAGE) ?? 20;
      const items = await db.activity(ctx.env.DB, g.id, a.int("before", 0, Number.MAX_SAFE_INTEGER) ?? Number.MAX_SAFE_INTEGER, limit);
      const names = namesOf(await db.groupMembers(ctx.env.DB, g.id));
      const name = (mid: string) => nameIn(names, mid);
      return {
        group: { id: g.id, name: g.name, currency: g.currency },
        items: items.map((x) => {
          let detail: unknown = {};
          try {
            detail = JSON.parse(x.detail);
          } catch {
            // Shown without it.
          }
          return {
            id: x.id,
            at: iso(x.created_at),
            created_at: x.created_at,
            actor: { member_id: x.member_id, name: name(x.member_id) },
            action: x.action,
            summary: `${name(x.member_id)} ${describeActivity(x, name, g.currency)}`,
            detail,
          };
        }),
        next_before: items.length === limit ? items[items.length - 1]!.created_at : null,
      };
    },
  },
  {
    name: "get_fx_rate",
    title: "Exchange rate",
    description: "How many of one currency one unit of another buys, on a day (default: latest). The same rates the app uses for expenses paid in another currency.",
    inputSchema: obj(
      {
        from: { type: "string", pattern: "^[A-Za-z]{3}$", description: "From this currency, e.g. EUR." },
        to: { type: "string", pattern: "^[A-Za-z]{3}$", description: "Into this one, e.g. INR." },
        date: date("That day's rate, YYYY-MM-DD. Default: the latest."),
      },
      ["from", "to"],
    ),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const from = a.currency("from");
      const to = a.currency("to");
      if (!from || !to) throw new ToolError("from and to are required");
      const r = await fxRates(ctx.env, a.date("date") ?? null, ctx.now, { dev: ctx.dev });
      if (!r) throw new ToolError("exchange rates aren't available right now: try again later");
      const rate = crossRate(r.rates, from, to);
      const inverse = crossRate(r.rates, to, from);
      if (rate === null || inverse === null) throw new ToolError(`there's no rate for ${from} to ${to}`);
      return { from, to, date: r.date, rate, rate_text: `1 ${from} = ${rateText(rate)} ${to}`, inverse, inverse_text: `1 ${to} = ${rateText(inverse)} ${from}`, stale: r.stale === true };
    },
  },
  {
    name: "list_app_users",
    title: "People on split",
    description: "People who can sign in to split, with their user_id: use it to add one of them to a group (add_member or create_group), linked to their account.",
    inputSchema: obj({ query: { type: "string", maxLength: 100, description: "Only people whose name or email contains this (any case)." } }),
    write: false,
    destructive: false,
    idempotent: true,
    async run(ctx, a) {
      const q = (a.str("query", 100) ?? "").trim().toLowerCase();
      const all = await db.appUsers(ctx.env.DB, ctx.admins, ctx.dev);
      const hits = q ? all.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q)) : all;
      return { count: hits.length, users: hits.slice(0, 100).map((u) => ({ user_id: u.id, name: u.name, email: u.email, is_you: u.id === ctx.user.id })), more: hits.length > 100 };
    },
  },
  {
    name: "add_expense",
    title: "Add an expense",
    description:
      'Adds an expense to a group, exactly as the app would: who paid, how it\'s split (equal, exact amounts, percent or shares), and optionally paid in another currency (converted at that day\'s rate, a given fx_rate, or a converted_amount from a card statement). Returns it and the new balances. Example: {"group_id": "...", "description": "dinner", "amount": "2400", "category": "food"}.',
    inputSchema: obj({ group_id: id("The group, from list_groups."), ...EXPENSE_FIELDS }, ["group_id", "description", "amount"]),
    write: true,
    destructive: false,
    idempotent: false,
    async run(ctx, a) {
      const groupId = a.needUuid("group_id");
      const expenseId = uuidv7(ctx.now);
      const mutationId = uuidv7(ctx.now);
      const w = await db.writeContext(ctx.env.DB, { groupId, expenseId, userId: ctx.user.id, mutationId });
      if (!w.me || !w.currency) throw new ToolError(NO_GROUP);
      const groupCur = w.currency;
      const names = namesOf(await db.groupMembers(ctx.env.DB, groupId));
      const description = a.str("description", LIMITS.description);
      const amount = a.money("amount");
      if (description === undefined || !description.trim()) throw new ToolError("description is required");
      if (amount === undefined) throw new ToolError("amount is required");
      const currency = a.currency("currency") ?? groupCur;
      const fx = readFx(a, currency !== groupCur, groupCur) ?? { kind: "auto" };
      const payer = a.uuid("paid_by") ?? w.me;
      checkMember(payer, w.active, names, "paid_by");
      const mode = a.oneOf("split_mode", SPLIT_MODES) ?? "equal";
      const split = readSplit(a, mode, w.active, names);
      if (!split && mode !== "equal") throw new ToolError(`split_between is required for a ${mode} split`);
      const draft: Draft = {
        description,
        category: a.oneOf("category", CATEGORIES) ?? "misc",
        spent_on: a.date("spent_on") ?? todayUtc(ctx.now),
        currency,
        amountText: amount,
        fx,
        payer,
        mode,
        included: split?.included ?? [...w.active],
        typed: split?.typed ?? {},
      };
      const built = await buildExpense(ctx, draft, groupCur, w.active, names);
      const write = checkWrite({ ...built, mutation_id: mutationId, id: expenseId }, w.active, { needBase: false, currency: groupCur });
      const created = await db.createExpense(ctx.env.DB, ctx.user.id, groupId, w.me, write, uuidv7(ctx.now), ctx.now);
      if (!created) throw new ToolError(NO_GROUP);
      const g = await myGroup(ctx, groupId);
      return { expense: expenseOut(created, names, groupCur, w.me), ...(await balancesFor(ctx, g, created.shares.map((s) => s.member_id))) };
    },
  },
  {
    name: "update_expense",
    title: "Edit an expense",
    description:
      "Changes an expense or payment. Send its base_version (from get_expense or list_expenses) and only the fields to change; the rest stay as they are. If someone changed it since, nothing changes and you get the current version back. Payments can change only amount, description and spent_on. Switching to an exact, percent or shares split needs split_between.",
    inputSchema: obj(
      {
        expense_id: id("The expense, from list_expenses."),
        base_version: { type: "integer", minimum: 1, description: "Its version when you last read it." },
        ...EXPENSE_FIELDS,
      },
      ["expense_id", "base_version"],
    ),
    write: true,
    destructive: true,
    idempotent: true,
    async run(ctx, a) {
      const expenseId = a.needUuid("expense_id");
      const base = a.int("base_version", 1, Number.MAX_SAFE_INTEGER);
      if (base === undefined) throw new ToolError("base_version is required: the expense's version from get_expense");
      const mutationId = uuidv7(ctx.now);
      const w = await db.writeContext(ctx.env.DB, { groupId: null, expenseId, userId: ctx.user.id, mutationId });
      if (!w.existing || !w.me || !w.currency) throw new ToolError(NO_EXPENSE);
      const e = w.existing;
      const groupCur = w.currency;
      const names = namesOf(await db.groupMembers(ctx.env.DB, e.group_id));
      if (e.deleted_at !== null || e.version !== base) conflict(e, names, groupCur, w.me, base);
      const fields = Object.keys(EXPENSE_FIELDS).filter((k) => a.has(k));
      if (!fields.length) throw new ToolError(`nothing to change: send one or more of ${Object.keys(EXPENSE_FIELDS).join(", ")}`);
      // People already on it stay allowed even if they've since left the group.
      const allowed = new Set([...w.active, ...e.shares.map((s) => s.member_id)]);

      let built: Built;
      if (e.kind === "settlement") {
        const bad = fields.filter((k) => !["amount", "description", "spent_on"].includes(k));
        if (bad.length) throw new ToolError(`a payment can change only amount, description and spent_on (not ${bad.join(", ")}): delete it and record a new one instead`);
        const text = a.money("amount");
        const amount = text === undefined ? e.amount : parseMoney(text, groupCur);
        if (!amount) throw new ToolError(`can't read the amount "${text}" in ${groupCur}`);
        const from = e.shares.find((s) => s.paid > 0)!.member_id;
        const to = e.shares.find((s) => s.owed > 0)!.member_id;
        built = {
          kind: "settlement",
          description: a.str("description", LIMITS.description) ?? e.description,
          category: e.category,
          amount,
          spent_on: a.date("spent_on") ?? e.spent_on,
          split_mode: "exact",
          split_input: e.split_input,
          shares: settlementShares(from, to, amount),
        };
      } else {
        const d = draftFrom(e, groupCur, w.me);
        // Several people paid: keep what each paid unless paid_by names a new single payer.
        const payers = e.shares.filter((s) => s.paid > 0);
        if (payers.length > 1) d.paid = Object.fromEntries(payers.map((s) => [s.member_id, s.paid]));
        const description = a.str("description", LIMITS.description);
        if (description !== undefined) d.description = description;
        d.category = a.oneOf("category", CATEGORIES) ?? d.category;
        const spentOn = a.date("spent_on");
        const amount = a.money("amount");
        const currency = a.currency("currency");
        // As in the sheet: a new currency, or a new day without a rate typed in, takes that day's rate.
        // A new amount keeps the rate; a total from a card statement then gives way to its rate.
        if (currency !== undefined && currency !== d.currency) {
          d.currency = currency;
          d.fx = { kind: "auto" };
        } else if (spentOn !== undefined && spentOn !== d.spent_on && d.fx.kind === "rate") {
          d.fx = { kind: "auto" };
        } else if (amount !== undefined && d.fx.kind === "total" && e.fx_rate !== null) {
          d.fx = { kind: "rate", rate: e.fx_rate };
        }
        if (spentOn !== undefined) d.spent_on = spentOn;
        if (amount !== undefined) d.amountText = amount;
        const fx = readFx(a, d.currency !== groupCur, groupCur);
        if (fx) d.fx = fx;
        const payer = a.uuid("paid_by");
        if (payer !== undefined) {
          checkMember(payer, allowed, names, "paid_by");
          d.payer = payer;
          d.paid = undefined;
        }
        const mode = a.oneOf("split_mode", SPLIT_MODES);
        if (mode !== undefined && mode !== d.mode) {
          if (mode !== "equal" && !a.has("split_between")) throw new ToolError(`split_between is required when switching to a ${mode} split`);
          d.mode = mode;
          d.typed = {};
        }
        const split = readSplit(a, d.mode, allowed, names);
        if (split) {
          d.included = split.included;
          d.typed = split.typed;
        }
        built = await buildExpense(ctx, d, groupCur, allowed, names);
      }
      const write = checkWrite({ ...built, mutation_id: mutationId, id: e.id, base_version: base }, allowed, { needBase: true, currency: groupCur });
      const updated = await db.updateExpense(ctx.env.DB, ctx.user.id, w.me, e, { ...write, base_version: base }, uuidv7(ctx.now), ctx.now);
      if (!updated) {
        const now = await db.expenseById(ctx.env.DB, e.id);
        if (!now || !(await db.groupForUser(ctx.env.DB, e.group_id, ctx.user.id))) throw new ToolError(NO_EXPENSE);
        conflict(now, names, groupCur, w.me, base);
      }
      const g = await myGroup(ctx, e.group_id);
      const involved = new Set([...e.shares, ...updated.shares].map((s: Share) => s.member_id));
      return { expense: expenseOut(updated, names, groupCur, w.me), ...(await balancesFor(ctx, g, involved)) };
    },
  },
  {
    name: "delete_expense",
    title: "Delete an expense",
    description: "Deletes an expense or payment: it stops counting toward balances (it stays in the history). Send its base_version; if someone changed it since, nothing is deleted.",
    inputSchema: obj(
      { expense_id: id("The expense, from list_expenses."), base_version: { type: "integer", minimum: 1, description: "Its version when you last read it." } },
      ["expense_id", "base_version"],
    ),
    write: true,
    destructive: true,
    idempotent: true,
    async run(ctx, a) {
      const expenseId = a.needUuid("expense_id");
      const base = a.int("base_version", 1, Number.MAX_SAFE_INTEGER);
      if (base === undefined) throw new ToolError("base_version is required: the expense's version from get_expense");
      const mutationId = uuidv7(ctx.now);
      const w = await db.writeContext(ctx.env.DB, { groupId: null, expenseId, userId: ctx.user.id, mutationId });
      if (!w.existing || !w.me || !w.currency) throw new ToolError(NO_EXPENSE);
      const e = w.existing;
      const names = namesOf(await db.groupMembers(ctx.env.DB, e.group_id));
      if (e.deleted_at !== null || e.version !== base) conflict(e, names, w.currency, w.me, base);
      const deleted = await db.deleteExpense(ctx.env.DB, ctx.user.id, w.me, e, mutationId, base, uuidv7(ctx.now), ctx.now);
      if (!deleted) {
        const now = await db.expenseById(ctx.env.DB, e.id);
        if (!now || !(await db.groupForUser(ctx.env.DB, e.group_id, ctx.user.id))) throw new ToolError(NO_EXPENSE);
        conflict(now, names, w.currency, w.me, base);
      }
      const g = await myGroup(ctx, e.group_id);
      return { deleted: expenseOut(deleted, names, w.currency, w.me), ...(await balancesFor(ctx, g, e.shares.map((s) => s.member_id))) };
    },
  },
  {
    name: "record_settlement",
    title: "Record a payment",
    description:
      "Records that one member paid another back (settling up). Leave out amount to record exactly the suggested payment between them from get_group_balances. Default payer: you.",
    inputSchema: obj(
      {
        group_id: id("The group, from list_groups."),
        to_member_id: id("Who was paid."),
        from_member_id: id("Who paid. Default: you."),
        amount: money('How much, in major units of the group\'s currency: "1200" or "45.50". Default: the suggested payment from them to the other.'),
        spent_on: date("The day it was paid. Default: today (UTC)."),
        description: { type: "string", maxLength: LIMITS.description, description: 'A note, e.g. "upi". Default none.' },
      },
      ["group_id", "to_member_id"],
    ),
    write: true,
    destructive: false,
    idempotent: false,
    async run(ctx, a) {
      const groupId = a.needUuid("group_id");
      const expenseId = uuidv7(ctx.now);
      const mutationId = uuidv7(ctx.now);
      const w = await db.writeContext(ctx.env.DB, { groupId, expenseId, userId: ctx.user.id, mutationId });
      if (!w.me || !w.currency) throw new ToolError(NO_GROUP);
      const g = await myGroup(ctx, groupId);
      const cur = w.currency;
      const l = await ledger(ctx, g);
      const to = a.needUuid("to_member_id");
      const from = a.uuid("from_member_id") ?? w.me;
      checkMember(from, w.active, l.names, "from_member_id");
      checkMember(to, w.active, l.names, "to_member_id");
      if (from === to) throw new ToolError("someone can't pay themselves: from and to must differ");
      const text = a.money("amount");
      let amount: number;
      if (text !== undefined) {
        const m = parseMoney(text, cur);
        if (!m) throw new ToolError(`can't read the amount "${text}" in ${cur}`);
        amount = m;
      } else {
        const p = simplify(l.balances).find((x) => x.from === from && x.to === to);
        if (!p) {
          const list = l.out.suggested_payments.map((x) => `${x.from_name} pays ${x.to_name} ${x.amount_formatted}`).join("; ") || "none: everyone is settled up";
          throw new ToolError(`there's no suggested payment from ${nameIn(l.names, from)} to ${nameIn(l.names, to)}, so send an amount. suggested payments: ${list}`);
        }
        amount = p.amount;
      }
      const write = checkWrite(
        {
          mutation_id: mutationId,
          id: expenseId,
          kind: "settlement",
          description: a.str("description", LIMITS.description) ?? "",
          category: "misc",
          amount,
          spent_on: a.date("spent_on") ?? todayUtc(ctx.now),
          split_mode: "exact",
          split_input: "{}",
          shares: settlementShares(from, to, amount),
        },
        w.active,
        { needBase: false, currency: cur },
      );
      const created = await db.createExpense(ctx.env.DB, ctx.user.id, groupId, w.me, write, uuidv7(ctx.now), ctx.now);
      if (!created) throw new ToolError(NO_GROUP);
      return { settlement: expenseOut(created, l.names, cur, w.me), ...(await balancesFor(ctx, g, [from, to])) };
    },
  },
  {
    name: "create_group",
    title: "Start a group",
    description:
      "Starts a group with you in it, and optionally adds people: by user_id (someone on split, from list_app_users: linked to their account) or by name (a placeholder they can claim when they join with the invite code).",
    inputSchema: obj(
      {
        name: { type: "string", minLength: 1, maxLength: LIMITS.groupName, description: 'The group\'s name, e.g. "goa trip".' },
        currency: { type: "string", pattern: "^[A-Za-z]{3}$", description: "Its currency. Default INR." },
        members: {
          type: "array",
          maxItems: LIMITS.maxMembers - 1,
          description: "People to add besides you: each with a user_id or a name, not both.",
          items: obj({ user_id: id("Someone on split, from list_app_users."), name: { type: "string", minLength: 1, maxLength: LIMITS.memberName, description: "A name, for someone not on split." } }),
        },
      },
      ["name"],
    ),
    write: true,
    destructive: false,
    idempotent: false,
    async run(ctx, a) {
      const name = rules.groupName(a.raw("name"));
      if (!name.ok) throw new ToolError(`name: ${name.error}`);
      const currency = a.currency("currency") ?? "INR";
      const people = await readPeople(ctx, a.raw("members"));
      const groupId = uuidv7(ctx.now);
      const memberId = uuidv7(ctx.now);
      const mutationId = uuidv7(ctx.now);
      const memberName = ctx.user.name.slice(0, LIMITS.memberName).trim() || "me";
      let done = false;
      // Twice: a second try only if the invite code happened to collide.
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        done = await db.createGroup(
          ctx.env.DB,
          { mutationId: attempt ? uuidv7(ctx.now) : mutationId, userId: ctx.user.id, groupId, memberId, name: name.value, currency, memberName, inviteCode: newInviteCode(), activityId: uuidv7(ctx.now) },
          ctx.now,
        );
      }
      if (!done) throw new ToolError("couldn't start the group: try again");
      const added = [];
      for (const p of people) added.push(await addPerson(ctx, groupId, memberId, p));
      const g = await myGroup(ctx, groupId);
      const members = await db.groupMembers(ctx.env.DB, groupId);
      return {
        group: { id: g.id, name: g.name, currency: g.currency, invite_code: formatInvite(g.invite_code), my_member_id: g.my_member_id, ...membersOut(members, g.my_member_id) },
        added,
      };
    },
  },
  {
    name: "add_member",
    title: "Add someone to a group",
    description: "Adds one person to a group: by user_id (someone on split, from list_app_users: linked to their account, or back in if they'd left) or by name (a placeholder for someone not on split). Exactly one of the two.",
    inputSchema: obj(
      {
        group_id: id("The group, from list_groups."),
        user_id: id("Someone on split, from list_app_users."),
        name: { type: "string", minLength: 1, maxLength: LIMITS.memberName, description: "A name, for someone not on split." },
      },
      ["group_id"],
    ),
    write: true,
    destructive: false,
    idempotent: false,
    async run(ctx, a) {
      const g = await myGroup(ctx, a.needUuid("group_id"));
      const [person] = await readPeople(ctx, [{ ...(a.has("user_id") ? { user_id: a.raw("user_id") } : {}), ...(a.has("name") ? { name: a.raw("name") } : {}) }]);
      const r = await addPerson(ctx, g.id, g.my_member_id, person!);
      const members = await db.groupMembers(ctx.env.DB, g.id);
      return { group: { id: g.id, name: g.name, ...membersOut(members, g.my_member_id) }, ...r };
    },
  },
];

/** fx_rate or converted_amount, when sent: only for an expense paid in another currency. */
function readFx(a: Args, foreign: boolean, groupCur: string): FxChoice | undefined {
  const rate = a.rate("fx_rate");
  const total = a.money("converted_amount");
  if (rate === undefined && total === undefined) return undefined;
  if (!foreign) throw new ToolError(`fx_rate and converted_amount are only for an expense paid in a currency other than the group's (${groupCur})`);
  if (rate !== undefined && total !== undefined) throw new ToolError("send fx_rate or converted_amount, not both");
  return rate !== undefined ? { kind: "rate", rate } : { kind: "total", text: total! };
}

/** The expense as the app's sheet would open it for editing. */
function draftFrom(e: Expense, groupCur: string, me: string): Draft {
  const ecur = e.orig_currency ?? groupCur;
  const foreign = e.orig_currency !== null && e.orig_amount !== null && e.fx_rate !== null;
  // A stored rate that doesn't reproduce the stored total exactly came from a typed-in total.
  const fromTotal = foreign && convertMinor(e.orig_amount!, ecur, groupCur, e.fx_rate!) !== e.amount;
  const parsed = parseSplitInput(e.split_input) ?? {};
  const owedBy = e.shares.filter((s) => s.owed > 0).map((s) => s.member_id);
  const mode = (SPLIT_MODES as readonly string[]).includes(parsed.mode ?? "") ? parsed.mode! : e.split_mode;
  const typedOk = typeof parsed.typed === "object" && parsed.typed !== null && !Array.isArray(parsed.typed);
  return {
    description: e.description,
    category: e.category,
    spent_on: e.spent_on,
    currency: ecur,
    amountText: foreign ? moneyToInput(e.orig_amount!, ecur) : moneyToInput(e.amount, groupCur),
    fx: !foreign ? { kind: "auto" } : fromTotal ? { kind: "total", text: moneyToInput(e.amount, groupCur) } : { kind: "rate", rate: e.fx_rate! },
    payer: typeof parsed.payer === "string" ? parsed.payer : (e.shares.find((s) => s.paid > 0)?.member_id ?? me),
    mode,
    included: Array.isArray(parsed.included) ? parsed.included.filter((x): x is string => typeof x === "string") : owedBy,
    typed: typedOk
      ? Object.fromEntries(Object.entries(parsed.typed!).filter((kv): kv is [string, string] => typeof kv[1] === "string"))
      : e.split_mode === "exact" && !foreign
        ? Object.fromEntries(e.shares.filter((s) => s.owed > 0).map((s) => [s.member_id, moneyToInput(s.owed, groupCur)]))
        : {},
  };
}

type Person = { kind: "user"; userId: string; name: string } | { kind: "name"; name: string };

/** People to add, all checked before anything is written. */
async function readPeople(ctx: ToolCtx, v: unknown): Promise<Person[]> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ToolError("members must be a list of {user_id} or {name}");
  if (v.length > LIMITS.maxMembers - 1) throw new ToolError(`a group can have at most ${LIMITS.maxMembers} people`);
  const out: Person[] = [];
  const seen = new Set<string>();
  for (const m of v) {
    if (typeof m !== "object" || m === null || Array.isArray(m)) throw new ToolError("each member is {user_id} or {name}");
    const p = new Args(m as Json, ["user_id", "name"]);
    if (p.has("user_id") === p.has("name")) throw new ToolError("each person needs exactly one of user_id (someone on split) or name");
    const userId = p.uuid("user_id");
    if (userId) {
      const [target] = await db.appUsers(ctx.env.DB, ctx.admins, ctx.dev, userId);
      if (!target) throw new ToolError(`user ${userId} isn't on split: list_app_users shows who is`);
      if (seen.has(userId)) continue;
      seen.add(userId);
      const name = rules.memberName(target.name.slice(0, LIMITS.memberName).trim() || "friend");
      out.push({ kind: "user", userId, name: name.ok ? name.value : "friend" });
    } else {
      const name = rules.memberName(p.raw("name"));
      if (!name.ok) throw new ToolError(`name: ${name.error}`);
      out.push({ kind: "name", name: name.value });
    }
  }
  return out;
}

async function addPerson(ctx: ToolCtx, groupId: string, byMemberId: string, p: Person) {
  const memberId = uuidv7(ctx.now);
  const mutationId = uuidv7(ctx.now);
  const full = `the group is full: at most ${LIMITS.maxMembers} people`;
  if (p.kind === "name") {
    const ok = await db.addMember(ctx.env.DB, { mutationId, userId: ctx.user.id, groupId, byMemberId, memberId, name: p.name, activityId: uuidv7(ctx.now) }, ctx.now);
    if (!ok) throw new ToolError(full);
    return { member: { member_id: memberId, name: p.name, on_app: false }, added: true };
  }
  const r = await db.addAppUser(
    ctx.env.DB,
    { mutationId, userId: ctx.user.id, groupId, byMemberId, memberId, targetUserId: p.userId, name: p.name, activityId: uuidv7(ctx.now) },
    ctx.now,
  );
  let held = r;
  if (!held) {
    // Refused: someone added them at the same moment (they're in either way), or the group is full.
    const now = await db.memberByUser(ctx.env.DB, p.userId, groupId);
    if (!now || now.removed_at !== null) throw new ToolError(full);
    held = { id: now.id, changed: false };
  }
  const m = await db.memberById(ctx.env.DB, held.id, groupId);
  return { member: { member_id: held.id, name: m?.name ?? p.name, on_app: true, user_id: p.userId }, added: held.changed, ...(held.changed ? {} : { note: "they were already in the group" }) };
}

// ---------- the protocol's view of them ----------

export const toolList = () =>
  TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: !t.write, destructiveHint: t.destructive, idempotentHint: t.idempotent, openWorldHint: false },
  }));

export const findTool = (name: string) => TOOLS.find((t) => t.name === name);

export async function runTool(ctx: ToolCtx, tool: Tool, args: Json): Promise<Json> {
  const props = Object.keys((tool.inputSchema as { properties: Json }).properties);
  return tool.run(ctx, new Args(args, props));
}

// ---------- prompts ----------

export const PROMPTS = [
  {
    name: "split_receipt",
    title: "Split a receipt",
    description: "Read a receipt or bill you share, and add it to a split group as an expense.",
    arguments: [{ name: "group_name", description: "The group to add it to, if you know it.", required: false }],
  },
  {
    name: "settle_up_summary",
    title: "Settle up",
    description: "Who owes whom in a group right now, and the fewest payments that settle it.",
    arguments: [{ name: "group_id", description: "The group, from list_groups.", required: true }],
  },
];

export class PromptError extends Error {}

export async function getPrompt(ctx: ToolCtx, name: string, args: Record<string, unknown>) {
  const text = (s: string) => ({ role: "user" as const, content: { type: "text" as const, text: s } });
  if (name === "split_receipt") {
    const group = typeof args.group_name === "string" && args.group_name.trim() ? args.group_name.trim().slice(0, LIMITS.groupName) : null;
    return {
      description: PROMPTS[0]!.description,
      messages: [
        text(
          [
            `I'm going to share a receipt. Add it to split as an expense${group ? ` in my group "${group}"` : ""}.`,
            `1. Call list_groups${group ? ` and find "${group}"` : " and ask me which group, unless it's obvious"}; note its currency and the member ids.`,
            "2. Read the receipt: the total actually paid (with tax and tip), its currency, the date, and a short description.",
            `3. Pick a category from: ${CATEGORIES.join(", ")}.`,
            "4. Ask who paid and who shares it if I haven't said (default: I paid, split equally between everyone). For items that belong to particular people, use an exact split with each one's amount in the receipt's currency.",
            "5. If the receipt's currency isn't the group's, pass currency; if I tell you what my card was charged, pass that as converted_amount.",
            "6. Show me what you're about to add, then call add_expense with the amount as text in major units (e.g. \"2400\" or \"45.50\").",
            "7. Tell me the result and my new balance.",
          ].join("\n"),
        ),
      ],
    };
  }
  if (name === "settle_up_summary") {
    const gid = typeof args.group_id === "string" ? args.group_id.toLowerCase() : "";
    const g = /^[0-9a-f-]{36}$/.test(gid) ? await db.groupForUser(ctx.env.DB, gid, ctx.user.id) : null;
    if (!g) throw new PromptError(NO_GROUP);
    const l = await ledger(ctx, g);
    return {
      description: `${PROMPTS[1]!.description} (${g.name})`,
      messages: [
        text(
          [
            `Summarise who owes whom in my split group "${g.name}" (${g.currency}), using the balances below.`,
            "Say first where I stand, then list the suggested payments, fewest first, with amounts and UPI ids where there are any.",
            "Offer to record any payment that has been made with record_settlement (leave out amount to record exactly the suggested one). Don't record anything until I confirm.",
            "",
            "Current balances (from get_group_balances):",
            JSON.stringify(l.out, null, 2),
          ].join("\n"),
        ),
      ],
    };
  }
  throw new PromptError(`no such prompt: ${name}. there are: ${PROMPTS.map((p) => p.name).join(", ")}`);
}
