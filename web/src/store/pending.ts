/**
 * Which non-expense records have unsent changes. Kept in memory (rebuilt from the outbox at start)
 * and updated synchronously by commit, so a sync that was already in flight can't undo a change
 * made a moment ago. Expenses carry their own `pending` flag instead.
 */
import type { Op } from "./ops";

const counts = new Map<string, number>();

function keyOf(op: Op): string | null {
  switch (op.t) {
    case "member.add":
      return `member:${op.body.id}`;
    case "member.remove":
      return op.self ? `leave:${op.gid}` : `member:${op.mid}`;
    case "group.update":
    case "invite.rotate":
      return `group:${op.gid}`;
    case "me.update":
      return "me";
    default:
      return null;
  }
}

export function markPending(op: Op) {
  const k = keyOf(op);
  if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
}

export function clearPending(op: Op) {
  const k = keyOf(op);
  if (!k) return;
  const n = (counts.get(k) ?? 0) - 1;
  if (n > 0) counts.set(k, n);
  else counts.delete(k);
}

export function rebuildPending(ops: Op[]) {
  counts.clear();
  for (const op of ops) markPending(op);
}

export const isPending = (key: string) => counts.has(key);
