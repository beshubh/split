-- Email notifications. On by default; turned off on /me or by the signed unsubscribe link.
ALTER TABLE users ADD COLUMN email_notifications INTEGER NOT NULL DEFAULT 1 CHECK (email_notifications IN (0, 1));

-- Events waiting for the 15-minute digest. Written in the same guarded batch as the change itself,
-- so a rejected or replayed mutation never queues anything.
CREATE TABLE email_queue (
  id           TEXT PRIMARY KEY,                -- UUIDv7
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id     TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('member.add', 'expense.create', 'settlement.create')),
  mutation_id  TEXT NOT NULL,
  ref_id       TEXT,                            -- expense id (skipped at send time if deleted), or member id
  payload      TEXT NOT NULL,                   -- JSON snapshot for the email: names, amounts, this person's share
  created_at   INTEGER NOT NULL,
  claimed_at   INTEGER,                         -- a send is in progress; stale after 10 minutes
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  sent_at      INTEGER,
  UNIQUE (user_id, mutation_id)
);
CREATE INDEX idx_email_queue_pending ON email_queue(user_id, created_at) WHERE sent_at IS NULL;
