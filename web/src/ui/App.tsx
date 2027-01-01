import { useEffect } from "preact/hooks";
import { watchRequests } from "../store/access";
import { loaded, me, toast } from "../store/state";
import { InviteScreen, WaitingScreen, WaitlistScreen } from "./Access";
import { AdminScreen } from "./Admin";
import { ExpenseSheet } from "./ExpenseSheet";
import { FriendScreen, FriendsScreen } from "./Friends";
import { GroupScreen, Missing } from "./Group";
import { Home, NewGroupSheet } from "./Home";
import { installOpen } from "./install";
import { InstallSheet } from "./InstallSheet";
import { desk, wide } from "./layout";
import { anim, path, route, type Route, screenKey, stack } from "./router";
import { ActivityScreen, ConflictsScreen, InfoScreen, InstallScreen, JoinScreen, LoginScreen, MeScreen } from "./Screens";
import { PaySheet, SettleScreen } from "./Settle";
import { Side } from "./Side";
import { UpdateBar } from "./update";

function renderScreen(r: Route) {
  switch (r.s) {
    case "home":
      return <Home />;
    case "friends":
      if (r.id && !desk.value) return <FriendScreen id={r.id} />;
      return wide.value ? <FriendsScreen /> : <Home />;
    case "group":
      return <GroupScreen gid={r.gid} />;
    case "settle":
      return <SettleScreen gid={r.gid} />;
    case "info":
      return <InfoScreen gid={r.gid} />;
    case "activity":
      return <ActivityScreen gid={r.gid} />;
    case "join":
      return <JoinScreen code={r.code} />;
    case "invite":
      return <InviteScreen token={r.token} />;
    case "waiting":
      return <WaitingScreen />;
    case "waitlist":
      return <WaitlistScreen />;
    case "me":
      return <MeScreen />;
    case "admin":
      return <AdminScreen />;
    case "install":
      return <InstallScreen />;
    case "conflicts":
      return <ConflictsScreen />;
    default:
      return <Missing />;
  }
}

function renderSheet(r: Route) {
  if (r.s === "home" && r.sheet === "new") return <NewGroupSheet />;
  if (r.s === "group" && r.sheet?.k === "pay") {
    return <PaySheet key={`${r.sheet.from}-${r.sheet.to}`} gid={r.gid} from={r.sheet.from} to={r.sheet.to} parent={`/g/${r.gid}`} />;
  }
  if (r.s === "group" && r.sheet) {
    return <ExpenseSheet key={r.sheet.k === "edit" ? r.sheet.eid : "add"} gid={r.gid} eid={r.sheet.k === "edit" ? r.sheet.eid : null} />;
  }
  // On a desktop, settle up shows the payment form beside the suggestions instead.
  if (r.s === "settle" && r.pay && !desk.value) {
    return <PaySheet key={`${r.pay.from}-${r.pay.to}`} gid={r.gid} from={r.pay.from} to={r.pay.to} parent={`/g/${r.gid}/settle`} />;
  }
  return null;
}

export function App() {
  const r = route.value;
  const admin = me.value?.is_admin === true;
  useEffect(() => (admin ? watchRequests() : undefined), [admin]);
  if (!loaded.value) return null;
  if (!me.value && (r.s === "invite" || r.s === "waiting" || r.s === "waitlist")) {
    return (
      <>
        <UpdateBar />
        {r.s === "invite" ? <InviteScreen token={r.token} /> : r.s === "waiting" ? <WaitingScreen /> : <WaitlistScreen />}
      </>
    );
  }
  if (!me.value || r.s === "login") {
    const next = r.s === "login" ? (new URLSearchParams(location.search).get("next") ?? "/") : path.value;
    return (
      <>
        <UpdateBar />
        <LoginScreen next={next} />
      </>
    );
  }
  const activeKey = screenKey(r);
  const a = anim.value;
  // Resizing across a breakpoint can change which screen this route belongs to (friends).
  const layers = stack.value.some((e) => e.key === activeKey) ? stack.value : [...stack.value, { key: activeKey, route: r, depth: 0 }];
  return (
    <>
      <UpdateBar />
      {/* display: contents on a phone; beside the sidebar from 768 px. */}
      <div class="shell">
        {wide.value && <Side />}
        <div class="stack">
          {layers.map((entry) => {
            const isActive = entry.key === activeKey;
            let cls = "layer";
            if (isActive) {
              cls += " active";
              if (a && a.toKey === entry.key) cls += a.dir === "forward" ? " anim-in-right" : " anim-in-left";
            } else if (a && a.fromKey === entry.key) {
              cls += a.dir === "forward" ? " under anim-out-left" : " leaving anim-out-right";
            } else {
              cls += " under";
            }
            return (
              <div key={entry.key} data-screen={entry.key} class={cls} inert={!isActive} aria-hidden={!isActive}>
                {renderScreen(entry.route)}
              </div>
            );
          })}
        </div>
      </div>
      {renderSheet(r)}
      {installOpen.value && <InstallSheet />}
      {toast.value && (
        <div class="toast" role="status">
          {toast.value}
        </div>
      )}
    </>
  );
}
