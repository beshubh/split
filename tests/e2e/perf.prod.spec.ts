/**
 * Speed budgets, against the production build with 2,000 real expenses in one group:
 *   warm start (service worker + IndexedDB) < 500 ms with the CPU throttled 4x,
 *   and the ledger scrolls at 60 fps.
 */
import { type BrowserContext, expect, type Page, test } from "./fixtures";
import type { SyncResponse } from "../../shared/api";
import { apiFrom, newGroup, signIn, waitIdle } from "./helpers";

const N = 2000;
let ctx: BrowserContext;
let page: Page;
let gid: string;

test.describe.configure({ mode: "serial", timeout: 240_000 });

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext();
  page = await ctx.newPage();
  await signIn(page, "asha");
  gid = await newGroup(page, "big");
  await waitIdle(page);
  const s = await apiFrom<SyncResponse>(page, "POST", "/sync", { groups: {} });
  const me = s.groups.find((g) => g.group.id === gid)!.group.my_member_id;
  // 2,000 expenses over about a year, written through the API.
  await page.evaluate(
    async ([g, m, n]) => {
      const words = ["chai", "dinner", "cab", "groceries", "rent", "movie", "petrol", "snacks", "lunch", "train"];
      let i = 0;
      const one = async () => {
        while (i < n) {
          const k = i++;
          const amount = 1000 + ((k * 7919) % 500000);
          const day = new Date(Date.UTC(2026, 0, 1) + (k % 360) * 86400000).toISOString().slice(0, 10);
          await fetch(`/api/groups/${g}/expenses`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mutation_id: crypto.randomUUID(), id: crypto.randomUUID(), kind: "expense", description: `${words[k % 10]} ${k}`, category: "misc", amount, spent_on: day, split_mode: "equal", split_input: "{}", shares: [{ member_id: m, paid: amount, owed: amount }] }),
          });
        }
      };
      await Promise.all(Array.from({ length: 8 }, one));
    },
    [gid, me, N] as const,
  );
  await page.goto(`/g/${gid}`);
  await waitIdle(page);
  // Scrolls through the whole history, so this device has all of it: the slowest case for a start.
  // Every expense is a 60 px row in the virtual list (plus day rules).
  const height = () =>
    page.evaluate(() => {
      const el = document.querySelector<HTMLElement>("main.scroll")!;
      el.scrollTop = el.scrollHeight;
      return Number.parseInt(document.querySelector<HTMLElement>(".ledger.virtual")?.style.height ?? "0");
    });
  await expect.poll(height, { timeout: 60_000, intervals: [50] }).toBeGreaterThanOrEqual(N * 60);
  // Make sure the service worker controls the page, so later opens are warm.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
});

test.afterAll(async () => {
  await ctx.close();
});

test(`warm start < 500 ms with 4x CPU throttling (${N} expenses)`, async () => {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const times: number[] = [];
  const rows: number[] = [];
  for (let i = 0; i < 7; i++) {
    await page.goto(`/g/${gid}`);
    // Independent of the app's own mark: the first frame with an expense row on screen
    // (polled every frame once the page has loaded, so it can only overstate).
    const seen = await page.waitForFunction(() => (document.querySelector(".entry") ? performance.now() : 0), null, { polling: "raf", timeout: 15_000 });
    rows.push(Math.round((await seen.jsonValue()) as number));
    const t = await page.waitForFunction(() => performance.getEntriesByName("split:ready")[0]?.startTime, null, { timeout: 15_000 });
    times.push(Math.round((await t.jsonValue()) as number));
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  // The first open after enabling throttling warms the V8 code cache; judge the median.
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  console.log(`warm start, 4x CPU throttle: ready mark ${times.join(", ")} ms (median ${median(times)}); first row seen ${rows.join(", ")} ms (median ${median(rows)})`);
  expect(median(times)).toBeLessThan(500);
  expect(median(rows)).toBeLessThan(500);
});

test(`ledger scrolls at 60 fps (${N} expenses)`, async () => {
  await page.goto(`/g/${gid}`);
  await expect(page.locator(".entry").first()).toBeVisible();
  const r = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>("main.scroll")!;
    const long: number[] = [];
    const po = new PerformanceObserver((l) => {
      for (const e of l.getEntries()) long.push(e.duration);
    });
    try {
      po.observe({ type: "long-animation-frame", buffered: false });
    } catch {
      /* not supported */
    }
    const deltas: number[] = [];
    await new Promise<void>((done) => {
      let last = performance.now();
      let frames = 0;
      const step = (now: number) => {
        deltas.push(now - last);
        last = now;
        // A fast flick: about 3,600 px a second, top to bottom and back.
        el.scrollTop += frames < 150 ? 60 : -60;
        if (++frames < 300) requestAnimationFrame(step);
        else done();
      };
      requestAnimationFrame(step);
    });
    po.disconnect();
    deltas.shift();
    const s = [...deltas].sort((a, b) => a - b);
    const p = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
    const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    return { fps: 1000 / mean, p50: p(0.5), p95: p(0.95), max: s[s.length - 1]!, dropped: deltas.filter((d) => d > 1000 / 60 + 4).length, frames: deltas.length, long: long.length, nodes: document.querySelectorAll(".entry").length };
  });
  console.log(`scroll: ${r.fps.toFixed(1)} fps, frame p50 ${r.p50.toFixed(1)} ms, p95 ${r.p95.toFixed(1)} ms, max ${r.max.toFixed(1)} ms, ${r.dropped}/${r.frames} late, ${r.long} long frames, ${r.nodes} rows in DOM`);
  expect(r.fps).toBeGreaterThan(58);
  expect(r.p95).toBeLessThan(20);
  expect(r.long).toBe(0);
  expect(r.nodes).toBeLessThan(80);
});
