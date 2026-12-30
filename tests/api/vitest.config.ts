import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(async () => {
  const migrations = await readD1Migrations(`${root}/migrations`);
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: `${root}/wrangler.jsonc` },
        remoteBindings: false,
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, DEV_AUTH: "1", GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret",
            // Never the real Open Exchange Rates from tests, whatever .dev.vars holds: the dev table.
            OXR_APP_ID: "",
            // Never real email from tests: no key means no send. Tests that send pass a key and a fake fetch.
            RESEND_API_KEY: "",
            // Messy on purpose: parsing must trim, lowercase and skip blanks.
            ADMIN_EMAILS: " Root@Admin.Test ,second@admin.test,, " } },
      }),
    ],
    test: { name: "api", include: ["tests/api/**/*.test.ts"], setupFiles: ["tests/api/setup.ts"], root },
  };
});
