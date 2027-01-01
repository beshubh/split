-- Balances owned by the database.
--
-- members.balance is the running SUM(paid - owed) over the member's live expenses, moved in the same
-- batch as the expense write. This file only adds the columns: existing groups start "not filled"
-- (balance_version NULL) and the Worker fills them one group at a time (fillGroups, checkBalances in
-- worker/db.ts), so nothing here scans the whole history and no reader ever sees an unfilled balance.

ALTER TABLE members ADD COLUMN balance INTEGER NOT NULL DEFAULT 0;

-- groups.version when the balances were last compared with the full history. NULL: never filled.
ALTER TABLE groups ADD COLUMN balance_version INTEGER;
ALTER TABLE groups ADD COLUMN balances_checked_at INTEGER;
-- Empty once every group is filled, so looking for work costs nothing.
CREATE INDEX idx_groups_unfilled ON groups(id) WHERE balance_version IS NULL;

-- The second guard: NULL here aborts an expense write that left the group's balances not adding up to zero.
ALTER TABLE mutations ADD COLUMN balanced INTEGER NOT NULL DEFAULT 1;

-- The ledger, newest first: a page of history can start anywhere in it.
CREATE INDEX idx_expenses_ledger ON expenses(group_id, spent_on DESC, created_at DESC, id DESC) WHERE deleted_at IS NULL;
