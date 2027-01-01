import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { APP_NAME } from "../../../shared/constants";
import { currencyInfo, formatMoney, minorToDecimal, moneyToInput, parseMoney } from "../../../shared/money";
import { settle } from "../store/actions";
import { formsOpen, type GroupView, groupView, memberName, say } from "../store/state";
import { Band, Btn, Empty, Field, Meter, Money, Pane, Rule, Sheet, Status } from "./components";
import { GroupPending, useGroup } from "./loading";
import { desk, wide } from "./layout";
import { groupHue } from "./look";
import { link, navigate, route, scrollRef } from "./router";

function upiLink(p: { pa: string; pn: string; amount: number; note: string }): string {
  const q = [
    `pa=${encodeURIComponent(p.pa)}`,
    `pn=${encodeURIComponent(p.pn)}`,
    `am=${minorToDecimal(p.amount, "INR")}`,
    "cu=INR",
    `tn=${encodeURIComponent(p.note)}`,
  ].join("&");
  return `upi://pay?${q}`;
}

type Pair = { from: string; to: string };

/**
 * The fewest payments that square the group, yours first. Each opens the payment form: on settle up,
 * or (`fromGroup`, beside the desktop ledger) as a sheet over the group. `sel` marks the one open.
 */
export function Suggested({ v, fromGroup, sel }: { v: GroupView; fromGroup?: boolean; sel?: Pair }) {
  const gid = v.group.id;
  const base = fromGroup ? `/g/${gid}/pay` : `/g/${gid}/settle`;
  const me = v.group.my_member_id;
  const mineFirst = [...v.payments].sort((a, b) => Number(b.from === me || b.to === me) - Number(a.from === me || a.to === me));
  return (
    <>
      <Rule label="suggested" />
      {mineFirst.length === 0 && <Empty art={"  \\o/"}>everyone is square.</Empty>}
      {mineFirst.map((p) => {
        const on = sel?.from === p.from && sel.to === p.to;
        return (
          <a
            key={`${p.from}-${p.to}`}
            class={on ? "row pays on" : "row pays"}
            href={`${base}/${p.from}/${p.to}`}
            onClick={link}
            aria-current={on ? "true" : undefined}
          >
            <span class="mark" aria-hidden="true">
              {">"}
            </span>
            <span class={p.from === me || p.to === me ? "b" : undefined}>
              <span class="nm">{memberName(v, p.from)}</span> <span class="nm">→ {memberName(v, p.to)}</span>
            </span>
            <Money v={p.amount} cur={v.group.currency} />
          </a>
        );
      })}
      <p class="dim">fewest payments that square everyone. {wide.value ? "pick" : "tap"} one to settle the full amount.</p>
    </>
  );
}

/** Everyone's balance, most owed first, with a text bar under the name so neither cuts the other short. */
export function Balances({ v }: { v: GroupView }) {
  const cur = v.group.currency;
  const max = Math.max(1, ...Object.values(v.bal).map(Math.abs));
  return (
    <>
      {v.active
        .slice()
        .sort((a, b) => (v.bal[b.id] ?? 0) - (v.bal[a.id] ?? 0))
        .map((m) => (
          <div class="kv bals" key={m.id}>
            <span>{memberName(v, m.id)}</span>
            {(v.bal[m.id] ?? 0) === 0 ? <span class="dim">settled</span> : <Money v={v.bal[m.id] ?? 0} cur={cur} sign />}
            <Meter v={v.bal[m.id] ?? 0} max={max} width={16} />
          </div>
        ))}
    </>
  );
}

export function SettleScreen({ gid }: { gid: string }) {
  const { v, state } = useGroup(gid);
  if (!v) return <GroupPending state={state} />;
  const me = v.group.my_member_id;
  // The route, not this screen's stack entry: opening a payment changes the path, not the screen.
  const r = route.value;
  const pay = r.s === "settle" && r.gid === gid ? r.pay : undefined;
  const left = (
    <>
      <Suggested v={v} sel={desk.value ? pay : undefined} />
      <Rule label="balances" />
      <Balances v={v} />
      <div style={{ margin: "8px 0" }}>
        <Btn onClick={() => navigate(`/g/${gid}/settle/${me}/-`)}>record another payment</Btn>
      </div>
    </>
  );
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band hue={groupHue(gid)} path={`~/groups/${v.group.name}/`} title="settle up" backTo={`/g/${gid}`} right={<Status />} />
        {desk.value ? (
          // Desktop: the payment form sits beside the suggestions instead of in a sheet.
          <div class="cols">
            <div>{left}</div>
            {pay ? (
              <PaySheet key={`${pay.from}-${pay.to}`} gid={gid} from={pay.from} to={pay.to} parent={`/g/${gid}/settle`} inline />
            ) : (
              <Pane title="record payment">
                <p class="dim">pick a suggested payment, or record another one.</p>
              </Pane>
            )}
          </div>
        ) : (
          left
        )}
      </main>
    </div>
  );
}

const PENDING_KEY = `${APP_NAME}:upi-pending`;

/** Full settleable amount from `payer` to `payee`: exact simplified payment, or the overlap of their balances. */
function fullSettleAmount(v: GroupView | null, payer: string, payee: string): number {
  if (!v || !payer || !payee || payer === payee) return 0;
  const direct = v.payments.find((p) => p.from === payer && p.to === payee)?.amount;
  if (direct) return direct;
  const d = v.bal[payer] ?? 0;
  const c = v.bal[payee] ?? 0;
  return d < 0 && c > 0 ? Math.min(-d, c) : 0;
}

function onlyOther(v: GroupView, id: string): string {
  const [only, ...rest] = v.active.filter((m) => m.id !== id);
  return only && !rest.length ? only.id : "";
}

/**
 * Record a payment from `from` to `to` ("-": pick). A sheet that goes back to `parent` when closed;
 * `inline` (desktop settle up): the same form in a pane on the screen, still counted as an open form.
 */
export function PaySheet({ gid, from, to, parent, inline }: { gid: string; from: string; to: string; parent: string; inline?: boolean }) {
  const v = groupView(gid).value;
  const initPayee = to === "-" ? (v ? onlyOther(v, from) : "") : to;
  const initFull = fullSettleAmount(v, from, initPayee);
  const [payer, setPayer] = useState(from);
  const [payee, setPayee] = useState(initPayee);
  const [amount, setAmount] = useState(initFull ? moneyToInput(initFull, v?.group.currency) : "");
  const dirtyRef = useRef(false);
  const hadGroupRef = useRef(v !== null);
  const [asking, setAsking] = useState(false);
  const [err, setErr] = useState("");
  useLayoutEffect(() => {
    if (!inline) return;
    formsOpen.value++;
    return () => void formsOpen.value--;
  }, [inline]);

  const full = fullSettleAmount(v, payer, payee);

  useEffect(() => {
    if (!v || hadGroupRef.current) return;
    hadGroupRef.current = true;
    const nextPayee = payee || onlyOther(v, payer);
    if (nextPayee && nextPayee !== payee) setPayee(nextPayee);
    if (!dirtyRef.current) {
      const nextFull = fullSettleAmount(v, payer, nextPayee);
      if (nextFull) setAmount(moneyToInput(nextFull, v.group.currency));
    }
  }, [v, payer, payee]);

  // Coming back from the UPI app: ask whether it worked. The browser can't know.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === "visible" && sessionStorage.getItem(PENDING_KEY)) setAsking(true);
    };
    document.addEventListener("visibilitychange", check);
    check();
    return () => document.removeEventListener("visibilitychange", check);
  }, []);

  if (!v) return null;
  const cur = v.group.currency;
  const me = v.group.my_member_id;
  const payeeMember = v.byId[payee];
  const minor = parseMoney(amount, cur);
  const valid = minor !== null && minor > 0 && payer && payee && payer !== payee;
  const upi = cur === "INR" && payer === me && payeeMember?.upi_id ? payeeMember.upi_id : null;

  const record = () => {
    if (!valid) return setErr(!payee ? "pick who was paid" : "enter an amount");
    sessionStorage.removeItem(PENDING_KEY);
    settle(gid, payer, payee, minor);
    say("payment recorded");
    navigate(`/g/${gid}`, { replace: true, back: true });
  };

  const foot = asking ? undefined : (
    <>
      <span class="grow" />
      <Btn primary onClick={record} disabled={!valid}>
        record payment
      </Btn>
    </>
  );
  const body = asking ? (
    <div>
      <p class="b">did the upi payment go through?</p>
      <p class="dim">
        {memberName(v, payer)} → {memberName(v, payee)} <Money v={minor ?? 0} cur={cur} />
      </p>
      <div class="actions">
        <Btn primary onClick={record}>
          yes, record it
        </Btn>
        <Btn
          quiet
          onClick={() => {
            sessionStorage.removeItem(PENDING_KEY);
            setAsking(false);
          }}
        >
          no
        </Btn>
      </div>
    </div>
  ) : (
    <>
      <label class="f" id="who-l">
        who paid
      </label>
      <div class="chips" role="radiogroup" aria-labelledby="who-l">
        {v.active.map((m) => (
          <button
            type="button"
            key={m.id}
            role="radio"
            aria-checked={payer === m.id}
            class={`pick${payer === m.id ? " on" : ""}`}
            onClick={() => {
              const nextPayee = m.id === payee ? "" : payee;
              setPayer(m.id);
              if (nextPayee !== payee) setPayee(nextPayee);
              dirtyRef.current = false;
              const nextFull = fullSettleAmount(v, m.id, nextPayee);
              setAmount(nextFull ? moneyToInput(nextFull, cur) : "");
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
        {v.active
          .filter((m) => m.id !== payer)
          .map((m) => (
            <button
              type="button"
              key={m.id}
              role="radio"
              aria-checked={payee === m.id}
              class={`pick${payee === m.id ? " on" : ""}`}
              onClick={() => {
                setPayee(m.id);
                dirtyRef.current = false;
                const nextFull = fullSettleAmount(v, payer, m.id);
                setAmount(nextFull ? moneyToInput(nextFull, cur) : "");
              }}
            >
              {memberName(v, m.id)}
            </button>
          ))}
      </div>
      <label class="f" for="pay-amt">
        amount
      </label>
      <Field
        id="pay-amt"
        big
        pre={currencyInfo(cur).symbol.trim()}
        inputMode="decimal"
        value={amount}
        onInput={(e) => {
          dirtyRef.current = true;
          setAmount((e.target as HTMLInputElement).value);
        }}
      />
      {full > 0 && (
        <div class="chips" style={{ marginTop: "8px" }}>
          <button
            type="button"
            class={`pick${minor === full ? " on" : ""}`}
            onClick={() => {
              dirtyRef.current = false;
              setAmount(moneyToInput(full, cur));
              setErr("");
            }}
          >
            full {formatMoney(full, cur)}
          </button>
        </div>
      )}
      <div class="err" role="alert">
        {err}
      </div>
      {upi && valid && (
        <div class="actions">
          <Btn
            href={upiLink({ pa: upi, pn: payeeMember!.name, amount: minor, note: `${v.group.name} via ${APP_NAME}` })}
            external
            primary
            onClick={() => sessionStorage.setItem(PENDING_KEY, JSON.stringify({ gid, payer, payee, minor }))}
          >
            pay via upi
          </Btn>
          <Btn
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(upi);
                say(`copied ${upi}`);
              } catch {
                say(upi, 6000);
              }
            }}
          >
            copy upi id
          </Btn>
        </div>
      )}
      {cur === "INR" && payer === me && payeeMember && !payeeMember.upi_id && <p class="dim">{payeeMember.name} hasn't added a upi id.</p>}
    </>
  );
  if (inline) {
    return (
      <Pane title="record payment" class="pay-inline">
        {body}
        {foot && <div class="pay-foot">{foot}</div>}
      </Pane>
    );
  }
  return (
    <Sheet title="record payment" parent={parent} onClose={() => sessionStorage.removeItem(PENDING_KEY)} foot={foot}>
      {body}
    </Sheet>
  );
}
