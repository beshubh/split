// The GitHub logo (from shared/mark.ts), and the README previews and social card, taken from the
// running app on demo data, so the colours and screens are always the app's own.
//   bun run dev, then: node scripts/brand.mjs [baseUrl]   (writes .github/assets/*)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { MARK_COLORS, WORDMARK } from "../shared/mark.ts";

const base = process.argv[2] ?? "http://localhost:5173";
const out = new URL("../.github/assets/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const font = (w) => readFileSync(new URL(`../web/public/fonts/mono-${w}.woff2`, import.meta.url)).toString("base64");
const FONTS = [400, 700].map((w) => `@font-face { font-family: m; font-weight: ${w}; src: url(data:font/woff2;base64,${font(w)}) format("woff2"); }`).join("\n");
const G = "/g/00000000-0000-7000-8000-000000000100";

const logoSvg = (c) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WORDMARK.w} ${WORDMARK.h}" width="${WORDMARK.w}" height="${WORDMARK.h}" role="img" aria-label="split"><title>split</title><path fill="${c.ink}" d="${WORDMARK.ink}"/><path fill="${c.accent}" d="${WORDMARK.accent}"/></svg>\n`;

/* ---------- pictures ---------- */

const browser = await chromium.launch();

async function shoot(scheme, width, height, scale, path, act) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto(`${base}${path}?demo`);
  await page.locator(".layer.active").waitFor();
  await page.evaluate(() => document.fonts.ready);
  const result = (await act?.(page)) ?? {};
  await page.waitForTimeout(500);
  // A target keeps 12px around it: a pane's title stands half outside its box.
  const box = await result.target?.boundingBox();
  const clip = box && { x: box.x - 12, y: box.y - 12, width: box.width + 24, height: box.height + 24 };
  const shot = (await page.screenshot({ clip })).toString("base64");
  await ctx.close();
  return `data:image/png;base64,${shot}`;
}

/** Lays out html at its own size and saves it; `clear` keeps the surround see-through, for GitHub's page to show. */
async function compose(file, css, html, scale, clear) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: scale });
  await page.setContent(`<!doctype html><style>${FONTS}
    * { box-sizing: border-box; } body { margin: 0; width: max-content; font: 400 15px/24px m; font-variant-ligatures: none; }
    img { display: block; } ${css}</style>${html}`);
  await page.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode())]));
  await page.locator("body > *").first().screenshot({ path: `${out}${file}`, omitBackground: clear });
  await page.close();
  console.log("wrote", file);
}

// The app's own pane: a hairline box with its title set into the top edge.
const paneCss = (c) => `
  .row { display: flex; gap: 20px; padding-top: 12px; }
  .pane { border: 1px solid ${c.key}; padding-top: 12px; border-top: 0; position: relative; background: ${c.bg}; }
  .pane::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 1px; background: linear-gradient(90deg, ${c.key} 11px, transparent 11px calc(15px + var(--n)), ${c.key} calc(15px + var(--n))); }
  .pane b { position: absolute; left: 12px; top: -12px; font-weight: 400; color: ${c.dim}; white-space: pre; }`;
const pane = (title, src, width) => `<div class="pane" style="--n:${title.length + 4}ch"><b>┤ ${title} ├</b><img src="${src}" width="${width}"></div>`;

for (const scheme of ["dark", "light"]) {
  const look = await browser.newPage({ colorScheme: scheme });
  await look.goto(`${base}/login?demo`);
  const c = await look.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return Object.fromEntries(["bg", "fg", "dim", "key"].map((n) => [n, s.getPropertyValue(`--${n}`).trim()]));
  });
  await look.close();
  writeFileSync(`${out}logo-${scheme}.svg`, logoSvg(MARK_COLORS[scheme]));
  console.log("wrote", `logo-${scheme}.svg`);

  const wide = await shoot(scheme, 1360, 680, 2, G);
  await compose(`preview-${scheme}.png`, paneCss(c), `<div class="row">${pane("~/groups/goa trip", wide, 1360)}</div>`, 2, true);

  const phones = [
    ["home", await shoot(scheme, 390, 700, 2, "/")],
    ["add expense", await shoot(scheme, 390, 700, 2, `${G}/add`, async (p) => { await p.fill("#amt", "1800"); await p.fill("#desc", "dinner"); await p.locator("#desc").blur(); })],
    ["settle up", await shoot(scheme, 390, 700, 2, `${G}/settle`)],
  ];
  await compose(`phone-${scheme}.png`, paneCss(c), `<div class="row">${phones.map(([t, src]) => pane(t, src, 390)).join("")}</div>`, 2, true);

  if (scheme === "dark") {
    const balances = await shoot(scheme, 1360, 760, 4, G, (p) => ({ target: p.locator(".aside .pane").first() }));
    await compose("social-preview.png", `
      .card { width: 1280px; height: 640px; padding: 0 56px 0 80px; background: ${c.bg}; color: ${c.fg}; display: flex; align-items: center; justify-content: space-between; }
      .logo svg { display: block; width: 500px; height: auto; }
      p { margin: 52px 0 0; font-size: 30px; line-height: 46px; } p span { display: block; color: ${c.dim}; }`,
      `<div class="card"><div class="logo">${logoSvg(MARK_COLORS.dark)}<p>split expenses with friends.<span>works offline. fewest payments.</span></p></div><img src="${balances}" width="530"></div>`, 1, false);
  }
}
await browser.close();
