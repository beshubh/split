-- Invite-only sign-in: Google accounts allowed in besides the admins (ADMIN_EMAILS).
-- Emails are stored trimmed and lowercased.
CREATE TABLE allowed_emails (
  email      TEXT PRIMARY KEY,
  added_by   TEXT,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
