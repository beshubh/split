/**
 * Every e2e test uses this `test`: it fails if any page in any context throws or logs console.error.
 * The browser's own "Failed to load resource" lines (an expected 4xx, or offline) are not app errors.
 */
import { test as base, type BrowserContext, expect, type Page } from "@playwright/test";

const IGNORED = [/^Failed to load resource/];

export const test = base.extend<{ consoleGuard: void }>({
  consoleGuard: [
    async ({ browser, context }, use) => {
      const errors: string[] = [];
      const hook = (p: Page) => {
        p.on("pageerror", (e) => errors.push(`pageerror on ${p.url()}: ${e.message}`));
        p.on("console", (m) => {
          if (m.type() === "error" && !IGNORED.some((r) => r.test(m.text()))) errors.push(`console.error on ${p.url()}: ${m.text()}`);
        });
      };
      const watch = (ctx: BrowserContext) => {
        for (const p of ctx.pages()) hook(p);
        ctx.on("page", hook);
      };
      watch(context);
      const original = browser.newContext.bind(browser);
      const b = browser as { newContext: typeof browser.newContext };
      b.newContext = async (o) => {
        const ctx = await original(o);
        watch(ctx);
        return ctx;
      };
      await use();
      b.newContext = original;
      expect(errors, "console or page errors").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
export type { BrowserContext, Page } from "@playwright/test";
