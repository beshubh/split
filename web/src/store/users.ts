/**
 * On-demand search for people on the app (for adding someone to a group without an invite link).
 * Results merge into a bounded local cache in IndexedDB so recent matches still work offline,
 * without downloading the entire user directory on boot or sync.
 */
import type { AppUser, UsersResponse } from "../../../shared/api";
import { api } from "./api";
import { setMeta } from "./idb";
import { sessionReady } from "./session";
import { appUsers } from "./state";

const MAX_CACHED = 100;

function mergeUsers(incoming: AppUser[]) {
  if (!incoming.length) return;
  const byId = new Map<string, AppUser>();
  for (const u of incoming) byId.set(u.id, u);
  for (const u of appUsers.value) if (!byId.has(u.id)) byId.set(u.id, u);
  const next = [...byId.values()].slice(0, MAX_CACHED);
  appUsers.value = next;
  void setMeta("users", next).catch(() => undefined);
}

/** Searches people on the app (empty string fetches the newest handful). */
export async function searchUsers(query = ""): Promise<void> {
  await sessionReady;
  if (!navigator.onLine) return;
  const q = query.trim().slice(0, 100);
  const r = await api<UsersResponse>("GET", q ? `/users?q=${encodeURIComponent(q)}` : "/users");
  if (!r.ok) return;
  mergeUsers(r.data.users);
}
