import type { AppUser, Group, Member } from "../../../shared/api";

/** Someone on the app (added with their account), or a name from your other groups (added as a name). */
export type Suggestion = { kind: "user"; id: string; name: string; email: string } | { kind: "name"; name: string };

const key = (s: string) => s.trim().toLowerCase();

/** 0: starts with the text (the name, any word of it, or the email); 1: contains it; 2: no match. */
function rank(q: string, ...fields: string[]): number {
  if (!q) return 0;
  let best = 2;
  for (const f of fields.map(key)) {
    if (!f) continue;
    if (f.startsWith(q) || f.split(/\s+/).some((w) => w.startsWith(q))) return 0;
    if (f.includes(q)) best = 1;
  }
  return best;
}

/**
 * Who to offer under "+ add someone". People on the app come first: not you, not anyone already
 * in this group. Then names (people not on the app) from your other groups, minus names already
 * here or already offered above. Typing matches names and emails: starts-with before
 * contains, then whoever shares more of your groups.
 */
export function suggest(
  gid: string,
  groups: Record<string, Group>,
  members: Record<string, Member[]>,
  users: AppUser[],
  myId: string | null,
  query: string,
  max = { users: 5, names: 4 },
): { users: Suggestion[]; names: Suggestion[] } {
  const q = key(query);
  const active = (list: Member[] | undefined) => (list ?? []).filter((m) => m.removed_at === null);
  const here = active(members[gid]);
  const hereUsers = new Set(here.map((m) => m.user_id).filter(Boolean));
  const hereNames = new Set(here.map((m) => key(m.name)));

  // How many of your other groups each person and each name is in.
  const sharedUser = new Map<string, number>();
  const names = new Map<string, { name: string; groups: number; last: number }>();
  for (const [id, list] of Object.entries(members)) {
    const g = groups[id];
    if (id === gid || !g) continue;
    for (const m of active(list)) {
      if (m.id === g.my_member_id) continue;
      if (m.user_id) {
        sharedUser.set(m.user_id, (sharedUser.get(m.user_id) ?? 0) + 1);
        continue;
      }
      const k = key(m.name);
      const s = names.get(k);
      if (s) {
        s.groups++;
        s.last = Math.max(s.last, m.created_at);
      } else if (k) names.set(k, { name: m.name.trim(), groups: 1, last: m.created_at });
    }
  }

  const people = users
    .filter((u) => u.id !== myId && !hereUsers.has(u.id))
    .map((u) => ({ u, r: rank(q, u.name, u.email), shared: sharedUser.get(u.id) ?? 0 }))
    .filter((x) => x.r < 2)
    .sort((a, b) => a.r - b.r || b.shared - a.shared || key(a.u.name).localeCompare(key(b.u.name)))
    .slice(0, max.users)
    .map(({ u }): Suggestion => ({ kind: "user", id: u.id, name: u.name, email: u.email }));

  // A name already offered above as someone on the app isn't offered twice.
  const onApp = new Set(people.map((p) => key(p.name)));
  const loose = [...names.entries()]
    .filter(([k]) => !hereNames.has(k) && !onApp.has(k) && k !== q)
    .map(([k, s]) => ({ s, r: rank(q, k) }))
    .filter((x) => x.r < 2)
    .sort((a, b) => a.r - b.r || b.s.groups - a.s.groups || b.s.last - a.s.last)
    .slice(0, max.names)
    .map(({ s }): Suggestion => ({ kind: "name", name: s.name }));

  return { users: people, names: loose };
}
