/**
 * IndexedDB: the device's copy of everything, plus the outbox. Survives restarts and works offline.
 */
import { type DBSchema, deleteDB, type IDBPDatabase, type IDBPTransaction, openDB } from "idb";
import type { Activity, AppUser, Group, Me, Member } from "../../../shared/api";
import { APP_NAME } from "../../../shared/constants";
import type { OutboxEntry } from "./ops";
import type { Conflict, LocalExpense } from "./state";

export interface Meta {
  me: Me;
  /** Sync cursor per group the server knows about. */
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
  expenses: { key: string; value: LocalExpense; indexes: { group: string } };
  outbox: { key: number; value: OutboxEntry };
  conflicts: { key: string; value: Conflict };
  meta: { key: string; value: unknown };
}

export type Store = "groups" | "members" | "expenses" | "outbox" | "conflicts" | "meta";
export const ALL: Store[] = ["groups", "members", "expenses", "outbox", "conflicts", "meta"];
const NAME = `${APP_NAME}-v1`;

let dbp: Promise<IDBPDatabase<Schema>> | null = null;

export function db(): Promise<IDBPDatabase<Schema>> {
  dbp ??= openDB<Schema>(NAME, 1, {
    upgrade(d) {
      d.createObjectStore("groups", { keyPath: "id" });
      d.createObjectStore("members", { keyPath: "id" }).createIndex("group", "group_id");
      d.createObjectStore("expenses", { keyPath: "id" }).createIndex("group", "group_id");
      d.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
      d.createObjectStore("conflicts", { keyPath: "id" });
      d.createObjectStore("meta");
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

export async function rw(): Promise<RW> {
  return (await db()).transaction(ALL, "readwrite");
}
