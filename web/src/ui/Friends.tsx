/** Everyone you share a group with, and what's between you. All of it from balances, so it works offline. */
import { computed } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { Expense, FriendExpenses } from "../../../shared/api";
import { type Friend, friendsOf } from "../../../shared/friends";
import { ledgerKey } from "../../../shared/replica";
import { today } from "../store/actions";
import { api } from "../store/api";
import { byLedgerOrder, expenses, groups, groupView, memberName, memoryOnly, net, totals, windows } from "../store/state";
import { Band, Btn, Empty, Field, Money, Pane, Rule, Status, ThemeBtn, Top } from "./components";
import { dayLabel } from "./format";
import { desk, wide } from "./layout";
import { monogram, names } from "./look";
import { link, navigate, route, scrollRef } from "./router";

export const friends = computed<Friend[]>(() =>
  friendsOf(
    Object.keys(groups.value).flatMap((id) => groupView(id).value ?? []),
    Object.keys(totals.value),
  ),
);

const where = (f: Friend) => [...f.groups.map((g) => g.name), ...(f.joined ? [] : ["not on split"])].join(", ");

function stand(f: Friend): string {
  if (!f.totals.length) return "settled";
  if (f.totals.every((t) => t.net > 0)) return "owes you";
  return f.totals.every((t) => t.net < 0) ? "you owe" : "both ways";
}

/** Desktop picks a friend beside the list; elsewhere they get a screen of their own. */
const pick = (e: MouseEvent) => {
  if (!desk.value) return link(e);
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  navigate((e.currentTarget as HTMLAnchorElement).getAttribute("href")!, { replace: true, instant: true });
};

function FriendRow({ f, on }: { f: Friend; on: boolean }) {
  const amounts = f.totals.map((t) => <Money key={t.currency} v={t.net} cur={t.currency} sign />);
  const settled = amounts.length === 0;
  return (
    <a class={`fr${settled ? " zero" : ""}${on ? " on" : ""}`} href={`/friends/${f.id}`} onClick={pick} aria-current={on ? "true" : undefined}>
      <span class="ini" aria-hidden="true">
        {monogram(f.name)}
      </span>
      <span class="nm ell">{f.name}</span>
      <span class="sub ell">{where(f)}</span>
      {/* Two currencies take both lines on a narrow row, so the word is only read out. */}
      <span class={amounts.length > 1 ? "k many" : "k"}>{stand(f)}</span>
      <span class="amts">{amounts}</span>
    </a>
  );
}

/** The list. People with nothing open are behind a key, so the ones who matter come first. */
export function FriendList({ sel }: { sel?: string }) {
  const [settled, setSettled] = useState(false);
  const [q, setQ] = useState("");
  const all = friends.value;
  const find = q.trim().toLowerCase();
  const shown = all.filter((f) => f.name.toLowerCase().includes(find));
  const open = shown.filter((f) => f.totals.length > 0);
  const done = shown.filter((f) => f.totals.length === 0);
  const key = done.length > 0 && (
    <button type="button" class={`pick settled-key${wide.value && settled ? " on" : ""}`} aria-expanded={settled} onClick={() => setSettled(!settled)}>
      {!wide.value && `${settled ? "▾" : "▸"} `}settled ({done.length})
    </button>
  );
  // A search shows whoever it finds, settled or not.
  const rows = [...open, ...(settled || find ? done : [])];
  if (!all.length) return <p class="dim">no friends yet. add people to a group and they show up here.</p>;
  if (!wide.value) {
    return (
      <div class="frs">
        {open.length === 0 && <p class="dim">you're settled up with everyone.</p>}
        {open.map((f) => (
          <FriendRow key={f.id} f={f} on={false} />
        ))}
        {key}
        {settled && done.map((f) => <FriendRow key={f.id} f={f} on={false} />)}
      </div>
    );
  }
  return (
    <>
      <div class="find">
        <Field value={q} placeholder="find a friend" aria-label="find a friend" maxLength={80} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        {key}
      </div>
      <div class="frs">
        {desk.value && rows.length > 0 && (
          <div class="fr-head" aria-hidden="true">
            <span />
            <span>friend</span>
            <span>groups</span>
            <span />
            <span>you</span>
          </div>
        )}
        {rows.map((f) => (
          <FriendRow key={f.id} f={f} on={f.id === sel} />
        ))}
        {rows.length === 0 && <p class="dim">{find ? `nobody called "${q.trim()}".` : "you're settled up with everyone."}</p>}
      </div>
    </>
  );
}

/** Tablet and up: the list as a screen, with the picked friend beside it on a desktop. */
export function FriendsScreen() {
  const r = route.value;
  const sel = desk.value && r.s === "friends" ? friends.value.find((f) => f.id === r.id) : undefined;
  return (
    <div class={desk.value ? "screen friends with-aside" : "screen friends"}>
      <main class="scroll" ref={scrollRef}>
        <Top title="friends" />
        <FriendList sel={sel?.id} />
      </main>
      {desk.value && (
        <aside class="aside" aria-label={sel ? sel.name : "friend"}>
          <div class="aside-top">
            <ThemeBtn />
          </div>
          {sel ? (
            <>
              <div class="fh">
                <span class="ini" aria-hidden="true">
                  {monogram(sel.name)}
                </span>
                <div class="ell">
                  <h2 class="ell">{sel.name}</h2>
                  <span class="sub ell">{where(sel)}</span>
                </div>
              </div>
              <Between key={sel.id} f={sel} />
            </>
          ) : (
            <Pane title="friend">
              <p class="dim">pick someone to see what's between you.</p>
            </Pane>
          )}
        </aside>
      )}
    </div>
  );
}

export function FriendScreen({ id }: { id: string }) {
  const f = friends.value.find((x) => x.id === id);
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band path="~/friends/" title={f?.name ?? "not here"} backTo="/friends" right={<Status />}>
          {f && (
            <div class="band-sub">
              in {names(f.groups.map((g) => g.name), 3)}
              {!f.joined && ", not on split"}
            </div>
          )}
        </Band>
        {f ? (
          <Between key={f.id} f={f} />
        ) : (
          <Empty art={"  ┌───┐\n  │ ? │\n  └───┘"}>you don't share an active{"\n"}group with them.</Empty>
        )}
      </main>
    </div>
  );
}

/** What's between you: overall, by group (each opens its payment), and the entries you're both in. */
function Between({ f }: { f: Friend }) {
  const open = f.groups.some((g) => g.net !== 0);
  return (
    <>
      <Pane title="overall" class="net">
        {f.totals.length === 0 && <div class="l">settled up</div>}
        {f.totals.map((t) => (
          <div key={t.currency}>
            <div class="l">{t.net > 0 ? `${f.name} owes you` : `you owe ${f.name}`}</div>
            <Money v={t.net} cur={t.currency} sign class="n" />
          </div>
        ))}
        <div class="s">
          across {f.groups.length} {f.groups.length === 1 ? "group" : "groups"}
        </div>
      </Pane>
      <Pane title="by group">
        {f.groups.map((g) => {
          const me = groups.value[g.gid]?.my_member_id;
          const pay = g.net > 0 ? `/pay/${g.memberId}/${me}` : g.net < 0 ? `/pay/${me}/${g.memberId}` : "";
          return (
            <a class="debt" key={g.gid} href={`/g/${g.gid}${pay}`} onClick={link}>
              <span class="who">
                <span class="nm ell">{g.name}</span>
                <span class="sub ell">{g.net > 0 ? `${f.name} owes you` : g.net < 0 ? `you owe ${f.name}` : "settled"}</span>
              </span>
              {g.net === 0 ? <span class="dim">-</span> : <Money v={g.net} cur={g.currency} sign />}
            </a>
          );
        })}
      </Pane>
      {open && <p class="note">pick a group to record a payment.</p>}
      <Both f={f} />
    </>
  );
}

type Loaded = { items: Expense[]; next: string | null };

/**
 * Entries with both of you in them. The server finds them across groups a page at a time; what this
 * device has loaded shows at once, stays on top of it (our own edits), and is what there is offline.
 */
function Both({ f }: { f: Friend }) {
  const [page, setPage] = useState<Loaded | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const load = async (from: Loaded | null) => {
    setState("loading");
    let at = from;
    // A page can come back empty when you rarely share entries: look a little further before asking for a tap.
    for (let i = 0; i < 4; i++) {
      const r = await api<FriendExpenses>("GET", `/friends/${f.id}/expenses${at?.next ? `?before=${at.next}` : ""}`);
      if (!r.ok) return setState("failed");
      const found = r.data.expenses.length > 0;
      at = { items: [...(at?.items ?? []), ...r.data.expenses], next: r.data.next };
      setPage(at);
      if (found || at.next === null) break;
    }
    setState("idle");
  };
  const online = net.value !== "offline";
  useEffect(() => {
    if (online && !page && !memoryOnly.on) void load(null);
  }, [online]);
  const cut = state === "failed" || (!online && !page);

  const them = new Map(f.groups.map((g) => [g.gid, g.memberId]));
  const list = (() => {
    const byId = new Map<string, Expense>();
    for (const e of page?.items ?? []) {
      // Inside what this device has loaded, its copy decides: gone from there means deleted.
      const w = windows.value[e.group_id];
      if (!w || ledgerKey(e) < w.floor) byId.set(e.id, e);
    }
    for (const gid of them.keys()) {
      const mine = groups.value[gid]?.my_member_id;
      for (const e of expenses.value[gid] ?? []) {
        const both = e.deleted_at === null && [mine, them.get(gid)].every((m) => e.shares.some((s) => s.member_id === m));
        // Older than the server has looked so far: it'll come with its page, in order.
        if (both && (!page?.next || ledgerKey(e) >= page.next)) byId.set(e.id, e);
        else byId.delete(e.id);
      }
    }
    return [...byId.values()].sort(byLedgerOrder);
  })();
  const now = today();
  return (
    <div class="tog">
      <Rule label="both of you" />
      {list.map((e) => {
        const v = groupView(e.group_id).value;
        if (!v) return null;
        const share = e.shares.find((s) => s.member_id === v.group.my_member_id);
        const effect = e.kind === "settlement" || !share ? 0 : share.paid - share.owed;
        const who = (k: "paid" | "owed") => memberName(v, e.shares.find((s) => s[k] > 0)?.member_id ?? "");
        return (
          <a class="e" key={e.id} href={`/g/${e.group_id}/e/${e.id}`} onClick={link}>
            <span class="ell t">{e.kind === "settlement" ? `${who("paid")} paid ${who("owed")}` : e.description}</span>
            <span class="sub ell">
              {v.group.name}, {e.spent_on === now ? "today" : dayLabel(e.spent_on)}
            </span>
            {effect === 0 ? (
              <span class="dim amt" aria-hidden="true">
                -
              </span>
            ) : (
              <Money v={effect} cur={v.group.currency} sign class="amt" />
            )}
          </a>
        );
      })}
      {cut ? (
        <p class="dim">
          {online && navigator.onLine ? "couldn't load older entries. " : "older entries need a connection. "}
          <Btn onClick={() => void load(page)}>try again</Btn>
        </p>
      ) : state === "loading" && !list.length ? (
        <p class="dim">looking for entries…</p>
      ) : !list.length && !page?.next ? (
        <p class="dim">nothing with both of you yet.</p>
      ) : null}
      {page?.next && !cut && (
        <Btn onClick={() => void load(page)} disabled={state === "loading"}>
          older
        </Btn>
      )}
    </div>
  );
}
