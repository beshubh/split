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

/** Entries per response of the first version of sync, which sends the whole history. */
export const SYNC_PAGE = 200;
/** The newest entries a device gets for a group it hasn't seen, and always keeps. */
export const LEDGER_HEAD = 30;
/** Older entries fetched at a time. */
export const LEDGER_PAGE = 50;
/** More changes than this in one group since the last sync: the device starts that group over instead. */
export const SYNC_DIFF_MAX = 200;
/** A friend's history looks through at most this many entries of each shared group per page. */
export const FRIEND_SCAN = 200;
export const ACTIVITY_PAGE = 50;
/** Changed groups sent per /sync response; the client asks again while `more`. */
export const SYNC_GROUPS_PER_RESPONSE = 20;

export const SESSION_COOKIE = `${APP_NAME}_sid`;
export const SESSION_DAYS = 90;

export const ACCESS_LINK_MINUTES = 15;
export const PENDING_COOKIE = `${APP_NAME}_pending`;
export const PENDING_DAYS = 7;

/** Short tags, at most 5 characters so they line up in the ledger. */
export const CATEGORIES = ["food", "cab", "rent", "shop", "trip", "fun", "bills", "misc"] as const;
export type Category = (typeof CATEGORIES)[number];

export const SPLIT_MODES = ["equal", "exact", "percent", "shares"] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

/** Offered first when picking a currency. The full list is in currencies.ts. */
export const POPULAR_CURRENCIES = ["INR", "USD", "EUR", "GBP", "JPY", "AED", "SGD", "THB"] as const;
