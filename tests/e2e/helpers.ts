import { type BrowserContext, expect, type Page } from "@playwright/test";

let n = 0;

/** Signs in a fresh user through the localhost-only dev login. */
export async function signIn(page: Page, name: string) {
  const email = `${name}-${Date.now()}-${n++}@e2e.local`;
  await page.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}&next=/`);
  await expect(page.locator(".top h1")).toHaveText("split");
}

/** The currently active screen layer (ancestor screens stay mounted underneath as .layer.under). */
export const active = (page: Page) => page.locator(".layer.active");

export const btn = (page: Page, text: string) =>
  page.locator(".layer.active .btn, .sheet .btn, #app > .screen .btn", { hasText: text }).first();

/** The join button on an invite: "join goa trip". */
export const joinBtn = (page: Page) => page.locator(".btn.primary", { hasText: /^join\s/ });

export async function newGroup(page: Page, name: string): Promise<string> {
  await btn(page, "+ new group").click();
  await page.fill("#gname", name);
  await btn(page, "create").click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  await stored(page);
  return page.url().split("/g/")[1]!;
}

export async function addExpense(page: Page, amount: string, desc: string) {
  await btn(page, "+ add").click();
  await page.fill("#amt", amount);
  await page.fill("#desc", desc);
  await btn(page, "save").click();
  await expect(page.locator(".sheet")).toHaveCount(0);
}

/** Opens the group's invite screen and returns the code once the server has issued it. */
export async function inviteCode(page: Page, gid: string): Promise<string> {
  await page.goto(`/g/${gid}/info`);
  const show = btn(page, "show code");
  const code = page.locator(".code");
  // The code is tucked away behind "show code", which appears once the server has issued one.
  if (!(await code.isVisible())) await show.click({ timeout: 20_000 });
  await expect(code).toBeVisible({ timeout: 20_000 });
  return (await code.innerText()).replace("-", "");
}

export async function join(page: Page, code: string, claim?: string) {
  await page.goto(`/join/${code}`);
  if (claim) await page.locator(".pick", { hasText: claim }).click();
  await joinBtn(page).click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
}

/** Calls our API from inside the page, with its session. */
export async function apiFrom<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(`/api${p}`, { method: m as string, headers: { "Content-Type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) });
      return r.json();
    },
    [method, path, body] as const,
  ) as Promise<T>;
}

/** Waits until every change made so far is saved on the device. A page load a moment after a tap can beat it. */
async function stored(page: Page) {
  // On the dev server the store modules can be imported; the production preview has only bundles.
  if (new URL(page.url()).port !== "5180") return;
  await page.evaluate(() => {
    const path = "/web/src/store/commit.ts"; // served by Vite in the browser, not resolved here
    return import(path).then((m: { settled: () => Promise<void> }) => m.settled());
  });
}

/**
 * Waits until every change made so far is saved on the device and sent, and a sync has settled.
 * The status alone isn't enough right after a tap: it reads "ok" until the write lands.
 */
export async function waitIdle(page: Page) {
  await stored(page);
  await expect(active(page).locator(".status")).toHaveText(/ok/, { timeout: 25_000 });
}

export type { BrowserContext };

/** The server's copy of one group (members + live expenses): what D1 actually holds. */
export async function serverGroup(page: Page, gid: string) {
  const s = await apiFrom<import("../../shared/api").SyncResponse>(page, "POST", "/sync", { groups: {} });
  const d = s.groups.find((g) => g.group.id === gid);
  return d ? { group: d.group, members: d.members, expenses: d.expenses.filter((e) => e.deleted_at === null), all: d.expenses } : null;
}

/** A group with extra people added by name (not joined), all saved on the server. */
export async function groupWith(page: Page, name: string, others: string[]): Promise<string> {
  const gid = await newGroup(page, name);
  await page.goto(`/g/${gid}/info`);
  for (const o of others) {
    await page.fill("#addname", o);
    await btn(page, "add").click();
    await expect(page.locator(".kv", { hasText: o })).toBeVisible();
  }
  await waitIdle(page);
  await page.goto(`/g/${gid}`);
  return gid;
}

/** Opens "+ add expense", fills the amount and description, and opens the split. */
export async function startExpense(page: Page, amount: string, desc: string) {
  await btn(page, "+ add").click();
  await page.fill("#amt", amount);
  await page.fill("#desc", desc);
  await openPart(page, "split");
}

/** Opens one part of the expense form's sentence: who paid, the split, or the date. */
export async function openPart(page: Page, part: "payer" | "split" | "date") {
  const tok = page.locator(`.tok[data-part=${part}]`).first();
  if ((await tok.getAttribute("aria-expanded")) !== "true") await tok.click();
}

export const chip = (page: Page, group: "payer-l" | "mode-l" | "from-l" | "to-l" | "who-l", text: string | RegExp) =>
  page.locator(`[aria-labelledby=${group}] .pick`, { hasText: text });

/** Owed and paid per member name, for one expense on the server. */
export function sharesByName(members: { id: string; name: string }[], shares: { member_id: string; paid: number; owed: number }[]) {
  const name = (id: string) => members.find((m) => m.id === id)?.name ?? id;
  return Object.fromEntries(shares.map((s) => [name(s.member_id), { paid: s.paid, owed: s.owed }]));
}

/** Adds entries on the server directly, for history too long to type. `who`: member ids, the first one pays. */
export async function seedExpenses(page: Page, gid: string, who: string[], n: number, day: (i: number) => string, name = "old") {
  const list = Array.from({ length: n }, (_, i) => ({ description: `${name} ${i}`, spent_on: day(i) }));
  await page.evaluate(
    async ([g, ms, items]) => {
      let i = 0;
      const one = async () => {
        while (i < items.length) {
          const e = items[i++]!;
          const shares = ms.map((m, k) => ({ member_id: m, paid: k ? 0 : ms.length * 100, owed: 100 }));
          const r = await fetch(`/api/groups/${g}/expenses`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...e, mutation_id: crypto.randomUUID(), id: crypto.randomUUID(), kind: "expense", category: "misc", amount: ms.length * 100, split_mode: "equal", split_input: "{}", shares }),
          });
          if (r.status !== 201) throw new Error(`seed: ${r.status}`);
        }
      };
      await Promise.all(Array.from({ length: 6 }, one));
    },
    [gid, who, list] as const,
  );
}
