import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CURRENCY_CODES, currencyDecimals, currencyName, currencySymbol, isCurrency } from "../../shared/currencies";
import { convertMinor, convertSplit, crossRate, impliedRate, rateText, tidyRate } from "../../shared/fx";
import { uuidv7 } from "../../shared/id";
import { formatMoney, minorToDecimal, moneyToInput, parseMoney } from "../../shared/money";
import * as rules from "../../shared/rules";

describe("currencies", () => {
  it("has every everyday currency Open Exchange Rates quotes, each once, no metals or crypto", () => {
    expect(CURRENCY_CODES.length).toBeGreaterThanOrEqual(160);
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length);
    for (const c of ["INR", "USD", "EUR", "THB", "AED", "JPY", "KWD", "VND"]) expect(isCurrency(c)).toBe(true);
    for (const c of ["XAU", "XAG", "BTC", "XYZ", "inr"]) expect(isCurrency(c)).toBe(false);
  });
  it("knows 0, 2 and 3 decimal currencies", () => {
    expect(["JPY", "KRW", "VND", "IDR", "CLP", "HUF", "ISK"].map(currencyDecimals)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"].map(currencyDecimals)).toEqual([3, 3, 3, 3, 3, 3, 3]);
    expect(["INR", "USD", "EUR", "THB"].map(currencyDecimals)).toEqual([2, 2, 2, 2]);
  });
  it("keeps the familiar symbols exactly, and gives the rest a clean one", () => {
    expect(["INR", "USD", "EUR", "GBP", "JPY"].map(currencySymbol)).toEqual(["₹", "$", "€", "£", "¥"]);
    expect(currencySymbol("AUD")).toBe("A$");
    // Letters-only symbols read as a code and keep a space before the number.
    expect(currencySymbol("CHF")).toBe("CHF ");
    for (const c of CURRENCY_CODES) expect(currencySymbol(c).trim().length).toBeGreaterThan(0);
  });
  it("names currencies so they can be searched", () => {
    expect(currencyName("THB").toLowerCase()).toContain("baht");
    expect(currencyName("AED").toLowerCase()).toContain("dirham");
  });
});

describe("money in 0, 2 and 3 decimals", () => {
  it("parses", () => {
    expect(parseMoney("8000", "JPY")).toBe(8000);
    expect(parseMoney("8,000", "VND")).toBe(8000);
    expect(parseMoney("80.5", "JPY")).toBeNull();
    expect(parseMoney("12.345", "KWD")).toBe(12345);
    expect(parseMoney("12.3", "KWD")).toBe(12300);
    expect(parseMoney("12.3456", "KWD")).toBeNull();
    expect(parseMoney("12.34", "EUR")).toBe(1234);
    // Prefixes are fine; a minus sign is not.
    expect(parseMoney("€12", "EUR")).toBe(1200);
    expect(parseMoney("A$5", "AUD")).toBe(500);
    expect(parseMoney("CHF 7.5", "CHF")).toBe(750);
    expect(parseMoney("-5", "EUR")).toBeNull();
    expect(parseMoney("x5", "EUR")).toBeNull();
  });
  it("formats, edits and writes decimals", () => {
    expect(formatMoney(8000, "JPY")).toBe("¥8,000");
    expect(formatMoney(12345, "KWD")).toMatch(/12\.345$/);
    expect(formatMoney(5, "BHD")).toMatch(/0\.005$/);
    expect(moneyToInput(12300, "KWD")).toBe("12.300");
    expect(moneyToInput(12000, "KWD")).toBe("12");
    expect(moneyToInput(8000, "JPY")).toBe("8000");
    expect(minorToDecimal(12345, "KWD")).toBe("12.345");
    expect(minorToDecimal(8000, "JPY")).toBe("8000");
  });
  it("round-trips any amount in any currency (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), fc.constantFrom(...CURRENCY_CODES), (n, c) => {
        expect(parseMoney(moneyToInput(n, c), c)).toBe(n);
        expect(parseMoney(formatMoney(n, c, { symbol: false }), c)).toBe(n);
      }),
    );
  });
});

describe("conversion", () => {
  const rates = { USD: 1, INR: 88, EUR: 0.88, JPY: 160, KWD: 0.306 };
  it("crosses USD-based rates, rounded to 6 significant digits", () => {
    expect(crossRate(rates, "EUR", "INR")).toBe(100);
    expect(crossRate(rates, "JPY", "INR")).toBe(0.55);
    expect(crossRate(rates, "INR", "INR")).toBe(1);
    expect(crossRate(rates, "USD", "KWD")).toBe(0.306);
    expect(crossRate(rates, "KWD", "INR")).toBe(tidyRate(88 / 0.306));
    expect(crossRate(rates, "THB", "INR")).toBeNull();
  });
  it("converts minor units across 0, 2 and 3 decimals", () => {
    expect(convertMinor(5000, "EUR", "INR", 100)).toBe(500000); // €50.00 -> ₹5,000.00
    expect(convertMinor(8000, "JPY", "INR", 0.55)).toBe(440000); // ¥8,000 -> ₹4,400.00
    expect(convertMinor(500000, "INR", "JPY", 1.81818)).toBe(9091); // ₹5,000.00 -> ¥9,091
    expect(convertMinor(12345, "KWD", "INR", 287.582)).toBe(355020); // KD 12.345 × 287.582 = 3550.19979 -> ₹3,550.20
    expect(convertMinor(100, "INR", "KWD", 0.00347)).toBe(3); // ₹1.00 -> KD 0.003
  });
  it("never turns a real amount into nothing", () => {
    expect(convertMinor(1, "VND", "KWD", 0.0000117)).toBe(1);
    expect(convertMinor(0, "EUR", "INR", 100)).toBe(0);
  });
  it("works out the rate a card-statement total implies", () => {
    expect(impliedRate(5000, "EUR", 452000, "INR")).toBe(90.4);
    expect(impliedRate(8000, "JPY", 432109, "INR")).toBe(0.540136);
    expect(convertMinor(5000, "EUR", "INR", impliedRate(5000, "EUR", 452000, "INR"))).toBe(452000);
  });
  it("shows rates plainly", () => {
    expect(rateText(90.4)).toBe("90.40");
    expect(rateText(100)).toBe("100.00");
    expect(rateText(0.540136)).toBe("0.540136");
    expect(rateText(287.58169934)).toBe("287.582");
  });
});

describe("exact split in another currency", () => {
  it("carries amounts typed in euros over to rupees, adding up exactly", () => {
    const [a, b, c] = ["a", "b", "c"];
    // €30 / €20 of €50, converted total ₹4,520.00.
    expect(convertSplit(452000, { [a]: 3000, [b]: 2000 })).toEqual({ [a]: 271200, [b]: 180800 });
    // A total that doesn't divide evenly: the leftover paisa goes by largest remainder.
    const thirds = convertSplit(100001, { [a]: 1, [b]: 1, [c]: 1 });
    expect(Object.values(thirds).reduce((s, x) => s + x, 0)).toBe(100001);
    expect(convertSplit(500, { [a]: 1000, [b]: 0 })).toEqual({ [a]: 500 });
  });
  it("always sums to the converted total (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1e12 }),
        fc.array(fc.integer({ min: 1, max: 1e9 }), { minLength: 1, maxLength: 50 }),
        (total, parts) => {
          const owed = convertSplit(total, Object.fromEntries(parts.map((p, i) => [`m${String(i).padStart(2, "0")}`, p])));
          expect(Object.values(owed).reduce((s, x) => s + x, 0)).toBe(total);
          for (const v of Object.values(owed)) expect(Number.isSafeInteger(v) && v >= 0).toBe(true);
        },
      ),
    );
  });
});

describe("rules: currency fields on an expense", () => {
  const [A, B] = [uuidv7(), uuidv7()];
  const allowed = new Set([A, B]);
  const body = (over: Record<string, unknown> = {}) => ({
    mutation_id: uuidv7(),
    id: uuidv7(),
    kind: "expense",
    description: "dinner",
    category: "food",
    amount: 500000,
    spent_on: "2026-12-28",
    split_mode: "equal",
    split_input: "{}",
    shares: [
      { member_id: A, paid: 500000, owed: 250000 },
      { member_id: B, paid: 0, owed: 250000 },
    ],
    ...over,
  });
  const check = (over: Record<string, unknown>) => rules.expenseWrite(body(over), allowed, { needBase: false, currency: "INR" });
  const eur = { orig_currency: "EUR", orig_amount: 5000, fx_rate: 100 };

  it("takes all three or none, and passes them through", () => {
    const r = check(eur);
    expect(r.ok && [r.value.orig_currency, r.value.orig_amount, r.value.fx_rate]).toEqual(["EUR", 5000, 100]);
    const none = check({});
    expect(none.ok && [none.value.orig_currency, none.value.orig_amount, none.value.fx_rate]).toEqual([null, null, null]);
    expect(check({ orig_currency: null, orig_amount: null, fx_rate: null }).ok).toBe(true);
  });
  it("refuses half-filled, unknown, the group's own, and bad numbers", () => {
    for (const over of [
      { orig_currency: "EUR" },
      { orig_amount: 5000, fx_rate: 100 },
      { ...eur, orig_currency: "XAU" },
      { ...eur, orig_currency: "INR" },
      { ...eur, orig_amount: 0 },
      { ...eur, orig_amount: 1.5 },
      { ...eur, orig_amount: 1e13 },
      { ...eur, fx_rate: 0 },
      { ...eur, fx_rate: Number.POSITIVE_INFINITY },
      { ...eur, fx_rate: Number.NaN },
      { ...eur, fx_rate: "100" },
    ]) {
      expect(check(over).ok, JSON.stringify(over)).toBe(false);
    }
  });
  it("keeps settlements in the group's currency", () => {
    const s = check({
      ...eur,
      kind: "settlement",
      split_mode: "exact",
      description: "",
      category: "misc",
      shares: [
        { member_id: A, paid: 500000, owed: 0 },
        { member_id: B, paid: 0, owed: 500000 },
      ],
    });
    expect(s.ok).toBe(false);
  });
});
