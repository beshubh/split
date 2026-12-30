-- Expenses paid in another currency. amount and expense_shares stay in the group's currency
-- (integer minor units), so balances and settling up never see a rate.
ALTER TABLE expenses ADD COLUMN orig_currency TEXT CHECK (orig_currency IS NULL OR length(orig_currency) = 3);
ALTER TABLE expenses ADD COLUMN orig_amount INTEGER CHECK (orig_amount IS NULL OR orig_amount > 0);
ALTER TABLE expenses ADD COLUMN fx_rate REAL CHECK (fx_rate IS NULL OR fx_rate > 0);

-- Open Exchange Rates, cached: a past date forever, "latest" for a few hours.
CREATE TABLE fx_rates (
  date        TEXT PRIMARY KEY,        -- YYYY-MM-DD, or 'latest'
  rates_json  TEXT NOT NULL,           -- {"EUR":0.92,...}, USD-based
  fetched_at  INTEGER NOT NULL
) WITHOUT ROWID;
