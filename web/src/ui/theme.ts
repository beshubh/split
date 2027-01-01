import { signal } from "@preact/signals";
import { APP_NAME } from "../../../shared/constants";

export type Theme = "dark" | "light";

const KEY = `${APP_NAME}:theme`;
const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function saved(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

export const theme = signal<Theme>(saved() ?? (mq?.matches ? "light" : "dark"));

function paint(t: Theme) {
  document.documentElement.dataset.theme = t;
  const color = t === "light" ? "#f5f3ec" : "#0f100e";
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = color;
}

mq?.addEventListener?.("change", (e) => {
  if (!saved()) theme.value = e.matches ? "light" : "dark";
});

export function toggleTheme() {
  const next: Theme = theme.value === "dark" ? "light" : "dark";
  theme.value = next;
  paint(next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Private mode or full storage: the session still flips cleanly.
  }
}
