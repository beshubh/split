import { type BrowserContext, expect, type Page } from "@playwright/test";

let n = 0;

/** Signs in a fresh user through the localhost-only dev login. */
export async function signIn(page: Page, name: string) {
  const email = `${name}-${Date.now()}-${n++}@e2e.local`;
  await page.goto(`/api/auth/dev?email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}&next=/`);
  await expect(page.locator(".top h1")).toHaveText("split");
}

export const btn = (page: Page, text: string) => page.locator(".btn", { hasText: text }).first();

export async function newGroup(page: Page, name: string): Promise<string> {
  await btn(page, "+ group").click();
  await page.fill("#gname", name);
  await btn(page, "create").click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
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
  const code = page.locator(".code");
  await expect(code).toBeVisible({ timeout: 20_000 });
  return (await code.innerText()).replace("-", "");
}

export async function join(page: Page, code: string, claim?: string) {
  await page.goto(`/join/${code}`);
  if (claim) await page.locator(".pick", { hasText: claim }).click();
  await btn(page, "join group").click();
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

export async function waitIdle(page: Page) {
  await expect(page.locator(".status").first()).toHaveText(/ok/, { timeout: 25_000 });
}

export type { BrowserContext };
