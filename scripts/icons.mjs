// Draws the app icons and the browser tab icon from the mark in shared/mark.ts.
// Usage: node scripts/icons.mjs   (writes web/public/icons/*)
import { writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { MARK, MARK_COLORS } from "../shared/mark.ts";

const { bg, ink, accent } = MARK_COLORS.tile;
const out = new URL("../web/public/icons/", import.meta.url).pathname;

/** mark: the mark's height in px, a multiple of 15 where it can be, so its edges are whole pixels.
    (The maskable icon keeps it inside the central safe zone.) */
const icons = [
  { file: "icon-192.png", size: 192, mark: 120 },
  { file: "icon-512.png", size: 512, mark: 300 },
  { file: "maskable-512.png", size: 512, mark: 240 },
  { file: "apple-touch-icon.png", size: 180, mark: 105 },
  { file: "favicon-32.png", size: 32, mark: 25 },
];

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const { file, size, mark } of icons) {
  const width = (mark * MARK.w) / MARK.h;
  const x = Math.round((size - width) / 2), y = Math.round((size - mark) / 2);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<!doctype html><body style="margin:0;background:${bg}"><svg style="position:absolute;left:${x}px;top:${y}px" width="${width}" height="${mark}" viewBox="0 0 ${MARK.w} ${MARK.h}"><path fill="${ink}" d="${MARK.ink}"/><path fill="${accent}" d="${MARK.accent}"/></svg>`);
  await page.screenshot({ path: out + file });
  console.log("wrote", file);
}
await browser.close();

// The tab icon is the bare mark, and follows the browser's light or dark theme. 64 units: 2 of room above and below.
const { dark, light } = MARK_COLORS;
writeFileSync(
  `${out}favicon.svg`,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><style>.i{fill:${light.ink}}.a{fill:${light.accent}}@media (prefers-color-scheme:dark){.i{fill:${dark.ink}}.a{fill:${dark.accent}}}</style><g transform="translate(4 4)"><path class="i" d="${MARK.ink}"/><path class="a" d="${MARK.accent}"/></g></svg>\n`,
);
console.log("wrote", "favicon.svg");
