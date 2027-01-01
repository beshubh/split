import { cloudflare } from "@cloudflare/vite-plugin";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { APP_NAME } from "./shared/constants";

const BG = "#0f100e";

export default defineConfig({
  publicDir: "web/public",
  plugins: [
    preact(),
    // SPLIT_STATE_DIR: a separate local D1 (and other state) for a verification run; see .claude/skills/verify-split.
    cloudflare({ persistState: process.env.SPLIT_STATE_DIR ? { path: process.env.SPLIT_STATE_DIR } : true }),
    VitePWA({
      // We show our own "new version" bar and register the worker ourselves, after first paint.
      registerType: "prompt",
      injectRegister: false,
      manifest: {
        id: "/",
        name: APP_NAME,
        short_name: APP_NAME,
        description: "Split expenses with friends. Works offline.",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: BG,
        theme_color: BG,
        categories: ["finance", "utilities"],
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // The app shell: everything needed to open with no network.
        globPatterns: ["**/*.{js,css,html,woff2,png,svg,webmanifest}"],
        navigateFallback: "/index.html",
        // API calls, OAuth redirects (Google's and our own for MCP apps), the MCP endpoint and
        // discovery, and the server-rendered pages always go to the Worker, never index.html.
        navigateFallbackDenylist: [/^\/api\//, /^\/privacy\/?$/, /^\/unsubscribe\/?$/, /^\/mcp(?:\/|$)/, /^\/\.well-known\//, /^\/oauth\//],
        cleanupOutdatedCaches: true,
        clientsClaim: false,
        skipWaiting: false,
      },
    }),
  ],
  build: { target: "es2022", cssMinify: true, modulePreload: { polyfill: false } },
});
