/** Feature: expenses. Add with an equal split, edit, delete; balance and history follow. */
import type { Activity } from "../../../../shared/api";
import { expect, test } from "../../../../tests/e2e/fixtures";
import { apiFrom, btn, groupWith, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";

test("expenses: add, edit, delete, history", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, `trip ${Date.now()}`, ["bo"]);

  await btn(page, "+ add").click();
  await page.fill("#amt", "100");
  await page.fill("#desc", "chai");
  await expect(btn(page, "save")).toHaveText("save ₹100.00");
  await shot(page, "add-sheet");
  await btn(page, "save").click();
  await expect(page.locator(".entry", { hasText: "chai" })).toContainText("you paid ₹100.00");
  await expect(page.locator(".hero")).toContainText("₹50.00");
  await shot(page, "after-add");

  await page.locator(".entry", { hasText: "chai" }).click();
  await expect(page.locator("#amt")).toHaveValue("100");
  await page.fill("#amt", "160");
  await btn(page, "save").click();
  await expect(page.locator(".hero")).toContainText("₹80.00");
  await idle(page);
  const edited = (await serverGroup(page, gid))!.expenses.find((e) => e.description === "chai")!;
  record("server-after-edit", edited);
  expect(edited.amount).toBe(16000);

  await page.locator(".entry", { hasText: "chai" }).click();
  await btn(page, "delete").click();
  await btn(page, "really delete?").click();
  await expect(page.locator(".entry", { hasText: "chai" })).toHaveCount(0);
  await expect(page.locator(".hero")).toContainText("settled up");
  await shot(page, "after-delete");
  await idle(page);
  expect((await serverGroup(page, gid))!.expenses).toHaveLength(0);

  const act = await apiFrom<{ items: Activity[] }>(page, "GET", `/groups/${gid}/activity`);
  record("server-activity", act.items.map((a) => a.action));
  await page.goto(`/g/${gid}/activity`);
  await expect(page.locator("main")).toContainText('added "chai"');
  await expect(page.locator("main")).toContainText("(was ₹100.00)");
  await expect(page.locator("main")).toContainText('deleted "chai"');
  await shot(page, "history");
});
