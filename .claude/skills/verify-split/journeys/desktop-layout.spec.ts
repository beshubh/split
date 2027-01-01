/**
 * Feature: the desktop and tablet layout. Asha works at a 1440 px desktop, Bo on his phone.
 * Desktop: the sidebar switches groups, the third column shows balances and suggested payments,
 * "n" opens the expense sheet as a drawer on the right, ctrl+enter saves it into the one-line
 * ledger, and a suggestion in the third column settles the group. Tablet portrait: the same
 * sidebar, narrower, and no third column.
 */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { addExpense, btn, inviteCode, join, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";
import type { Page } from "@playwright/test";

/** signIn for a wide screen: the logo is in the sidebar there, and home's own header says "home". */
async function signInWide(page: Page, name: string) {
  const email = `${name}-${Date.now()}@e2e.local`;
  await page.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}&next=/`);
  await expect(page.locator(".side .logo")).toBeVisible();
  await expect(page.locator(".layer.active .top h1")).toHaveText("home");
}

/** newGroup for a wide screen: "+ new group" is in the sidebar's foot there. */
async function newGroupWide(page: Page, name: string): Promise<string> {
  await page.locator(".side-foot .btn.primary", { hasText: "+ new group" }).click();
  await page.fill("#gname", name);
  await btn(page, "create").click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  return page.url().split("/g/")[1]!;
}

const DESKTOP = { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
const TABLET = { viewport: { width: 820, height: 1180 }, isMobile: false, hasTouch: true, deviceScaleFactor: 1 };

test("desktop: sidebar, third column, drawer, shortcuts; tablet: sidebar", async ({ browser }) => {
  const a = await (await browser.newContext(DESKTOP)).newPage();
  await signInWide(a, "asha");
  const t = Date.now();
  const trip = await newGroupWide(a, `trip ${t}`);
  const flat = await newGroupWide(a, `flat ${t}`);
  const code = await inviteCode(a, flat);

  // Bo is on a phone: the default Pixel 7 context.
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await expect(b.locator(".side")).toHaveCount(0);
  await addExpense(b, "600", "groceries");
  await idle(b);

  // The sidebar lists both groups; picking one opens it and marks it.
  await a.goto("/");
  const side = a.locator(".side");
  await expect(side.locator(".row.grp")).toHaveCount(2);
  await shot(a, "desktop-home");
  await side.locator(".row.grp", { hasText: `flat ${t}` }).click();
  await a.waitForURL(new RegExp(`/g/${flat}$`));
  await expect(side.locator(".row.grp.on")).toContainText(`flat ${t}`);
  await expect(a.locator(".layer.active .hero")).toContainText("you owe bo");

  // The third column: balances and the suggested payment.
  const aside = a.locator(".layer.active .aside");
  await expect(aside.locator(".pane")).toContainText("-₹300.00");
  await expect(aside.locator("a.row", { hasText: "you → bo" })).toContainText("₹300.00");
  await shot(a, "desktop-group-owing");

  // "n" opens the expense sheet as a full-height drawer on the right.
  await a.locator("body").press("n");
  await a.waitForURL(new RegExp(`/g/${flat}/add$`));
  const sheet = a.locator(".sheet");
  await expect(sheet).toBeVisible();
  // Once it has slid in: flush with the right edge, the full height of the window.
  await expect.poll(async () => Math.round(((await sheet.boundingBox()) ?? { x: 0, width: 0 }).x + ((await sheet.boundingBox())?.width ?? 0))).toBe(1440);
  const box = (await sheet.boundingBox())!;
  record("drawer-box", box);
  expect(box.x).toBeGreaterThan(800);
  expect(Math.round(box.height)).toBe(900);
  await a.fill("#amt", "1000");
  await a.fill("#desc", "rent share");
  await shot(a, "desktop-drawer");

  // ctrl+enter saves it, into the ledger's columns.
  await a.locator("#desc").press("Control+Enter");
  await expect(sheet).toHaveCount(0);
  await expect(a.locator(".layer.active .ledger-head")).toBeVisible();
  const row = a.locator(".layer.active .entry", { hasText: "rent share" });
  await expect(row.locator(".pay")).toHaveText("you");
  await expect(row.locator(".tot")).toHaveText("₹1,000.00");
  await expect(row.locator(".mine")).toHaveText("+₹500.00");
  await expect(aside.locator("a.row", { hasText: "bo → you" })).toContainText("₹200.00");
  await shot(a, "desktop-saved");
  await idle(a);

  // Settle from the third column: the payment sheet opens over the ledger, which stays the screen.
  await aside.locator("a.row", { hasText: "bo → you" }).click();
  await a.waitForURL(new RegExp(`/g/${flat}/pay/[^/]+/[^/]+$`));
  await expect(a.locator(".sheet #pay-amt")).toHaveValue("200");
  await expect(a.locator(".layer.active .ledger-head")).toBeVisible();
  await expect(aside.locator("a.row.on")).toContainText("bo → you");
  // A reload keeps it over the ledger, and closing it goes back to the ledger, not to settle up.
  await a.reload();
  await expect(a.locator(".sheet #pay-amt")).toHaveValue("200");
  await expect(a.locator(".layer.active .ledger-head")).toBeVisible();
  await a.locator(".sheet-head .btn.glyph").click();
  await a.waitForURL(new RegExp(`/g/${flat}$`));
  await expect(a.locator(".sheet")).toHaveCount(0);
  await aside.locator("a.row", { hasText: "bo → you" }).click();
  await expect(a.locator(".sheet #pay-amt")).toHaveValue("200");
  await shot(a, "desktop-pay-drawer");
  await btn(a, "record payment").click();
  await expect(a.locator(".layer.active .hero")).toContainText("settled up");
  await shot(a, "desktop-settled");
  await idle(a);

  const g = (await serverGroup(a, flat))!;
  const net: Record<string, number> = {};
  for (const e of g.expenses)
    for (const s of e.shares) {
      const n = g.members.find((m) => m.id === s.member_id)!.name;
      net[n] = (net[n] ?? 0) + s.paid - s.owed;
    }
  record("server-net", net);
  expect(net).toEqual({ asha: 0, bo: 0 });
  record(
    "server-expenses",
    g.expenses.map((e) => ({ kind: e.kind, description: e.description, amount: e.amount })),
  );

  // Bo, on his phone, sees it settled too.
  await b.goto(`/g/${flat}`);
  await expect(b.locator(".layer.active .hero")).toContainText("settled up");

  // Settle up on a desktop: the payment form beside the suggestions, not in a sheet.
  await a.locator("body").press("s");
  await a.waitForURL(new RegExp(`/g/${flat}/settle$`));
  await expect(a.locator(".layer.active .cols .pane")).toContainText("pick a suggested payment");
  await btn(a, "record another payment").click();
  await expect(a.locator(".layer.active .pay-inline #pay-amt")).toBeVisible();
  await expect(a.locator(".sheet")).toHaveCount(0);
  await shot(a, "desktop-settle-inline");

  // People: the people boxed on the left, the group settings on the right.
  await a.goto(`/g/${flat}/info`);
  const people = (await a.locator(".layer.active .cols > .pane").boundingBox())!;
  const settings = (await a.locator(".layer.active .cols-side").boundingBox())!;
  record("people-columns", { people, settings });
  expect(settings.x).toBeGreaterThan(people.x + people.width);
  expect(Math.abs(settings.y - people.y)).toBeLessThan(40);
  await shot(a, "desktop-people");

  // The sidebar switches to the other group, sideways: no slide.
  await side.locator(".row.grp", { hasText: `trip ${t}` }).click();
  expect(await a.locator(".layer[class*='anim-']").count()).toBe(0);
  await a.waitForURL(new RegExp(`/g/${trip}$`));
  await expect(a.locator(".layer.active .top h1")).toHaveText(`trip ${t}`);
  await expect(side.locator(".row.grp.on")).toContainText(`trip ${t}`);

  // Tablet portrait, same account: the sidebar, with the groups by name.
  const tab = await (await browser.newContext({ ...TABLET, storageState: await a.context().storageState() })).newPage();
  await tab.goto("/");
  const narrow = tab.locator(".side");
  await expect.poll(async () => Math.round((await narrow.boundingBox())?.width ?? 0)).toBe(240);
  await expect(narrow.locator(".row.grp", { hasText: `flat ${t}` })).toBeVisible();
  await expect(tab.locator(".layer.active .row.grp")).toHaveCount(0);
  await tab.getByRole("link", { name: new RegExp(`flat ${t}`) }).first().click();
  await tab.waitForURL(new RegExp(`/g/${flat}$`));
  await expect(narrow.locator(".row.grp.on")).toHaveCount(1);
  await expect(tab.locator(".layer.active .aside")).toHaveCount(0);
  await expect(tab.locator(".layer.active .top h1")).toHaveText(`flat ${t}`);
  await tab.mouse.move(400, 600);
  await tab.waitForTimeout(300); // the screen's slide-in
  await shot(tab, "tablet-group");
});
