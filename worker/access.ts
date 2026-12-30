/**
 * Who may sign in: the admins in ADMIN_EMAILS (always), plus emails on the allowlist.
 * All comparisons are on trimmed, lowercased emails.
 */
import { normalizeEmail } from "../shared/rules";
import * as db from "./db";

/** ADMIN_EMAILS is comma-separated; blanks are ignored. Parsed per request: no module state. */
export function adminEmails(env: { ADMIN_EMAILS?: string }): string[] {
  const out = new Set<string>();
  for (const part of (env.ADMIN_EMAILS ?? "").split(",")) {
    const e = normalizeEmail(part);
    if (e) out.add(e);
  }
  return [...out];
}

export const isAdmin = (env: { ADMIN_EMAILS?: string }, email: string) => adminEmails(env).includes(normalizeEmail(email));

export async function mayEnter(env: CloudflareBindings, email: string): Promise<boolean> {
  const e = normalizeEmail(email);
  return isAdmin(env, e) || (await db.isAllowedEmail(env.DB, e));
}
