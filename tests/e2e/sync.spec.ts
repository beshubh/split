import { expect, test } from "./fixtures";
import type { Activity, SyncResponse } from "../../shared/api";
import { active, addExpense, apiFrom, btn, inviteCode, join, newGroup, signIn, waitIdle } from "./helpers";

test("two people in one group see each other's changes within 20 s", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  await signIn(b, "bo");
  const gid = await newGroup(a, "goa trip");
  const code = await inviteCode(a, gid);
  await join(b, code);
  await a.goto(`/g/${gid}`);
  // Adding before her device knows bo joined would split it without bo.
  await expect(a.locator(".tags-ppl")).toContainText("bo");

  await addExpense(a, "1200", "dinner");
  await expect(b.locator(".entry", { hasText: "dinner" })).toBeVisible({ timeout: 21_000 });
  await expect(b.locator(".hero")).toContainText("you owe");

  await addExpense(b, "300", "cab to airport");
  await expect(a.locator(".entry", { hasText: "cab to airport" })).toBeVisible({ timeout: 21_000 });
});

test("₹100 split three ways is 33.34 / 33.33 / 33.33 and nets to zero", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await newGroup(page, "lunch");
  await page.goto(`/g/${gid}/info`);
  for (const name of ["bo", "cy"]) {
    await page.fill("#addname", name);
    await btn(page, "add").click();
    await expect(page.locator(".kv", { hasText: name })).toBeVisible();
  }
  await waitIdle(page);
  await page.goto(`/g/${gid}`);
  await addExpense(page, "100", "thali");
  const entry = page.locator(".entry", { hasText: "thali" });
  await expect(entry).toContainText("₹100.00");
  // Your member id is the oldest, so the extra paisa is yours: you owe 33.34 and are owed 66.66.
  await expect(entry.locator(".lbl")).toHaveText("you lent");
  await expect(entry.locator(".mine")).toHaveText(/\+₹66\.66/);
  await waitIdle(page);
  const s = await apiFrom<SyncResponse>(page, "POST", "/sync", { groups: {} });
  const e = s.groups.find((g) => g.group.id === gid)!.expenses.find((x) => x.description === "thali")!;
  expect(e.shares.map((x) => x.owed).sort()).toEqual([3333, 3333, 3334]);
  await page.goto(`/g/${gid}/settle`);
  const rows = page.locator(".kv");
  await expect(rows).toHaveCount(3);
  const text = (await rows.allInnerTexts()).join("\n");
  const bal = [...text.matchAll(/([+-])₹(\d+)\.(\d\d)/g)].map((m) => (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 100 + Number(m[3])));
  expect(bal.sort((x, y) => x - y)).toEqual([-3333, -3333, 6666]);
  expect(bal.reduce((x, y) => x + y, 0)).toBe(0);
});

test("offline: add 3, edit one, kill the app, reconnect: each syncs exactly once", async ({ browser }) => {
  const ctx = await browser.newContext();
  let page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "flat");
  await waitIdle(page);

  await ctx.setOffline(true);
  await addExpense(page, "100", "milk");
  await addExpense(page, "200", "bread");
  await addExpense(page, "300", "eggs");
  // Edit the first one queued: the outbox tried it once while offline, which must not stop merging.
  await page.locator(".entry", { hasText: "milk" }).click();
  await page.fill("#amt", "150");
  await btn(page, "save").click();
  await page.locator(".entry", { hasText: "bread" }).click();
  await page.fill("#amt", "250");
  await btn(page, "save").click();
  // Created and deleted while offline: never sent at all.
  await addExpense(page, "999", "oops");
  await page.locator(".entry", { hasText: "oops" }).click();
  await btn(page, "delete").click();
  await btn(page, "really delete?").click();
  await expect(active(page).locator(".status")).toHaveText(/offline · 3$/);
  await expect(active(page).locator(".status")).toHaveAttribute("aria-label", "offline, 3 changes waiting to sync");
  await expect(page.locator(".entry.pending")).toHaveCount(3);

  // Kill the app: close the page, then reconnect and open it again.
  await page.close();
  await ctx.setOffline(false);
  page = await ctx.newPage();
  await page.goto(`/g/${gid}`);
  await expect(page.locator(".entry")).toHaveCount(3);
  await waitIdle(page);
  await expect(page.locator(".entry.pending")).toHaveCount(0);

  const s = await apiFrom<SyncResponse>(page, "POST", "/sync", { groups: {} });
  const ex = s.groups.find((g) => g.group.id === gid)!.expenses;
  expect(ex.map((e) => [e.description, e.amount]).sort()).toEqual([
    ["bread", 25000],
    ["eggs", 30000],
    ["milk", 15000],
  ]);
  const act = await apiFrom<{ items: Activity[] }>(page, "GET", `/groups/${gid}/activity`);
  const creates = act.items.filter((x) => x.action === "expense.create");
  expect(creates).toHaveLength(3);
  // The offline edits were folded into their creates: one request each, no separate updates or deletes.
  expect(act.items.filter((x) => x.action === "expense.update")).toHaveLength(0);
  expect(act.items.filter((x) => x.action === "expense.delete")).toHaveLength(0);
  expect(JSON.stringify(act.items)).not.toContain("oops");
});

test("two people editing one expense get a conflict choice, and nothing is lost", async ({ browser }) => {
  const actx = await browser.newContext();
  const bctx = await browser.newContext();
  const a = await actx.newPage();
  const b = await bctx.newPage();
  await signIn(a, "asha");
  await signIn(b, "bo");
  const gid = await newGroup(a, "trip");
  const code = await inviteCode(a, gid);
  await join(b, code);
  await a.goto(`/g/${gid}`);
  await addExpense(a, "1000", "hotel");
  await waitIdle(a);
  await expect(b.locator(".entry", { hasText: "hotel" })).toBeVisible({ timeout: 21_000 });

  // Bo edits offline; Asha edits the same expense online first.
  await bctx.setOffline(true);
  await b.locator(".entry", { hasText: "hotel" }).click();
  await b.fill("#desc", "hotel (bo)");
  await btn(b, "save").click();
  await a.locator(".entry", { hasText: "hotel" }).click();
  await a.fill("#desc", "hotel (asha)");
  await btn(a, "save").click();
  await waitIdle(a);

  await bctx.setOffline(false);
  await expect(active(b).locator(".status")).toHaveText(/1 conflict/, { timeout: 20_000 });
  // Bo's version is still on his screen while he decides.
  await expect(b.locator(".entry", { hasText: "hotel (bo)" })).toBeVisible();
  await active(b).locator(".status").click();
  await expect(b.locator(".card", { hasText: "hotel (bo)" })).toBeVisible();
  await expect(b.locator(".card", { hasText: "hotel (asha)" })).toBeVisible();
  await btn(b, "keep mine").click();
  await expect(active(b).locator(".status")).toHaveText(/ok/, { timeout: 20_000 });

  await expect(a.locator(".entry", { hasText: "hotel (bo)" })).toBeVisible({ timeout: 21_000 });
  // Asha's edit isn't lost either: it's in the history.
  const act = await apiFrom<{ items: Activity[] }>(a, "GET", `/groups/${gid}/activity`);
  expect(act.items.some((x) => x.action === "expense.update" && x.detail.includes("hotel (asha)"))).toBe(true);
});

test("a sync during unsent profile and member changes doesn't undo them", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "flat");
  await page.goto(`/g/${gid}/info`);
  await page.fill("#addname", "rahul");
  await btn(page, "add").click();
  await waitIdle(page);
  const me = (await apiFrom<{ groups: { group: { id: string; my_member_id: string } }[] }>(page, "POST", "/sync", { groups: {} })).groups[0]!.group.my_member_id;

  // Hold profile and member writes at the server, so a sync runs while they're still queued.
  await page.route("**/api/**", async (route) => {
    const m = route.request().method();
    if (m === "PATCH" || m === "DELETE") await new Promise((r) => setTimeout(r, 12_000));
    await route.continue();
  });
  await page.getByRole("button", { name: "remove rahul" }).click();
  await page.getByRole("button", { name: "remove rahul" }).click();
  await active(page).locator(".status").click();
  await expect(page).toHaveURL(/\/me$/);
  await page.fill("#upi", "asha@okaxis");
  await btn(page, "save").click();

  // Someone changes the group on the server, then the app comes back online and syncs.
  const r = await page.evaluate(
    async ([g, m]) => {
      const id = crypto.randomUUID();
      const res = await fetch(`/api/groups/${g}/expenses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mutation_id: crypto.randomUUID(), id, kind: "expense", description: "tea", category: "food", amount: 100, spent_on: "2026-12-30", split_mode: "equal", split_input: "{}", shares: [{ member_id: m, paid: 100, owed: 100 }] }),
      });
      return res.status;
    },
    [gid, me] as const,
  );
  expect(r).toBe(201);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await page.waitForTimeout(1500);

  // Checked while both writes are still held (well inside the 12 s), against rendered screens.
  await page.goBack();
  await expect(page.locator(".kv", { hasText: "you (" })).toBeVisible();
  await expect(page.locator(".kv", { hasText: "rahul" })).toHaveCount(0, { timeout: 1000 });
  await active(page).locator(".status").click();
  await expect(page.locator("#myname")).toBeVisible();
  await expect(page.locator("#upi")).toHaveValue("asha@okaxis", { timeout: 1000 });

  await page.unrouteAll({ behavior: "wait" });
  await waitIdle(page);
  await page.reload();
  await expect(page.locator("#upi")).toHaveValue("asha@okaxis");
  await page.goto(`/g/${gid}/info`);
  await expect(page.locator(".kv", { hasText: "rahul" })).toHaveCount(0);
});

test("an edit whose create was refused parks instead of blocking the queue", async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, "asha");
  const gid = await newGroup(page, "flat");
  await waitIdle(page);

  // The server holds, then refuses, the first expense create.
  let refused = false;
  await page.route("**/api/groups/*/expenses", async (route) => {
    if (route.request().method() !== "POST" || refused) return route.continue();
    refused = true;
    await new Promise((r) => setTimeout(r, 2500));
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "bad_request", message: "nope" } }) });
  });
  await addExpense(page, "100", "milk");
  // Edited while its create is in flight: queued separately, with no version to build on.
  await page.locator(".entry", { hasText: "milk" }).click();
  await page.fill("#amt", "120");
  await btn(page, "save").click();
  await expect(active(page).locator(".status")).toHaveText(/1 conflict/, { timeout: 15_000 });

  // The queue keeps moving.
  await addExpense(page, "50", "tea");
  await expect(page.locator(".entry.pending")).toHaveCount(0, { timeout: 15_000 });
  const s = await apiFrom<SyncResponse>(page, "POST", "/sync", { groups: {} });
  expect(s.groups.find((g) => g.group.id === gid)!.expenses.map((e) => e.description)).toEqual(["tea"]);
});
