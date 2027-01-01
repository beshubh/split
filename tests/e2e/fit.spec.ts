/** Long names and large amounts: nobody's name and no digit is cut off where there's a way to show it. */
import { expect, type Page, test } from "./fixtures";
import { active, apiFrom, serverGroup, signIn, waitIdle } from "./helpers";

const id = () => crypto.randomUUID();

async function group(page: Page, name: string, people: string[]) {
  const gid = id();
  await apiFrom(page, "POST", "/groups", { mutation_id: id(), id: gid, member_id: id(), name, currency: "INR" });
  for (const n of people) await apiFrom(page, "POST", `/groups/${gid}/members`, { mutation_id: id(), id: id(), name: n });
  const s = (await serverGroup(page, gid))!;
  const ids = [s.group.my_member_id, ...people.map((n) => s.members.find((m) => m.name === n)!.id)];
  /** `who` are positions in [me, ...people]; each of them owes `each`, and the payer paid it all. */
  const add = async (payer: number, who: number[], each: number, description: string, over = {}) => {
    const shares = [...new Set([payer, ...who])].map((i) => ({ member_id: ids[i], paid: i === payer ? each * who.length : 0, owed: who.includes(i) ? each : 0 }));
    const r = await apiFrom<{ id?: string }>(page, "POST", `/groups/${gid}/expenses`, {
      mutation_id: id(), id: id(), kind: "expense", description, category: "trip", amount: each * who.length, spent_on: "2026-12-30", split_mode: "equal", split_input: "{}", shares, ...over,
    });
    expect(r.id, description).toBeTruthy();
  };
  return { gid, add };
}

/** What's wrong with the screen: text that's cut off, leaves its row, or runs into its neighbour. */
const faults = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const textBox = (e: Element) => {
      const r = document.createRange();
      r.selectNodeContents(e);
      return r.getBoundingClientRect();
    };
    const clip = (e: Element) => {
      for (let p: Element | null = e; p; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return p;
      return document.body;
    };
    const whole = [".side .num", ".layer.active .num", ".layer.active .pays .nm", ".layer.active .bals > span", ".layer.active .meter"];
    if (innerWidth >= 1440) whole.push(".layer.active .pay");
    for (const e of document.querySelectorAll(whole.join())) {
      const t = textBox(e);
      const c = clip(e).getBoundingClientRect();
      if (t.width && (t.right > c.right + 1 || t.left < c.left - 1)) out.push(`cut: ${e.textContent}`);
    }
    for (const row of document.querySelectorAll(".layer.active .entry")) {
      const box = row.getBoundingClientRect();
      const cells = [...row.children].filter((c) => !c.classList.contains("sr") && textBox(c).width > 0);
      // What shows of a cell: its text, up to where the cell itself cuts it.
      const shown = cells.map((c) => {
        const t = textBox(c);
        const own = c.getBoundingClientRect();
        const hides = getComputedStyle(c).overflowX !== "visible";
        return { left: hides ? Math.max(t.left, own.left) : t.left, right: hides ? Math.min(t.right, own.right) : t.right, top: t.top, bottom: hides ? Math.min(t.bottom, own.bottom) : t.bottom, c };
      });
      shown.forEach((a, i) => {
        if (a.bottom > box.bottom + 1 || a.top < box.top - 1) out.push(`leaves its row: ${a.c.textContent}`);
        for (const b of shown.slice(i + 1)) {
          // Line boxes of a phone's two lines touch; text side by side shares more than that.
          if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 4) continue;
          const gap = Math.max(a.left, b.left) - Math.min(a.right, b.right);
          if (gap < 6) out.push(`${gap.toFixed(1)}px apart: ${a.c.textContent} | ${b.c.textContent}`);
        }
      });
    }
    for (const row of document.querySelectorAll(".layer.active .row.pays")) {
      // The mark is one character; names start two in.
      const mark = textBox(row.querySelector(".mark")!);
      const chars = (row.querySelector(".nm")!.getBoundingClientRect().left - mark.left) / mark.width;
      if (Math.abs(chars - 2) > 0.2) out.push(`names start ${chars.toFixed(1)} characters in: ${row.textContent}`);
    }
    return out;
  });

test("long names, lakhs and crores fit, from a phone to a wide window", async ({ browser }) => {
  const page = await (await browser.newContext({ isMobile: false })).newPage();
  await signIn(page, "asha");
  const trip = await group(page, "island trip", ["Farhan Qureshi", "Alessandra Costa"]);
  await trip.add(0, [0, 1, 2], 7372000, "flight"); // +₹1,47,440.00 for me, beside "you lent"
  await trip.add(1, [0, 1, 2], 1913000, "card spends", { orig_currency: "THB", orig_amount: 2391250, fx_rate: 2.4 });
  await trip.add(2, [1, 2], 64000, "massage"); // "not involved"
  await trip.add(2, [0], 500000, "", { kind: "settlement", split_mode: "exact" });
  const villa = await group(page, "villa fund", ["Meera Pillai"]);
  await villa.add(0, [0, 1], 5_00_00_000_00, "deposit"); // ₹10,00,00,000.00
  await villa.add(1, [0, 1], 1_23_456_78, "repairs");
  await page.goto("/");
  await waitIdle(page);

  for (const width of [1905, 1600, 1440, 1200, 1024, 820, 360]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of [`/g/${trip.gid}`, `/g/${trip.gid}/settle`, `/g/${villa.gid}`, "/"]) {
      await page.goto(path);
      await expect(active(page).locator(path.endsWith("settle") ? ".bals" : ".num").first()).toBeVisible();
      expect.soft(await faults(page), `${width} ${path === "/" ? "home" : path.includes(villa.gid) ? "villa fund" : path.endsWith("settle") ? "settle up" : "island trip"}`).toEqual([]);
    }
  }
  // Both currencies share a line as soon as the description can spare the room.
  await page.goto(`/g/${trip.gid}`);
  const lines = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    await expect(active(page).locator(".entry.two .tot")).toBeVisible();
    return active(page).locator(".entry.two .tot").evaluate((e) => new Set([...e.children].map((c) => Math.round(c.getBoundingClientRect().top))).size);
  };
  expect([await lines(1200), await lines(1440), await lines(1600), await lines(1905)]).toEqual([2, 2, 1, 1]);
});
