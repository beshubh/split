import { APP_NAME } from "../shared/constants";

const CONTACT = "shubh@funlabs.systems";

/**
 * Public, server-rendered privacy policy for /privacy.
 * Served directly as HTML so it loads without signing in and works for crawlers
 * (including Google OAuth verification) without requiring JavaScript.
 */
export const PRIVACY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>privacy — ${APP_NAME}</title>
    <meta name="description" content="Privacy policy for ${APP_NAME}." />
    <meta name="color-scheme" content="dark light" />
    <meta name="theme-color" content="#0f100e" media="(prefers-color-scheme: dark)" />
    <meta name="theme-color" content="#f5f3ec" media="(prefers-color-scheme: light)" />
    <link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32.png" />
    <style>
      @font-face { font-family: "split mono"; src: url("/fonts/mono-400.woff2") format("woff2"); font-weight: 400; font-display: swap; }
      @font-face { font-family: "split mono"; src: url("/fonts/mono-700.woff2") format("woff2"); font-weight: 700; font-display: swap; }
      :root {
        --bg: #0f100e; --fg: #e7e4da; --dim: #8f8d85; --line: #2b2c28; --accent: #e3b55b;
        --mono: "split mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        color-scheme: dark;
      }
      @media (prefers-color-scheme: light) {
        :root { --bg: #f5f3ec; --fg: #1c1c1a; --dim: #5c5b55; --line: #d6d3c8; --accent: #87560a; color-scheme: light; }
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg); color: var(--fg); font: 400 15px/24px var(--mono); font-variant-ligatures: none; }
      main { max-width: 640px; margin: 0 auto; padding: calc(env(safe-area-inset-top, 0px) + 24px) 16px calc(env(safe-area-inset-bottom, 0px) + 48px); }
      h1 { font-size: 18px; font-weight: 700; margin: 16px 0 4px; }
      h2 { font-size: 14px; font-weight: 700; color: var(--dim); margin: 28px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
      p, ul { margin: 10px 0; }
      ul { padding-left: 20px; }
      li { margin: 6px 0; }
      a { color: var(--accent); text-underline-offset: 3px; }
      .dim { color: var(--dim); }
      .back { display: inline-block; text-decoration: none; padding: 6px 0; }
      .back::before { content: "< "; color: var(--dim); }
    </style>
  </head>
  <body>
    <main>
      <a class="back" href="/">back to ${APP_NAME}</a>
      <h1>privacy policy</h1>
      <p class="dim">${APP_NAME} · last updated december 2026</p>
      <p>${APP_NAME} is a small, invite-only expense splitter for friends. It stores only what is needed to split expenses and sync them across your devices.</p>

      <h2>what ${APP_NAME} stores</h2>
      <ul>
        <li><strong>Google account info:</strong> when you sign in with Google, we store your Google account ID, name, and email address. We do <strong>not</strong> store your Google profile picture, Google password, or OAuth access/refresh tokens.</li>
        <li><strong>Optional UPI ID:</strong> if you choose to enter a UPI ID in your profile so friends can pay you, we store that too.</li>
        <li><strong>Groups and expenses:</strong> group names, currencies, invite codes, member names, expenses, settlements, split details, and group edit history.</li>
        <li><strong>Sessions and invite access:</strong> a hashed (SHA-256) session cookie to keep you signed in, and the invite-only email allowlist.</li>
        <li><strong>Offline copy on your device:</strong> your groups, members, expenses, and pending offline edits are cached in your browser's IndexedDB so ${APP_NAME} opens instantly and works offline. Signing out deletes this local copy.</li>
      </ul>

      <h2>why we store it</h2>
      <p>Strictly to run ${APP_NAME}: authenticating your sign-in, checking invite-only access, syncing groups and expenses between your devices and group members, calculating balances and settlements, and working offline. There are no ads, no third-party analytics or tracking, and your data is never sold or shared for marketing.</p>

      <h2>who can see it</h2>
      <ul>
        <li><strong>Other members of your groups</strong> can see your display name, your optional UPI ID (if set), and the expenses, settlements, and history in groups you share with them.</li>
        <li><strong>Everyone who can sign in to ${APP_NAME}</strong> can see your display name and email address, so they can find you and add you to a group directly. You can leave any group once you're settled up.</li>
        <li><strong>App administrators</strong> can see the invite-only email allowlist to manage who has access.</li>
        <li><strong>Infrastructure:</strong> data is stored on Cloudflare (Cloudflare Workers and Cloudflare D1) and locally on your device.</li>
      </ul>

      <h2>deleting your data</h2>
      <p>To delete your account and associated data, email <a href="mailto:${CONTACT}">${CONTACT}</a> from the email address on your account. You can also clear all local data from your device at any time by signing out inside ${APP_NAME}.</p>
    </main>
  </body>
</html>
`;
