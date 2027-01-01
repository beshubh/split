-- split's database schema as it stands after migrations/0001 to 0008. For reading, not for running:
-- migrations/ is what builds the database, so change it there first, then update this file.
--
-- How it fits together
--
--   users 1──* members *──1 groups          a member row is a person in one group; user_id is NULL
--                │            │             for someone added by name who hasn't joined split
--                │            ├──* expenses 1──* expense_shares *──1 members
--                │            └──* activity
--   users 1──* sessions, email_queue, oauth_codes, oauth_tokens, access_links
--   oauth_clients 1──* oauth_codes, oauth_tokens
--   on their own: allowed_emails, access_requests, waitlist, fx_rates, mutations
--
-- Conventions
--
--   ids         UUIDv7 text, made by the client so a change can be written offline
--   money       integers in the group currency's minor unit (paise, cents)
--   times       epoch milliseconds; spent_on is a plain YYYY-MM-DD date
--   versions    groups.version goes up by 1 on every change in the group, and a changed expense is
--               stamped with the new value. Sync asks for rows with a version above the last one seen
--   deletes     expenses (deleted_at) and members (removed_at) are only marked, never removed
--   balances    members.balance is SUM(paid - owed) over the member's expense_shares of expenses that
--               aren't deleted: positive means the group owes them. It moves in the same batch as the
--               expense, and a batch that leaves a group's balances not adding up to 0 is aborted.
--               Only meaningful once groups.balance_version is set (see fillGroups in worker/db.ts)
--   friends     not stored. They're worked out from balances and members (shared/friends.ts)

-- ── people and sign-in ──────────────────────────────────────────────────────────────────────

CREATE TABLE users (
  id                  TEXT PRIMARY KEY,
  google_sub          TEXT NOT NULL UNIQUE,
  email               TEXT NOT NULL,
  name                TEXT NOT NULL,
  upi_id              TEXT,
  created_at          INTEGER NOT NULL,
  email_notifications INTEGER NOT NULL DEFAULT 1 CHECK (email_notifications IN (0, 1))
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,            -- sha256 of the cookie value
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- Google accounts allowed in besides the admins (ADMIN_EMAILS). Trimmed and lowercased.
CREATE TABLE allowed_emails (
  email       TEXT PRIMARY KEY,
  added_by    TEXT,
  created_at  INTEGER NOT NULL
) WITHOUT ROWID;

-- App invite links. They work for 15 minutes; only the token's hash is stored.
CREATE TABLE access_links (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_access_links_creator ON access_links(created_by, expires_at);
CREATE INDEX idx_access_links_expires ON access_links(expires_at);

-- Someone who opened an invite link and is waiting for an admin.
CREATE TABLE access_requests (
  id               TEXT PRIMARY KEY,
  email            TEXT NOT NULL UNIQUE CHECK (email = lower(trim(email))),
  google_sub       TEXT NOT NULL,
  name             TEXT NOT NULL,
  invited_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  invited_by_name  TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  poll_token_hash  TEXT UNIQUE,
  poll_expires_at  INTEGER,
  created_at       INTEGER NOT NULL,
  decided_at       INTEGER,
  decided_by       TEXT
);
CREATE INDEX idx_access_requests_status ON access_requests(status, created_at);

-- Public waitlist signups, approved or rejected by admins in batches (oldest first).
CREATE TABLE waitlist (
  id                TEXT PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE CHECK (email = lower(trim(email))),
  name              TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at        INTEGER NOT NULL,
  decided_at        INTEGER,
  decided_by        TEXT,
  welcome_sent_at   INTEGER,
  welcome_attempts  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_waitlist_pending ON waitlist(status, created_at, id);
CREATE INDEX idx_waitlist_welcome ON waitlist(decided_at) WHERE status = 'approved' AND welcome_sent_at IS NULL;

-- ── groups and money ────────────────────────────────────────────────────────────────────────

CREATE TABLE groups (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  currency             TEXT NOT NULL DEFAULT 'INR' CHECK (length(currency) = 3),
  invite_code          TEXT NOT NULL UNIQUE,
  version              INTEGER NOT NULL DEFAULT 1, -- +1 on every change in the group
  created_by           TEXT NOT NULL REFERENCES users(id),
  created_at           INTEGER NOT NULL,
  archived_at          INTEGER,
  balance_version      INTEGER,                    -- version when balances were last compared with the full history; NULL: never filled
  balances_checked_at  INTEGER                     -- when that was, so the nightly check takes each group in turn
);
CREATE INDEX idx_groups_unfilled ON groups(id) WHERE balance_version IS NULL;

CREATE TABLE members (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups(id),
  user_id     TEXT REFERENCES users(id),   -- NULL until someone claims it
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  created_at  INTEGER NOT NULL,
  removed_at  INTEGER,
  balance     INTEGER NOT NULL DEFAULT 0   -- only addBalancesStmt and checkGroup in worker/db.ts write it
);
CREATE INDEX idx_members_group ON members(group_id);
CREATE UNIQUE INDEX idx_members_user_group
  ON members(user_id, group_id) WHERE user_id IS NOT NULL;

CREATE TABLE expenses (
  id             TEXT PRIMARY KEY,
  group_id       TEXT NOT NULL REFERENCES groups(id),
  kind           TEXT NOT NULL CHECK (kind IN ('expense', 'settlement')),
  description    TEXT NOT NULL CHECK (length(description) <= 140),
  category       TEXT NOT NULL DEFAULT 'misc',
  amount         INTEGER NOT NULL CHECK (amount > 0),
  spent_on       TEXT NOT NULL,
  split_mode     TEXT NOT NULL CHECK (split_mode IN ('equal', 'exact', 'percent', 'shares')),
  split_input    TEXT NOT NULL DEFAULT '{}', -- JSON of what the user typed, to refill the edit form
  created_by     TEXT NOT NULL REFERENCES members(id),
  updated_by     TEXT NOT NULL REFERENCES members(id),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  version        INTEGER NOT NULL,           -- groups.version at the last change
  -- Paid in another currency: what was paid and the rate. amount and shares stay in the group's.
  orig_currency  TEXT CHECK (orig_currency IS NULL OR length(orig_currency) = 3),
  orig_amount    INTEGER CHECK (orig_amount IS NULL OR orig_amount > 0),
  fx_rate        REAL CHECK (fx_rate IS NULL OR fx_rate > 0)
);
CREATE INDEX idx_expenses_sync ON expenses(group_id, version);
-- The ledger, newest first: a page of history can start anywhere in it.
CREATE INDEX idx_expenses_ledger ON expenses(group_id, spent_on DESC, created_at DESC, id DESC) WHERE deleted_at IS NULL;

-- Who paid and who owes, per expense. Both columns add up to the expense's amount.
CREATE TABLE expense_shares (
  expense_id  TEXT NOT NULL REFERENCES expenses(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  group_id    TEXT NOT NULL,                 -- kept for future sharding by group
  paid        INTEGER NOT NULL DEFAULT 0 CHECK (paid >= 0),
  owed        INTEGER NOT NULL DEFAULT 0 CHECK (owed >= 0),
  PRIMARY KEY (expense_id, member_id)
) WITHOUT ROWID;
CREATE INDEX idx_shares_member ON expense_shares(member_id);

CREATE TABLE activity (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  action      TEXT NOT NULL,                 -- expense.create, expense.update, member.join, ...
  detail      TEXT NOT NULL DEFAULT '{}',    -- JSON, before/after for edits and deletes
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_activity_group ON activity(group_id, created_at);

-- Makes retries safe and makes batches abort when a precondition fails.
CREATE TABLE mutations (
  id          TEXT PRIMARY KEY,              -- sent by the client, one per change
  user_id     TEXT NOT NULL,
  guard       INTEGER NOT NULL,              -- NULL here aborts the whole batch
  created_at  INTEGER NOT NULL,
  balanced    INTEGER NOT NULL DEFAULT 1     -- NULL here too: the group's balances don't add up to 0
) WITHOUT ROWID;

-- ── background work ─────────────────────────────────────────────────────────────────────────

-- Open Exchange Rates, cached: a past date forever, "latest" for a few hours.
CREATE TABLE fx_rates (
  date        TEXT PRIMARY KEY,              -- YYYY-MM-DD, or 'latest'
  rates_json  TEXT NOT NULL,                 -- {"EUR":0.92,...}, USD-based
  fetched_at  INTEGER NOT NULL
) WITHOUT ROWID;

-- Events waiting for the 15-minute email digest. Written in the same batch as the change itself.
CREATE TABLE email_queue (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id     TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('member.add', 'expense.create', 'settlement.create')),
  mutation_id  TEXT NOT NULL,
  ref_id       TEXT,                         -- expense id (skipped at send time if deleted), or member id
  payload      TEXT NOT NULL,                -- JSON snapshot for the email: names, amounts, this person's share
  created_at   INTEGER NOT NULL,
  claimed_at   INTEGER,                      -- a send is in progress; stale after 10 minutes
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  sent_at      INTEGER,
  UNIQUE (user_id, mutation_id)
);
CREATE INDEX idx_email_queue_pending ON email_queue(user_id, created_at) WHERE sent_at IS NULL;

-- ── apps connected over MCP (OAuth 2.1) ─────────────────────────────────────────────────────
-- Only SHA-256 hashes of codes and tokens are stored.

CREATE TABLE oauth_clients (
  client_id      TEXT PRIMARY KEY,
  client_name    TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 120),
  redirect_uris  TEXT NOT NULL,              -- JSON array of strings, matched exactly
  created_at     INTEGER NOT NULL,
  last_used_at   INTEGER NOT NULL            -- registration, sign-in or token refresh; idle ones are pruned
);

CREATE TABLE oauth_codes (
  code_hash       TEXT PRIMARY KEY,          -- sha256 of the code; deleted when used (or expired)
  client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri    TEXT NOT NULL,
  code_challenge  TEXT NOT NULL,             -- PKCE S256
  scope           TEXT NOT NULL CHECK (scope IN ('read', 'read_write')),
  resource        TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_oauth_codes_user ON oauth_codes(user_id);

CREATE TABLE oauth_tokens (
  id                  TEXT PRIMARY KEY,      -- the grant, as listed on /me
  client_id           TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_hash         TEXT NOT NULL UNIQUE,
  refresh_hash        TEXT NOT NULL UNIQUE,  -- rotated on every refresh
  scope               TEXT NOT NULL CHECK (scope IN ('read', 'read_write')),
  resource            TEXT,
  created_at          INTEGER NOT NULL,
  access_expires_at   INTEGER NOT NULL,
  refresh_expires_at  INTEGER NOT NULL,
  last_used_at        INTEGER NOT NULL
);
CREATE INDEX idx_oauth_tokens_user ON oauth_tokens(user_id);
CREATE INDEX idx_oauth_tokens_client ON oauth_tokens(client_id);
