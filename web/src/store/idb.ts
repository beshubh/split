/**
 * IndexedDB: this device's part of each group (see shared/replica.ts), plus the outbox. Survives
 * restarts and works offline.
 */
import { type DBSchema, deleteDB, type IDBPDatabase, type IDBPTransaction, openDB } from "idb";
import type { Activity, AppUser, Group, Me, Member } from "../../../shared/api";
import { APP_NAME } from "../../../shared/constants";
import type { LocalExpense, Mark } from "../../../shared/replica";
import type { OutboxEntry } from "./ops";
import type { Conflict } from "./state";

export interface Meta {
  me: Me;
  /** How much of each group is stored here. */
  marks: Record<string, Mark>;
  /** Left by the first version of sync, until this device has switched (see sync.ts). */
  cursors: Record<string, number>;
  /** People on the app, as last fetched. */
  users: AppUser[];
  /** Exchange rates: the latest, and recent past days by date. */
  "fx:latest": import("./fx").LatestRates;
  "fx:days": Record<string, import("../../../shared/fx").Rates>;
  [k: `activity:${string}`]: { items: Activity[]; next_before: number | null };
}

interface Schema extends DBSchema {
  groups: { key: string; value: Group };
  members: { key: string; value: Member; indexes: { group: string } };
  expenses: {
    key: string;
    value: LocalExpense;
    /** ledger: a group's entries in order. local: only rows with changes the balances don't include yet. */
    indexes: { group: string; ledger: [string, string, number, string]; local: string };
  };
  outbox: { key: number; value: OutboxEntry };
  conflicts: { key: string; value: Conflict };
  meta: { key: string; value: unknown };
}

type Store = "groups" | "members" | "expenses" | "outbox" | "conflicts" | "meta";
export const ALL: Store[] = ["groups", "members", "expenses", "outbox", "conflicts", "meta"];
const NAME = `${APP_NAME}-v1`;

let dbp: Promise<IDBPDatabase<Schema>> | null = null;

export function db(): Promise<IDBPDatabase<Schema>> {
  dbp ??= openDB<Schema>(NAME, 2, {
    upgrade(d, from, _to, tx) {
      if (from < 1) {
        d.createObjectStore("groups", { keyPath: "id" });
        d.createObjectStore("members", { keyPath: "id" }).createIndex("group", "group_id");
        d.createObjectStore("expenses", { keyPath: "id" }).createIndex("group", "group_id");
        d.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
        d.createObjectStore("conflicts", { keyPath: "id" });
        d.createObjectStore("meta");
      }
      const ex = tx.objectStore("expenses");
      ex.createIndex("ledger", ["group_id", "spent_on", "created_at", "id"]);
      ex.createIndex("local", "local");
    },
    blocking() {
      // Another tab is upgrading: let it.
      void dbp?.then((x) => x.close());
      dbp = null;
    },
  });
  return dbp;
}

export async function getMeta<K extends keyof Meta & string>(key: K): Promise<Meta[K] | undefined> {
  return (await (await db()).get("meta", key)) as Meta[K] | undefined;
}

export async function setMeta<K extends keyof Meta & string>(key: K, value: Meta[K]) {
  await (await db()).put("meta", value, key);
}

/** Deletes everything on this device. */
export async function wipe() {
  if (dbp) (await dbp).close();
  dbp = null;
  await deleteDB(NAME);
}

export type RW = IDBPTransaction<Schema, Store[], "readwrite">;

export type RO = IDBPTransaction<Schema, Store[], "readonly">;

export async function ro(): Promise<RO> {
  return (await db()).transaction(ALL, "readonly");
}

export async function rw(): Promise<RW> {
  return (await db()).transaction(ALL, "readwrite");
}
