/** Expenses: every split mode, another payer, dates, edit, delete, and the history of it all. */
import type { Activity } from "../../shared/api";
import { expect, test } from "./fixtures";
import { apiFrom, btn, chip, groupWith, openPart, serverGroup, sharesByName, signIn, startExpense, waitIdle } from "./helpers";

test.beforeEach(async ({ page }) => {
  await signIn(page, "asha");
});

async function saved(page: import("@playwright/test").Page, gid: string, desc: string) {
  await expect(page.locator(".sheet")).toHaveCount(0);
  await expect(page.locator(".entry", { hasText: desc })).toBeVisible();
  await waitIdle(page);
  const g = (await serverGroup(page, gid))!;
  const e = g.expenses.find((x) => x.description === desc)!;
  expect(e, desc).toBeTruthy();
  return { e, by: sharesByName(g.members, e.shares) };
}

test("equal split among some of the group", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo", "cy"]);
  await startExpense(page, "100", "cab");
  await page.locator(".split-grid .check", { hasText: "cy" }).click();
  await btn(page, "save").click();
  const { by } = await saved(page, gid, "cab");
  expect(by).toEqual({ asha: { paid: 10000, owed: 5000 }, bo: { paid: 0, owed: 5000 } });
});

test("exact amounts, and a helpful error when they don't add up", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo", "cy"]);
  await startExpense(page, "1000", "hotel");
  await chip(page, "mode-l", "exact").click();
  await page.getByLabel("exact for you").fill("500");
  await page.getByLabel("exact for bo").fill("300");
  await page.getByLabel("exact for cy").fill("100");
  await btn(page, "save").click();
  await expect(page.locator(".sheet .err")).not.toBeEmpty();
  await page.getByLabel("exact for cy").fill("200");
  await btn(page, "save").click();
  const { by, e } = await saved(page, gid, "hotel");
  expect(e.split_mode).toBe("exact");
  expect(by).toEqual({ asha: { paid: 100000, owed: 50000 }, bo: { paid: 0, owed: 30000 }, cy: { paid: 0, owed: 20000 } });
});

test("percent: rounds to the paisa and still adds up", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo", "cy"]);
  await startExpense(page, "999", "tickets");
  await chip(page, "mode-l", "percent").click();
  await page.getByLabel("percent for you").fill("50");
  await page.getByLabel("percent for bo").fill("30");
  await page.getByLabel("percent for cy").fill("20");
  await btn(page, "save").click();
  const { by, e } = await saved(page, gid, "tickets");
  expect(e.split_mode).toBe("percent");
  expect(by.asha!.owed + by.bo!.owed + by.cy!.owed).toBe(99900);
  expect(by.asha!.owed).toBe(49950);
  expect(by.bo!.owed).toBe(29970);
  expect(by.cy!.owed).toBe(19980);
});

test("shares: 2 to 1", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo"]);
  await startExpense(page, "300", "groceries");
  await chip(page, "mode-l", "shares").click();
  await page.getByLabel("shares for you").fill("2");
  await page.getByLabel("shares for bo").fill("1");
  await btn(page, "save").click();
  const { by, e } = await saved(page, gid, "groceries");
  expect(e.split_mode).toBe("shares");
  expect(by).toEqual({ asha: { paid: 30000, owed: 20000 }, bo: { paid: 0, owed: 10000 } });
});

test("someone else paid, on another day", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo"]);
  await startExpense(page, "400", "dinner");
  await openPart(page, "payer");
  await chip(page, "payer-l", "bo").click();
  await openPart(page, "date");
  await page.fill("#date", "2026-12-25");
  await expect(page.locator(".sentence")).toContainText("bo paid");
  await expect(page.locator(".sentence")).toContainText("25 dec");
  await btn(page, "save").click();
  const { e, by } = await saved(page, gid, "dinner");
  expect(e.spent_on).toBe("2026-12-25");
  expect(by).toEqual({ asha: { paid: 0, owed: 20000 }, bo: { paid: 40000, owed: 20000 } });
  await expect(page.locator(".hero")).toContainText("you owe");
  await expect(page.locator(".hero")).toContainText("200.00");
  await expect(page.locator(".entry", { hasText: "dinner" })).toContainText("bo paid");
  await expect(page.locator(".ledger")).toContainText(/25|dec/i);
});

test("edit and delete: balances follow, history records each step", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo"]);
  await startExpense(page, "100", "chai");
  await btn(page, "save").click();
  await saved(page, gid, "chai");

  await page.locator(".entry", { hasText: "chai" }).click();
  await expect(page.locator("#amt")).toHaveValue("100");
  await page.fill("#amt", "160");
  await page.fill("#desc", "chai + samosa");
  await btn(page, "save").click();
  const { e, by } = await saved(page, gid, "chai + samosa");
  expect(e.amount).toBe(16000);
  expect(by.bo!.owed).toBe(8000);
  await expect(page.locator(".hero")).toContainText("80.00");

  await page.locator(".entry", { hasText: "chai + samosa" }).click();
  await btn(page, "delete").click();
  await btn(page, "really delete?").click();
  await expect(page.locator(".sheet")).toHaveCount(0);
  await expect(page.locator(".entry", { hasText: "chai" })).toHaveCount(0);
  await expect(page.locator(".hero")).toContainText("settled up");
  await waitIdle(page);
  expect((await serverGroup(page, gid))!.expenses).toHaveLength(0);

  const act = await apiFrom<{ items: Activity[] }>(page, "GET", `/groups/${gid}/activity`);
  expect(act.items.map((a) => a.action)).toEqual(expect.arrayContaining(["expense.create", "expense.update", "expense.delete"]));
  await page.goto(`/g/${gid}/activity`);
  await expect(page.locator("main")).toContainText('added "chai"');
  await expect(page.locator("main")).toContainText('edited "chai + samosa"');
  await expect(page.locator("main")).toContainText("(was ₹100.00)");
  await expect(page.locator("main")).toContainText('deleted "chai + samosa"');
});

test("a deleted expense opened from history can't be edited", async ({ page }) => {
  const gid = await groupWith(page, "trip", ["bo"]);
  await startExpense(page, "50", "gum");
  await btn(page, "save").click();
  const { e } = await saved(page, gid, "gum");
  await page.locator(".entry", { hasText: "gum" }).click();
  await btn(page, "delete").click();
  await btn(page, "really delete?").click();
  await waitIdle(page);
  await page.goto(`/g/${gid}/e/${e.id}`);
  await expect(page.locator(".sheet")).toContainText("this was deleted");
  await expect(btn(page, "save")).toHaveCount(0);
});

test("the form refuses nonsense", async ({ page }) => {
  await groupWith(page, "trip", ["bo"]);
  await btn(page, "+ add").click();
  await btn(page, "save").click();
  await expect(page.locator(".sheet")).toBeVisible();
  await expect(page.locator("#amt")).toHaveAttribute("aria-invalid", "true");
  await page.fill("#amt", "-5");
  await btn(page, "save").click();
  await expect(page.locator(".sheet")).toBeVisible();
  await page.fill("#amt", "12.345");
  await btn(page, "save").click();
  await expect(page.locator(".sheet")).toBeVisible();
});
