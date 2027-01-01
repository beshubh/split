import { rw, type RW } from "./idb";
import { apply, type Change } from "./local";
import type { Op, OutboxEntry } from "./ops";
import { kick } from "./outbox";
import { markPending } from "./pending";
import { persist } from "./persist";
import { serial, unsaved } from "./serial";
import { me, memoryOnly, outboxCount, say } from "./state";

/** Ops that edit one expense, and so can be folded into an earlier unsent op on it. */
const eidOf = (op: Op) => ("eid" in op ? op.eid : null);

function merge(prev: OutboxEntry, next: Op): OutboxEntry | "drop" | null {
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

/** Queues an op, or folds it into an unsent one. False if the two cancelled out: made, then deleted. */
async function enqueue(tx: RW, op: Op): Promise<boolean> {
  const box = tx.objectStore("outbox");
  const eid = eidOf(op);
  if (eid) {
    let cursor = await box.openCursor(null, "prev");
    while (cursor) {
      if (eidOf(cursor.value.op) === eid) {
        const m = merge(cursor.value, op);
        if (m === "drop") {
          await cursor.delete();
          return false;
        }
        if (m) {
          await cursor.update(m);
          return true;
        }
        break;
      }
      cursor = await cursor.continue();
    }
  }
  await box.add({ op, attempts: 0, created_at: Date.now() });
  return true;
}

let inFlight = 0;

export { settled } from "./serial";

/** Shows a change at once, then stores it and queues `op` for the server. Resolves once stored. */
export function commit(change: Change, op: Op | null, opts: { me?: boolean } = {}): Promise<void> {
  apply(change);
  if (memoryOnly.on) return Promise.resolve();
  unsaved.push(change);
  if (op) {
    markPending(op);
    inFlight++;
    if (outboxCount.value < inFlight) outboxCount.value = inFlight;
  }
  return serial(async () => {
    try {
      const tx = await rw();
      await persist(tx, change);
      const eid = op && eidOf(op);
      if (op && !(await enqueue(tx, op)) && eid && "gid" in op) {
        const gone: Change = { forget: [{ gid: op.gid, eid }] };
        await persist(tx, gone);
        apply(gone);
      }
      if (opts.me && me.value) await tx.objectStore("meta").put(me.value, "me");
      const n = await tx.objectStore("outbox").count();
      await tx.done;
      if (op) inFlight = Math.max(0, inFlight - 1);
      outboxCount.value = Math.max(n, inFlight);
      kick();
    } catch (e) {
      if (op) inFlight = Math.max(0, inFlight - 1);
      console.error(e);
      say("couldn't save on this device. is storage full?", 6000);
    } finally {
      unsaved.splice(unsaved.indexOf(change), 1);
    }
  });
}
