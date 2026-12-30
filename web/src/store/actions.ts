/**
 * Everything the UI can change. Each action updates local state at once and queues the change.
 * Nothing here waits for the network, except joining by invite, which can't work offline.
 */
import type { ExpenseWrite, Group, InvitePreview, MePatch, Member } from "../../../shared/api";
import { uuidv7 } from "../../../shared/id";
import { settlementShares } from "../../../shared/splits";
import { api } from "./api";
import { commit } from "./commit";
import type { Change } from "./local";
import { expenses, groups, type LocalExpense, me, members, say } from "./state";

export type ExpenseDraft = Omit<ExpenseWrite, "mutation_id" | "id" | "base_version">;

const now = () => Date.now();
const NO_FX = { orig_currency: null, orig_amount: null, fx_rate: null };

export function createGroup(name: string, currency: string): string {
  const user = me.value!;
  const id = uuidv7();
  const member_id = uuidv7();
  const t = now();
  const group: Group = { id, name, currency, invite_code: "", version: 0, created_by: user.id, created_at: t, archived_at: null, my_member_id: member_id };
  const m: Member = { id: member_id, group_id: id, user_id: user.id, name: user.name.slice(0, 40), upi_id: user.upi_id, created_at: t, removed_at: null };
  commit({ groups: [group], members: { [id]: [m] } }, { t: "group.create", gid: id, body: { mutation_id: uuidv7(), id, member_id, name, currency } });
  return id;
}

export function updateGroup(gid: string, patch: { name?: string; archived?: boolean }) {
  const g = groups.value[gid];
  if (!g) return;
  const next: Group = { ...g };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.archived !== undefined) next.archived_at = patch.archived ? now() : null;
  commit({ groups: [next] }, { t: "group.update", gid, body: { mutation_id: uuidv7(), ...patch } });
}

export function rotateInvite(gid: string) {
  const g = groups.value[gid];
  if (!g) return;
  commit({ groups: [{ ...g, invite_code: "" }] }, { t: "invite.rotate", gid, body: { mutation_id: uuidv7() } });
}

/**
 * Adds a name, or (with userId) someone on the app, linked to their account. If that person was
 * in the group before, their old row is reused so the server brings it back as it was.
 */
export function addMember(gid: string, name: string, userId: string | null = null): string {
  const old = userId ? (members.value[gid] ?? []).find((m) => m.user_id === userId) : undefined;
  if (old && old.removed_at === null) return old.id;
  const id = old?.id ?? uuidv7();
  const m: Member = { id, group_id: gid, user_id: userId, name, upi_id: old?.upi_id ?? null, created_at: old?.created_at ?? now(), removed_at: null };
  commit({ member: [m] }, { t: "member.add", gid, body: { mutation_id: uuidv7(), id, name, ...(userId ? { user_id: userId } : {}) } });
  return id;
}

export function removeMember(gid: string, mid: string) {
  const m = (members.value[gid] ?? []).find((x) => x.id === mid);
  if (!m) return;
  const self = groups.value[gid]?.my_member_id === mid;
  const change: Change = self ? { dropGroups: [gid] } : { member: [{ ...m, removed_at: now() }] };
  commit(change, { t: "member.remove", gid, mid, self, body: { mutation_id: uuidv7() } });
}

export function addExpense(gid: string, d: ExpenseDraft): string {
  const g = groups.value[gid]!;
  const id = uuidv7();
  const t = now();
  const e: LocalExpense = { ...NO_FX, ...d, id, group_id: gid, created_by: g.my_member_id, updated_by: g.my_member_id, created_at: t, updated_at: t, deleted_at: null, version: 0, pending: true };
  commit({ expenses: [e] }, { t: "expense.create", gid, eid: id, body: { ...d, mutation_id: uuidv7(), id } });
  return id;
}

export function findExpense(gid: string, eid: string): LocalExpense | undefined {
  return (expenses.value[gid] ?? []).find((e) => e.id === eid);
}

export function editExpense(gid: string, eid: string, d: ExpenseDraft, base?: number) {
  const cur = findExpense(gid, eid);
  if (!cur) return;
  const g = groups.value[gid]!;
  // Fields the draft leaves out are cleared, as the server does: an edit back to the group's currency drops the rate.
  const e: LocalExpense = { ...cur, ...NO_FX, ...d, updated_by: g.my_member_id, updated_at: now(), pending: true, conflict: false };
  // The version the person was looking at. 0 if the server hasn't confirmed the create yet.
  const base_version = base ?? cur.version;
  commit({ expenses: [e] }, { t: "expense.update", gid, eid, body: { ...d, mutation_id: uuidv7(), id: eid, base_version } });
}

export function deleteExpense(gid: string, eid: string, base?: number) {
  const cur = findExpense(gid, eid);
  if (!cur) return;
  const t = now();
  commit({ expenses: [{ ...cur, deleted_at: t, updated_at: t, pending: true, conflict: false }] }, { t: "expense.delete", gid, eid, body: { mutation_id: uuidv7(), base_version: base ?? cur.version } });
}

export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function settle(gid: string, from: string, to: string, amount: number) {
  addExpense(gid, {
    kind: "settlement",
    description: "",
    category: "misc",
    amount,
    spent_on: today(),
    split_mode: "exact",
    split_input: "{}",
    shares: settlementShares(from, to, amount),
  });
}

export function updateMe(patch: MePatch) {
  const user = me.value;
  if (!user) return;
  me.value = { ...user, ...patch };
  const change: Change = { member: [] };
  // Only the name and UPI id show on member rows; the email preference is the person's own.
  const shown = patch.name !== undefined || patch.upi_id !== undefined;
  for (const g of shown ? Object.values(groups.value) : []) {
    const m = (members.value[g.id] ?? []).find((x) => x.id === g.my_member_id);
    if (m) change.member!.push({ ...m, ...(patch.name ? { name: patch.name.slice(0, 40) } : {}), ...(patch.upi_id !== undefined ? { upi_id: patch.upi_id } : {}) });
  }
  commit(change, { t: "me.update", body: patch }, { me: true });
}

export async function previewInvite(code: string) {
  return api<InvitePreview>("GET", `/invites/${encodeURIComponent(code)}`);
}

/** Needs the network: the server decides who gets which name. */
export async function joinInvite(code: string, claim: string | null) {
  return api<{ group_id: string; member_id: string }>("POST", `/invites/${encodeURIComponent(code)}/join`, { mutation_id: uuidv7(), member_id: uuidv7(), claim });
}
