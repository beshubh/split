/** Evidence for journeys: screenshots, ARIA snapshots and server JSON, numbered in the order taken. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

const dir = () => process.env.SPLIT_EVIDENCE!;
let n = 0;
const name = (label: string) => `${String(++n).padStart(2, "0")}-${label.replace(/[^a-z0-9]+/gi, "-")}`;

/** A screenshot and the ARIA tree of what's on screen: the state after a user action. */
export async function shot(page: Page, label: string) {
  const base = join(dir(), name(label));
  await page.screenshot({ path: `${base}.png` });
  writeFileSync(`${base}.aria.yml`, `# ${page.url()}\n${await page.locator("body").ariaSnapshot()}\n`);
}

/** A value read back from the server (or anywhere): the side effect behind what's on screen. */
export function record(label: string, value: unknown) {
  writeFileSync(join(dir(), `${name(label)}.json`), `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Every change made so far is saved on the device, sent, and a sync has settled. The status bar
 * alone reads "ok" until a write lands, so this asks the app's own store (served by Vite).
 */
export async function idle(page: Page) {
  await page.evaluate(() => {
    const path = "/web/src/store/commit.ts";
    return import(path).then((m: { settled: () => Promise<void> }) => m.settled());
  });
  // On a phone the screen shows the status; from 768 px only the sidebar does.
  await page
    .locator(".layer.active .status, .side .status")
    .filter({ visible: true })
    .filter({ hasText: /ok/ })
    .first()
    .waitFor({ timeout: 25_000 });
}

/** Nothing on the page is wider than the window, and no two of a request's parts overlap. */
export async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  const scrollers = await page.locator(".layer.active .scroll, #app > .screen .scroll").evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
  expect(Math.max(0, ...scrollers)).toBe(0);
  const overlaps = await page.locator(".layer.active .req").evaluateAll((els) =>
    els.filter((r) => {
      const a = r.querySelector(".who")!.getBoundingClientRect();
      const b = r.querySelector(".keys")!.getBoundingClientRect();
      return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    }).length,
  );
  expect(overlaps).toBe(0);
}

/** A browser window of this size with a mouse. */
export const at = (width: number, height: number) => ({ viewport: { width, height }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
export const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
