import { Fragment } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { formatMoney } from "../../../shared/money";
import { formsOpen, type GroupView, type LocalExpense, memberName, net } from "../store/state";
import { older } from "../store/window";
import { Band, Btn, Empty, Money, Pane, Rule, Status, ThemeBtn, Top } from "./components";
import { dayLabel, fitCh } from "./format";
import { holdKeyboard } from "./keyboard";
import { desk, wide } from "./layout";
import { groupHue, names } from "./look";
import { GroupPending, useGroup } from "./loading";
import { link, navigate, route, scrollRef } from "./router";
import { Balances, Suggested } from "./Settle";

type Item = { k: "day"; key: string; label: string } | { k: "e"; key: string; e: LocalExpense };

// Keep in step with --day and --row in styles.css: the virtual ledger places rows by these.
const DAY_H = 36;
const ROW_H = 60;
/** Desktop: one line per entry, in columns. */
const ROW_H_DESK = 44;
const VIRTUAL_OVER = 100;

function items(entries: LocalExpense[]): Item[] {
  const out: Item[] = [];
  let day = "";
  for (const e of entries) {
    if (e.spent_on !== day) {
      day = e.spent_on;
      out.push({ k: "day", key: `d${day}`, label: dayLabel(day) });
    }
    out.push({ k: "e", key: e.id, e });
  }
  return out;
}

function payerText(v: GroupView, e: LocalExpense): string {
  const payers = e.shares.filter((s) => s.paid > 0);
  const converted = formatMoney(e.amount, v.group.currency);
  // Paid in another currency: what was paid, then what it counts as here.
  const amount = e.orig_currency && e.orig_amount ? `${formatMoney(e.orig_amount, e.orig_currency)} (${converted})` : converted;
  if (payers.length === 1) return `${memberName(v, payers[0]!.member_id)} paid ${amount}`;
  return `${payers.length} people paid ${amount}`;
}

/** The desktop ledger's "paid by" and "total" columns: payerText, split in two. */
export function payerName(v: GroupView, e: LocalExpense): string {
  const payers = e.shares.filter((s) => s.paid > 0);
  return payers.length === 1 ? memberName(v, payers[0]!.member_id) : `${payers.length} people`;
}

/** One amount, or what was paid and what it counts as here. */
function totalParts(v: GroupView, e: LocalExpense): string[] {
  if (e.kind === "settlement") return ["settlement"];
  const converted = formatMoney(e.amount, v.group.currency);
  return e.orig_currency && e.orig_amount ? [formatMoney(e.orig_amount, e.orig_currency), `(${converted})`] : [converted];
}

/** What an entry means for you: a payment's amount, or what you lent or owe. Null if you're not in it. */
function effectOf(v: GroupView, e: LocalExpense): number | null {
  const mine = e.shares.find((s) => s.member_id === v.group.my_member_id);
  return mine ? mine.paid - mine.owed : null;
}

function Entry({ v, e }: { v: GroupView; e: LocalExpense }) {
  const cur = v.group.currency;
  const effect = effectOf(v, e);
  const cls = ["entry", e.orig_currency && "two", e.pending && "pending", e.conflict && "conflict"].filter(Boolean).join(" ");
  const settle = e.kind === "settlement";
  const from = settle ? e.shares.find((s) => s.paid > 0)?.member_id : undefined;
  const to = settle ? e.shares.find((s) => s.owed > 0)?.member_id : undefined;
  const title = settle ? `${memberName(v, from ?? "")} → ${memberName(v, to ?? "")}` : e.description;
  const cols = desk.value;
  return (
    <a class={cls} href={`/g/${v.group.id}/e/${e.id}`} onClick={link}>
      <span class="tag">[{settle ? "paid" : e.category}]</span>
      <span class="ell t">{title}</span>
      <span class="lbl">{settle ? "" : effect === null ? "not involved" : effect === 0 ? "even" : effect > 0 ? "you lent" : "you owe"}</span>
      <span class="who ell">{settle ? `settlement, ${formatMoney(e.amount, cur)}` : payerText(v, e)}</span>
      {cols && <span class="pay ell">{payerName(v, e)}</span>}
      {cols && (
        <span class="tot num">
          {totalParts(v, e).map((t, i) => (
            <Fragment key={i}>
              {i > 0 && " "}
              <span>{t}</span>
            </Fragment>
          ))}
        </span>
      )}
      {settle ? (
        <Money v={e.amount} cur={cur} class="mine" />
      ) : effect === null || effect === 0 ? (
        <span class="mine" />
      ) : (
        <Money v={effect} cur={cur} sign class="mine" />
      )}
      {e.pending && <span class="sr">not synced yet</span>}
      {e.conflict && <span class="sr">conflict, needs a decision</span>}
    </a>
  );
}

function DayRule({ label }: { label: string }) {
  return <Rule label={label} class="day" />;
}

/** Renders every row, or only the visible window once there are more than 100. */
function Ledger({ v, scroller }: { v: GroupView; scroller: HTMLElement | null }) {
  const list = useMemo(() => items(v.entries), [v.entries]);
  const cols = desk.value;
  const offsets = useMemo(() => {
    const row = cols ? ROW_H_DESK : ROW_H;
    const o: number[] = [];
    let y = 0;
    for (const it of list) {
      o.push(y);
      y += it.k === "day" ? DAY_H : row;
    }
    o.push(y);
    return o;
  }, [list, cols]);
  const ref = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState<[number, number]>([0, 40]);
  const virtual = list.length > VIRTUAL_OVER;

  useEffect(() => {
    if (!virtual || !scroller) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const top = ref.current?.offsetTop ?? 0;
      const y0 = scroller.scrollTop - top - 400;
      const y1 = scroller.scrollTop - top + scroller.clientHeight + 400;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid + 1]! < y0) lo = mid + 1;
        else hi = mid;
      }
      let end = lo;
      while (end < list.length && offsets[end]! < y1) end++;
      setWin((w) => (w[0] === lo && w[1] === end ? w : [lo, end]));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [virtual, scroller, list, offsets]);

  // What the desktop columns have to hold, from every loaded entry, not just the rows on screen.
  const fit = useMemo(() => {
    if (!cols) return undefined;
    const parts = v.entries.map((e) => totalParts(v, e));
    return {
      "--pay": fitCh(v.entries.map((e) => payerName(v, e)), 15, 24),
      "--tot": fitCh(parts.map((p) => p.join(" ")), 13),
      "--tot-part": fitCh(parts.flat(), 13),
      "--mine": fitCh(v.entries.map((e) => formatMoney(e.kind === "settlement" ? e.amount : (effectOf(v, e) ?? 0), v.group.currency, { sign: "always" }))),
    };
  }, [cols, v]);

  const head = cols && (
    <div class="ledger-head" style={fit} aria-hidden="true">
      <span />
      <span>description</span>
      <span>paid by</span>
      <span>total</span>
      <span>you</span>
    </div>
  );
  if (!virtual) {
    return (
      <div class="ledger" style={fit}>
        {head}
        {list.map((it) => (it.k === "day" ? <DayRule key={it.key} label={it.label} /> : <Entry key={it.key} v={v} e={it.e} />))}
      </div>
    );
  }
  const [a, b] = win;
  return (
    <>
      {head}
      <div class="ledger virtual" ref={ref} style={{ ...fit, height: `${offsets[list.length]}px` }} role="list" aria-label="expenses">
        {list.slice(a, b).map((it, i) => (
          <div key={it.key} style={{ transform: `translateY(${offsets[a + i]}px)` }} role="listitem">
            {it.k === "day" ? <DayRule label={it.label} /> : <Entry v={v} e={it.e} />}
          </div>
        ))}
      </div>
    </>
  );
}

/** Below the loaded entries: fetches older ones before the end is reached. */
function Older({ gid, scroller, n }: { gid: string; scroller: HTMLElement | null; n: number }) {
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const online = net.value !== "offline";
  useEffect(() => setState("idle"), [online]);
  useEffect(() => {
    if (!scroller || state !== "idle") return;
    let live = true;
    const look = () => {
      // Screens under the one showing keep their size but aren't being read.
      if (scroller.closest("[inert]") || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1500) return;
      scroller.removeEventListener("scroll", look);
      setState("loading");
      void older(gid).then((r) => setState(r === "ok" ? "idle" : "failed"));
    };
    scroller.addEventListener("scroll", look, { passive: true });
    // After this render's rows are in place.
    const raf = requestAnimationFrame(() => live && look());
    return () => {
      live = false;
      cancelAnimationFrame(raf);
      scroller.removeEventListener("scroll", look);
    };
  }, [gid, scroller, state, n]);
  if (state !== "failed") return <p class="dim older">loading older entries…</p>;
  return (
    <p class="dim older">
      {navigator.onLine ? "couldn't load older entries. " : "older entries need a connection. "}
      <Btn onClick={() => setState("idle")}>try again</Btn>
    </p>
  );
}

/**
 * Desktop: the third column of a group, balances and the suggested payments. A suggestion opens
 * its payment sheet over this screen. (Who's in the group and the invite stay in the band.)
 */
function Aside({ v, sel }: { v: GroupView; sel?: { from: string; to: string } }) {
  return (
    <aside class="aside" aria-label="balances">
      <div class="aside-top">
        <ThemeBtn />
      </div>
      <Pane title="balances">
        <Balances v={v} />
      </Pane>
      <Suggested v={v} fromGroup sel={sel} />
    </aside>
  );
}

/** The payment whose sheet is open over this group, if any. */
function payOpen(gid: string) {
  const r = route.value;
  return r.s === "group" && r.gid === gid && r.sheet?.k === "pay" ? { from: r.sheet.from, to: r.sheet.to } : undefined;
}

/** Tablet and up, with a keyboard: n adds an expense, s opens settle up. Only on the screen showing. */
function useGroupKeys(gid: string) {
  const on = wide.value;
  useEffect(() => {
    if (!on) return;
    const k = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || formsOpen.value) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      const r = route.value;
      if (r.s !== "group" || r.gid !== gid || r.sheet) return;
      if (e.key === "n") navigate(`/g/${gid}/add`);
      else if (e.key === "s") navigate(`/g/${gid}/settle`);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [gid, on]);
}

/** "asha and bo owe you", "you owe asha", "you're settled up". */
function stance(v: GroupView): string {
  const me = v.group.my_member_id;
  if (v.mine === 0) return "you're settled up";
  if (v.mine > 0) {
    const from = v.payments.filter((p) => p.to === me).map((p) => memberName(v, p.from));
    return from.length ? `${names(from)} ${from.length === 1 ? "owes" : "owe"} you` : "you're owed";
  }
  const to = v.payments.filter((p) => p.from === me).map((p) => memberName(v, p.to));
  return to.length ? `you owe ${names(to)}` : "you owe";
}

export function GroupScreen({ gid }: { gid: string }) {
  const { v, state } = useGroup(gid);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // Stable, so it only runs on mount and unmount (an inline ref would run on every render).
  const onScroller = useCallback((el: HTMLElement | null) => {
    scrollRef(el);
    setScroller(el);
  }, []);
  useGroupKeys(gid);
  if (!v) return <GroupPending state={state} />;
  const settled = v.mine === 0;
  return (
    <div class={desk.value ? "screen with-aside" : "screen"}>
      <main class="scroll banded" ref={onScroller}>
        <Band
          hue={groupHue(gid)}
          path="~/groups/"
          title={v.group.name}
          backTo="/"
          right={
            <>
              <Status />
              <Btn href={`/g/${gid}/info`} label="people, invite and group settings">
                people + invite
              </Btn>
            </>
          }
        >
          <div class="tags-ppl" aria-label="people">
            {v.active.map((m) => (
              <span key={m.id}>{memberName(v, m.id)}</span>
            ))}
          </div>
          <div class="hero stance">
            <span class="say">{stance(v)}</span>
            {settled ? <span class="v dim">all square</span> : <Money v={v.mine} cur={v.group.currency} sign class="v" />}
            {!settled && (
              <Btn href={`/g/${gid}/settle`} class="go">
                settle up
              </Btn>
            )}
          </div>
        </Band>
        {v.group.archived_at !== null && <p class="dim">archived. still editable; unarchive it under people + invite.</p>}
        {v.entries.length === 0 && !v.more ? (
          <Empty art={"   .--------.\n   | ------ |\n   | ------ |\n   '--------'"}>
            nothing here yet.{"\n"}add the first expense.
          </Empty>
        ) : (
          <Ledger v={v} scroller={scroller} />
        )}
        {v.more && <Older gid={gid} scroller={scroller} n={v.entries.length} />}
      </main>
      <nav class="bar-bottom" aria-label="actions">
        <Btn
          primary
          class="end"
          onClick={() => {
            holdKeyboard("decimal");
            navigate(`/g/${gid}/add`);
          }}
        >
          + add expense
          {wide.value && (
            <kbd class="hint" aria-hidden="true">
              n
            </kbd>
          )}
        </Btn>
      </nav>
      {desk.value && <Aside v={v} sel={payOpen(gid)} />}
    </div>
  );
}

export function Missing() {
  return (
    <div class="screen">
      <Top title="not found" backTo="/" />
      <main class="scroll">
        <Empty art={"  ┌───┐\n  │ ? │\n  └───┘"}>
          nothing here. it may have been{"\n"}removed, or not synced yet.
        </Empty>
        <Btn href="/">home</Btn>
      </main>
    </div>
  );
}
