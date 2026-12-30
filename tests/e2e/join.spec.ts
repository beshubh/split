/** Every way into a group: link signed in or out, typed code, pasted URL, already a member, account switches. */
import type { SyncResponse } from "../../shared/api";
import { expect, type Page, test } from "./fixtures";
import { active, addExpense, apiFrom, btn, inviteCode, joinBtn, newGroup, signIn, waitIdle } from "./helpers";

/** The members the server has for a group, by name: proof the join reached D1. */
async function serverMembers(page: Page, gid: string): Promise<string[]> {
  const s = await apiFrom<SyncResponse>(page, "POST", "/sync", { groups: {} });
  return (s.groups.find((g) => g.group.id === gid)?.members ?? []).filter((m) => m.removed_at === null).map((m) => m.name).sort();
}

async function setup(browser: import("@playwright/test").Browser) {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "goa trip");
  await addExpense(a, "900", "villa");
  await waitIdle(a);
  const code = await inviteCode(a, gid);
  return { a, gid, code };
}

/** After joining, the group is really there: on screen, after a reload, and in D1. */
async function joined(page: Page, gid: string, asName: string) {
  await expect(page).toHaveURL(new RegExp(`/g/${gid}$`));
  await expect(active(page).locator(".top h1")).toHaveText("goa trip");
  await expect(active(page).locator(".entry", { hasText: "villa" })).toBeVisible();
  expect(await serverMembers(page, gid)).toContain(asName);
  await page.reload();
  await expect(active(page).locator(".top h1")).toHaveText("goa trip");
}

test("join from a link while signed in", async ({ browser }) => {
  const { gid, code } = await setup(browser);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto(`/join/${code}`);
  await expect(b.locator("main")).toContainText("join goa trip");
  await joinBtn(b).click();
  await joined(b, gid, "bo");
});

test("join from a link while signed out: sign in, come back to the invite, join", async ({ browser }) => {
  const { gid, code } = await setup(browser);
  const b = await (await browser.newContext()).newPage();
  await b.goto(`/join/${code}`);
  await b.getByLabel("dev name").fill(`cy${Date.now()}`);
  await btn(b, "dev sign in").click();
  await expect(b).toHaveURL(new RegExp(`/join/${code}$`));
  await joinBtn(b).click();
  await expect(b).toHaveURL(new RegExp(`/g/${gid}$`));
  await expect(b.locator(".entry", { hasText: "villa" })).toBeVisible();
});

test("join by typing the code, in any case, with or without the dash", async ({ browser }) => {
  const { gid, code } = await setup(browser);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto("/join");
  await b.fill("#code", `${code.slice(0, 5).toLowerCase()}-${code.slice(5).toLowerCase()}`);
  await btn(b, "look up").click();
  await joinBtn(b).click();
  await joined(b, gid, "bo");
});

test("join by pasting the whole invite link", async ({ browser }) => {
  const { gid, code } = await setup(browser);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto("/join");
  await b.fill("#code", `https://split.funlabs.systems/join/${code}`);
  await btn(b, "look up").click();
  await joinBtn(b).click();
  await joined(b, gid, "bo");
});

test("opening an invite link directly shows loading, never the empty code form", async ({ browser }) => {
  const { code } = await setup(browser);
  const ctx = await browser.newContext();
  const b = await ctx.newPage();
  await signIn(b, "bo");
  await b.addInitScript(() => {
    new MutationObserver(() => {
      if (document.getElementById("code")) (window as unknown as { sawForm: boolean }).sawForm = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await b.route("**/api/invites/*", async (r) => {
    await new Promise((x) => setTimeout(x, 800));
    await r.continue();
  });
  await b.goto(`/join/${code}`);
  await expect(b.locator("main")).toContainText(/loading|looking/);
  await expect(joinBtn(b)).toBeVisible();
  expect(await b.evaluate(() => (window as unknown as { sawForm?: boolean }).sawForm ?? false)).toBe(false);
});

test("already a member, on a device that hasn't synced the group yet: names the account and opens the group", async ({ browser }) => {
  const { a, gid, code } = await setup(browser);
  const email = await a.evaluate(() => fetch("/api/me").then((r) => r.json()).then((m: { email: string }) => m.email));
  // The same account on a second device, whose first sync is slow.
  const ctx = await browser.newContext();
  const b = await ctx.newPage();
  await b.route("**/api/sync", async (r) => {
    await new Promise((x) => setTimeout(x, 1500));
    await r.continue();
  });
  await b.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=asha&next=/join/${code}`);
  await expect(b.locator(".invite-card")).toContainText("you're already in");
  await expect(b.locator(".invite-card h2")).toHaveText("goa trip");
  await expect(b.locator("main")).toContainText(email);
  await btn(b, "open it").click();
  await expect(b).toHaveURL(new RegExp(`/g/${gid}$`));
  await expect(b.locator(".top h1")).toHaveText("goa trip");
  await expect(b.locator(".entry", { hasText: "villa" })).toBeVisible();
});

test("a group link on a device that hasn't synced it shows loading, then the group, not 'not found'", async ({ browser }) => {
  const { a, gid } = await setup(browser);
  const email = await a.evaluate(() => fetch("/api/me").then((r) => r.json()).then((m: { email: string }) => m.email));
  const b = await (await browser.newContext()).newPage();
  await b.route("**/api/sync", async (r) => {
    await new Promise((x) => setTimeout(x, 1500));
    await r.continue();
  });
  await b.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=asha&next=/g/${gid}`);
  await expect(b.locator("main")).toContainText("loading");
  await expect(b.locator(".top h1")).not.toHaveText("not found");
  await expect(b.locator(".top h1")).toHaveText("goa trip");
  // A group that really doesn't exist still says so, once a sync has had its say.
  await b.goto(`/g/0190a000-0000-7000-8000-000000000000`);
  await expect(b.locator(".top h1")).toHaveText("not found", { timeout: 10_000 });
});

test("switching Google accounts without signing out: the device takes on the new account cleanly", async ({ browser }) => {
  const { gid, code } = await setup(browser);
  // Bo's device has Bo's own group and data in IndexedDB...
  const ctx = await browser.newContext();
  const b = await ctx.newPage();
  await signIn(b, "bo");
  await newGroup(b, "bo's flat");
  await waitIdle(b);
  // ...then signs in as Cy (no sign-out) and follows an invite link.
  const cy = `cy-${Date.now()}@e2e.local`;
  await b.goto(`/api/auth/dev?email=${encodeURIComponent(cy)}&name=cy&next=/join/${code}`);
  await expect(b.locator("main")).toContainText("join goa trip");
  await expect(b.locator("main")).toContainText(cy);
  await joinBtn(b).click();
  await joined(b, gid, "cy");
  await b.goto("/");
  await expect(b.locator(".row", { hasText: "goa trip" })).toBeVisible();
  // Bo's data is gone from the device: it belongs to another account.
  await expect(b.locator(".row", { hasText: "bo's flat" })).toHaveCount(0);
  await b.goto("/me");
  await expect(b.locator("main")).toContainText(cy);
});

test("claiming a name keeps what was added for it", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "goa trip");
  await a.goto(`/g/${gid}/info`);
  await a.fill("#addname", "bo");
  await btn(a, "add").click();
  await expect(a.locator(".kv", { hasText: "bo" })).toBeVisible();
  await waitIdle(a);
  await a.goto(`/g/${gid}`);
  await addExpense(a, "900", "villa");
  await waitIdle(a);
  const code = await inviteCode(a, gid);

  const b = await (await browser.newContext()).newPage();
  await signIn(b, "robert");
  await b.goto(`/join/${code}`);
  await b.locator(".pick", { hasText: /^bo$/ }).click();
  await joinBtn(b).click();
  await expect(b).toHaveURL(new RegExp(`/g/${gid}$`));
  // Bo owes 450 of the villa: it's now "you".
  await expect(b.locator(".hero")).toContainText("you owe");
  await expect(b.locator(".hero")).toContainText("450.00");
  await b.goto(`/g/${gid}/info`);
  await expect(b.locator(".kv", { hasText: "you (bo)" })).toBeVisible();
  expect(await serverMembers(b, gid)).toEqual(["asha", "bo"]);
});

test("a bad, replaced or offline code says why", async ({ browser }) => {
  const { a, gid, code } = await setup(browser);
  const ctx = await browser.newContext();
  const b = await ctx.newPage();
  await signIn(b, "bo");
  await b.goto("/join/ZZZZZ-ZZZZZ");
  await expect(b.locator(".err")).toContainText("no group has that code");
  await b.goto("/join/abc");
  await expect(b.locator(".err")).toContainText("doesn't look right");
  // Replace the code: the old one stops working.
  await a.goto(`/g/${gid}/info`);
  await btn(a, "show code").click();
  await btn(a, "new code").click();
  await expect(a.locator(".code")).not.toHaveText(`${code.slice(0, 5)}-${code.slice(5)}`);
  await waitIdle(a);
  await b.goto(`/join/${code}`);
  await expect(b.locator(".err")).toContainText("no group has that code");
  const fresh = await inviteCode(a, gid);
  await b.goto("/");
  await ctx.setOffline(true);
  await b.evaluate((c) => {
    const path = "/web/src/ui/router.ts"; // served by Vite in the browser
    return import(path).then((m: { navigate: (to: string) => void }) => m.navigate(`/join/${c}`));
  }, fresh);
  await expect(b.locator(".err")).toContainText("needs a connection");
  await ctx.setOffline(false);
});
