/** Placeholder until IndexedDB lands (milestone 5): ask the server who we are. */
import type { Me } from "../../../shared/api";
import { api } from "./api";
import { loaded, me } from "./state";

export async function boot() {
  const r = await api<Me>("GET", "/me");
  if (r.ok) me.value = r.data;
  loaded.value = true;
}
