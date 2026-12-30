/** Feature: offline and sync. Add while offline, reload offline, reconnect: it reaches the server once, and the other person sees it. */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { addExpense, inviteCode, join, newGroup, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";

test("offline: queued change syncs once on reconnect", async ({ browser }) => {
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, `cabin ${Date.now()}`);
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await a.goto(`/g/${gid}`);
  await idle(a);

  await ctx.setOffline(true);
  await addExpense(a, "450", "firewood");
  await expect(a.locator(".entry", { hasText: "firewood" })).toBeVisible();
  await expect(a.locator(".layer.active .status")).toContainText("offline · 1");
  await shot(a, "offline-queued");
  expect((await serverGroup(b, gid))!.expenses.filter((e) => e.description === "firewood")).toHaveLength(0);

  await ctx.setOffline(false);
  await idle(a);
  await shot(a, "back-online");
  const on = (await serverGroup(b, gid))!.expenses.filter((e) => e.description === "firewood");
  record("server-after-reconnect", on);
  expect(on).toHaveLength(1);

  await expect(b.locator(".entry", { hasText: "firewood" })).toBeVisible({ timeout: 21_000 });
  await shot(b, "other-person-sees-it");
});
