CREATE TABLE access_links (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_access_links_creator ON access_links(created_by, expires_at);
CREATE INDEX idx_access_links_expires ON access_links(expires_at);

CREATE TABLE access_requests (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE CHECK (email = lower(trim(email))),
  google_sub      TEXT NOT NULL,
  name            TEXT NOT NULL,
  invited_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  invited_by_name TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  poll_token_hash TEXT UNIQUE,
  poll_expires_at INTEGER,
  created_at      INTEGER NOT NULL,
  decided_at      INTEGER,
  decided_by      TEXT
);
CREATE INDEX idx_access_requests_status ON access_requests(status, created_at);
