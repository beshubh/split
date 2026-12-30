/**
 * Real URLs and history, so Android back and the iOS edge swipe work.
 * Sheets are routes too, so back closes a sheet before leaving the screen.
 *
 * Ancestor screens stay mounted in a stack underneath the active screen, so going back
 * reveals an already-rendered, already-scrolled DOM in 0 ms with no remount blip.
 */
import { batch, signal } from "@preact/signals";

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

export type StackEntry = { key: string; route: Route; depth: number };

export type NavAnim = {
  dir: "forward" | "back";
  fromKey: string;
  toKey: string;
  /** Screens to unmount once the exit slide completes (or immediately if interrupted). */
  dropKeys: string[];
  seq: number;
};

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
  if (r.s === "join" && r.code) return `join:${r.code}`;
  return "gid" in r ? `${r.s}:${r.gid}` : r.s;
}

const MAX_STACK = 6;
const ANIM_MS = 190;

export const path = signal(location.pathname + location.search);
export const route = signal<Route>(parse(path.value));

let depth: number = (history.state as { depth?: number } | null)?.depth ?? 0;
if (!history.state) history.replaceState({ depth }, "");

export const stack = signal<StackEntry[]>([{ key: screenKey(route.value), route: route.value, depth }]);
export const anim = signal<NavAnim | null>(null);

let animSeq = 0;
let animTimer: ReturnType<typeof setTimeout> | null = null;

function finishAnim() {
  if (animTimer !== null) {
    clearTimeout(animTimer);
    animTimer = null;
  }
  const a = anim.value;
  if (!a) return;
  batch(() => {
    if (a.dropKeys.length) {
      const drop = new Set(a.dropKeys);
      stack.value = stack.value.filter((e) => !drop.has(e.key));
    }
    anim.value = null;
  });
}

// Detect iOS edge swipes so popstate skips our CSS slide (iOS already animated the swipe).
let edgeStartX: number | null = null;
let edgeSwiping = false;
let edgeSwipeAt = 0;
let programmaticBack = false;
let programmaticBackTimer: ReturnType<typeof setTimeout> | null = null;

addEventListener(
  "touchstart",
  (e) => {
    const x = e.touches[0]?.clientX ?? 999;
    if (x < 30 || x > innerWidth - 30) {
      edgeStartX = x;
      edgeSwiping = false;
    } else {
      edgeStartX = null;
      edgeSwiping = false;
    }
  },
  { passive: true },
);
addEventListener(
  "touchmove",
  (e) => {
    if (edgeStartX === null) return;
    const x = e.touches[0]?.clientX ?? edgeStartX;
    if (Math.abs(x - edgeStartX) > 10) {
      edgeSwiping = true;
      edgeSwipeAt = Date.now();
    }
  },
  { passive: true },
);
addEventListener(
  "touchend",
  () => {
    if (edgeSwiping) edgeSwipeAt = Date.now();
    edgeStartX = null;
    edgeSwiping = false;
  },
  { passive: true },
);
addEventListener(
  "touchcancel",
  () => {
    // iOS Safari cancels JS touches as soon as the system edge-swipe gesture takes over.
    if (edgeStartX !== null) {
      edgeSwiping = true;
      edgeSwipeAt = Date.now();
    }
    edgeStartX = null;
  },
  { passive: true },
);

function go(next: string, dir: "forward" | "back", opts: { replace?: boolean; instant?: boolean; update: () => void }) {
  const prevRoute = route.value;
  const prevKey = screenKey(prevRoute);
  const nextRoute = parse(next);
  const nextKey = screenKey(nextRoute);

  opts.update();

  // Same screen (opening/closing a sheet or changing query): keep stack & scroll untouched.
  if (nextKey === prevKey) {
    batch(() => {
      path.value = next;
      route.value = nextRoute;
    });
    return;
  }

  // Finalize any in-flight exit animation before mutating the stack.
  finishAnim();
  saveScroll(prevKey);

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const instant = Boolean(opts.instant || reduced);
  const cur = stack.value;
  const existingIdx = cur.findIndex((e) => e.key === nextKey);
  const nextEntry: StackEntry = { key: nextKey, route: nextRoute, depth };

  let nextStack: StackEntry[];
  let dropKeys: string[] = [];

  if (dir === "back") {
    if (existingIdx !== -1) {
      // Reveal the already-mounted ancestor screen in place; unmount exited layers after slide.
      dropKeys = cur.slice(existingIdx + 1).map((e) => e.key);
      nextStack = instant ? cur.slice(0, existingIdx + 1) : cur;
    } else {
      // Deep-linked screen going back to an ancestor not yet in the stack.
      dropKeys = cur.map((e) => e.key);
      nextStack = instant ? [nextEntry] : [nextEntry, ...cur];
    }
  } else {
    const prevTop = cur[cur.length - 1];
    // Replace only removes prevTop if it lives at the current history depth; replacing a sheet
    // pushed above an ancestor (e.g. /new -> /g/id) keeps the ancestor mounted below.
    if (opts.replace && prevTop && prevTop.depth >= depth) {
      const kept = cur.filter((e) => e.key !== nextKey);
      dropKeys = [prevTop.key];
      nextStack = instant ? [...kept.filter((e) => e.key !== prevTop.key), nextEntry] : [...kept, nextEntry];
    } else {
      const kept = cur.filter((e) => e.key !== nextKey);
      nextStack = [...kept, nextEntry];
      if (nextStack.length > MAX_STACK) nextStack = nextStack.slice(-MAX_STACK);
    }
  }

  const seq = ++animSeq;
  batch(() => {
    path.value = next;
    route.value = nextRoute;
    stack.value = nextStack;
    anim.value = instant ? null : { dir, fromKey: prevKey, toKey: nextKey, dropKeys, seq };
  });

  if (!instant) {
    animTimer = setTimeout(() => {
      if (anim.value?.seq === seq) finishAnim();
    }, ANIM_MS);
  }
}

export function navigate(to: string, opts: { replace?: boolean; back?: boolean } = {}) {
  if (to === path.value) return;
  go(to, opts.back ? "back" : "forward", {
    replace: opts.replace,
    update: () => {
      if (opts.replace) history.replaceState({ depth }, "", to);
      else history.pushState({ depth: ++depth }, "", to);
    },
  });
}

/** Back if we came from inside the app, else replace with the fallback. */
export function back(fallback: string) {
  if (depth > 0) {
    programmaticBack = true;
    if (programmaticBackTimer !== null) clearTimeout(programmaticBackTimer);
    programmaticBackTimer = setTimeout(() => {
      programmaticBack = false;
      programmaticBackTimer = null;
    }, 300);
    history.back();
  } else {
    navigate(fallback, { replace: true, back: true });
  }
}

addEventListener("popstate", (e) => {
  const fromButton = programmaticBack;
  programmaticBack = false;
  if (programmaticBackTimer !== null) {
    clearTimeout(programmaticBackTimer);
    programmaticBackTimer = null;
  }
  const d = (e.state as { depth?: number } | null)?.depth ?? 0;
  const dir = d < depth ? "back" : "forward";
  depth = d;
  const next = location.pathname + location.search;
  const edgeSwipe = !fromButton && (edgeSwiping || Date.now() - edgeSwipeAt < 650);
  edgeSwiping = false;
  go(next, dir, { instant: edgeSwipe, update: () => undefined });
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
const scrollers = new Map<string, HTMLElement>();
const restored = new WeakSet<HTMLElement>();

function saveScroll(key: string) {
  const el = scrollers.get(key);
  if (el?.isConnected) scrolls.set(key, el.scrollTop);
}

/**
 * Ref for a screen's scroll container: restores this screen's last position when newly mounted.
 * Screens kept mounted in the stack preserve their native scrollTop automatically without
 * being touched on background signal updates.
 */
export function scrollRef(el: HTMLElement | null) {
  if (!el) return;
  const key = el.closest<HTMLElement>("[data-screen]")?.dataset.screen ?? screenKey(route.value);
  scrollers.set(key, el);
  if (restored.has(el)) return;
  restored.add(el);
  const y = scrolls.get(key) ?? 0;
  if (y) {
    el.scrollTop = y;
    requestAnimationFrame(() => {
      if (el.isConnected && el.scrollTop === 0) el.scrollTop = y;
    });
  }
}
