/** Evidence for journeys: screenshots, ARIA snapshots and server JSON, numbered in the order taken. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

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
  // On a phone (and the tablet rail) the screen shows the status; from 1024 px only the sidebar does.
  await page
    .locator(".layer.active .status, .side .status")
    .filter({ visible: true })
    .filter({ hasText: /ok/ })
    .first()
    .waitFor({ timeout: 25_000 });
}
