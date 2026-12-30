import { loaded, me, toast } from "../store/state";
import { ExpenseSheet } from "./ExpenseSheet";
import { GroupScreen, Missing } from "./Group";
import { Home, NewGroupSheet } from "./Home";
import { Fragment } from "preact";
import { path, route, screenKey } from "./router";
import { ActivityScreen, AdminScreen, ConflictsScreen, InfoScreen, InstallScreen, JoinScreen, LoginScreen, MeScreen } from "./Screens";
import { PaySheet, SettleScreen } from "./Settle";
import { UpdateBar } from "./update";

export function App() {
  const r = route.value;
  if (!loaded.value) return null;
  if (!me.value || r.s === "login") {
    const next = r.s === "login" ? (new URLSearchParams(location.search).get("next") ?? "/") : path.value;
    return (
      <>
        <UpdateBar />
        <LoginScreen next={next} />
      </>
    );
  }
  let screen;
  let sheet = null;
  switch (r.s) {
    case "home":
      screen = <Home />;
      if (r.sheet === "new") sheet = <NewGroupSheet />;
      break;
    case "group":
      screen = <GroupScreen gid={r.gid} />;
      if (r.sheet) sheet = <ExpenseSheet key={r.sheet.k === "edit" ? r.sheet.eid : "add"} gid={r.gid} eid={r.sheet.k === "edit" ? r.sheet.eid : null} />;
      break;
    case "settle":
      screen = <SettleScreen gid={r.gid} />;
      if (r.pay) sheet = <PaySheet key={`${r.pay.from}-${r.pay.to}`} gid={r.gid} from={r.pay.from} to={r.pay.to} />;
      break;
    case "info":
      screen = <InfoScreen gid={r.gid} />;
      break;
    case "activity":
      screen = <ActivityScreen gid={r.gid} />;
      break;
    case "join":
      screen = <JoinScreen key={r.code ?? ""} code={r.code} />;
      break;
    case "me":
      screen = <MeScreen />;
      break;
    case "admin":
      screen = <AdminScreen />;
      break;
    case "install":
      screen = <InstallScreen />;
      break;
    case "conflicts":
      screen = <ConflictsScreen />;
      break;
    default:
      screen = <Missing />;
  }
  return (
    <>
      <UpdateBar />
      {/* Keyed by screen: /g/A -> /g/B mounts a fresh scroll container instead of reusing A's. */}
      <Fragment key={screenKey(r)}>{screen}</Fragment>
      {sheet}
      {toast.value && (
        <div class="toast" role="status">
          {toast.value}
        </div>
      )}
    </>
  );
}
