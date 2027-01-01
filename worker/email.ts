/**
 * Email notifications, sent with Resend's HTTP API (no SDK).
 *
 * Changes queue rows in email_queue inside their own guarded batch (see db.ts). Every 15 minutes the
 * cron trigger runs flushEmailQueue: it re-checks each row, claims what's left, and sends each person
 * one digest. Without RESEND_API_KEY nothing is ever sent and the queue isn't touched.
 * The API key never appears in a log line or a stored error.
 */
import { formatMoney } from "../shared/money";
import { adminEmails } from "./access";
import { b64url, fromB64url, sha256hex } from "./crypto";
import * as db from "./db";
import { htmlPage } from "./privacy";

export const APP_URL = "https://split.funlabs.systems";
export const RESEND_URL = "https://api.resend.com/emails";
export const FROM = "Split <split@funlabs.systems>";
export const REPLY_TO = "shubh@funlabs.systems";
export const MAX_ATTEMPTS = 5;
const CLAIM_MS = 10 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** One Resend call per person: stays well inside a cron run's subrequest limit. */
const USERS_PER_RUN = 40;
const MAX_LINES = 30;

interface EmailEnv {
  DB: D1Database;
  RESEND_API_KEY?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ADMIN_EMAILS?: string;
}

interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
}

interface MemberAddPayload {
  actor: string;
  group: string;
}

/** A snapshot of the expense as it was added, with this recipient's own share. */
export interface ExpensePayload {
  actor: string;
  group: string;
  currency: string;
  description: string;
  amount: number;
  paid: number;
  owed: number;
  orig_currency: string | null;
  orig_amount: number | null;
  /** Settlements: who paid whom (member names), and whether someone else recorded it. */
  from: string | null;
  to: string | null;
  third_party: number;
}

export type DigestItem =
  | { kind: "member.add"; group_id: string; created_at: number; p: MemberAddPayload }
  | { kind: "expense.create" | "settlement.create"; group_id: string; created_at: number; p: ExpensePayload };

const str = (v: unknown): v is string => typeof v === "string";
const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const strOrNull = (v: unknown): v is string | null => v === null || str(v);
const intOrNull = (v: unknown): v is number | null => v === null || int(v);

/** A queued row, checked field by field. Null for anything malformed (it's dropped, never sent). */
export function parseItem(row: Pick<db.QueuedEmail, "kind" | "group_id" | "created_at" | "payload">): DigestItem | null {
  let v: unknown;
  try {
    v = JSON.parse(row.payload);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!str(o.actor) || !str(o.group)) return null;
  const base = { group_id: row.group_id, created_at: row.created_at };
  if (row.kind === "member.add") return { ...base, kind: "member.add", p: { actor: o.actor, group: o.group } };
  if (row.kind !== "expense.create" && row.kind !== "settlement.create") return null;
  const { currency, description, amount, paid, owed, orig_currency, orig_amount, from, to, third_party } = o;
  if (!str(currency) || !str(description) || !int(amount) || !int(paid) || !int(owed)) return null;
  if (!strOrNull(orig_currency) || !intOrNull(orig_amount) || !strOrNull(from) || !strOrNull(to) || !int(third_party)) return null;
  return {
    ...base,
    kind: row.kind,
    p: { actor: o.actor, group: o.group, currency, description, amount, paid, owed, orig_currency, orig_amount, from, to, third_party },
  };
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);

/** Names and descriptions are one line in a subject or a list. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** ₹4,400.00, or ₹4,400.00 (€50.00) when it was paid in another currency. */
export function amountText(p: Pick<ExpensePayload, "amount" | "currency" | "orig_currency" | "orig_amount">): string {
  const main = formatMoney(p.amount, p.currency);
  return p.orig_currency && p.orig_amount !== null ? `${main} (${formatMoney(p.orig_amount, p.orig_currency)})` : main;
}

/** One event from the recipient's side: the headline first, then the amounts. */
function parts(it: DigestItem): string[] {
  const actor = oneLine(it.p.actor);
  if (it.kind === "member.add") return [`${actor} added you to ${oneLine(it.p.group)}`];
  const p = it.p;
  if (it.kind === "settlement.create") {
    const money = amountText(p);
    const line = p.paid > 0 ? `you paid ${oneLine(p.to ?? "someone")} ${money}` : `${oneLine(p.from ?? "someone")} paid you ${money}`;
    return [p.third_party ? `${line} (recorded by ${actor})` : line];
  }
  const what = oneLine(p.description) ? `"${oneLine(p.description)}"` : "an expense";
  const out = [`${actor} added ${what}`, amountText(p)];
  if (p.paid > 0) out.push(`you paid ${formatMoney(p.paid, p.currency)}`);
  if (p.owed > 0) out.push(`your share ${formatMoney(p.owed, p.currency)}`);
  return out;
}

export const itemLine = (it: DigestItem) => parts(it).join(" · ");

/** Specific for one event, the group for several in one group, else a count. */
export function digestSubject(items: DigestItem[]): string {
  const first = items[0]!;
  if (items.length === 1) return `split: ${parts(first)[0]}${first.kind === "member.add" ? "" : ` in ${oneLine(first.p.group)}`}`;
  // The group's newest name, as in the body, in case it was renamed in this window.
  if (new Set(items.map((i) => i.group_id)).size === 1) return `split: ${items.length} updates in ${oneLine(items[items.length - 1]!.p.group)}`;
  return `split: ${items.length} new updates`;
}

const groupUrl = (groupId: string) => `${APP_URL}/g/${encodeURIComponent(groupId)}`;

export function renderDigest(to: { email: string }, items: DigestItem[], unsubscribeUrl: string): Email {
  const sorted = [...items].sort((a, b) => a.created_at - b.created_at);
  const byGroup = new Map<string, DigestItem[]>();
  for (const it of sorted) byGroup.set(it.group_id, [...(byGroup.get(it.group_id) ?? []), it]);

  const text: string[] = [];
  const html: string[] = [];
  let shown = 0;
  for (const [gid, list] of byGroup) {
    if (shown >= MAX_LINES) break;
    // The group's newest name.
    const name = oneLine(list[list.length - 1]!.p.group);
    const lines = list.slice(0, MAX_LINES - shown).map(itemLine);
    shown += lines.length;
    text.push(name, ...lines.map((l) => `  - ${l}`), `  ${groupUrl(gid)}`, "");
    html.push(
      `<h2 style="font-size:14px;margin:20px 0 6px;padding-bottom:4px;border-bottom:1px solid #d6d3c8"><a href="${escapeHtml(groupUrl(gid))}" style="color:#87560a">${escapeHtml(name)}</a></h2>`,
      `<ul style="margin:0;padding-left:18px">${lines.map((l) => `<li style="margin:4px 0">${escapeHtml(l)}</li>`).join("")}</ul>`,
    );
  }
  const more = sorted.length - shown;
  if (more > 0) {
    text.push(`and ${more} more: ${APP_URL}`, "");
    html.push(`<p>and ${more} more in <a href="${APP_URL}" style="color:#87560a">split</a></p>`);
  }
  const me = `${APP_URL}/me`;
  text.push("--", `email settings: ${me}`, `unsubscribe: ${unsubscribeUrl}`);
  html.push(
    `<p style="margin:28px 0 0;color:#5c5b55;font-size:12px">you get these because you're in a group on split. <a href="${me}" style="color:#5c5b55">email settings</a> · <a href="${escapeHtml(unsubscribeUrl)}" style="color:#5c5b55">unsubscribe</a></p>`,
  );
  return {
    to: to.email,
    subject: digestSubject(sorted),
    text: text.join("\n"),
    html: shell(html.join("")),
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

const shell = (body: string) =>
  `<!doctype html><html><body style="margin:0;padding:24px 16px;background:#f5f3ec;color:#1c1c1a;font:14px/22px ui-monospace,'SF Mono',Menlo,Consolas,monospace"><div style="max-width:560px;margin:0 auto"><p style="margin:0 0 8px;font-weight:700">split</p>${body}</div></body></html>`;

export function renderInvite(to: string, by: { name: string; email: string }): Email {
  const who = `${oneLine(by.name)} (${by.email})`;
  return {
    to,
    subject: `split: ${oneLine(by.name)} invited you`,
    text: `${who} invited you to split, a small app for splitting expenses with friends.\n\nsign in with google as ${to}: ${APP_URL}\n`,
    html: shell(
      `<p>${escapeHtml(who)} invited you to split, a small app for splitting expenses with friends.</p><p>sign in with google as ${escapeHtml(to)}: <a href="${APP_URL}" style="color:#87560a">${APP_URL.replace("https://", "")}</a></p>`,
    ),
  };
}

const enc = new TextEncoder();
const UNSUB_DOMAIN = "split-unsub-v1:";

/** An HMAC key for unsubscribe links only, derived from the app's secret. */
function unsubKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", enc.encode(UNSUB_DOMAIN + secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function signUnsubscribe(secret: string, userId: string): Promise<string> {
  if (!secret) throw new Error("no secret to sign unsubscribe links with");
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await unsubKey(secret, "sign"), enc.encode(userId))));
}

export async function verifyUnsubscribe(secret: string | undefined, userId: string, sig: string): Promise<boolean> {
  // 32 bytes of HMAC-SHA256 are always 43 base64url characters.
  if (!secret || !userId || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  return crypto.subtle.verify("HMAC", await unsubKey(secret, "verify"), fromB64url(sig), enc.encode(userId));
}

export async function unsubscribeUrl(secret: string, userId: string): Promise<string> {
  return `${APP_URL}/unsubscribe?u=${encodeURIComponent(userId)}&sig=${await signUnsubscribe(secret, userId)}`;
}

export function unsubscribePage(state: "invalid" | "confirm" | "done", userId = "", sig = ""): string {
  if (state === "invalid") {
    return htmlPage(
      "unsubscribe",
      `<h1>unsubscribe</h1><p>this unsubscribe link isn't valid. you can turn emails off on <a href="/me">your profile</a>.</p>`,
      { noindex: true },
    );
  }
  if (state === "done") {
    return htmlPage("unsubscribed", `<h1>unsubscribed</h1><p>you won't get emails from split any more. turn them back on any time on <a href="/me">your profile</a>.</p>`, { noindex: true });
  }
  return htmlPage(
    "unsubscribe",
    `<h1>unsubscribe</h1><p>stop emails from split about your groups and expenses?</p>
      <form method="post" action="/unsubscribe">
        <input type="hidden" name="u" value="${escapeHtml(userId)}" />
        <input type="hidden" name="sig" value="${escapeHtml(sig)}" />
        <button type="submit">turn off emails</button>
      </form>`,
    { noindex: true },
  );
}

const redact = (s: string, key: string) => (key ? s.split(key).join("[redacted]") : s).slice(0, 300);

async function sendEmail(
  key: string,
  email: Email,
  idempotencyKey: string,
  fetcher: typeof fetch,
): Promise<{ ok: true } | { ok: false; error: string; busy: boolean }> {
  try {
    const res = await fetcher(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ from: FROM, reply_to: REPLY_TO, to: [email.to], subject: email.subject, text: email.text, html: email.html, ...(email.headers ? { headers: email.headers } : {}) }),
    });
    const body = await res.text().catch(() => "");
    if (res.ok) return { ok: true };
    return { ok: false, error: redact(`resend ${res.status}: ${body.slice(0, 200)}`, key), busy: res.status === 429 };
  } catch (e) {
    return { ok: false, error: redact(`resend unreachable: ${String(e)}`, key), busy: false };
  }
}

export async function sendInvite(env: EmailEnv, to: string, by: { name: string; email: string }, now: number): Promise<boolean> {
  const key = env.RESEND_API_KEY;
  if (!key) return false;
  const r = await sendEmail(key, renderInvite(to, by), `invite/${await sha256hex(`${to}:${now}`)}`, fetch);
  if (!r.ok) console.warn(`email: invite not sent (${r.error})`);
  return r.ok;
}

export interface AccessRequestMail {
  id: string;
  email: string;
  name: string;
  google_sub: string;
  invited_by_name: string;
  created_at: number;
}

export interface Approved {
  email: string;
  name: string;
  google_sub: string;
}

const isDevAccount = (sub: string) => sub.startsWith("dev:");

export function renderAccessRequest(to: string, r: AccessRequestMail): Email {
  const who = `${oneLine(r.name)} (${r.email})`;
  const admin = `${APP_URL}/admin`;
  const line = `${who} requested access to split via ${oneLine(r.invited_by_name)}'s invite link.`;
  return {
    to,
    subject: `split: access request from ${oneLine(r.name)}`,
    text: `${line}\n\nreview request: ${admin}\n`,
    html: shell(`<p>${escapeHtml(line)}</p><p><a href="${admin}" style="color:#87560a">approve or reject</a></p>`),
  };
}

export function renderAccessApproved(to: string, name: string): Email {
  const greeting = oneLine(name) ? `hi ${oneLine(name)}, your request to join split has been approved.` : "your request to join split has been approved.";
  return {
    to,
    subject: "split: access approved",
    text: `${greeting}\n\nsign in with google as ${to}: ${APP_URL}\n`,
    html: shell(
      `<p>${escapeHtml(greeting)}</p><p>sign in with google as ${escapeHtml(to)}: <a href="${APP_URL}" style="color:#87560a">${APP_URL.replace("https://", "")}</a></p>`,
    ),
  };
}

export async function sendAccessRequest(env: EmailEnv, r: AccessRequestMail): Promise<void> {
  const key = env.RESEND_API_KEY;
  if (!key || isDevAccount(r.google_sub)) return;
  for (const admin of adminEmails(env)) {
    const res = await sendEmail(key, renderAccessRequest(admin, r), `access-request/${await sha256hex(`${r.id}:${r.created_at}:${admin}`)}`, fetch);
    if (!res.ok) console.warn(`email: access request not sent (${res.error})`);
  }
}

export async function sendAccessApproved(env: EmailEnv, a: Approved, now: number): Promise<void> {
  const key = env.RESEND_API_KEY;
  if (!key || isDevAccount(a.google_sub)) return;
  const r = await sendEmail(key, renderAccessApproved(a.email, a.name), `access-approved/${await sha256hex(`${a.email}:${now}`)}`, fetch);
  if (!r.ok) console.warn(`email: approval not sent (${r.error})`);
}

/** Sends up to `max` queued welcome emails for approved waitlist signups; stops cleanly on 429. */
export async function flushWaitlistEmails(env: EmailEnv, now: number, opts: { fetcher?: typeof fetch; max?: number } = {}): Promise<FlushResult> {
  const key = env.RESEND_API_KEY;
  const out: FlushResult = { sent: 0, failed: 0, deferred: 0 };
  if (!key) return out;
  const fetcher = opts.fetcher ?? fetch;
  const rows = await db.pendingWaitlistWelcomes(env.DB, opts.max ?? 20);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const r = await sendEmail(key, renderAccessApproved(row.email, row.name), `waitlist-approved/${await sha256hex(`${row.id}:${row.decided_at}`)}`, fetcher);
    if (r.ok) {
      await db.markWaitlistWelcomeSent(env.DB, row.id, now);
      out.sent++;
    } else if (r.busy) {
      console.warn("email: resend rate limit on waitlist welcomes, rest wait for next run");
      out.deferred = rows.length - i;
      break;
    } else {
      console.warn(`email: waitlist welcome not sent (${r.error})`);
      await db.markWaitlistWelcomeFailed(env.DB, row.id);
      out.failed++;
    }
  }
  return out;
}

interface FlushResult {
  sent: number;
  failed: number;
  /** People put off to the next run by Resend's rate limit, attempts unchanged. */
  deferred: number;
}

/** The cron job: one digest per person with anything queued. */
export async function flushEmailQueue(env: EmailEnv, now: number, opts: { fetcher?: typeof fetch } = {}): Promise<FlushResult> {
  const key = env.RESEND_API_KEY;
  const secret = env.GOOGLE_CLIENT_SECRET;
  const out: FlushResult = { sent: 0, failed: 0, deferred: 0 };
  // No key: nothing is sent and the queue is left as it is. No secret: no unsubscribe link, so no email.
  if (!key || !secret) return out;
  const fetcher = opts.fetcher ?? fetch;
  const rows = await db.claimEmails(env.DB, adminEmails(env), now, { maxAttempts: MAX_ATTEMPTS, claimMs: CLAIM_MS, keepMs: KEEP_MS, maxUsers: USERS_PER_RUN });
  if (!rows.length) return out;

  const byUser = new Map<string, db.QueuedEmail[]>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  const people = new Map((await db.emailRecipients(env.DB, [...byUser.keys()])).map((u) => [u.id, u]));

  const queue = [...byUser];
  for (let i = 0; i < queue.length; i++) {
    const [userId, list] = queue[i]!;
    const ids = list.map((r) => r.id).sort();
    const person = people.get(userId);
    const items = list.map(parseItem).filter((x) => x !== null);
    if (!person || !items.length) {
      await db.dropEmails(env.DB, ids);
      continue;
    }
    const email = renderDigest(person, items, await unsubscribeUrl(secret, userId));
    const r = await sendEmail(key, email, `digest/${await sha256hex(ids.join(","))}`, fetcher);
    if (r.ok) {
      await db.markEmailsSent(env.DB, ids, now);
      out.sent++;
    } else if (r.busy) {
      // Not this email's fault: everyone left waits for the next run, as if never claimed.
      console.warn("email: resend rate limit, the rest wait for the next run");
      const rest = queue.slice(i);
      await db.releaseEmails(env.DB, rest.flatMap(([, l]) => l.map((x) => x.id)));
      out.deferred = rest.length;
      break;
    } else {
      console.warn(`email: digest not sent (${r.error})`);
      await db.markEmailsFailed(env.DB, ids, r.error);
      out.failed++;
    }
  }
  return out;
}
