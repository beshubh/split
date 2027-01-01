/**
 * The only module that talks to D1. Every query lives here.
 *
 * Writes follow one pattern, run as a single DB.batch (the batch is the transaction):
 *   1. INSERT INTO mutations with a guard subquery. NULL guard -> NOT NULL failure -> whole batch rolls back.
 *      A repeated mutation id fails the primary key, which also rolls back.
 *   2. Bump groups.version.
 *   3. Write rows stamped with the new group version.
 *   4. Activity.
 *   5. Email notifications for the people it concerns (email_queue), so a rejected or replayed
 *      mutation never queues one.
 *
 * Balances (members.balance) are stored. Shares change only through shareStmts, which moves the
 * balances in the same batch and aborts it unless the group still adds up to zero.
 */
import type { AccessRequest, AccessRequestStatus, Activity, AllowedEmail, AppUser, Expense, ExpenseKind, ExpenseWrite, Group, InvitePreview, Me, MePatch, Member, OAuthGrant, OAuthScope, Share, WaitlistEntry } from "../shared/api";
import { ACTIVITY_PAGE, FRIEND_SCAN, LEDGER_HEAD, LEDGER_PAGE, LIMITS, SYNC_DIFF_MAX, SYNC_GROUPS_PER_RESPONSE, SYNC_PAGE } from "../shared/constants";
import { uuidv7 } from "../shared/id";
import type { LedgerKey } from "../shared/replica";

type DB = D1Database;
type Stmt = D1PreparedStatement;

/** The batch was aborted because the group's balances wouldn't add up to zero (see shareStmts). */
const unbalanced = (e: unknown) => /constraint failed: mutations\.balanced/i.test(String(e));

/** Runs a guarded write batch. Returns null when a constraint (guard, duplicate id) rejected it. */
async function guarded(db: DB, stmts: Stmt[]): Promise<D1Result[] | null> {
  try {
    return await db.batch(stmts);
  } catch (e) {
    if (/constraint failed/i.test(String(e)) && !unbalanced(e)) return null;
    throw e;
  }
}

const mutationStmt = (db: DB, id: string, userId: string, guardSql: string, guardArgs: unknown[], now: number) =>
  db
    .prepare(`INSERT INTO mutations (id, user_id, guard, created_at) VALUES (?1, ?2, (${guardSql}), ?3)`)
    .bind(id, userId, now, ...guardArgs);

/** The only statement that changes members.balance: adds `v` to member `id` for each row `deltas` selects. */
const addBalancesStmt = (db: DB, deltas: string, args: unknown[]) =>
  db.prepare(`UPDATE members SET balance = balance + d.v FROM (${deltas}) d WHERE members.id = d.id`).bind(...args);

const EXPENSE_EFFECT = (sign: 1 | -1) => `SELECT member_id AS id, ${sign} * (paid - owed) AS v FROM expense_shares WHERE expense_id = ?1`;

/**
 * The only way an expense's shares change, so balances can't be left behind: takes the old shares
 * off the balances, replaces them, adds the new ones, then aborts the whole batch (NULL into a NOT
 * NULL column, like the guard) unless the group still adds up to zero.
 *   create: was "new". update: was "live". delete: shares null (the rows stay, readers skip them).
 */
function shareStmts(db: DB, a: { mutationId: string; groupId: string; expenseId: string; was: "new" | "live"; shares: Share[] | null }): Stmt[] {
  const stmts: Stmt[] = [];
  if (a.was === "live") stmts.push(addBalancesStmt(db, EXPENSE_EFFECT(-1), [a.expenseId]));
  if (a.shares) {
    if (a.was === "live") stmts.push(db.prepare(`DELETE FROM expense_shares WHERE expense_id = ?1`).bind(a.expenseId));
    stmts.push(
      db
        .prepare(
          `INSERT INTO expense_shares (expense_id, member_id, group_id, paid, owed)
           SELECT ?1, value ->> 'member_id', ?2, value ->> 'paid', value ->> 'owed' FROM json_each(?3)`,
        )
        .bind(a.expenseId, a.groupId, JSON.stringify(a.shares)),
      addBalancesStmt(db, EXPENSE_EFFECT(1), [a.expenseId]),
    );
  }
  stmts.push(
    db
      .prepare(`UPDATE mutations SET balanced = (SELECT CASE WHEN SUM(balance) = 0 THEN 1 END FROM members WHERE group_id = ?2) WHERE id = ?1`)
      .bind(a.mutationId, a.groupId),
  );
  return stmts;
}

/**
 * Runs an expense write. If it would leave the group unbalanced, nothing is saved: the group's
 * balances are recomputed from its history and the write tried once more, under the same check.
 * Still unbalanced means the write itself is wrong, and it throws.
 */
async function guardedExpense(db: DB, groupId: string, stmts: Stmt[], now: number): Promise<D1Result[] | null> {
  try {
    return await guarded(db, stmts);
  } catch (e) {
    if (!unbalanced(e)) throw e;
    console.error("balances: write refused, the group doesn't add up to zero; recomputing", { groupId });
    await checkGroup(db, groupId, now);
    return guarded(db, stmts);
  }
}

/**
 * Compares one group's stored balances with its full history and corrects them. One pass over that
 * group only. The correction applies only if the group hasn't changed since it was read (`done` is
 * false then: try again), and raises the version so devices pick it up, except on the first fill.
 */
async function checkGroup(db: DB, groupId: string, now: number): Promise<{ done: boolean; drifted: number; rows: number }> {
  const [g, ms, sums] = await db.batch([
    db.prepare(`SELECT version, balance_version FROM groups WHERE id = ?1`).bind(groupId),
    db.prepare(`SELECT id, balance FROM members WHERE group_id = ?1`).bind(groupId),
    db
      .prepare(
        `SELECT s.member_id AS id, SUM(s.paid - s.owed) AS v FROM expenses e JOIN expense_shares s ON s.expense_id = e.id
          WHERE e.group_id = ?1 AND e.deleted_at IS NULL GROUP BY s.member_id`,
      )
      .bind(groupId),
  ]);
  const group = g!.results[0] as { version: number; balance_version: number | null } | undefined;
  const rows = [g, ms, sums].reduce((n, r) => n + (r!.meta.rows_read ?? 0), 0);
  if (!group) return { done: true, drifted: 0, rows };
  const actual = new Map((sums!.results as { id: string; v: number }[]).map((r) => [r.id, r.v]));
  const off = (ms!.results as { id: string; balance: number }[])
    .map((m) => ({ id: m.id, v: (actual.get(m.id) ?? 0) - m.balance }))
    .filter((d) => d.v !== 0);
  const total = [...actual.values()].reduce((a, b) => a + b, 0);
  if (total !== 0) console.error("balances: a group's own history doesn't add up to zero", { groupId, total });
  const drifted = group.balance_version === null ? 0 : off.length;
  const stmts: Stmt[] = [];
  if (off.length) {
    stmts.push(
      addBalancesStmt(db, `SELECT value ->> 'id' AS id, value ->> 'v' AS v FROM json_each(?1) WHERE (SELECT version FROM groups WHERE id = ?2) = ?3`, [
        JSON.stringify(off),
        groupId,
        group.version,
      ]),
    );
  }
  stmts.push(
    db
      .prepare(`UPDATE groups SET version = version + ?3, balance_version = version + ?3, balances_checked_at = ?4 WHERE id = ?1 AND version = ?2`)
      .bind(groupId, group.version, drifted ? 1 : 0, now),
  );
  const res = await db.batch(stmts);
  const done = res[res.length - 1]!.meta.changes > 0;
  if (done && drifted) console.error("balances: drift corrected", { groupId, members: drifted });
  return { done, drifted: done ? drifted : 0, rows };
}

/** Fills groups that never had stored balances. Readers call this before trusting members.balance. */
export async function fillGroups(db: DB, groupIds: string[], now: number) {
  for (const id of groupIds) {
    for (let attempt = 0; !(await checkGroup(db, id, now)).done; attempt++) {
      if (attempt === 4) throw new Error(`balances: group ${id} kept changing while it was being filled`);
    }
  }
}

export const unfilled = (rows: { id: string; balance_version: number | null }[]) => rows.filter((g) => g.balance_version === null).map((g) => g.id);

/**
 * One bounded run of upkeep: fills groups not filled yet, then (`recheck`) compares groups that
 * changed since their last check, the longest unchecked first and each at most once per `everyMs`.
 * Goes group by group and stops after `maxGroups` or `maxRows` rows read; the rest wait for the next run.
 */
export async function checkBalances(db: DB, now: number, o: { maxGroups: number; maxRows: number; recheck: boolean; everyMs: number }) {
  const fresh = await db.prepare(`SELECT id FROM groups WHERE balance_version IS NULL LIMIT ?1`).bind(o.maxGroups).run<{ id: string }>();
  const ids = fresh.results.map((g) => g.id);
  if (o.recheck && ids.length < o.maxGroups) {
    const stale = await db
      .prepare(
        `SELECT id FROM groups WHERE balance_version < version AND (balances_checked_at IS NULL OR balances_checked_at <= ?1)
          ORDER BY balances_checked_at LIMIT ?2`,
      )
      .bind(now - o.everyMs, o.maxGroups - ids.length)
      .run<{ id: string }>();
    ids.push(...stale.results.map((g) => g.id));
  }
  const out = { groups: 0, drifted: 0, rows: 0 };
  for (const id of ids) {
    if (out.rows >= o.maxRows) break;
    const r = await checkGroup(db, id, now);
    out.rows += r.rows;
    out.drifted += r.drifted;
    if (r.done) out.groups++;
  }
  return out;
}

const bumpStmt = (db: DB, groupId: string) => db.prepare(`UPDATE groups SET version = version + 1 WHERE id = ?1`).bind(groupId);

const activityStmt = (db: DB, id: string, groupId: string, memberId: string, action: string, detail: unknown, now: number) =>
  db
    .prepare(`INSERT INTO activity (id, group_id, member_id, action, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(id, groupId, memberId, action, JSON.stringify(detail), now);

/** Who sent this mutation id before, if anyone. */
export async function mutationOwner(db: DB, id: string): Promise<string | null> {
  return db.prepare(`SELECT user_id FROM mutations WHERE id = ?1`).bind(id).first<string>("user_id");
}

interface MeRow extends Omit<Me, "email_notifications" | "is_admin"> {
  email_notifications: number;
}

const ME_COLS = `u.id, u.email, u.name, u.upi_id, u.email_notifications`;
const toMe = (r: MeRow): Me => ({ id: r.id, email: r.email, name: r.name, upi_id: r.upi_id, email_notifications: Boolean(r.email_notifications) });

export async function userBySession(db: DB, tokenHash: string, now: number): Promise<Me | null> {
  const r = await db
    .prepare(
      `SELECT ${ME_COLS}
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?1 AND s.expires_at > ?2`,
    )
    .bind(tokenHash, now)
    .first<MeRow>();
  return r && toMe(r);
}

/** Finds or creates the user for a Google account. Keeps email fresh; keeps a name they chose. */
export async function upsertUser(db: DB, u: { id: string; sub: string; email: string; name: string }, now: number): Promise<string> {
  const row = await db
    .prepare(
      `INSERT INTO users (id, google_sub, email, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email
       RETURNING id`,
    )
    .bind(u.id, u.sub, u.email, u.name, now)
    .first<string>("id");
  return row!;
}

export async function createSession(db: DB, tokenHash: string, userId: string, now: number, expires: number) {
  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND expires_at <= ?2`).bind(userId, now),
    db.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(tokenHash, userId, now, expires),
  ]);
}

export async function deleteSession(db: DB, tokenHash: string) {
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?1`).bind(tokenHash).run();
}

export async function isAllowedEmail(db: DB, email: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS x FROM allowed_emails WHERE email = ?1`).bind(email).first()) !== null;
}

export async function allowedEmails(db: DB): Promise<AllowedEmail[]> {
  const { results } = await db.prepare(`SELECT email, added_by, created_at FROM allowed_emails ORDER BY email`).all<AllowedEmail>();
  return results;
}

/**
 * Takes the email off the list and signs that person out everywhere, in one transaction: sessions,
 * and every app they connected (OAuth codes not yet exchanged, access and refresh tokens).
 */
export async function disallowEmail(db: DB, email: string) {
  const theirs = `user_id IN (SELECT id FROM users WHERE lower(trim(email)) = ?1)`;
  await db.batch([
    db.prepare(`DELETE FROM allowed_emails WHERE email = ?1`).bind(email),
    db.prepare(`DELETE FROM sessions WHERE ${theirs}`).bind(email),
    db.prepare(`DELETE FROM oauth_codes WHERE ${theirs}`).bind(email),
    db.prepare(`DELETE FROM oauth_tokens WHERE ${theirs}`).bind(email),
    db.prepare(`DELETE FROM access_links WHERE created_by IN (SELECT id FROM users WHERE lower(trim(email)) = ?1)`).bind(email),
    db.prepare(`UPDATE access_requests SET poll_token_hash = NULL, poll_expires_at = NULL WHERE email = ?1`).bind(email),
  ]);
}

export async function pruneAccessLinks(db: DB, expiredBefore: number) {
  await db.prepare(`DELETE FROM access_links WHERE expires_at <= ?1`).bind(expiredBefore).run();
}

export type LinkCreated = { kind: "created" } | { kind: "cap_reached" };

export async function createAccessLink(
  db: DB,
  l: { id: string; tokenHash: string; userId: string; expiresAt: number },
  now: number,
  cap: number,
): Promise<LinkCreated> {
  const r = await db
    .prepare(
      `INSERT INTO access_links (id, token_hash, created_by, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE (SELECT count(*) FROM access_links WHERE created_by = ?3 AND expires_at > ?4) < ?6`,
    )
    .bind(l.id, l.tokenHash, l.userId, now, l.expiresAt, cap)
    .run();
  return r.meta.changes > 0 ? { kind: "created" } : { kind: "cap_reached" };
}

export interface AccessLinkRow {
  created_by: string;
  invited_by: string;
  expires_at: number;
}

export async function accessLink(db: DB, tokenHash: string): Promise<AccessLinkRow | null> {
  return db
    .prepare(`SELECT l.created_by, u.name AS invited_by, l.expires_at FROM access_links l JOIN users u ON u.id = l.created_by WHERE l.token_hash = ?1`)
    .bind(tokenHash)
    .first<AccessLinkRow>();
}

export interface NewAccessRequest {
  id: string;
  email: string;
  sub: string;
  name: string;
  invitedBy: string;
  invitedByName: string;
  pollHash: string;
  pollExpires: number;
}

export type RequestOutcome =
  | { kind: "newly_pending"; id: string; created_at: number }
  | { kind: "already_pending"; id: string; created_at: number }
  | { kind: "decided_meanwhile" };

export async function requestAccess(db: DB, r: NewAccessRequest, now: number): Promise<RequestOutcome> {
  const ins = await db
    .prepare(
      `INSERT INTO access_requests (id, email, google_sub, name, invited_by, invited_by_name, status, poll_token_hash, poll_expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?8, ?9)
       ON CONFLICT (email) DO UPDATE SET
         google_sub = excluded.google_sub, name = excluded.name, invited_by = excluded.invited_by,
         invited_by_name = excluded.invited_by_name, status = 'pending', poll_token_hash = excluded.poll_token_hash,
         poll_expires_at = excluded.poll_expires_at, created_at = excluded.created_at, decided_at = NULL, decided_by = NULL
       WHERE access_requests.status <> 'pending'
       RETURNING id, created_at`,
    )
    .bind(r.id, r.email, r.sub, r.name, r.invitedBy, r.invitedByName, r.pollHash, r.pollExpires, now)
    .first<{ id: string; created_at: number }>();
  if (ins) return { kind: "newly_pending", ...ins };
  const cur = await db
    .prepare(
      `UPDATE access_requests SET poll_token_hash = ?2, poll_expires_at = ?3, google_sub = ?4
        WHERE email = ?1 AND status = 'pending' RETURNING id, created_at`,
    )
    .bind(r.email, r.pollHash, r.pollExpires, r.sub)
    .first<{ id: string; created_at: number }>();
  return cur ? { kind: "already_pending", ...cur } : { kind: "decided_meanwhile" };
}

export async function refreshPendingRequest(db: DB, email: string, sub: string, pollHash: string, pollExpires: number): Promise<boolean> {
  const r = await db
    .prepare(`UPDATE access_requests SET poll_token_hash = ?2, poll_expires_at = ?3, google_sub = ?4 WHERE email = ?1 AND status = 'pending'`)
    .bind(email, pollHash, pollExpires, sub)
    .run();
  return r.meta.changes > 0;
}

export interface PolledRequest {
  email: string;
  google_sub: string;
  name: string;
  invited_by_name: string;
  status: AccessRequestStatus;
}

export async function requestByPoll(db: DB, pollHash: string, now: number): Promise<PolledRequest | null> {
  return db
    .prepare(`SELECT email, google_sub, name, invited_by_name, status FROM access_requests WHERE poll_token_hash = ?1 AND poll_expires_at > ?2`)
    .bind(pollHash, now)
    .first<PolledRequest>();
}

export async function consumeApproved(db: DB, pollHash: string, now: number): Promise<PolledRequest | null> {
  return db
    .prepare(
      `UPDATE access_requests SET poll_token_hash = NULL, poll_expires_at = NULL
        WHERE poll_token_hash = ?1 AND poll_expires_at > ?2 AND status = 'approved'
        RETURNING email, google_sub, name, invited_by_name, status`,
    )
    .bind(pollHash, now)
    .first<PolledRequest>();
}

export async function pendingRequests(db: DB): Promise<AccessRequest[]> {
  const { results } = await db
    .prepare(`SELECT id, email, name, invited_by_name, created_at FROM access_requests WHERE status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 200`)
    .all<AccessRequest>();
  return results;
}

export interface DecidedRequest {
  email: string;
  name: string;
  google_sub: string;
}

export type Decision = { kind: "decided"; request: DecidedRequest } | { kind: "already_decided" } | { kind: "missing" };

async function decision(db: DB, id: string, row: DecidedRequest | null | undefined): Promise<Decision> {
  if (row) return { kind: "decided", request: row };
  const exists = (await db.prepare(`SELECT 1 AS x FROM access_requests WHERE id = ?1`).bind(id).first()) !== null;
  return exists ? { kind: "already_decided" } : { kind: "missing" };
}

export async function approveRequest(db: DB, id: string, by: string, now: number): Promise<Decision> {
  const [, decided] = await db.batch<DecidedRequest>([
    db
      .prepare(
        `INSERT INTO allowed_emails (email, added_by, created_at)
         SELECT email, ?2, ?3 FROM access_requests WHERE id = ?1 AND status = 'pending'
         ON CONFLICT (email) DO NOTHING`,
      )
      .bind(id, by, now),
    db
      .prepare(
        `UPDATE access_requests SET status = 'approved', decided_at = ?3, decided_by = ?2
          WHERE id = ?1 AND status = 'pending' RETURNING email, name, google_sub`,
      )
      .bind(id, by, now),
  ]);
  return decision(db, id, decided?.results[0]);
}

export async function rejectRequest(db: DB, id: string, by: string, now: number): Promise<Decision> {
  const row = await db
    .prepare(
      `UPDATE access_requests SET status = 'rejected', decided_at = ?3, decided_by = ?2
        WHERE id = ?1 AND status = 'pending' RETURNING email, name, google_sub`,
    )
    .bind(id, by, now)
    .first<DecidedRequest>();
  return decision(db, id, row);
}

export async function allowAndApprove(db: DB, email: string, by: string, now: number): Promise<{ added: boolean; approved: DecidedRequest | null }> {
  const [ins, upd] = await db.batch<DecidedRequest>([
    db.prepare(`INSERT INTO allowed_emails (email, added_by, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING`).bind(email, by, now),
    db
      .prepare(
        `UPDATE access_requests SET status = 'approved', decided_at = ?3, decided_by = ?2
          WHERE email = ?1 AND status = 'pending' RETURNING email, name, google_sub`,
      )
      .bind(email, by, now),
    db
      .prepare(
        `UPDATE waitlist SET status = 'approved', decided_at = ?3, decided_by = ?2, welcome_sent_at = ?3
          WHERE email = ?1 AND status = 'pending'`,
      )
      .bind(email, by, now),
  ]);
  return { added: (ins?.meta.changes ?? 0) > 0, approved: upd?.results[0] ?? null };
}

/** Public waitlist signup. Idempotent: already-allowed, approved, or rejected emails are left alone. */
export async function joinWaitlist(db: DB, a: { id: string; email: string; name: string; now: number }): Promise<void> {
  if (await isAllowedEmail(db, a.email)) return;
  await db
    .prepare(
      `INSERT INTO waitlist (id, email, name, status, created_at)
       VALUES (?1, ?2, ?3, 'pending', ?4)
       ON CONFLICT (email) DO UPDATE SET
         name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE waitlist.name END
       WHERE waitlist.status = 'pending'`,
    )
    .bind(a.id, a.email, a.name, a.now)
    .run();
}

export interface WaitlistCursor {
  created_at: number;
  id: string;
}

export function parseWaitlistCursor(raw: string): WaitlistCursor | null {
  const m = /^(\d+)_([0-9a-f-]{36})$/.exec(raw);
  return m ? { created_at: Number(m[1]), id: m[2]! } : null;
}

/** Pending waitlist entries oldest first (FIFO), paginated, with the total pending count. */
export async function pendingWaitlist(
  db: DB,
  after: WaitlistCursor | null,
  limit = 50,
): Promise<{ entries: WaitlistEntry[]; total: number; next: string | null }> {
  const cap = Math.max(1, Math.min(limit, 100));
  const [cnt, list] = await db.batch([
    db.prepare(`SELECT count(*) AS n FROM waitlist WHERE status = 'pending'`),
    after
      ? db
          .prepare(
            `SELECT id, email, name, created_at FROM waitlist
              WHERE status = 'pending' AND (created_at, id) > (?1, ?2)
              ORDER BY created_at ASC, id ASC LIMIT ?3`,
          )
          .bind(after.created_at, after.id, cap + 1)
      : db
          .prepare(
            `SELECT id, email, name, created_at FROM waitlist
              WHERE status = 'pending'
              ORDER BY created_at ASC, id ASC LIMIT ?1`,
          )
          .bind(cap + 1),
  ]);
  const total = ((cnt?.results[0] as { n: number } | undefined)?.n ?? 0) as number;
  const rows = (list?.results ?? []) as WaitlistEntry[];
  const hasMore = rows.length > cap;
  const entries = hasMore ? rows.slice(0, cap) : rows;
  const last = entries[entries.length - 1];
  return { entries, total, next: hasMore && last ? `${last.created_at}_${last.id}` : null };
}

/**
 * Batch approve or reject pending waitlist entries in one atomic D1 batch.
 * Either `count` (oldest N pending, FIFO) or explicit `ids` (up to 500 per call).
 */
export async function decideWaitlist(
  db: DB,
  a: { action: "approve" | "reject"; count?: number; ids?: string[]; by: string; now: number },
): Promise<number> {
  const status = a.action === "approve" ? "approved" : "rejected";
  const stmts: Stmt[] = [];
  if (a.ids) {
    const idsJson = JSON.stringify(a.ids);
    if (a.action === "approve") {
      stmts.push(
        db
          .prepare(
            `INSERT INTO allowed_emails (email, added_by, created_at)
             SELECT email, ?2, ?3 FROM waitlist
              WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?1))
             ON CONFLICT (email) DO NOTHING`,
          )
          .bind(idsJson, a.by, a.now),
        db
          .prepare(
            `UPDATE access_requests SET status = 'approved', decided_at = ?3, decided_by = ?2
              WHERE status = 'pending' AND email IN (
                SELECT email FROM waitlist WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?1))
              )`,
          )
          .bind(idsJson, a.by, a.now),
      );
    }
    stmts.push(
      db
        .prepare(
          `UPDATE waitlist SET status = ?4, decided_at = ?3, decided_by = ?2
            WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?1))`,
        )
        .bind(idsJson, a.by, a.now, status),
    );
  } else {
    const n = Math.max(1, Math.min(a.count ?? 1, 500));
    if (a.action === "approve") {
      stmts.push(
        db
          .prepare(
            `INSERT INTO allowed_emails (email, added_by, created_at)
             SELECT email, ?2, ?3 FROM waitlist
              WHERE status = 'pending'
              ORDER BY created_at ASC, id ASC LIMIT ?1
             ON CONFLICT (email) DO NOTHING`,
          )
          .bind(n, a.by, a.now),
        db
          .prepare(
            `UPDATE access_requests SET status = 'approved', decided_at = ?3, decided_by = ?2
              WHERE status = 'pending' AND email IN (
                SELECT email FROM waitlist WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?1
              )`,
          )
          .bind(n, a.by, a.now),
      );
    }
    stmts.push(
      db
        .prepare(
          `UPDATE waitlist SET status = ?4, decided_at = ?3, decided_by = ?2
            WHERE id IN (
              SELECT id FROM waitlist WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?1
            )`,
        )
        .bind(n, a.by, a.now, status),
    );
  }
  const res = await db.batch(stmts);
  return res[res.length - 1]?.meta.changes ?? 0;
}

export interface PendingWelcome {
  id: string;
  email: string;
  name: string;
  decided_at: number;
}

export async function pendingWaitlistWelcomes(db: DB, max = 20): Promise<PendingWelcome[]> {
  const { results } = await db
    .prepare(
      `SELECT id, email, name, decided_at FROM waitlist
        WHERE status = 'approved' AND welcome_sent_at IS NULL AND welcome_attempts < 5
        ORDER BY decided_at ASC, id ASC LIMIT ?1`,
    )
    .bind(max)
    .all<PendingWelcome>();
  return results;
}

export async function markWaitlistWelcomeSent(db: DB, id: string, now: number): Promise<void> {
  await db.prepare(`UPDATE waitlist SET welcome_sent_at = ?2 WHERE id = ?1`).bind(id, now).run();
}

export async function markWaitlistWelcomeFailed(db: DB, id: string): Promise<void> {
  await db.prepare(`UPDATE waitlist SET welcome_attempts = welcome_attempts + 1 WHERE id = ?1`).bind(id).run();
}

/**
 * True for a user who may sign in right now (users u): an admin (JSON array param), on the
 * allowlist, or (only while the localhost dev login is on) an account that dev login made.
 * The SQL twin of mayEnter, for queries that check it along the way.
 */
const MAY_ENTER = (admins: string, devOpen: string) =>
  `(lower(trim(u.email)) IN (SELECT value FROM json_each(${admins}))
    OR lower(trim(u.email)) IN (SELECT email FROM allowed_emails)
    OR (${devOpen} = 1 AND u.google_sub LIKE 'dev:%'))`;

/**
 * People who can sign in right now: admins, the allowlist, and (only while the localhost dev
 * login is on) accounts that dev login made. Someone taken off the allowlist drops out.
 * Newest first, capped. Filter by `id` (one person) or `q` (name/email substring, case-insensitive).
 */
export async function appUsers(
  db: DB,
  admins: string[],
  devOpen: boolean,
  opts: { id?: string; q?: string; limit?: number } = {},
): Promise<AppUser[]> {
  const q = opts.q?.trim().toLowerCase();
  const pattern = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const { results } = await db
    .prepare(
      `SELECT u.id, u.name, u.email FROM users u
        WHERE ${MAY_ENTER("?1", "?2")}
          AND (?3 IS NULL OR u.id = ?3)
          AND (?4 IS NULL OR lower(u.name) LIKE ?4 ESCAPE '\\' OR lower(u.email) LIKE ?4 ESCAPE '\\')
        ORDER BY u.created_at DESC LIMIT ?5`,
    )
    .bind(JSON.stringify(admins), devOpen ? 1 : 0, opts.id ?? null, pattern, limit)
    .run<AppUser>();
  return results;
}

/**
 * Updates the profile. A new name or UPI id bumps every group they're in, so other members see it
 * on next sync; the email preference is theirs alone. Turning emails off drops what's queued.
 */
export async function updateMe(db: DB, userId: string, patch: MePatch): Promise<Me> {
  const stmts: Stmt[] = [];
  if (patch.name !== undefined) {
    stmts.push(db.prepare(`UPDATE users SET name = ?2 WHERE id = ?1`).bind(userId, patch.name));
    stmts.push(
      db
        .prepare(`UPDATE members SET name = ?2 WHERE user_id = ?1 AND removed_at IS NULL`)
        .bind(userId, patch.name.slice(0, LIMITS.memberName).trim()),
    );
  }
  if (patch.upi_id !== undefined) stmts.push(db.prepare(`UPDATE users SET upi_id = ?2 WHERE id = ?1`).bind(userId, patch.upi_id));
  if (patch.email_notifications !== undefined) {
    stmts.push(db.prepare(`UPDATE users SET email_notifications = ?2 WHERE id = ?1`).bind(userId, patch.email_notifications ? 1 : 0));
    if (!patch.email_notifications) stmts.push(clearQueuedStmt(db, userId));
  }
  if (patch.name !== undefined || patch.upi_id !== undefined) {
    stmts.push(
      db
        .prepare(`UPDATE groups SET version = version + 1 WHERE id IN (SELECT group_id FROM members WHERE user_id = ?1 AND removed_at IS NULL)`)
        .bind(userId),
    );
  }
  stmts.push(db.prepare(`SELECT ${ME_COLS} FROM users u WHERE u.id = ?1`).bind(userId));
  const res = await db.batch<MeRow>(stmts);
  return toMe(res[res.length - 1]!.results[0]!);
}

const GROUP_COLS = `g.id, g.name, g.currency, g.invite_code, g.version, g.created_by, g.created_at, g.archived_at, m.id AS my_member_id`;

/** The group as the caller sees it, or null if they aren't an active member. */
export async function groupForUser(db: DB, groupId: string, userId: string): Promise<Group | null> {
  return db
    .prepare(
      `SELECT ${GROUP_COLS} FROM groups g JOIN members m ON m.group_id = g.id
        WHERE g.id = ?1 AND m.user_id = ?2 AND m.removed_at IS NULL`,
    )
    .bind(groupId, userId)
    .first<Group>();
}

async function myGroups(db: DB, userId: string): Promise<Group[]> {
  const { results } = await db
    .prepare(`SELECT ${GROUP_COLS} FROM members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = ?1 AND m.removed_at IS NULL`)
    .bind(userId)
    .run<Group>();
  return results;
}

const IS_MEMBER = `SELECT 1 FROM members WHERE group_id = ?4 AND user_id = ?2 AND removed_at IS NULL`;

export async function createGroup(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; memberId: string; name: string; currency: string; memberName: string; inviteCode: string; activityId: string },
  now: number,
): Promise<boolean> {
  const res = await guarded(db, [
    mutationStmt(db, a.mutationId, a.userId, `SELECT 1 FROM users WHERE id = ?2`, [], now),
    db
      .prepare(`INSERT INTO groups (id, name, currency, invite_code, version, created_by, created_at, balance_version) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, 1)`)
      .bind(a.groupId, a.name, a.currency, a.inviteCode, a.userId, now),
    db
      .prepare(`INSERT INTO members (id, group_id, user_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(a.memberId, a.groupId, a.userId, a.memberName, now),
    activityStmt(db, a.activityId, a.groupId, a.memberId, "group.create", { name: a.name }, now),
  ]);
  return res !== null;
}

export async function updateGroup(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; memberId: string; name?: string; archived?: boolean; activityId: string },
  now: number,
): Promise<boolean> {
  const stmts: Stmt[] = [mutationStmt(db, a.mutationId, a.userId, IS_MEMBER, [a.groupId], now), bumpStmt(db, a.groupId)];
  if (a.name !== undefined) stmts.push(db.prepare(`UPDATE groups SET name = ?2 WHERE id = ?1`).bind(a.groupId, a.name));
  if (a.archived !== undefined)
    stmts.push(db.prepare(`UPDATE groups SET archived_at = ?2 WHERE id = ?1`).bind(a.groupId, a.archived ? now : null));
  stmts.push(activityStmt(db, a.activityId, a.groupId, a.memberId, "group.update", { name: a.name, archived: a.archived }, now));
  return (await guarded(db, stmts)) !== null;
}

export async function rotateInvite(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; memberId: string; code: string; activityId: string },
  now: number,
): Promise<boolean> {
  return (
    (await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, IS_MEMBER, [a.groupId], now),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE groups SET invite_code = ?2 WHERE id = ?1`).bind(a.groupId, a.code),
      activityStmt(db, a.activityId, a.groupId, a.memberId, "invite.rotate", {}, now),
    ])) !== null
  );
}

export async function addMember(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; byMemberId: string; memberId: string; name: string; activityId: string },
  now: number,
): Promise<boolean> {
  const guard = `${IS_MEMBER} AND (SELECT count(*) FROM members WHERE group_id = ?4 AND removed_at IS NULL) < ${LIMITS.maxMembers}`;
  return (
    (await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, guard, [a.groupId], now),
      bumpStmt(db, a.groupId),
      db.prepare(`INSERT INTO members (id, group_id, name, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(a.memberId, a.groupId, a.name, now),
      activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.add", { member_id: a.memberId, name: a.name }, now),
    ])) !== null
  );
}

/**
 * Adds a person who's on the app straight to the group, linked to their account.
 * If they were in the group before and left, their old member row comes back (their history
 * stays attached, and the one-row-per-person rule holds). Already in: their row, unchanged.
 * Returns the member id they hold and whether this call changed anything; null if refused.
 */
export async function addAppUser(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; byMemberId: string; memberId: string; targetUserId: string; name: string; activityId: string },
  now: number,
): Promise<{ id: string; changed: boolean } | null> {
  const existing = await memberByUser(db, a.targetUserId, a.groupId);
  if (existing && existing.removed_at === null) return { id: existing.id, changed: false };
  const room = `(SELECT count(*) FROM members WHERE group_id = ?4 AND removed_at IS NULL) < ${LIMITS.maxMembers}`;
  const id = existing?.id ?? a.memberId;
  // Nobody is emailed about adding themselves (they can't: they'd already be in).
  const email = a.targetUserId === a.userId ? [] : [memberAddEmailStmt(db, a.targetUserId, a.groupId, a.mutationId, id, a.byMemberId, now)];
  if (existing) {
    const ok = await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, `${IS_MEMBER} AND ${room} AND EXISTS (SELECT 1 FROM members WHERE id = ?5 AND removed_at IS NOT NULL)`, [a.groupId, existing.id], now),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET removed_at = NULL, name = ?2 WHERE id = ?1`).bind(existing.id, a.name),
      activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.add", { member_id: existing.id, name: a.name, rejoin: true }, now),
      ...email,
    ]);
    return ok ? { id, changed: true } : null;
  }
  const ok = await guarded(db, [
    mutationStmt(db, a.mutationId, a.userId, `${IS_MEMBER} AND ${room}`, [a.groupId], now),
    bumpStmt(db, a.groupId),
    db
      .prepare(`INSERT INTO members (id, group_id, user_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(a.memberId, a.groupId, a.targetUserId, a.name, now),
    activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.add", { member_id: a.memberId, name: a.name }, now),
    ...email,
  ]);
  return ok ? { id, changed: true } : null;
}

/** That person's row in the group, if they ever had one (there's at most one). */
export async function memberByUser(db: DB, userId: string, groupId: string): Promise<{ id: string; removed_at: number | null } | null> {
  return db.prepare(`SELECT id, removed_at FROM members WHERE group_id = ?1 AND user_id = ?2`).bind(groupId, userId).first();
}

export async function memberById(db: DB, memberId: string, groupId: string): Promise<Member | null> {
  return db
    .prepare(
      `SELECT m.id, m.group_id, m.user_id, m.name, u.upi_id, m.created_at, m.removed_at, m.balance
         FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?1 AND m.group_id = ?2`,
    )
    .bind(memberId, groupId)
    .first<Member>();
}

export async function memberBalance(db: DB, memberId: string): Promise<number> {
  return (await db.prepare(`SELECT balance FROM members WHERE id = ?1`).bind(memberId).first<number>("balance")) ?? 0;
}

export async function memberInGroup(db: DB, memberId: string, groupId: string): Promise<{ removed_at: number | null } | null> {
  return db.prepare(`SELECT removed_at FROM members WHERE id = ?1 AND group_id = ?2`).bind(memberId, groupId).first();
}

/** Removes a member, only while the caller is a member and the target's (filled) balance is exactly zero. */
export async function removeMember(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; byMemberId: string; memberId: string; activityId: string },
  now: number,
): Promise<boolean> {
  const unfilledNow = await db.prepare(`SELECT id, balance_version FROM groups WHERE id = ?1`).bind(a.groupId).run<{ id: string; balance_version: number | null }>();
  await fillGroups(db, unfilled(unfilledNow.results), now);
  const guard = `${IS_MEMBER}
      AND EXISTS (SELECT 1 FROM members x JOIN groups g ON g.id = x.group_id
                   WHERE x.id = ?5 AND x.group_id = ?4 AND x.removed_at IS NULL AND x.balance = 0 AND g.balance_version IS NOT NULL)`;
  return (
    (await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, guard, [a.groupId, a.memberId], now),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET removed_at = ?2 WHERE id = ?1`).bind(a.memberId, now),
      activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.remove", { member_id: a.memberId }, now),
    ])) !== null
  );
}

export async function groupByInvite(db: DB, code: string) {
  return db.prepare(`SELECT id, name, currency FROM groups WHERE invite_code = ?1`).bind(code).first<{ id: string; name: string; currency: string }>();
}

export async function invitePreview(db: DB, code: string, userId: string): Promise<InvitePreview | null> {
  const g = await groupByInvite(db, code);
  if (!g) return null;
  const [members, mine] = await db.batch([
    db.prepare(`SELECT id, name, user_id FROM members WHERE group_id = ?1 AND removed_at IS NULL ORDER BY name`).bind(g.id),
    db.prepare(`SELECT count(*) AS n FROM members WHERE group_id = ?1 AND user_id = ?2 AND removed_at IS NULL`).bind(g.id, userId),
  ]);
  const rows = members!.results as { id: string; name: string; user_id: string | null }[];
  return {
    group: { ...g, member_count: rows.length },
    unclaimed: rows.filter((m) => m.user_id === null).map(({ id, name }) => ({ id, name })),
    already_member: (mine!.results[0] as { n: number }).n > 0,
  };
}

interface JoinArgs {
  mutationId: string;
  userId: string;
  groupId: string;
  /** Claim this unclaimed name, or create a new member with newMemberId. */
  claim: string | null;
  newMemberId: string;
  name: string;
  activityId: string;
}

export async function join(db: DB, a: JoinArgs, now: number): Promise<string | null> {
  const existing = await memberByUser(db, a.userId, a.groupId);
  if (existing && existing.removed_at === null) return existing.id;

  if (existing) {
    const ok = await guarded(db, [
      mutationStmt(
        db,
        a.mutationId,
        a.userId,
        `SELECT 1 FROM members WHERE id = ?4 AND removed_at IS NOT NULL
            AND (SELECT count(*) FROM members WHERE group_id = ?5 AND removed_at IS NULL) < ${LIMITS.maxMembers}`,
        [existing.id, a.groupId],
        now,
      ),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET removed_at = NULL WHERE id = ?1`).bind(existing.id),
      activityStmt(db, a.activityId, a.groupId, existing.id, "member.join", { rejoin: true }, now),
    ]);
    return ok ? existing.id : null;
  }

  if (a.claim) {
    const ok = await guarded(db, [
      mutationStmt(
        db,
        a.mutationId,
        a.userId,
        `SELECT 1 FROM members WHERE id = ?4 AND group_id = ?5 AND user_id IS NULL AND removed_at IS NULL`,
        [a.claim, a.groupId],
        now,
      ),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET user_id = ?2 WHERE id = ?1`).bind(a.claim, a.userId),
      activityStmt(db, a.activityId, a.groupId, a.claim, "member.claim", {}, now),
    ]);
    return ok ? a.claim : null;
  }

  const guard = `SELECT 1 WHERE (SELECT count(*) FROM members WHERE group_id = ?4 AND removed_at IS NULL) < ${LIMITS.maxMembers}`;
  const ok = await guarded(db, [
    mutationStmt(db, a.mutationId, a.userId, guard, [a.groupId], now),
    bumpStmt(db, a.groupId),
    db
      .prepare(`INSERT INTO members (id, group_id, user_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(a.newMemberId, a.groupId, a.userId, a.name, now),
    activityStmt(db, a.activityId, a.groupId, a.newMemberId, "member.join", {}, now),
  ]);
  return ok ? a.newMemberId : null;
}

interface ExpenseRow extends Omit<Expense, "shares"> {
  shares: string;
}

const EXPENSE_COLS = `e.id, e.group_id, e.kind, e.description, e.category, e.amount, e.spent_on,
  e.split_mode, e.split_input, e.created_by, e.updated_by, e.created_at, e.updated_at,
  e.deleted_at, e.version, e.orig_currency, e.orig_amount, e.fx_rate,
  (SELECT json_group_array(json_object('member_id', s.member_id, 'paid', s.paid, 'owed', s.owed))
     FROM expense_shares s WHERE s.expense_id = e.id) AS shares`;

const toExpense = (r: ExpenseRow): Expense => ({ ...r, shares: JSON.parse(r.shares) as Share[] });

const expenseStmt = (db: DB, id: string) => db.prepare(`SELECT ${EXPENSE_COLS} FROM expenses e WHERE e.id = ?1`).bind(id);

export async function expenseById(db: DB, id: string): Promise<Expense | null> {
  const r = await expenseStmt(db, id).first<ExpenseRow>();
  return r ? toExpense(r) : null;
}

interface WriteContext {
  me: string | null;
  active: Set<string>;
  existing: Expense | null;
  mutationBy: string | null;
  currency: string | null;
}

export async function writeContext(
  db: DB,
  a: { groupId: string | null; expenseId: string; userId: string; mutationId: string },
): Promise<WriteContext> {
  const [mut, exp] = await db.batch([
    db.prepare(`SELECT user_id FROM mutations WHERE id = ?1`).bind(a.mutationId),
    expenseStmt(db, a.expenseId),
  ]);
  const row = exp!.results[0] as ExpenseRow | undefined;
  const existing = row ? toExpense(row) : null;
  const groupId = a.groupId ?? existing?.group_id;
  const ctx: WriteContext = {
    currency: null,
    me: null,
    active: new Set(),
    existing,
    mutationBy: (mut!.results[0] as { user_id: string } | undefined)?.user_id ?? null,
  };
  if (!groupId) return ctx;
  const [ms, g] = await db.batch([
    db.prepare(`SELECT id, user_id FROM members WHERE group_id = ?1 AND removed_at IS NULL`).bind(groupId),
    db.prepare(`SELECT currency FROM groups WHERE id = ?1`).bind(groupId),
  ]);
  ctx.currency = (g!.results[0] as { currency: string } | undefined)?.currency ?? null;
  for (const m of ms!.results as { id: string; user_id: string | null }[]) {
    ctx.active.add(m.id);
    if (m.user_id === a.userId) ctx.me = m.id;
  }
  return ctx;
}

type Summarised = Pick<Expense, "description" | "amount" | "category" | "spent_on" | "kind" | "shares"> & Partial<Pick<Expense, "orig_currency" | "orig_amount" | "fx_rate">>;
const summary = (e: Summarised) => ({
  kind: e.kind,
  description: e.description,
  amount: e.amount,
  category: e.category,
  spent_on: e.spent_on,
  shares: e.shares,
  ...(e.orig_currency ? { orig_currency: e.orig_currency, orig_amount: e.orig_amount, fx_rate: e.fx_rate } : {}),
});

const fxArgs = (w: ExpenseWrite) => [w.orig_currency ?? null, w.orig_amount ?? null, w.fx_rate ?? null] as const;

const EXPENSE_GUARD = `SELECT 1 FROM expenses e JOIN members m ON m.group_id = e.group_id
   WHERE e.id = ?4 AND e.version = ?5 AND e.deleted_at IS NULL AND m.user_id = ?2 AND m.removed_at IS NULL`;

/** Returns the stored expense, or null if a guard or constraint rejected the batch. */
export async function createExpense(db: DB, userId: string, groupId: string, me: string, w: ExpenseWrite, activityId: string, now: number) {
  const res = await guardedExpense(db, groupId, [
    mutationStmt(db, w.mutation_id, userId, IS_MEMBER, [groupId], now),
    bumpStmt(db, groupId),
    db
      .prepare(
        `INSERT INTO expenses (id, group_id, kind, description, category, amount, spent_on, split_mode, split_input,
                               created_by, updated_by, created_at, updated_at, version, orig_currency, orig_amount, fx_rate)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?11, version, ?12, ?13, ?14 FROM groups WHERE id = ?2`,
      )
      .bind(w.id, groupId, w.kind, w.description, w.category, w.amount, w.spent_on, w.split_mode, w.split_input, me, now, ...fxArgs(w)),
    ...shareStmts(db, { mutationId: w.mutation_id, groupId, expenseId: w.id, was: "new", shares: w.shares }),
    activityStmt(db, activityId, groupId, me, `${w.kind}.create`, { expense_id: w.id, after: summary(w) }, now),
    expenseEmailStmt(db, userId, groupId, me, w, now),
    expenseStmt(db, w.id),
  ], now);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

export async function updateExpense(db: DB, userId: string, me: string, before: Expense, w: ExpenseWrite & { base_version: number }, activityId: string, now: number) {
  const g = before.group_id;
  const res = await guardedExpense(db, g, [
    mutationStmt(db, w.mutation_id, userId, EXPENSE_GUARD, [w.id, w.base_version], now),
    bumpStmt(db, g),
    db
      .prepare(
        `UPDATE expenses SET kind = ?2, description = ?3, category = ?4, amount = ?5, spent_on = ?6, split_mode = ?7,
                split_input = ?8, updated_by = ?9, updated_at = ?10, version = (SELECT version FROM groups WHERE id = ?11),
                orig_currency = ?12, orig_amount = ?13, fx_rate = ?14
          WHERE id = ?1`,
      )
      .bind(w.id, w.kind, w.description, w.category, w.amount, w.spent_on, w.split_mode, w.split_input, me, now, g, ...fxArgs(w)),
    ...shareStmts(db, { mutationId: w.mutation_id, groupId: g, expenseId: w.id, was: "live", shares: w.shares }),
    activityStmt(db, activityId, g, me, `${w.kind}.update`, { expense_id: w.id, before: summary(before), after: summary(w) }, now),
    expenseStmt(db, w.id),
  ], now);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

/** Soft delete. Shares stay; readers filter on deleted_at. */
export async function deleteExpense(db: DB, userId: string, me: string, before: Expense, mutationId: string, baseVersion: number, activityId: string, now: number) {
  const g = before.group_id;
  const res = await guardedExpense(db, g, [
    mutationStmt(db, mutationId, userId, EXPENSE_GUARD, [before.id, baseVersion], now),
    bumpStmt(db, g),
    db
      .prepare(`UPDATE expenses SET deleted_at = ?2, updated_by = ?3, updated_at = ?2, version = (SELECT version FROM groups WHERE id = ?4) WHERE id = ?1`)
      .bind(before.id, now, me, g),
    ...shareStmts(db, { mutationId, groupId: g, expenseId: before.id, was: "live", shares: null }),
    activityStmt(db, activityId, g, me, `${before.kind}.delete`, { expense_id: before.id, before: summary(before) }, now),
    expenseStmt(db, before.id),
  ], now);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

/** Unsent notifications for one person, dropped. */
const clearQueuedStmt = (db: DB, userId: string) => db.prepare(`DELETE FROM email_queue WHERE user_id = ?1 AND sent_at IS NULL`).bind(userId);

/** "You were added to the group", for someone on the app who has emails on. */
const memberAddEmailStmt = (db: DB, targetUserId: string, groupId: string, mutationId: string, memberId: string, byMemberId: string, now: number) =>
  db
    .prepare(
      `INSERT INTO email_queue (id, user_id, group_id, kind, mutation_id, ref_id, payload, created_at)
       SELECT ?1, u.id, g.id, 'member.add', ?4, ?5, json_object('actor', (SELECT name FROM members WHERE id = ?6), 'group', g.name), ?7
         FROM users u JOIN groups g ON g.id = ?3
        WHERE u.id = ?2 AND u.email_notifications = 1`,
    )
    .bind(uuidv7(), targetUserId, groupId, mutationId, memberId, byMemberId, now);

/**
 * A new expense or settlement, for each person on it (paid or owes something) who is on the app,
 * has emails on, and isn't the one who added it. Each gets a snapshot with their own share.
 */
function expenseEmailStmt(db: DB, actorUserId: string, groupId: string, me: string, w: ExpenseWrite, now: number) {
  const involved = w.shares.filter((s) => s.paid > 0 || s.owed > 0).map((s) => ({ id: uuidv7(), member_id: s.member_id, paid: s.paid, owed: s.owed }));
  const from = w.kind === "settlement" ? (w.shares.find((s) => s.paid > 0)?.member_id ?? null) : null;
  const to = w.kind === "settlement" ? (w.shares.find((s) => s.owed > 0)?.member_id ?? null) : null;
  const thirdParty = w.kind === "settlement" && me !== from && me !== to ? 1 : 0;
  return db
    .prepare(
      `INSERT INTO email_queue (id, user_id, group_id, kind, mutation_id, ref_id, payload, created_at)
       SELECT r.value ->> 'id', m.user_id, g.id, ?3, ?4, ?5,
              json_object('actor', (SELECT name FROM members WHERE id = ?6), 'group', g.name, 'currency', g.currency,
                          'description', ?7, 'amount', ?8, 'paid', r.value ->> 'paid', 'owed', r.value ->> 'owed',
                          'orig_currency', ?9, 'orig_amount', ?10,
                          'from', (SELECT name FROM members WHERE id = ?11), 'to', (SELECT name FROM members WHERE id = ?12),
                          'third_party', ?13),
              ?14
         FROM json_each(?1) r
         JOIN members m ON m.id = r.value ->> 'member_id' AND m.group_id = ?2
         JOIN users u ON u.id = m.user_id
         JOIN groups g ON g.id = ?2
        WHERE m.user_id != ?15 AND u.email_notifications = 1`,
    )
    .bind(
      JSON.stringify(involved),
      groupId,
      `${w.kind}.create`,
      w.mutation_id,
      w.id,
      me,
      w.description,
      w.amount,
      w.orig_currency ?? null,
      w.orig_amount ?? null,
      from,
      to,
      thirdParty,
      now,
      actorUserId,
    );
}

export interface QueuedEmail {
  id: string;
  user_id: string;
  group_id: string;
  kind: string;
  payload: string;
  created_at: number;
}

const PENDING = `sent_at IS NULL AND attempts < ?2 AND (claimed_at IS NULL OR claimed_at < ?3)`;

/**
 * One transaction: prunes old rows; drops what must not be sent any more (emails turned off,
 * can't sign in now, expense deleted, no longer in the group); then claims what's left for up to
 * `maxUsers` people, so an overlapping run won't send it too. Returns the claimed rows.
 */
export async function claimEmails(
  db: DB,
  admins: string[],
  now: number,
  o: { maxAttempts: number; claimMs: number; keepMs: number; maxUsers: number },
): Promise<QueuedEmail[]> {
  const res = await db.batch<QueuedEmail>([
    db
      .prepare(`DELETE FROM email_queue WHERE (sent_at IS NOT NULL AND sent_at < ?1) OR (sent_at IS NULL AND attempts >= ?2 AND created_at < ?1)`)
      .bind(now - o.keepMs, o.maxAttempts),
    db
      .prepare(
        `DELETE FROM email_queue WHERE sent_at IS NULL AND user_id IN (
           SELECT id FROM users WHERE email_notifications = 0
              OR NOT (lower(trim(email)) IN (SELECT value FROM json_each(?1)) OR lower(trim(email)) IN (SELECT email FROM allowed_emails)))`,
      )
      .bind(JSON.stringify(admins)),
    db.prepare(
      `DELETE FROM email_queue WHERE sent_at IS NULL AND kind != 'member.add'
          AND ref_id IN (SELECT id FROM expenses WHERE deleted_at IS NOT NULL)`,
    ),
    db.prepare(
      `DELETE FROM email_queue WHERE sent_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM members m WHERE m.group_id = email_queue.group_id AND m.user_id = email_queue.user_id AND m.removed_at IS NULL)`,
    ),
    db
      .prepare(
        `UPDATE email_queue SET claimed_at = ?1
          WHERE ${PENDING} AND user_id IN (
            SELECT user_id FROM email_queue WHERE ${PENDING} GROUP BY user_id ORDER BY min(created_at) LIMIT ?4)
          RETURNING id, user_id, group_id, kind, payload, created_at`,
      )
      .bind(now, o.maxAttempts, now - o.claimMs, o.maxUsers),
  ]);
  return res[res.length - 1]!.results;
}

export async function emailRecipients(db: DB, userIds: string[]): Promise<{ id: string; email: string; name: string }[]> {
  const { results } = await db
    .prepare(`SELECT id, email, name FROM users WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(userIds))
    .run<{ id: string; email: string; name: string }>();
  return results;
}

export async function markEmailsSent(db: DB, ids: string[], now: number) {
  await db
    .prepare(`UPDATE email_queue SET sent_at = ?2, claimed_at = NULL, last_error = NULL WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids), now)
    .run();
}

/** Released for the next run to retry, until attempts runs out. */
export async function markEmailsFailed(db: DB, ids: string[], error: string) {
  await db
    .prepare(`UPDATE email_queue SET attempts = attempts + 1, last_error = ?2, claimed_at = NULL WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids), error)
    .run();
}

/** Unclaimed, attempts unchanged: picked up by the next run. */
export async function releaseEmails(db: DB, ids: string[]) {
  await db.prepare(`UPDATE email_queue SET claimed_at = NULL WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).run();
}

export async function dropEmails(db: DB, ids: string[]) {
  await db.prepare(`DELETE FROM email_queue WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).run();
}

/** The signed unsubscribe link: emails off, and nothing queued goes out. */
export async function unsubscribe(db: DB, userId: string) {
  await db.batch([db.prepare(`UPDATE users SET email_notifications = 0 WHERE id = ?1`).bind(userId), clearQueuedStmt(db, userId)]);
}

interface FxRow {
  date: string;
  rates_json: string;
  fetched_at: number;
}

export async function fxCached(db: DB, date: string): Promise<FxRow | null> {
  return db.prepare(`SELECT date, rates_json, fetched_at FROM fx_rates WHERE date = ?1`).bind(date).first<FxRow>();
}

/** The most recently fetched rates of any date: the fallback when the upstream is down. */
export async function fxNewest(db: DB): Promise<FxRow | null> {
  return db.prepare(`SELECT date, rates_json, fetched_at FROM fx_rates ORDER BY fetched_at DESC LIMIT 1`).first<FxRow>();
}

export async function fxStore(db: DB, date: string, ratesJson: string, now: number) {
  await db
    .prepare(`INSERT INTO fx_rates (date, rates_json, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT (date) DO UPDATE SET rates_json = ?2, fetched_at = ?3`)
    .bind(date, ratesJson, now)
    .run();
}

export async function activity(db: DB, groupId: string, before: number, limit: number = ACTIVITY_PAGE): Promise<Activity[]> {
  const { results } = await db
    .prepare(
      `SELECT id, group_id, member_id, action, detail, created_at FROM activity
        WHERE group_id = ?1 AND created_at < ?2 ORDER BY created_at DESC, id DESC LIMIT ?3`,
    )
    .bind(groupId, before, limit)
    .run<Activity>();
  return results;
}

/** JSON built inside SQLite, so the Worker never parses or re-serialises expense rows. */
const EXPENSE_JSON = `json_object('id', e.id, 'group_id', e.group_id, 'kind', e.kind,
  'description', e.description, 'category', e.category, 'amount', e.amount, 'spent_on', e.spent_on,
  'split_mode', e.split_mode, 'split_input', e.split_input, 'created_by', e.created_by,
  'updated_by', e.updated_by, 'created_at', e.created_at, 'updated_at', e.updated_at,
  'deleted_at', e.deleted_at, 'version', e.version,
  'orig_currency', e.orig_currency, 'orig_amount', e.orig_amount, 'fx_rate', e.fx_rate,
  'shares', json((SELECT json_group_array(json_object('member_id', s.member_id, 'paid', s.paid, 'owed', s.owed))
                    FROM expense_shares s WHERE s.expense_id = e.id)))`;

const MEMBERS_JSON = `SELECT json_group_array(json_object('id', m.id, 'group_id', m.group_id, 'user_id', m.user_id,
    'name', m.name, 'upi_id', u.upi_id, 'created_at', m.created_at, 'removed_at', m.removed_at, 'balance', m.balance)) AS j
  FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id = ?1`;

const EXPENSES_PAGE_JSON = `SELECT json_group_array(json(obj) ORDER BY version) AS j, max(version) AS last,
    (SELECT 1 FROM expenses x WHERE x.group_id = ?1 AND x.version > ?2 ORDER BY x.version LIMIT 1 OFFSET ?3) AS more
  FROM (SELECT e.version, ${EXPENSE_JSON} AS obj FROM expenses e
         WHERE e.group_id = ?1 AND e.version > ?2 ORDER BY e.version LIMIT ?3)`;

interface SyncResult {
  groupsJson: string[];
  gone: string[];
  more: boolean;
}

export async function sync(db: DB, userId: string, since: Record<string, number>): Promise<SyncResult> {
  const groups = await myGroups(db, userId);
  const visible = new Set(groups.map((g) => g.id));
  const gone = Object.keys(since).filter((id) => !visible.has(id));

  const changed: { g: Group; from: number }[] = [];
  for (const g of groups) {
    let from = since[g.id] ?? 0;
    if (!Number.isSafeInteger(from) || from < 0 || from > g.version) from = 0;
    if (g.version > from) changed.push({ g, from });
  }
  changed.sort((a, b) => (a.g.id < b.g.id ? -1 : 1));
  const batch = changed.slice(0, SYNC_GROUPS_PER_RESPONSE);
  let more = changed.length > batch.length;
  if (batch.length === 0) return { groupsJson: [], gone, more: false };

  const stmts: Stmt[] = [];
  for (const { g, from } of batch) {
    stmts.push(db.prepare(MEMBERS_JSON).bind(g.id), db.prepare(EXPENSES_PAGE_JSON).bind(g.id, from, SYNC_PAGE));
  }
  const res = await db.batch<{ j: string; last: number | null; more: number | null }>(stmts);

  const groupsJson = batch.map(({ g }, i) => {
    const members = res[i * 2]!.results[0]!.j;
    const page = res[i * 2 + 1]!.results[0]!;
    const cursor = page.more && page.last !== null ? page.last : g.version;
    if (page.more) more = true;
    return `{"group":${JSON.stringify(g)},"members":${members},"expenses":${page.j},"cursor":${cursor}}`;
  });
  return { groupsJson, gone, more };
}

const KEY_SQL = `e.spent_on || '_' || printf('%015d', e.created_at) || '_' || e.id`;
/** Both use idx_expenses_ledger: newest first, from anywhere. */
const LEDGER_ORDER = `e.spent_on DESC, e.created_at DESC, e.id DESC`;
const OLDER_THAN = (n: number) => `(e.spent_on, e.created_at, e.id) < (?${n}, ?${n + 1}, ?${n + 2})`;
/** After every real entry: "older than this" is the whole ledger. */
const TOP: LedgerKey = { spent_on: "~", created_at: 0, id: "" };

/** `limit` entries older than `before`, as JSON, with the key to continue from ("" at the end). */
const ledgerPageStmt = (db: DB, groupId: string, before: LedgerKey, limit: number) =>
  db
    .prepare(
      `SELECT json_group_array(json(obj)) AS j,
              CASE WHEN EXISTS (SELECT 1 FROM expenses e WHERE e.group_id = ?1 AND e.deleted_at IS NULL AND ${OLDER_THAN(2)}
                                 ORDER BY ${LEDGER_ORDER} LIMIT 1 OFFSET ?5) THEN min(k) ELSE '' END AS floor
         FROM (SELECT ${KEY_SQL} AS k, ${EXPENSE_JSON} AS obj FROM expenses e
                WHERE e.group_id = ?1 AND e.deleted_at IS NULL AND ${OLDER_THAN(2)}
                ORDER BY ${LEDGER_ORDER} LIMIT ?5)`,
    )
    .bind(groupId, before.spent_on, before.created_at, before.id, limit);

/** One page of a group's ledger, with the version it was read at. Null if the caller isn't in the group. */
export async function ledgerPage(db: DB, groupId: string, userId: string, before: LedgerKey | null): Promise<{ json: string; floor: string; version: number } | null> {
  const [g, page] = await db.batch([
    db
      .prepare(`SELECT g.version FROM groups g JOIN members m ON m.group_id = g.id WHERE g.id = ?1 AND m.user_id = ?2 AND m.removed_at IS NULL`)
      .bind(groupId, userId),
    ledgerPageStmt(db, groupId, before ?? TOP, LEDGER_PAGE),
  ]);
  const version = (g!.results[0] as { version: number } | undefined)?.version;
  if (version === undefined) return null;
  const p = page!.results[0] as { j: string; floor: string };
  return { json: p.j, floor: p.floor, version };
}

/**
 * Entries two people are both in, across the groups they share (not archived ones), newest first.
 * `friend` is a user id, or the member id of someone who hasn't joined split. Each group looks at
 * its next FRIEND_SCAN ledger entries at most, so a page costs the same however long the history is;
 * nothing older than the furthest point every group has looked to is returned yet.
 * Null if they share no group.
 */
export async function friendExpenses(db: DB, userId: string, friend: string, before: LedgerKey | null): Promise<{ json: string[]; next: string | null } | null> {
  const shared = await db
    .prepare(
      `SELECT m.group_id, m.id AS mine, f.id AS theirs
         FROM members m
         JOIN groups g ON g.id = m.group_id AND g.archived_at IS NULL
         JOIN members f ON f.group_id = m.group_id AND f.id <> m.id AND (f.user_id = ?2 OR (f.user_id IS NULL AND f.id = ?2))
        WHERE m.user_id = ?1 AND m.removed_at IS NULL`,
    )
    .bind(userId, friend)
    .run<{ group_id: string; mine: string; theirs: string }>();
  if (!shared.results.length) return null;
  const from = before ?? TOP;
  const scan = `FROM expenses e WHERE e.group_id = ?1 AND e.deleted_at IS NULL AND ${OLDER_THAN(2)} ORDER BY ${LEDGER_ORDER}`;
  const res = await db.batch<{ k: string; j: string }>(
    shared.results.flatMap((g) => {
      const at = [g.group_id, from.spent_on, from.created_at, from.id];
      return [
        db
          .prepare(
            `SELECT ${KEY_SQL} AS k, ${EXPENSE_JSON} AS j FROM (SELECT * ${scan} LIMIT ${FRIEND_SCAN}) e
              WHERE EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.member_id = ?5)
                AND EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.member_id = ?6)
              ORDER BY ${LEDGER_ORDER} LIMIT ${LEDGER_PAGE}`,
          )
          .bind(...at, g.mine, g.theirs),
        // Where this group's look stopped, if there's more below.
        db.prepare(`SELECT ${KEY_SQL} AS k, '' AS j ${scan} LIMIT 1 OFFSET ${FRIEND_SCAN - 1}`).bind(...at),
      ];
    }),
  );
  let reached = "";
  const found: { k: string; j: string }[] = [];
  for (let i = 0; i < res.length; i += 2) {
    const rows = res[i]!.results;
    found.push(...rows);
    const stop = rows.length === LEDGER_PAGE ? rows[rows.length - 1]!.k : (res[i + 1]!.results[0]?.k ?? "");
    if (stop > reached) reached = stop;
  }
  const safe = found.filter((r) => r.k >= reached).sort((a, b) => (a.k < b.k ? 1 : -1));
  const page = safe.slice(0, LEDGER_PAGE);
  const next = safe.length > page.length ? page[page.length - 1]!.k : reached || null;
  return { json: page.map((r) => r.j), next };
}

/**
 * Sync for devices that hold part of the history. For each changed group: its row, its members with
 * their stored balances, and either the entries changed since the device's version, or (new to the
 * device, or too much changed) the newest entries to start over from. Each group is read in one
 * batch, so its balances and entries always match.
 */
export async function syncWindow(db: DB, userId: string, since: Record<string, number>, waiting: string[], now: number): Promise<SyncResult> {
  const { results: mine } = await db
    .prepare(`SELECT g.id, g.version, g.balance_version FROM members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = ?1 AND m.removed_at IS NULL`)
    .bind(userId)
    .run<{ id: string; version: number; balance_version: number | null }>();
  const visible = new Set(mine.map((g) => g.id));
  const gone = Object.keys(since).filter((id) => !visible.has(id));
  const changed = mine
    .map((g) => ({ ...g, from: (since[g.id] ?? 0) <= g.version ? (since[g.id] ?? 0) : 0 }))
    .filter((g) => g.from !== g.version)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const batch = changed.slice(0, SYNC_GROUPS_PER_RESPONSE);
  await fillGroups(db, unfilled(batch), now);

  const ask = JSON.stringify(waiting);
  const read = async (gs: { id: string; from: number }[]) => {
    if (!gs.length) return [];
    const res = await db.batch<Record<string, unknown>>(
      gs.flatMap(({ id, from }) => [
        db
          .prepare(
            `SELECT ${GROUP_COLS}, (SELECT e.updated_at FROM expenses e WHERE e.group_id = g.id ORDER BY e.version DESC LIMIT 1) AS touched_at
               FROM groups g JOIN members m ON m.group_id = g.id WHERE g.id = ?1 AND m.user_id = ?2 AND m.removed_at IS NULL`,
          )
          .bind(id, userId),
        db.prepare(MEMBERS_JSON).bind(id),
        from
          ? db
              .prepare(
                `SELECT json_group_array(json(obj)) AS j, count(*) AS n FROM (
                   SELECT ${EXPENSE_JSON} AS obj FROM expenses e WHERE e.group_id = ?1 AND e.version > ?2 ORDER BY e.version LIMIT ?3)`,
              )
              .bind(id, from, SYNC_DIFF_MAX + 1)
          : ledgerPageStmt(db, id, TOP, LEDGER_HEAD),
        db
          .prepare(`SELECT json_group_array(json(${EXPENSE_JSON})) AS j FROM expenses e WHERE ?3 = 0 AND e.id IN (SELECT value FROM json_each(?2)) AND e.group_id = ?1`)
          .bind(id, ask, from),
      ]),
    );
    return gs.map(({ id, from }, i) => {
      const [g, ms, ex, asked] = [0, 1, 2, 3].map((k) => res[i * 4 + k]!.results[0]);
      return { id, from, group: g as unknown as Group | undefined, members: ms!.j as string, ex: ex as { j: string; n?: number; floor?: string }, asked: asked!.j as string };
    });
  };
  const first = await read(batch);
  const tooMuch = first.filter((r) => (r.ex.n ?? 0) > SYNC_DIFF_MAX).map((r) => ({ id: r.id, from: 0 }));
  const over = new Map((await read(tooMuch)).map((r) => [r.id, r]));

  const groupsJson: string[] = [];
  for (const one of first) {
    const r = over.get(one.id) ?? one;
    // Removed from the group a moment ago: the next sync says it's gone.
    if (!r.group) continue;
    const expenses = [r.ex.j, r.asked].map((a) => a.slice(1, -1)).filter(Boolean).join(",");
    groupsJson.push(
      `{"group":${JSON.stringify(r.group)},"members":${r.members},"expenses":[${expenses}],"cursor":${r.group.version},"reset":${r.from === 0},"floor":${JSON.stringify(r.ex.floor ?? "")}}`,
    );
  }
  return { groupsJson, gone, more: changed.length > batch.length };
}

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
}

/** A client with no grant and no pending code: nothing is lost if it goes. */
const IDLE_CLIENT = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = ${alias}.client_id)
   AND NOT EXISTS (SELECT 1 FROM oauth_codes k WHERE k.client_id = ${alias}.client_id)`;

/**
 * Registers a client. Registration is open, so the same batch prunes idle clients: any not used
 * since `idleBefore`, and the oldest beyond `maxIdle`, leaving room for this one.
 */
export async function registerClient(db: DB, c: OAuthClient, now: number, o: { idleBefore: number; maxIdle: number }) {
  await db.batch([
    db.prepare(`DELETE FROM oauth_clients WHERE last_used_at < ?1 AND ${IDLE_CLIENT("oauth_clients")}`).bind(o.idleBefore),
    db
      .prepare(
        `DELETE FROM oauth_clients WHERE client_id IN (
           SELECT c.client_id FROM oauth_clients c WHERE ${IDLE_CLIENT("c")}
            ORDER BY c.last_used_at DESC, c.client_id DESC LIMIT -1 OFFSET ?1)`,
      )
      .bind(Math.max(0, o.maxIdle - 1)),
    db
      .prepare(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?4)`)
      .bind(c.client_id, c.client_name, JSON.stringify(c.redirect_uris), now),
  ]);
}

export async function oauthClient(db: DB, clientId: string): Promise<OAuthClient | null> {
  const r = await db
    .prepare(`SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?1`)
    .bind(clientId)
    .first<{ client_id: string; client_name: string; redirect_uris: string }>();
  if (!r) return null;
  let uris: unknown;
  try {
    uris = JSON.parse(r.redirect_uris);
  } catch {
    uris = [];
  }
  return { client_id: r.client_id, client_name: r.client_name, redirect_uris: Array.isArray(uris) ? uris.filter((u): u is string => typeof u === "string") : [] };
}

interface AuthCode {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: OAuthScope;
  resource: string | null;
  created_at: number;
  expires_at: number;
}

/** Stores a fresh code, dropping expired ones, and marks the client used. */
export async function createAuthCode(db: DB, k: AuthCode) {
  await db.batch([
    db.prepare(`DELETE FROM oauth_codes WHERE expires_at <= ?1`).bind(k.created_at),
    db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(k.code_hash, k.client_id, k.user_id, k.redirect_uri, k.code_challenge, k.scope, k.resource, k.created_at, k.expires_at),
    db.prepare(`UPDATE oauth_clients SET last_used_at = ?2 WHERE client_id = ?1`).bind(k.client_id, k.created_at),
  ]);
}

/**
 * Takes the code out in one statement, so it can be exchanged at most once: a replay, or a second
 * request racing the first, finds nothing. Checks happen after; a failed check has still used it up.
 * `allowed`: the user may still sign in.
 */
export async function consumeAuthCode(db: DB, codeHash: string, admins: string[], devOpen: boolean): Promise<(AuthCode & { allowed: boolean }) | null> {
  const r = await db
    .prepare(
      `DELETE FROM oauth_codes WHERE code_hash = ?1
       RETURNING code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, created_at, expires_at,
                 (SELECT count(*) FROM users u WHERE u.id = oauth_codes.user_id AND ${MAY_ENTER("?2", "?3")}) AS allowed`,
    )
    .bind(codeHash, JSON.stringify(admins), devOpen ? 1 : 0)
    .first<AuthCode & { allowed: number }>();
  return r && { ...r, allowed: r.allowed > 0 };
}

interface NewTokens {
  id: string;
  client_id: string;
  user_id: string;
  access_hash: string;
  refresh_hash: string;
  scope: OAuthScope;
  resource: string | null;
  now: number;
  access_expires_at: number;
  refresh_expires_at: number;
}

/** A new grant. Drops the user's dead grants, and their least recently used beyond `maxPerUser`. */
export async function issueTokens(db: DB, t: NewTokens, maxPerUser: number) {
  await db.batch([
    db.prepare(`DELETE FROM oauth_tokens WHERE user_id = ?1 AND refresh_expires_at <= ?2`).bind(t.user_id, t.now),
    db
      .prepare(
        `INSERT INTO oauth_tokens (id, client_id, user_id, access_hash, refresh_hash, scope, resource, created_at,
                                   access_expires_at, refresh_expires_at, last_used_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?8)`,
      )
      .bind(t.id, t.client_id, t.user_id, t.access_hash, t.refresh_hash, t.scope, t.resource, t.now, t.access_expires_at, t.refresh_expires_at),
    db
      .prepare(
        `DELETE FROM oauth_tokens WHERE id IN (
           SELECT id FROM oauth_tokens WHERE user_id = ?1 ORDER BY last_used_at DESC, id DESC LIMIT -1 OFFSET ?2)`,
      )
      .bind(t.user_id, maxPerUser),
    db.prepare(`UPDATE oauth_clients SET last_used_at = ?2 WHERE client_id = ?1`).bind(t.client_id, t.now),
  ]);
}

export interface AccessGrant {
  id: string;
  client_id: string;
  scope: OAuthScope;
  resource: string | null;
  last_used_at: number;
  /** The user may still sign in. */
  allowed: boolean;
  user: Me;
}

/** The live grant an access token belongs to, with its user. */
export async function grantByAccess(db: DB, accessHash: string, now: number, admins: string[], devOpen: boolean): Promise<AccessGrant | null> {
  const r = await db
    .prepare(
      `SELECT t.id AS grant_id, t.client_id, t.scope, t.resource, t.last_used_at, ${ME_COLS}, ${MAY_ENTER("?3", "?4")} AS allowed
         FROM oauth_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.access_hash = ?1 AND t.access_expires_at > ?2`,
    )
    .bind(accessHash, now, JSON.stringify(admins), devOpen ? 1 : 0)
    .first<MeRow & { grant_id: string; client_id: string; scope: OAuthScope; resource: string | null; last_used_at: number; allowed: number }>();
  if (!r) return null;
  return { id: r.grant_id, client_id: r.client_id, scope: r.scope, resource: r.resource, last_used_at: r.last_used_at, allowed: r.allowed > 0, user: toMe(r) };
}

/** Marks the grant used, at most once per `staleBefore` window: no write on every call. */
export async function touchGrant(db: DB, id: string, now: number, staleBefore: number) {
  await db.prepare(`UPDATE oauth_tokens SET last_used_at = ?2 WHERE id = ?1 AND last_used_at < ?3`).bind(id, now, staleBefore).run();
}

interface RefreshGrant {
  id: string;
  client_id: string;
  user_id: string;
  scope: OAuthScope;
  resource: string | null;
  refresh_expires_at: number;
  allowed: boolean;
}

export async function grantByRefresh(db: DB, refreshHash: string, admins: string[], devOpen: boolean): Promise<RefreshGrant | null> {
  const r = await db
    .prepare(
      `SELECT t.id, t.client_id, t.user_id, t.scope, t.resource, t.refresh_expires_at, ${MAY_ENTER("?2", "?3")} AS allowed
         FROM oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.refresh_hash = ?1`,
    )
    .bind(refreshHash, JSON.stringify(admins), devOpen ? 1 : 0)
    .first<Omit<RefreshGrant, "allowed"> & { allowed: number }>();
  return r && { ...r, allowed: r.allowed > 0 };
}

/**
 * Swaps both tokens of the grant in one compare-and-set on the old refresh hash: of two requests
 * with the same refresh token, only one gets new tokens, and the old one never works again.
 * Null if it was already rotated, revoked or expired.
 */
export async function rotateTokens(
  db: DB,
  a: { oldRefreshHash: string; clientId: string; accessHash: string; refreshHash: string; scope: OAuthScope; now: number; accessExpires: number; refreshExpires: number },
): Promise<{ id: string; scope: OAuthScope } | null> {
  const [upd] = await db.batch<{ id: string; scope: OAuthScope }>([
    db
      .prepare(
        `UPDATE oauth_tokens SET access_hash = ?4, refresh_hash = ?5, access_expires_at = ?6, refresh_expires_at = ?7, last_used_at = ?3, scope = ?8
          WHERE refresh_hash = ?1 AND client_id = ?2 AND refresh_expires_at > ?3
          RETURNING id, scope`,
      )
      .bind(a.oldRefreshHash, a.clientId, a.now, a.accessHash, a.refreshHash, a.accessExpires, a.refreshExpires, a.scope),
    db.prepare(`UPDATE oauth_clients SET last_used_at = ?2 WHERE client_id = ?1`).bind(a.clientId, a.now),
  ]);
  return upd!.results[0] ?? null;
}

/** RFC 7009: the grant holding this token (access or refresh) is gone. Only the client's own, if it says who it is. */
export async function revokeToken(db: DB, tokenHash: string, clientId: string | null) {
  await db
    .prepare(`DELETE FROM oauth_tokens WHERE (access_hash = ?1 OR refresh_hash = ?1) AND (?2 IS NULL OR client_id = ?2)`)
    .bind(tokenHash, clientId)
    .run();
}

export async function deleteGrant(db: DB, id: string) {
  await db.prepare(`DELETE FROM oauth_tokens WHERE id = ?1`).bind(id).run();
}

/** The apps someone has connected and that can still refresh, most recently used first. */
export async function oauthGrants(db: DB, userId: string, now: number): Promise<OAuthGrant[]> {
  const { results } = await db
    .prepare(
      `SELECT t.id, c.client_name, t.scope, t.created_at, t.last_used_at
         FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.user_id = ?1 AND t.refresh_expires_at > ?2
        ORDER BY t.last_used_at DESC, t.id DESC`,
    )
    .bind(userId, now)
    .run<OAuthGrant>();
  return results;
}

/** Disconnects one of the caller's own grants. False if there's no such grant of theirs. */
export async function revokeGrant(db: DB, userId: string, id: string): Promise<boolean> {
  const r = await db.prepare(`DELETE FROM oauth_tokens WHERE id = ?1 AND user_id = ?2`).bind(id, userId).run();
  return r.meta.changes > 0;
}

export type MemberRef = Pick<Member, "id" | "name" | "user_id" | "upi_id" | "removed_at">;

interface GroupOverview extends Pick<Group, "id" | "name" | "currency" | "created_at" | "archived_at" | "my_member_id"> {
  my_balance: number;
  members: MemberRef[];
}

/** The caller's groups (newest first, archived last), each with their balance and its members. */
export async function groupsOverview(db: DB, userId: string, includeArchived: boolean): Promise<GroupOverview[]> {
  const stmt = db
    .prepare(
      `SELECT g.id, g.name, g.currency, g.created_at, g.archived_at, g.balance_version, m.id AS my_member_id, m.balance AS my_balance,
              (SELECT json_group_array(json_object('id', x.id, 'name', x.name, 'user_id', x.user_id, 'upi_id', xu.upi_id, 'removed_at', x.removed_at))
                 FROM members x LEFT JOIN users xu ON xu.id = x.user_id WHERE x.group_id = g.id) AS members
         FROM members m JOIN groups g ON g.id = m.group_id
        WHERE m.user_id = ?1 AND m.removed_at IS NULL AND (?2 = 1 OR g.archived_at IS NULL)
        ORDER BY g.archived_at IS NOT NULL, g.created_at DESC, g.id`,
    )
    .bind(userId, includeArchived ? 1 : 0);
  const read = async () => (await stmt.run<Omit<GroupOverview, "members"> & { members: string; balance_version: number | null }>()).results;
  let rows = await read();
  const missing = unfilled(rows);
  if (missing.length) {
    await fillGroups(db, missing, Date.now());
    rows = await read();
  }
  return rows.map(({ balance_version: _, members, ...r }) => ({ ...r, members: JSON.parse(members) as MemberRef[] }));
}

const MEMBER_REFS = `SELECT m.id, m.name, m.user_id, u.upi_id, m.removed_at, m.balance FROM members m LEFT JOIN users u ON u.id = m.user_id
  WHERE m.group_id = ?1 ORDER BY m.created_at, m.id`;

/** Everyone who was ever in the group (former members still appear in its history). */
export async function groupMembers(db: DB, groupId: string): Promise<MemberRef[]> {
  const { results } = await db.prepare(MEMBER_REFS).bind(groupId).run<MemberRef>();
  return results;
}

/** Everyone who was ever in the group, with the stored balances. */
export async function groupLedger(db: DB, groupId: string): Promise<{ members: MemberRef[]; balances: Record<string, number> }> {
  const stmts = [
    db.prepare(`SELECT id, balance_version FROM groups WHERE id = ?1`).bind(groupId),
    db.prepare(MEMBER_REFS).bind(groupId),
  ];
  let [g, ms] = await db.batch(stmts);
  const missing = unfilled(g!.results as { id: string; balance_version: number | null }[]);
  if (missing.length) {
    await fillGroups(db, missing, Date.now());
    [g, ms] = await db.batch(stmts);
  }
  const members: MemberRef[] = [];
  const balances: Record<string, number> = {};
  for (const { balance, ...m } of ms!.results as (MemberRef & { balance: number })[]) {
    members.push(m);
    balances[m.id] = balance;
  }
  return { members, balances };
}

interface ExpenseFilter {
  after: string | null;
  before: string | null;
  category: string | null;
  kind: ExpenseKind | null;
  memberId: string | null;
  search: string | null;
  includeDeleted: boolean;
  limit: number;
}

/** Newest first by date. Fetches one extra row to tell whether there's more. */
export async function findExpenses(db: DB, groupId: string, f: ExpenseFilter): Promise<{ items: Expense[]; more: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT ${EXPENSE_COLS} FROM expenses e
        WHERE e.group_id = ?1
          AND (?2 = 1 OR e.deleted_at IS NULL)
          AND (?3 IS NULL OR e.spent_on >= ?3)
          AND (?4 IS NULL OR e.spent_on <= ?4)
          AND (?5 IS NULL OR e.category = ?5)
          AND (?6 IS NULL OR e.kind = ?6)
          AND (?7 IS NULL OR EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.member_id = ?7))
          AND (?8 IS NULL OR instr(lower(e.description), lower(?8)) > 0)
        ORDER BY e.spent_on DESC, e.created_at DESC, e.id DESC
        LIMIT ?9`,
    )
    .bind(groupId, f.includeDeleted ? 1 : 0, f.after, f.before, f.category, f.kind, f.memberId, f.search, f.limit + 1)
    .run<ExpenseRow>();
  return { items: results.slice(0, f.limit).map(toExpense), more: results.length > f.limit };
}

export type SummaryBy = "category" | "member" | "month";

interface SpendingRow {
  key: string;
  count: number;
  total: number;
  paid?: number;
}

interface SpendingSummary {
  count: number;
  total: number;
  my_paid: number;
  my_owed: number;
  rows: SpendingRow[];
}

/** Spending (live expenses only, settlements excluded), aggregated by SQLite. */
export async function spendingSummary(db: DB, groupId: string, memberId: string, f: { after: string | null; before: string | null; by: SummaryBy }): Promise<SpendingSummary> {
  const live = `e.group_id = ?1 AND e.deleted_at IS NULL AND e.kind = 'expense' AND (?2 IS NULL OR e.spent_on >= ?2) AND (?3 IS NULL OR e.spent_on <= ?3)`;
  const breakdown =
    f.by === "member"
      ? `SELECT s.member_id AS key, count(*) AS count, SUM(s.owed) AS total, SUM(s.paid) AS paid
           FROM expenses e JOIN expense_shares s ON s.expense_id = e.id WHERE ${live}
          GROUP BY s.member_id ORDER BY total DESC, key`
      : f.by === "month"
        ? `SELECT substr(e.spent_on, 1, 7) AS key, count(*) AS count, SUM(e.amount) AS total FROM expenses e WHERE ${live}
            GROUP BY key ORDER BY key`
        : `SELECT e.category AS key, count(*) AS count, SUM(e.amount) AS total FROM expenses e WHERE ${live}
            GROUP BY e.category ORDER BY total DESC, key`;
  const [tot, mine, rows] = await db.batch([
    db.prepare(`SELECT count(*) AS count, COALESCE(SUM(e.amount), 0) AS total FROM expenses e WHERE ${live}`).bind(groupId, f.after, f.before),
    db
      .prepare(
        `SELECT COALESCE(SUM(s.paid), 0) AS paid, COALESCE(SUM(s.owed), 0) AS owed
           FROM expenses e JOIN expense_shares s ON s.expense_id = e.id AND s.member_id = ?4 WHERE ${live}`,
      )
      .bind(groupId, f.after, f.before, memberId),
    db.prepare(breakdown).bind(groupId, f.after, f.before),
  ]);
  const t = tot!.results[0] as { count: number; total: number };
  const m = mine!.results[0] as { paid: number; owed: number };
  return { count: t.count, total: t.total, my_paid: m.paid, my_owed: m.owed, rows: rows!.results as SpendingRow[] };
}
