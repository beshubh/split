import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { formatMoney } from "../../../shared/money";
import { groupView, type GroupView, type LocalExpense, memberName } from "../store/state";
import { Btn, Empty, Money, Rule, Status, Top } from "./components";
import { dayLabel } from "./format";
import { holdKeyboard } from "./keyboard";
import { GroupPending, useGroup } from "./loading";
import { link, navigate, scrollRef } from "./router";

type Item = { k: "day"; key: string; label: string } | { k: "e"; key: string; e: LocalExpense };

const DAY_H = 36;
const ROW_H = 60;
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
  if (payers.length === 1) return `${memberName(v, payers[0]!.member_id)} paid`;
  return `${payers.length} people paid`;
}

function Entry({ v, e }: { v: GroupView; e: LocalExpense }) {
  const cur = v.group.currency;
  const mine = e.shares.find((s) => s.member_id === v.group.my_member_id);
  const effect = mine ? mine.paid - mine.owed : null;
  const cls = ["entry", e.pending && "pending", e.conflict && "conflict"].filter(Boolean).join(" ");
  const settle = e.kind === "settlement";
  const from = settle ? e.shares.find((s) => s.paid > 0)?.member_id : undefined;
  const to = settle ? e.shares.find((s) => s.owed > 0)?.member_id : undefined;
  const title = settle ? `${memberName(v, from ?? "")} → ${memberName(v, to ?? "")}` : e.description;
  return (
    <a class={cls} href={`/g/${v.group.id}/e/${e.id}`} onClick={link}>
      <span class="tag">{settle ? "paid" : e.category}</span>
      <span class="ell">{title}</span>
      <Money v={e.amount} cur={cur} />
      <span class="who ell">{settle ? "settlement" : payerText(v, e)}</span>
      {effect === null || effect === 0 ? (
        <span class="mine dim">{effect === 0 ? "even" : "not involved"}</span>
      ) : (
        <span class="mine">
          <span class="dim">you </span>
          <span class={`num ${effect > 0 ? "pos" : "neg"}`}>{formatMoney(effect, cur, { sign: "always", symbol: false })}</span>
        </span>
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
  const offsets = useMemo(() => {
    const o: number[] = [];
    let y = 0;
    for (const it of list) {
      o.push(y);
      y += it.k === "day" ? DAY_H : ROW_H;
    }
    o.push(y);
    return o;
  }, [list]);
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

  if (!virtual) {
    return (
      <div class="ledger">
        {list.map((it) => (it.k === "day" ? <DayRule key={it.key} label={it.label} /> : <Entry key={it.key} v={v} e={it.e} />))}
      </div>
    );
  }
  const [a, b] = win;
  return (
    <div class="ledger virtual" ref={ref} style={{ height: `${offsets[list.length]}px` }} role="list" aria-label="expenses">
      {list.slice(a, b).map((it, i) => (
        <div key={it.key} style={{ transform: `translateY(${offsets[a + i]}px)` }} role="listitem">
          {it.k === "day" ? <DayRule label={it.label} /> : <Entry v={v} e={it.e} />}
        </div>
      ))}
    </div>
  );
}

export function GroupScreen({ gid }: { gid: string }) {
  const { v, state } = useGroup(gid);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // Stable, so it only runs on mount and unmount (an inline ref would run on every render).
  const onScroller = useCallback((el: HTMLElement | null) => {
    scrollRef(el);
    setScroller(el);
  }, []);
  if (!v) return <GroupPending state={state} />;
  const cur = v.group.currency;
  const settled = v.mine === 0;
  return (
    <div class="screen">
      <Top
        title={v.group.name}
        backTo="/"
        right={
          <>
            <Status />
            <Btn href={`/g/${gid}/info`} label="invite and group settings">
              inv
            </Btn>
          </>
        }
      />
      <main class="scroll" ref={onScroller}>
        <div class="hero">
          <span>{settled ? "you are settled up" : v.mine > 0 ? "you are owed" : "you owe"}</span>
          {!settled && <Money v={Math.abs(v.mine)} cur={cur} class={v.mine > 0 ? "pos" : "neg"} />}
        </div>
        {v.group.archived_at !== null && <p class="dim">archived. still editable; unarchive in [inv].</p>}
        <div style={{ margin: "0 -8px" }}>
          <Btn href={`/g/${gid}/settle`}>settle up</Btn>
        </div>
        {v.entries.length === 0 ? (
          <Empty art={"   .--------.\n   | ------ |\n   | ------ |\n   '--------'"}>
            nothing here yet.{"\n"}add the first expense.
          </Empty>
        ) : (
          <Ledger v={v} scroller={scroller} />
        )}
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
          + add
        </Btn>
      </nav>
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
