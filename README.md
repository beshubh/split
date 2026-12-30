# split

Split expenses with friends. An installable web app that feels native on iPhone and Android, opens instantly, works with no network, and runs entirely on Cloudflare's free plan.

```
┌─┐┌─┐┬  ┬┌┬┐
└─┐├─┘│  │ │
└─┘┴  ┴─┘┴ ┴
```

- **Local-first.** Everything lives in IndexedDB on the phone. Changes apply instantly, queue in an outbox, and sync when there's a connection. Two people editing the same expense get a choice ("keep mine" / "keep theirs"); nothing is silently dropped.
- **Exact money.** Integer minor units everywhere. ₹100 split three ways is 33.34 / 33.33 / 33.33 and always nets to zero. Debts are simplified to the fewest payments; settle up with a UPI link.
- **Invite-only.** Admins choose which Google accounts can sign in.
- **Small.** 35 KB of JavaScript and 3 KB of CSS, gzipped; 11 KB of fonts.

## Stack

| | |
|---|---|
| API and static files | One Cloudflare Worker: TypeScript + [Hono](https://hono.dev), serving `dist/client` as static assets |
| Database | Cloudflare D1 (SQLite), raw SQL, no ORM. `worker/db.ts` is the only file that touches it |
| App | Vite + Preact + `@preact/signals`, `idb`, `vite-plugin-pwa` |
| Auth | Google sign-in (PKCE + state + nonce), then our own session cookie |
| Tooling | Bun (installs and scripts only: production runs on `workerd`), wrangler, `@cloudflare/vite-plugin`, vitest with the Workers pool, Playwright |

```
shared/      pure logic used by both sides: money, splits, balances, simplify, validation, API types
worker/      index.ts (routes), auth.ts (Google + sessions), db.ts (all SQL)
web/src/     store/ (IndexedDB, outbox, sync, signals), ui/ (screens), main.tsx
migrations/  D1 schema
tests/       unit/ (node), api/ (inside workerd with a real D1), e2e/ (Playwright)
scripts/     icons, font subsetting, size budgets, CPU benchmark
```

## Setup

You need Bun, Node 22+ and a Cloudflare account.

```sh
bun install
npx playwright install chromium        # for the e2e tests
npx wrangler login
```

**Database.** Create it once, put its id in `wrangler.jsonc` (`d1_databases[0].database_id`), then migrate:

```sh
npx wrangler d1 create split
bun run db:migrate            # local
bun run db:migrate:remote     # production
```

**Google sign-in.**

1. In [Google Cloud Console](https://console.cloud.google.com/), go to **APIs & Services → OAuth consent screen**. Choose External, set the app name, and add the scopes `openid`, `email` and `profile`. Add test users, or publish the app.
2. **Credentials → Create credentials → OAuth client ID → Web application.** Authorized redirect URIs:
   - `https://<your-worker>.workers.dev/api/auth/callback`
   - `http://localhost:5173/api/auth/callback`
3. Put the client ID (it isn't secret) in `wrangler.jsonc` under `vars.GOOGLE_CLIENT_ID`.
4. The client secret never goes in the repo:
   ```sh
   npx wrangler secret put GOOGLE_CLIENT_SECRET     # production
   ```
   and for local dev, in `.dev.vars` (gitignored):
   ```
   DEV_AUTH=1
   GOOGLE_CLIENT_SECRET=...
   ```

**Who can sign in.** Sign-in is invite-only. The admins in `vars.ADMIN_EMAILS` (comma-separated, case doesn't matter) can always sign in and can't be removed. On the **admin** page they add or remove other Google accounts (table `allowed_emails`, migration `0002`). Removing someone signs them out on every device at once. An account that isn't on the list gets no user row and no session: the login screen names it and offers "try another google account", keeping the page they were going to (such as a group invite link). The localhost dev login skips the list.

**Exchange rates.** An expense can be paid in any of 163 currencies (every everyday currency [Open Exchange Rates](https://openexchangerates.org/) quotes; precious metals and crypto are left out). The Worker fetches USD-based rates with your app id, which is a secret; the free plan is enough:

```sh
npx wrangler secret put OXR_APP_ID      # production
```

and for local dev, `OXR_APP_ID=...` in `.dev.vars`. Without one, localhost with `DEV_AUTH=1` uses a fixed table (1 EUR = ₹100, 1 JPY = ₹0.55), and the API tests always do. Rates are kept in D1 (table `fx_rates`, migration `0003`): a past day's for good, the latest for 6 hours, so each day costs one upstream request. If the upstream fails, the newest kept rates are served marked stale. Phones keep the latest rates and recent days, so converting works offline. Amounts and shares are always stored in the group's currency; the original currency, amount and rate are kept alongside for display and editing. Anyone can override the rate, or type the total from their card statement.

**Email notifications.** People on the app get an email when someone adds them to a group, or adds an expense or settlement they're on, but never for their own changes. These go out in one digest per person every 15 minutes, from a Cron Trigger (`triggers.crons` in `wrangler.jsonc`). Events queue in `email_queue` (migration `0004`) inside the same guarded D1 batch as the change, so a rejected or replayed mutation never queues one. Right before sending, the Worker drops events for anyone who turned emails off, can't sign in any more, or has left the group, and for expenses since deleted. It sends with [Resend](https://resend.com/)'s HTTP API from `split@funlabs.systems`, which must be a verified sender domain there:

```sh
npx wrangler secret put RESEND_API_KEY  # production
```

Without a key (local dev, and always in tests) nothing is ever sent and the queue is left alone. A failed send is retried on the next run, up to 5 attempts; a deterministic `Idempotency-Key` means a retry can't send twice. Every digest has a link to `/me`, where the switch lives, and a one-click unsubscribe link (RFC 8058) signed with a key derived from `GOOGLE_CLIENT_SECRET`. Opening the link only asks; the POST is what turns emails off. Adding someone to the allowlist also sends them a one-time invite email.

After changing bindings, regenerate the `Env` types with `bun run types`.

## Develop

```sh
bun run dev        # http://localhost:5173: Vite + the Worker in workerd + local D1
```

- **Dev login.** With `DEV_AUTH=1` in `.dev.vars` *and* a localhost host, the login screen offers a name-only sign-in (`/api/auth/dev`). Anywhere else that route is a 404, and a test checks this.
- **Fake data.** `http://localhost:5173/?demo` loads a few groups in memory; `?demo=big` adds a group with 2,000 expenses. Nothing is saved or sent. It only works on localhost.
- `bun run preview` serves the production build (service worker included) on workerd.

## Tests

```sh
bun run typecheck
bun run test          # unit + property tests (fast-check) and API tests inside workerd with D1
bun run test:e2e      # Playwright: the dev server, plus the production build for the PWA and speed tests
bun run budgets       # build, then fail if JS > 60 KB gz, CSS > 10 KB gz or fonts > 40 KB
```

The API tests include, for every route, a request from a stranger and from a former member (404, never 403, so group ids don't leak); mutation replay; and stale-version conflicts. The allowlist tests run the real Google callback, with Google's token endpoint stubbed. They cover: turned-away accounts and the `next` and email they carry; case-insensitive matching; admins can't be removed; revoking ends every session; and the admin routes return 404 to everyone else. The e2e tests cover:

- two people in one group seeing each other's changes within 20 s
- the ₹100 / 3 split netting to zero
- offline: add three expenses, edit one, add-then-delete another, kill the app, reconnect. Each change reaches the server exactly once (edits fold into unsent creates)
- the conflict choice, with neither side's edit lost
- a sync running while profile and member changes are still queued doesn't undo them
- an edit whose create the server refused parks instead of blocking the queue
- euro and yen expenses in a rupee group (an exact split in euros, a card-statement total), seen by the other person, reopened for editing, and converted offline
- opening in airplane mode from the service worker; `/api/` never served from cache
- the update bar: waits for a tap, disabled while a form is open
- warm start and scrolling with 2,000 expenses
- **every feature, end to end** (`groups`, `join`, `expenses`, `settle`, `profile` specs), checked against what D1 holds:
  - groups: create, rename, archive, leave, invite codes; people: add, remove, claim, rejoin
  - joining: by link signed in or out, by typed code or pasted link; already a member on an unsynced device; switching Google accounts without signing out
  - expenses: all four split modes, another payer, dates, edit, delete, history
  - settling up: suggested and custom payments, the UPI round trip, editing and deleting a payment
  - profile and UPI propagation, the email notifications switch, `/unsubscribe` links, sign-out, admin revocation, `/privacy`, back navigation

Every e2e test also fails on any uncaught error or `console.error` in any page (`tests/e2e/fixtures.ts`).

## Deploy

```sh
bun run db:migrate:remote    # when there are new migrations
bun run deploy               # vite build && wrangler deploy
```

Live at <https://split.funlabs.systems> (and <https://split.shubhamkumar7051.workers.dev>).

## Backup and restore

```sh
# Full export of the production database (schema + data) to a SQL file.
npx wrangler d1 export split --remote --output backup-$(date +%F).sql

# Restore into a fresh database:
npx wrangler d1 create split-restore
npx wrangler d1 execute split-restore --remote --file backup-YYYY-MM-DD.sql
```

D1 Time Travel can also restore the database to any minute in the last 7 days on the free plan (30 on paid): `npx wrangler d1 time-travel restore split --timestamp <unix-or-iso>`.

## Performance

Budgets, measured by `bun run budgets` and `tests/e2e/perf.prod.spec.ts`:

| | budget | measured |
|---|---|---|
| JavaScript (gzip, every chunk the page can load) | 60 KB | 35.2 KB (main bundle 30.7 KB) |
| CSS (gzip) | 10 KB | 3.3 KB |
| Fonts (two weights, subset) | 40 KB | 10.6 KB |
| Warm start, CPU throttled 4x, 2,000 expenses | < 500 ms | 77 ms median to first frame with data (43 ms unthrottled) |
| Ledger scrolling, 2,000 expenses | 60 fps | 60.0 fps, p95 frame 16.8 ms, 0 long frames, 18 rows in the DOM |

The warm-start and scroll figures are from headless Chromium on an Apple-silicon laptop. 4x throttling of a fast laptop is still quicker than a budget Android phone, so check on a real one too (checklist below).

**Worker CPU on `/sync`** (free plan limit: 10 ms per request). Production, a full page of 200 expenses (151 KB response), CPU time from `wrangler tail`:

| run | n | p50 | p95 | max |
|---|---|---|---|---|
| Steady state | 116 | 3 ms | **5 ms** | 6 ms |
| Starting 20 s after a deploy, while new isolates start up | 59 | 3 ms | 14 ms | 19 ms |

Most syncs carry far less than a full page. The JSON for members and expenses is built inside SQLite and passed through untouched, so the Worker's own work is a session lookup and a string concatenation. To reproduce:

```sh
bun scripts/seed-bench.ts <token> > seed.sql && npx wrangler d1 execute split --remote --file seed.sql
scripts/bench.sh https://<your-worker>.workers.dev <token> 100
```

Then delete the bench user (email `bench@example.invalid`) and its session, group and expenses.

**Free plan headroom.** An open app syncs every 20 s only while a group is on screen, plus once on open, on returning to the foreground, and after sending changes. Someone using it for 10 minutes a day makes roughly 50 requests, so the 100,000 requests a day cover on the order of 2,000 daily users. An idle sync reads only the person's own member and group rows.

## How sync works

- Every change is applied to the signals (so the UI updates in the same frame), then written to IndexedDB **together with** its outbox entry, in one transaction.
- The outbox sends in order, one tab at a time (Web Locks), backing off from 1 s to 60 s. Each entry carries a client-generated `mutation_id`: a replay returns the stored result instead of applying twice.
- Edits fold into queued entries that were never sent: an edit merges into an unsent create, and a delete cancels it. An edit queued behind an unconfirmed create gets its `base_version` from the create's result at send time.
- A `409` (someone else changed it first) or a rejection parks the change as a conflict. The expense keeps this device's version, marked, until the person picks.
- Sync pulls everything newer than each group's cursor, 200 expenses per page. It runs on open, after the outbox empties, and every 20 s while a group is visible. Coming back online or to the foreground sends first; the pull follows. Server data never overwrites a record with unsent local changes.
- Logging out deletes everything on the device; the app warns first if changes haven't synced.

## Real-phone checklist

Do this on a real iPhone (Safari) and a real Android phone (Chrome) before calling a release done.

- [ ] **Install.** Android: the "install" button on the home screen works, and the icon looks right in a circle and a squircle. iPhone: Share → Add to Home Screen; the icon has no white edges; the status bar blends in.
- [ ] **Sign in** with Google from the installed app, and come back signed in.
- [ ] **Airplane mode.** Close the app fully, turn on airplane mode, and open it: your groups and balances show. Add an expense: it shows as waiting. Turn the network on: it syncs once (check from the other phone).
- [ ] **Speed.** Adding an expense takes under 5 s: tap `+ add`, the number keyboard is already up, type the amount and a description, save.
- [ ] **Keyboard.** The sheet stays above the keyboard; nothing jumps; inputs don't zoom on iPhone.
- [ ] **Edges.** Nothing sits under the notch, the Dynamic Island or the home indicator, in portrait and with large text.
- [ ] **Back.** Android back and the iPhone edge swipe close a sheet first, then go back a screen; scroll position is kept.
- [ ] **Two phones.** A change on one shows on the other within 20 s while the group is open.
- [ ] **Conflict.** Edit the same expense on both, one offline; reconnect; the offline phone asks which to keep.
- [ ] **Invite.** Share the invite link to a friend's iPhone: Safari shows the code, which works in their home-screen app. Claiming a name keeps its history.
- [ ] **Settle up.** The UPI button opens a UPI app with the amount and note filled in; coming back asks "did it go through?".
- [ ] **Scrolling** a long group is smooth; light and dark mode both read well; Reduce Motion turns off the transitions.
- [ ] **Update.** After a deploy, the "new version" bar appears; it waits while a form is open.
- [ ] **Log out** with unsynced changes: it warns first.

## Not in v1

Receipt photos, push notifications, more than one currency in a group, recurring expenses, email or SMS, charts.

## Credits

JetBrains Mono (OFL), with the ₹ glyph from Noto Sans Mono (OFL). See `web/public/fonts/README.txt`.
