/**
 * The only module that talks to D1. Every query lives here.
 */
import type { Expense, Group, Me, Share } from "../shared/api";
import { SYNC_GROUPS_PER_RESPONSE, SYNC_PAGE } from "../shared/constants";

type DB = D1Database;

// ---------- sessions and users ----------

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

// ---------- sync ----------

interface GroupRow extends Omit<Group, "my_member_id"> {
  my_member_id: string;
}

interface ExpenseRow extends Omit<Expense, "shares"> {
  shares: string;
}

const EXPENSE_COLS = `e.id, e.group_id, e.kind, e.description, e.category, e.amount, e.spent_on,
  e.split_mode, e.split_input, e.created_by, e.updated_by, e.created_at, e.updated_at,
  e.deleted_at, e.version,
  (SELECT json_group_array(json_object('member_id', s.member_id, 'paid', s.paid, 'owed', s.owed))
     FROM expense_shares s WHERE s.expense_id = e.id) AS shares`;

export function toExpense(r: ExpenseRow): Expense {
  return { ...r, shares: JSON.parse(r.shares) as Share[] };
}

export async function myGroups(db: DB, userId: string): Promise<GroupRow[]> {
  const { results } = await db
    .prepare(
      `SELECT g.id, g.name, g.currency, g.invite_code, g.version, g.created_by, g.created_at,
              g.archived_at, m.id AS my_member_id
         FROM members m JOIN groups g ON g.id = m.group_id
        WHERE m.user_id = ?1 AND m.removed_at IS NULL`,
    )
    .bind(userId)
    .run<GroupRow>();
  return results;
}

/** JSON built inside SQLite, so the Worker never parses or re-serialises expense rows. */
const EXPENSE_JSON = `json_object('id', e.id, 'group_id', e.group_id, 'kind', e.kind,
  'description', e.description, 'category', e.category, 'amount', e.amount, 'spent_on', e.spent_on,
  'split_mode', e.split_mode, 'split_input', e.split_input, 'created_by', e.created_by,
  'updated_by', e.updated_by, 'created_at', e.created_at, 'updated_at', e.updated_at,
  'deleted_at', e.deleted_at, 'version', e.version,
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

  const changed: { g: GroupRow; from: number }[] = [];
  for (const g of groups) {
    let from = since[g.id] ?? 0;
    if (!Number.isSafeInteger(from) || from < 0 || from > g.version) from = 0;
    if (g.version > from) changed.push({ g, from });
  }
  changed.sort((a, b) => (a.g.id < b.g.id ? -1 : 1));
  const batch = changed.slice(0, SYNC_GROUPS_PER_RESPONSE);
  let more = changed.length > batch.length;
  if (batch.length === 0) return { groupsJson: [], gone, more: false };

  const stmts: D1PreparedStatement[] = [];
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
