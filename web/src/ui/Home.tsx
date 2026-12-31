import { useState } from "preact/hooks";
import { APP_NAME, POPULAR_CURRENCIES } from "../../../shared/constants";
import { currencySymbol } from "../../../shared/currencies";
import { CurrencyPicker } from "./CurrencyPicker";
import * as rules from "../../../shared/rules";
import { createGroup } from "../store/actions";
import { formatMoney } from "../../../shared/money";
import { everSynced, expenses, groups, groupView, me, totals } from "../store/state";
import { Btn, Empty, Field, Money, Pane, Rule, Sheet, Status, Top } from "./components";
import { dayLabel } from "./format";
import { groupHue, monogram, names } from "./look";
import { canPrompt, installHint, openInstall, promptInstall } from "./install";
import { holdKeyboard } from "./keyboard";
import { wide } from "./layout";
import { link, linkInstant, navigate, scrollRef } from "./router";

const lastTouched = (gid: string, fallback: number) => {
  let t = fallback;
  for (const e of expenses.value[gid] ?? []) if (e.updated_at > t) t = e.updated_at;
  return t;
};

/** Groups that aren't archived, the most recently touched first. */
export function liveGroups() {
  return Object.values(groups.value)
    .filter((g) => g.archived_at === null)
    .sort((a, b) => lastTouched(b.id, b.created_at) - lastTouched(a.id, a.created_at));
}

/** `active`: marked as the group showing. `instant`: opens it without the slide (the sidebar). */
export function GroupRow({ gid, active, instant }: { gid: string; active?: boolean; instant?: boolean }) {
  const v = groupView(gid).value;
  if (!v) return null;
  const g = v.group;
  const last = v.entries[0];
  const others = v.active.filter((m) => m.id !== g.my_member_id).map((m) => m.name);
  const sub = last
    ? `${last.kind === "settlement" ? "a payment" : last.description}, ${dayLabel(last.spent_on)}`
    : others.length
      ? `with ${names(others)}`
      : "just you so far";
  const settled = v.mine === 0;
  return (
    <a
      class={`row grp${settled ? " done" : ""}${active ? " on" : ""}`}
      href={`/g/${gid}`}
      onClick={instant ? linkInstant : link}
      style={{ "--g": groupHue(gid) }}
      aria-current={active ? "page" : undefined}
    >
      <span class="blk" aria-hidden="true">
        {monogram(g.name)}
      </span>
      <span class="ell">
        <span class="nm">{g.name}</span>
        <span class="sub ell">{sub}</span>
      </span>
      <span class="r">
        {settled ? (
          <span class="dim">settled</span>
        ) : (
          <>
            <span class="k">{v.mine > 0 ? "owes you" : "you owe"}</span>
            <Money v={v.mine} cur={g.currency} sign />
          </>
        )}
      </span>
    </a>
  );
}

/** Where you stand overall in one currency, and the biggest exception to it. */
export function Overall({ cur, total, many }: { cur: string; total: number; many: boolean }) {
  let owedIn = 0;
  let oweIn = 0;
  let against: { name: string; v: number } | null = null;
  for (const g of Object.values(groups.value)) {
    if (g.archived_at !== null || g.currency !== cur) continue;
    const v = groupView(g.id).value;
    if (!v || v.mine === 0) continue;
    if (v.mine > 0) owedIn += v.mine;
    else oweIn -= v.mine;
    // The group that pulls the other way from the total, if any: the one worth mentioning.
    const opposite = total >= 0 ? v.mine < 0 : v.mine > 0;
    if (opposite && (!against || Math.abs(v.mine) > Math.abs(against.v))) against = { name: g.name, v: v.mine };
  }
  const width = 24;
  const inW = owedIn + oweIn === 0 ? 0 : Math.round((owedIn / (owedIn + oweIn)) * width);
  return (
    <Pane title={many ? `overall, ${cur.toLowerCase()}` : "overall"} class="total">
      <div class="l">{total > 0 ? "you're owed" : total < 0 ? "you owe" : "all settled up"}</div>
      <Money v={total} cur={cur} sign class="n" />
      {against && (
        <div class="s">
          {against.v < 0 ? "you owe " : "you're owed "}
          <span class={against.v < 0 ? "neg" : "pos"}>{formatMoney(Math.abs(against.v), cur)}</span> in {against.name}
        </div>
      )}
      {owedIn + oweIn > 0 && (
        <div class="meter2" aria-label={`owed to you ${formatMoney(owedIn, cur)}, you owe ${formatMoney(oweIn, cur)}`}>
          <span class="pos">{"█".repeat(inW)}</span>
          <span class="neg">{"█".repeat(width - inW)}</span>
          <span class="dim"> in / out</span>
        </div>
      )}
    </Pane>
  );
}

export function Home() {
  const [showArchived, setShowArchived] = useState(false);
  const live = liveGroups();
  const archived = Object.values(groups.value).filter((g) => g.archived_at !== null);
  const t = totals.value;
  const hint = installHint.value;
  return (
    <div class="screen home">
      {wide.value ? (
        // The sidebar already has the logo, the status and the account key.
        <Top title="home" right={me.value?.is_admin && <Btn href="/admin">admin</Btn>} />
      ) : (
        <Top
          title={APP_NAME}
          logo
          right={
            <>
              <Status />
              {me.value?.is_admin && <Btn href="/admin">admin</Btn>}
              <Btn href="/me" label="profile and upi">
                me
              </Btn>
            </>
          }
        />
      )}
      <main class="scroll" ref={scrollRef}>
        {Object.entries(t).map(([cur, v]) => (
          <Overall key={cur} cur={cur} total={v} many={Object.keys(t).length > 1} />
        ))}
        {live.length > 0 && <Rule label="your groups" />}
        <div class="grps">
          {live.map((g) => (
            <GroupRow key={g.id} gid={g.id} />
          ))}
        </div>
        {live.length === 0 &&
          (everSynced.value ? (
            <Empty art={"  ┌─────────┐\n  │ ₹  0.00 │\n  └─────────┘"}>
              no groups yet.{"\n"}start one, or join with a code.
            </Empty>
          ) : (
            <p class="dim">fetching your groups…</p>
          ))}
        {archived.length > 0 && (
          <>
            <button type="button" class="pick" aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
              {showArchived ? "▾" : "▸"} archived ({archived.length})
            </button>
            {showArchived && (
              <div class="grps">
                {archived.map((g) => (
                  <GroupRow key={g.id} gid={g.id} />
                ))}
              </div>
            )}
          </>
        )}
        {hint && (
          <p class="dim">
            {hint === "android" && canPrompt() ? (
              <Btn primary onClick={() => void promptInstall()}>
                install app
              </Btn>
            ) : (
              <Btn onClick={openInstall}>install app</Btn>
            )}{" "}
            {hint === "ios" ? `add ${APP_NAME} to your home screen` : "for offline use"}
          </p>
        )}
      </main>
      {/* On wider screens the sidebar has these. */}
      {!wide.value && (
        <nav class="bar-bottom" aria-label="actions">
          <HomeActions />
        </nav>
      )}
    </div>
  );
}

/** "join" and "+ new group": the home screen's bar on a phone, the sidebar's foot on wider screens. */
export function HomeActions() {
  return (
    <>
      <Btn quiet href="/join">
        join
      </Btn>
      <Btn
        primary
        class="end"
        onClick={() => {
          holdKeyboard();
          navigate("/new");
        }}
      >
        + new group
      </Btn>
    </>
  );
}

export function NewGroupSheet() {
  const [name, setName] = useState("");
  const [cur, setCur] = useState("INR");
  const [more, setMore] = useState(false);
  const [err, setErr] = useState("");
  const save = (e?: Event) => {
    e?.preventDefault();
    const n = rules.groupName(name);
    if (!n.ok) return setErr(`name: ${n.error}`);
    const id = createGroup(n.value, cur);
    navigate(`/g/${id}`, { replace: true });
  };
  return (
    <Sheet
      title="new group"
      parent="/"
      foot={
        <Btn primary onClick={save}>
          create
        </Btn>
      }
    >
      <form onSubmit={save}>
        <label class="f" for="gname">
          name
        </label>
        <Field id="gname" value={name} maxLength={60} placeholder="goa trip" enterKeyHint="done" autoFocus onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <label class="f" id="cur-l">
          currency
        </label>
        <div class="chips" role="radiogroup" aria-labelledby="cur-l">
          {[...new Set<string>([...POPULAR_CURRENCIES, cur])].map((code) => (
            <button type="button" key={code} role="radio" aria-checked={cur === code} class={`pick${cur === code ? " on" : ""}`} onClick={() => setCur(code)}>
              {currencySymbol(code).trim() === code ? code.toLowerCase() : `${currencySymbol(code).trim()} ${code.toLowerCase()}`}
            </button>
          ))}
          <button type="button" class="pick" aria-expanded={more} onClick={() => setMore(!more)}>
            {more ? "fewer" : "other…"}
          </button>
        </div>
        {more && (
          <CurrencyPicker
            id="gcur-q"
            value={cur}
            recent={[]}
            onPick={(c) => {
              setCur(c);
              setMore(false);
            }}
          />
        )}
        <div class="err" role="alert">
          {err}
        </div>
      </form>
    </Sheet>
  );
}
