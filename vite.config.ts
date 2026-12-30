import { cloudflare } from "@cloudflare/vite-plugin";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: "web/public",
  plugins: [preact(), cloudflare()],
  build: { target: "es2022", cssMinify: true, modulePreload: { polyfill: false } },
});
