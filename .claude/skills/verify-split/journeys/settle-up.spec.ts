/** Feature: settle up. Bo pays for both; Asha records the suggested payment; both are square. */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { addExpense, btn, inviteCode, join, newGroup, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";

test("settle: suggested payment squares everyone", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, `flat ${Date.now()}`);
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await addExpense(b, "600", "groceries");
  await idle(b);

  await a.goto(`/g/${gid}`);
  await expect(a.locator(".hero")).toContainText("you owe");
  await shot(a, "owing");
  await btn(a, "settle up").click();
  const row = a.locator("a.row", { hasText: "you → bo" });
  await expect(row).toContainText("₹300.00");
  await shot(a, "settle-suggestions");
  await row.click();
  await expect(a.locator("#pay-amt")).toHaveValue("300");
  await btn(a, "record payment").click();
  await expect(a.locator(".hero")).toContainText("settled up");
  await shot(a, "settled");
  await idle(a);

  const g = (await serverGroup(a, gid))!;
  const net: Record<string, number> = {};
  for (const e of g.expenses) for (const s of e.shares) {
    const n = g.members.find((m) => m.id === s.member_id)!.name;
    net[n] = (net[n] ?? 0) + s.paid - s.owed;
  }
  record("server-net", net);
  expect(net).toEqual({ asha: 0, bo: 0 });
});
