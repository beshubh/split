import type { AccessLink } from "../../shared/api";
import type { Browser } from "@playwright/test";
import { expect, type Page, test } from "./fixtures";
import { active, apiFrom, btn, signIn } from "./helpers";

const ADMIN = "shubh@funlabs.systems";

async function signInAdmin(page: Page) {
  await page.goto(`/api/auth/dev?email=${encodeURIComponent(ADMIN)}&name=shubh&next=/admin`);
  await expect(page.locator("#allow")).toBeVisible();
}

async function linkFrom(page: Page, name: string): Promise<AccessLink> {
  await signIn(page, name);
  return apiFrom<AccessLink>(page, "POST", "/access-links");
}

async function guestWaits(browser: Browser, token: string) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const name = `guest${Date.now()}`;
  await page.goto(`/invite/${token}`);
  await page.fill("[aria-label='dev name']", name);
  await btn(page, "dev sign in").click();
  await expect(page).toHaveURL(/\/waiting$/);
  await expect(page.getByRole("heading", { name: "waiting for approval." })).toBeVisible();
  return { ctx, page, email: `${name}@dev.local` };
}

const requestRow = (page: Page, email: string) => page.locator("section[aria-label^='waiting for approval'] .req", { hasText: email });

test("anyone signed in makes an invite link on /me, with a live countdown", async ({ page }) => {
  await signIn(page, "asha");
  await btn(page, "me").click();
  const pane = active(page).locator("section[aria-label='invite someone']");
  await pane.locator(".btn", { hasText: "create invite link" }).click();
  await expect(pane.locator(".invite-url")).toHaveText(/^localhost:\d+\/invite\/[A-Za-z0-9_-]{24}$/);
  const timer = pane.locator("[role=timer]");
  await expect(timer).toHaveText(/^1[45]:\d\d left$/);
  const first = await timer.innerText();
  await expect(timer).not.toHaveText(first);
  await pane.locator(".btn", { hasText: "copy" }).click();
  await expect(page.locator(".toast")).toBeVisible();
});

test("a guest opens a link, waits, and is let in the moment an admin approves", async ({ page, browser }) => {
  const link = await linkFrom(page, "asha");
  const guest = await guestWaits(browser, link.token);
  await expect(guest.page.locator("main")).toContainText(guest.email);
  await expect(guest.page.locator("main")).toContainText("invited by asha");

  await guest.page.goto("/");
  await expect(guest.page).toHaveURL(/\/waiting$/);

  await signInAdmin(page);
  const row = requestRow(page, guest.email);
  await expect(row).toContainText("invited by asha");
  await row.locator(".btn", { hasText: "approve" }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator(".kv", { hasText: guest.email })).toBeVisible();

  await expect(guest.page).toHaveURL(/\/$/, { timeout: 20_000 });
  await expect(guest.page.locator(".top h1")).toHaveText("split");
  const me = await apiFrom<{ email: string }>(guest.page, "GET", "/me");
  expect(me.email).toBe(guest.email);
  await guest.ctx.close();
});

for (const opened of ["/", "/login"]) {
  test(`approved while away: opening ${opened} later lets them straight in`, async ({ page, browser }) => {
    const link = await linkFrom(page, "bo");
    const guest = await guestWaits(browser, link.token);
    await guest.page.goto("about:blank");

    await signInAdmin(page);
    await requestRow(page, guest.email).locator(".btn", { hasText: "approve" }).click();
    await expect(requestRow(page, guest.email)).toHaveCount(0);

    await guest.page.goto(opened);
    await expect(guest.page).toHaveURL(/\/$/);
    await expect(guest.page.locator(".top h1")).toHaveText("split");
    await expect(guest.page.locator("#app > .screen")).toHaveCount(0);
    await guest.ctx.close();
  });
}

test("a rejected guest is told so on the waiting page", async ({ page, browser }) => {
  const link = await linkFrom(page, "cy");
  const guest = await guestWaits(browser, link.token);
  await signInAdmin(page);
  await requestRow(page, guest.email).locator(".btn", { hasText: "reject" }).click();
  await expect(requestRow(page, guest.email)).toHaveCount(0);

  await btn(guest.page, "check now").click();
  await expect(guest.page.getByRole("alert")).toContainText("your request was not approved.");
  await expect(guest.page.locator("main")).toContainText(`${guest.email} can't sign in to split`);
  await btn(guest.page, "use another account").click();
  await expect(guest.page).toHaveURL(/\/login$/);
  await guest.ctx.close();
});

test("an admin makes links on /admin too", async ({ page }) => {
  await signInAdmin(page);
  const pane = page.locator("section[aria-label='invite someone']");
  await pane.locator(".btn", { hasText: "create invite link" }).click();
  await expect(pane.locator(".invite-url")).toContainText("/invite/");
  await expect(pane.locator(".btn", { hasText: "share link" })).toBeVisible();
});

test("the invite page: who invited, a countdown, Google sign-in, then expired", async ({ page, browser }) => {
  const link = await linkFrom(page, "dee");
  const ctx = await browser.newContext();
  const guest = await ctx.newPage();
  await guest.clock.install();
  await guest.goto(`/invite/${link.token}`);
  await expect(guest.locator("main")).toContainText("dee invited you to split");
  await expect(guest.locator("[role=timer]")).toHaveText(/expires in 1[45]:\d\d/);
  await expect(btn(guest, "sign in with google")).toHaveAttribute("href", `/api/auth/google?invite=${link.token}`);

  await guest.clock.fastForward("16:00");
  await expect(guest.getByRole("alert")).toHaveText("this invite link has expired.");
  await expect(btn(guest, "sign in with google")).toHaveCount(0);
  await ctx.close();
});

test("a made-up link says it isn't valid; someone signed in already has access", async ({ page, browser }) => {
  const ctx = await browser.newContext();
  const guest = await ctx.newPage();
  await guest.goto(`/invite/${"A".repeat(24)}`);
  await expect(guest.getByRole("alert")).toHaveText("this invite link is invalid.");
  await ctx.close();

  const link = await linkFrom(page, "eli");
  await page.goto(`/invite/${link.token}`);
  await expect(page.locator("main")).toContainText("you already have access");
  await btn(page, "open split").click();
  await expect(page.locator(".top h1")).toHaveText("split");
});

test("an admin sees from home how many people are waiting", async ({ page, browser }) => {
  const link = await linkFrom(page, "fay");
  const guest = await guestWaits(browser, link.token);
  await page.goto(`/api/auth/dev?email=${encodeURIComponent(ADMIN)}&name=shubh&next=/`);
  const count = page.locator(".top .btn", { hasText: "admin" }).locator(".cnt");
  await expect(count).toHaveText(/^\d+ waiting for approval$/);
  const before = Number.parseInt(await count.innerText(), 10);
  await btn(page, "admin").click();
  await requestRow(page, guest.email).locator(".btn", { hasText: "reject" }).click();
  await expect(requestRow(page, guest.email)).toHaveCount(0);
  await expect(page.locator(".band-sub")).toHaveText(before === 1 ? "nobody is waiting for approval" : new RegExp(`^${before - 1} `));
  await guest.ctx.close();
});
