-- The MCP server's OAuth 2.1: public clients (dynamic registration), one-time authorization codes,
-- and grants (an access + refresh token pair). Only SHA-256 hashes of codes and tokens are stored.

CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 120),
  redirect_uris TEXT NOT NULL,             -- JSON array of strings, matched exactly
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL           -- registration, sign-in or token refresh; idle ones are pruned
);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,         -- sha256 of the code; deleted when used (or expired)
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,            -- PKCE S256
  scope          TEXT NOT NULL CHECK (scope IN ('read', 'read_write')),
  resource       TEXT,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_oauth_codes_user ON oauth_codes(user_id);

CREATE TABLE oauth_tokens (
  id                 TEXT PRIMARY KEY,     -- UUIDv7: the grant, as listed on /me
  client_id          TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_hash        TEXT NOT NULL UNIQUE,
  refresh_hash       TEXT NOT NULL UNIQUE, -- rotated on every refresh
  scope              TEXT NOT NULL CHECK (scope IN ('read', 'read_write')),
  resource           TEXT,
  created_at         INTEGER NOT NULL,
  access_expires_at  INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  last_used_at       INTEGER NOT NULL
);
CREATE INDEX idx_oauth_tokens_user ON oauth_tokens(user_id);
CREATE INDEX idx_oauth_tokens_client ON oauth_tokens(client_id);
