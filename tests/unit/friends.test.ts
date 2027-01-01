import { describe, expect, it } from "vitest";
import { friendsOf } from "../../shared/friends";
import { simplify } from "../../shared/simplify";

/** A group where member ids are `${gid}:${name}`; names ending in * haven't joined; names with - left. */
const group = (gid: string, currency: string, bal: Record<string, number>, archived = false) => {
  const members = Object.keys(bal).map((n) => ({ id: `${gid}:${n}`, name: n.replace(/[*-]$/, ""), user_id: n.endsWith("*") ? null : `u-${n.replace("-", "")}`, removed_at: n.endsWith("-") ? 1 : null }));
  return {
    group: { id: gid, name: gid, currency, my_member_id: `${gid}:me`, archived_at: archived ? 1 : null },
    members,
    payments: simplify(Object.fromEntries(Object.entries(bal).map(([n, v]) => [`${gid}:${n}`, v]))),
  };
};

describe("friends", () => {
  it("adds up one person across groups and keeps currencies apart", () => {
    const list = friendsOf([group("goa", "INR", { me: 800, asha: -800 }), group("office", "INR", { me: -450, asha: 450 }), group("lisbon", "EUR", { me: -45, asha: 45 })], ["INR", "EUR"]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "u-asha", joined: true, totals: [{ currency: "INR", net: 350 }, { currency: "EUR", net: -45 }] });
    expect(list[0]!.groups.map((g) => g.net)).toEqual([800, -450, -45]);
  });

  it("doesn't merge people who haven't joined by name", () => {
    const list = friendsOf([group("goa", "INR", { me: 10, "asha*": -10 }), group("office", "INR", { me: 20, "asha*": -20 }), group("flat", "INR", { me: 5, asha: -5 })]);
    expect(list.map((f) => [f.id, f.joined, f.totals[0]!.net])).toEqual([["office:asha*", false, 20], ["goa:asha*", false, 10], ["u-asha", true, 5]]);
  });

  it("leaves out archived groups, and people who left unless something is still open", () => {
    const list = friendsOf([group("old", "INR", { me: 10, bo: -10 }, true), group("goa", "INR", { me: 10, "cy-": -10, "dee-": 0 })]);
    expect(list.map((f) => f.name)).toEqual(["cy"]);
  });

  it("sorts owed, mixed, owing, settled, and always adds up to what you're owed", () => {
    const gs = [group("a", "INR", { me: 700, bo: -500, cy: -200 }), group("b", "INR", { me: -900, dee: 900, eli: 0 }), group("c", "EUR", { me: 30, ines: -30 }), group("d", "INR", { me: -5, ines: 5 })];
    const list = friendsOf(gs, ["INR", "EUR"]);
    expect(list.map((f) => f.name)).toEqual(["bo", "cy", "ines", "dee", "eli"]);
    const inr = list.flatMap((f) => f.totals).filter((t) => t.currency === "INR").reduce((n, t) => n + t.net, 0);
    expect(inr).toBe(700 - 900 - 5);
  });
});
