/**
 * Service worker registration. The new version waits until the person taps the update bar,
 * which is disabled while a form is open, so nothing reloads under someone's fingers.
 */
import { registerSW } from "virtual:pwa-register";
import { updateReady } from "./ui/update";

export function startServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const update = registerSW({
    onNeedRefresh() {
      updateReady.value = () => void update(true);
    },
    onRegisteredSW(_url, reg) {
      if (!reg) return;
      // Check for a new version whenever the app comes back to the foreground, at most every 10 minutes.
      let last = Date.now();
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && Date.now() - last > 600_000 && navigator.onLine) {
          last = Date.now();
          void reg.update();
        }
      });
    },
  });
}
