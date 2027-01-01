/** Feature: friends. Bo is in two of Asha's groups: one amount between them, and paying from there squares one group. */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { active, addExpense, btn, inviteCode, join, newGroup, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";

test("friends: one person across two groups, and a payment from their page", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  await signIn(b, "bo");
  const gids: string[] = [];
  for (const [name, page, amount, what] of [["goa trip", a, "900", "villa"], ["office lunches", b, "200", "thali"]] as const) {
    await a.goto("/");
    const gid = await newGroup(a, name);
    gids.push(gid);
    await join(b, await inviteCode(a, gid));
    await page.goto(`/g/${gid}`);
    await expect(page.locator(".tags-ppl")).toContainText(page === a ? "bo" : "asha");
    await addExpense(page, amount, what);
    await idle(page);
  }

  await a.goto("/friends");
  const row = active(a).locator(".fr", { hasText: "bo" });
  await expect(row).toContainText("+₹350.00"); // 450 for the villa, less 100 for lunch
  await shot(a, "list");
  await row.click();
  await expect(active(a).locator(".tog .e")).toHaveCount(2);
  await shot(a, "friend");
  await active(a).locator(".debt", { hasText: "office lunches" }).click();
  await expect(a.locator("#pay-amt")).toHaveValue("100");
  await btn(a, "record payment").click();
  await expect(a.locator(".sheet")).toHaveCount(0);
  await idle(a);
  await a.goto("/friends");
  await expect(row).toContainText("+₹450.00");
  await shot(a, "after-payment");

  for (const [width, height] of [[820, 1100], [1440, 900]] as const) {
    await a.setViewportSize({ width, height });
    await expect(row).toBeVisible();
    await shot(a, `list-${width}`);
  }
  await row.click();
  await expect(active(a).locator(".aside .net")).toContainText("+₹450.00");
  await shot(a, "friend-1440");

  const stored = [];
  for (const gid of gids) stored.push(Object.fromEntries((await serverGroup(a, gid))!.members.map((m) => [m.name, m.balance])));
  record("server-balances", stored);
  expect(stored).toEqual([{ asha: 45000, bo: -45000 }, { asha: 0, bo: 0 }]);
});
