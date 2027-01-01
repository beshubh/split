/**
 * Feature: home from 768 px up. The groups are listed once: in the sidebar, or on home on a phone.
 * Home shows the totals, who to settle with and the latest entries of every group. A debt opens its
 * payment; closing it comes back to home, recording it reaches the server. Every width, dark, offline.
 */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { addExpense, btn, groupWith, serverGroup, signIn } from "../../../../tests/e2e/helpers";
import { at, fits, idle, PHONE, record, shot } from "./proof";

test("home across groups, at every width", async ({ browser }) => {
  test.setTimeout(150_000);
  // The helpers assume a phone, so the groups are made on one.
  const ctx = await browser.newContext(PHONE);
  const p = await ctx.newPage();
  await signIn(p, "shubh");
  const goa = await groupWith(p, "goa trip", ["asha", "bo"]);
  await addExpense(p, "2400", "villa deposit");
  await idle(p);
  const d = await (await browser.newContext({ ...at(1440, 900), storageState: await ctx.storageState() })).newPage();
  await d.goto("/");
  await expect(d.locator(".home .entry")).toHaveCount(1);
  await shot(d, "1440-one-currency");

  await p.goto("/");
  await groupWith(p, "office lunches with the whole team", ["dee"]);
  await btn(p, "+ add").click();
  await p.fill("#amt", "2500");
  await p.fill("#desc", "team lunch at the long-named place");
  await p.locator(".tok[data-part=payer]").first().click();
  await p.locator("[aria-labelledby=payer-l] .pick", { hasText: "dee" }).click();
  await btn(p, "save").click();
  await expect(p.locator(".sheet")).toHaveCount(0);
  await idle(p);
  await p.goto("/new");
  await p.fill("#gname", "lisbon weekend");
  await p.locator(".pick", { hasText: "eur" }).click();
  await btn(p, "create").click();
  await p.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  const lisbon = p.url().split("/g/")[1]!;
  await idle(p);
  await p.goto(`/g/${lisbon}/info`);
  await p.fill("#addname", "ines");
  await btn(p, "add").click();
  await expect(p.locator(".kv", { hasText: "ines" })).toBeVisible();
  await idle(p);
  await p.goto(`/g/${lisbon}`);
  await addExpense(p, "91", "dinner in alfama");
  await idle(p);

  await d.reload();
  await expect(d.locator(".side .row.grp")).toHaveCount(3);
  await expect(d.locator(".layer.active .row.grp")).toHaveCount(0);
  await expect(d.locator(".side .total")).toHaveCount(0);
  await expect(d.locator("section[aria-label='you owe'] .debt")).toHaveText(/dee.*-₹1,250\.00/);
  await expect(d.locator("section[aria-label='owed to you'] .debt")).toHaveCount(3);
  await fits(d);
  await shot(d, "1440-home");

  const asha = d.locator(".debt", { hasText: "asha" });
  await asha.click();
  await expect(d.locator(".sheet #pay-amt")).toHaveValue("800");
  await d.waitForTimeout(300);
  await shot(d, "1440-pay");
  await d.locator(".sheet-head .btn.glyph").click();
  await expect(d).toHaveURL(/:\d+\/$/);
  await asha.click();
  await btn(d, "record payment").click();
  await expect(d).toHaveURL(new RegExp(`/g/${goa}$`));
  await idle(d);
  const g = (await serverGroup(d, goa))!;
  record("goa-on-the-server", g.expenses.map((e) => ({ kind: e.kind, amount: e.amount })));
  expect(g.expenses.filter((e) => e.kind === "settlement").map((e) => e.amount)).toEqual([80000]);
  await d.locator(".side .nav", { hasText: "home" }).click();
  await expect(asha).toHaveCount(0);
  await expect(d.locator(".home .entry", { hasText: "asha paid you" })).toBeVisible();

  const storageState = await ctx.storageState();
  await Promise.all(
    ([[1200, 800], [1024, 768], [820, 1180], [768, 1024]] as const).map(async ([w, h]) => {
      const t = await (await browser.newContext({ ...at(w, h), storageState })).newPage();
      await t.goto("/");
      await expect(t.locator(".side .row.grp")).toHaveCount(3);
      await expect(t.locator(".layer.active .row.grp")).toHaveCount(0);
      await expect(t.locator(".debt")).toHaveCount(3);
      await fits(t);
      await shot(t, `${w}-home`);
      await t.goto(`/g/${goa}`);
      await expect(t.locator(".layer.active .hero")).toBeVisible();
      await fits(t);
      await shot(t, `${w}-group`);
    }),
  );
  for (const w of [390, 320]) {
    const t = await (await browser.newContext({ ...PHONE, viewport: { width: w, height: 844 }, storageState })).newPage();
    await t.goto("/");
    await expect(t.locator(".side")).toHaveCount(0);
    await expect(t.locator(".layer.active .row.grp")).toHaveCount(3);
    await fits(t);
    await shot(t, `${w}-home`);
  }

  // The narrowest sidebar, dark, offline with a change waiting: the status still fits beside "me".
  const n = await (await browser.newContext({ ...at(768, 1024), colorScheme: "dark", storageState })).newPage();
  await n.goto(`/g/${goa}`);
  await idle(n);
  await n.context().setOffline(true);
  await btn(n, "+ add").click();
  await n.fill("#amt", "30");
  await n.fill("#desc", "chai");
  await btn(n, "save").click();
  await expect(n.locator(".side .status")).toHaveText(/offline · 1/);
  await n.locator(".side .nav", { hasText: "home" }).click();
  await expect(n.locator(".home .entry.pending", { hasText: "chai" })).toBeVisible();
  const status = (await n.locator(".side .status").boundingBox())!;
  const key = (await n.locator(".side-top .btn").boundingBox())!;
  expect(status.x + status.width).toBeLessThanOrEqual(key.x);
  expect(key.x + key.width).toBeLessThanOrEqual(240);
  await shot(n, "768-dark-offline");
  await n.context().setOffline(false);
  await idle(n);
});
