import { describe, expect, it } from "vitest";
import type { Group, Member } from "../../shared/api";
import { suggestNames } from "../../web/src/ui/suggest";

const group = (id: string): Group => ({ id, my_member_id: `${id}-me` }) as Group;
let t = 0;
const m = (gid: string, name: string, extra: Partial<Member> = {}): Member => ({
  id: `${gid}-${name}`,
  group_id: gid,
  user_id: null,
  name,
  upi_id: null,
  created_at: ++t,
  removed_at: null,
  ...extra,
});

const groups = { goa: group("goa"), flat: group("flat"), work: group("work") };
const members = {
  goa: [m("goa", "shubh", { id: "goa-me" }), m("goa", "asha")],
  flat: [m("flat", "shubh", { id: "flat-me" }), m("flat", "Rahul"), m("flat", "bo"), m("flat", "asha")],
  work: [m("work", "shubh", { id: "work-me" }), m("work", "rahul "), m("work", "meera"), m("work", "old", { removed_at: 5 })],
};

describe("suggestNames", () => {
  it("offers people from other groups, not you, not who's already here, not who left", () => {
    expect(suggestNames("goa", groups, members, "")).toEqual(["Rahul", "meera", "bo"]);
  });
  it("puts people you share more groups with first, then the newest", () => {
    // rahul is in two other groups; meera (newer) before bo.
    expect(suggestNames("goa", groups, members, "")[0]).toBe("Rahul");
  });
  it("matches typing: starts-with before contains, any case", () => {
    expect(suggestNames("goa", groups, members, "E")).toEqual(["meera"]);
    expect(suggestNames("goa", groups, members, "r")).toEqual(["Rahul", "meera"]);
    expect(suggestNames("goa", groups, members, "zz")).toEqual([]);
  });
  it("drops a name once it's typed in full", () => {
    expect(suggestNames("goa", groups, members, "rahul")).toEqual([]);
  });
  it("is empty in your only group, and caps the list", () => {
    expect(suggestNames("goa", { goa: groups.goa }, { goa: members.goa }, "")).toEqual([]);
    expect(suggestNames("goa", groups, members, "", 2)).toHaveLength(2);
  });
});
