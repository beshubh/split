/**
 * Friends: everyone you share an active group with, worked out from balances alone. What's between
 * the two of you in a group is the payment that would settle it (simplify), so friends, settle up
 * and home always agree. Currencies are never mixed.
 */
import type { Group, Member } from "./api";
import type { Payment } from "./simplify";

export interface FriendGroup {
  gid: string;
  name: string;
  currency: string;
  /** Their member row in this group. */
  memberId: string;
  /** Positive: they owe you. */
  net: number;
}

export interface Friend {
  /** Their account, or for someone who hasn't joined, their member row: two groups' "asha" may be two people. */
  id: string;
  name: string;
  joined: boolean;
  groups: FriendGroup[];
  /** Net per currency, leaving out the ones that are settled. */
  totals: { currency: string; net: number }[];
}

interface GroupBalances {
  group: Pick<Group, "id" | "name" | "currency" | "my_member_id" | "archived_at">;
  members: Pick<Member, "id" | "name" | "user_id" | "removed_at">[];
  payments: Payment[];
}

/** People who owe you first, then mixed, then those you owe, then settled; the largest amounts first in each. */
export function friendsOf(groups: GroupBalances[], currencies: string[] = []): Friend[] {
  const all = new Map<string, Friend>();
  for (const { group, members, payments } of groups) {
    if (group.archived_at !== null) continue;
    const me = group.my_member_id;
    const net = new Map<string, number>();
    for (const p of payments) {
      if (p.to === me) net.set(p.from, p.amount);
      else if (p.from === me) net.set(p.to, -p.amount);
    }
    for (const m of members) {
      // Someone who left still counts while there's something between you.
      if (m.id === me || (m.removed_at !== null && !net.has(m.id))) continue;
      const id = m.user_id ?? m.id;
      let f = all.get(id);
      if (!f) all.set(id, (f = { id, name: m.name, joined: m.user_id !== null, groups: [], totals: [] }));
      f.groups.push({ gid: group.id, name: group.name, currency: group.currency, memberId: m.id, net: net.get(m.id) ?? 0 });
    }
  }
  const order = (c: string) => (currencies.includes(c) ? currencies.indexOf(c) : currencies.length);
  for (const f of all.values()) {
    const sums = new Map<string, number>();
    for (const g of f.groups) sums.set(g.currency, (sums.get(g.currency) ?? 0) + g.net);
    f.totals = [...sums].filter(([, net]) => net !== 0).map(([currency, net]) => ({ currency, net }));
    f.totals.sort((a, b) => order(a.currency) - order(b.currency));
  }
  const rank = (f: Friend) => (!f.totals.length ? 3 : f.totals.every((t) => t.net > 0) ? 0 : f.totals.every((t) => t.net < 0) ? 2 : 1);
  return [...all.values()].sort((a, b) => {
    const [x, y] = [a.totals[0], b.totals[0]];
    return rank(a) - rank(b) || (x && y ? order(x.currency) - order(y.currency) || Math.abs(y.net) - Math.abs(x.net) : 0) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);
  });
}
