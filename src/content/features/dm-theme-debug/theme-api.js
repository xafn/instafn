import { injectScript } from "../../utils/scriptInjector.js";

const SOURCE = "instafn-dm-theme";
let bridgeReady;

export const themeAccount = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/)?.[1] || "";

function ensureBridge() {
  if (!bridgeReady) bridgeReady = new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Chat themes couldn’t load. Reload Instagram and try again."));
    const timer = setTimeout(fail, 10000);
    injectScript("content/features/dm-theme-debug/bridge.js", {
      onLoad: () => { clearTimeout(timer); resolve(); },
      onError: () => { clearTimeout(timer); fail(); },
    });
  });
  return bridgeReady;
}

export async function requestTheme(urlId) {
  const owner = themeAccount();
  await ensureBridge();
  if (owner !== themeAccount()) throw new Error("Instagram account changed. Reload the chat.");
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = (error, theme) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      error ? reject(error) : resolve({ data: theme, themeId: null });
    };
    const receive = (event) => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin ||
          data?.source !== SOURCE || data.type !== "result" || data.requestId !== requestId) return;
      if (owner !== themeAccount() || data.owner !== owner) {
        return finish(new Error("Instagram account changed. Reload the chat."));
      }
      if (!data.error && !Object.hasOwn(data, "theme")) return finish(new Error("Instagram didn’t return a chat theme."));
      finish(data.error ? new Error(data.error) : null, data.theme);
    };
    const timer = setTimeout(() => finish(new Error("Loading the chat theme timed out. Try again.")), 12000);
    window.addEventListener("message", receive);
    window.postMessage({ source: SOURCE, type: "load", requestId, urlId, owner }, location.origin);
  });
}
