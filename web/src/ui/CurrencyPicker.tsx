import { useState } from "preact/hooks";
import { POPULAR_CURRENCIES } from "../../../shared/constants";
import { CURRENCY_CODES, currencyName, currencySymbol } from "../../../shared/currencies";
import { Field } from "./components";

/** Exact code, then code starting with it, then a word of the name starting with it, then anything containing it. */
function score(code: string, q: string): number {
  const c = code.toLowerCase();
  const n = currencyName(code).toLowerCase();
  if (c === q) return 0;
  if (c.startsWith(q)) return 1;
  if (n.split(/[\s-]+/).some((w) => w.startsWith(q))) return 2;
  if (n.includes(q)) return 3;
  return 9;
}

/**
 * Search any currency by code or name ("baht", "eur", "aed"). Before typing: the ones used
 * recently, then the common ones.
 */
export function CurrencyPicker(p: { value: string; recent: string[]; onPick: (code: string) => void; id?: string }) {
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const list = query
    ? CURRENCY_CODES.map((c) => [c, score(c, query)] as const)
        .filter(([, s]) => s < 9)
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 30)
        .map(([c]) => c)
    : [...new Set([p.value, ...p.recent, ...POPULAR_CURRENCIES])].slice(0, 10);
  const id = p.id ?? "cur-q";
  return (
    <div class="cur-pick">
      <label class="sr" for={id}>
        search currencies
      </label>
      <Field id={id} value={q} placeholder="search: baht, eur, aed" autoCapitalize="off" enterKeyHint="search" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
      <div class="cur-list" role="listbox" aria-label="currencies">
        {list.map((c) => (
          <button type="button" key={c} role="option" aria-selected={c === p.value} class={`cur-row${c === p.value ? " on" : ""}`} onClick={() => p.onPick(c)}>
            <b>{c}</b>
            <span class="ell">{currencyName(c)}</span>
            <span class="sym">{currencySymbol(c).trim() === c ? "" : currencySymbol(c).trim()}</span>
          </button>
        ))}
        {list.length === 0 && <p class="note">no currency matches "{q.trim()}".</p>}
      </div>
    </div>
  );
}
