import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { AccessLink, AccessLinkPreview } from "../../../shared/api";
import { ACCESS_LINK_MINUTES, APP_NAME } from "../../../shared/constants";
import { accessStatus, activateAccess, cancelAccess } from "../store/access";
import { api } from "../store/api";
import { sessionReady } from "../store/session";
import { me, net, say } from "../store/state";
import { Btn, Field, Logo, Pane, Rule } from "./components";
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
  return until === null ? 0 : Math.max(0, until - now);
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

function Plain({ children }: { children: ComponentChildren }) {
  return (
    <div class="screen">
      <main class="scroll" style={{ paddingTop: "calc(var(--safe-top) + 15vh)" }}>
        <div class="wrap">
          <Logo />
          {children}
        </div>
      </main>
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
        share a temporary invite link (valid for {ACCESS_LINK_MINUTES} minutes). new users sign in with google and wait for admin approval.
      </p>
      {link && left > 0 ? (
        <div class="codebox">
          <p class="ell b invite-url">{url}</p>
          <p class="dim" role="timer">
            expires in <span class="b fg">{mmss(left)}</span>
          </p>
          <div class="actions">
            <Btn primary onClick={() => void share()}>
              share link
            </Btn>
            <Btn onClick={() => void copy(url, "link")}>copy</Btn>
          </div>
        </div>
      ) : (
        <>
          {link && <p class="dim">invite link expired.</p>}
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
      <Plain>
        <p>you already have access to {APP_NAME}.</p>
        <Btn
          primary
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate("/", { replace: true });
          }}
        >
          open {APP_NAME}
        </Btn>
      </Plain>
    );
  }
  switch (view.k) {
    case "loading":
      return (
        <Plain>
          <p class="dim">loading invite…</p>
        </Plain>
      );
    case "offline":
      return (
        <Plain>
          <p class="neg" role="alert">
            unable to load this invite. check your connection and try again.
          </p>
        </Plain>
      );
    case "missing":
      return (
        <Plain>
          <p class="neg" role="alert">
            this invite link is invalid.
          </p>
          <p class="dim">request a new invite link from an existing member.</p>
        </Plain>
      );
    case "expired":
    case "live":
      if (view.k === "expired" || left === 0) {
        return (
          <Plain>
            <p class="neg" role="alert">
              this invite link has expired.
            </p>
            <p class="dim">invite links are valid for {ACCESS_LINK_MINUTES} minutes. request a new one to continue.</p>
          </Plain>
        );
      }
      return (
        <Plain>
          <p>
            <span class="b">{view.p.invited_by}</span> invited you to {APP_NAME}.
          </p>
          <p class="dim" role="timer">
            expires in <span class="b fg">{mmss(left)}</span>
          </p>
          <div style={{ marginTop: "24px" }}>
            <Btn primary href={`/api/auth/google?invite=${encodeURIComponent(token)}`} external>
              sign in with google
            </Btn>
          </div>
          <p class="dim">sign in with google to request access. once approved by an admin, {APP_NAME} will open automatically.</p>
          <DevSignIn query={{ invite: token, next: "/" }} />
        </Plain>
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
        <Plain>
          <p class="dim" role="status">
            {wait.k === "opening" ? `access approved. opening ${APP_NAME}…` : "checking status…"}
          </p>
        </Plain>
      );
    case "offline":
      return (
        <Plain>
          <p class="neg" role="alert">
            unable to check status while offline.
          </p>
          <Btn onClick={() => setRecheck((n) => n + 1)}>check now</Btn>
        </Plain>
      );
    case "pending":
      return (
        <Plain>
          <p role="status">pending admin approval.</p>
          <p class="dim">
            signed in as <span class="b fg">{wait.email}</span>
            , invited by {wait.by}. this page will open {APP_NAME} automatically once your request is approved.
          </p>
          <div class="actions">
            <Btn primary onClick={() => setRecheck((n) => n + 1)}>
              check now
            </Btn>
            <Btn quiet onClick={() => void another()}>
              use another account
            </Btn>
          </div>
        </Plain>
      );
    case "rejected":
      return (
        <Plain>
          <p class="neg" role="alert">
            access request for {wait.email} was not approved.
          </p>
          <Btn onClick={() => void another()}>use another account</Btn>
        </Plain>
      );
    case "none":
      return (
        <Plain>
          <p>no pending access request found.</p>
          <p class="dim">open an invite link or sign in with an approved account.</p>
          <Btn primary onClick={() => void another()}>
            sign in
          </Btn>
        </Plain>
      );
    default: {
      const never: never = wait;
      return never;
    }
  }
}
