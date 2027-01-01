import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { AccessApproveResponse, AccessRequest, AccessRequestsResponse, Allowlist } from "../../../shared/api";
import * as rules from "../../../shared/rules";
import { accessRequests, loadRequests } from "../store/access";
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
  const reqs = accessRequests.value;
  // Someone may have asked since the last check.
  useEffect(() => {
    void loadRequests();
    void searchUsers("");
  }, []);
  return (
    <div class="screen admin">
      <main class="scroll banded" ref={scrollRef}>
        <Band path="~/admin" title="admin" backTo="/" right={<Status />}>
          <div class="band-sub">{reqs ? waiting(reqs.length) : "who can sign in"}</div>
        </Band>
        {desk.value ? (
          // Desktop: the lists on the left, the ways to let someone in on the right.
          <div class="cols">
            <div>
              <PendingRequests />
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
            <InviteLinkPane />
            <AllowPane access={access} />
            <WhoPane access={access} />
          </>
        )}
      </main>
    </div>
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
