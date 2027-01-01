/**
 * Fake data for building and screenshotting the UI without a server.
 * Loaded only when the URL has ?demo (or ?demo=big for 2,000 entries).
 */
import type { Group, Member } from "../../../shared/api";
import { split, toShares } from "../../../shared/splits";
import { apply } from "./local";
import { markSessionReady } from "./session";
import { everSynced, type LocalExpense, loaded, me, memoryOnly } from "./state";

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

export function loadDemo(big: boolean) {
  memoryOnly.on = true;
  markSessionReady();
  const t = Date.UTC(2026, 11, 29);
  me.value = { id: id(1), email: "you@example.com", name: "you", upi_id: "you@okaxis", email_notifications: true };
  const groups: Group[] = [
    { id: id(100), name: "goa trip", currency: "INR", invite_code: "7KQ2MX9PDA", version: 40, created_by: id(1), created_at: t, archived_at: null, my_member_id: id(201) },
    { id: id(101), name: "flat 402", currency: "INR", invite_code: "3HV8RT2NCE", version: 12, created_by: id(1), created_at: t, archived_at: null, my_member_id: id(211) },
    { id: id(102), name: "office lunch", currency: "INR", invite_code: "9WJ4ZB6YQF", version: 5, created_by: id(1), created_at: t, archived_at: null, my_member_id: id(221) },
  ];
  const mk = (n: number, gid: string, name: string, user: boolean, upi: string | null = null): Member => ({
    id: id(n), group_id: gid, user_id: user ? id(n + 1000) : null, name, upi_id: upi, created_at: t, removed_at: null, balance: 0,
  });
  const members: Record<string, Member[]> = {
    [id(100)]: [mk(201, id(100), "you", true, "you@okaxis"), mk(202, id(100), "asha", true, "asha@okicici"), mk(203, id(100), "rahul", false), mk(204, id(100), "meera", true)],
    [id(101)]: [mk(211, id(101), "you", true), mk(212, id(101), "kabir", true, "kabir@ybl")],
    [id(102)]: [mk(221, id(102), "you", true), mk(222, id(102), "dev", true)],
  };
  let seq = 1;
  const exp: LocalExpense[] = [];
  const add = (gid: string, day: string, desc: string, cat: string, amount: number, payer: string, who: string[], kind: "expense" | "settlement" = "expense") => {
    const r = split(amount, "equal", Object.fromEntries(who.map((w) => [w, 1])));
    if (!r.ok) throw new Error(r.error);
    const shares = kind === "settlement" ? toShares({ [payer]: amount }, { [who[0]!]: amount }) : toShares({ [payer]: amount }, r.owed);
    const n = seq++;
    exp.push({
      id: id(5000 + n), group_id: gid, kind, description: desc, category: cat, amount, spent_on: day, split_mode: kind === "settlement" ? "exact" : "equal",
      split_input: "{}", created_by: payer, updated_by: payer, created_at: t + n * 1000, updated_at: t + n * 1000, deleted_at: null, version: n, shares,
      orig_currency: null, orig_amount: null, fx_rate: null,
    });
  };
  const goa = id(100);
  const [you, asha, rahul, meera] = [id(201), id(202), id(203), id(204)];
  add(goa, "2026-12-28", "dinner at fisherman's wharf", "food", 180000, asha, [you, asha, rahul, meera]);
  add(goa, "2026-12-28", "airport cab", "cab", 64000, you, [you, asha, rahul, meera]);
  add(goa, "2026-12-27", "scooter rental", "trip", 240000, you, [you, asha, rahul, meera]);
  add(goa, "2026-12-27", "beach shack", "food", 92000, meera, [you, asha, meera]);
  add(goa, "2026-12-26", "villa, 3 nights", "rent", 900000, you, [you, asha, rahul, meera]);
  add(goa, "2026-12-26", "rahul paid asha", "misc", 50000, rahul, [asha], "settlement");
  add(id(101), "2026-12-01", "december rent", "rent", 3600000, id(212), [id(211), id(212)]);
  add(id(101), "2026-12-05", "wifi", "bills", 99900, id(211), [id(211), id(212)]);
  add(id(101), "2026-12-20", "you paid kabir", "misc", 1755000, id(211), [id(212)], "settlement");
  add(id(102), "2026-12-18", "thali", "food", 64000, id(221), [id(221), id(222)]);
  add(id(102), "2026-12-19", "dev paid you", "misc", 32000, id(222), [id(221)], "settlement");
  if (big) {
    const words = ["chai", "lunch", "auto", "groceries", "movie", "petrol", "snacks", "dinner", "metro", "coffee"];
    const cats = ["food", "food", "cab", "shop", "fun", "cab", "food", "food", "cab", "food"];
    for (let i = 0; i < 2000; i++) {
      const d = new Date(Date.UTC(2026, 11, 28) - Math.floor(i / 6) * 864e5).toISOString().slice(0, 10);
      const w = i % words.length;
      add(goa, d, `${words[w]} #${i}`, cats[w]!, 5000 + ((i * 7919) % 300000), [you, asha, rahul, meera][i % 4]!, [you, asha, rahul, meera]);
    }
  }
  apply({ groups, member: Object.values(members).flat(), expenses: exp });
  everSynced.value = true;
  loaded.value = true;
}
