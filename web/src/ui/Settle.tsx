import { useEffect, useRef, useState } from "preact/hooks";
import { APP_NAME } from "../../../shared/constants";
import { currencyInfo, formatMoney, minorToDecimal, moneyToInput, parseMoney } from "../../../shared/money";
import { settle } from "../store/actions";
import { type GroupView, groupView, memberName, say } from "../store/state";
import { Band, Btn, Empty, Field, Meter, Money, Rule, Sheet, Status } from "./components";
import { GroupPending, useGroup } from "./loading";
import { groupHue } from "./look";
import { link, navigate, scrollRef } from "./router";

/** upi://pay link. Every value is percent-encoded; the amount uses a dot and two decimals. */
export function upiLink(p: { pa: string; pn: string; amount: number; note: string }): string {
  const q = [
    `pa=${encodeURIComponent(p.pa)}`,
    `pn=${encodeURIComponent(p.pn)}`,
    `am=${minorToDecimal(p.amount, "INR")}`,
    "cu=INR",
    `tn=${encodeURIComponent(p.note)}`,
  ].join("&");
  return `upi://pay?${q}`;
}

export function SettleScreen({ gid }: { gid: string }) {
  const { v, state } = useGroup(gid);
  if (!v) return <GroupPending state={state} />;
  const cur = v.group.currency;
  const me = v.group.my_member_id;
  const max = Math.max(1, ...Object.values(v.bal).map(Math.abs));
  const mineFirst = [...v.payments].sort((a, b) => Number(b.from === me || b.to === me) - Number(a.from === me || a.to === me));
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band hue={groupHue(gid)} path={`~/groups/${v.group.name}/`} title="settle up" backTo={`/g/${gid}`} right={<Status />} />
        <Rule label="suggested" />
        {mineFirst.length === 0 && <Empty art={"  \\o/"}>everyone is square.</Empty>}
        {mineFirst.map((p) => (
          <a key={`${p.from}-${p.to}`} class="row" href={`/g/${gid}/settle/${p.from}/${p.to}`} onClick={link}>
            <span class="mark" aria-hidden="true">
              {">"}
            </span>
            <span class={`ell${p.from === me || p.to === me ? " b" : ""}`}>
              {memberName(v, p.from)} → {memberName(v, p.to)}
            </span>
            <Money v={p.amount} cur={cur} />
          </a>
        ))}
        <p class="dim">fewest payments that square everyone. tap one to settle the full amount.</p>
        <Rule label="balances" />
        {v.active
          .slice()
          .sort((a, b) => (v.bal[b.id] ?? 0) - (v.bal[a.id] ?? 0))
          .map((m) => (
            <div class="kv" key={m.id}>
              <span class="ell">
                {memberName(v, m.id)} <Meter v={v.bal[m.id] ?? 0} max={max} width={8} />
              </span>
              {(v.bal[m.id] ?? 0) === 0 ? <span class="dim">settled</span> : <Money v={v.bal[m.id] ?? 0} cur={cur} sign />}
            </div>
          ))}
        <div style={{ margin: "8px 0" }}>
          <Btn onClick={() => navigate(`/g/${gid}/settle/${me}/-`)}>record another payment</Btn>
        </div>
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

export function PaySheet({ gid, from, to }: { gid: string; from: string; to: string }) {
  const v = groupView(gid).value;
  const initPayee = to === "-" ? (v && v.active.filter((m) => m.id !== from).length === 1 ? v.active.find((m) => m.id !== from)!.id : "") : to;
  const initFull = fullSettleAmount(v, from, initPayee);
  const [payer, setPayer] = useState(from);
  const [payee, setPayee] = useState(initPayee);
  const [amount, setAmount] = useState(initFull ? moneyToInput(initFull, v?.group.currency) : "");
  const dirtyRef = useRef(false);
  const hadGroupRef = useRef(v !== null);
  const [asking, setAsking] = useState(false);
  const [err, setErr] = useState("");

  const full = fullSettleAmount(v, payer, payee);

  // If PaySheet mounted before the group finished syncing (deep link), fill once it arrives.
  useEffect(() => {
    if (!v || hadGroupRef.current) return;
    hadGroupRef.current = true;
    const nextPayee = payee || (v.active.filter((m) => m.id !== payer).length === 1 ? v.active.find((m) => m.id !== payer)!.id : "");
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
  const parent = `/g/${gid}/settle`;
  const valid = minor !== null && minor > 0 && payer && payee && payer !== payee;
  const upi = cur === "INR" && payer === me && payeeMember?.upi_id ? payeeMember.upi_id : null;

  const record = () => {
    if (!valid) return setErr(!payee ? "pick who was paid" : "enter an amount");
    sessionStorage.removeItem(PENDING_KEY);
    settle(gid, payer, payee, minor!);
    say("payment recorded");
    navigate(`/g/${gid}`, { replace: true, back: true });
  };

  return (
    <Sheet
      title="record payment"
      parent={parent}
      onClose={() => sessionStorage.removeItem(PENDING_KEY)}
      foot={
        asking ? undefined : (
          <>
            <span class="grow" />
            <Btn primary onClick={record} disabled={!valid}>
              record payment
            </Btn>
          </>
        )
      }
    >
      {asking ? (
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
                href={upiLink({ pa: upi, pn: payeeMember!.name, amount: minor!, note: `${v.group.name} via ${APP_NAME}` })}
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
      )}
    </Sheet>
  );
}
