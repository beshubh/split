/** Top-right theme toggle: switches dark/light immediately, overrides OS preference, and persists across reloads. */
import { expect, type Page, test } from "./fixtures";
import { active, apiFrom, signIn, waitIdle } from "./helpers";

const bg = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim());

test("top-right theme toggle switches light/dark and persists across reload", async ({ browser }) => {
  const ctx = await browser.newContext({ isMobile: false, colorScheme: "dark" });
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = crypto.randomUUID();
  await apiFrom(page, "POST", "/groups", { mutation_id: crypto.randomUUID(), id: gid, member_id: crypto.randomUUID(), name: "trip", currency: "INR" });

  // Desktop with right aside: toggle sits at the top-right of the aside, not duplicated in the center column.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/g/${gid}`);
  await waitIdle(page);

  expect(await bg(page)).toBe("#0f100e");
  const toggle = active(page).locator(".theme-btn").filter({ visible: true });
  await expect(toggle).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-label", "switch to light mode");

  await toggle.click();
  expect(await bg(page)).toBe("#f5f3ec");
  await expect(toggle).toHaveAttribute("aria-label", "switch to dark mode");

  // Reloading keeps light mode even though OS colorScheme is dark.
  await page.reload();
  await waitIdle(page);
  expect(await bg(page)).toBe("#f5f3ec");

  // Phone viewport also has a single visible top-right toggle and flips back to dark.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await waitIdle(page);
  const phoneToggle = active(page).locator(".theme-btn").filter({ visible: true });
  await expect(phoneToggle).toHaveCount(1);
  await phoneToggle.click();
  expect(await bg(page)).toBe("#0f100e");

  await ctx.close();
});
