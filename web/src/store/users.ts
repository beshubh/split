/**
 * Who's on the app, for adding people to a group without an invite link. Cached on the device
 * (so suggestions work offline) and refreshed now and then: at start, after syncs, and when the
 * people screen opens.
 */
import type { UsersResponse } from "../../../shared/api";
import { api } from "./api";
import { setMeta } from "./idb";
import { sessionReady } from "./session";
import { appUsers } from "./state";

const EVERY = 5 * 60_000;
let last = 0;
let inflight: Promise<void> | null = null;

/** Fetches the list unless it was fetched in the last few minutes (or `force`). */
export function refreshUsers(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && Date.now() - last < EVERY) return Promise.resolve();
  inflight = (async () => {
    try {
      await sessionReady;
      if (!navigator.onLine) return;
      const r = await api<UsersResponse>("GET", "/users");
      if (!r.ok) return;
      last = Date.now();
      appUsers.value = r.data.users;
      await setMeta("users", r.data.users).catch(() => undefined);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
