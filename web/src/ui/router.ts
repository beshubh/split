/**
 * Real URLs and history, so Android back and the iOS edge swipe work.
 * Sheets are routes too, so back closes a sheet before leaving the screen.
 *
 * Ancestor screens stay mounted in a stack underneath the active screen, so going back
 * reveals an already-rendered, already-scrolled DOM in 0 ms with no remount blip.
 */
import { batch, signal } from "@preact/signals";
import { desk, wide } from "./layout";

export type Route =
  | { s: "home"; sheet?: "new" }
  | { s: "friends"; id?: string }
  | { s: "login" }
  | { s: "me" }
  | { s: "admin" }
  | { s: "install" }
  | { s: "conflicts" }
  | { s: "join"; code?: string }
  | { s: "invite"; token: string }
  | { s: "waiting" }
  | { s: "waitlist" }
  | { s: "group"; gid: string; sheet?: { k: "add" } | { k: "edit"; eid: string } | { k: "pay"; from: string; to: string } }
  | { s: "settle"; gid: string; pay?: { from: string; to: string } }
  | { s: "info"; gid: string }
  | { s: "activity"; gid: string }
  | { s: "missing" };

type StackEntry = { key: string; route: Route; depth: number };

type NavAnim = {
  dir: "forward" | "back";
  fromKey: string;
  toKey: string;
  dropKeys: string[];
};

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

function parse(path: string): Route {
  const p = path.split("?")[0]!.split("/").filter(Boolean);
  const [a, b, c, d, e] = p;
  if (!a) return { s: "home" };
  if (a === "new" && !b) return { s: "home", sheet: "new" };
  if (a === "friends" && !c) return b ? { s: "friends", id: b } : { s: "friends" };
  if (a === "login") return { s: "login" };
  if (a === "me") return { s: "me" };
  if (a === "admin") return { s: "admin" };
  if (a === "install") return { s: "install" };
  if (a === "conflicts") return { s: "conflicts" };
  if (a === "invite" && b && !c) return { s: "invite", token: safeDecode(b) };
  if (a === "waiting" && !b) return { s: "waiting" };
  if (a === "waitlist" && !b) return { s: "waitlist" };
  if (a === "join") return b ? { s: "join", code: safeDecode(b) } : { s: "join" };
  if (a === "g" && b) {
    if (!c) return { s: "group", gid: b };
    if (c === "add" && !d) return { s: "group", gid: b, sheet: { k: "add" } };
    if (c === "e" && d) return { s: "group", gid: b, sheet: { k: "edit", eid: d } };
    // Desktop: a payment picked beside the ledger, so its sheet opens over the ledger, not settle up.
    if (c === "pay" && d && e) return { s: "group", gid: b, sheet: { k: "pay", from: d, to: e } };
    if (c === "settle") return d && e ? { s: "settle", gid: b, pay: { from: d, to: e } } : { s: "settle", gid: b };
    if (c === "info") return { s: "info", gid: b };
    if (c === "activity") return { s: "activity", gid: b };
  }
  return { s: "missing" };
}

/** Which screen is showing, ignoring sheets. Screen changes slide; sheets rise. */
export function screenKey(r: Route): string {
  // A phone shows friends as a tab of home. One friend is a screen of its own, except on a
  // desktop, where they open beside the list.
  if (r.s === "friends") return r.id && !desk.value ? `friend:${r.id}` : wide.value ? "friends" : "home";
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
    edgeStartX = x < 30 || x > innerWidth - 30 ? x : null;
    edgeSwiping = false;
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

function go(next: string, dir: "forward" | "back", opts: { replace?: boolean; instant?: boolean }) {
  const prevKey = screenKey(route.value);
  const nextRoute = parse(next);
  const nextKey = screenKey(nextRoute);

  if (nextKey === prevKey) {
    batch(() => {
      path.value = next;
      route.value = nextRoute;
    });
    return;
  }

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
      dropKeys = cur.slice(existingIdx + 1).map((e) => e.key);
      nextStack = instant ? cur.slice(0, existingIdx + 1) : cur;
    } else {
      dropKeys = cur.map((e) => e.key);
      nextStack = instant ? [nextEntry] : [nextEntry, ...cur];
    }
  } else {
    const prevTop = cur[cur.length - 1];
    const kept = cur.filter((e) => e.key !== nextKey);
    if (opts.replace && prevTop && prevTop.depth >= depth) {
      dropKeys = [prevTop.key];
      nextStack = instant ? [...kept.filter((e) => e.key !== prevTop.key), nextEntry] : [...kept, nextEntry];
    } else {
      nextStack = [...kept, nextEntry];
      if (nextStack.length > MAX_STACK) nextStack = nextStack.slice(-MAX_STACK);
    }
  }

  batch(() => {
    path.value = next;
    route.value = nextRoute;
    stack.value = nextStack;
    anim.value = instant ? null : { dir, fromKey: prevKey, toKey: nextKey, dropKeys };
  });

  if (!instant) animTimer = setTimeout(finishAnim, ANIM_MS);
}

/** `instant`: no slide, for moving sideways (the sidebar's groups) rather than deeper. */
export function navigate(to: string, opts: { replace?: boolean; back?: boolean; instant?: boolean } = {}) {
  if (to === path.value) return;
  if (opts.replace) history.replaceState({ depth }, "", to);
  else history.pushState({ depth: ++depth }, "", to);
  go(to, opts.back ? "back" : "forward", { replace: opts.replace, instant: opts.instant });
}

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
  go(next, dir, { instant: edgeSwipe });
});

export function link(e: MouseEvent, opts: { instant?: boolean } = {}) {
  const a = e.currentTarget as HTMLAnchorElement;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = a.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("/api/")) return;
  e.preventDefault();
  navigate(href, opts);
}

/** link() without the slide. */
export const linkInstant = (e: MouseEvent) => link(e, { instant: true });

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
