/** Feature: multi-currency. A euro expense in a rupee group, an exact split in euros, a card-statement override, seen by the other person. */
import { convertMinor, convertSplit } from "../../../../shared/fx";
import { formatMoney } from "../../../../shared/money";
import { expect, test } from "../../../../tests/e2e/fixtures";
import { btn, inviteCode, join, newGroup, openPart, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { idle, record, shot } from "./proof";

test("fx: EUR expense in an INR group, exact split, override, other person sees it", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, `fx ${Date.now()}`);
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await a.goto(`/g/${gid}`);
  await expect(a.locator(".tags-ppl")).toContainText("bo");

  // fx-pick: the symbol by the amount opens the picker; search by name.
  await btn(a, "+ add").click();
  await a.fill("#amt", "50");
  await a.fill("#desc", "dinner");
  await a.getByRole("button", { name: "paid in INR: change currency" }).click();
  await a.getByLabel("search currencies").fill("euro");
  await shot(a, "picker-search-euro");
  await a.getByRole("option", { name: /EUR/ }).first().click();
  await expect(a.getByRole("button", { name: "paid in EUR: change currency" })).toHaveText("€");

  // fx-convert: the line shows the converted total and the rate.
  const line = a.locator(".fx-line");
  await expect(line).toContainText(/1 EUR = ₹[\d.]+/);
  const rate = Number((await line.innerText()).match(/1 EUR = ₹([\d.]+)/)![1]);
  await expect(line.locator("b")).toHaveText(formatMoney(convertMinor(5000, "EUR", "INR", rate), "INR"));
  await shot(a, "converted-at-day-rate");

  // fx-override: the total from a card statement wins; the rate follows.
  await a.locator(".tok[data-part=fx]").click();
  await a.fill("#fx-total", "4520");
  await expect(line.locator("b")).toHaveText("₹4,520.00");
  await expect(line).toContainText("1 EUR = ₹90.40");

  // fx-exact: exact amounts are typed in euros; save shows rupees.
  await openPart(a, "split");
  await a.locator(".pick", { hasText: /^exact$/ }).click();
  await a.getByLabel("exact for you").fill("30");
  await a.getByLabel("exact for bo").fill("20");
  await expect(btn(a, "save")).toHaveText("save ₹4,520.00");
  await shot(a, "override-and-exact-split");
  await btn(a, "save").click();
  await expect(a.locator(".entry", { hasText: "dinner" })).toContainText("€50.00 (₹4,520.00)");
  await shot(a, "ledger-original-and-converted");
  await idle(a);

  // Side effect: what the server stored.
  const g = (await serverGroup(a, gid))!;
  const e = g.expenses.find((x) => x.description === "dinner")!;
  record("server-expense", e);
  const me = g.group.my_member_id;
  const bo = g.members.find((m) => m.name === "bo")!.id;
  expect(e).toMatchObject({ amount: 452000, orig_currency: "EUR", orig_amount: 5000, fx_rate: 90.4, split_mode: "exact" });
  const owed = convertSplit(452000, { [me]: 3000, [bo]: 2000 });
  expect(Object.fromEntries(e.shares.map((s) => [s.member_id, s.owed]))).toEqual(owed);

  // fx-other: bo sees the original and owes in rupees.
  await b.goto(`/g/${gid}`);
  await expect(b.locator(".entry", { hasText: "dinner" })).toContainText("€50.00 (₹4,520.00)");
  await expect(b.locator(".hero")).toContainText(formatMoney(-owed[bo]!, "INR"));
  await shot(b, "other-person-sees-it");

  // fx-refill: reopening brings back the euros, the override and the split.
  await a.locator(".entry", { hasText: "dinner" }).click();
  await expect(a.locator("#amt")).toHaveValue("50");
  await expect(a.locator(".fx-line b")).toHaveText("₹4,520.00");
  await openPart(a, "split");
  await expect(a.getByLabel("exact for you")).toHaveValue("30");
  await shot(a, "reopened-refilled");
});
