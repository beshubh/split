/**
 * One queue for everything that changes what's stored on this device, so IndexedDB and memory move
 * in the same order: edits, confirmations from the server, syncs and older pages.
 * Don't await serial() from inside serial(): it would wait for itself.
 */
import { apply, type Change } from "./local";

let chain: Promise<unknown> = Promise.resolve();

export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn);
  chain = p.catch(() => undefined);
  return p;
}

/** Resolves once every change made so far is in IndexedDB (and its outbox entry queued). */
export const settled = () => chain.then(() => undefined);

/** Edits already on screen but not in IndexedDB yet. Replayed over anything that replaces memory. */
export const unsaved: Change[] = [];

/** Shows a change that's now stored, keeping newer edits on top of it. */
export function applySaved(change: Change) {
  apply(change);
  for (const c of unsaved) apply(c);
}
