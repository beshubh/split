import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { uuidv7 } from "../../shared/id";
import * as rules from "../../shared/rules";

const A = uuidv7();
const B = uuidv7();
const C = uuidv7();
const allowed = new Set([A, B, C]);

function body(over: Record<string, unknown> = {}) {
  return {
    mutation_id: uuidv7(),
    id: uuidv7(),
    kind: "expense",
    description: "dinner",
    category: "food",
    amount: 900,
    spent_on: "2026-12-28",
    split_mode: "equal",
    split_input: "{}",
    shares: [
      { member_id: A, paid: 900, owed: 300 },
      { member_id: B, paid: 0, owed: 300 },
      { member_id: C, paid: 0, owed: 300 },
    ],
    ...over,
  };
}

describe("expenseWrite", () => {
  it("accepts a valid expense and trims text", () => {
    const r = rules.expenseWrite(body({ description: "  dinner   at  goa " }), allowed, { needBase: false });
    expect(r.ok && r.value.description).toBe("dinner at goa");
  });
  it("requires sums to match the amount", () => {
    expect(rules.expenseWrite(body({ amount: 901 }), allowed, { needBase: false }).ok).toBe(false);
    const s = body().shares;
    s[0]!.owed = 299;
    expect(rules.expenseWrite(body({ shares: s }), allowed, { needBase: false }).ok).toBe(false);
  });
  it("rejects strings, booleans, fractions and huge amounts", () => {
    for (const bad of ["900", true, 900.5, NaN, Infinity, -900, 1e12 + 1]) {
      expect(rules.expenseWrite(body({ amount: bad }), allowed, { needBase: false }).ok).toBe(false);
    }
    for (const bad of ["300", false, 300.5, null]) {
      const s = body().shares;
      (s[1] as Record<string, unknown>).owed = bad;
      expect(rules.expenseWrite(body({ shares: s }), allowed, { needBase: false }).ok).toBe(false);
    }
  });
  it("rejects outsiders, duplicates and too many people", () => {
    const outsider = body().shares;
    outsider[2]!.member_id = uuidv7();
    expect(rules.expenseWrite(body({ shares: outsider }), allowed, { needBase: false }).ok).toBe(false);
    const dup = body().shares;
    dup[2]!.member_id = B;
    expect(rules.expenseWrite(body({ shares: dup }), allowed, { needBase: false }).ok).toBe(false);
    const many = Array.from({ length: 51 }, () => uuidv7());
    const shares = many.map((m, i) => ({ member_id: m, paid: i === 0 ? 51 : 0, owed: 1 }));
    expect(rules.expenseWrite(body({ amount: 51, shares }), new Set(many), { needBase: false }).ok).toBe(false);
  });
  it("checks settlements are one payer and one payee", () => {
    const ok = body({ kind: "settlement", split_mode: "exact", description: "", amount: 500, shares: [{ member_id: A, paid: 500, owed: 0 }, { member_id: B, paid: 0, owed: 500 }] });
    expect(rules.expenseWrite(ok, allowed, { needBase: false }).ok).toBe(true);
    const three = body({ kind: "settlement", split_mode: "exact", amount: 500, shares: [{ member_id: A, paid: 500, owed: 0 }, { member_id: B, paid: 0, owed: 250 }, { member_id: C, paid: 0, owed: 250 }] });
    expect(rules.expenseWrite(three, allowed, { needBase: false }).ok).toBe(false);
    const self = body({ kind: "settlement", split_mode: "exact", amount: 500, shares: [{ member_id: A, paid: 500, owed: 500 }] });
    expect(rules.expenseWrite(self, allowed, { needBase: false }).ok).toBe(false);
  });
  it("validates text, dates, categories and base_version", () => {
    expect(rules.expenseWrite(body({ description: "x".repeat(141) }), allowed, { needBase: false }).ok).toBe(false);
    expect(rules.expenseWrite(body({ description: "  " }), allowed, { needBase: false }).ok).toBe(false);
    for (const d of ["2026-02-30", "2026-13-01", "28/12/2026", "2026-1-1", ""]) {
      expect(rules.expenseWrite(body({ spent_on: d }), allowed, { needBase: false }).ok).toBe(false);
    }
    expect(rules.expenseWrite(body({ category: "drugs" }), allowed, { needBase: false }).ok).toBe(false);
    expect(rules.expenseWrite(body({ split_input: "nope" }), allowed, { needBase: false }).ok).toBe(false);
    expect(rules.expenseWrite(body(), allowed, { needBase: true }).ok).toBe(false);
    expect(rules.expenseWrite(body({ base_version: 3 }), allowed, { needBase: true }).ok).toBe(true);
    expect(rules.expenseWrite(body({ mutation_id: "x" }), allowed, { needBase: false }).ok).toBe(false);
  });
  it("never throws on arbitrary input (property)", () => {
    fc.assert(fc.property(fc.anything(), (v) => void rules.expenseWrite(v, allowed, { needBase: true })));
    fc.assert(fc.property(fc.object(), (o) => void rules.expenseWrite({ ...body(), ...o }, allowed, { needBase: false })));
  });
});

describe("small validators", () => {
  it("upi ids", () => {
    expect(rules.email("  Asha.K+split@Gmail.COM ")).toEqual({ ok: true, value: "asha.k+split@gmail.com" });
    for (const bad of ["a@b.c/d", "a/b@c.com", "a@..b", "a@b..c", "a..b@c.com", ".a@b.com", "a.@b.com", "a@-b.com", "a@b", "a@b.c?x"]) expect(rules.email(bad).ok, bad).toBe(false);
    expect(rules.upiId("asha@okaxis")).toEqual({ ok: true, value: "asha@okaxis" });
    expect(rules.upiId("")).toEqual({ ok: true, value: null });
    expect(rules.upiId("asha").ok).toBe(false);
    expect(rules.upiId("a b@ok").ok).toBe(false);
  });
  it("names and currency", () => {
    expect(rules.groupName("").ok).toBe(false);
    expect(rules.groupName("x".repeat(61)).ok).toBe(false);
    expect(rules.memberName(" Rahul ")).toEqual({ ok: true, value: "Rahul" });
    expect(rules.currency("INR").ok).toBe(true);
    expect(rules.currency("inr").ok).toBe(false);
  });
});
