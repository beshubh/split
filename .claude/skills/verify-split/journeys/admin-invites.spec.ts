/**
 * Feature: app invites, from both sides. Two people open a link (one on a phone, one on a desktop) and
 * ask for access; the admin sees a count in the sidebar, approves one and rejects the other, and each
 * page follows on its own. The admin screen fits every width, with no key over a request's text.
 */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { apiFrom, btn } from "../../../../tests/e2e/helpers";
import { at, fits, PHONE, record, shot } from "./proof";
import type { Browser } from "@playwright/test";

const ADMIN = "shubh@funlabs.systems";

async function guest(browser: Browser, token: string, name: string, opts: object, label: string) {
  const page = await (await browser.newContext(opts)).newPage();
  await page.goto(`/invite/${token}`);
  await expect(page.getByRole("heading", { name: "invited you to split" })).toBeVisible();
  await fits(page);
  await shot(page, `${label}-invite`);
  await page.fill("[aria-label='dev name']", name);
  await btn(page, "dev sign in").click();
  await expect(page.getByRole("heading", { name: "waiting for approval" })).toBeVisible();
  await fits(page);
  await shot(page, `${label}-waiting`);
  return page;
}

test("asking for access, and deciding", async ({ browser }) => {
  const d = await (await browser.newContext(at(1440, 900))).newPage();
  await d.goto(`/api/auth/dev?${new URLSearchParams({ email: ADMIN, name: "shubh", next: "/" })}`);
  await expect(d.locator(".side .nav", { hasText: "admin" })).toBeVisible();
  const { token } = await apiFrom<{ token: string }>(d, "POST", "/access-links");
  const t = Date.now();
  const [yes, no] = [`priya${t}`, `kabir${t}`];
  const [priya, kabir] = await Promise.all([guest(browser, token, yes, PHONE, "phone"), guest(browser, token, no, at(1440, 900), "desktop")]);

  await d.reload();
  await expect(d.locator(".side-admin .cnt")).toBeVisible();
  const waiting = async () => (await apiFrom<{ requests: { email: string }[] }>(d, "GET", "/admin/access-requests")).requests.map((r) => r.email);
  const n = (await waiting()).length;
  await expect(d.locator(".side-admin .cnt")).toHaveText(`${n} waiting for approval`);

  const storageState = await d.context().storageState();
  const sizes = [at(1200, 800), at(1024, 768), at(820, 1180), at(768, 1024), PHONE, { ...PHONE, viewport: { width: 320, height: 700 } }];
  await Promise.all(
    sizes.map(async (o) => {
      const s = await (await browser.newContext({ ...o, storageState })).newPage();
      await s.goto("/admin");
      await expect(s.locator(".req", { hasText: yes })).toBeVisible();
      await expect(s.locator(".access .kv").first()).toBeVisible();
      await fits(s);
      await shot(s, `${o.viewport.width}-admin`);
    }),
  );

  await d.locator(".side .nav", { hasText: "admin" }).click();
  await d.locator("section[aria-label='invite someone'] .btn", { hasText: "create invite link" }).click();
  await expect(d.locator(".invite-url")).toBeVisible();
  await fits(d);
  await shot(d, "1440-admin");
  await d.locator(".req", { hasText: yes }).locator(".btn", { hasText: "approve" }).click();
  await expect(d.locator(".req", { hasText: yes })).toHaveCount(0);
  await d.locator(".req", { hasText: no }).locator(".btn", { hasText: "reject" }).click();
  await expect(d.locator(".req", { hasText: no })).toHaveCount(0);
  record("still-waiting-on-the-server", await waiting());
  expect(await waiting()).toHaveLength(n - 2);

  const row = d.locator(".access .kv", { hasText: yes });
  await expect(row).toContainText("added by you");
  await row.locator(".btn").click();
  await expect(row).toContainText("they will be signed out right away");
  await d.mouse.move(700, 880);
  await d.waitForTimeout(400); // the key's colours settle
  await shot(d, "1440-admin-decided");

  await expect(priya.locator(".top h1")).toHaveText("split", { timeout: 20_000 });
  await expect(kabir.getByRole("alert")).toHaveText("your request was not approved.", { timeout: 20_000 });
  await shot(kabir, "desktop-rejected");
});
