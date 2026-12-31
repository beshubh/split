/**
 * Group screens on a device that may not have that group yet (just joined, a fresh device,
 * a link from someone else). "not found" only once a sync has had the chance to bring it.
 */
import { useEffect, useState } from "preact/hooks";
import { type GroupView, groupView } from "../store/state";
import { syncNow } from "../store/sync";
import { Btn, Empty, Top } from "./components";
import { Missing } from "./Group";

type PendingState = "loading" | "missing" | "offline";

export function useGroup(gid: string): { v: GroupView; state: "ready" } | { v: null; state: PendingState } {
  const v = groupView(gid).value;
  const [checked, setChecked] = useState(false);
  const have = v !== null;
  useEffect(() => {
    if (have) return;
    let live = true;
    setChecked(false);
    void syncNow().finally(() => {
      if (live) setChecked(true);
    });
    return () => {
      live = false;
    };
  }, [gid, have]);
  if (v) return { v, state: "ready" };
  if (!checked) return { v: null, state: "loading" };
  return { v: null, state: navigator.onLine ? "missing" : "offline" };
}

/** What a group screen shows while it has no group to show. */
export function GroupPending({ state }: { state: PendingState }) {
  if (state === "missing") return <Missing />;
  return (
    <div class="screen">
      <Top title={state === "loading" ? "loading…" : "offline"} backTo="/" />
      <main class="scroll">
        <Empty art={"  ┌───┐\n  │ … │\n  └───┘"}>
          {state === "loading" ? "loading this group…" : "this group isn't on this device yet.\nit'll load when you're online."}
        </Empty>
        {state === "offline" && <Btn href="/">home</Btn>}
      </main>
    </div>
  );
}
