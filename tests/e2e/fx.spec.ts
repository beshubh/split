/**
 * Expenses paid in another currency, in an INR group. Expected amounts are worked out from the
 * rate the app shows ("1 EUR = ₹…"), so these pass with the dev rate table or live rates.
 */
import { convertMinor, convertSplit, impliedRate } from "../../shared/fx";
import { formatMoney } from "../../shared/money";
import { split } from "../../shared/splits";
import { expect, type Page, test } from "./fixtures";
import { btn, inviteCode, join, newGroup, openPart, serverGroup, signIn, waitIdle } from "./helpers";

/** Opens the add sheet with an amount and description, paid in `search`'s first match. */
async function foreignExpense(page: Page, amount: string, desc: string, search: string, code: string) {
  await btn(page, "+ add").click();
  await page.fill("#amt", amount);
  await page.fill("#desc", desc);
  await page.locator("button.pre").click();
  await page.fill("#cur-q", search);
  await page.locator(".cur-row", { hasText: new RegExp(`^${code}`) }).first().click();
  await expect(page.locator("button.pre")).toHaveAttribute("aria-label", `paid in ${code}: change currency`);
}

/** The rate on the conversion line: "1 EUR = ₹100.00" -> 100. */
async function shownRate(page: Page, code: string): Promise<number> {
  const line = page.locator(".fx-line");
  await expect(line).toContainText(new RegExp(`1 ${code} = ₹[\\d.]+`));
  const m = (await line.innerText()).match(new RegExp(`1 ${code} = ₹([\\d.]+)`))!;
  return Number(m[1]);
}

test("EUR (exact split) and JPY (card-statement total) in an INR group: the other person sees both, edits refill", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "goa");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  await a.goto(`/g/${gid}`);
  await expect(a.locator(".tags-ppl")).toContainText("bo");

  // Picking a foreign currency before typing an amount shows the live rate cleanly (no "= ?").
  await btn(a, "+ add").click();
  await a.locator("button.pre").click();
  await a.fill("#cur-q", "eur");
  await a.locator(".cur-row", { hasText: /^EUR/ }).first().click();
  await expect(a.locator(".fx-line")).not.toContainText("= ?");
  await shownRate(a, "EUR");
  await a.locator(".sheet-head .btn.glyph").click();

  // €50.00: asha 30, bo 20, in euros.
  await foreignExpense(a, "50", "dinner", "eur", "EUR");
  const eurRate = await shownRate(a, "EUR");
  const eurTotal = convertMinor(5000, "EUR", "INR", eurRate);
  await expect(a.locator(".fx-line b")).toHaveText(formatMoney(eurTotal, "INR"));
  await openPart(a, "split");
  await a.locator(".pick", { hasText: /^exact$/ }).click();
  await a.getByLabel("exact for you").fill("30");
  await a.getByLabel("exact for bo").fill("20");
  await expect(btn(a, "save")).toHaveText(`save ${formatMoney(eurTotal, "INR")}`);
  await btn(a, "save").click();
  await expect(a.locator(".entry", { hasText: "dinner" })).toContainText(`€50.00 (${formatMoney(eurTotal, "INR")})`);

  // ¥8,000 (yen: no decimals), the card was charged ₹4,321.09.
  await foreignExpense(a, "8000", "ramen", "yen", "JPY");
  await shownRate(a, "JPY");
  await a.locator(".tok[data-part=fx]").click();
  await a.fill("#fx-total", "4321.09");
  await expect(a.locator(".fx-line b")).toHaveText("₹4,321.09");
  const yenRate = impliedRate(8000, "JPY", 432109, "INR");
  expect(await shownRate(a, "JPY")).toBe(yenRate);
  await expect(a.locator("#fx-rate")).toHaveValue(String(yenRate));
  await btn(a, "save").click();
  await expect(a.locator(".entry", { hasText: "ramen" })).toContainText("¥8,000 (₹4,321.09)");
  await waitIdle(a);

  // What the server holds: group-currency amounts that add up, plus what was paid and at what rate.
  const g = (await serverGroup(a, gid))!;
  const me = g.group.my_member_id;
  const bo = g.members.find((m) => m.name === "bo")!.id;
  const dinner = g.expenses.find((e) => e.description === "dinner")!;
  expect(dinner).toMatchObject({ amount: eurTotal, orig_currency: "EUR", orig_amount: 5000, fx_rate: eurRate, split_mode: "exact" });
  const eurOwed = convertSplit(eurTotal, { [me]: 3000, [bo]: 2000 });
  expect(Object.fromEntries(dinner.shares.map((s) => [s.member_id, s.owed]))).toEqual(eurOwed);
  const ramen = g.expenses.find((e) => e.description === "ramen")!;
  expect(ramen).toMatchObject({ amount: 432109, orig_currency: "JPY", orig_amount: 8000, fx_rate: yenRate });
  expect(ramen.shares.reduce((s, x) => s + x.owed, 0)).toBe(432109);

  // Bo sees both, and owes in rupees.
  const yenOwed = split(432109, "equal", { [me]: 1, [bo]: 1 });
  if (!yenOwed.ok) throw new Error(yenOwed.error);
  const boOwes = eurOwed[bo]! + yenOwed.owed[bo]!;
  await b.goto(`/g/${gid}`);
  await expect(b.locator(".entry", { hasText: "dinner" })).toContainText(`€50.00 (${formatMoney(eurTotal, "INR")})`);
  await expect(b.locator(".entry", { hasText: "ramen" })).toContainText("¥8,000 (₹4,321.09)");
  await expect(b.locator(".hero")).toContainText(formatMoney(-boOwes, "INR"));
  await b.goto(`/g/${gid}/settle`);
  await expect(b.locator("main")).toContainText(formatMoney(boOwes, "INR"));

  // Reopening refills what was paid, in what, and how it was split.
  await a.locator(".entry", { hasText: "dinner" }).click();
  await expect(a.locator("#amt")).toHaveValue("50");
  await expect(a.locator("button.pre")).toHaveText("€");
  expect(await shownRate(a, "EUR")).toBe(eurRate);
  await openPart(a, "split");
  await expect(a.getByLabel("exact for you")).toHaveValue("30");
  await expect(a.getByLabel("exact for bo")).toHaveValue("20");
  await a.locator(".sheet-head .btn.glyph").click();
  await a.locator(".entry", { hasText: "ramen" }).click();
  await expect(a.locator("#amt")).toHaveValue("8000");
  await expect(a.locator(".fx-line b")).toHaveText("₹4,321.09");
  await a.locator(".tok[data-part=fx]").click();
  await expect(a.locator("#fx-total")).toHaveValue("4321.09");
});

test("offline: converts at once with the rates already on the device, and syncs later", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "london");
  await page.goto(`/g/${gid}`);
  await waitIdle(page);
  // The latest rates are on this device (fetched at start).
  await expect
    .poll(() => page.evaluate(() => import("/web/src/store/fx.ts" as string).then((m: { fxLatest: { value: unknown } }) => m.fxLatest.value !== null)))
    .toBe(true);

  await ctx.setOffline(true);
  await foreignExpense(page, "20", "taxi", "pound", "GBP");
  const rate = await shownRate(page, "GBP");
  const total = convertMinor(2000, "GBP", "INR", rate);
  await expect(page.locator(".fx-line b")).toHaveText(formatMoney(total, "INR"));
  await btn(page, "save").click();
  await expect(page.locator(".entry", { hasText: "taxi" })).toContainText(`£20.00 (${formatMoney(total, "INR")})`);

  await ctx.setOffline(false);
  await waitIdle(page);
  const taxi = (await serverGroup(page, gid))!.expenses.find((e) => e.description === "taxi")!;
  expect(taxi).toMatchObject({ amount: total, orig_currency: "GBP", orig_amount: 2000, fx_rate: rate });
});

test("legacy pre-FX expenses cached without orig_* fields open with their real amount, not N.aN", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "thailand");
  await btn(page, "+ add").click();
  await page.fill("#amt", "14934");
  await page.fill("#desc", "flight");
  await btn(page, "save").click();
  await waitIdle(page);

  // Strip orig_currency/orig_amount/fx_rate in IndexedDB to simulate an expense cached before multi-currency shipped.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("split-v1");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const d = req.result;
          const tx = d.transaction("expenses", "readwrite");
          const store = tx.objectStore("expenses");
          const all = store.getAll();
          all.onsuccess = () => {
            for (const row of all.result as Record<string, unknown>[]) {
              delete row.orig_currency;
              delete row.orig_amount;
              delete row.fx_rate;
              store.put(row);
            }
          };
          tx.oncomplete = () => {
            d.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );

  await page.reload();
  await page.locator(".entry", { hasText: "flight" }).click();
  await expect(page.locator("#amt")).toHaveValue("14934");
  await ctx.close();
});
