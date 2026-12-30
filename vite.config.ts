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
    cloudflare(),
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
        globPatterns: ["**/*.{js,css,html,woff2,png,webmanifest}"],
        navigateFallback: "/index.html",
        // API calls, OAuth redirects, and the server-rendered privacy page always go to the Worker.
        navigateFallbackDenylist: [/^\/api\//, /^\/privacy\/?$/],
        cleanupOutdatedCaches: true,
        clientsClaim: false,
        skipWaiting: false,
      },
    }),
  ],
  build: { target: "es2022", cssMinify: true, modulePreload: { polyfill: false } },
});
