import { APP_NAME } from "../../../shared/constants";
import { totals } from "../store/state";
import { Btn, Rule, Status } from "./components";
import { GroupRow, HomeActions, liveGroups, Overall } from "./Home";
import { linkInstant, route } from "./router";

/**
 * Tablet and up: the groups beside every screen, so moving between them is one click.
 * Below 1024 px the CSS folds it to a rail of monograms; the names stay for screen readers.
 * Moving between groups here is sideways, so it doesn't slide. (Admins find admin on home.)
 */
export function Side() {
  const r = route.value;
  const at = "gid" in r ? r.gid : null;
  const t = totals.value;
  const live = liveGroups();
  return (
    <nav class="side" aria-label="groups">
      <div class="side-top">
        <a class="logo" href="/" onClick={linkInstant} aria-current={r.s === "home" ? "page" : undefined}>
          <span class="side-lbl">{APP_NAME}</span>
        </a>
        <Status />
        <Btn href="/me" label="profile and upi">
          me
        </Btn>
      </div>
      <div class="side-total">
        {Object.entries(t).map(([cur, v]) => (
          <Overall key={cur} cur={cur} total={v} many={Object.keys(t).length > 1} />
        ))}
      </div>
      {live.length > 0 && <Rule label="your groups" class="side-wide" />}
      <div class="side-list">
        {live.map((g) => (
          <GroupRow key={g.id} gid={g.id} active={g.id === at} instant />
        ))}
      </div>
      <div class="side-foot">
        <HomeActions />
      </div>
    </nav>
  );
}
