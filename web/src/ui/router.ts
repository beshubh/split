/**
 * Real URLs and history, so Android back and the iOS edge swipe work.
 * Sheets are routes too, so back closes a sheet before leaving the screen.
 */
import { signal } from "@preact/signals";

export type Route =
  | { s: "home"; sheet?: "new" }
  | { s: "login" }
  | { s: "me" }
  | { s: "admin" }
  | { s: "install" }
  | { s: "conflicts" }
  | { s: "join"; code?: string }
  | { s: "group"; gid: string; sheet?: { k: "add" } | { k: "edit"; eid: string } }
  | { s: "settle"; gid: string; pay?: { from: string; to: string } }
  | { s: "info"; gid: string }
  | { s: "activity"; gid: string }
  | { s: "missing" };

/** A malformed escape in a pasted URL (/join/%E0%A4) must not throw. */
function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export function parse(path: string): Route {
  const p = path.split("?")[0]!.split("/").filter(Boolean);
  const [a, b, c, d, e] = p;
  if (!a) return { s: "home" };
  if (a === "new" && !b) return { s: "home", sheet: "new" };
  if (a === "login") return { s: "login" };
  if (a === "me") return { s: "me" };
  if (a === "admin") return { s: "admin" };
  if (a === "install") return { s: "install" };
  if (a === "conflicts") return { s: "conflicts" };
  if (a === "join") return b ? { s: "join", code: safeDecode(b) } : { s: "join" };
  if (a === "g" && b) {
    if (!c) return { s: "group", gid: b };
    if (c === "add" && !d) return { s: "group", gid: b, sheet: { k: "add" } };
    if (c === "e" && d) return { s: "group", gid: b, sheet: { k: "edit", eid: d } };
    if (c === "settle") return d && e ? { s: "settle", gid: b, pay: { from: d, to: e } } : { s: "settle", gid: b };
    if (c === "info") return { s: "info", gid: b };
    if (c === "activity") return { s: "activity", gid: b };
  }
  return { s: "missing" };
}

/** Which screen is showing, ignoring sheets. Screen changes slide; sheets rise. */
export function screenKey(r: Route): string {
  return "gid" in r ? `${r.s}:${r.gid}` : r.s;
}

export const path = signal(location.pathname + location.search);
export const route = signal<Route>(parse(path.value));

let depth: number = (history.state as { depth?: number } | null)?.depth ?? 0;
if (!history.state) history.replaceState({ depth }, "");

function go(next: string, dir: "forward" | "back", update: () => void) {
  const changeScreen = screenKey(parse(next)) !== screenKey(route.value);
  const run = () => {
    update();
    path.value = next;
    route.value = parse(next);
  };
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => unknown };
  if (!changeScreen || !doc.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return run();
  document.documentElement.classList.remove("forward", "back");
  document.documentElement.classList.add(dir);
  // Preact renders on a microtask; wait one macrotask so the new screen is in the DOM.
  doc.startViewTransition(() => {
    run();
    return new Promise((r) => setTimeout(r, 0));
  });
}

export function navigate(to: string, opts: { replace?: boolean; back?: boolean } = {}) {
  if (to === path.value) return;
  saveScroll();
  go(to, opts.back ? "back" : "forward", () => {
    if (opts.replace) history.replaceState({ depth }, "", to);
    else history.pushState({ depth: ++depth }, "", to);
  });
}

/** Back if we came from inside the app, else replace with the fallback. */
export function back(fallback: string) {
  if (depth > 0) history.back();
  else navigate(fallback, { replace: true, back: true });
}

addEventListener("popstate", (e) => {
  saveScroll();
  const d = (e.state as { depth?: number } | null)?.depth ?? 0;
  const dir = d < depth ? "back" : "forward";
  depth = d;
  const next = location.pathname + location.search;
  go(next, dir, () => undefined);
});

/** Link click handler: client-side navigation for plain left clicks. */
export function link(e: MouseEvent) {
  const a = e.currentTarget as HTMLAnchorElement;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = a.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("/api/")) return;
  e.preventDefault();
  navigate(href);
}

// ---------- scroll restoration ----------

const scrolls = new Map<string, number>();
/** The visible screen's scroll container, and which screen it belongs to. */
let current: { el: HTMLElement; key: string } | null = null;

function saveScroll() {
  if (current?.el.isConnected) scrolls.set(current.key, current.el.scrollTop);
}

/**
 * Ref for a screen's scroll container: restores this screen's last position, or the top.
 * Preact reuses the element between two screens of the same kind (/g/A -> /g/B),
 * so the screen key decides, not the element.
 */
export function scrollRef(el: HTMLElement | null) {
  if (!el) {
    // Unmounting: forget the node once it has left the document.
    queueMicrotask(() => {
      if (current && !current.el.isConnected) current = null;
    });
    return;
  }
  const key = screenKey(route.value);
  if (current?.el === el && current.key === key) return;
  current = { el, key };
  const y = scrolls.get(key) ?? 0;
  el.scrollTop = y;
  requestAnimationFrame(() => (el.scrollTop = y));
}
