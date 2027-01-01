import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { AccessApproveResponse, AccessRequest, AccessRequestsResponse, Allowlist, WaitlistDecideResponse, WaitlistResponse } from "../../../shared/api";
import * as rules from "../../../shared/rules";
import { accessRequests, loadRequests, pendingAdminCount, waitlist } from "../store/access";
import { api, type ApiResult } from "../store/api";
import { appUsers, me, say } from "../store/state";
import { searchUsers } from "../store/users";
import { InviteLinkPane } from "./Access";
import { Band, Btn, Empty, Field, Pane, Status, Top } from "./components";
import { ago, dayLabel, dayOf } from "./format";
import { desk } from "./layout";
import { monogram } from "./look";
import { scrollRef } from "./router";

const allowlistCache = signal<Allowlist | null>(null);

function waiting(n: number): string {
  if (n === 0) return "nobody is waiting for approval";
  return n === 1 ? "1 person is waiting for approval" : `${n} people are waiting for approval`;
}

/** The admin screen at /admin: who's waiting, who can sign in, and the two ways to let someone in. */
export function AdminScreen() {
  if (!me.value?.is_admin) {
    return (
      <div class="screen">
        <Top title="not found" backTo="/" />
        <main class="scroll">
          <Empty art={"  ┌───┐\n  │ ? │\n  └───┘"}>nothing here.</Empty>
          <Btn href="/">home</Btn>
        </main>
      </div>
    );
  }
  return <Admin />;
}

function Admin() {
  const access = useAccess();
  const loaded = accessRequests.value !== null || waitlist.value !== null;
  const total = pendingAdminCount();
  // Someone may have asked since the last check.
  useEffect(() => {
    void loadRequests();
    void searchUsers("");
  }, []);
  return (
    <div class="screen admin">
      <main class="scroll banded" ref={scrollRef}>
        <Band path="~/admin" title="admin" backTo="/" right={<Status />}>
          <div class="band-sub">{loaded ? waiting(total) : "who can sign in"}</div>
        </Band>
        {desk.value ? (
          // Desktop: the lists on the left, the ways to let someone in on the right.
          <div class="cols">
            <div>
              <PendingRequests />
              <WaitlistPane />
              <WhoPane access={access} />
            </div>
            <div>
              <InviteLinkPane />
              <AllowPane access={access} />
            </div>
          </div>
        ) : (
          <>
            <PendingRequests />
            <WaitlistPane />
            <InviteLinkPane />
            <AllowPane access={access} />
            <WhoPane access={access} />
          </>
        )}
      </main>
    </div>
  );
}

const BATCHES = [5, 10, 50, 100] as const;

function WaitlistPane() {
  const data = waitlist.value;
  const [selected, setSelected] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState("");

  if (!data || (data.total === 0 && !err)) return null;
  const entries = data.entries;
  const total = data.total;
  const selSet = new Set(selected.filter((id) => entries.some((e) => e.id === id)));

  const toggle = (id: string) => {
    setArmed(null);
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const run = async (body: { action: "approve" | "reject"; count?: number; ids?: string[] }, confirmKey?: string) => {
    if (confirmKey && armed !== confirmKey) return setArmed(confirmKey);
    setArmed(null);
    setBusy(true);
    const r = await api<WaitlistDecideResponse>("POST", "/admin/waitlist/decide", body);
    setBusy(false);
    if (!r.ok) return setErr(r.status === 0 ? "an internet connection is required." : r.message);
    setErr("");
    waitlist.value = { entries: r.data.entries, total: r.data.total, next: r.data.next };
    if (r.data.allowlist) allowlistCache.value = r.data.allowlist;
    setSelected([]);
    setCustom("");
    say(`${r.data.decided} ${r.data.decided === 1 ? "person" : "people"} ${body.action === "approve" ? "approved" : "rejected"}`);
  };

  const more = async () => {
    if (!data.next || loadingMore) return;
    setLoadingMore(true);
    const r = await api<WaitlistResponse>("GET", `/admin/waitlist?after=${encodeURIComponent(data.next)}`);
    setLoadingMore(false);
    if (!r.ok) return setErr(r.status === 0 ? "an internet connection is required." : r.message);
    waitlist.value = { entries: [...entries, ...r.data.entries], total: r.data.total, next: r.data.next };
  };

  const customN = Number.parseInt(custom, 10);
  const validCustom = Number.isInteger(customN) && customN >= 1 && customN <= 500;

  return (
    <Pane title={`waitlist (${total})`}>
      <p class="dim">oldest signups first. approving lets them sign in with google and emails them.</p>
      {selSet.size > 0 ? (
        <div class="wl-bar">
          <Btn primary disabled={busy} onClick={() => void run({ action: "approve", ids: [...selSet] })}>
            approve selected ({selSet.size})
          </Btn>
          <Btn danger disabled={busy} armed={armed === "rej-sel"} onClick={() => void run({ action: "reject", ids: [...selSet] }, "rej-sel")}>
            {armed === "rej-sel" ? `reject ${selSet.size}?` : `reject selected (${selSet.size})`}
          </Btn>
          <Btn quiet disabled={busy} onClick={() => (setSelected([]), setArmed(null))}>
            clear
          </Btn>
        </div>
      ) : (
        <>
          <div class="wl-bar">
            {BATCHES.map((n, i) => {
              const prev = i === 0 ? 0 : BATCHES[i - 1]!;
              if (i > 0 && total <= prev) return null;
              const take = Math.min(n, total);
              const k = `app-${n}`;
              const isArmed = armed === k;
              return (
                <Btn key={n} primary={isArmed} armed={isArmed} disabled={busy} onClick={() => void run({ action: "approve", count: take }, take >= 10 ? k : undefined)}>
                  {isArmed ? `approve ${take}?` : take < n ? `approve all (${take})` : `approve ${n}`}
                </Btn>
              );
            })}
          </div>
          <form
            class="wl-custom"
            onSubmit={(e) => {
              e.preventDefault();
              if (validCustom) void run({ action: "approve", count: Math.min(customN, total) }, `cust-app-${customN}`);
            }}
          >
            <label class="sr" for="wl-batch">
              custom batch size
            </label>
            <Field
              id="wl-batch"
              value={custom}
              placeholder="batch size (1-500)"
              inputMode="numeric"
              maxLength={3}
              onInput={(e) => (setCustom((e.target as HTMLInputElement).value.replace(/\D/g, "")), setArmed(null))}
            />
            <Btn type="submit" disabled={busy || !validCustom} armed={armed === `cust-app-${customN}`}>
              {armed === `cust-app-${customN}` ? `approve ${Math.min(customN, total)}?` : "approve n"}
            </Btn>
            <Btn
              danger
              disabled={busy || !validCustom}
              armed={armed === `cust-rej-${customN}`}
              onClick={() => validCustom && void run({ action: "reject", count: Math.min(customN, total) }, `cust-rej-${customN}`)}
            >
              {armed === `cust-rej-${customN}` ? `reject ${Math.min(customN, total)}?` : "reject n"}
            </Btn>
          </form>
        </>
      )}
      {entries.map((entry) => (
        <div class="req" key={entry.id}>
          <input
            type="checkbox"
            class="wl-chk"
            aria-label={`select ${entry.email}`}
            checked={selSet.has(entry.id)}
            onChange={() => toggle(entry.id)}
          />
          <span class="who">
            <span class="nm">{entry.email}</span>
            <span class="sub">
              {entry.name ? `${entry.name} · ` : ""}joined {ago(entry.created_at)}
            </span>
          </span>
          <span class="keys">
            <Btn danger disabled={busy} label={`reject ${entry.email}`} onClick={() => void run({ action: "reject", ids: [entry.id] })}>
              reject
            </Btn>
            <Btn primary disabled={busy} label={`approve ${entry.email}`} onClick={() => void run({ action: "approve", ids: [entry.id] })}>
              approve
            </Btn>
          </span>
        </div>
      ))}
      {data.next && (
        <div class="wl-bar">
          <Btn disabled={loadingMore} onClick={() => void more()}>
            {loadingMore ? "loading…" : `load more (${total - entries.length} left)`}
          </Btn>
        </div>
      )}
      {err && (
        <p class="neg" role="alert">
          {err}
        </p>
      )}
    </Pane>
  );
}

function PendingRequests() {
  const list = accessRequests.value ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");

  const decided = <T extends AccessRequestsResponse>(r: ApiResult<T>): r is Extract<ApiResult<T>, { ok: true }> => {
    setBusy(null);
    if (!r.ok) {
      setErr(r.status === 0 ? "an internet connection is required." : r.message);
      return false;
    }
    setErr("");
    accessRequests.value = r.data.requests;
    return true;
  };
  const approve = async (req: AccessRequest) => {
    setBusy(req.id);
    const r = await api<AccessApproveResponse>("POST", `/admin/access-requests/${req.id}/approve`);
    if (!decided(r)) return;
    allowlistCache.value = r.data.allowlist;
    say(`${req.email} approved`);
  };
  const reject = async (req: AccessRequest) => {
    setBusy(req.id);
    if (decided(await api<AccessRequestsResponse>("POST", `/admin/access-requests/${req.id}/reject`))) say(`${req.email} rejected`);
  };

  if (!list.length && !err) return null;
  return (
    <Pane title={`waiting for approval (${list.length})`}>
      {list.map((req) => (
        <div class="req" key={req.id}>
          <span class="ini" aria-hidden="true">
            {monogram(req.name)}
          </span>
          <span class="who">
            <span class="nm">{req.name}</span>
            <span class="sub">{req.email}</span>
            <span class="sub">
              invited by {req.invited_by_name}, {ago(req.created_at)}
            </span>
          </span>
          <span class="keys">
            <Btn danger disabled={busy === req.id} label={`reject ${req.email}`} onClick={() => void reject(req)}>
              reject
            </Btn>
            <Btn primary disabled={busy === req.id} label={`approve ${req.email}`} onClick={() => void approve(req)}>
              approve
            </Btn>
          </span>
        </div>
      ))}
      {err && (
        <p class="neg" role="alert">
          {err}
        </p>
      )}
    </Pane>
  );
}

type Access = ReturnType<typeof useAccess>;

/**
 * Who can sign in, and changing it. Talks to the server directly (it needs a connection):
 * the allowlist isn't part of the offline data.
 */
function useAccess() {
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const failed = (r: { status: number; message: string }) => setErr(r.status === 0 ? "managing access needs a connection." : r.message);

  useEffect(() => {
    void api<Allowlist>("GET", "/admin/allowlist").then((r) => (r.ok ? (allowlistCache.value = r.data) : failed(r)));
  }, []);

  const allow = async (e: Event) => {
    e.preventDefault();
    const v = rules.email(email);
    if (!v.ok) return setErr(v.error);
    setBusy(true);
    const r = await api<Allowlist>("POST", "/admin/allowlist", { email: v.value });
    setBusy(false);
    if (!r.ok) return failed(r);
    allowlistCache.value = r.data;
    void loadRequests();
    setEmail("");
    setErr("");
    say(`${v.value} can sign in now`);
  };

  const remove = async (address: string) => {
    if (confirm !== address) return setConfirm(address);
    setConfirm(null);
    setBusy(true);
    const r = await api<Allowlist>("DELETE", `/admin/allowlist/${encodeURIComponent(address)}`);
    setBusy(false);
    if (!r.ok) return failed(r);
    allowlistCache.value = r.data;
    setErr("");
    say(`${address} removed and signed out`);
  };

  return { list: allowlistCache.value, email, setEmail, err, busy, confirm, allow, remove };
}

function AllowPane({ access }: { access: Access }) {
  return (
    <Pane title="allow someone">
      <p class="dim">lets a google account sign in straight away, no approval needed.</p>
      <form onSubmit={access.allow} class="add-row">
        <label class="sr" for="allow">
          google account to allow
        </label>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Field id="allow" value={access.email} placeholder="friend@gmail.com" inputMode="email" autoCapitalize="off" autocomplete="off" spellcheck={false} maxLength={254} enterKeyHint="done" onInput={(e) => access.setEmail((e.target as HTMLInputElement).value)} />
        </div>
        <Btn type="submit" disabled={access.busy}>
          allow
        </Btn>
      </form>
      <div class="err" role="alert">
        {access.err}
      </div>
    </Pane>
  );
}

/** "you", a name we know, or the address itself. */
function adminName(email: string): string {
  if (email === me.value?.email) return "you";
  return appUsers.value.find((u) => u.email === email)?.name ?? email;
}

function WhoPane({ access }: { access: Access }) {
  const { list, err, busy, confirm, remove } = access;
  return (
    <Pane title={list ? `who can sign in (${list.admins.length + list.allowed.length})` : "who can sign in"}>
      {list === null ? (
        !err && <p class="dim">loading…</p>
      ) : (
        <div class="access">
          {list.admins.map((a) => (
            <div class="kv person" key={`admin:${a}`}>
              <span class="ini you" aria-hidden="true">
                {a.slice(0, 2).toUpperCase()}
              </span>
              <span class="ell">
                {a}
                <span class="sub">always allowed</span>
              </span>
              <span class="r">
                <span class="tagk">admin</span>
              </span>
            </div>
          ))}
          {list.allowed.map((a) => {
            const armed = confirm === a.email;
            return (
              <div class="kv person" key={a.email}>
                <span class="ini" aria-hidden="true">
                  {a.email.slice(0, 2).toUpperCase()}
                </span>
                <span class="ell">
                  {a.email}
                  <span class="sub ell">
                    {armed ? "they will be signed out right away" : `added${a.added_by ? ` by ${adminName(a.added_by)}` : ""}, ${dayLabel(dayOf(a.created_at))}`}
                  </span>
                </span>
                <span class="r">
                  <Btn danger={armed} quiet={!armed} armed={armed} class={armed ? "" : "glyph"} disabled={busy} label={`remove ${a.email}`} onClick={() => void remove(a.email)}>
                    {armed ? "remove?" : "×"}
                  </Btn>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </Pane>
  );
}
