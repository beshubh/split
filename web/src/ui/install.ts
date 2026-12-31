/**
 * Install prompts. Android: our own button, fed by beforeinstallprompt.
 * iOS: a bottom-anchored sheet tailored to Safari, iPad, Chrome, or in-app browsers.
 * Neither shows once installed.
 */
import { signal } from "@preact/signals";
import { detectIosBrowser, type IosBrowser } from "./ios";

export type { IosBrowser };

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const standalone =
  matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export const iosBrowser: IosBrowser | null = isIos ? detectIosBrowser(navigator.userAgent, navigator.platform, navigator.maxTouchPoints) : null;

/** What kind of install help to offer, if any. */
export const installHint = signal<null | "android" | "ios">(!standalone && isIos ? "ios" : null);

/** Whether the bottom-anchored iOS install sheet is open over the current screen. */
export const installOpen = signal(false);

export const openInstall = () => {
  installOpen.value = true;
};

export const closeInstall = () => {
  installOpen.value = false;
};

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
    installOpen.value = false;
  });
}

export async function promptInstall(): Promise<boolean> {
  if (!deferred) return false;
  await deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  installHint.value = null;
  return outcome === "accepted";
}

export const canPrompt = () => deferred !== null;
