import type { ExpenseDelete, ExpenseWrite } from "../../../shared/api";

/** One queued change for the server. Sent in order, one at a time. */
export type Op =
  | { t: "group.create"; gid: string; body: { mutation_id: string; id: string; member_id: string; name: string; currency: string } }
  | { t: "group.update"; gid: string; body: { mutation_id: string; name?: string; archived?: boolean } }
  | { t: "invite.rotate"; gid: string; body: { mutation_id: string } }
  /** user_id: someone on the app, added to the group directly (their account, not just a name). */
  | { t: "member.add"; gid: string; body: { mutation_id: string; id: string; name: string; user_id?: string } }
  /** self: I'm leaving the group. */
  | { t: "member.remove"; gid: string; mid: string; self?: boolean; body: { mutation_id: string } }
  | { t: "expense.create"; gid: string; eid: string; body: ExpenseWrite }
  /** base_version 0 means "whatever the server gave our create": filled in at send time. */
  | { t: "expense.update"; gid: string; eid: string; body: ExpenseWrite & { base_version: number } }
  | { t: "expense.delete"; gid: string; eid: string; body: ExpenseDelete }
  | { t: "me.update"; body: { name?: string; upi_id?: string | null } };

export interface OutboxEntry {
  seq?: number;
  op: Op;
  /** Send attempts so far. An entry that was ever sent is never merged into. */
  attempts: number;
  created_at: number;
}
