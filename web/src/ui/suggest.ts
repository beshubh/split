import type { Group, Member } from "../../../shared/api";

/**
 * Names to offer when adding someone by hand: people from your other groups who aren't in
 * this one yet. People you share more groups with come first, then the most recently added.
 * Typing narrows the list: names starting with the text first, then ones containing it.
 */
export function suggestNames(gid: string, groups: Record<string, Group>, members: Record<string, Member[]>, query: string, max = 6): string[] {
  const key = (s: string) => s.trim().toLowerCase();
  const here = new Set((members[gid] ?? []).filter((m) => m.removed_at === null).map((m) => key(m.name)));
  const seen = new Map<string, { name: string; groups: number; last: number }>();
  for (const [id, list] of Object.entries(members)) {
    const g = groups[id];
    if (id === gid || !g) continue;
    for (const m of list) {
      if (m.removed_at !== null || m.id === g.my_member_id) continue;
      const k = key(m.name);
      if (!k || here.has(k)) continue;
      const s = seen.get(k);
      if (s) {
        s.groups++;
        s.last = Math.max(s.last, m.created_at);
      } else seen.set(k, { name: m.name.trim(), groups: 1, last: m.created_at });
    }
  }
  const q = key(query);
  const rank = (k: string) => (!q ? 0 : k.startsWith(q) ? 0 : k.includes(q) ? 1 : 2);
  return [...seen.entries()]
    .filter(([k]) => rank(k) < 2 && k !== q)
    .sort(([ka, a], [kb, b]) => rank(ka) - rank(kb) || b.groups - a.groups || b.last - a.last || ka.localeCompare(kb))
    .slice(0, max)
    .map(([, s]) => s.name);
}
