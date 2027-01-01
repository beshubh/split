---
name: verify-split
description: Drive the real split app (Splitwise-like PWA, Hono Worker + D1, Preact UI) in a browser to prove a change works the way a user sees it. Starts an isolated dev instance with its own port and its own fresh local D1, runs Playwright journeys as real users (dev login, two people, offline), and keeps screenshots, ARIA snapshots and server-side JSON as evidence. Reach for it after changing anything user-facing (expenses, groups, invites, settle up, multi-currency, sync) and before saying it works.
---

# Verify split

split is a mobile-first PWA. The surface a user touches is the web UI; everything goes through `/api/*` on the same origin. This skill launches a **separate** instance (port 5190, its own D1 under `.verify/`) so it never touches the developer's `bun run dev` (5173), the e2e servers (5180 dev, 4180 prod preview) or their shared `.wrangler/state` database.

Every command below runs from the repo root. The helper is `.claude/skills/verify-split/bin/split-verify`; run it with no arguments for usage.

## Launch

```sh
.claude/skills/verify-split/bin/split-verify up            # or: up --port 5191
```

What it does:
- creates `.verify/run-YYYYMMDD-HHMMSS/`;
- applies every migration to a fresh local D1 there (`wrangler … --persist-to`, under Node);
- starts `vite dev` with `SPLIT_STATE_DIR` pointing at that state (`vite.config.ts` honours it);
- waits until the instance is **usable**: the app shell HTML renders *and* the Worker answers `GET /api/me` with 401.

It prints `ready at http://localhost:5190` and `RUN=<name>`. `.verify/latest` points at the newest run, and every later command defaults to it.

Preconditions (`up` checks them and refuses if missing):
- `.dev.vars` has `DEV_AUTH=1`. That turns on the name-only dev login at `/api/auth/dev`, which only works on localhost.
- `node_modules` is installed.
- The port is free. If it isn't, `up` names the pid holding it and stops; pass `--port`.

There is no seed data. Journeys create their own users (unique emails) and groups (names suffixed with `Date.now()`), starting from an empty D1.

## Doctor

Run it first, and again whenever anything looks off. It is read-only:

```sh
.claude/skills/verify-split/bin/split-verify doctor [RUN]
```

It checks:
- the recorded server pid is alive and owns the port;
- the shell renders;
- `/api/me` → 401;
- the run's own D1 file exists;
- `DEV_AUTH=1` is still set.

It prints the git rev at launch and the checkout's rev now. Vite serves the working tree live, so a newer rev only matters for migrations: after pulling a new migration, `down` and `up` again. It also says whether exchange rates are live (`OXR_APP_ID` in `.dev.vars`) or the fixed dev table. `drive` refuses to run if the doctor fails.

## Drive

```sh
.claude/skills/verify-split/bin/split-verify drive <journey> [RUN]
```

This runs `.claude/skills/verify-split/journeys/<journey>.spec.ts` with Playwright against the instance, as a Pixel 7 Chromium. Shipped journeys, one per feature in [`features/`](features/README.md):

| journey | proves |
| --- | --- |
| `groups-invite` | create a group in another currency, invite link, second person joins, appears in people |
| `expenses` | add (equal split), edit, delete; balance and history follow; server rows match |
| `multi-currency` | EUR in an INR group: picker search, converted line, card-total override, exact split in euros, other person sees it, reopen refills |
| `settle-up` | suggested payment squares both people (checked on the server) |
| `home-wide` | home across groups at every width, settling a debt from home, offline in the narrow sidebar |
| `admin-invites` | two people ask for access; the admin approves one and rejects the other; the admin screen at every width |
| `friends` | one person across two groups nets to one amount; their page, by group and both of you; paying from there squares that group; the list at every width |
| `offline-sync` | add while offline (status `offline · 1`), reconnect, reaches the server exactly once, other person sees it |

To prove something new, add a journey file in `journeys/` (it must end in `.spec.ts`) and import:
- `test`/`expect` from `../../../../tests/e2e/fixtures`. This is the repo's console guard: any `console.error` or page error fails the run.
- The UI helpers from `../../../../tests/e2e/helpers`:
  - `signIn(page, name)`: dev login as a fresh user;
  - `newGroup`, `groupWith(page, name, ["bo"])`;
  - `inviteCode`, `join(page, code)`;
  - `addExpense`, `startExpense`, `openPart(page, "split" | "payer" | "date")`, `chip`;
  - `serverGroup(page, gid)`: the server's view through `/api/sync`, using that page's session;
  - `apiFrom(page, method, path, body)`.
- `shot`, `record`, `idle` from `./proof`.

Two people means two `browser.newContext()`, each with its own `signIn`.

Stable handles (prefer these over text and position):
- **Amounts and forms:**
  - amount `#amt`, description `#desc`;
  - save `btn(page, "save")` (its text is `save ₹…`);
  - close a sheet with `.sheet-head .btn.glyph`.
- **Expense sentence parts:** `.tok[data-part=payer|split|date|fx]`. Split modes are `.pick` with text `equally|exact|percent|shares`; per-person inputs have labels `exact for you`, `exact for bo`, and so on.
- **Currency:**
  - the button by the amount has role button, name `paid in INR: change currency`;
  - the search box has label `search currencies`;
  - rows have role `option`;
  - the conversion line is `.fx-line` (its total is `.fx-line b`);
  - overrides are `#fx-rate`, `#fx-total`.
- **Group screen:**
  - header `.top h1`, members `.tags-ppl`, balance `.hero`;
  - ledger rows `.entry` (filter with `{ hasText }`);
  - add with `btn(page, "+ add")`, then `btn(page, "settle up")`, `btn(page, "people + invite")`.
- **People and invites:**
  - invite URL `.invite-box .url` (no scheme);
  - person rows `.kv.person`;
  - join button `.btn.primary` with text `join <group>`;
  - add by name: `#addname` then `btn(page, "add")`.
- **Settle:** suggestion rows `a.row` (e.g. `you → bo`), amount `#pay-amt`, `btn(page, "record payment")`.
- **Status:** `.layer.active .status` (`ok`, `offline · N`, `N waiting`, `syncing`, `retrying`, `N conflicts`, `signed out`).
- **Wider screens** (`desktop-layout`, `home-wide`): from 768 px a sidebar `.side` lists the groups (`.side .row.grp`, the open one `.on`), `.side .nav` has home and, for admins, admin with a count (`.side-admin .cnt`), "+ new group" is in `.side-foot`, and the status is only `.side .status`. Home doesn't list the groups there: it has `.debt` rows (panes `you owe` and `owed to you`) and entries from every group (`.home .entry`, the group in `.where`). From 1200 px home and groups have a third column `.aside`, the group ledger is one line an entry (`.ledger-head`, cells `.entry .pay`, `.entry .tot`), sheets open as a right-hand drawer, and settle up's payment form is inline (`.pay-inline`). The phone helper `btn(page, "+ new group")` assumes the phone layout.
- **Friends** (`friends`): on a phone a tab of home (`.tabs .pick`), from 768 px the sidebar's `friends`. Rows are `.fr`, settled people are behind `.settled-key`, the search is `.find input`. One friend: totals in `.net`, groups in `.debt` (each opens its payment), shared entries `.tog .e`. From 1200 px they open in `.aside`, not on a screen of their own.
- **Long groups:** a device holds the newest 30 entries of a group and fetches more as `main.scroll` nears its end (`.older` while it does, or why it can't). Scroll before expecting an old `.entry`; balances never wait for them.
- **Admin and app invites** (`admin-invites`): requests `.req`, allowed accounts `.access .kv`, the link `.invite-url`. A guest's pages are one pane in `.gate`, with an `h1.lead`.
- **Routes:** `/`, `/friends`, `/friends/<id>`, `/g/<id>`, `/g/<id>/info`, `/g/<id>/settle`, `/g/<id>/activity`, `/g/<id>/e/<eid>`, `/join/<code>`, `/me`, `/admin`.

## Evidence

Each `drive` writes to `.verify/<RUN>/evidence/<journey>-<HHMMSS>/`:
- `NN-<label>.png` plus `NN-<label>.aria.yml` from `shot(page, label)`: the screen and its ARIA tree right after a user action;
- `NN-<label>.json` from `record(label, value)`: a value read back from the server, i.e. the side effect behind the screen;
- `playwright.txt` (the run log), and `playwright/<test>/trace.zip` plus a final screenshot for every test. Open the trace with `npx playwright show-trace <path>`.

`down` also moves `server.log` and `migrate.log` into `evidence/`.

Proof standards:
- Drive the real user path: taps, typing and navigation through the UI as a person would. Use `apiFrom`/`serverGroup` only to **read back** the result; never to make the change being proven.
- Capture the action and the resulting state with a `shot` after each step that matters, not only at the end.
- Verify side effects. `record` what the server stored (amounts in minor units, shares summing to the amount, `orig_currency`/`fx_rate`). For changes that should reach someone else, check a second user's context.
- Mocks: none. The only external system is Open Exchange Rates. With `OXR_APP_ID` in `.dev.vars` the instance uses live rates and needs internet; without it, localhost uses a fixed table (1 EUR = ₹100, 1 JPY = ₹0.55). Journeys must not hard-code a live rate: read it from `.fx-line`, or override it (as `multi-currency` does with the card total).
- For extra certainty, read the run's D1 directly (read-only):
  `sqlite3 -readonly "$(find .verify/latest/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)" "select description, amount, orig_currency, fx_rate from expenses"`.

Report a journey as passed only when `drive` prints `PASSED` (exit 0). On failure it prints `FAILED`, exits 1, and leaves the trace.

## Cleanup

```sh
.claude/skills/verify-split/bin/split-verify down [RUN]
.claude/skills/verify-split/bin/split-verify runs          # what exists, what's up
```

`down` kills the recorded vite pid and the child processes it recorded beforehand (workerd, esbuild): only what `up` started, never by name. It then deletes `.verify/<RUN>/state` (the D1) and the pid file, and keeps `evidence/`. If something else is still listening on the port it warns and leaves it alone. Run `down` after every failed `up` or `drive` iteration too. `.verify/` is gitignored; delete old runs' evidence by hand when nobody needs it.

## Not covered here (other surfaces)

- **The production build and service worker** (install, offline app shell, update bar): `tests/e2e/pwa.prod.spec.ts` and `perf.prod.spec.ts`, served by `vite preview` on 4180. The dev instance has no service worker, so a cold offline reload of a page fails there. Go offline only after the page has loaded, as `offline-sync` does.
- **Google sign-in:** needs real Google, so use the dev login instead. The callback is tested with a stub in `tests/api` and `tests/e2e/oauth.spec.ts`.
- **Email notifications and the MCP server / OAuth 2.1 endpoints (`/mcp`, `/oauth/*`, `/.well-known/*`):** reachable on the instance with `curl`, but no journey is mapped yet.
- **The API alone:** `tests/api` (vitest inside workerd) is faster for pure server behaviour.
