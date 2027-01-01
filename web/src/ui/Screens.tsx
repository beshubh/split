import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { AccessApproveResponse, AccessRequest, AccessRequestsResponse, Activity, Allowlist, Expense, InvitePreview, MePatch, OAuthGrant, OAuthGrantsResponse } from "../../../shared/api";
import { APP_NAME } from "../../../shared/constants";
import { formatInvite, normalizeInvite } from "../../../shared/invite";
import { describeActivity } from "../../../shared/activity";
import { formatMoney } from "../../../shared/money";
import * as rules from "../../../shared/rules";
import { addMember, joinInvite, previewInvite, removeMember, rotateInvite, updateGroup, updateMe } from "../store/actions";
import { api, type ApiResult } from "../store/api";
import { settleConflict } from "../store/outbox";
import { sessionReady } from "../store/session";
import { cachedActivity, signOut, syncNow } from "../store/sync";
import { appUsers, conflicts, groups, groupView, me, memberName, members, outboxCount, say } from "../store/state";
import { copy, DevSignIn, InviteLinkPane } from "./Access";
import { Band, Btn, Empty, Field, Logo, Money, Pane, Rule, Status, Top } from "./components";
import { dayLabel } from "./format";
import { canPrompt, installHint, iosBrowser, isIos, openInstall, promptInstall, standalone } from "./install";
import { IosInstallSteps } from "./InstallSheet";
import { GroupPending, useGroup } from "./loading";
import { groupHue, monogram } from "./look";
import { navigate, scrollRef } from "./router";
import { suggest } from "./suggest";
import { refreshUsers } from "../store/users";


export function InfoScreen({ gid }: { gid: string }) {
  const { v, state } = useGroup(gid);
  const [newName, setNewName] = useState("");
  const [rename, setRename] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [showCode, setShowCode] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [leave, setLeave] = useState<"blocked" | "confirm" | null>(null);
  // Who's on the app changes rarely, but fetch it fresh whenever this screen opens.
  useEffect(() => void refreshUsers(true), []);
  if (!v) return <GroupPending state={state} />;
  const g = v.group;
  const cur = g.currency;
  const link = g.invite_code ? `${location.origin}/join/${g.invite_code}` : "";
  /** A name, or (with userId) someone on the app, added with their account. */
  const addNamed = (name: string, userId: string | null = null) => {
    const n = rules.memberName(name.slice(0, 40));
    if (!n.ok) return setErr(`name: ${n.error}`);
    if (v.active.length >= 50) return setErr("a group can have at most 50 people");
    addMember(gid, n.value, userId);
    setNewName("");
    setErr("");
  };
  const typed = newName.trim().toLowerCase();
  const found = suggest(gid, groups.value, members.value, appUsers.value, me.value?.id ?? null, newName, typed ? { users: 5, names: 4 } : { users: 3, names: 3 });
  const add = (e: Event) => {
    e.preventDefault();
    // Typing someone's exact email adds them as themselves; anything else is a name.
    const exact = found.users.find((s) => s.kind === "user" && s.email.toLowerCase() === typed);
    if (exact?.kind === "user") addNamed(exact.name, exact.id);
    else addNamed(newName);
  };
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band hue={groupHue(gid)} path={`~/groups/${g.name}/`} title="people" backTo={`/g/${gid}`} right={<Status />}>
          <div class="hero invite-box">
            <span class="say">invite with a link</span>
            {g.invite_code ? (
              <>
                <Btn quiet class="code-toggle" expanded={showCode} onClick={() => setShowCode(!showCode)}>
                  {showCode ? "hide code" : "show code"}
                </Btn>
                <span class="url ell">{link.replace(/^https?:\/\//, "")}</span>
                <div class="ib-actions">
                  {"share" in navigator ? (
                    <Btn
                      class="go"
                      onClick={() => navigator.share({ title: `join ${g.name} on ${APP_NAME}`, text: `join "${g.name}" on ${APP_NAME}. code ${formatInvite(g.invite_code)}`, url: link }).catch(() => undefined)}
                    >
                      share invite link
                    </Btn>
                  ) : (
                    <Btn class="go" onClick={() => copy(link, "link")}>
                      copy invite link
                    </Btn>
                  )}
                  {"share" in navigator && (
                    <Btn class="ghost" label="copy link" onClick={() => copy(link, "link")}>
                      copy
                    </Btn>
                  )}
                </div>
                {showCode && (
                  <div class="ib-code">
                    <span class="code" aria-label={`invite code ${formatInvite(g.invite_code).split("").join(" ")}`}>
                      {formatInvite(g.invite_code)}
                    </span>
                    <Btn class="ghost" label="copy code" onClick={() => copy(formatInvite(g.invite_code), "code")}>
                      copy
                    </Btn>
                    <Btn class="ghost" onClick={() => rotateInvite(gid)}>
                      new code
                    </Btn>
                  </div>
                )}
              </>
            ) : (
              <span class="url">{g.version > 0 ? "making a new code…" : "waiting for the server…"}</span>
            )}
          </div>
        </Band>
        {/* Desktop: two columns, the people boxed on the left and the settings on the right. */}
        <div class="cols">
          <Pane title={`people (${v.active.length})`}>
            {v.active.map((m) => {
              const b = v.bal[m.id] ?? 0;
              const you = m.id === g.my_member_id;
              return (
                <div class="kv person" key={m.id}>
                  <span class={`ini${you ? " you" : ""}`} aria-hidden="true">
                    {monogram(m.name)}
                  </span>
                  <span class="ell">
                    {you ? `you (${m.name})` : m.name}
                    {m.user_id === null && <span class="tagk dim-tag">not joined</span>}
                  </span>
                  <span class="r">
                    {b === 0 ? <span class="dim">settled</span> : <Money v={b} cur={cur} sign />}
                    {b === 0 && !you && (
                      <Btn
                        danger
                        class={confirmRemove === m.id ? "" : "glyph"}
                        armed={confirmRemove === m.id}
                        label={`remove ${m.name}`}
                        onClick={() => {
                          if (confirmRemove !== m.id) return setConfirmRemove(m.id);
                          setConfirmRemove(null);
                          removeMember(gid, m.id);
                        }}
                      >
                        {confirmRemove === m.id ? "remove?" : "×"}
                      </Btn>
                    )}
                  </span>
                </div>
              );
            })}
            <form onSubmit={add} class="add-row">
              <label class="sr" for="addname">
                add someone by name
              </label>
              <div style={{ flex: 1 }}>
                <Field
                  id="addname"
                  value={newName}
                  maxLength={254}
                  placeholder="+ add someone"
                  enterKeyHint="done"
                  autocomplete="off"
                  autoCapitalize="off"
                  spellcheck={false}
                  onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
                />
              </div>
              <Btn type="submit">add</Btn>
            </form>
            {found.users.length > 0 && (
              <ul class="on-app" aria-label="people on split">
                {found.users.map(
                  (s) =>
                    s.kind === "user" && (
                      <li key={s.id}>
                        <button type="button" class="person-pick" aria-label={`add ${s.name}, ${s.email}`} onClick={() => addNamed(s.name, s.id)}>
                          <span class="ini" aria-hidden="true">
                            {monogram(s.name)}
                          </span>
                          <span class="ell">
                            <span class="nm">{s.name}</span>
                            <span class="sub">{s.email}</span>
                          </span>
                          <span class="plus" aria-hidden="true">
                            +
                          </span>
                        </button>
                      </li>
                    ),
                )}
              </ul>
            )}
            {found.names.length > 0 && (
              <div class="suggest" role="group" aria-label="names from your other groups, not on split">
                <span class="k">not on split</span>
                {found.names.map((s) => (
                  <button type="button" class="pick" key={s.name} aria-label={`add ${s.name}`} onClick={() => addNamed(s.name)}>
                    + {s.name}
                  </button>
                ))}
              </div>
            )}
            <div class="err" role="alert">
              {err}
            </div>
          </Pane>
          <div class="cols-side">
            <Rule label="group settings" />
            <nav class="menu" aria-label="group settings">
              {rename === null ? (
                <Btn class="mrow" onClick={() => setRename(g.name)}>
                  <span>rename</span>
                  <span class="v ell">{g.name}</span>
                  <span class="chev" aria-hidden="true">
                    &gt;
                  </span>
                </Btn>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = rules.groupName(rename);
                    if (!n.ok) return setErr(`name: ${n.error}`);
                    updateGroup(gid, { name: n.value });
                    setRename(null);
                    setErr("");
                  }}
                  class="add-row mform"
                >
                  <div style={{ flex: 1 }}>
                    <Field value={rename} maxLength={60} aria-label="group name" autoFocus onInput={(e) => setRename((e.target as HTMLInputElement).value)} />
                  </div>
                  <Btn type="submit" primary>
                    save
                  </Btn>
                  <Btn class="glyph" label="cancel rename" onClick={() => setRename(null)}>
                    ×
                  </Btn>
                </form>
              )}
              <Btn class="mrow" href={`/g/${gid}/activity`}>
                <span>history</span>
                <span class="v" />
                <span class="chev" aria-hidden="true">
                  &gt;
                </span>
              </Btn>
              <Btn class="mrow" onClick={() => updateGroup(gid, { archived: g.archived_at === null })}>
                <span>{g.archived_at === null ? "archive" : "unarchive"}</span>
                <span class="v">{g.archived_at === null ? "hide from home" : "archived"}</span>
                <span class="chev" />
              </Btn>
              <Btn
                class="mrow neg-row"
                armed={leave === "confirm"}
                expanded={v.mine !== 0 ? leave === "blocked" : undefined}
                onClick={() => {
                  if (v.mine !== 0) return setLeave(leave === "blocked" ? null : "blocked");
                  if (leave !== "confirm") return setLeave("confirm");
                  removeMember(gid, g.my_member_id);
                  navigate("/", { replace: true, back: true });
                }}
              >
                <span>{leave === "confirm" ? `yes, leave ${g.name}` : "leave group"}</span>
                <span class="v" />
                <span class="chev" />
              </Btn>
              {leave === "blocked" && (
                <div class="leave-why" role="status">
                  <span>
                    {v.mine < 0 ? "you owe " : "you're owed "}
                    <Money v={Math.abs(v.mine)} cur={cur} />
                    {` in ${g.name}. settle up before you leave.`}
                  </span>
                  <Btn primary href={`/g/${gid}/settle`}>
                    settle up
                  </Btn>
                </div>
              )}
            </nav>
          </div>
        </div>
      </main>
    </div>
  );
}

const activityCache = new Map<string, { items: Activity[]; next: number | null }>();

export function ActivityScreen({ gid }: { gid: string }) {
  const { v, state: gs } = useGroup(gid);
  const cachedInit = activityCache.get(gid);
  const [items, setItems] = useState<Activity[] | null>(cachedInit?.items ?? null);
  const [next, setNext] = useState<number | null>(cachedInit?.next ?? null);
  const [state, setState] = useState<"idle" | "loading" | "offline">("idle");
  const load = async (before: number | null) => {
    setState("loading");
    const r = await cachedActivity(gid, before, (cached) => {
      if (!activityCache.has(gid)) activityCache.set(gid, { items: cached, next: null });
      setItems((cur) => cur ?? cached);
    });
    if (!r) return setState("offline");
    setItems((cur) => {
      const merged = before === null ? r.items : [...(cur ?? []), ...r.items];
      activityCache.set(gid, { items: merged, next: r.next_before });
      return merged;
    });
    setNext(r.next_before);
    setState("idle");
  };
  useEffect(() => void load(null), [gid]);
  if (!v) return <GroupPending state={gs} />;
  const name = (id: string) => memberName(v, id);
  let day = "";
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band hue={groupHue(gid)} path={`~/groups/${v.group.name}/`} title="history" backTo={`/g/${gid}/info`} right={<Status />} />
        {items === null && <p class="dim">{state === "offline" ? "history needs a connection the first time." : "fetching history…"}</p>}
        {items?.map((a) => {
          const d = new Date(a.created_at);
          const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          const head = key !== day;
          day = key;
          return (
            <div key={a.id}>
              {head && <Rule label={dayLabel(key)} />}
              <p>
                <span class="b">{name(a.member_id)}</span> {describeActivity(a, name, v.group.currency)}
              </p>
            </div>
          );
        })}
        {items && state === "offline" && <p class="dim">offline: showing what was saved.</p>}
        {next !== null && (
          <Btn onClick={() => load(next)} disabled={state === "loading"}>
            older
          </Btn>
        )}
      </main>
    </div>
  );
}

/**
 * On iPhone an invite link opens in Safari, but the home-screen app has its own storage and sign-in.
 * So Safari shows the code to type into the app.
 */
function IosCode({ code }: { code: string | null }) {
  if (!code || !isIos || standalone) return null;
  return (
    <div class="card" style={{ margin: "16px 0" }}>
      <p class="dim" style={{ marginTop: 0 }}>
        added {APP_NAME} to your home screen? it keeps its own sign-in. open it, tap join, and type:
      </p>
      <div class="code" aria-label={`invite code ${formatInvite(code).split("").join(" ")}`}>
        {formatInvite(code)}
      </div>
      <Btn onClick={() => void navigator.clipboard?.writeText(formatInvite(code)).then(() => say("code copied"))}>copy code</Btn>
    </div>
  );
}

/** "signed in as …" and a way to switch, coming back to the same invite. */
function SignedInAs({ back }: { back: string }) {
  const [warn, setWarn] = useState(false);
  const user = me.value;
  if (!user) return null;
  const pending = outboxCount.value;
  return (
    <>
      <p class="dim signed-in">
        joining as <span class="b fg">{user.name}</span>
        <br />
        signed in as {user.email}
      </p>
      {warn && (
        <p class="neg">
          {pending} change{pending > 1 ? "s haven't" : " hasn't"} synced. switching accounts deletes {pending > 1 ? "them" : "it"} from this device.
        </p>
      )}
      <div>
        <Btn
          quiet={!warn}
          danger={warn}
          armed={warn}
          onClick={() => {
            if (pending > 0 && !warn) return setWarn(true);
            void signOut(back);
          }}
        >
          {warn ? "switch anyway" : "use another account"}
        </Btn>
      </div>
    </>
  );
}

/** The group you're about to join, in its colour. */
function InviteCard({ preview, lead }: { preview: InvitePreview; lead: string }) {
  const n = preview.group.member_count;
  return (
    <div class="invite-card" style={{ "--g": groupHue(preview.group.id) }}>
      <div class="k">{lead}</div>
      <h2>{preview.group.name}</h2>
      <div class="ppl">
        {n} {n === 1 ? "person is" : "people are"} in it
      </div>
    </div>
  );
}

export function JoinScreen({ code }: { code?: string }) {
  const [typed, setTyped] = useState("");
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const normalized = code ? normalizeInvite(code) : null;
  const [state, setState] = useState<"idle" | "loading" | "joining" | "opening">(normalized ? "loading" : "idle");
  const [claim, setClaim] = useState<string | null>(null);

  useEffect(() => {
    if (!code) return;
    if (!normalized) return setErr("that code doesn't look right: it's 10 letters and numbers.");
    let live = true;
    void (async () => {
      // The preview is for the account the server sees: make sure this device agrees first.
      await sessionReady;
      const r = await previewInvite(normalized);
      if (!live) return;
      setState("idle");
      if (r.ok) setPreview(r.data);
      else setErr(r.status === 0 ? "joining needs a connection. try again when you're online." : r.status === 404 ? "no group has that code. it may have been replaced." : r.message);
    })();
    return () => {
      live = false;
    };
  }, [code]);

  /** Opens the group once it's on this device: a fresh join or device may not have synced it yet. */
  const open = async (gid: string) => {
    setState("opening");
    setErr("");
    for (let i = 0; i < 3 && !groups.value[gid]; i++) await syncNow();
    if (groups.value[gid]) return navigate(`/g/${gid}`, { replace: true });
    setState("idle");
    setErr(navigator.onLine ? "you're in, but the group hasn't loaded yet. try again in a moment." : "you're in. the group will load when you're back online.");
  };

  const join = async () => {
    if (!normalized || !preview) return;
    setState("joining");
    setErr("");
    const r = await joinInvite(normalized, claim);
    if (!r.ok) {
      setState("idle");
      return setErr(r.status === 0 ? "joining needs a connection. try again when you're online." : r.message);
    }
    // Joined on the server. From here on this screen is "you're in": a retry only opens it.
    setPreview({ ...preview, already_member: true });
    await open(r.data.group_id);
  };

  const back = code ? `/join/${normalized ?? code}` : "/join";

  if (code && state === "loading") {
    return (
      <div class="screen">
        <Top title="join" backTo="/" />
        <main class="scroll">
          <p class="dim">looking up the invite…</p>
        </main>
      </div>
    );
  }

  if (code && preview) {
    if (preview.already_member) {
      return (
        <div class="screen">
          <Top title="join" backTo="/" />
          <main class="scroll">
            <InviteCard preview={preview} lead="you're already in" />
            <SignedInAs back={back} />
            <div class="err" role="alert">
              {err}
            </div>
            <Btn primary class="wide" onClick={() => void open(preview.group.id)} disabled={state === "opening"}>
              {state === "opening" ? "opening…" : "open it"}
            </Btn>
          </main>
        </div>
      );
    }
    return (
      <div class="screen">
        <Top title="join" backTo="/" />
        <main class="scroll">
          <InviteCard preview={preview} lead="you're invited to" />
          <SignedInAs back={back} />
          <IosCode code={normalized} />
          {preview.unclaimed.length > 0 && (
            <>
              <Rule label="are you one of these?" />
              <p class="dim">pick your name to keep what's already been added for you.</p>
              <div class="chips" role="radiogroup" aria-label="your name">
                {preview.unclaimed.map((u) => (
                  <button type="button" key={u.id} role="radio" aria-checked={claim === u.id} class={`pick${claim === u.id ? " on" : ""}`} onClick={() => setClaim(u.id)}>
                    {u.name}
                  </button>
                ))}
                <button type="button" role="radio" aria-checked={claim === null} class={`pick${claim === null ? " on" : ""}`} onClick={() => setClaim(null)}>
                  i'm new
                </button>
              </div>
            </>
          )}
          <div class="err" role="alert">
            {err}
          </div>
          <Btn primary class="wide" onClick={join} disabled={state === "joining" || state === "opening"}>
            {state === "joining" ? "joining…" : state === "opening" ? "opening…" : `join ${preview.group.name}`}
          </Btn>
        </main>
      </div>
    );
  }

  return (
    <div class="screen">
      <Top title="join a group" backTo="/" />
      <main class="scroll">
        <p class="dim">type the code from the invite, or paste the link. on iPhone the link may open in safari: the code works here.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = normalizeInvite(typed);
            if (!n) return setErr("that code doesn't look right: it's 10 letters and numbers.");
            navigate(`/join/${n}`);
          }}
        >
          <label class="f" for="code">
            invite code or link <span class="dim">(XXXXX-XXXXX)</span>
          </label>
          <Field
            id="code"
            big
            value={typed}
            placeholder="XXXXX-XXXXX"
            autoCapitalize="characters"
            autocomplete="off"
            spellcheck={false}
            autoFocus
            enterKeyHint="go"
            onInput={(e) => {
              const v = (e.target as HTMLInputElement).value;
              // A pasted link stays as typed; a code reads better in capitals.
              setTyped(v.includes("/") ? v : v.toUpperCase());
            }}
          />
          <div class="err" role="alert">
            {err}
          </div>
          <Btn primary type="submit">
            look up
          </Btn>
        </form>
      </main>
    </div>
  );
}

export function MeScreen() {
  const user = me.value;
  const [name, setName] = useState(user?.name ?? "");
  const [upi, setUpi] = useState(user?.upi_id ?? "");
  const [err, setErr] = useState("");
  const [confirmOut, setConfirmOut] = useState(false);
  if (!user) return null;
  const pending = outboxCount.value;
  // Older cached profiles predate the setting: on.
  const emails = user.email_notifications ?? true;
  const save = (e: Event) => {
    e.preventDefault();
    const n = rules.userName(name);
    if (!n.ok) return setErr(`name: ${n.error}`);
    const u = rules.upiId(upi);
    if (!u.ok) return setErr(u.error);
    const patch: MePatch = {};
    if (n.value !== user.name) patch.name = n.value;
    if (u.value !== user.upi_id) patch.upi_id = u.value;
    if (Object.keys(patch).length) updateMe(patch);
    setErr("");
    say("saved");
  };
  const out = async () => {
    if (pending && !confirmOut) return setConfirmOut(true);
    await signOut();
  };
  const hint = installHint.value;
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band path="~/me" title={user.name} backTo="/" right={<Status />}>
          <div class="id-row">
            <span class="ini big" aria-hidden="true">
              {monogram(user.name)}
            </span>
            <span class="ell">{user.email}</span>
          </div>
        </Band>
        <Pane title="profile">
          <form onSubmit={save}>
            <label class="f" for="myname">
              name
            </label>
            <Field id="myname" value={name} maxLength={80} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
            <label class="f" for="upi">
              upi id
            </label>
            <Field id="upi" value={upi} placeholder="name@bank" inputMode="email" autoCapitalize="off" onInput={(e) => setUpi((e.target as HTMLInputElement).value)} />
            <div class="err" role="alert">
              {err}
            </div>
            <Btn primary class="wide" type="submit">
              save
            </Btn>
          </form>
        </Pane>
        <Pane title="emails">
          <button
            type="button"
            class="kv sw"
            role="switch"
            aria-checked={emails}
            onClick={() => {
              updateMe({ email_notifications: !emails });
              say(emails ? "emails off" : "emails on");
            }}
          >
            <span>
              <span class="nm">email notifications</span>
              <span class="sub">when you're added to a group or an expense, at most every 15 min</span>
            </span>
            <span class="sw-k" aria-hidden="true">
              [{emails ? "on" : "off"}]
            </span>
          </button>
        </Pane>
        <InviteLinkPane />
        <ConnectedApps />
        {!standalone && hint && (
          <Pane title="app">
            {hint === "android" && canPrompt() ? (
              <Btn primary class="wide" onClick={() => promptInstall()}>
                install split
              </Btn>
            ) : (
              <Btn class="wide" onClick={openInstall}>
                install split
              </Btn>
            )}
          </Pane>
        )}
        <Pane title="account">
          {confirmOut && (
            <p class="neg">
              {pending} change{pending > 1 ? "s haven't" : " hasn't"} reached the server yet. signing out deletes {pending > 1 ? "them" : "it"} from this device.
            </p>
          )}
          <Btn danger armed={confirmOut} class="wide" onClick={out}>
            {confirmOut ? "sign out anyway" : "sign out"}
          </Btn>
        </Pane>
        <p class="note foot-links">
          <a href="/privacy">privacy policy</a>
        </p>
      </main>
    </div>
  );
}

/**
 * Apps connected over OAuth (Claude, ChatGPT…: the MCP server), each disconnectable. Fetched
 * live: hidden offline, and when there are none.
 */
function ConnectedApps() {
  const [grants, setGrants] = useState<OAuthGrant[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const load = () => void api<OAuthGrantsResponse>("GET", "/oauth/grants").then((r) => r.ok && setGrants(r.data.grants));
  useEffect(load, []);
  if (!grants.length) return null;
  const revoke = async (g: OAuthGrant) => {
    if (confirm !== g.id) return setConfirm(g.id);
    setConfirm(null);
    const r = await api("DELETE", `/oauth/grants/${g.id}`);
    if (!r.ok && r.status !== 404) return say(r.status === 0 ? "disconnecting needs a connection" : r.message);
    say(`${g.client_name} disconnected`);
    load();
  };
  return (
    <Pane title="connected apps">
      {grants.map((g) => (
        <div class="kv person" key={g.id}>
          <span>
            <span class="nm">{g.client_name}</span>
            <span class="sub">
              {g.scope === "read" ? "read only" : "read & write"} · used {dayLabel(new Date(g.last_used_at).toISOString().slice(0, 10))}
            </span>
          </span>
          <span class="r">
            <Btn danger armed={confirm === g.id} label={`disconnect ${g.client_name}`} onClick={() => void revoke(g)}>
              {confirm === g.id ? "disconnect?" : "disconnect"}
            </Btn>
          </span>
        </div>
      ))}
    </Pane>
  );
}

/** Dedicated admin screen at /admin (linked from Home for admins only). */
export function AdminScreen() {
  const user = me.value;
  if (!user?.is_admin) {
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
  return (
    <div class="screen">
      <main class="scroll banded" ref={scrollRef}>
        <Band path="~/admin" title="admin" backTo="/" right={<Status />}>
          <div class="band-sub">who can sign in</div>
        </Band>
        <PendingRequests />
        <InviteLinkPane />
        <AccessSection />
      </main>
    </div>
  );
}

const allowlistCache = signal<Allowlist | null>(null);
const requestsCache = signal<AccessRequest[]>([]);

function loadRequests() {
  void api<AccessRequestsResponse>("GET", "/admin/access-requests").then((r) => r.ok && (requestsCache.value = r.data.requests));
}

function PendingRequests() {
  const list = requestsCache.value;
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    loadRequests();
    const onShow = () => document.visibilityState === "visible" && loadRequests();
    document.addEventListener("visibilitychange", onShow);
    addEventListener("focus", onShow);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      removeEventListener("focus", onShow);
    };
  }, []);

  const decided = <T extends AccessRequestsResponse>(r: ApiResult<T>): r is Extract<ApiResult<T>, { ok: true }> => {
    setBusy(null);
    if (!r.ok) {
      setErr(r.status === 0 ? "an internet connection is required." : r.message);
      return false;
    }
    setErr("");
    requestsCache.value = r.data.requests;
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
    <Pane title={`pending requests (${list.length})`}>
      {list.map((req) => (
        <div class="kv person" key={req.id}>
          <span>
            <span class="nm">{req.name}</span>
            <span class="sub">
              {req.email} · invited by {req.invited_by_name}
            </span>
          </span>
          <span class="r">
            <Btn primary disabled={busy === req.id} label={`approve ${req.email}`} onClick={() => void approve(req)}>
              approve
            </Btn>
            <Btn danger disabled={busy === req.id} label={`reject ${req.email}`} onClick={() => void reject(req)}>
              reject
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

/**
 * Admins only: who can sign in. Talks to the server directly (it needs a connection):
 * the allowlist isn't part of the offline data.
 */
function AccessSection() {
  const list = allowlistCache.value;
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
    loadRequests();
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

  return (
    <>
      <Pane title="allow someone">
        <form onSubmit={allow} class="add-row">
          <label class="sr" for="allow">
            google account to allow
          </label>
          <div style={{ flex: 1 }}>
            <Field id="allow" value={email} placeholder="friend@gmail.com" inputMode="email" autoCapitalize="off" autocomplete="off" spellcheck={false} maxLength={254} enterKeyHint="done" onInput={(e) => setEmail((e.target as HTMLInputElement).value)} />
          </div>
          <Btn type="submit" primary disabled={busy}>
            allow
          </Btn>
        </form>
        <div class="err" role="alert">
          {err}
        </div>
      </Pane>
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
                <span class="ell">{a}</span>
                <span class="r">
                  <span class="tagk">admin</span>
                </span>
              </div>
            ))}
            {list.allowed.map((a) => (
              <div class="kv person" key={a.email}>
                <span class="ini" aria-hidden="true">
                  {a.email.slice(0, 2).toUpperCase()}
                </span>
                <span class="ell">{a.email}</span>
                <span class="r">
                  <Btn
                    danger
                    class={confirm === a.email ? "" : "glyph"}
                    armed={confirm === a.email}
                    disabled={busy}
                    label={`remove ${a.email}`}
                    onClick={() => void remove(a.email)}
                  >
                    {confirm === a.email ? "remove?" : "×"}
                  </Btn>
                </span>
              </div>
            ))}
          </div>
        )}
      </Pane>
    </>
  );
}

export function LoginScreen({ next }: { next: string }) {
  const params = new URLSearchParams(location.search);
  const error = params.get("error");
  const notInvited = error === "not_invited";
  const rejected = (params.get("email") ?? "").slice(0, 254);
  return (
    <div class="screen">
      <main class="scroll" style={{ paddingTop: "calc(var(--safe-top) + 15vh)" }}>
        <div class="wrap">
          <Logo />
          <p>split expenses with friends.</p>
          <p class="dim">works offline. settles in the fewest payments.</p>
          <IosCode code={normalizeInvite(next.match(/^\/join\/([^/?#]+)/)?.[1] ?? "")} />
          {notInvited ? (
            <div role="alert" class="not-invited">
              <p class="neg">
                {rejected ? (
                  <>
                    <span class="b">{rejected}</span> isn't invited yet.
                  </>
                ) : (
                  "that google account isn't invited yet."
                )}
              </p>
              <p class="dim">
                {APP_NAME} is invite-only. signed in to more than one google account? pick another one below. or ask whoever invited you to add {rejected || "your email"}.
              </p>
            </div>
          ) : (
            error && (
              <p class="neg" role="alert">
                sign-in didn't finish ({error}). try again.
              </p>
            )
          )}
          <div style={{ marginTop: "24px" }}>
            <Btn primary href={`/api/auth/google?next=${encodeURIComponent(next)}`} external>
              {notInvited ? "try another google account" : "sign in with google"}
            </Btn>
          </div>
          <p class="dim" style={{ marginTop: "20px" }}>
            <a href="/privacy">privacy policy</a>
          </p>
          <DevSignIn query={{ next }} />
        </div>
      </main>
    </div>
  );
}

export function InstallScreen() {
  return (
    <div class="screen">
      <Top title="install" backTo="/" />
      <main class="scroll">
        {standalone ? (
          <p>already installed. you're using the app.</p>
        ) : isIos ? (
          <IosInstallSteps browser={iosBrowser ?? "safari"} />
        ) : canPrompt() ? (
          <Btn primary onClick={() => promptInstall()}>
            install app
          </Btn>
        ) : (
          <p class="dim">open your browser menu and choose "install app" or "add to home screen".</p>
        )}
      </main>
    </div>
  );
}

export function ConflictsScreen() {
  const list = conflicts.value;
  return (
    <div class="screen">
      <Top title="conflicts" backTo="/" right={<Status />} />
      <main class="scroll" ref={scrollRef}>
        {list.length === 0 && <Empty art={"  [ok]"}>nothing to sort out.</Empty>}
        {list.map((c) => {
          const v = groupView(c.group_id).value;
          const cur = v?.group.currency ?? "INR";
          const who = (id: string) => (v ? memberName(v, id) : "someone");
          const card = (title: string, e: Pick<Expense, "description" | "amount" | "spent_on" | "shares"> | null, gone: string) => (
            <div class="card">
              <h3>{title}</h3>
              {e ? (
                <>
                  <div class="kv">
                    <span class="ell">{e.description || "payment"}</span>
                    <Money v={e.amount} cur={cur} />
                  </div>
                  <div class="dim">{dayLabel(e.spent_on)}</div>
                  {e.shares.map((s) => (
                    <div class="kv dim" key={s.member_id}>
                      <span class="ell">{who(s.member_id)}</span>
                      <span class="num">
                        {s.paid ? `paid ${formatMoney(s.paid, cur, { symbol: false })} ` : ""}
                        {s.owed ? `owes ${formatMoney(s.owed, cur, { symbol: false })}` : ""}
                      </span>
                    </div>
                  ))}
                </>
              ) : (
                <p class="dim">{gone}</p>
              )}
            </div>
          );
          return (
            <section key={c.id} style={{ marginBottom: "24px" }}>
              <Rule label={v?.group.name ?? "group"} />
              <p>{c.message}</p>
              <div class="compare">
                {card("yours", c.mine, "you deleted it")}
                {card("theirs (on the server)", c.theirs && c.theirs.deleted_at === null ? c.theirs : null, c.theirs ? "they deleted it" : "it isn't on the server")}
              </div>
              <div class="actions">
                <Btn primary onClick={() => void settleConflict(c.id, "mine")}>
                  keep mine
                </Btn>
                <Btn onClick={() => void settleConflict(c.id, "theirs")}>keep theirs</Btn>
              </div>
            </section>
          );
        })}
      </main>
    </div>
  );
}

