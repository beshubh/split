import { useEffect } from "preact/hooks";
import { APP_NAME } from "../../../shared/constants";
import { say } from "../store/state";
import { Btn, Sheet } from "./components";
import { closeInstall, iosBrowser, type IosBrowser } from "./install";

function ShareIcon() {
  return (
    <svg class="ios-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true">
      <path d="M12 3v12M7.5 7.5 12 3l4.5 4.5" />
      <path d="M5 12v8h14v-8" />
    </svg>
  );
}

/** Browser-specific steps for adding split to an iOS home screen. Shared by InstallSheet and /install. */
export function IosInstallSteps({ browser }: { browser: IosBrowser }) {
  const copyLink = async () => {
    const url = location.origin;
    try {
      await navigator.clipboard.writeText(url);
      say("link copied — open in safari");
    } catch {
      say(url, 6000);
    }
  };

  if (browser === "in-app") {
    return (
      <>
        <p>in-app browsers can't install apps. open {APP_NAME} in safari first:</p>
        <ol class="install-steps">
          <li>
            <span class="step-n">1</span>
            <span>choose "open in safari" from this app's menu, or copy the link below</span>
          </li>
          <li>
            <span class="step-n">2</span>
            <span>
              in safari, tap{" "}
              <span class="ios-chip">
                <ShareIcon /> share
              </span>{" "}
              → <span class="ios-chip">add to home screen</span>
            </span>
          </li>
        </ol>
        <div class="actions">
          <Btn primary class="wide" onClick={() => void copyLink()}>
            copy link for safari
          </Btn>
        </div>
      </>
    );
  }

  const where = browser === "safari" ? "in the bar below" : browser === "chrome" ? "in the top-right address bar" : browser === "ipad-safari" ? "in the top-right bar" : "in your browser menu";

  return (
    <>
      <ol class="install-steps">
        <li>
          <span class="step-n">1</span>
          <span>
            tap{" "}
            <span class="ios-chip">
              <ShareIcon /> share
            </span>{" "}
            {where}
          </span>
        </li>
        <li>
          <span class="step-n">2</span>
          <span>
            tap <span class="ios-chip">+ add to home screen</span>, then <span class="ios-chip">add</span>
          </span>
        </li>
      </ol>
      <p class="dim install-note">runs fullscreen and offline. you'll sign in once inside the app.</p>
    </>
  );
}

/** Bottom-anchored sheet over the current screen, pointing down to Safari's Share bar on iPhone. */
export function InstallSheet() {
  useEffect(() => () => closeInstall(), []);
  const browser = iosBrowser ?? "safari";
  const pointsDown = browser === "safari";
  return (
    <Sheet title={`add ${APP_NAME} to home screen`} class={pointsDown ? "install-sheet point-down" : "install-sheet"} onDismiss={closeInstall}>
      <IosInstallSteps browser={browser} />
      {pointsDown && (
        <div class="install-ptr" aria-hidden="true">
          <span>share button is below</span>
          <span class="ptr-arrow">▼</span>
        </div>
      )}
    </Sheet>
  );
}
