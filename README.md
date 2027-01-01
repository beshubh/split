<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo-light.svg" alt="split" height="100">
  </picture>
</h1>

Split expenses with friends. `split` is an installable web app for phones, tablets, and desktops that works offline, runs on Cloudflare's free plan, and has an MCP server (OAuth, read-only or read-write) so an AI assistant can log expenses and check balances for you.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/preview-dark.png">
  <img src=".github/assets/preview-light.png" alt="A group in split on a desktop: expenses by day, everyone's balance, and the fewest payments that settle it">
</picture>

- **Local-first.** Every balance and each group's newest entries live in IndexedDB; older entries load as you scroll and stay. Changes apply immediately, queue in an outbox, and sync when the network returns. Concurrent edits to the same expense surface a conflict choice so neither edit is dropped.
- **Exact money.** Amounts use integer minor units everywhere. Splits always net to zero, debts simplify to the fewest payments, and INR settlements generate UPI payment links.
- **Multi-currency.** Expenses accept 166 currencies with automatic or custom exchange rates, stored in the group currency alongside the original amount.
- **Invite-only.** Admins manage the Google account allowlist from `/admin`.
- **MCP support.** Includes an authenticated MCP server at `/mcp` with OAuth discovery for AI clients.
- **Small.** `bun run budgets` enforces limits of 60 KB gzipped JS, 10 KB gzipped CSS, and 40 KB fonts (measured at 46.3 KB JS, 7.8 KB CSS, and 10.6 KB fonts).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/phone-dark.png">
  <img src=".github/assets/phone-light.png" alt="split on a phone: home, adding an expense, and settling up">
</picture>

## Stack

| Layer | Choice |
|---|---|
| API and static files | One Cloudflare Worker using TypeScript and [Hono](https://hono.dev), serving `dist/client` as static assets |
| Database | Cloudflare D1 (SQLite) with raw SQL in `worker/db.ts` |
| App | Vite, Preact, `@preact/signals`, `idb`, and `vite-plugin-pwa` |
| Auth | Google OAuth (PKCE, state, and nonce) with a signed session cookie |
| Tooling | Bun for local scripts, Wrangler, `@cloudflare/vite-plugin`, Vitest with the Workers pool, and Playwright |

## Project layout

```
shared/      Pure logic shared by client and worker (money, splits, balances, rules, FX, types)
worker/      Worker routes (index.ts), SQL (db.ts), auth, email digests, FX, and MCP OAuth
web/src/     Client store (IndexedDB, outbox, sync, signals) and Preact UI screens
migrations/  D1 SQL migrations (0001_init.sql through 0005_mcp_oauth.sql)
tests/       Unit tests (Node), API tests (workerd with D1), and Playwright e2e tests
scripts/     Font subsetting, icons, README images (brand.mjs), size budgets, and benchmarks
```

## Setup

You need Bun, Node 22 or newer, and a Cloudflare account.

```sh
bun install
npx playwright install chromium
npx wrangler login
```

### Database

Create the D1 database once, place its ID in `wrangler.jsonc` under `d1_databases[0].database_id`, and run the migrations.

```sh
npx wrangler d1 create split
bun run db:migrate
bun run db:migrate:remote
```

### Google sign-in

1. Open [Google Cloud Console](https://console.cloud.google.com/), go to **APIs and Services**, and open **OAuth consent screen**. Select External, name the app, and add the scopes `openid`, `email`, and `profile`.
2. Open **Credentials**, select **Create credentials**, and create a Web application OAuth client ID with these redirect URIs:
	- `https://<your-worker>.workers.dev/api/auth/callback`
	- `http://localhost:5173/api/auth/callback`
3. Put the client ID in `wrangler.jsonc` under `vars.GOOGLE_CLIENT_ID`.
4. Put the client secret in Wrangler for production:

	```sh
	npx wrangler secret put GOOGLE_CLIENT_SECRET
	```

5. For local development, create `.dev.vars` (gitignored):

	```
	DEV_AUTH=1
	GOOGLE_CLIENT_SECRET=...
	```

Set comma-separated admin emails in `wrangler.jsonc` under `vars.ADMIN_EMAILS`. Admins can add and remove allowed Google accounts on `/admin`.

### Optional secrets

Exchange rates use [Open Exchange Rates](https://openexchangerates.org/). Add `OXR_APP_ID` as a Worker secret for production or in `.dev.vars` for local development. Without it, localhost with `DEV_AUTH=1` uses a fixed rate table.

```sh
npx wrangler secret put OXR_APP_ID
```

Email digests send every 15 minutes through [Resend](https://resend.com/) via the cron trigger in `wrangler.jsonc`. Add `RESEND_API_KEY` as a Worker secret for production. Without it, no emails are sent.

```sh
npx wrangler secret put RESEND_API_KEY
```

After changing bindings in `wrangler.jsonc`, regenerate the `Env` types with `bun run types`.

## Develop

```sh
bun run dev
```

`bun run dev` starts Vite with the Worker in `workerd` and local D1 at `http://localhost:5173`.

- With `DEV_AUTH=1` in `.dev.vars` on localhost, `/api/auth/dev` enables name-only sign-in. On non-local hosts that route returns 404.
- Open `http://localhost:5173/?demo` to load sample groups in memory, or `/?demo=big` for a group with 2,000 expenses.
- Run `bun run preview` to serve the production build and service worker locally.

## Tests

```sh
bun run typecheck
bun run test
bun run test:e2e
bun run budgets
```

## Deploy

```sh
bun run db:migrate:remote
bun run deploy
```

Live at [split.funlabs.systems](https://split.funlabs.systems) and [split.shubhamkumar7051.workers.dev](https://split.shubhamkumar7051.workers.dev).

## Backup and restore

Export the production database to a SQL file:

```sh
npx wrangler d1 export split --remote --output backup-$(date +%F).sql
```

Restore an export into a new database:

```sh
npx wrangler d1 create split-restore
npx wrangler d1 execute split-restore --remote --file backup-YYYY-MM-DD.sql
```

D1 Time Travel can restore to any minute within the retention window (7 days on the free plan):

```sh
npx wrangler d1 time-travel restore split --timestamp <unix-or-iso>
```

## Credits

JetBrains Mono 2.304 (OFL 1.1) with the rupee glyph from Noto Sans Mono (OFL 1.1). See `web/public/fonts/README.txt`.
