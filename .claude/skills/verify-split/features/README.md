# split verification map

The maintained source for verifying what a user of split can do. Read this index, then use the matching feature file as the recipe. Each feature has a journey in `../journeys/` that `split-verify drive <journey>` runs.

## Baseline preconditions

- An instance from `split-verify up`: `http://localhost:5190` with its own fresh D1 under `.verify/<RUN>/state`, all migrations applied, no seed data.
- `split-verify doctor` reports `healthy`.
- `.dev.vars` has `DEV_AUTH=1`, so `signIn(page, name)` can make a fresh user through `/api/auth/dev`.
- Never drive an instance this run did not start: not 5173 (the developer's), not 5180 or 4180 (the e2e servers).

## Driving conventions

- Every journey creates its own people and groups with unique names. Never depend on another journey's data.
- Two people means two `browser.newContext()`, each signed in separately. Seeing the other person's change is the proof for anything shared.
- Prefer ids, ARIA labels and roles (`#amt`, `getByLabel("exact for bo")`, `getByRole("option")`) over text, and text over position.
- Wait on visible state (`expect(...).toContainText`), never fixed sleeps. Call `idle(page)` before reading the server.
- Money on screen is formatted (`₹4,520.00`). On the server it is integer minor units (`452000`).

## Proof and skip reporting

- `shot` after each meaningful action, and `record` what the server stored.
- Report a journey as verified only if `drive` printed `PASSED`.
- If an entry point can't be reached (no network for live rates, a missing precondition), report the command and the unmet precondition. Don't call it verified through another path.

## Feature entry contract

Each feature file has an H1, one paragraph of user-visible behaviour, then exactly: `Sub-features`, `How to get to it (user POV)`, `Driving it with split-verify`, `Gotchas`.

## Features

- [Groups and invites](./groups-invite.md): create a group and its currency, invite by link or code, join, people.
- [Expenses](./expenses.md): add with any split, edit, delete, history.
- [Multi-currency](./multi-currency.md): pay in another currency, conversion, overrides, foreign exact splits, refill on edit.
- [Settle up](./settle-up.md): suggested and custom payments that square balances.
- [Offline and sync](./offline-sync.md): changes made offline reach the server once and reach other people.

Not mapped yet: profile and UPI (`/me`), the admin allowlist (`/admin`), leaving or archiving a group, adding app users from suggestions, email notifications, and the MCP/OAuth endpoints.
