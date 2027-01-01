import { Fragment } from "preact";
import { useRef, useState } from "preact/hooks";
import { APP_NAME, POPULAR_CURRENCIES } from "../../../shared/constants";
import { currencySymbol } from "../../../shared/currencies";
import { CurrencyPicker } from "./CurrencyPicker";
import * as rules from "../../../shared/rules";
import { pendingAdminCount } from "../store/access";
import { createGroup, today } from "../store/actions";
import { formatMoney } from "../../../shared/money";
import { byLedgerOrder, everSynced, expenses, groups, type GroupView, groupView, type LocalExpense, me, memberName, totals } from "../store/state";
import { Btn, Count, Empty, Field, Money, Pane, Rule, Sheet, Status, ThemeBtn, Top } from "./components";
import { dayLabel, fitCh } from "./format";
import { payerName } from "./Group";
import { groupHue, monogram, names } from "./look";
import { canPrompt, installHint, openInstall, promptInstall } from "./install";
import { holdKeyboard } from "./keyboard";
import { FriendList } from "./Friends";
import { desk, wide } from "./layout";
import { link, navigate, route, scrollRef } from "./router";

/** When an entry here last changed: as the server said, or later if we've changed one since. */
const lastTouched = (gid: string, fallback: number) => {
  let t = groups.value[gid]?.touched_at ?? fallback;
  for (const e of expenses.value[gid] ?? []) if (e.updated_at > t) t = e.updated_at;
  return t;
};

/** Groups that aren't archived, the most recently touched first. */
export function liveGroups() {
  return Object.values(groups.value)
    .filter((g) => g.archived_at === null)
    .sort((a, b) => lastTouched(b.id, b.created_at) - lastTouched(a.id, a.created_at));
}

export function GroupRow({ gid }: { gid: string }) {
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
      class={`row grp${settled ? " done" : ""}`}
      href={`/g/${gid}`}
      onClick={link}
      style={{ "--g": groupHue(gid) }}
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
  const open: string[] = [];
  for (const g of Object.values(groups.value)) {
    if (g.archived_at !== null || g.currency !== cur) continue;
    const v = groupView(g.id).value;
    if (!v || v.mine === 0) continue;
    open.push(g.name);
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
      {open.length === 1 && <div class="s">in {open[0]}</div>}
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

type Debt = { v: GroupView; from: string; to: string; amount: number };

/** Payments that would settle you, across your groups: the largest first, the main currency first. */
function debts(live: { id: string }[]): { owe: Debt[]; owed: Debt[] } {
  const owe: Debt[] = [];
  const owed: Debt[] = [];
  for (const g of live) {
    const v = groupView(g.id).value;
    if (!v) continue;
    const mine = v.group.my_member_id;
    for (const p of v.payments) {
      if (p.from === mine) owe.push({ v, ...p });
      else if (p.to === mine) owed.push({ v, ...p });
    }
  }
  const curs = Object.keys(totals.value);
  const order = (a: Debt, b: Debt) => curs.indexOf(a.v.group.currency) - curs.indexOf(b.v.group.currency) || b.amount - a.amount;
  return { owe: owe.sort(order), owed: owed.sort(order) };
}

/** People you owe, or who owe you. Each opens its payment over the group. */
function DebtPane({ title, list, sign }: { title: string; list: Debt[]; sign: 1 | -1 }) {
  if (list.length === 0) return null;
  return (
    <Pane title={title}>
      {list.map(({ v, from, to, amount }) => (
        <a class="debt" key={`${v.group.id}-${from}-${to}`} href={`/g/${v.group.id}/pay/${from}/${to}`} onClick={link}>
          <span class="who">
            <span class="nm ell">{memberName(v, sign < 0 ? to : from)}</span>
            <span class="sub ell">{v.group.name}</span>
          </span>
          <Money v={sign * amount} cur={v.group.currency} sign />
        </a>
      ))}
    </Pane>
  );
}

const RECENT = 30;

/** The latest entries from every group, in the ledger's look: what it was, where, and what it means for you. */
function Recent({ live }: { live: { id: string }[] }) {
  const list = live
    .flatMap((g) => {
      const v = groupView(g.id).value;
      return v ? v.entries.slice(0, RECENT).map((e) => ({ v, e })) : [];
    })
    .sort((a, b) => byLedgerOrder(a.e, b.e))
    .slice(0, RECENT);
  if (list.length === 0) return <p class="dim">nothing added yet. open a group and add the first expense.</p>;
  const now = today();
  const fit = {
    "--pay": fitCh(list.map(({ v, e }) => payerName(v, e)), 15, 24),
    "--tot": fitCh(list.map(({ v, e }) => formatMoney(e.amount, v.group.currency)), 13),
    "--mine": fitCh(list.map(({ v, e }) => formatMoney(effectOf(v, e), v.group.currency, { sign: "always" }))),
  };
  return (
    <div class="ledger" style={fit}>
      <div class="ledger-head" aria-hidden="true">
        <span />
        <span>recent</span>
        <span>group</span>
        <span class="pay">paid by</span>
        <span class="tot">total</span>
        <span>you</span>
      </div>
      {list.map(({ v, e }, i) => (
        <Fragment key={e.id}>
          {e.spent_on !== list[i - 1]?.e.spent_on && <Rule class="day" label={e.spent_on === now ? "today" : dayLabel(e.spent_on)} />}
          <RecentEntry v={v} e={e} />
        </Fragment>
      ))}
    </div>
  );
}

/** What an entry means for you. A payment settles what was owed; it isn't a gain or a loss. */
function effectOf(v: GroupView, e: LocalExpense): number {
  const share = e.shares.find((s) => s.member_id === v.group.my_member_id);
  return e.kind === "settlement" || !share ? 0 : share.paid - share.owed;
}

function RecentEntry({ v, e }: { v: GroupView; e: LocalExpense }) {
  const payer = payerName(v, e);
  const payment = e.kind === "settlement";
  const effect = effectOf(v, e);
  const payee = memberName(v, e.shares.find((s) => s.owed > 0)?.member_id ?? "");
  return (
    <a class={`entry${e.pending ? " pending" : ""}${e.conflict ? " conflict" : ""}`} href={`/g/${v.group.id}/e/${e.id}`} onClick={link}>
      <span class="tag">[{payment ? "paid" : e.category}]</span>
      <span class="ell t">{payment ? `${payer} paid ${payee}` : e.description}</span>
      <span class="ell where">{v.group.name}</span>
      <span class="ell pay">{payer}</span>
      <Money v={e.amount} cur={v.group.currency} class="tot" />
      {effect === 0 ? (
        <span class="mine dim" aria-hidden="true">
          -
        </span>
      ) : (
        <Money v={effect} cur={v.group.currency} sign class="mine" />
      )}
      {e.pending && <span class="sr">not synced yet</span>}
      {e.conflict && <span class="sr">conflict, needs a decision</span>}
    </a>
  );
}

function NoGroups() {
  return everSynced.value ? (
    <Empty art={"  ┌─────────┐\n  │ ₹  0.00 │\n  └─────────┘"}>
      no groups yet.{"\n"}start one, or join with a code.
    </Empty>
  ) : (
    <p class="dim">fetching your groups…</p>
  );
}

function Totals() {
  const t = Object.entries(totals.value);
  return (
    <>
      {t.map(([cur, v]) => (
        <Overall key={cur} cur={cur} total={v} many={t.length > 1} />
      ))}
    </>
  );
}

/** What follows the main content: archived groups, and installing the app. */
function HomeEnd() {
  const [showArchived, setShowArchived] = useState(false);
  const archived = Object.values(groups.value).filter((g) => g.archived_at !== null);
  const hint = installHint.value;
  return (
    <>
      {archived.length > 0 && (
        <>
          <button type="button" class="pick archived" aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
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
    </>
  );
}

export function Home() {
  return wide.value ? <WideHome /> : <PhoneHome />;
}

/** Phones have no sidebar, so here home is the list of groups, or of friends. */
function PhoneHome() {
  const live = liveGroups();
  const r = route.value;
  // Kept while another screen is on top, so going back finds the same list.
  const tab = useRef<"groups" | "friends">("groups");
  if (r.s === "home") tab.current = "groups";
  else if (r.s === "friends" && !r.id) tab.current = "friends";
  const friends = tab.current === "friends" && live.length > 0;
  return (
    <div class="screen home">
      <Top
        title={APP_NAME}
        logo
        right={
          <>
            <Status />
            {me.value?.is_admin && (
              <Btn href="/admin">
                admin
                <Count n={pendingAdminCount()} what="waiting for approval" />
              </Btn>
            )}
            <Btn href="/me" label="profile and upi">
              me
            </Btn>
          </>
        }
      />
      <main class="scroll" ref={scrollRef}>
        <Totals />
        {live.length > 0 && (
          <nav class="tabs" aria-label="list">
            {(["groups", "friends"] as const).map((t) => (
              <button
                type="button"
                key={t}
                class={`pick${tab.current === t ? " on" : ""}`}
                aria-current={tab.current === t ? "page" : undefined}
                onClick={() => navigate(t === "groups" ? "/" : "/friends", { replace: true, instant: true })}
              >
                {t}
              </button>
            ))}
          </nav>
        )}
        {friends ? (
          <FriendList />
        ) : (
          <div class="grps">
            {live.map((g) => (
              <GroupRow key={g.id} gid={g.id} />
            ))}
          </div>
        )}
        {live.length === 0 && <NoGroups />}
        {!friends && <HomeEnd />}
      </main>
      <nav class="bar-bottom" aria-label="actions">
        <HomeActions />
      </nav>
    </div>
  );
}

/**
 * Tablet and up: the sidebar lists the groups, so home shows what's going on across them: where
 * you stand, who to settle with (a third column on a desktop), and the latest entries.
 */
function WideHome() {
  const live = liveGroups();
  const { owe, owed } = debts(live);
  const settled = owe.length + owed.length === 0;
  const aside = desk.value && live.length > 0;
  const people = (
    <>
      <DebtPane title="you owe" list={owe} sign={-1} />
      <DebtPane title="owed to you" list={owed} sign={1} />
    </>
  );
  return (
    <div class={aside ? "screen home with-aside" : "screen home"}>
      <main class="scroll" ref={scrollRef}>
        <Top title="home" />
        {live.length === 0 ? (
          <NoGroups />
        ) : (
          <>
            <div class="tots">
              <Totals />
            </div>
            {!aside && !settled && <div class="tots">{people}</div>}
            <Recent live={live} />
          </>
        )}
        <HomeEnd />
      </main>
      {aside && (
        <aside class="aside" aria-label="settle up">
          <div class="aside-top">
            <ThemeBtn />
          </div>
          {settled ? (
            <Pane title="settle up">
              <p class="dim">nothing to settle.</p>
            </Pane>
          ) : (
            <>
              {people}
              <p class="note">pick one to record a payment.</p>
            </>
          )}
        </aside>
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
