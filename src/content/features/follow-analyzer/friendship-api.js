import { injectScript } from "../../utils/scriptInjector.js";

const SOURCE = "instafn-friendship";
const bridges = new WeakMap();
const account = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)(?:;|$)/)?.[1] || "";

function ensureBridge() {
  if (!bridges.has(window)) {
    const ready = new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Follow controls couldn’t load. Refresh Instagram and try again."));
      const timer = setTimeout(fail, 10000);
      injectScript("content/features/follow-analyzer/friendship-bridge.js", {
        once: false, // The page script is idempotent; allow another load after an error.
        onLoad: () => { clearTimeout(timer); resolve(); },
        onError: () => { clearTimeout(timer); fail(); },
      });
    });
    bridges.set(window, ready);
    ready.catch(() => bridges.delete(window));
  }
  return bridges.get(window);
}

export async function requestFriendship(userId, following) {
  const owner = account();
  const target = String(userId);
  if (!owner || !/^\d+$/.test(target) || typeof following !== "boolean") {
    throw new Error("Sign in to Instagram and reopen the analyzer.");
  }
  await ensureBridge();
  if (owner !== account()) throw new Error("Your Instagram account changed. Reopen the analyzer.");
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = (error, result) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      error ? reject(error) : resolve(result);
    };
    const receive = event => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin ||
          data?.source !== SOURCE || data.type !== "result" || data.requestId !== requestId) return;
      if (owner !== account() || data.owner !== owner) {
        return finish(new Error("Your Instagram account changed. Reopen the analyzer."));
      }
      finish(data.error ? new Error(data.error) : null, data.result);
    };
    const timer = setTimeout(() => finish(new Error("Instagram didn’t confirm the action. Check the profile before trying again.")), 20000);
    window.addEventListener("message", receive);
    window.postMessage({ source: SOURCE, type: "update", requestId, owner, target, following }, location.origin);
  });
}
