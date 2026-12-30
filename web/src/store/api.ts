import type { ApiErrorBody } from "../../../shared/api";

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string; body: ApiErrorBody | null };

/** fetch for our API. Never throws: offline comes back as status 0. */
export async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      signal,
    });
  } catch {
    return { ok: false, status: 0, code: "offline", message: "you're offline", body: null };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // Empty or not JSON.
  }
  if (res.ok) return { ok: true, status: res.status, data: data as T };
  const err = data as ApiErrorBody | null;
  return { ok: false, status: res.status, code: err?.error?.code ?? "http", message: err?.error?.message ?? `server said ${res.status}`, body: err };
}
