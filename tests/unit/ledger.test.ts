import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Share } from "../../shared/api";
import { balances } from "../../shared/balances";
import { simplify } from "../../shared/simplify";
import { split, toShares } from "../../shared/splits";

const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];

const entryArb = fc
  .record({
    amount: fc.integer({ min: 1, max: 1e9 }),
    payer: fc.constantFrom(...ids),
    who: fc.uniqueArray(fc.constantFrom(...ids), { minLength: 1, maxLength: ids.length }),
    deleted: fc.boolean(),
  })
  .map(({ amount, payer, who, deleted }) => {
    const r = split(amount, "equal", Object.fromEntries(who.map((w) => [w, 1])));
    if (!r.ok) throw new Error(r.error);
    return { deleted_at: deleted ? 1 : null, shares: toShares({ [payer]: amount }, r.owed) as Share[] };
  });

const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

describe("balances", () => {
  it("₹100 three ways nets to exactly zero", () => {
    const r = split(10000, "equal", { a: 1, b: 1, c: 1 });
    if (!r.ok) throw new Error();
    const b = balances([{ deleted_at: null, shares: toShares({ a: 10000 }, r.owed) }]);
    expect(b).toEqual({ a: 6666, b: -3333, c: -3333 });
    expect(sum(b)).toBe(0);
  });
  it("ignores deleted entries", () => {
    expect(balances([{ deleted_at: 5, shares: [{ member_id: "a", paid: 10, owed: 0 }] }])).toEqual({});
  });
  it("always sums to zero (property)", () => {
    fc.assert(fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
      expect(sum(balances(entries))).toBe(0);
    }));
  });
});

describe("simplify", () => {
  it("largest debtor pays largest creditor", () => {
    expect(simplify({ a: 500, b: -300, c: -200 })).toEqual([
      { from: "b", to: "a", amount: 300 },
      { from: "c", to: "a", amount: 200 },
    ]);
    expect(simplify({})).toEqual([]);
    expect(simplify({ a: 0, b: 0 })).toEqual([]);
  });
  it("settles everyone in at most n-1 positive payments (property)", () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
        const bal = balances(entries);
        const pays = simplify(bal);
        const nonzero = Object.values(bal).filter((v) => v !== 0).length;
        expect(pays.length).toBeLessThanOrEqual(Math.max(0, nonzero - 1));
        const after = { ...bal };
        for (const p of pays) {
          expect(p.amount).toBeGreaterThan(0);
          expect(Number.isSafeInteger(p.amount)).toBe(true);
          expect(bal[p.from]!).toBeLessThan(0);
          expect(bal[p.to]!).toBeGreaterThan(0);
          after[p.from]! += p.amount;
          after[p.to]! -= p.amount;
        }
        for (const v of Object.values(after)) expect(v).toBe(0);
      }),
    );
  });
  it("is deterministic regardless of key order (property)", () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 30 }), (entries) => {
        const bal = balances(entries);
        const rev = Object.fromEntries(Object.entries(bal).reverse());
        expect(simplify(rev)).toEqual(simplify(bal));
      }),
    );
  });
});
