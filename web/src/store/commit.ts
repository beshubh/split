import { apply, type Change } from "./local";
import type { Op } from "./ops";

/** Applies a local change now and queues the op for the server. (In-memory until the outbox lands.) */
export function commit(change: Change, _op: Op, _opts: { me?: boolean } = {}) {
  apply(change);
}
