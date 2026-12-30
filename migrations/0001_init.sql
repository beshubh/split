CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  google_sub  TEXT NOT NULL UNIQUE,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL,
  upi_id      TEXT,
  created_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,           -- sha256 of the cookie value
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE groups (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  currency     TEXT NOT NULL DEFAULT 'INR' CHECK (length(currency) = 3),
  invite_code  TEXT NOT NULL UNIQUE,
  version      INTEGER NOT NULL DEFAULT 1, -- +1 on every change in the group
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  archived_at  INTEGER
);

CREATE TABLE members (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups(id),
  user_id     TEXT REFERENCES users(id),   -- NULL until someone claims it
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  created_at  INTEGER NOT NULL,
  removed_at  INTEGER
);
CREATE INDEX idx_members_group ON members(group_id);
CREATE UNIQUE INDEX idx_members_user_group
  ON members(user_id, group_id) WHERE user_id IS NOT NULL;

CREATE TABLE expenses (
  id           TEXT PRIMARY KEY,
  group_id     TEXT NOT NULL REFERENCES groups(id),
  kind         TEXT NOT NULL CHECK (kind IN ('expense', 'settlement')),
  description  TEXT NOT NULL CHECK (length(description) <= 140),
  category     TEXT NOT NULL DEFAULT 'misc',
  amount       INTEGER NOT NULL CHECK (amount > 0),
  spent_on     TEXT NOT NULL,
  split_mode   TEXT NOT NULL CHECK (split_mode IN ('equal', 'exact', 'percent', 'shares')),
  split_input  TEXT NOT NULL DEFAULT '{}', -- JSON of what the user typed, to refill the edit form
  created_by   TEXT NOT NULL REFERENCES members(id),
  updated_by   TEXT NOT NULL REFERENCES members(id),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER,
  version      INTEGER NOT NULL            -- groups.version at the last change
);
CREATE INDEX idx_expenses_sync ON expenses(group_id, version);

CREATE TABLE expense_shares (
  expense_id  TEXT NOT NULL REFERENCES expenses(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  group_id    TEXT NOT NULL,               -- kept for future sharding by group
  paid        INTEGER NOT NULL DEFAULT 0 CHECK (paid >= 0),
  owed        INTEGER NOT NULL DEFAULT 0 CHECK (owed >= 0),
  PRIMARY KEY (expense_id, member_id)
) WITHOUT ROWID;
CREATE INDEX idx_shares_member ON expense_shares(member_id);

CREATE TABLE activity (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  action      TEXT NOT NULL,               -- expense.create, expense.update, member.join, ...
  detail      TEXT NOT NULL DEFAULT '{}',  -- JSON, before/after for edits and deletes
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_activity_group ON activity(group_id, created_at);

-- Makes retries safe and makes batches abort when a precondition fails.
CREATE TABLE mutations (
  id          TEXT PRIMARY KEY,            -- sent by the client, one per change
  user_id     TEXT NOT NULL,
  guard       INTEGER NOT NULL,            -- NULL here aborts the whole batch
  created_at  INTEGER NOT NULL
) WITHOUT ROWID;
