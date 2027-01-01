/** Friends: what's between you and each person, across groups. */
import { expect, test } from "./fixtures";
import { active, addExpense, btn, groupWith, inviteCode, join, newGroup, seedExpenses, serverGroup, signIn, waitIdle } from "./helpers";

test("phone: one person across two groups, name-only people apart, and a payment from there", async ({ browser }) => {
  const actx = await browser.newContext();
  const a = await actx.newPage();
  const b = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  await signIn(b, "bo");
  const trip = await groupWith(a, "goa trip", ["cy"]);
  await join(b, await inviteCode(a, trip));
  await a.goto("/");
  const lunch = await newGroup(a, "office lunches");
  await join(b, await inviteCode(a, lunch));
  await a.goto("/");
  await groupWith(a, "flat", ["cy", "dee"]);
  await a.goto(`/g/${trip}`);
  await expect(a.locator(".tags-ppl")).toContainText("bo");
  await addExpense(a, "900", "villa");
  await b.goto(`/g/${lunch}`);
  await addExpense(b, "200", "thali");
  await waitIdle(a);
  await waitIdle(b);

  await a.goto("/");
  await a.locator(".tabs .pick", { hasText: "friends" }).click();
  await expect(a).toHaveURL(/\/friends$/);
  const row = (name: string) => active(a).locator(".fr", { hasText: name });
  // 300 in the trip, less 100 for lunch. Only bo is one person in both.
  await expect(row("bo")).toContainText("goa trip, office lunches");
  await expect(row("bo")).toContainText("+₹200.00", { timeout: 25_000 });
  await expect(row("cy")).toHaveCount(1);
  await expect(row("cy")).toContainText("goa trip, not on split");
  await active(a).locator(".settled-key").click();
  await expect(row("cy")).toHaveCount(2);
  await expect(row("dee")).toContainText("settled");

  await row("bo").click();
  await expect(active(a).locator("h1")).toHaveText("bo");
  await expect(active(a).locator(".net")).toContainText("bo owes you");
  await expect(active(a).locator(".tog .e")).toHaveCount(2);
  await expect(active(a).locator(".tog .e", { hasText: "villa" })).toContainText("+₹600.00");
  await expect(active(a).locator(".tog .e", { hasText: "thali" })).toContainText("-₹100.00");

  // Offline it's all still here, and a payment counts at once.
  await actx.setOffline(true);
  await active(a).locator(".debt", { hasText: "office lunches" }).click();
  await expect(a.locator("#pay-amt")).toHaveValue("100");
  await btn(a, "record payment").click();
  await expect(a.locator(".sheet")).toHaveCount(0);
  await active(a).locator(".btn[aria-label=back]").click();
  await expect(active(a).locator(".net")).toContainText("+₹300.00");
  await expect(active(a).locator(".debt", { hasText: "office lunches" })).toContainText("settled");
  // Someone whose entries weren't looked up yet: what's here, and why there may be more.
  await active(a).locator(".btn[aria-label=back]").click();
  await row("dee").click();
  await expect(active(a).locator(".tog")).toContainText("older entries need a connection");
  await active(a).locator(".btn[aria-label=back]").click();
  await row("bo").click();
  await actx.setOffline(false);
  await waitIdle(a);
  const s = (await serverGroup(a, lunch))!;
  expect(s.members.map((m) => m.balance)).toEqual([0, 0]);
  await active(a).locator(".btn[aria-label=back]").click();
  await expect(a.locator(".tabs .pick.on")).toHaveText("friends");
});

test("desktop: the list, search, and one friend beside it; resizing keeps the friend open", async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, isMobile: false })).newPage();
  await page.goto(`/api/auth/dev?email=wide-${Date.now()}@e2e.local&name=asha&next=/`);
  await expect(page.locator(".side")).toBeVisible();
  await page.goto("/new");
  await page.fill("#gname", `trip ${Date.now()}`);
  await btn(page, "create").click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  const gid = page.url().split("/g/")[1]!;
  await waitIdle(page);
  await page.goto(`/g/${gid}/info`);
  for (const n of ["bo", "cy"]) {
    await page.fill("#addname", n);
    await btn(page, "add").click();
    await expect(page.locator(".kv", { hasText: n })).toBeVisible();
  }
  await waitIdle(page);
  await page.goto(`/g/${gid}`);
  await addExpense(page, "90", "tea");
  await page.locator(".side .nav", { hasText: "friends" }).click();
  await expect(page.locator(".side .nav.on")).toHaveText("friends");
  const aside = active(page).locator(".aside");
  await expect(aside).toContainText("pick someone");
  await page.locator(".fr", { hasText: "bo" }).click();
  await expect(aside.locator("h2")).toHaveText("bo");
  await expect(aside.locator(".tog .e")).toHaveCount(1);
  await page.fill(".find input", "CY");
  await expect(page.locator(".fr")).toHaveCount(1);
  await page.fill(".find input", "zed");
  await expect(active(page)).toContainText('nobody called "zed"');

  await page.setViewportSize({ width: 820, height: 900 });
  await expect(active(page).locator("h1")).toHaveText("bo");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(aside.locator("h2")).toHaveText("bo");
});

test("a friend's history pages through long groups where you rarely share entries", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo", "cy"]);
  const s = (await serverGroup(page, gid))!;
  const id = (n: string) => s.members.find((m) => m.name === n)!.id;
  await seedExpenses(page, gid, [id("asha"), id("bo")], 3, () => "2024-03-01", "shared");
  await seedExpenses(page, gid, [id("asha"), id("cy")], 230, (i) => `2025-${String(1 + (i % 12)).padStart(2, "0")}-10`);
  await page.goto("/friends");
  await active(page).locator(".fr", { hasText: "bo" }).click();
  await expect(active(page).locator(".tog .e")).toHaveCount(3, { timeout: 20_000 });
  await expect(active(page).locator(".tog .btn")).toHaveCount(0);
});
