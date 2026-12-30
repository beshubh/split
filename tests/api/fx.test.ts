/**
 * Exchange rates (GET /api/fx, D1-cached Open Exchange Rates) and expenses paid in another currency.
 * The test config has no OXR_APP_ID and the dev login on: the route serves the built-in dev table.
 * The caching itself is tested on fxRates with a counting fetch stand-in.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity, ApiErrorBody, Expense } from "../../shared/api";
import type { FxResponse } from "../../shared/fx";
import { fxRates, todayUtc } from "../../worker/fx";
import { addExpense, client, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

const APP_ID = "secret-app-id-123";
const DAY = 24 * 60 * 60 * 1000;

/** A stand-in for fetch that answers like Open Exchange Rates and remembers what it was asked. */
function upstream(answer: () => Response = () => Response.json({ base: "USD", rates: { USD: 1, INR: 88, EUR: 0.88 } })) {
  const urls: string[] = [];
  const fetcher = (async (u: string | URL | Request) => {
    urls.push(String(u));
    return answer();
  }) as typeof fetch;
  return { urls, fetcher };
}

describe("GET /api/fx", () => {
  it("needs a session", async () => {
    expect((await client("", "").req("GET", "/fx")).status).toBe(401);
  });

  it("serves the dev table on localhost without an app id: latest for today and later, the day asked for before", async () => {
    const a = await user("asha");
    const today = todayUtc(Date.now());
    const latest = await a.req<FxResponse>("GET", "/fx");
    expect(latest.status).toBe(200);
    expect(latest.body).toMatchObject({ date: today, base: "USD" });
    expect(latest.body.rates.INR).toBe(88);
    expect(Object.keys(latest.body.rates).length).toBeGreaterThanOrEqual(160);
    for (const v of Object.values(latest.body.rates)) expect(v).toBeGreaterThan(0);
    expect((await a.req<FxResponse>("GET", "/fx?date=2099-01-01")).body.date).toBe(today);
    expect((await a.req<FxResponse>("GET", "/fx?date=2024-02-29")).body.date).toBe("2024-02-29");
  });

  it("rejects dates that aren't real YYYY-MM-DD dates", async () => {
    const a = await user("asha");
    for (const d of ["2024-13-01", "2023-02-29", "yesterday", "2024-1-5", ""]) {
      const r = await a.req<ApiErrorBody>("GET", `/fx?date=${encodeURIComponent(d)}`);
      expect(r.status, d).toBe(400);
    }
  });
});

describe("fxRates: caching Open Exchange Rates in D1", () => {
  const now = Date.UTC(2026, 11, 30, 12);
  const live = { DB: env.DB, OXR_APP_ID: APP_ID };
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM fx_rates").run();
  });
  afterEach(() => vi.restoreAllMocks());

  it("fetches a past date once, then keeps it for good", async () => {
    const up = upstream();
    const first = await fxRates(live, "2024-01-15", now, { dev: false, fetcher: up.fetcher });
    expect(first).toEqual({ date: "2024-01-15", base: "USD", rates: { USD: 1, INR: 88, EUR: 0.88 } });
    // A year later, still from the cache.
    const again = await fxRates(live, "2024-01-15", now + 365 * DAY, { dev: false, fetcher: up.fetcher });
    expect(again?.rates.INR).toBe(88);
    expect(up.urls).toHaveLength(1);
    expect(up.urls[0]).toContain("/api/historical/2024-01-15.json?app_id=");
  });

  it("reuses the latest rates for 6 hours, then refreshes", async () => {
    const up = upstream();
    await fxRates(live, null, now, { dev: false, fetcher: up.fetcher });
    await fxRates(live, "2026-12-30", now + 5 * 60 * 60 * 1000, { dev: false, fetcher: up.fetcher });
    // A future date means the latest too.
    await fxRates(live, "2027-06-01", now + 5.9 * 60 * 60 * 1000, { dev: false, fetcher: up.fetcher });
    expect(up.urls).toHaveLength(1);
    expect(up.urls[0]).toContain("/api/latest.json?app_id=");
    await fxRates(live, null, now + 6.1 * 60 * 60 * 1000, { dev: false, fetcher: up.fetcher });
    expect(up.urls).toHaveLength(2);
  });

  it("filters out invalid or non-currency entries without breaking the table, and refuses empty/no-USD payloads", async () => {
    const mixed = upstream(() => Response.json({ rates: { USD: 1, EUR: 0.9, BTC: 0.00001, WEIRD: 2, ZWL: 0, INR: -5, GBP: null } }));
    const ok = await fxRates(live, "2024-03-02", now, { dev: false, fetcher: mixed.fetcher });
    expect(ok).toEqual({ date: "2024-03-02", base: "USD", rates: { USD: 1, EUR: 0.9 } });

    await env.DB.prepare("DELETE FROM fx_rates").run();
    for (const bad of [{ EUR: 0.9 }, { USD: 0, EUR: 0.9 }, { USD: "1" }, {}, [1, 2], "x"]) {
      const up = upstream(() => Response.json({ rates: bad }));
      expect(await fxRates(live, "2024-03-01", now, { dev: false, fetcher: up.fetcher })).toBeNull();
    }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM fx_rates").first("n")).toBe(0);
  });

  it("falls back to the newest cached rates, marked stale, when the upstream fails; 503 when there are none", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const down = upstream(() => new Response("nope", { status: 500 }));
    expect(await fxRates(live, null, now, { dev: false, fetcher: down.fetcher })).toBeNull();

    await fxRates(live, "2024-05-01", now, { dev: false, fetcher: upstream().fetcher });
    const stale = await fxRates(live, null, now, { dev: false, fetcher: down.fetcher });
    expect(stale).toMatchObject({ date: "2024-05-01", stale: true });
    expect(stale?.rates.EUR).toBe(0.88);

    // Latest went stale (older than 6 hours) and the upstream is down: the old latest, marked stale.
    await fxRates(live, null, now, { dev: false, fetcher: upstream(() => Response.json({ rates: { USD: 1, EUR: 0.9 } })).fetcher });
    const old = await fxRates(live, null, now + 7 * 60 * 60 * 1000, { dev: false, fetcher: down.fetcher });
    expect(old).toMatchObject({ date: "2026-12-30", stale: true, rates: { USD: 1, EUR: 0.9 } });
  });

  it("never puts the app id in a log line or a result", async () => {
    const logs: unknown[] = [];
    for (const k of ["log", "warn", "error", "info"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(...a));
    const throwing = (async (u: string) => {
      throw new Error(`failed to fetch ${u}`);
    }) as unknown as typeof fetch;
    const r1 = await fxRates(live, "2024-06-01", now, { dev: false, fetcher: throwing });
    const r2 = await fxRates(live, null, now, { dev: false, fetcher: upstream(() => new Response(`bad app_id ${APP_ID}`, { status: 401 })).fetcher });
    expect(JSON.stringify([logs.map(String), r1, r2])).not.toContain(APP_ID);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("without an app id outside dev: cached rates if any, else nothing", async () => {
    expect(await fxRates({ DB: env.DB }, null, now, { dev: false })).toBeNull();
    await fxRates(live, "2024-07-01", now, { dev: false, fetcher: upstream().fetcher });
    expect(await fxRates({ DB: env.DB }, "2024-07-01", now, { dev: false })).toMatchObject({ date: "2024-07-01" });
  });
});

describe("expenses paid in another currency", () => {
  const eur = (over: Record<string, unknown> = {}) => ({ orig_currency: "EUR", orig_amount: 5000, fx_rate: 100, ...over });

  async function setup() {
    const a = await user("asha");
    const b = await user("bo");
    const g = await newGroup(a);
    const [me, bo] = [g.my_member_id, await joinGroup(b, g)];
    return { a, b, g, me, bo };
  }

  it("stores, returns and syncs the original currency, amount and rate; edits change or clear them", async () => {
    const { a, b, g, me, bo } = await setup();
    // €50.00 at 1 EUR = ₹100: ₹5,000.00 split two ways.
    const created = await addExpense(a, g.id, { ...expenseBody(me, [me, bo], 500000), ...eur() });
    expect(created).toMatchObject({ amount: 500000, orig_currency: "EUR", orig_amount: 5000, fx_rate: 100 });
    expect(created.shares.reduce((s, x) => s + x.owed, 0)).toBe(500000);

    const seen = (await syncAll(b)).groups.find((x) => x.group.id === g.id)!.expenses.find((e) => e.id === created.id)!;
    expect(seen).toMatchObject({ orig_currency: "EUR", orig_amount: 5000, fx_rate: 100, amount: 500000 });

    // Now ¥8,000 at 0.55: ₹4,400.00.
    const put = (body: Record<string, unknown>) => a.req<Expense>("PUT", `/expenses/${created.id}`, body);
    const yen = await put({ ...expenseBody(me, [me, bo], 440000), id: created.id, base_version: created.version, orig_currency: "JPY", orig_amount: 8000, fx_rate: 0.55 });
    expect(yen.status).toBe(200);
    expect(yen.body).toMatchObject({ amount: 440000, orig_currency: "JPY", orig_amount: 8000, fx_rate: 0.55 });

    // Back to rupees: the fields go.
    const plain = await put({ ...expenseBody(me, [me, bo], 440000), id: created.id, base_version: yen.body.version });
    expect(plain.body).toMatchObject({ orig_currency: null, orig_amount: null, fx_rate: null });

    const hist = await a.req<{ items: Activity[] }>("GET", `/groups/${g.id}/activity`);
    const details = hist.body.items.filter((x) => x.action.startsWith("expense.")).map((x) => JSON.parse(x.detail));
    expect(details.some((d) => d.after?.orig_currency === "EUR" && d.after.orig_amount === 5000 && d.after.fx_rate === 100)).toBe(true);
    expect(details.some((d) => d.before?.orig_currency === "JPY" && !d.after?.orig_currency)).toBe(true);
  });

  it("refuses half-filled, unknown, same-currency, settlement and out-of-range values", async () => {
    const { a, g, me, bo } = await setup();
    const bad: Record<string, unknown>[] = [
      { orig_currency: "EUR" },
      { orig_currency: "EUR", orig_amount: 5000 },
      { orig_amount: 5000, fx_rate: 100 },
      eur({ orig_currency: "XYZ" }),
      eur({ orig_currency: "eur" }),
      eur({ orig_currency: "INR" }),
      eur({ orig_amount: 0 }),
      eur({ orig_amount: 12.5 }),
      eur({ orig_amount: 1e13 }),
      eur({ fx_rate: 0 }),
      eur({ fx_rate: -2 }),
      eur({ fx_rate: "100" }),
    ];
    for (const extra of bad) {
      const r = await a.req<ApiErrorBody>("POST", `/groups/${g.id}/expenses`, { ...expenseBody(me, [me, bo], 500000), ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    const settlement = { ...expenseBody(me, [bo], 500000), kind: "settlement", split_mode: "exact", description: "", category: "misc", ...eur() };
    expect((await a.req("POST", `/groups/${g.id}/expenses`, settlement)).status).toBe(400);
    // All three null is the same as none.
    const nulls = await a.req<Expense>("POST", `/groups/${g.id}/expenses`, { ...expenseBody(me, [me, bo], 500000), orig_currency: null, orig_amount: null, fx_rate: null });
    expect(nulls.status).toBe(201);
    expect(nulls.body.orig_currency).toBeNull();
  });

  it("a replay returns the stored foreign-currency expense", async () => {
    const { a, g, me, bo } = await setup();
    const body = { ...expenseBody(me, [me, bo], 500000), ...eur() };
    await addExpense(a, g.id, body);
    const again = await a.req<Expense>("POST", `/groups/${g.id}/expenses`, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ orig_currency: "EUR", orig_amount: 5000, fx_rate: 100 });
  });
});

