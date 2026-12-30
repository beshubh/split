/**
 * Playwright against an instance started by `split-verify up` (no webServer here: the helper
 * owns the process). SPLIT_URL and SPLIT_EVIDENCE come from `split-verify drive`.
 */
import { defineConfig, devices } from "@playwright/test";

const url = process.env.SPLIT_URL;
const out = process.env.SPLIT_EVIDENCE;
if (!url || !out) throw new Error("run journeys through: .claude/skills/verify-split/bin/split-verify drive <journey>");

export default defineConfig({
  testDir: "journeys",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [["list"]],
  outputDir: `${out}/playwright`,
  use: {
    ...devices["Pixel 7"],
    browserName: "chromium",
    baseURL: url,
    trace: "on",
    screenshot: "on",
    actionTimeout: 15_000,
  },
});
