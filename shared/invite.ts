/** Invite codes: 10 Crockford base32 characters, shown as XXXXX-XXXXX, typed in any case. */
export const INVITE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const INVITE_LENGTH = 10;

/** Accepts the code in any case, with or without the dash, or a pasted invite link (…/join/CODE). */
export function normalizeInvite(input: string): string | null {
  const fromLink = /\/join\/([^/?#\s]+)/i.exec(input)?.[1];
  const s = (fromLink ?? input)
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (s.length !== INVITE_LENGTH) return null;
  for (const ch of s) if (!INVITE_ALPHABET.includes(ch)) return null;
  return s;
}

export const formatInvite = (code: string) => `${code.slice(0, 5)}-${code.slice(5)}`;
