import type { SplitMode } from "./constants";

export interface Share {
  member_id: string;
  paid: number;
  owed: number;
}

export type ExpenseKind = "expense" | "settlement";

export interface Expense {
  id: string;
  group_id: string;
  kind: ExpenseKind;
  description: string;
  category: string;
  amount: number;
  spent_on: string;
  split_mode: SplitMode;
  split_input: string;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  version: number;
  shares: Share[];
  /** Paid in another currency: what was paid, and the rate used (1 orig = fx_rate group, major units). */
  orig_currency: string | null;
  orig_amount: number | null;
  fx_rate: number | null;
}

export interface Member {
  id: string;
  group_id: string;
  user_id: string | null;
  name: string;
  upi_id: string | null;
  created_at: number;
  removed_at: number | null;
  /** SUM(paid - owed) over the live expenses, kept by the database. Positive: they're owed money. */
  balance: number;
}

export interface Group {
  id: string;
  name: string;
  currency: string;
  invite_code: string;
  version: number;
  created_by: string;
  created_at: number;
  archived_at: number | null;
  /** The caller's member row in this group. */
  my_member_id: string;
  /** When an expense here last changed. Only in sync responses. */
  touched_at?: number | null;
}

export interface Me {
  id: string;
  email: string;
  name: string;
  upi_id: string | null;
  /** Emails about groups and expenses (a 15-minute digest). On unless they turned it off. */
  email_notifications: boolean;
  /** In ADMIN_EMAILS: may manage who can sign in. */
  is_admin?: boolean;
}

/** Body of PATCH /api/me: any of these. */
export type MePatch = Partial<Pick<Me, "name" | "upi_id" | "email_notifications">>;

export interface AllowedEmail {
  email: string;
  /** The admin who added it. */
  added_by: string | null;
  created_at: number;
}

/** GET/POST/DELETE /api/admin/allowlist */
/** Someone who can sign in to the app: offered when adding people to a group. */
export interface AppUser {
  id: string;
  name: string;
  email: string;
}

export interface UsersResponse {
  users: AppUser[];
}

export interface Allowlist {
  /** From ADMIN_EMAILS: always allowed, can't be removed. */
  admins: string[];
  allowed: AllowedEmail[];
}

/** POST /api/access-links (201): a new app invite link; the token is shown this once. */
export interface AccessLink {
  token: string;
  expires_at: number;
}

/** GET /api/access-links/{token}: who made the link, and until when it works. */
export interface AccessLinkPreview {
  invited_by: string;
  expires_at: number;
}

export type AccessRequestStatus = "pending" | "approved" | "rejected";

/** GET /api/access-request/status: this browser's request, if it has one ("none" otherwise). */
export type AccessRequestState = { status: "none" } | { status: AccessRequestStatus; email: string; invited_by: string };

export interface AccessRequest {
  id: string;
  email: string;
  name: string;
  invited_by_name: string;
  created_at: number;
}

export interface AccessRequestsResponse {
  requests: AccessRequest[];
}

export interface AccessApproveResponse extends AccessRequestsResponse {
  allowlist: Allowlist;
}

/**
 * POST /api/sync with v: 2. Each group comes back whole-or-nothing: its members' balances and the
 * changed entries are read together, at version `cursor`. Without `v`, the first version of sync
 * answers (SyncResponse, the full history): app copies that haven't updated yet still use it.
 */
export interface SyncRequest {
  v: 2;
  /** The version this device has of each group; 0 to start it over. */
  groups: Record<string, number>;
  /** Entries with unsent edits: a group that starts over includes the server's copies of them. */
  waiting: string[];
}

export interface SyncedGroup {
  group: Group;
  members: Member[];
  /** Changed since the given version, deleted ones included. After a reset: the newest entries, and the `waiting` ones. */
  expenses: Expense[];
  cursor: number;
  reset: boolean;
  /** After a reset, the ledger key of the oldest entry in the newest ones; "" if that's the whole history. */
  floor: string;
}

export interface SyncResult {
  me: Me;
  groups: SyncedGroup[];
  gone: string[];
  more: boolean;
}

/** GET /api/groups/{id}/expenses?before={ledger key} */
export interface ExpensePage {
  expenses: Expense[];
  /** Pass as `before` for the next page; "" when there's nothing older. */
  floor: string;
  /** The group's version when this was read. */
  version: number;
}

/** GET /api/friends/{id}/expenses?before={ledger key}: entries you're both in, across groups. */
export interface FriendExpenses {
  expenses: Expense[];
  /** Pass as `before` for the next page; null at the end. A page can be short, or empty, and still have a next one. */
  next: string | null;
}

export interface GroupDelta {
  group: Group;
  members: Member[];
  /** Ordered by version. Includes soft-deleted rows. */
  expenses: Expense[];
  /** Send this back as the group's version next time. Equals group.version when complete. */
  cursor: number;
}

export interface SyncResponse {
  me: Me;
  groups: GroupDelta[];
  /** Groups in the request the caller can no longer see. */
  gone: string[];
  /** More changes are waiting: call again with the new cursors. */
  more: boolean;
}

/** Body of POST /groups/{id}/expenses and PUT /expenses/{id}. */
export interface ExpenseWrite {
  mutation_id: string;
  id: string;
  kind: ExpenseKind;
  description: string;
  category: string;
  amount: number;
  spent_on: string;
  split_mode: SplitMode;
  split_input: string;
  shares: Share[];
  /** All three, or none: an expense paid in another currency. `amount` and shares stay in the group's. */
  orig_currency?: string | null;
  orig_amount?: number | null;
  fx_rate?: number | null;
  /** Required on PUT. */
  base_version?: number;
}

export interface ExpenseDelete {
  mutation_id: string;
  base_version: number;
}

export interface InvitePreview {
  group: { id: string; name: string; currency: string; member_count: number };
  /** Names nobody has claimed yet. */
  unclaimed: { id: string; name: string }[];
  already_member: boolean;
}

export interface Activity {
  id: string;
  group_id: string;
  member_id: string;
  action: string;
  detail: string;
  created_at: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; current?: Expense | null };
}

/** What an app connected over OAuth (the MCP server) may do: look, or also change things. */
export type OAuthScope = "read" | "read_write";

/** An app someone connected to their account: GET /api/oauth/grants. */
export interface OAuthGrant {
  id: string;
  /** Chosen by the app when it registered: not verified. */
  client_name: string;
  scope: OAuthScope;
  created_at: number;
  last_used_at: number;
}

export interface OAuthGrantsResponse {
  grants: OAuthGrant[];
}

/** One person waiting on the public /waitlist signup queue. */
export interface WaitlistEntry {
  id: string;
  email: string;
  name: string;
  created_at: number;
}

export interface WaitlistResponse {
  entries: WaitlistEntry[];
  total: number;
  next: string | null;
}

export interface WaitlistDecideResponse {
  decided: number;
  entries: WaitlistEntry[];
  total: number;
  next: string | null;
  allowlist?: Allowlist;
}
