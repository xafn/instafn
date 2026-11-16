export function requestScanHistory(action, me, extra = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: "INSTAFN_FOLLOW_HISTORY", action, me, ...extra }, response => {
      const error = chrome.runtime.lastError;
      if (error || !response?.ok) {
        reject(new Error(error?.message || response?.error || "Could not load scan history. Reload Instafn and refresh Instagram."));
      } else resolve(response.data);
    });
  });
}
