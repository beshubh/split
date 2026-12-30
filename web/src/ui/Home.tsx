import { useState } from "preact/hooks";
import { APP_NAME, CURRENCIES } from "../../../shared/constants";
import * as rules from "../../../shared/rules";
import { createGroup } from "../store/actions";
import { everSynced, expenses, groups, groupView, me, totals } from "../store/state";
import { Btn, Empty, Field, Money, Rule, Sheet, Status, Top } from "./components";
import { canPrompt, installHint, promptInstall } from "./install";
import { holdKeyboard } from "./keyboard";
import { link, navigate, scrollRef } from "./router";

const lastTouched = (gid: string, fallback: number) => {
  let t = fallback;
  for (const e of expenses.value[gid] ?? []) if (e.updated_at > t) t = e.updated_at;
  return t;
};

function GroupRow({ gid }: { gid: string }) {
  const v = groupView(gid).value;
  if (!v) return null;
  return (
    <a class="row" href={`/g/${gid}`} onClick={link}>
      <span class="mark" aria-hidden="true">
        {">"}
      </span>
      <span class="ell">{v.group.name}</span>
      {v.mine === 0 ? <span class="dim">settled</span> : <Money v={v.mine} cur={v.group.currency} sign />}
    </a>
  );
}

export function Home() {
  const [showArchived, setShowArchived] = useState(false);
  const all = Object.values(groups.value);
  const live = all.filter((g) => g.archived_at === null).sort((a, b) => lastTouched(b.id, b.created_at) - lastTouched(a.id, a.created_at));
  const archived = all.filter((g) => g.archived_at !== null);
  const t = totals.value;
  const hint = installHint.value;
  return (
    <div class="screen">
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
      <main class="scroll" ref={scrollRef}>
        {Object.entries(t).map(([cur, v]) => (
          <div class="hero" key={cur}>
            <span>{Object.keys(t).length > 1 ? `net ${cur.toLowerCase()}` : "net"}</span>
            {v === 0 ? <span class="dim">settled</span> : <Money v={v} cur={cur} sign />}
          </div>
        ))}
        <Rule />
        {live.map((g) => (
          <GroupRow key={g.id} gid={g.id} />
        ))}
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
            {showArchived && archived.map((g) => <GroupRow key={g.id} gid={g.id} />)}
          </>
        )}
        {hint && (
          <p class="dim">
            {hint === "android" && canPrompt() ? (
              <Btn primary onClick={() => void promptInstall()}>
                install app
              </Btn>
            ) : (
              <Btn href="/install">install app</Btn>
            )}{" "}
            {hint === "ios" ? `add ${APP_NAME} to your home screen` : "for offline use"}
          </p>
        )}
      </main>
      <nav class="bar-bottom" aria-label="actions">
        <Btn
          primary
          onClick={() => {
            holdKeyboard();
            navigate("/new");
          }}
        >
          + group
        </Btn>
        <Btn quiet href="/join">
          join
        </Btn>
      </nav>
    </div>
  );
}

export function NewGroupSheet() {
  const [name, setName] = useState("");
  const [cur, setCur] = useState("INR");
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
          {Object.entries(CURRENCIES).map(([code, c]) => (
            <button type="button" key={code} role="radio" aria-checked={cur === code} class={`pick${cur === code ? " on" : ""}`} onClick={() => setCur(code)}>
              {c.symbol} {code.toLowerCase()}
            </button>
          ))}
        </div>
        <div class="err" role="alert">
          {err}
        </div>
      </form>
    </Sheet>
  );
}
