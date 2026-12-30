import { expect, type Page, test } from "./fixtures";
import { readFileSync, writeFileSync } from "node:fs";
import { addExpense, newGroup, signIn, waitIdle } from "./helpers";

const SW = new URL("../../dist/client/sw.js", import.meta.url);

/** Waits until the service worker has installed the app shell and controls the page. */
async function controlled(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

test("opens in airplane mode, with everything on it, and queues changes", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "goa");
  await addExpense(page, "1200", "dinner");
  await waitIdle(page);
  await controlled(page);

  await ctx.setOffline(true);
  // A cold open of a deep link, served entirely by the service worker.
  const res = await page.goto(`/g/${gid}`);
  expect(res?.fromServiceWorker()).toBe(true);
  await expect(page.locator(".entry", { hasText: "dinner" })).toBeVisible();
  await expect(page.locator(".status")).toHaveText(/offline/);
  // Fonts come from the precache too.
  expect(await page.evaluate(() => document.fonts.check('16px "split mono"'))).toBe(true);

  await addExpense(page, "300", "cab");
  await expect(page.locator(".entry.pending", { hasText: "cab" })).toBeVisible();
  await ctx.setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await waitIdle(page);
  await expect(page.locator(".entry.pending")).toHaveCount(0);
});

test("API calls are never answered from the cache", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  await controlled(page);
  await ctx.setOffline(true);
  const r = await page.evaluate(() => fetch("/api/me").then((x) => x.status, () => "network-error"));
  expect(r).toBe("network-error");
  // A navigation to an API path isn't given the app shell either.
  await ctx.setOffline(false);
  const res = await page.goto("/api/me");
  expect(res?.fromServiceWorker()).toBe(false);
  expect(res?.status()).toBe(200);
});

test("OAuth redirects, discovery and /mcp always reach the Worker, never the app shell", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  await controlled(page);
  const authorize = await page.goto("/oauth/authorize?client_id=nope&redirect_uri=https%3A%2F%2Fapp.example%2Fcb");
  expect(authorize?.fromServiceWorker()).toBe(false);
  expect(authorize?.status()).toBe(400);
  await expect(page.locator("h1")).toHaveText("unknown app");
  await page.goto("/");
  await controlled(page);
  const meta = await page.goto("/.well-known/oauth-authorization-server");
  expect(meta?.fromServiceWorker()).toBe(false);
  expect(((await meta!.json()) as { issuer: string }).issuer).toBe(new URL(page.url()).origin);
  await page.goto("/");
  await controlled(page);
  const mcp = await page.goto("/mcp");
  expect(mcp?.fromServiceWorker()).toBe(false);
  expect(mcp?.status()).toBe(405);
});

test("a new version waits for the tap, and never while a form is open", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "flat");
  await waitIdle(page);
  await controlled(page);

  // Ship a new version: the preview server serves dist/ live. (Chromium fetches the
  // service worker script outside Playwright's routing, so it has to change on disk.)
  const original = readFileSync(SW, "utf8");
  writeFileSync(SW, `${original}\n// next version ${Date.now()}`);
  try {
    await newVersion(page, gid);
  } finally {
    writeFileSync(SW, original);
  }
});

async function newVersion(page: Page, gid: string) {
  await page.goto(`/g/${gid}/add`);
  await page.fill("#amt", "250");
  // Once the server is serving it, the app's next update check finds it.
  await expect.poll(() => page.evaluate(() => fetch("/sw.js", { cache: "no-store" }).then((r) => r.text())), { timeout: 15_000 }).toContain("next version");
  // The preview server keeps the ETag it computed at start, so drop the browser's stored validator
  // or the update check gets a 304. (A real deploy changes the ETag.)
  await (await page.context().newCDPSession(page)).send("Network.clearBrowserCache");
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r?.update()));

  const bar = page.locator(".notice .btn");
  await expect(bar).toHaveText(/finish editing first/, { timeout: 20_000 });
  await expect(bar).toBeDisabled();
  // Still on the form, with what was typed.
  await expect(page.locator("#amt")).toHaveValue("250");

  await page.goBack();
  await expect(page.locator(".sheet")).toHaveCount(0);
  await expect(bar).toHaveText(/tap to reload/);
  const reloaded = page.waitForEvent("load");
  await bar.click();
  await reloaded;
  await expect(page.locator(".notice")).toHaveCount(0);
  await expect(page.locator(".top h1")).toBeVisible();
  // The new worker took over.
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !r?.waiting))).toBe(true);
}
