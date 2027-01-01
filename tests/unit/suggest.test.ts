import { describe, expect, it } from "vitest";
import type { AppUser, Group, Member } from "../../shared/api";
import { suggest } from "../../web/src/ui/suggest";

const ME = "u-me";
const group = (id: string): Group => ({ id, my_member_id: `${id}-me` }) as Group;
let t = 0;
const m = (gid: string, name: string, extra: Partial<Member> = {}): Member => ({
  id: `${gid}-${name}`,
  group_id: gid,
  user_id: null,
  name,
  upi_id: null,
  created_at: ++t,
  removed_at: null, balance: 0,
  ...extra,
});
const u = (id: string, name: string, email: string): AppUser => ({ id, name, email });

const users = [
  u(ME, "shubh", "shubh@example.com"),
  u("u-asha", "Asha Rao", "asha.rao@gmail.com"),
  u("u-bo", "bo", "bo@work.example"),
  u("u-zed", "zed", "zz@nowhere.example"),
  u("u-cy", "cy", "cy@gmail.com"),
];
const groups = { goa: group("goa"), flat: group("flat"), work: group("work") };
const members = {
  goa: [m("goa", "shubh", { id: "goa-me", user_id: ME }), m("goa", "Asha Rao", { user_id: "u-asha" }), m("goa", "kabir")],
  flat: [m("flat", "shubh", { id: "flat-me", user_id: ME }), m("flat", "bo", { user_id: "u-bo" }), m("flat", "Rahul"), m("flat", "cy")],
  work: [m("work", "shubh", { id: "work-me", user_id: ME }), m("work", "bo", { user_id: "u-bo" }), m("work", "rahul "), m("work", "meera"), m("work", "old", { removed_at: 5 })],
};
const run = (q: string, max?: { users: number; names: number }) => suggest("goa", groups, members, users, ME, q, max);
const ids = (r: ReturnType<typeof run>) => r.users.map((s) => (s.kind === "user" ? s.id : ""));
const nm = (r: ReturnType<typeof run>) => r.names.map((s) => s.name);

describe("suggest", () => {
  it("offers people on the app, not you and not anyone already in the group", () => {
    expect(ids(run(""))).toEqual(["u-bo", "u-cy", "u-zed"]);
  });

  it("ranks people you share more groups with first", () => {
    // bo is in two of your other groups; cy and zed in none (as users), so by name.
    expect(ids(run(""))[0]).toBe("u-bo");
  });

  it("matches by name or email, starts-with before contains", () => {
    expect(ids(run("zz"))).toEqual(["u-zed"]);
    expect(ids(run("gmail"))).toEqual(["u-cy"]);
    expect(ids(run("work.ex"))).toEqual(["u-bo"]);
    expect(ids(run("b"))).toEqual(["u-bo"]);
    expect(ids(run("CY"))).toEqual(["u-cy"]);
  });

  it("puts starts-with matches ahead of contains, even over shared groups", () => {
    // bo shares two groups but only contains "w" (bo@work…); will starts with it.
    const more = [...users, u("u-will", "will", "will@x.example")];
    expect(ids(suggest("goa", groups, members, more, ME, "w"))).toEqual(["u-will", "u-bo", "u-zed"]);
  });

  it("matches any word of a name", () => {
    const r = suggest("flat", groups, members, users, ME, "rao");
    expect(ids(r)).toEqual(["u-asha"]);
  });

  it("offers names from your other groups that aren't on the app, deduped", () => {
    // cy is a name in flat, but also someone on the app: offered once, as the person.
    expect(nm(run(""))).toEqual(["Rahul", "meera"]);
    expect(nm(run("me"))).toEqual(["meera"]);
    expect(nm(run("rahul"))).toEqual([]);
  });

  it("skips names already here, people who left, and caps both lists", () => {
    expect(nm(run(""))).not.toContain("kabir");
    expect(nm(run(""))).not.toContain("old");
    const r = run("", { users: 1, names: 1 });
    expect(r.users).toHaveLength(1);
    expect(r.names).toHaveLength(1);
  });

  it("works with no one on the app cached (offline first run): names only", () => {
    const r = suggest("goa", groups, members, [], ME, "");
    expect(r.users).toEqual([]);
    // Rahul is in two of your groups; then the newest first.
    expect(r.names.map((s) => s.name)).toEqual(["Rahul", "meera", "cy"]);
  });
});
