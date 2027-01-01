-- Public waitlist for launching split in batches.
-- Separate from access_requests (which are verified Google sign-ins via 15-minute invite links).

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
