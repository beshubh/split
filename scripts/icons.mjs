// Renders the app icons from the ASCII logo, in the app's own font, with Playwright.
// Usage: node scripts/icons.mjs   (writes web/public/icons/*.png)
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const font = readFileSync(new URL("../web/public/fonts/mono-700.woff2", import.meta.url)).toString("base64");
const BG = "#0f100e";
const FG = "#e7e4da";
const ACC = "#e3b55b";
// The "s" of the logo (web/src/ui/components.tsx), then the block cursor.
const S = ["┌─┐", "└─┐", "└─┘"];

/** content: share of the side the glyphs span (maskable icons keep to the central safe zone). */
const icons = [
  { file: "icon-192.png", size: 192, content: 0.78 },
  { file: "icon-512.png", size: 512, content: 0.78 },
  { file: "maskable-512.png", size: 512, content: 0.64 },
  { file: "apple-touch-icon.png", size: 180, content: 0.76 },
  { file: "favicon-32.png", size: 32, content: 0.90 },
];

const html = (size, content) => `<!doctype html><html><head><style>
@font-face { font-family: m; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 700; }
html, body { margin: 0; background: ${BG}; }
#i { width: ${size}px; height: ${size}px; display: flex; align-items: center; justify-content: center; background: ${BG}; }
#g { display: flex; align-items: center; }
pre { margin: 0; font: 700 100px/1.52 m; color: ${ACC}; font-variant-ligatures: none; -webkit-text-stroke: 9px ${ACC}; }
#c { width: 0.6em; height: 1.2em; background: ${FG}; font-size: 100px; margin-left: 0.18em; }
</style></head><body><div id="i"><div id="g"><pre>${S.join("\n")}</pre><div id="c"></div></div></div>
<script>
  document.fonts.ready.then(() => {
    const g = document.getElementById("g");
    const r = g.getBoundingClientRect();
    const k = (${size} * ${content}) / Math.max(r.width, r.height);
    g.style.transform = "scale(" + k + ")";
    document.title = "ready";
  });
</script></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const { file, size, content } of icons) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(html(size, content));
  await page.waitForFunction(() => document.title === "ready");
  await page.locator("#i").screenshot({ path: `web/public/icons/${file}` });
  console.log("wrote", file);
}
await browser.close();
