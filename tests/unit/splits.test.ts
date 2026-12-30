import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { apportion, settlementShares, split, toShares } from "../../shared/splits";

const ids = ["0001", "0002", "0003", "0004", "0005", "0006"];

describe("split", () => {
  it("₹100 three ways is 33.34 / 33.33 / 33.33, extra paisa to the lowest id", () => {
    const r = split(10000, "equal", { c: 1, a: 1, b: 1 });
    expect(r).toEqual({ ok: true, owed: { a: 3334, b: 3333, c: 3333 } });
  });
  it("percent uses basis points", () => {
    expect(split(10000, "percent", { a: 5000, b: 2500, c: 2500 })).toEqual({ ok: true, owed: { a: 5000, b: 2500, c: 2500 } });
    expect(split(10000, "percent", { a: 5000, b: 2500 }).ok).toBe(false);
  });
  it("shares are weights", () => {
    expect(split(1000, "shares", { a: 2, b: 1 })).toEqual({ ok: true, owed: { a: 667, b: 333 } });
  });
  it("exact must sum to amount", () => {
    expect(split(1000, "exact", { a: 600, b: 400 })).toEqual({ ok: true, owed: { a: 600, b: 400 } });
    expect(split(1000, "exact", { a: 600, b: 300 }).ok).toBe(false);
  });
  it("rejects bad input", () => {
    expect(split(0, "equal", { a: 1 }).ok).toBe(false);
    expect(split(10.5, "equal", { a: 1 }).ok).toBe(false);
    expect(split(100, "equal", {}).ok).toBe(false);
    expect(split(100, "shares", { a: 1.5 }).ok).toBe(false);
    expect(split(100, "shares", { a: -1, b: 2 }).ok).toBe(false);
  });
  it("handles amounts near the cap without losing precision", () => {
    const r = split(1e12, "shares", { a: 9999, b: 1 });
    expect(r.ok && r.owed.a! + r.owed.b!).toBe(1e12);
  });

  const weightsArb = fc
    .uniqueArray(fc.constantFrom(...ids), { minLength: 1, maxLength: ids.length })
    .chain((keys) => fc.tuple(fc.constant(keys), fc.array(fc.integer({ min: 1, max: 10000 }), { minLength: keys.length, maxLength: keys.length })));

  it("always sums to the amount and never goes negative (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1e12 }), weightsArb, fc.constantFrom("equal", "shares") as fc.Arbitrary<"equal" | "shares">, (amount, [keys, ws], mode) => {
        const r = split(amount, mode, Object.fromEntries(keys.map((k, i) => [k, ws[i]!])));
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const vals = Object.values(r.owed);
        expect(vals.reduce((a, b) => a + b, 0)).toBe(amount);
        for (const v of vals) expect(Number.isSafeInteger(v) && v >= 0).toBe(true);
        if (mode === "equal") expect(Math.max(...vals) - Math.min(...vals)).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("does not depend on input order (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1e9 }), weightsArb, (amount, [keys, ws]) => {
        const pairs = keys.map((k, i) => [k, ws[i]!] as [string, number]);
        const a = split(amount, "shares", Object.fromEntries(pairs));
        const b = split(amount, "shares", Object.fromEntries([...pairs].reverse()));
        expect(a).toEqual(b);
      }),
    );
  });

  it("each share is within one unit of its exact value (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1e9 }), weightsArb, (amount, [keys, ws]) => {
        const pairs = keys.map((k, i) => [k, ws[i]!] as [string, number]);
        const out = apportion(amount, pairs);
        const W = BigInt(ws.reduce((a, b) => a + b, 0));
        for (const [k, w] of pairs) {
          const floor = (BigInt(amount) * BigInt(w)) / W;
          const got = BigInt(out[k]!);
          expect(got === floor || got === floor + 1n).toBe(true);
        }
      }),
    );
  });
});

describe("toShares", () => {
  it("merges and sorts, dropping empty rows", () => {
    expect(toShares({ b: 300 }, { a: 100, b: 100, c: 100, d: 0 })).toEqual([
      { member_id: "a", paid: 0, owed: 100 },
      { member_id: "b", paid: 300, owed: 100 },
      { member_id: "c", paid: 0, owed: 100 },
    ]);
  });
  it("builds settlements", () => {
    expect(settlementShares("b", "a", 500)).toEqual([
      { member_id: "a", paid: 0, owed: 500 },
      { member_id: "b", paid: 500, owed: 0 },
    ]);
  });
});
