/**
 * Install prompts. Android: our own button, fed by beforeinstallprompt.
 * iPhone: a short "Share, then Add to Home Screen" screen. Neither shows once installed.
 */
import { signal } from "@preact/signals";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const standalone =
  matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** What kind of install help to offer, if any. */
export const installHint = signal<null | "android" | "ios">(!standalone && isIos ? "ios" : null);

let deferred: BeforeInstallPromptEvent | null = null;

if (!standalone) {
  addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    installHint.value = "android";
  });
  addEventListener("appinstalled", () => {
    deferred = null;
    installHint.value = null;
  });
}

export async function promptInstall(): Promise<boolean> {
  if (!deferred) return false;
  await deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  if (outcome === "accepted") installHint.value = null;
  return outcome === "accepted";
}

export const canPrompt = () => deferred !== null;
