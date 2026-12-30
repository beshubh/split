import { expect, type Page, test } from "@playwright/test";
import { btn, signIn } from "./helpers";

/** An admin from ADMIN_EMAILS in wrangler.jsonc, signed in through the localhost dev login. */
async function signInAdmin(page: Page) {
  await page.goto(`/api/auth/dev?email=${encodeURIComponent("Shubh@FunLabs.Systems")}&name=shubh&next=/me`);
  await expect(page.locator("#myname")).toBeVisible();
}

test("an admin manages who can sign in from /me", async ({ page }) => {
  await signInAdmin(page);
  const access = page.locator("section[aria-label=access]");
  await expect(access).toBeVisible();
  await expect(access.locator(".kv", { hasText: "shubh@funlabs.systems" })).toContainText("admin");
  await expect(access.locator(".kv", { hasText: "shubhamkumar7051@gmail.com" })).toContainText("admin");
  // Admin rows have no remove button.
  await expect(access.locator(".kv", { hasText: "shubh@funlabs.systems" }).locator(".btn")).toHaveCount(0);

  const friend = `Friend-${Date.now()}@Example.com`;
  await page.fill("#allow", "not an email");
  await btn(page, "allow").click();
  await expect(access.locator(".err")).toContainText("doesn't look like an email");

  await page.fill("#allow", `  ${friend} `);
  await btn(page, "allow").click();
  const row = access.locator(".kv", { hasText: friend.toLowerCase() });
  await expect(row).toBeVisible();
  await expect(page.locator("#allow")).toHaveValue("");

  // An earlier typing mistake doesn't linger once something succeeds.
  await page.fill("#allow", "oops");
  await btn(page, "allow").click();
  await expect(access.locator(".err")).not.toBeEmpty();

  // Removing signs them out everywhere, so it takes a second tap.
  await row.locator(".btn").click();
  await expect(row.locator(".btn")).toHaveText(/remove \+ sign out\?/);
  await row.locator(".btn").click();
  await expect(row).toHaveCount(0);
  await expect(access.locator(".err")).toBeEmpty();
});

test("people who aren't admins don't see the access section", async ({ page }) => {
  await signIn(page, "asha");
  await expect(btn(page, "me")).toBeVisible();
  await expect(page.locator(".top .btn", { hasText: "admin" })).toHaveCount(0);
  await btn(page, "me").click();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.locator("#upi")).toBeVisible();
  await expect(page.locator("section[aria-label=access]")).toHaveCount(0);
  await page.goto("/admin");
  await expect(page.locator("section[aria-label=access]")).toHaveCount(0);
});

test("an admin sees the admin button on Home and opens /admin", async ({ page }) => {
  await page.goto(`/api/auth/dev?email=${encodeURIComponent("shubh@funlabs.systems")}&name=shubh&next=/`);
  await expect(btn(page, "me")).toBeVisible();
  await expect(btn(page, "admin")).toBeVisible();
  await btn(page, "admin").click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.locator("section[aria-label=access]")).toBeVisible();
});

test("a turned-away account is named, and another can be picked without losing the invite", async ({ page }) => {
  const next = "/join/ABCDE-FGHJK";
  await page.goto(`/login?error=not_invited&email=${encodeURIComponent("me@personal.example")}&next=${encodeURIComponent(next)}`);
  const alert = page.locator(".not-invited");
  await expect(alert).toContainText("me@personal.example isn't invited yet");
  await expect(alert).toContainText("more than one google account");
  const again = btn(page, "try another google account");
  await expect(again).toBeVisible();
  await expect(again).toHaveAttribute("href", `/api/auth/google?next=${encodeURIComponent(next)}`);
  await expect(page.locator(".neg", { hasText: "didn't finish" })).toHaveCount(0);
});
