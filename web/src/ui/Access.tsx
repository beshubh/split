import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { AccessLink, AccessLinkPreview } from "../../../shared/api";
import { ACCESS_LINK_MINUTES, APP_NAME } from "../../../shared/constants";
import * as rules from "../../../shared/rules";
import { accessStatus, activateAccess, cancelAccess } from "../store/access";
import { api } from "../store/api";
import { sessionReady } from "../store/session";
import { me, net, say } from "../store/state";
import { Btn, Field, Logo, Pane, Rule, ThemeBtn } from "./components";
import { navigate } from "./router";

export async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    say(`${what} copied`);
  } catch {
    say(text, 6000);
  }
}

const POLL_MS = 4000;

function useCountdown(until: number | null): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === null) return;
    setNow(Date.now());
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [until]);
  // Never more than a link lasts: the first render can be a moment behind the server.
  return until === null ? 0 : Math.min(ACCESS_LINK_MINUTES * 60_000, Math.max(0, until - now));
}

function mmss(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const local = () => ["localhost", "127.0.0.1"].includes(location.hostname);

const hasSession = () => me.value !== null && net.value !== "signed-out";

export function DevSignIn({ query }: { query: { next: string; invite?: string } }) {
  const [name, setName] = useState("");
  if (!local()) return null;
  return (
    <form
      style={{ marginTop: "32px" }}
      onSubmit={(e) => {
        e.preventDefault();
        const n = name.trim() || "dev";
        location.href = `/api/auth/dev?${new URLSearchParams({ email: `${n.toLowerCase()}@dev.local`, name: n, ...query })}`;
      }}
    >
      <Rule label="local dev" />
      <Field aria-label="dev name" value={name} placeholder="asha" onInput={(e) => setName(e.target instanceof HTMLInputElement ? e.target.value : "")} />
      <Btn type="submit">dev sign in</Btn>
    </form>
  );
}

/** The pages a guest sees before they have access: one pane under the logo. `after` goes below the pane. */
function Gate({ title, children, after }: { title: string; children: ComponentChildren; after?: ComponentChildren }) {
  return (
    <div class="screen">
      <ThemeBtn class="corner" />
      <main class="scroll gate-scroll">
        <div class="gate">
          <Logo big />
          <Pane title={title}>{children}</Pane>
          {after}
        </div>
      </main>
    </div>
  );
}

/** A gate's headline, read out when it changes. The role sits outside, so it stays a heading. */
function Lead({ role, children }: { role: "alert" | "status"; children: ComponentChildren }) {
  return (
    <div role={role}>
      <h1 class="lead">{children}</h1>
    </div>
  );
}

const madeLink = signal<{ userId: string; link: AccessLink } | null>(null);

export function InviteLinkPane() {
  const userId = me.value?.id ?? null;
  const made = madeLink.value;
  const link = made && made.userId === userId ? made.link : null;
  const left = useCountdown(link?.expires_at ?? null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const url = link ? `${location.origin}/invite/${link.token}` : "";
  const make = async () => {
    setBusy(true);
    const r = await api<AccessLink>("POST", "/access-links");
    setBusy(false);
    if (!r.ok) return setErr(r.status === 0 ? "an internet connection is required to create an invite link." : r.message);
    setErr("");
    if (userId !== null) madeLink.value = { userId, link: r.data };
  };
  const share = async () => {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: APP_NAME, text: `join me on ${APP_NAME}`, url });
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return;
      }
    }
    await copy(url, "link");
  };
  return (
    <Pane title="invite someone">
      <p class="dim">
        anyone with the link can ask to join. {me.value?.is_admin ? "you approve them here." : "an admin approves them."} links work for {ACCESS_LINK_MINUTES} minutes.
      </p>
      {link && left > 0 ? (
        <>
          <div class="linkline">
            <p class="url invite-url">{url.replace(/^https?:\/\//, "")}</p>
            <span class="exp" role="timer">
              {mmss(left)} left
            </span>
          </div>
          <div class="actions">
            <Btn primary onClick={() => void share()}>
              share link
            </Btn>
            <Btn onClick={() => void copy(url, "link")}>copy</Btn>
          </div>
        </>
      ) : (
        <>
          {link && <p class="dim">that link has expired.</p>}
          <Btn primary class="wide" disabled={busy} onClick={() => void make()}>
            {link ? "create new link" : "create invite link"}
          </Btn>
        </>
      )}
      {err && (
        <p class="neg" role="alert">
          {err}
        </p>
      )}
    </Pane>
  );
}

type LinkView = { k: "loading" } | { k: "live"; p: AccessLinkPreview } | { k: "expired" } | { k: "missing" } | { k: "offline" };

export function InviteScreen({ token }: { token: string }) {
  const [view, setView] = useState<LinkView>({ k: "loading" });
  useEffect(() => {
    let on = true;
    void api<AccessLinkPreview>("GET", `/access-links/${encodeURIComponent(token)}`).then((r) => {
      if (!on) return;
      if (r.ok) setView({ k: "live", p: r.data });
      else if (r.status === 410) setView({ k: "expired" });
      else if (r.status === 404) setView({ k: "missing" });
      else setView({ k: "offline" });
    });
    return () => {
      on = false;
    };
  }, [token]);
  const left = useCountdown(view.k === "live" ? view.p.expires_at : null);

  if (hasSession()) {
    return (
      <Gate title="invite">
        <h1 class="lead">you already have access to {APP_NAME}.</h1>
        <Btn
          primary
          class="wide"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate("/", { replace: true });
          }}
        >
          open {APP_NAME}
        </Btn>
      </Gate>
    );
  }
  switch (view.k) {
    case "loading":
      return (
        <Gate title="invite">
          <p class="dim">loading invite…</p>
        </Gate>
      );
    case "offline":
      return (
        <Gate title="invite">
          <Lead role="alert">unable to load this invite.</Lead>
          <p class="dim">check your connection and open the link again.</p>
        </Gate>
      );
    case "missing":
      return (
        <Gate title="invite">
          <Lead role="alert">this invite link is invalid.</Lead>
          <p class="dim">ask the person who invited you for a new one.</p>
        </Gate>
      );
    case "expired":
    case "live":
      if (view.k === "expired" || left === 0) {
        return (
          <Gate title="invite">
            <Lead role="alert">this invite link has expired.</Lead>
            <p class="dim">links work for {ACCESS_LINK_MINUTES} minutes. ask the person who invited you for a new one.</p>
          </Gate>
        );
      }
      return (
        <Gate title="invite" after={<DevSignIn query={{ invite: token, next: "/" }} />}>
          <h1 class="lead">
            {view.p.invited_by} invited you to {APP_NAME}.
          </h1>
          <p class="dim">{APP_NAME} keeps track of who paid for what, so your group can settle up.</p>
          <Btn primary class="wide" href={`/api/auth/google?invite=${encodeURIComponent(token)}`} external>
            sign in with google
          </Btn>
          <p class="note">
            an admin approves each new account. {APP_NAME} opens as soon as they do.
          </p>
          <p class="foot" role="timer">
            this link expires in <span class="b fg">{mmss(left)}</span>
          </p>
        </Gate>
      );
    default: {
      const never: never = view;
      return never;
    }
  }
}

type Wait =
  | { k: "checking" }
  | { k: "offline" }
  | { k: "opening" }
  | { k: "pending"; email: string; by: string }
  | { k: "rejected"; email: string }
  | { k: "none" };

export function WaitingScreen() {
  const [wait, setWait] = useState<Wait>({ k: "checking" });
  const [recheck, setRecheck] = useState(0);

  useEffect(() => {
    void sessionReady.then(() => {
      if (hasSession()) navigate("/", { replace: true });
    });
  }, []);

  useEffect(() => {
    let stopped = false;
    let busy = false;
    const check = async () => {
      if (stopped || busy) return;
      busy = true;
      const s = await accessStatus();
      busy = false;
      if (stopped) return;
      if (s.kind === "unreachable") {
        setWait((w) => (w.k === "checking" ? { k: "offline" } : w));
        return;
      }
      const state = s.state;
      switch (state.status) {
        case "approved":
          stopped = true;
          setWait({ k: "opening" });
          await activateAccess();
          location.replace("/");
          return;
        case "pending":
          setWait({ k: "pending", email: state.email, by: state.invited_by });
          return;
        case "rejected":
          stopped = true;
          setWait({ k: "rejected", email: state.email });
          return;
        case "none":
          stopped = true;
          setWait({ k: "none" });
          return;
        default: {
          const never: never = state;
          return never;
        }
      }
    };
    const onShow = () => {
      if (document.visibilityState === "visible") void check();
    };
    void check();
    const t = setInterval(onShow, POLL_MS);
    document.addEventListener("visibilitychange", onShow);
    addEventListener("focus", onShow);
    return () => {
      stopped = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
      removeEventListener("focus", onShow);
    };
  }, [recheck]);

  const another = async () => {
    await cancelAccess();
    navigate("/login", { replace: true });
  };

  switch (wait.k) {
    case "checking":
    case "opening":
      return (
        <Gate title="access">
          <p class="dim" role="status">
            {wait.k === "opening" ? `access approved. opening ${APP_NAME}…` : "checking status…"}
          </p>
        </Gate>
      );
    case "offline":
      return (
        <Gate title="access">
          <Lead role="alert">unable to check while offline.</Lead>
          <Btn class="wide" onClick={() => setRecheck((n) => n + 1)}>
            check now
          </Btn>
        </Gate>
      );
    case "pending":
      return (
        <Gate title="request sent">
          <Lead role="status">waiting for approval.</Lead>
          <ol class="steps">
            <Step done>invited by {wait.by}</Step>
            <Step done>signed in as {wait.email}</Step>
            <Step>approved by an admin</Step>
          </ol>
          <p class="note">{APP_NAME} opens here on its own once you are approved. you can close this page and come back.</p>
          <div class="actions">
            <Btn onClick={() => setRecheck((n) => n + 1)}>check now</Btn>
            <Btn quiet onClick={() => void another()}>
              use another account
            </Btn>
          </div>
        </Gate>
      );
    case "rejected":
      return (
        <Gate title="request closed">
          <Lead role="alert">your request was not approved.</Lead>
          <p class="dim">
            {wait.email} can't sign in to {APP_NAME}. if that was the wrong google account, try another.
          </p>
          <Btn class="wide" onClick={() => void another()}>
            use another account
          </Btn>
        </Gate>
      );
    case "none":
      return (
        <Gate title="access">
          <h1 class="lead">no pending request found.</h1>
          <p class="dim">open an invite link, or sign in with an approved account.</p>
          <Btn primary class="wide" onClick={() => void another()}>
            sign in
          </Btn>
        </Gate>
      );
    default: {
      const never: never = wait;
      return never;
    }
  }
}

function Step({ done, children }: { done?: boolean; children: ComponentChildren }) {
  return (
    <li class={done ? "done" : "now"}>
      <span aria-hidden="true">[{done ? "✓" : " "}]</span>
      <span>
        {children}
        <span class="sr">{done ? ", done" : ", waiting"}</span>
      </span>
    </li>
  );
}

/** Public waitlist signup at /waitlist. */
export function WaitlistScreen() {
  const initialEmail = new URLSearchParams(location.search).get("email")?.slice(0, 254) ?? "";
  const [email, setEmail] = useState(initialEmail);
  const [name, setName] = useState("");
  const [website, setWebsite] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [joined, setJoined] = useState<string | null>(null);

  if (hasSession()) {
    return (
      <Gate title="waitlist">
        <h1 class="lead">you already have access.</h1>
        <p class="dim">no waitlist needed — you're signed in.</p>
        <Btn primary class="wide" href="/">
          open {APP_NAME}
        </Btn>
      </Gate>
    );
  }

  const submit = async (e: Event) => {
    e.preventDefault();
    const v = rules.email(email);
    if (!v.ok) return setErr(v.error);
    setBusy(true);
    setErr("");
    const r = await api<{ ok: true }>("POST", "/waitlist", { email: v.value, name: name.trim().slice(0, 80), website });
    setBusy(false);
    if (!r.ok) return setErr(r.status === 0 ? "an internet connection is required to join the waitlist." : r.message);
    setJoined(v.value);
  };

  if (joined) {
    return (
      <Gate title="waitlist">
        <Lead role="status">you're on the waitlist.</Lead>
        <p class="dim">
          we'll email <span class="b fg">{joined}</span> as soon as your spot opens up. we're letting people in in batches.
        </p>
        <Btn class="wide" href="/login">
          back to sign in
        </Btn>
      </Gate>
    );
  }

  return (
    <Gate title="join the waitlist">
      <h1 class="lead">request early access to {APP_NAME}.</h1>
      <p class="dim">split expenses with friends, works offline, settles in the fewest payments. we approve people in batches.</p>
      <p class="note">enter your google account email — you won't be able to sign in with any other email.</p>
      <form onSubmit={submit} class="wl-form">
        <label class="sr" for="wl-email">
          google account email
        </label>
        <Field
          id="wl-email"
          value={email}
          placeholder="you@gmail.com"
          inputMode="email"
          autoCapitalize="off"
          autocomplete="email"
          spellcheck={false}
          maxLength={254}
          onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
        />
        <label class="sr" for="wl-name">
          your name (optional)
        </label>
        <Field
          id="wl-name"
          value={name}
          placeholder="your name (optional)"
          autocomplete="name"
          maxLength={80}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        <input
          class="hp"
          tabIndex={-1}
          aria-hidden="true"
          autocomplete="off"
          value={website}
          onInput={(e) => setWebsite((e.target as HTMLInputElement).value)}
        />
        <div class="err" role="alert">
          {err}
        </div>
        <Btn primary type="submit" class="wide" disabled={busy}>
          {busy ? "joining…" : "join waitlist"}
        </Btn>
      </form>
      <p class="foot">
        already invited? <a href="/login">sign in</a>
      </p>
    </Gate>
  );
}
