import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Share } from "../../../shared/api";
import { CATEGORIES, type SplitMode } from "../../../shared/constants";
import { convertMinor, convertSplit, crossRate, impliedRate, rateText } from "../../../shared/fx";
import { currencyInfo, formatMoney, moneyToInput, parseMoney } from "../../../shared/money";
import * as rules from "../../../shared/rules";
import { settlementShares, split, toShares } from "../../../shared/splits";
import { addExpense, deleteExpense, editExpense, type ExpenseDraft, findExpense, today } from "../store/actions";
import { fxLatest, ratesFor } from "../store/fx";
import { groupView, type GroupView, memberName } from "../store/state";
import { Btn, Field, Money, Pane, Sheet } from "./components";
import { CurrencyPicker } from "./CurrencyPicker";
import { dayLabel, guessCategory } from "./format";
import { groupHue } from "./look";
import { back } from "./router";

/** [mode, long name for the summary line, short label for the segmented bar]. */
const MODES: [SplitMode, string, string][] = [
  ["equal", "equally", "equally"],
  ["exact", "exact amounts", "exact"],
  ["percent", "percent", "percent"],
  ["shares", "shares", "shares"],
];

interface SplitInputV1 {
  v: 1;
  payer: string;
  mode: SplitMode;
  /** What was typed per member, as text, to refill the form exactly. */
  typed: Record<string, string>;
  included: string[];
}

/** "33.33" -> 3333 basis points, by string work. */
export function parsePercent(s: string): number | null {
  const t = s.trim().replace(/%$/, "");
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(t)) return null;
  const [i = "0", f = ""] = t.split(".");
  return Number(i) * 100 + Number(f.padEnd(2, "0"));
}

/** A typed exchange rate: a plain positive decimal. */
function parseRate(s: string): number | null {
  const t = s.trim().replace(/,/g, "");
  if (!/^\d{1,9}(\.\d{1,12})?$/.test(t)) return null;
  const n = Number(t);
  return n > 0 ? n : null;
}

/** A rate or a converted total the person typed in themselves (from a card statement, say). */
type Override = { kind: "rate" | "total"; text: string } | null;

const DUMMY = { mutation_id: "00000000-0000-7000-8000-000000000000", id: "00000000-0000-7000-8000-000000000000" };

function initialState(v: GroupView, eid: string | null) {
  const me = v.group.my_member_id;
  const active = v.active.map((m) => m.id);
  const e = eid ? findExpense(v.group.id, eid) : undefined;
  const base = {
    amount: "",
    desc: "",
    category: null as string | null,
    payer: me,
    mode: "equal" as SplitMode,
    included: new Set(active),
    typed: {} as Record<string, string>,
    date: today(),
    kind: "expense" as "expense" | "settlement",
    to: "",
    ecur: v.group.currency,
    rate: null as number | null,
    over: null as Override,
    /** "currency|date" whose rate is already settled, so opening an expense doesn't refetch it. */
    fxKey: "",
  };
  if (!e) return { ...base, version: 0, exists: false };
  const cur = v.group.currency;
  const ecur = e.orig_currency ?? cur;
  const foreign = e.orig_currency !== null && e.orig_amount !== null && e.fx_rate !== null;
  // A stored rate that doesn't reproduce the stored total exactly came from a typed-in total.
  const over: Override =
    foreign && convertMinor(e.orig_amount!, ecur, cur, e.fx_rate!) !== e.amount ? { kind: "total", text: moneyToInput(e.amount, cur) } : null;
  const payer = e.shares.find((s) => s.paid > 0)?.member_id ?? me;
  let parsed: Partial<SplitInputV1> = {};
  try {
    parsed = JSON.parse(e.split_input) as Partial<SplitInputV1>;
  } catch {
    // Older or foreign input: fall back to the shares.
  }
  const owedBy = e.shares.filter((s) => s.owed > 0).map((s) => s.member_id);
  return {
    ...base,
    amount: foreign ? moneyToInput(e.orig_amount!, ecur) : moneyToInput(e.amount, cur),
    desc: e.description,
    category: e.category,
    payer: parsed.payer ?? payer,
    mode: parsed.mode ?? e.split_mode,
    included: new Set(parsed.included ?? owedBy),
    typed:
      parsed.typed ??
      (e.split_mode === "exact" && !foreign ? Object.fromEntries(e.shares.filter((s) => s.owed > 0).map((s) => [s.member_id, moneyToInput(s.owed, cur)])) : {}),
    ecur,
    rate: foreign ? e.fx_rate : null,
    over,
    fxKey: foreign ? `${ecur}|${e.spent_on}` : "",
    date: e.spent_on,
    kind: e.kind,
    to: e.shares.find((s) => s.owed > 0)?.member_id ?? "",
    version: e.version,
    exists: true,
  };
}

export function ExpenseSheet({ gid, eid }: { gid: string; eid: string | null }) {
  const v = groupView(gid).value;
  if (!v) return null;
  return <ExpenseForm v={v} eid={eid} />;
}

/** A tappable word in the form's sentence; it opens its part of the form below. */
type Part = "payer" | "split" | "date" | "cur" | "fx";

function Tok(p: { part: Part; open: string | null; setOpen: (v: Part | null) => void; children: preact.ComponentChildren }) {
  const on = p.open === p.part;
  return (
    <button type="button" class={`tok${on ? " on" : ""}`} data-part={p.part} aria-expanded={on} onClick={() => p.setOpen(on ? null : p.part)}>
      {p.children}
    </button>
  );
}

function ExpenseForm({ v, eid }: { v: GroupView; eid: string | null }) {
  const gid = v.group.id;
  const cur = v.group.currency;
  const init = useMemo(() => initialState(v, eid), [gid, eid]);
  const [amount, setAmount] = useState(init.amount);
  const [desc, setDesc] = useState(init.desc);
  const [category, setCategory] = useState<string | null>(init.category);
  const [payer, setPayer] = useState(init.payer);
  const [to, setTo] = useState(init.to);
  const [mode, setMode] = useState<SplitMode>(init.mode);
  const [included, setIncluded] = useState<Set<string>>(init.included);
  const [typed, setTyped] = useState<Record<string, string>>(init.typed);
  const [date, setDate] = useState(init.date);
  /** Which part of the sentence is open below it, if any. */
  const [open, setOpen] = useState<Part | null>(null);
  /** The currency the amount was paid in; the group's unless picked. */
  const [ecur, setEcur] = useState(init.ecur);
  /** 1 ecur = autoRate group currency: looked up for the date, or as stored. */
  const [autoRate, setAutoRate] = useState<number | null>(init.rate);
  /** The rate is the latest, standing in for the day's (offline, or not fetched yet). */
  const [approx, setApprox] = useState(false);
  const [over, setOver] = useState<Override>(init.over);
  const fxKey = useRef(init.fxKey);
  /** Bumped to look the rate up again after dropping a typed one. */
  const [fxTick, setFxTick] = useState(0);
  const [tried, setTried] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const amountEl = useRef<HTMLInputElement | null>(null);
  const settlement = init.kind === "settlement";
  const e = eid ? findExpense(gid, eid) : undefined;
  const foreign = ecur !== cur && !settlement;

  useEffect(() => {
    if (!init.exists) amountEl.current?.focus();
  }, []);

  // The rate for the currency and day: the latest at once (it's on the device), then the day's own.
  useEffect(() => {
    const key = `${ecur}|${date}`;
    if (!foreign || key === fxKey.current) return;
    let live = true;
    const latest = fxLatest.value;
    const now = today();
    if (latest) {
      setAutoRate(crossRate(latest.rates, ecur, cur));
      setApprox(date < now);
    }
    void ratesFor(date, now).then((r) => {
      if (!live || !r) return;
      fxKey.current = key;
      setAutoRate(crossRate(r.rates, ecur, cur));
      setApprox(!r.exact);
    });
    return () => {
      live = false;
    };
  }, [ecur, date, foreign, fxTick]);

  if (eid && !e) {
    return (
      <Sheet title="expense" parent={`/g/${gid}`}>
        <p class="dim">this expense isn't here. it may have been removed.</p>
      </Sheet>
    );
  }

  const shownCategory = category ?? guessCategory(desc) ?? "misc";
  const people = v.members.filter((m) => m.removed_at === null || e?.shares.some((s) => s.member_id === m.id));
  const allowed = new Set(people.map((m) => m.id));

  // Build the draft and its first problem, if any.
  // What was paid, in its own currency; and in the group's, which is what balances count.
  const origMinor = parseMoney(amount, foreign ? ecur : cur);
  const typedRate = over?.kind === "rate" ? parseRate(over.text) : null;
  const rate = over?.kind === "rate" ? typedRate : autoRate;
  const groupMinor = !origMinor
    ? null
    : !foreign
      ? origMinor
      : over?.kind === "total"
        ? parseMoney(over.text, cur)
        : rate
          ? convertMinor(origMinor, ecur, cur, rate)
          : null;
  const usedRate = foreign && origMinor && groupMinor ? (over?.kind === "total" ? impliedRate(origMinor, ecur, groupMinor, cur) : rate) : null;
  const fxFields = foreign && origMinor && usedRate ? { orig_currency: ecur, orig_amount: origMinor, fx_rate: usedRate } : { orig_currency: null, orig_amount: null, fx_rate: null };

  const built = (() => {
    if (origMinor === null || origMinor === 0) return { err: "enter an amount" } as const;
    if (foreign && !groupMinor) return { err: over ? `can't read that ${over.kind}` : `no exchange rate for ${ecur} yet: tap edit to enter one` } as const;
    const minor = groupMinor!;
    if (settlement) {
      if (!to || to === payer) return { err: "pick who was paid" } as const;
      const d: ExpenseDraft = { kind: "settlement", description: desc.trim(), category: "misc", amount: minor, spent_on: date, split_mode: "exact", split_input: "{}", shares: settlementShares(payer, to, minor) };
      const r = rules.expenseWrite({ ...d, ...DUMMY }, allowed, { needBase: false });
      return r.ok ? ({ d } as const) : ({ err: r.error } as const);
    }
    let input: Record<string, number> = {};
    if (mode === "equal") input = Object.fromEntries([...included].filter((id) => allowed.has(id)).map((id) => [id, 1]));
    else {
      for (const id of included) {
        if (!allowed.has(id)) continue;
        const t = (typed[id] ?? "").trim();
        if (!t) continue;
        const n = mode === "exact" ? parseMoney(t, foreign ? ecur : cur) : mode === "percent" ? parsePercent(t) : /^\d{1,4}$/.test(t) ? Number(t) : null;
        if (n === null) return { err: `can't read "${t}" for ${memberName(v, id)}` } as const;
        input[id] = n;
      }
    }
    // Exact amounts are typed in the paid currency: they must add up to what was paid, then carry over in proportion.
    const r = split(foreign && mode === "exact" ? origMinor : minor, mode, input);
    if (!r.ok) return { err: r.error } as const;
    const owed = foreign && mode === "exact" ? convertSplit(minor, r.owed) : r.owed;
    const splitInput: SplitInputV1 = { v: 1, payer, mode, typed: mode === "equal" ? {} : typed, included: [...included] };
    const shares: Share[] = toShares({ [payer]: minor }, owed);
    const d: ExpenseDraft = {
      kind: "expense",
      description: desc.trim() || shownCategory,
      category: shownCategory,
      amount: minor,
      spent_on: date,
      split_mode: mode,
      split_input: JSON.stringify(splitInput),
      shares,
      ...fxFields,
    };
    const ok = rules.expenseWrite({ ...d, ...DUMMY }, allowed, { needBase: false, currency: cur });
    return ok.ok ? ({ d } as const) : ({ err: ok.error } as const);
  })();

  const save = (ev?: Event) => {
    ev?.preventDefault();
    setTried(true);
    if (!built.d) return;
    if (eid) editExpense(gid, eid, built.d, init.version || undefined);
    else addExpense(gid, built.d);
    back(`/g/${gid}`);
  };

  const remove = () => {
    if (!eid) return;
    if (!confirmDelete) return setConfirmDelete(true);
    deleteExpense(gid, eid, init.version || undefined);
    back(`/g/${gid}`);
  };

  const toggle = (id: string) => {
    const s = new Set(included);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    setIncluded(s);
  };

  const preview = built.d ? built.d.shares : [];
  const title = settlement ? (eid ? "payment" : "record payment") : eid ? "edit expense" : "add expense";
  const modeLabel = MODES.find(([m]) => m === mode)![1];

  return (
    <Sheet
      title={title}
      parent={`/g/${gid}`}
      group={{ name: v.group.name, hue: groupHue(gid) }}
      foot={
        <>
          {eid && !e?.deleted_at && (
            <Btn danger armed={confirmDelete} onClick={remove}>
              {confirmDelete ? "really delete?" : "delete"}
            </Btn>
          )}
          <span class="grow" />
          {!e?.deleted_at && (
            <Btn primary class="wide" onClick={save} type="submit">
              {built.d ? `save ${formatMoney(built.d.amount, cur)}` : "save"}
            </Btn>
          )}
        </>
      }
    >
      <form onSubmit={save} id="expense-form">
        {e?.conflict && (
          <p class="neg">
            this one has a conflict. <Btn href="/conflicts">resolve</Btn>
          </p>
        )}
        {e?.deleted_at && <p class="neg">this was deleted. it no longer counts toward balances.</p>}
        <label class="sr" for="amt">
          amount
        </label>
        <div class="amt-hero">
          <Field
            id="amt"
            big
            fit
            pre={currencyInfo(settlement ? cur : ecur).symbol.trim()}
            onPre={settlement ? undefined : () => setOpen(open === "cur" ? null : "cur")}
            preLabel={`paid in ${ecur}: change currency`}
          inputMode="decimal"
          enterKeyHint="next"
          placeholder="0"
          value={amount}
          inputRef={(el) => (amountEl.current = el)}
          onInput={(ev) => setAmount((ev.target as HTMLInputElement).value)}
          aria-invalid={tried && origMinor === null}
          />
        </div>
        {open === "cur" && (
          <Pane title="paid in">
            <CurrencyPicker
              value={ecur}
              recent={[cur, ...v.entries.map((x) => x.orig_currency).filter((c): c is string => !!c)]}
              onPick={(c) => {
                if (c !== ecur) setOver(null);
                setEcur(c);
                setOpen(null);
              }}
            />
          </Pane>
        )}
        {foreign && (
          <p class="fx-line">
            = <b>{groupMinor ? formatMoney(groupMinor, cur) : "?"}</b>
            {usedRate && (
              <>
                {" "}
                · 1 {ecur} = {currencyInfo(cur).symbol.trim()}
                {rateText(usedRate)}
                {approx && !over ? " (latest)" : ""}
              </>
            )}{" "}
            ·{" "}
            <Tok part="fx" open={open} setOpen={setOpen}>
              edit
            </Tok>
          </p>
        )}
        {foreign && open === "fx" && (
          <Pane title="rate">
            <label class="f" for="fx-rate">
              1 {ecur} =
            </label>
            <Field
              id="fx-rate"
              inputMode="decimal"
              pre={currencyInfo(cur).symbol.trim()}
              value={over?.kind === "rate" ? over.text : usedRate ? String(usedRate) : ""}
              onInput={(ev) => setOver({ kind: "rate", text: (ev.target as HTMLInputElement).value })}
            />
            <label class="f" for="fx-total">
              or the total in {cur}, from your card statement
            </label>
            <Field
              id="fx-total"
              inputMode="decimal"
              pre={currencyInfo(cur).symbol.trim()}
              value={over?.kind === "total" ? over.text : groupMinor ? moneyToInput(groupMinor, cur) : ""}
              onInput={(ev) => setOver({ kind: "total", text: (ev.target as HTMLInputElement).value })}
            />
            {over && (
              <Btn
                quiet
                onClick={() => {
                  setOver(null);
                  fxKey.current = "";
                  setFxTick(fxTick + 1);
                }}
              >
                use the day's rate
              </Btn>
            )}
          </Pane>
        )}
        {settlement ? (
          <>
            <label class="f" id="from-l">
              paid by
            </label>
            <div class="chips" role="radiogroup" aria-labelledby="from-l">
              {people.map((m) => (
                <button
                  type="button"
                  key={m.id}
                  role="radio"
                  aria-checked={payer === m.id}
                  class={`pick${payer === m.id ? " on" : ""}`}
                  onClick={() => {
                    setPayer(m.id);
                    if (m.id === to) setTo("");
                  }}
                >
                  {memberName(v, m.id)}
                </button>
              ))}
            </div>
            <label class="f" id="to-l">
              paid to
            </label>
            <div class="chips" role="radiogroup" aria-labelledby="to-l">
              {people
                .filter((m) => m.id !== payer)
                .map((m) => (
                  <button type="button" key={m.id} role="radio" aria-checked={to === m.id} class={`pick${to === m.id ? " on" : ""}`} onClick={() => setTo(m.id)}>
                    {memberName(v, m.id)}
                  </button>
                ))}
            </div>
            <label class="f" for="note">
              note
            </label>
            <Field id="note" value={desc} maxLength={140} placeholder="optional" onInput={(ev) => setDesc((ev.target as HTMLInputElement).value)} />
          </>
        ) : (
          <>
            <label class="sr" for="desc">
              what for
            </label>
            <div class="desc-hero">
              <Field
                id="desc"
                fit
                value={desc}
                maxLength={140}
                placeholder="what for?"
                enterKeyHint="done"
                autoCapitalize="off"
                onInput={(ev) => setDesc((ev.target as HTMLInputElement).value)}
              />
            </div>
            <div class="cats" role="radiogroup" aria-label="category">
              {CATEGORIES.map((c) => (
                <button type="button" key={c} role="radio" aria-checked={shownCategory === c} class={`pick cat${shownCategory === c ? " on" : ""}`} onClick={() => setCategory(c)}>
                  {shownCategory === c ? `[${c}]` : c}
                </button>
              ))}
            </div>
            <p class="sentence">
              <Tok part="payer" open={open} setOpen={setOpen}>
                  {memberName(v, payer)}
                </Tok> paid, split{" "}
              <Tok part="split" open={open} setOpen={setOpen}>
                  {modeLabel}
                </Tok>{" "}
              {mode === "equal" ? "with" : "between"}{" "}
              <Tok part="split" open={open} setOpen={setOpen}>
                  {included.size} {included.size === 1 ? "person" : "people"}
                </Tok>,{" "}
              <Tok part="date" open={open} setOpen={setOpen}>
                  {date === today() ? "today" : dayLabel(date)}
                </Tok>
              .
            </p>
            {built.d && amount && (
              <p class="each">
                {mode === "equal" && included.size > 1 && `${formatMoney(Math.max(...preview.map((x) => x.owed)), cur)} each. `}
                {(() => {
                  const mine = preview.find((x) => x.member_id === v.group.my_member_id);
                  const net = (mine?.paid ?? 0) - (mine?.owed ?? 0);
                  if (net > 0) return `you get back ${formatMoney(net, cur)}.`;
                  if (net < 0) return `you owe ${formatMoney(-net, cur)}.`;
                  return mine ? "you're even on this one." : "you're not in this one.";
                })()}
              </p>
            )}
            {open === "payer" && (
              <Pane title="paid by">
                <span class="sr" id="payer-l">
                  paid by
                </span>
                <div class="chips" role="radiogroup" aria-labelledby="payer-l">
                  {people.map((m) => (
                    <button type="button" key={m.id} role="radio" aria-checked={payer === m.id} class={`pick${payer === m.id ? " on" : ""}`} onClick={() => setPayer(m.id)}>
                      {memberName(v, m.id)}
                    </button>
                  ))}
                </div>
              </Pane>
            )}
            {open === "split" && (
              <Pane title="split">
                <span class="sr" id="mode-l">
                  split
                </span>
                <div class="chips seg" role="radiogroup" aria-labelledby="mode-l">
                  {MODES.map(([m, , label]) => (
                    <button
                      type="button"
                      key={m}
                      role="radio"
                      aria-checked={mode === m}
                      class={`pick${mode === m ? " on" : ""}`}
                      onClick={() => {
                        if (m !== mode) setTyped({});
                        setMode(m);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div class="split-grid" role="group" aria-label="who shares this">
                  {people.map((m) => {
                    const on = included.has(m.id);
                    const share = preview.find((x) => x.member_id === m.id)?.owed ?? 0;
                    return (
                      <>
                        <label class="check" key={`c${m.id}`}>
                          <input type="checkbox" checked={on} onChange={() => toggle(m.id)} />
                          <span class="box" aria-hidden="true" />
                          <span class="ell">{memberName(v, m.id)}</span>
                        </label>
                        {mode === "equal" || !on ? (
                          <span class="num dim" key={`s${m.id}`} style={{ textAlign: "right" }}>
                            {on ? formatMoney(share, cur, { symbol: false }) : "—"}
                          </span>
                        ) : (
                          <Field
                            key={`f${m.id}`}
                            inputMode={mode === "shares" ? "numeric" : "decimal"}
                            aria-label={`${mode} for ${memberName(v, m.id)}`}
                            placeholder={mode === "percent" ? "%" : mode === "shares" ? "1" : "0"}
                            value={typed[m.id] ?? ""}
                            onInput={(ev) => setTyped({ ...typed, [m.id]: (ev.target as HTMLInputElement).value })}
                          />
                        )}
                      </>
                    );
                  })}
                </div>
              </Pane>
            )}
            {open === "date" && (
              <Pane title="date">
                <label class="sr" for="date">
                  date
                </label>
                <div class="field">
                  <input id="date" type="date" value={date} max="2100-12-31" onInput={(ev) => setDate((ev.target as HTMLInputElement).value || today())} />
                </div>
              </Pane>
            )}
          </>
        )}
        {settlement && (
          <>
            <label class="f" for="sdate">
              date
            </label>
            <div class="field">
              <input id="sdate" type="date" value={date} onInput={(ev) => setDate((ev.target as HTMLInputElement).value || today())} />
            </div>
          </>
        )}
        <div class="err" role="alert">
          {tried && built.err ? built.err : ""}
        </div>
        {e && (
          <p class="dim">
            added by {memberName(v, e.created_by)}
            {e.updated_at !== e.created_at ? `, last edited by ${memberName(v, e.updated_by)}` : ""}
            {e.pending ? " · not synced yet" : ""}
          </p>
        )}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Sheet>
  );
}

