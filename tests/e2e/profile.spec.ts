/** You: name and UPI id reach your groups; email notifications; signing out; the admin page; revocation; privacy; navigation. */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Me } from "../../shared/api";
import { expect, test } from "./fixtures";
import { active, addExpense, apiFrom, btn, groupWith, inviteCode, join, newGroup, serverGroup, signIn, startExpense, waitIdle } from "./helpers";

test("a new name and UPI id show up for the rest of the group", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "flat");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await b.goto("/me");
  await b.fill("#myname", "bo kumar");
  await b.fill("#upi", "bo@ybl");
  await btn(b, "save").click();
  await waitIdle(b);
  await b.reload();
  await expect(b.locator("#myname")).toHaveValue("bo kumar");
  await expect(b.locator("#upi")).toHaveValue("bo@ybl");
  const g = (await serverGroup(a, gid))!;
  const bo = g.members.find((m) => m.user_id !== null && m.id !== g.group.my_member_id)!;
  expect(bo.name).toBe("bo kumar");
  expect(bo.upi_id).toBe("bo@ybl");
  await a.goto(`/g/${gid}/info`);
  await expect(a.locator(".kv", { hasText: "bo kumar" })).toBeVisible();
});

test("email notifications: the switch on /me is saved, survives a reload, and reaches the server", async ({ page }) => {
  await signIn(page, "asha");
  await page.goto("/me");
  const sw = page.getByRole("switch", { name: /email notifications/ });
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await expect(page.locator(".toast")).toHaveText("emails off");
  await waitIdle(page);
  expect((await apiFrom<Me>(page, "GET", "/me")).email_notifications).toBe(false);
  await page.reload();
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".toast")).toHaveText("emails on");
  await waitIdle(page);
  expect((await apiFrom<Me>(page, "GET", "/me")).email_notifications).toBe(true);
});

/** The dev server's GOOGLE_CLIENT_SECRET (.dev.vars), to sign an unsubscribe link the way the worker does. */
function devSecret(): string | null {
  try {
    const line = readFileSync(".dev.vars", "utf8")
      .split("\n")
      .find((l) => l.startsWith("GOOGLE_CLIENT_SECRET="));
    const v = line?.slice("GOOGLE_CLIENT_SECRET=".length).trim().replace(/^(["'])(.*)\1$/, "$2");
    return v || null;
  } catch {
    return null;
  }
}

test("/unsubscribe: a bad link is refused; a signed one asks first, then turns emails off", async ({ page }) => {
  const bad = await page.goto(`/unsubscribe?u=00000000-0000-7000-8000-000000000000&sig=${"A".repeat(43)}`);
  expect(bad?.status()).toBe(400);
  await expect(page.locator("body")).toContainText("isn't valid");
  expect((await page.goto("/unsubscribe"))?.status()).toBe(400);

  const secret = devSecret();
  test.skip(!secret, "signing a valid link needs GOOGLE_CLIENT_SECRET in .dev.vars");
  await signIn(page, "asha");
  const me = await apiFrom<Me>(page, "GET", "/me");
  const sig = createHmac("sha256", `split-unsub-v1:${secret}`).update(me.id).digest("base64url");
  const ok = await page.goto(`/unsubscribe?u=${me.id}&sig=${sig}`);
  expect(ok?.status()).toBe(200);
  // Opening the link only asks.
  expect((await apiFrom<Me>(page, "GET", "/me")).email_notifications).toBe(true);
  await page.locator("button", { hasText: "turn off emails" }).click();
  await expect(page.locator("h1")).toHaveText("unsubscribed");
  expect((await apiFrom<Me>(page, "GET", "/me")).email_notifications).toBe(false);
  await page.goto("/me");
  await expect(page.getByRole("switch", { name: /email notifications/ })).toHaveAttribute("aria-checked", "false");
});

test("a bad UPI id is refused with a reason", async ({ page }) => {
  await signIn(page, "asha");
  await page.goto("/me");
  await page.fill("#upi", "not a upi");
  await btn(page, "save").click();
  await expect(page.locator(".err")).toContainText(/upi id/i);
});

test("sign out: back to the login screen, nothing left on the device", async ({ page }) => {
  await signIn(page, "asha");
  await newGroup(page, "secret trip");
  await waitIdle(page);
  await page.goto("/me");
  await btn(page, "sign out").click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(btn(page, "sign in with google")).toBeVisible();
  await page.goto("/");
  await expect(btn(page, "sign in with google")).toBeVisible();
  // The login screen opens a fresh, empty database; none of the old data is in it.
  const left = await page.evaluate(
    () =>
      new Promise<number>((res) => {
        const o = indexedDB.open("split-v1");
        o.onsuccess = () => {
          const t = o.result.transaction(["groups", "expenses", "members", "meta"]).objectStore("groups").count();
          t.onsuccess = () => res(t.result);
        };
      }),
  );
  expect(left).toBe(0);
});

test("sign out with unsynced changes warns first", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  await ctx.setOffline(true);
  await startExpense(page, "10", "offline thing");
  await btn(page, "save").click();
  await active(page).locator(".status").click();
  await expect(page).toHaveURL(/\/me$/);
  await btn(page, "sign out").click();
  await expect(active(page).locator("main")).toContainText("1 change hasn't reached the server yet");
  await expect(btn(page, "sign out anyway")).toBeVisible();
  void gid;
});

test("an admin revoking an account signs it out at once", async ({ browser }) => {
  const admin = await (await browser.newContext()).newPage();
  await admin.goto(`/api/auth/dev?email=${encodeURIComponent("shubh@funlabs.systems")}&name=shubh&next=/admin`);
  const email = `guest-${Date.now()}@e2e.local`;
  await admin.fill("#allow", email);
  await btn(admin, "allow").click();
  await expect(admin.locator(".kv", { hasText: email })).toBeVisible();

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=guest&next=/`);
  await expect(guest.locator(".status")).toHaveText(/ok/);

  const row = admin.locator(".kv", { hasText: email });
  await row.locator(".btn").click();
  await row.locator(".btn").click();
  await expect(row).toHaveCount(0);

  expect(await guest.evaluate(() => fetch("/api/me").then((r) => r.status))).toBe(401);
  await guest.reload();
  await expect(guest.locator(".status")).toHaveText(/signed out/);
  await guest.locator(".status").click();
  await expect(btn(guest, "sign in with google")).toBeVisible();
});

test("the admin page is only for admins", async ({ page }) => {
  await signIn(page, "asha");
  await page.goto("/admin");
  await expect(page.locator(".top h1")).toHaveText("not found");
  await page.goto("/");
  await expect(btn(page, "admin")).toHaveCount(0);
});

test("the privacy page is public, and linked from sign-in", async ({ page }) => {
  const r = await page.goto("/privacy");
  expect(r?.status()).toBe(200);
  await expect(page.locator("body")).toContainText(/privacy/i);
  await page.goto("/login");
  await page.locator("a", { hasText: "privacy policy" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
});

test("back closes a sheet first, then the screen; deep links open sheets", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  await addExpense(page, "10", "tea");
  await waitIdle(page);
  await btn(page, "+ add").click();
  await expect(page.locator(".sheet")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".sheet")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/g/${gid}$`));
  await page.locator(".entry", { hasText: "tea" }).click();
  await expect(page.locator(".sheet")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".sheet")).toHaveCount(0);
  // Then back through the screens (groupWith came via the info screen).
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/g/${gid}/info$`));
  // A cold open straight onto a sheet's URL.
  await page.goto(`/g/${gid}/add`);
  await expect(page.locator(".sheet")).toBeVisible();
  await expect(page.locator(".top h1")).toHaveText("flat");
  // A path that isn't anything.
  await page.goto("/nope/nothing");
  await expect(page.locator(".top h1")).toHaveText("not found");
  const me = await apiFrom<{ email: string }>(page, "GET", "/me");
  expect(me.email).toContain("asha");
});

test("going back reveals the mounted home screen with zero remount and exact scroll position", async ({ page }) => {
  await signIn(page, "asha");
  // Make enough groups so Home scrolls on a phone viewport.
  await page.setViewportSize({ width: 390, height: 600 });
  for (const name of ["g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8"]) {
    await newGroup(page, name);
    await btn(page, "<").click();
    await expect(page).toHaveURL(/\/$/);
  }
  await expect(page.locator(".layer")).toHaveCount(1);

  // Scroll Home down and remember the exact DOM node.
  const scrollBefore = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(".layer.active main.scroll")!;
    (window as unknown as { __homeMain?: HTMLElement }).__homeMain = main;
    main.scrollTop = 140;
    return main.scrollTop;
  });
  expect(scrollBefore).toBeGreaterThan(50);

  // Open a group: Home stays mounted underneath, inert and hidden.
  await active(page).locator(".row", { hasText: "g8" }).click();
  await expect(page).toHaveURL(/\/g\//);
  await expect(page.locator('[data-screen="home"].layer.under[inert]')).toHaveCount(1);

  // Add an expense so Home updates reactively in the background, then go back.
  await addExpense(page, "100", "coffee");
  await btn(page, "<").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator(".layer")).toHaveCount(1);

  const after = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(".layer.active main.scroll")!;
    return {
      sameNode: main === (window as unknown as { __homeMain?: HTMLElement }).__homeMain,
      scrollTop: main.scrollTop,
    };
  });
  expect(after.sameNode).toBe(true);
  expect(after.scrollTop).toBe(scrollBefore);
  await expect(active(page).locator(".row", { hasText: "g8" })).toContainText("coffee");
});
