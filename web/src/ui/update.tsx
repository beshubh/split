/** "[ new version, tap to reload ]". Never reloads while a form is open. (Wired to the service worker in milestone 6.) */
import { signal } from "@preact/signals";
import { formsOpen } from "../store/state";

export const updateReady = signal<null | (() => void)>(null);

export function UpdateBar() {
  const apply = updateReady.value;
  if (!apply) return null;
  const busy = formsOpen.value > 0;
  return (
    <div class="notice top-safe" role="status">
      <button type="button" class="btn" style={{ marginLeft: 0 }} disabled={busy} onClick={apply}>
        {busy ? "new version: finish editing first" : "new version, tap to reload"}
      </button>
    </div>
  );
}
