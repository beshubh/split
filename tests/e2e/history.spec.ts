/** A device holds part of the history: balances always, the newest entries, and older ones as you go. */
import { expect, test } from "./fixtures";
import type { Expense, SyncRequest } from "../../shared/api";
import { active, addExpense, apiFrom, btn, groupWith, inviteCode, join, newGroup, seedExpenses, serverGroup, signIn, waitIdle } from "./helpers";

const stored = (page: import("@playwright/test").Page, gid: string) =>
  page.evaluate(
    (g) =>
      new Promise<number>((done, fail) => {
        const r = indexedDB.open("split-v1");
        r.onerror = () => fail(r.error);
        r.onsuccess = () => {
          const q = r.result.transaction("expenses").objectStore("expenses").index("group").count(g);
          q.onsuccess = () => (r.result.close(), done(q.result));
        };
      }),
    gid,
  );
const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + i * 864e5).toISOString().slice(0, 10);

test("a new device gets balances and the newest entries, and older ones on scroll, kept for offline", async ({ page, browser }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  const people = (await serverGroup(page, gid))!.members.sort((x) => (x.name === "asha" ? -1 : 1)).map((m) => m.id);
  await seedExpenses(page, gid, people, 180, day);
  const cookies = await page.context().cookies();
  const ctx = await browser.newContext();
  await ctx.addCookies(cookies);
  const p = await ctx.newPage();
  await p.goto("/");
  await expect(p.locator(".grp")).toContainText("+₹180.00");
  expect(await stored(p, gid)).toBe(30);

  // Offline before scrolling: what's here, and why there's no more.
  await p.locator(".grp").click();
  await expect(p.locator(".entry").first()).toContainText("old 179");
  const main = active(p).locator("main.scroll");
  const bottom = () => main.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(async () => (await bottom(), stored(p, gid)), { timeout: 20_000 }).toBe(180);
  await expect(p.locator(".older")).toHaveCount(0);
  await expect.poll(async () => (await bottom(), p.locator(".entry", { hasText: /old 0/ }).count())).toBe(1);

  await ctx.setOffline(true);
  await addExpense(p, "50", "offline tea");
  await expect(p.locator(".hero .v")).toHaveText("+₹205.00");
  await ctx.setOffline(false);
  await waitIdle(p);
  await expect(p.locator(".hero .v")).toHaveText("+₹205.00");
  expect((await serverGroup(p, gid))!.members.map((m) => m.balance).sort((x, y) => x - y)).toEqual([-20500, 20500]);
});

test("offline, the end of what's here says so and carries on when back online", async ({ page, browser }) => {
  await signIn(page, "asha");
  const gid = await newGroup(page, "flat");
  await waitIdle(page);
  const me = (await serverGroup(page, gid))!.members[0]!.id;
  await seedExpenses(page, gid, [me], 120, day);
  const ctx = await browser.newContext();
  await ctx.addCookies(await page.context().cookies());
  const p = await ctx.newPage();
  await p.goto("/");
  await expect(p.locator(".grp")).toContainText("old 119");
  await ctx.setOffline(true);
  await p.locator(".grp").click();
  await expect(p.locator(".entry").first()).toBeVisible();
  await active(p).locator("main.scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(p.locator(".older")).toContainText("older entries need a connection", { timeout: 15_000 });
  await ctx.setOffline(false);
  await expect.poll(() => stored(p, gid), { timeout: 20_000 }).toBeGreaterThan(30);
});

test("an entry far down the history opens from its link, and editing or deleting it moves the balance", async ({ page, browser }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  const people = (await serverGroup(page, gid))!.members.sort((x) => (x.name === "asha" ? -1 : 1)).map((m) => m.id);
  await seedExpenses(page, gid, people, 100, day);
  const all = (await serverGroup(page, gid))!.expenses;
  const [first, second] = ["old 0", "old 1"].map((d) => all.find((e) => e.description === d)!) as [Expense, Expense];
  const ctx = await browser.newContext();
  await ctx.addCookies(await page.context().cookies());
  const p = await ctx.newPage();
  await p.goto(`/g/${gid}/e/${first.id}`);
  await expect(p.locator("#desc")).toHaveValue("old 0", { timeout: 20_000 });
  await p.fill("#amt", "42");
  await btn(p, "save").click();
  await expect(p.locator(".hero .v")).toHaveText("+₹120.00");
  await waitIdle(p);
  await expect(p.locator(".hero .v")).toHaveText("+₹120.00");
  await p.goto(`/g/${gid}/e/${second.id}`);
  await btn(p, "delete").click();
  await btn(p, "really delete?").click();
  await expect(p.locator(".hero .v")).toHaveText("+₹119.00");
  await waitIdle(p);
  expect((await serverGroup(p, gid))!.members.map((m) => m.balance).sort((x, y) => x - y)).toEqual([-11900, 11900]);
  await p.goto(`/g/${gid}/e/${second.id}`);
  await expect(p.locator(".sheet")).toContainText("this was deleted");
});

test("a device from before paged history sends its waiting edit first, then switches over", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  const people = (await serverGroup(page, gid))!.members.sort((x) => (x.name === "asha" ? -1 : 1)).map((m) => m.id);
  await seedExpenses(page, gid, people, 60, day);
  const s = (await serverGroup(page, gid))!;
  // A page without the app, so its storage can be put back to how the first version left it.
  await page.goto("/privacy");
  await page.evaluate(
    async ([g, members, rows, me]) => {
      await new Promise((ok, no) => {
        const d = indexedDB.deleteDatabase("split-v1");
        d.onsuccess = ok;
        d.onerror = d.onblocked = no;
      });
      const db = await new Promise<IDBDatabase>((ok, no) => {
        const r = indexedDB.open("split-v1", 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore("groups", { keyPath: "id" });
          d.createObjectStore("members", { keyPath: "id" }).createIndex("group", "group_id");
          d.createObjectStore("expenses", { keyPath: "id" }).createIndex("group", "group_id");
          d.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
          d.createObjectStore("conflicts", { keyPath: "id" });
          d.createObjectStore("meta");
        };
        r.onsuccess = () => ok(r.result);
        r.onerror = no;
      });
      const tx = db.transaction(["groups", "members", "expenses", "outbox", "meta"], "readwrite");
      tx.objectStore("groups").put(g);
      for (const { balance: _, ...m } of members) tx.objectStore("members").put(m);
      const edited = rows.find((e) => e.description === "old 5")!;
      const shares = edited.shares.map((x) => ({ ...x, paid: x.paid * 10, owed: x.owed * 10 }));
      const body = { id: edited.id, kind: edited.kind, description: "edited on the old app", category: "misc", amount: edited.amount * 10, spent_on: edited.spent_on, split_mode: "equal", split_input: "{}", shares, mutation_id: crypto.randomUUID(), base_version: edited.version };
      for (const e of rows) tx.objectStore("expenses").put(e === edited ? { ...e, ...body, pending: true } : e);
      // Made and deleted offline: the first version left this behind, marked as waiting.
      tx.objectStore("expenses").put({ ...edited, id: crypto.randomUUID(), version: 0, pending: true, deleted_at: 1 });
      tx.objectStore("outbox").add({ op: { t: "expense.update", gid: g.id, eid: edited.id, body }, attempts: 0, created_at: Date.now() });
      tx.objectStore("meta").put(me, "me");
      tx.objectStore("meta").put({ [g.id]: g.version }, "cursors");
      await new Promise((ok, no) => {
        tx.oncomplete = ok;
        tx.onerror = no;
      });
      db.close();
    },
    [s.group, s.members, s.expenses, await apiFrom(page, "GET", "/me")] as const,
  );
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT") calls.push("edit");
    else if (r.url().endsWith("/api/sync")) calls.push(`sync v${(r.postDataJSON() as SyncRequest).v}`);
  });
  await page.goto("/");
  await expect(page.locator(".grp")).toContainText("+₹69.00");
  await expect.poll(() => stored(page, gid), { timeout: 20_000 }).toBe(30);
  await waitIdle(page);
  await expect(page.locator(".grp")).toContainText("+₹69.00");
  expect(calls.slice(0, 2)).toEqual(["edit", "sync v2"]);
  const now = (await serverGroup(page, gid))!;
  expect(now.expenses.filter((e) => e.description === "edited on the old app")).toHaveLength(1);
  expect(now.members.map((m) => m.balance).sort((x, y) => x - y)).toEqual([-6900, 6900]);
});

test("two tabs share one device: edits in both, older pages in one, and neither drifts", async ({ page, context }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["bo"]);
  const people = (await serverGroup(page, gid))!.members.sort((x) => (x.name === "asha" ? -1 : 1)).map((m) => m.id);
  await seedExpenses(page, gid, people, 120, day);
  await page.goto(`/g/${gid}`);
  await waitIdle(page);
  const other = await context.newPage();
  await other.goto(`/g/${gid}`);
  await waitIdle(other);
  await addExpense(page, "20", "from one");
  await addExpense(other, "40", "from two");
  await active(other).locator("main.scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(() => stored(other, gid), { timeout: 20_000 }).toBeGreaterThan(60);
  await addExpense(page, "60", "from one again");
  for (const p of [page, other]) {
    await waitIdle(p);
    // A tab learns of the other's changes with its next sync.
    await expect(p.locator(".hero .v")).toHaveText("+₹180.00", { timeout: 25_000 });
  }
  const s = (await serverGroup(page, gid))!;
  expect(s.expenses).toHaveLength(123);
  expect(s.members.map((m) => m.balance).sort((x, y) => x! - y!)).toEqual([-18000, 18000]);
});

/** The real store, outbox and IndexedDB, driven at random by two people who keep going offline. */
test("two people editing at random, on and off line, end up with the server's balances", async ({ browser }) => {
  test.setTimeout(150_000);
  const [actx, bctx] = [await browser.newContext(), await browser.newContext()];
  const [a, b] = [await actx.newPage(), await bctx.newPage()];
  // Settling conflicts would hide a request the app got wrong: every write is taken or a true conflict.
  const refused: string[] = [];
  for (const p of [a, b])
    p.on("response", async (r) => {
      const m = r.request().method();
      if (m === "GET" || !r.url().includes("/expenses") || r.ok()) return;
      const text = await r.text().catch(() => "");
      if (r.status() !== 409 || !text.includes('"conflict"')) refused.push(`${m} ${r.status()} ${text}`);
    });
  await signIn(a, "asha");
  await signIn(b, "bo");
  const gid = await groupWith(a, "flat", ["cy"]);
  const ids = (await serverGroup(a, gid))!.members.map((m) => m.id);
  await seedExpenses(a, gid, ids, 60, day);
  await join(b, await inviteCode(a, gid));
  await a.goto(`/g/${gid}`);
  await waitIdle(a);
  await waitIdle(b);

  const act = (p: typeof a, seed: number, n: number) =>
    p.evaluate(
      async ([g, s, count]) => {
        const load = (f: string) => import(/* @vite-ignore */ `/web/src/store/${f}.ts`);
        const { addExpense: add, editExpense: edit, deleteExpense: del } = await load("actions");
        const { expenses, groupView } = await load("state");
        const { older } = await load("window");
        const { syncNow } = await load("sync");
        const rnd = (k: number) => ((s = (s * 48271) % 2147483647), s % k);
        for (let i = 0; i < count; i++) {
          const v = groupView(g).value;
          const people: string[] = v.active.map((m: { id: string }) => m.id);
          const who = people.filter(() => rnd(3) > 0);
          if (!who.length) who.push(people[0]!);
          const each = 100 + rnd(900);
          const payer = people[rnd(people.length)]!;
          const shares = people.map((m) => ({ member_id: m, paid: m === payer ? each * who.length : 0, owed: who.includes(m) ? each : 0 })).filter((x) => x.paid || x.owed);
          const draft = { kind: "expense", description: `r${s}`, category: "misc", amount: each * who.length, spent_on: `2025-0${1 + rnd(3)}-1${rnd(10)}`, split_mode: "exact", split_input: "{}", shares };
          const live = expenses.value[g].filter((e: { deleted_at: number | null; conflict?: boolean }) => e.deleted_at === null && !e.conflict);
          const e = live[rnd(live.length)];
          const k = rnd(10);
          if (k < 4 || !e) add(g, draft);
          else if (k < 7) edit(g, e.id, draft);
          else if (k < 8) del(g, e.id);
          else if (k < 9) void older(g);
          else void syncNow();
          await new Promise((r) => setTimeout(r, rnd(60)));
        }
      },
      [gid, seed, n] as const,
    );
  for (let round = 0; round < 5; round++) {
    if (round % 2) await actx.setOffline(true);
    if (round % 3 === 1) await bctx.setOffline(true);
    await Promise.all([act(a, 11 + round, 14), act(b, 97 + round, 14)]);
    await actx.setOffline(false);
    await bctx.setOffline(false);
    await a.waitForTimeout(700);
  }
  const settle = (p: typeof a) =>
    p.evaluate(async () => {
      const load = (f: string) => import(/* @vite-ignore */ `/web/src/store/${f}.ts`);
      const { conflicts, outboxCount } = await load("state");
      const { settleConflict } = await load("outbox");
      const { settled } = await load("commit");
      for (let i = 0; i < 150 && (outboxCount.value || conflicts.value.length || i < 3); i++) {
        for (const c of conflicts.value) await settleConflict(c.id, i % 2 ? "mine" : "theirs");
        await settled();
        await new Promise((r) => setTimeout(r, 200));
      }
    });
  await Promise.all([settle(a), settle(b)]);
  const shown = (p: typeof a) =>
    p.evaluate(async (g) => {
      const load = (f: string) => import(/* @vite-ignore */ `/web/src/store/${f}.ts`);
      const { groupView, expenses, conflicts, outboxCount } = await load("state");
      await (await load("sync")).syncNow();
      await (await load("commit")).settled();
      return { bal: groupView(g).value.bal as Record<string, number>, local: expenses.value[g].filter((e: { local?: string }) => e.local).length, conflicts: conflicts.value.length, outbox: outboxCount.value };
    }, gid);
  expect(refused).toEqual([]);
  const s = (await serverGroup(a, gid))!;
  const truth: Record<string, number> = Object.fromEntries(s.members.map((m) => [m.id, 0]));
  for (const e of s.expenses) for (const x of e.shares) truth[x.member_id]! += x.paid - x.owed;
  expect(Object.fromEntries(s.members.map((m) => [m.id, m.balance]))).toEqual(truth);
  for (const p of [a, b]) {
    expect(await shown(p)).toEqual({ bal: truth, local: 0, conflicts: 0, outbox: 0 });
    // And from a cold start, off what was stored.
    await p.reload();
    await expect(active(p).locator(".hero")).toBeVisible();
    expect((await shown(p)).bal).toEqual(truth);
  }
});
