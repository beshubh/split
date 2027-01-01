/**
 * Start-up: load the newest entries of every group from IndexedDB into signals first (so the app opens instantly,
 * also in airplane mode), then find out who we are if we don't know yet, then start syncing.
 */
import type { AppUser, Me } from "../../../shared/api";
import { navigate } from "../ui/router";
import { accessStatus, activateAccess } from "./access";
import { api } from "./api";
import { getMeta, setMeta } from "./idb";
import { loadConflicts } from "./outbox";
import { serial } from "./serial";
import { markSessionReady, resetDevice } from "./session";
import { appUsers, everSynced, loaded, me, net } from "./state";
import { startSync } from "./sync";
import { refreshUsers } from "./users";
import { fxLatest, refreshFx } from "./fx";
import { loadGroups } from "./window";

type Resumed = "activated" | "pending" | "nothing";

async function resumeAccess(): Promise<Resumed> {
  if (location.pathname !== "/" && location.pathname !== "/login") return "nothing";
  const s = await accessStatus();
  if (s.kind === "unreachable") return "nothing";
  switch (s.state.status) {
    case "approved":
      return (await activateAccess()) ? "activated" : "nothing";
    case "pending":
      return "pending";
    case "rejected":
    case "none":
      return "nothing";
    default: {
      const never: never = s.state;
      return never;
    }
  }
}

export async function boot(groupVisible: () => boolean) {
  try {
    const [storedMe, marks, cursors, users, rates] = await Promise.all([getMeta("me"), getMeta("marks"), getMeta("cursors"), getMeta("users"), getMeta("fx:latest"), serial(() => loadGroups())]);
    if (storedMe) me.value = storedMe;
    if (users) appUsers.value = users;
    if (rates) fxLatest.value = rates;
    everSynced.value = marks !== undefined || cursors !== undefined;
    await loadConflicts();
  } catch (e) {
    // Storage blocked (some private modes): run from memory only.
    console.warn("IndexedDB unavailable", e);
  }
  loaded.value = true;
  // The first frame painted with local data: what the warm-start budget measures.
  requestAnimationFrame(() => performance.mark("split:ready"));

  // Confirm who the session belongs to before anything is sent or pulled. The cookie may be
  // another account's now (a Google account switch without signing out).
  if (navigator.onLine || !me.value) {
    let r = await api<Me>("GET", "/me");
    if (!r.ok && r.status === 401 && !me.value) {
      const resumed = await resumeAccess();
      if (resumed === "pending") navigate("/waiting", { replace: true, instant: true });
      if (resumed === "activated") {
        if (location.pathname === "/login") navigate("/", { replace: true, instant: true });
        r = await api<Me>("GET", "/me");
      }
    }
    if (r.ok) {
      if (me.value && me.value.id !== r.data.id) await resetDevice(r.data);
      else {
        me.value = r.data;
        await setMeta("me", r.data).catch(() => undefined);
      }
    } else if (r.status === 401 && me.value) {
      net.value = "signed-out";
    } else if (!me.value) {
      // Signed out, or offline before the first sign-in: the login screen shows.
      markSessionReady();
      return;
    }
  }
  markSessionReady();
  startSync(groupVisible);
  void refreshUsers(true);
  void refreshFx();
}
