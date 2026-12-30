import { render } from "preact";
import "./styles.css";
import { App } from "./ui/App";
import { route } from "./ui/router";

// iOS only shows :active styles when a touch listener exists.
document.addEventListener("touchstart", () => undefined, { passive: true });

// Keep sheets above the on-screen keyboard: iOS shrinks the visual viewport, not the layout one.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty("--kb", `${Math.round(kb)}px`);
    document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

async function start() {
  const params = new URLSearchParams(location.search);
  const local = import.meta.env.DEV || location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if (local && params.has("demo")) {
    const { loadDemo } = await import("./store/demo");
    loadDemo(params.get("demo") === "big");
  } else {
    const { boot } = await import("./store/boot");
    await boot(() => ["group", "settle", "info", "activity"].includes(route.value.s));
  }
}

render(<App />, document.getElementById("app")!);
void start().then(async () => {
  if (import.meta.env.PROD) (await import("./sw")).startServiceWorker();
});
