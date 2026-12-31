import { expect, test } from "./fixtures";
import { signIn } from "./helpers";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
const IPHONE_INSTAGRAM =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0";

test("iOS Safari opens bottom-anchored install sheet in place with Share pointer", async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: IPHONE_SAFARI,
    hasTouch: true,
    isMobile: true,
  });
  const page = await ctx.newPage();
  await signIn(page, "asha");

  await page.getByRole("button", { name: "install app" }).click();
  const sheet = page.locator(".sheet.install-sheet");
  await expect(sheet).toBeVisible();
  // Stays on Home without navigating to /install.
  expect(new URL(page.url()).pathname).toBe("/");
  await expect(sheet).toContainText("in the bar below");
  await expect(sheet.locator(".install-ptr")).toBeVisible();

  // Dismisses cleanly with close button.
  await sheet.getByRole("button", { name: "close" }).click();
  await expect(sheet).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/");

  // Also opens from /me.
  await page.goto("/me");
  await page.getByRole("button", { name: "install split" }).click();
  await expect(sheet).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/me");
  await ctx.close();
});

test("iOS Chrome and in-app browsers show browser-appropriate instructions", async ({ browser }) => {
  const chromeCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: IPHONE_CHROME,
    hasTouch: true,
    isMobile: true,
  });
  const chromePage = await chromeCtx.newPage();
  await signIn(chromePage, "asha");
  await chromePage.getByRole("button", { name: "install app" }).click();
  const chromeSheet = chromePage.locator(".sheet.install-sheet");
  await expect(chromeSheet).toContainText("top-right address bar");
  await expect(chromeSheet.locator(".install-ptr")).toHaveCount(0);
  await chromeCtx.close();

  const igCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: IPHONE_INSTAGRAM,
    hasTouch: true,
    isMobile: true,
  });
  const igPage = await igCtx.newPage();
  await signIn(igPage, "asha");
  await igPage.getByRole("button", { name: "install app" }).click();
  const igSheet = igPage.locator(".sheet.install-sheet");
  await expect(igSheet).toContainText("in-app browsers can't install apps");
  await expect(igSheet.getByRole("button", { name: "copy link for safari" })).toBeVisible();
  await igCtx.close();
});
