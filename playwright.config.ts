import { defineConfig, devices } from "@playwright/test";

const DEV = 5180;
/** The production build, served by workerd: service worker, precache, real headers. */
const PROD = 4180;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { ...devices["Pixel 7"], browserName: "chromium", trace: "retain-on-failure", actionTimeout: 15_000 },
  projects: [
    { name: "dev", testIgnore: /\.prod\.spec\.ts$/, use: { baseURL: `http://localhost:${DEV}` } },
    { name: "prod", testMatch: /\.prod\.spec\.ts$/, use: { baseURL: `http://localhost:${PROD}`, serviceWorkers: "allow" } },
  ],
  webServer: [
    {
      command: `npx wrangler d1 migrations apply split --local && npx vite dev --port ${DEV} --strictPort`,
      url: `http://localhost:${DEV}/`,
      reuseExistingServer: true,
      timeout: 120_000,
    },
    {
      command: `npx vite build && npx vite preview --port ${PROD} --strictPort`,
      url: `http://localhost:${PROD}/`,
      reuseExistingServer: true,
      timeout: 180_000,
    },
  ],
});
