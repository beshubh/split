/** Settling up: suggested and custom payments, the UPI round trip, editing and deleting a payment. */
import { expect, type Page, test } from "./fixtures";
import { addExpense, btn, chip, inviteCode, join, newGroup, serverGroup, signIn, waitIdle } from "./helpers";

/** Asha and Bo in one group; Bo has a UPI id; Bo paid ₹600 for both, so Asha owes Bo ₹300. */
async function owing(browser: import("@playwright/test").Browser) {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "flat");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto("/me");
  await b.fill("#upi", "bo@okaxis");
  await btn(b, "save").click();
  await waitIdle(b);
  await join(b, code);
  await addExpense(b, "600", "groceries");
  await waitIdle(b);
  await a.goto(`/g/${gid}`);
  await expect(a.locator(".hero")).toContainText("you owe");
  return { a, b, gid };
}

async function balances(page: Page, gid: string) {
  const g = (await serverGroup(page, gid))!;
  const net: Record<string, number> = {};
  for (const e of g.expenses) for (const s of e.shares) net[g.members.find((m) => m.id === s.member_id)!.name] = (net[g.members.find((m) => m.id === s.member_id)!.name] ?? 0) + s.paid - s.owed;
  return net;
}

test("record the suggested payment: everyone is square", async ({ browser }) => {
  const { a, gid } = await owing(browser);
  await btn(a, "settle up").click();
  const row = a.locator("a.row", { hasText: "you → bo" });
  await expect(row).toContainText("₹300.00");
  await row.click();
  await expect(a.locator("#pay-amt")).toHaveValue("300");
  await btn(a, "record payment").click();
  await expect(a.locator(".hero")).toContainText("settled up");
  await expect(a.locator(".entry", { hasText: "you → bo" })).toContainText("settlement");
  await waitIdle(a);
  expect(await balances(a, gid)).toEqual({ asha: 0, bo: 0 });
});

test("a custom partial payment, with full-amount auto-fill and quick-fill chip", async ({ browser }) => {
  const { a, gid } = await owing(browser);
  await a.goto(`/g/${gid}/settle`);
  await btn(a, "record another payment").click();
  // In a 2-person group the other person and full owed amount are pre-filled automatically.
  await expect(a.locator("#pay-amt")).toHaveValue("300");
  const fullChip = a.locator(".sheet .pick", { hasText: "full ₹300.00" });
  await expect(fullChip).toHaveClass(/\bon\b/);
  // Typing a partial amount deselects the full chip; tapping the chip snaps right back to full.
  await a.fill("#pay-amt", "100");
  await expect(fullChip).not.toHaveClass(/\bon\b/);
  await fullChip.click();
  await expect(a.locator("#pay-amt")).toHaveValue("300");
  // Now record a partial payment of 100.
  await a.fill("#pay-amt", "100");
  await btn(a, "record payment").click();
  await expect(a.locator(".hero")).toContainText("200.00");
  await waitIdle(a);
  expect(await balances(a, gid)).toEqual({ asha: -20000, bo: 20000 });
});

test("pay via UPI: the link is right, and coming back asks whether it went through", async ({ browser }) => {
  const { a, gid } = await owing(browser);
  await a.goto(`/g/${gid}/settle`);
  await a.locator("a.row", { hasText: "you → bo" }).click();
  const pay = btn(a, "pay via upi");
  const href = new URL((await pay.getAttribute("href"))!);
  expect(href.protocol).toBe("upi:");
  expect(href.searchParams.get("pa")).toBe("bo@okaxis");
  expect(href.searchParams.get("am")).toBe("300.00");
  expect(href.searchParams.get("cu")).toBe("INR");
  expect(href.searchParams.get("tn")).toContain("flat");
  // Tap it without leaving the page (there's no UPI app here), then "come back".
  await pay.evaluate((el) => el.addEventListener("click", (e) => e.preventDefault(), { once: true }));
  await pay.click();
  await a.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(a.locator(".sheet")).toContainText("did the upi payment go through?");
  await a.locator(".sheet .btn", { hasText: /^no$/ }).click();
  await expect(btn(a, "record payment")).toBeVisible();
  await pay.evaluate((el) => el.addEventListener("click", (e) => e.preventDefault(), { once: true }));
  await pay.click();
  await a.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await btn(a, "yes, record it").click();
  await expect(a.locator(".hero")).toContainText("settled up");
  await waitIdle(a);
  expect(await balances(a, gid)).toEqual({ asha: 0, bo: 0 });
});

test("no UPI id: says so, and still lets you record it", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "flat");
  await a.goto(`/g/${gid}/info`);
  await a.fill("#addname", "rahul");
  await btn(a, "add").click();
  await expect(a.locator(".kv", { hasText: "rahul" })).toBeVisible();
  await waitIdle(a);
  await a.goto(`/g/${gid}/settle`);
  await btn(a, "record another payment").click();
  await chip(a, "to-l", "rahul").click();
  await a.fill("#pay-amt", "50");
  await expect(a.locator(".sheet")).toContainText("rahul hasn't added a upi id");
  await expect(btn(a, "pay via upi")).toHaveCount(0);
});

test("edit and delete a recorded payment", async ({ browser }) => {
  const { a, gid } = await owing(browser);
  await a.goto(`/g/${gid}/settle`);
  await a.locator("a.row", { hasText: "you → bo" }).click();
  await btn(a, "record payment").click();
  await waitIdle(a);
  await a.locator(".entry", { hasText: "you → bo" }).click();
  await expect(a.locator(".sheet")).toContainText("payment");
  await a.fill("#amt", "250");
  await btn(a, "save").click();
  await expect(a.locator(".hero")).toContainText("50.00");
  await waitIdle(a);
  expect(await balances(a, gid)).toEqual({ asha: -5000, bo: 5000 });
  await a.locator(".entry", { hasText: "you → bo" }).click();
  await btn(a, "delete").click();
  await btn(a, "really delete?").click();
  await expect(a.locator(".hero")).toContainText("300.00");
  await waitIdle(a);
  expect(await balances(a, gid)).toEqual({ asha: -30000, bo: 30000 });
});
