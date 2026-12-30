/**
 * The only module that talks to D1. Every query lives here.
 *
 * Writes follow one pattern, run as a single DB.batch (the batch is the transaction):
 *   1. INSERT INTO mutations with a guard subquery. NULL guard -> NOT NULL failure -> whole batch rolls back.
 *      A repeated mutation id fails the primary key, which also rolls back.
 *   2. Bump groups.version.
 *   3. Write rows stamped with the new group version.
 *   4. Activity.
 */
import type { Activity, AllowedEmail, AppUser, Expense, ExpenseWrite, Group, InvitePreview, Me, Member, Share } from "../shared/api";
import { ACTIVITY_PAGE, LIMITS, SYNC_GROUPS_PER_RESPONSE, SYNC_PAGE } from "../shared/constants";

type DB = D1Database;
type Stmt = D1PreparedStatement;

/** Runs a guarded write batch. Returns null when a constraint (guard, duplicate id) rejected it. */
async function guarded(db: DB, stmts: Stmt[]): Promise<D1Result[] | null> {
  try {
    return await db.batch(stmts);
  } catch (e) {
    if (/constraint failed/i.test(String(e))) return null;
    throw e;
  }
}

const mutationStmt = (db: DB, id: string, userId: string, guardSql: string, guardArgs: unknown[], now: number) =>
  db
    .prepare(`INSERT INTO mutations (id, user_id, guard, created_at) VALUES (?1, ?2, (${guardSql}), ?3)`)
    .bind(id, userId, now, ...guardArgs);

const bumpStmt = (db: DB, groupId: string) => db.prepare(`UPDATE groups SET version = version + 1 WHERE id = ?1`).bind(groupId);

const activityStmt = (db: DB, id: string, groupId: string, memberId: string, action: string, detail: unknown, now: number) =>
  db
    .prepare(`INSERT INTO activity (id, group_id, member_id, action, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(id, groupId, memberId, action, JSON.stringify(detail), now);

/** Who sent this mutation id before, if anyone. */
export async function mutationOwner(db: DB, id: string): Promise<string | null> {
  return db.prepare(`SELECT user_id FROM mutations WHERE id = ?1`).bind(id).first<string>("user_id");
}

// ---------- users and sessions ----------

export async function userBySession(db: DB, tokenHash: string, now: number): Promise<Me | null> {
  return db
    .prepare(
      `SELECT u.id, u.email, u.name, u.upi_id
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?1 AND s.expires_at > ?2`,
    )
    .bind(tokenHash, now)
    .first<Me>();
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

// ---------- allowlist (emails already trimmed + lowercased) ----------

export async function isAllowedEmail(db: DB, email: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS x FROM allowed_emails WHERE email = ?1`).bind(email).first()) !== null;
}

export async function allowedEmails(db: DB): Promise<AllowedEmail[]> {
  const { results } = await db.prepare(`SELECT email, added_by, created_at FROM allowed_emails ORDER BY email`).all<AllowedEmail>();
  return results;
}

export async function allowEmail(db: DB, email: string, addedBy: string, now: number) {
  await db.prepare(`INSERT INTO allowed_emails (email, added_by, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING`).bind(email, addedBy, now).run();
}

/** Takes the email off the list and signs that person out everywhere, in one transaction. */
export async function disallowEmail(db: DB, email: string) {
  await db.batch([
    db.prepare(`DELETE FROM allowed_emails WHERE email = ?1`).bind(email),
    db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(trim(email)) = ?1)`).bind(email),
  ]);
}

/**
 * People who can sign in right now: admins, the allowlist, and (only while the localhost dev
 * login is on) accounts that dev login made. Someone taken off the allowlist drops out.
 * Newest first, capped. Pass `id` to check one person.
 */
export async function appUsers(db: DB, admins: string[], devOpen: boolean, id?: string): Promise<AppUser[]> {
  const { results } = await db
    .prepare(
      `SELECT u.id, u.name, u.email FROM users u
        WHERE (lower(trim(u.email)) IN (SELECT value FROM json_each(?1))
               OR lower(trim(u.email)) IN (SELECT email FROM allowed_emails)
               OR (?2 = 1 AND u.google_sub LIKE 'dev:%'))
          AND (?3 IS NULL OR u.id = ?3)
        ORDER BY u.created_at DESC LIMIT 1000`,
    )
    .bind(JSON.stringify(admins), devOpen ? 1 : 0, id ?? null)
    .run<AppUser>();
  return results;
}

/** Updates the profile and bumps every group they're in, so other members see it on next sync. */
export async function updateMe(db: DB, userId: string, patch: { name?: string; upi_id?: string | null }): Promise<Me> {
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
  stmts.push(
    db
      .prepare(`UPDATE groups SET version = version + 1 WHERE id IN (SELECT group_id FROM members WHERE user_id = ?1 AND removed_at IS NULL)`)
      .bind(userId),
  );
  stmts.push(db.prepare(`SELECT id, email, name, upi_id FROM users WHERE id = ?1`).bind(userId));
  const res = await db.batch<Me>(stmts);
  return res[res.length - 1]!.results[0]!;
}

// ---------- groups ----------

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

export async function myGroups(db: DB, userId: string): Promise<Group[]> {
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
      .prepare(`INSERT INTO groups (id, name, currency, invite_code, version, created_by, created_at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)`)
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

// ---------- members ----------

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
  if (existing) {
    const ok = await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, `${IS_MEMBER} AND ${room} AND EXISTS (SELECT 1 FROM members WHERE id = ?5 AND removed_at IS NOT NULL)`, [a.groupId, existing.id], now),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET removed_at = NULL, name = ?2 WHERE id = ?1`).bind(existing.id, a.name),
      activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.add", { member_id: existing.id, name: a.name, rejoin: true }, now),
    ]);
    return ok ? { id: existing.id, changed: true } : null;
  }
  const ok = await guarded(db, [
    mutationStmt(db, a.mutationId, a.userId, `${IS_MEMBER} AND ${room}`, [a.groupId], now),
    bumpStmt(db, a.groupId),
    db
      .prepare(`INSERT INTO members (id, group_id, user_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(a.memberId, a.groupId, a.targetUserId, a.name, now),
    activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.add", { member_id: a.memberId, name: a.name }, now),
  ]);
  return ok ? { id: a.memberId, changed: true } : null;
}

/** That person's row in the group, if they ever had one (there's at most one). */
export async function memberByUser(db: DB, userId: string, groupId: string): Promise<{ id: string; removed_at: number | null } | null> {
  return db.prepare(`SELECT id, removed_at FROM members WHERE group_id = ?1 AND user_id = ?2`).bind(groupId, userId).first();
}

export async function memberById(db: DB, memberId: string, groupId: string): Promise<Member | null> {
  return db
    .prepare(
      `SELECT m.id, m.group_id, m.user_id, m.name, u.upi_id, m.created_at, m.removed_at
         FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?1 AND m.group_id = ?2`,
    )
    .bind(memberId, groupId)
    .first<Member>();
}

export async function memberBalance(db: DB, memberId: string): Promise<number> {
  const v = await db
    .prepare(
      `SELECT COALESCE(SUM(s.paid - s.owed), 0) AS b FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
        WHERE s.member_id = ?1 AND e.deleted_at IS NULL`,
    )
    .bind(memberId)
    .first<number>("b");
  return v ?? 0;
}

export async function memberInGroup(db: DB, memberId: string, groupId: string): Promise<{ removed_at: number | null } | null> {
  return db.prepare(`SELECT removed_at FROM members WHERE id = ?1 AND group_id = ?2`).bind(memberId, groupId).first();
}

/** Removes a member, only while the caller is a member and the target's balance is exactly zero. */
export async function removeMember(
  db: DB,
  a: { mutationId: string; userId: string; groupId: string; byMemberId: string; memberId: string; activityId: string },
  now: number,
): Promise<boolean> {
  const guard = `${IS_MEMBER}
      AND EXISTS (SELECT 1 FROM members WHERE id = ?5 AND group_id = ?4 AND removed_at IS NULL)
      AND (SELECT COALESCE(SUM(s.paid - s.owed), 0) FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
            WHERE s.member_id = ?5 AND e.deleted_at IS NULL) = 0`;
  return (
    (await guarded(db, [
      mutationStmt(db, a.mutationId, a.userId, guard, [a.groupId, a.memberId], now),
      bumpStmt(db, a.groupId),
      db.prepare(`UPDATE members SET removed_at = ?2 WHERE id = ?1`).bind(a.memberId, now),
      activityStmt(db, a.activityId, a.groupId, a.byMemberId, "member.remove", { member_id: a.memberId }, now),
    ])) !== null
  );
}

// ---------- invites ----------

export async function groupByInvite(db: DB, code: string) {
  return db.prepare(`SELECT id, name, currency FROM groups WHERE invite_code = ?1`).bind(code).first<{ id: string; name: string; currency: string }>();
}

export async function invitePreview(db: DB, code: string, userId: string): Promise<InvitePreview | null> {
  const g = await groupByInvite(db, code);
  if (!g) return null;
  const [members, mine] = await db.batch<{ id: string; name: string; user_id: string | null } | { n: number }>([
    db.prepare(`SELECT id, name, user_id FROM members WHERE group_id = ?1 AND removed_at IS NULL ORDER BY name`).bind(g.id),
    db.prepare(`SELECT count(*) AS n FROM members WHERE group_id = ?1 AND user_id = ?2 AND removed_at IS NULL`).bind(g.id, userId),
  ]);
  const rows = members!.results as { id: string; name: string; user_id: string | null }[];
  return {
    group: { ...g, member_count: rows.length },
    unclaimed: rows.filter((m) => m.user_id === null).map(({ id, name }) => ({ id, name })),
    already_member: ((mine!.results[0] as { n: number }).n ?? 0) > 0,
  };
}

export interface JoinArgs {
  mutationId: string;
  userId: string;
  groupId: string;
  /** Claim this unclaimed name, or create a new member with newMemberId. */
  claim: string | null;
  newMemberId: string;
  name: string;
  activityId: string;
}

/** Returns the member id they now hold, or null if the claim was taken first. */
export async function join(db: DB, a: JoinArgs, now: number): Promise<string | null> {
  const existing = await db
    .prepare(`SELECT id, removed_at FROM members WHERE group_id = ?1 AND user_id = ?2`)
    .bind(a.groupId, a.userId)
    .first<{ id: string; removed_at: number | null }>();
  if (existing && existing.removed_at === null) return existing.id;

  if (existing) {
    // Rejoining: bring the old member row back so their history stays attached.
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

// ---------- expenses ----------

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

export interface WriteContext {
  /** The caller's active member row in the group, or null. */
  me: string | null;
  /** Active member ids in the group. */
  active: Set<string>;
  existing: Expense | null;
  /** user_id of an earlier use of this mutation id. */
  mutationBy: string | null;
}

/** One round trip for everything an expense write needs to decide what to do. */
export async function writeContext(
  db: DB,
  a: { groupId: string | null; expenseId: string; userId: string; mutationId: string },
): Promise<WriteContext & { groupId: string | null; currency: string | null }> {
  const [mut, exp] = await db.batch<{ user_id: string } | ExpenseRow>([
    db.prepare(`SELECT user_id FROM mutations WHERE id = ?1`).bind(a.mutationId),
    expenseStmt(db, a.expenseId),
  ]);
  const existingRow = (exp!.results[0] as ExpenseRow | undefined) ?? null;
  const existing = existingRow ? toExpense(existingRow) : null;
  const groupId = a.groupId ?? existing?.group_id ?? null;
  const ctx: WriteContext & { groupId: string | null; currency: string | null } = {
    groupId,
    currency: null,
    me: null,
    active: new Set(),
    existing,
    mutationBy: (mut!.results[0] as { user_id: string } | undefined)?.user_id ?? null,
  };
  if (!groupId) return ctx;
  const [ms, g] = await db.batch<{ id: string; user_id: string | null } | { currency: string }>([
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

const sharesStmt = (db: DB, expenseId: string, groupId: string, shares: Share[]) =>
  db
    .prepare(
      `INSERT INTO expense_shares (expense_id, member_id, group_id, paid, owed)
       SELECT ?1, value ->> 'member_id', ?2, value ->> 'paid', value ->> 'owed' FROM json_each(?3)`,
    )
    .bind(expenseId, groupId, JSON.stringify(shares));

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
  const res = await guarded(db, [
    mutationStmt(db, w.mutation_id, userId, IS_MEMBER, [groupId], now),
    bumpStmt(db, groupId),
    db
      .prepare(
        `INSERT INTO expenses (id, group_id, kind, description, category, amount, spent_on, split_mode, split_input,
                               created_by, updated_by, created_at, updated_at, version, orig_currency, orig_amount, fx_rate)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?11, version, ?12, ?13, ?14 FROM groups WHERE id = ?2`,
      )
      .bind(w.id, groupId, w.kind, w.description, w.category, w.amount, w.spent_on, w.split_mode, w.split_input, me, now, ...fxArgs(w)),
    sharesStmt(db, w.id, groupId, w.shares),
    activityStmt(db, activityId, groupId, me, `${w.kind}.create`, { expense_id: w.id, after: summary(w) }, now),
    expenseStmt(db, w.id),
  ]);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

export async function updateExpense(db: DB, userId: string, me: string, before: Expense, w: ExpenseWrite & { base_version: number }, activityId: string, now: number) {
  const g = before.group_id;
  const res = await guarded(db, [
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
    db.prepare(`DELETE FROM expense_shares WHERE expense_id = ?1`).bind(w.id),
    sharesStmt(db, w.id, g, w.shares),
    activityStmt(db, activityId, g, me, `${w.kind}.update`, { expense_id: w.id, before: summary(before), after: summary(w) }, now),
    expenseStmt(db, w.id),
  ]);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

/** Soft delete. Shares stay; readers filter on deleted_at. */
export async function deleteExpense(db: DB, userId: string, me: string, before: Expense, mutationId: string, baseVersion: number, activityId: string, now: number) {
  const g = before.group_id;
  const res = await guarded(db, [
    mutationStmt(db, mutationId, userId, EXPENSE_GUARD, [before.id, baseVersion], now),
    bumpStmt(db, g),
    db
      .prepare(`UPDATE expenses SET deleted_at = ?2, updated_by = ?3, updated_at = ?2, version = (SELECT version FROM groups WHERE id = ?4) WHERE id = ?1`)
      .bind(before.id, now, me, g),
    activityStmt(db, activityId, g, me, `${before.kind}.delete`, { expense_id: before.id, before: summary(before) }, now),
    expenseStmt(db, before.id),
  ]);
  return res ? toExpense(res[res.length - 1]!.results[0] as ExpenseRow) : null;
}

// ---------- exchange rates ----------

export interface FxRow {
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

// ---------- activity ----------

export async function activity(db: DB, groupId: string, before: number): Promise<Activity[]> {
  const { results } = await db
    .prepare(
      `SELECT id, group_id, member_id, action, detail, created_at FROM activity
        WHERE group_id = ?1 AND created_at < ?2 ORDER BY created_at DESC, id DESC LIMIT ?3`,
    )
    .bind(groupId, before, ACTIVITY_PAGE)
    .run<Activity>();
  return results;
}

// ---------- sync ----------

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
    'name', m.name, 'upi_id', u.upi_id, 'created_at', m.created_at, 'removed_at', m.removed_at)) AS j
  FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id = ?1`;

const EXPENSES_PAGE_JSON = `SELECT json_group_array(json(obj) ORDER BY version) AS j, max(version) AS last,
    (SELECT 1 FROM expenses x WHERE x.group_id = ?1 AND x.version > ?2 ORDER BY x.version LIMIT 1 OFFSET ?3) AS more
  FROM (SELECT e.version, ${EXPENSE_JSON} AS obj FROM expenses e
         WHERE e.group_id = ?1 AND e.version > ?2 ORDER BY e.version LIMIT ?3)`;

export interface SyncResult {
  /** Each entry is one serialised GroupDelta. */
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
