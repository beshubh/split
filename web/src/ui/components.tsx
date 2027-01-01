import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { APP_NAME } from "../../../shared/constants";
import { WORDMARK } from "../../../shared/mark";
import { formatMoney } from "../../../shared/money";
import { conflicts, formsOpen, net, outboxCount } from "../store/state";
import { meter } from "./format";
import { back, link, navigate } from "./router";
import { theme, toggleTheme } from "./theme";

type BtnProps = {
  children: ComponentChildren;
  href?: string;
  onClick?: (e: MouseEvent) => void;
  primary?: boolean;
  danger?: boolean;
  /** A danger button in its "are you sure?" state: filled instead of outlined. */
  armed?: boolean;
  quiet?: boolean;
  class?: string;
  disabled?: boolean;
  type?: "button" | "submit";
  label?: string;
  external?: boolean;
  expanded?: boolean;
};

export function Btn(p: BtnProps) {
  const cls = ["btn", p.primary && "primary", p.danger && "danger", p.armed && "armed", p.quiet && "quiet", p.class]
    .filter(Boolean)
    .join(" ");
  if (p.href) {
    return (
      <a class={cls} href={p.href} onClick={p.external ? p.onClick : (e) => (p.onClick ? p.onClick(e) : link(e))} aria-label={p.label}>
        {p.children}
      </a>
    );
  }
  return (
    <button type={p.type ?? "button"} class={cls} onClick={p.onClick} disabled={p.disabled} aria-label={p.label} aria-expanded={p.expanded}>
      {p.children}
    </button>
  );
}

export function Money(p: { v: number; cur: string; sign?: boolean; class?: string }) {
  const tone = p.sign ? (p.v > 0 ? "pos" : p.v < 0 ? "neg" : "") : "";
  return (
    <span class={["num", tone, p.class].filter(Boolean).join(" ")}>
      {formatMoney(p.v, p.cur, { sign: p.sign ? "always" : "auto" })}
    </span>
  );
}

/** A small amber count of things waiting on you; nothing at zero. */
export function Count(p: { n: number; what: string }) {
  if (p.n === 0) return null;
  return (
    <span class="cnt">
      {p.n}
      <span class="sr"> {p.what}</span>
    </span>
  );
}

/** "── label ──────". The line is decoration; the label is read out. */
export function Rule(p: { label?: string; class?: string }) {
  return (
    <div class={`rule ${p.class ?? ""}`} role={p.label ? "heading" : "separator"} aria-level={p.label ? 2 : undefined}>
      <span class="lead" aria-hidden="true">
        ──
      </span>
      {p.label && <span>{p.label}</span>}
    </div>
  );
}

export function Meter(p: { v: number; max: number; width: number }) {
  const { fill, rest } = meter(p.v, p.max, p.width);
  return (
    <span class="meter" aria-hidden="true">
      [<span class={p.v > 0 ? "fill-pos" : p.v < 0 ? "fill-neg" : ""}>{fill}</span>
      {rest}]
    </span>
  );
}

const widths = new Map<string, number>();
// A width measured before the web font loaded belongs to the fallback font.
document.fonts?.ready.then(() => widths.clear());
document.fonts?.addEventListener?.("loadingdone", () => widths.clear());
function charWidth(el: HTMLElement): number {
  // Built from parts: the "font" shorthand is empty when properties like font-variant-ligatures are set.
  const cs = getComputedStyle(el);
  const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  let w = widths.get(font);
  if (w === undefined) {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = font;
    w = ctx.measureText("0").width;
    widths.set(font, w);
  }
  return w;
}

type FieldProps = {
  id?: string;
  value: string;
  placeholder?: string;
  maxLength?: number;
  inputMode?: "decimal" | "numeric" | "text" | "email";
  enterKeyHint?: "done" | "next" | "go" | "search";
  autoFocus?: boolean;
  autoCapitalize?: "off" | "characters" | "words";
  autocomplete?: string;
  spellcheck?: boolean;
  onInput?: (e: Event) => void;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  pre?: string;
  /** Makes the prefix (e.g. the currency symbol) a button. */
  onPre?: () => void;
  preLabel?: string;
  big?: boolean;
  /** Size the input to its text, so it can sit centred with the block cursor right after it. */
  fit?: boolean;
  inputRef?: (el: HTMLInputElement | null) => void;
};

/**
 * A text input with a blinking block cursor while focused, when the caret is at the end
 * (the font is monospace, so the position is just length × char width). Elsewhere the native caret shows.
 */
export function Field({ pre, onPre, preLabel, big, fit, inputRef, ...rest }: FieldProps) {
  const el = useRef<HTMLInputElement | null>(null);
  const [x, setX] = useState<number | null>(null);
  const update = () => {
    const i = el.current;
    if (!i || document.activeElement !== i) return setX(null);
    const len = i.value.length;
    if (i.selectionStart !== len || i.selectionEnd !== len) return setX(null);
    const cw = charWidth(i);
    const pos = i.offsetLeft + len * cw - i.scrollLeft;
    setX(pos + cw <= i.offsetLeft + i.clientWidth ? pos : null);
  };
  useEffect(() => {
    const h = () => update();
    document.addEventListener("selectionchange", h);
    return () => document.removeEventListener("selectionchange", h);
  }, []);
  return (
    <div class={`field${x !== null ? " block" : ""}`}>
      {pre &&
        (onPre ? (
          <button type="button" class="pre" aria-label={preLabel} onClick={onPre}>
            {pre}
          </button>
        ) : (
          <span class="pre" aria-hidden="true">
            {pre}
          </span>
        ))}
      <input
        {...rest}
        class={big ? "big" : undefined}
        style={fit ? { width: `${Math.max(rest.value.length, (rest.placeholder ?? "").length, 1) + 1}ch` } : undefined}
        ref={(i) => {
          el.current = i;
          inputRef?.(i);
        }}
        onFocus={update}
        onBlur={() => setX(null)}
        onInput={(e) => {
          rest.onInput?.(e);
          requestAnimationFrame(update);
        }}
        autocomplete={rest.autocomplete ?? "off"}
        spellcheck={rest.spellcheck ?? false}
      />
      <span class="cursor" style={{ left: `${x ?? 0}px` }} aria-hidden="true" />
    </div>
  );
}

/** A box with its title cut into the top border: "┌─┤ title ├────┐". */
export function Pane(p: { title: string; class?: string; children: ComponentChildren }) {
  return (
    <section class={`pane${p.class ? ` ${p.class}` : ""}`} aria-label={p.title}>
      <span class="pt" aria-hidden="true">
        ┤ {p.title} ├
      </span>
      {p.children}
    </section>
  );
}

/** Light / dark toggle: sun in dark mode, moon in light mode. */
export function ThemeBtn({ class: cls }: { class?: string } = {}) {
  const dark = theme.value === "dark";
  return (
    <Btn class={`glyph theme-btn${cls ? ` ${cls}` : ""}`} label={dark ? "switch to light mode" : "switch to dark mode"} onClick={toggleTheme}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
        {dark ? (
          <>
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
          </>
        ) : (
          <path d="M13.5 9.8A5.5 5.5 0 0 1 6.2 2.5a5.5 5.5 0 1 0 7.3 7.3Z" />
        )}
      </svg>
    </Btn>
  );
}

export function Band(p: { hue?: string; path: string; title: ComponentChildren; backTo: string; right?: ComponentChildren; children?: ComponentChildren }) {
  const style = p.hue ? { "--g": p.hue } : undefined;
  const plain = p.hue ? "" : " plain";
  return (
    <>
      <div class={`band-nav${plain}`} style={style}>
        <Btn class="glyph" label="back" onClick={() => back(p.backTo)}>
          {"<"}
        </Btn>
        <span class="grow" />
        {p.right}
        <ThemeBtn />
      </div>
      <header class={`top band${plain}`} style={style}>
        <div class="path" aria-hidden="true">
          {p.path}
        </div>
        <h1 class="ell">{p.title}</h1>
        {p.children}
      </header>
    </>
  );
}

export function Top(p: { title?: ComponentChildren; backTo?: string; right?: ComponentChildren }) {
  const { backTo } = p;
  return (
    <header class="top">
      {backTo !== undefined && (
        <Btn class="glyph" label="back" onClick={() => back(backTo)}>
          {"<"}
        </Btn>
      )}
      {p.title === undefined ? (
        <h1 class="logo">
          <Logo />
        </h1>
      ) : (
        <h1 class="ell">{p.title}</h1>
      )}
      {p.right}
      <ThemeBtn />
    </header>
  );
}

/** "● ok" in the corner. Tapping it shows conflicts if there are any. */
export function Status() {
  const c = conflicts.value.length;
  const n = outboxCount.value;
  const s = net.value;
  let cls = "";
  let text = "ok";
  let dot = "●";
  if (c) [cls, text] = ["bad", `${c} conflict${c > 1 ? "s" : ""}`];
  else if (s === "signed-out") [cls, text, dot] = ["bad", "signed out", "○"];
  // Short: it shares the top bar with the title and two buttons on a 320 px phone. The label says it in full.
  else if (s === "offline") [cls, text, dot] = ["off", n ? `offline · ${n}` : "offline", "○"];
  else if (n) [cls, text] = ["busy", `${n} waiting`];
  else if (s === "syncing") [cls, text] = ["busy", "syncing"];
  else if (s === "error") [cls, text] = ["bad", "retrying"];
  return (
    <button
      type="button"
      class={`status ${cls}`}
      aria-live="polite"
      aria-label={s === "offline" && n && !c ? `offline, ${n} change${n > 1 ? "s" : ""} waiting to sync` : undefined}
      onClick={() => (c ? navigate("/conflicts") : s === "signed-out" ? navigate("/login") : navigate("/me"))}
    >
      <span class="dot" aria-hidden="true">
        {dot}
      </span>
      {text}
    </button>
  );
}

/**
 * A bottom sheet. Closing animates out, then goes back in history, so Android back
 * and the close button behave the same. Counts as an open form while mounted.
 */
export function Sheet(p: {
  title: string;
  parent?: string;
  onDismiss?: () => void;
  class?: string;
  children: ComponentChildren;
  foot?: ComponentChildren;
  onClose?: () => void;
  /** The group this is for, as a small tag in its colour. */
  group?: { name: string; hue: string };
}) {
  const [closing, setClosing] = useState(false);
  useLayoutEffect(() => {
    formsOpen.value++;
    return () => void formsOpen.value--;
  }, []);
  const close = () => {
    if (closing) return;
    setClosing(true);
    p.onClose?.();
    setTimeout(() => (p.onDismiss ? p.onDismiss() : back(p.parent ?? "/")), 130);
  };
  const ref = useRef<HTMLElement>(null);
  // One listener for the sheet's life; it reads the latest close() and closing through refs.
  const closeRef = useRef(close);
  closeRef.current = close;
  const closingRef = useRef(closing);
  closingRef.current = closing;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (closingRef.current) return;
      if (e.key === "Escape") return closeRef.current();
      // With a keyboard: ctrl or ⌘ + enter presses the sheet's main key, as if clicked.
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        const main = ref.current?.querySelector<HTMLButtonElement>(".sheet-foot .btn.primary");
        if (main && !main.disabled) {
          e.preventDefault();
          main.click();
        }
      }
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, []);
  return (
    <>
      <div class={`scrim${closing ? " closing" : ""}`} onClick={close} aria-hidden="true" />
      <section ref={ref} class={`sheet${p.class ? ` ${p.class}` : ""}${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-label={p.title}>
        <div class="sheet-head">
          <Rule label={p.title} />
          {p.group && (
            <span class="gtag" style={{ "--g": p.group.hue }}>
              {p.group.name}
            </span>
          )}
          <Btn class="glyph" label="close" onClick={close}>
            ×
          </Btn>
        </div>
        <div class="sheet-body">{p.children}</div>
        {p.foot && <div class="sheet-foot">{p.foot}</div>}
      </section>
    </>
  );
}

/** The wordmark (shared/mark.ts). It takes the text colour, and --mark for the l. */
export function Logo(p: { big?: boolean }) {
  return (
    <>
      <span class="sr">{APP_NAME}</span>
      <svg class={`wordmark${p.big ? " big" : ""}`} viewBox={`0 0 ${WORDMARK.w} ${WORDMARK.h}`} aria-hidden="true">
        <path fill="currentColor" d={WORDMARK.ink} />
        <path fill="var(--mark)" d={WORDMARK.accent} />
      </svg>
    </>
  );
}

/** A centred ASCII picture with a caption, for empty screens. */
export function Empty(p: { art: string; children: ComponentChildren }) {
  return (
    <div class="empty">
      <div aria-hidden="true">{p.art}</div>
      <div>{p.children}</div>
    </div>
  );
}
