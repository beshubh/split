import { signal } from "@preact/signals";
import type { AccessRequest, AccessRequestsResponse, AccessRequestState } from "../../../shared/api";
import { api } from "./api";
import { sessionReady } from "./session";
import { net } from "./state";

export type StatusResult = { kind: "known"; state: AccessRequestState } | { kind: "unreachable" };

export async function accessStatus(): Promise<StatusResult> {
  const r = await api<AccessRequestState>("GET", "/access-request/status");
  return r.ok ? { kind: "known", state: r.data } : { kind: "unreachable" };
}

export async function activateAccess(): Promise<boolean> {
  return (await api("POST", "/access-request/activate")).ok;
}

export async function cancelAccess(): Promise<void> {
  await api("POST", "/access-request/cancel");
}

/** Admins: who is waiting for approval, newest first. null until the server has answered once. */
export const accessRequests = signal<AccessRequest[] | null>(null);

export async function loadRequests(): Promise<void> {
  await sessionReady;
  if (!navigator.onLine || net.value === "signed-out") return;
  const r = await api<AccessRequestsResponse>("GET", "/admin/access-requests");
  if (r.ok) accessRequests.value = r.data.requests;
}

/** Keeps the count beside "admin" current: now, on coming back to the app, and every minute while it shows. */
export function watchRequests(): () => void {
  const check = () => document.visibilityState === "visible" && void loadRequests();
  check();
  const t = setInterval(check, 60_000);
  document.addEventListener("visibilitychange", check);
  addEventListener("focus", check);
  return () => {
    clearInterval(t);
    document.removeEventListener("visibilitychange", check);
    removeEventListener("focus", check);
    accessRequests.value = null;
  };
}
