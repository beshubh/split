/**
 * iOS only raises the keyboard for focus() inside the tap itself. Screens that open a form
 * after a navigation call holdKeyboard() in the tap; the form's own focus() then takes it over.
 */
import { isIos } from "./install";

let proxy: HTMLInputElement | null = null;

export function holdKeyboard(inputMode: "decimal" | "text" = "text") {
  if (!isIos) return;
  if (!proxy) {
    proxy = document.createElement("input");
    proxy.className = "kb-proxy";
    proxy.setAttribute("aria-hidden", "true");
    proxy.tabIndex = -1;
    document.body.append(proxy);
  }
  proxy.inputMode = inputMode;
  proxy.focus({ preventScroll: true });
  // If no form takes focus, let the keyboard go.
  setTimeout(() => {
    if (document.activeElement === proxy) proxy?.blur();
  }, 1000);
}
