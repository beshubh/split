import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatMoney, minorToDecimal, moneyToInput, parseMoney } from "../../shared/money";

describe("formatMoney", () => {
  it("uses Indian grouping for INR", () => {
    expect(formatMoney(12345650)).toBe("₹1,23,456.50");
    expect(formatMoney(0)).toBe("₹0.00");
    expect(formatMoney(5)).toBe("₹0.05");
    expect(formatMoney(99999)).toBe("₹999.99");
    expect(formatMoney(100000)).toBe("₹1,000.00");
    expect(formatMoney(10000000000)).toBe("₹10,00,00,000.00");
    expect(formatMoney(-45000)).toBe("-₹450.00");
    expect(formatMoney(189000, "INR", { sign: "always" })).toBe("+₹1,890.00");
  });
  it("uses western grouping and decimals elsewhere", () => {
    expect(formatMoney(123456789, "USD")).toBe("$1,234,567.89");
    expect(formatMoney(1234567, "JPY")).toBe("¥1,234,567");
    expect(formatMoney(150, "CHF")).toBe("CHF 1.50");
  });
  it("handles the largest safe integer exactly", () => {
    expect(formatMoney(Number.MAX_SAFE_INTEGER, "USD")).toBe("$90,071,992,547,409.91");
  });
  it("rejects fractions", () => {
    expect(() => formatMoney(1.5)).toThrow();
  });
});

describe("parseMoney", () => {
  it("parses what people type", () => {
    expect(parseMoney("100")).toBe(10000);
    expect(parseMoney("33.3")).toBe(3330);
    expect(parseMoney("0.07")).toBe(7);
    expect(parseMoney(".5")).toBe(50);
    expect(parseMoney("1,23,456.50")).toBe(12345650);
    expect(parseMoney("₹ 99")).toBe(9900);
    expect(parseMoney("12.")).toBe(1200);
    expect(parseMoney("0.1", "JPY")).toBe(null);
    expect(parseMoney("1500", "JPY")).toBe(1500);
  });
  it("rejects junk", () => {
    for (const s of ["", ".", "abc", "1.234", "-5", "1e3", "1.2.3", "99999999999999999"]) expect(parseMoney(s)).toBe(null);
  });
  it("round-trips with formatting (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), (n) => {
        expect(parseMoney(formatMoney(n))).toBe(n);
        expect(parseMoney(moneyToInput(n))).toBe(n);
        expect(parseMoney(minorToDecimal(n))).toBe(n);
      }),
    );
  });
});
