// Screenshots of every screen on demo data at two phone sizes.
//   node scripts/screens.mjs [baseUrl] [outDir] [scheme]
import { chromium } from "@playwright/test";
const base = process.argv[2] ?? "http://localhost:5173";
const out = process.argv[3] ?? "screenshots";
const scheme = process.argv[4] ?? "dark";
const G = "00000000-0000-7000-8000-000000000100";
const shots = [
  ["home", "/?demo"],
  ["group", `/g/${G}?demo`],
  ["add", `/g/${G}/add?demo`],
  ["add-details", `/g/${G}/add?demo`, async (p) => { await p.fill("#amt", "1800"); await p.fill("#desc", "dinner"); await p.click(".summary-line .pick"); }],
  ["edit", `/g/${G}/e/00000000-0000-7000-8000-000000005001?demo`],
  ["settle", `/g/${G}/settle?demo`],
  ["pay", `/g/${G}/settle/00000000-0000-7000-8000-000000000202/00000000-0000-7000-8000-000000000201?demo`],
  ["pay-upi", `/g/${G}/settle/00000000-0000-7000-8000-000000000201/00000000-0000-7000-8000-000000000202?demo`, async (p) => { await p.fill("#pay-amt", "500"); }],
  ["info", `/g/${G}/info?demo`],
  ["join", "/join?demo"],
  ["me", "/me?demo"],
  ["new-group", "/new?demo"],
  ["install", "/install?demo"],
  ["conflicts", "/conflicts?demo"],
  ["login", "/login?demo"],
];
const browser = await chromium.launch();
for (const [w, h] of [[375, 667], [412, 915]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  for (const [name, url, act] of shots) {
    await page.goto(base + url);
    await page.waitForTimeout(350);
    if (act) { await act(page); await page.waitForTimeout(200); }
    await page.screenshot({ path: `${out}/${scheme}-${w}x${h}-${name}.png` });
  }
  if (errors.length) console.log(`${w}x${h} errors:`, [...new Set(errors)]);
  await ctx.close();
}
await browser.close();
console.log("done");
