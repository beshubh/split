/**
 * The single path for local writes: update signals now (the UI responds at once),
 * then write the change and its outbox entry in one IndexedDB transaction.
 */
import { rw } from "./idb";
import { apply, type Change } from "./local";
import type { Op, OutboxEntry } from "./ops";
import { kick } from "./outbox";
import { markPending } from "./pending";
import { persist } from "./persist";
import { me, memoryOnly, outboxCount, say } from "./state";

/** Ops that edit one expense, and so can be folded into an earlier unsent op on it. */
const eidOf = (op: Op) => ("eid" in op ? op.eid : null);

/**
 * Folds `next` into the last unsent entry for the same expense, if there is one.
 * Returns the entry to keep (possibly changed), or "drop" when a create and delete cancel out.
 * Entries that were ever sent (attempts > 0) are never touched: the server may have applied them.
 */
export function merge(prev: OutboxEntry, next: Op): OutboxEntry | "drop" | null {
  if (prev.attempts > 0) return null;
  const p = prev.op;
  if (p.t === "expense.create" && next.t === "expense.update") {
    const { base_version: _b, mutation_id: _m, ...body } = next.body;
    return { ...prev, op: { ...p, body: { ...p.body, ...body } } };
  }
  if (p.t === "expense.create" && next.t === "expense.delete") return "drop";
  if (p.t === "expense.update" && next.t === "expense.update") {
    return { ...prev, op: { ...p, body: { ...next.body, mutation_id: p.body.mutation_id, base_version: p.body.base_version } } };
  }
  if (p.t === "expense.update" && next.t === "expense.delete") {
    return { ...prev, op: { t: "expense.delete", gid: p.gid, eid: p.eid, body: { mutation_id: p.body.mutation_id, base_version: p.body.base_version } } };
  }
  return null;
}

export async function enqueue(tx: Awaited<ReturnType<typeof rw>>, op: Op) {
  const box = tx.objectStore("outbox");
  const eid = eidOf(op);
  if (eid) {
    let cursor = await box.openCursor(null, "prev");
    while (cursor) {
      if (eidOf(cursor.value.op) === eid) {
        const m = merge(cursor.value, op);
        if (m === "drop") {
          await cursor.delete();
          return;
        }
        if (m) {
          await cursor.update(m);
          return;
        }
        break;
      }
      cursor = await cursor.continue();
    }
  }
  await box.add({ op, attempts: 0, created_at: Date.now() });
}

let chain: Promise<unknown> = Promise.resolve();
let inFlight = 0;

/** Resolves once every change made so far is in IndexedDB (and its outbox entry queued). */
export const settled = () => chain.then(() => undefined);

export function commit(change: Change, op: Op | null, opts: { me?: boolean } = {}) {
  apply(change);
  if (memoryOnly.on) return chain;
  if (op) {
    markPending(op);
    inFlight++;
    if (outboxCount.value < inFlight) outboxCount.value = inFlight;
  }
  // Transactions are chained so writes land in the order the person made them.
  chain = chain
    .then(async () => {
      const tx = await rw();
      await persist(tx, change);
      if (op) await enqueue(tx, op);
      if (opts.me && me.value) await tx.objectStore("meta").put(me.value, "me");
      const n = await tx.objectStore("outbox").count();
      await tx.done;
      if (op) inFlight = Math.max(0, inFlight - 1);
      outboxCount.value = Math.max(n, inFlight);
    })
    .then(kick)
    .catch((e: unknown) => {
      if (op) inFlight = Math.max(0, inFlight - 1);
      console.error(e);
      say("couldn't save on this device. is storage full?", 6000);
    });
  return chain;
}
