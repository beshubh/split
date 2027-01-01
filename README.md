<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo-light.svg" alt="split" height="100">
  </picture>
</h1>

`split` is an offline-capable web app for splitting expenses with friends and groups. Built on Cloudflare Workers and D1, it supports multi-currency tracking, debt simplification, invite-only Google sign-in, and an authenticated MCP server for AI assistants.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/preview-dark.png">
  <img src=".github/assets/preview-light.png" alt="split desktop view">
</picture>

## Features

- **Offline-first PWA:** Installable on phones, tablets, and desktops with automatic sync when reconnected.
- **Simplified settlements:** Tracks balances across groups and friends, reducing debts to the fewest payments.
- **Multi-currency:** Record expenses in any currency with automatic or custom exchange rates.
- **Invite-only access:** Admins manage the allowed Google accounts from `/admin`.
- **MCP server:** Exposes an OAuth-authenticated endpoint at `/mcp` so AI assistants can read balances and log expenses.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/phone-dark.png">
  <img src=".github/assets/phone-light.png" alt="split mobile view">
</picture>

## Local Setup

### Prerequisites

- [Bun](https://bun.sh/)
- Node.js 22+

### Install and run

1. Install dependencies and apply local database migrations:

   ```sh
   bun install
   bun run db:migrate
   ```

2. Create a `.dev.vars` file in the project root:

   ```env
   DEV_AUTH=1
   GOOGLE_CLIENT_SECRET=your-google-client-secret

   # Optional
   # OXR_APP_ID=your-open-exchange-rates-app-id
   # RESEND_API_KEY=your-resend-api-key
   ```

   With `DEV_AUTH=1`, local sign-in works without configuring Google OAuth. To test Google sign-in locally, add `http://localhost:5173/api/auth/callback` as an authorized redirect URI in your Google OAuth client.

3. Start the development server:

   ```sh
   bun run dev
   ```

   The app will be available at `http://localhost:5173`.

## Deployment

`split` deploys as a single Cloudflare Worker backed by Cloudflare D1.

1. Authenticate Wrangler and create a D1 database:

   ```sh
   npx wrangler login
   npx wrangler d1 create split
   ```

2. Update `wrangler.jsonc`:
   - Set `d1_databases[0].database_id` to the ID returned by Wrangler.
   - Update `routes` with your custom domain (or remove `routes` to use `workers.dev`).
   - Set `vars.GOOGLE_CLIENT_ID` to a Google Cloud Web OAuth client ID with `https://<your-domain>/api/auth/callback` configured as an authorized redirect URI.
   - Set `vars.ADMIN_EMAILS` to a comma-separated list of admin email addresses.

3. Configure Worker secrets:

   ```sh
   npx wrangler secret put GOOGLE_CLIENT_SECRET

   # Optional: live FX rates (Open Exchange Rates) and email digests (Resend)
   npx wrangler secret put OXR_APP_ID
   npx wrangler secret put RESEND_API_KEY
   ```

4. Apply remote database migrations and deploy:

   ```sh
   bun run db:migrate:remote
   bun run deploy
   ```

## Backup and Restore

Export the remote D1 database to a SQL file:

```sh
npx wrangler d1 export split --remote --output backup-$(date +%F).sql
```

Restore an export into a new database:

```sh
npx wrangler d1 create split-restore
npx wrangler d1 execute split-restore --remote --file backup-YYYY-MM-DD.sql
```

Restore to a specific point in time using D1 Time Travel:

```sh
npx wrangler d1 time-travel restore split --timestamp <unix-or-iso>
```

## License

[MIT](LICENSE)
