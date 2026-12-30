/** Placeholder until the real sync lands (milestone 5). */
import type { Activity } from "../../../shared/api";
import { api } from "./api";

export async function syncNow(): Promise<void> {}

export async function cachedActivity(gid: string, before: number | null, _onCached: (a: Activity[]) => void) {
  const r = await api<{ items: Activity[]; next_before: number | null }>("GET", `/groups/${gid}/activity${before ? `?before=${before}` : ""}`);
  return r.ok ? r.data : null;
}

export function resolveConflict(_id: string, _pick: "mine" | "theirs") {}

export async function signOut() {
  await api("POST", "/auth/logout");
  location.href = "/login";
}
