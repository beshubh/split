import { APP_NAME } from "../../../shared/constants";
import { accessRequests } from "../store/access";
import { groupView, me } from "../store/state";
import { Btn, Count, Money, Rule, Status } from "./components";
import { HomeActions, liveGroups } from "./Home";
import { groupHue, monogram } from "./look";
import { linkInstant, route } from "./router";

function SideRow({ gid, active }: { gid: string; active: boolean }) {
  const v = groupView(gid).value;
  if (!v) return null;
  const { group, mine } = v;
  return (
    <a
      class={`row grp${mine === 0 ? " done" : ""}${active ? " on" : ""}`}
      href={`/g/${gid}`}
      onClick={linkInstant}
      style={{ "--g": groupHue(gid) }}
      aria-current={active ? "page" : undefined}
    >
      <span class="blk" aria-hidden="true">
        {monogram(group.name)}
      </span>
      <span class="ell">
        <span class="nm">{group.name}</span>
        <span class="bal">
          <span>{mine === 0 ? "settled" : mine > 0 ? "owes you" : "you owe"}</span>
          {mine !== 0 && <Money v={mine} cur={group.currency} sign />}
        </span>
      </span>
    </a>
  );
}

/**
 * Tablet and up: the groups beside every screen, so moving between them is one click. This is
 * where the groups are listed; home shows what's going on across them instead.
 * Moving between groups here is sideways, so it doesn't slide.
 */
export function Side() {
  const r = route.value;
  const at = "gid" in r ? r.gid : null;
  const live = liveGroups();
  const nav = (to: "home" | "friends" | "admin") => ({
    class: `nav${r.s === to ? " on" : ""}`,
    href: to === "home" ? "/" : `/${to}`,
    onClick: linkInstant,
    "aria-current": r.s === to ? ("page" as const) : undefined,
  });
  return (
    <nav class="side" aria-label="groups">
      <div class="side-top">
        <a class="logo" href="/" onClick={linkInstant}>
          <span>{APP_NAME}</span>
        </a>
        <Status />
        <Btn href="/me" label="profile and upi">
          me
        </Btn>
      </div>
      <a {...nav("home")}>home</a>
      <a {...nav("friends")}>friends</a>
      {live.length > 0 && <Rule label="your groups" />}
      <div class="side-list">
        {live.map((g) => (
          <SideRow key={g.id} gid={g.id} active={g.id === at} />
        ))}
      </div>
      {me.value?.is_admin && (
        <div class="side-admin">
          <a {...nav("admin")}>
            admin
            <Count n={accessRequests.value?.length ?? 0} what="waiting for approval" />
          </a>
        </div>
      )}
      <div class="side-foot">
        <HomeActions />
      </div>
    </nav>
  );
}
