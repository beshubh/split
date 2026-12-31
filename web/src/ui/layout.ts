/**
 * Breakpoints the components need to know about, not just the CSS: on a phone none of the
 * wider-screen parts are rendered at all. Keep these in step with the media queries in styles.css.
 */
import { signal } from "@preact/signals";

function media(q: string) {
  const mq = matchMedia(q);
  const s = signal(mq.matches);
  mq.addEventListener("change", (e) => (s.value = e.matches));
  return s;
}

/** Tablet and up: a groups sidebar beside the screens (a rail of monograms below 1024 px). */
export const wide = media("(min-width: 768px)");
/** Desktop: group screens get a balances column, the ledger is a one-line table, sheets open from the right. */
export const desk = media("(min-width: 1200px)");
