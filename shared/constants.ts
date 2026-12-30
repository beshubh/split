/** The product name. Change it here and everywhere follows. */
export const APP_NAME = "split";

export const LIMITS = {
  groupName: 60,
  memberName: 40,
  userName: 80,
  description: 140,
  upiId: 100,
  splitInput: 4000,
  maxMembers: 50,
  maxAmount: 1_000_000_000_000,
} as const;

export const SYNC_PAGE = 200;
export const ACTIVITY_PAGE = 50;
/** Changed groups sent per /sync response; the client asks again while `more`. */
export const SYNC_GROUPS_PER_RESPONSE = 20;

export const SESSION_COOKIE = `${APP_NAME}_sid`;
export const SESSION_DAYS = 90;

/** Short tags, at most 5 characters so they line up in the ledger. */
export const CATEGORIES = ["food", "cab", "rent", "shop", "trip", "fun", "bills", "misc"] as const;
export type Category = (typeof CATEGORIES)[number];

export const SPLIT_MODES = ["equal", "exact", "percent", "shares"] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

export const CURRENCIES: Record<string, { symbol: string; decimals: number }> = {
  INR: { symbol: "₹", decimals: 2 },
  USD: { symbol: "$", decimals: 2 },
  EUR: { symbol: "€", decimals: 2 },
  GBP: { symbol: "£", decimals: 2 },
  JPY: { symbol: "¥", decimals: 0 },
};
