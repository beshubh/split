import type { AccessRequestState } from "../../../shared/api";
import { api } from "./api";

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
