import { handleFollowHistory } from "./follow-history.js";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "INSTAFN_FOLLOW_HISTORY" || sender.id !== chrome.runtime.id) return;
  handleFollowHistory(message).then(
    data => sendResponse({ ok: true, data }),
    error => sendResponse({ ok: false, error: error.message })
  );
  return true;
});

chrome.runtime.onInstalled.addListener(async (details) => {
  const defaults = {
    blockStorySeen: false,
    enableManualMarkAsSeen: false,
    confirmLike: false,
    confirmComment: false,
    confirmCall: false,
    confirmFollow: false,
    confirmReposts: false,
    confirmStoryQuickReactions: false,
    confirmStoryReplies: false,
    activateFollowAnalyzer: false,
    enableVideoScrubber: false,
    enableQuickSend: true,
    enableProfilePicPopup: false,
    enableHighlightPopup: false,
    enableProfileFollowIndicator: false,
    blockTypingReceipts: false,
    hideRecentSearches: false,
    disableTabSearch: false,
    disableTabReels: false,
    disableTabMessages: false,
    disableTabNotifications: false,
    disableTabCreate: false,
    disableTabMoreFromMeta: false,
    enableMessageEditShortcut: false,
    enableMessageReplyShortcut: false,
    enableMessageDoubleTapLike: false,
    enableMessageLogger: false,
    showExactTime: false,
    timeFormat: "default",
    enableCallTimer: false,
    enablePostHoverInfo: false,
    postHoverDateFormat: "dd/mm/yy",
    enableMediaDownloader: false,
    downloadOnPosts: true,
    downloadOnReels: true,
    downloadOnStories: true,
    downloadProfilePictures: true,
    downloadAudioMessages: true,
    downloadChatImages: true,
    downloadAskLocation: false,
    downloadAskQuality: false,
    downloadEmbedMetadata: true,
  };

  const currentVersion = chrome.runtime.getManifest().version;

  chrome.storage.sync.get(
    [...Object.keys(defaults), "welcomeModalShown", "lastSeenChangelogVersion"],
    (current) => {
      const toSet = {};
      for (const [k, v] of Object.entries(defaults)) {
        if (!(k in current)) toSet[k] = v;
      }

      // Seed the changelog baseline so the "What's New" modal shows the right
      // range of release notes (see content/features/changelog/index.js):
      //   - Fresh install: mark the current version as already seen (new users
      //     are greeted by the welcome page, not a changelog).
      //   - Update from an older build that predates this field: baseline at the
      //     previous version so the user sees notes for what actually changed.
      if (details.reason === "install") {
        toSet.lastSeenChangelogVersion = currentVersion;
      } else if (
        details.reason === "update" &&
        current.lastSeenChangelogVersion == null
      ) {
        toSet.lastSeenChangelogVersion =
          details.previousVersion || currentVersion;
      }

      if (Object.keys(toSet).length) chrome.storage.sync.set(toSet);

      // Open welcome page on first install
      if (details.reason === "install") {
        chrome.tabs.create({
          url: chrome.runtime.getURL("settings/settings.html"),
        });
      }
    }
  );
});

// ---------------------------------------------------------------------------
// Media Downloader bridge.
//
// Content scripts can't reliably save cross-origin CDN media (fbcdn /
// cdninstagram are a different origin, so a page fetch hits CORS and an
// <a download> on a cross-origin http url is ignored by the browser). The
// downloads API has no such restriction — it fetches the url through the
// browser itself — so the content script hands us the resolved url + filename
// and we save it here. Requires the "downloads" permission.
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "INSTAFN_DOWNLOAD") return;

  try {
    chrome.downloads.download(
      {
        url: message.url,
        filename: message.filename || undefined,
        saveAs: !!message.saveAs,
      },
      (downloadId) => {
        if (chrome.runtime.lastError || downloadId === undefined) {
          sendResponse({
            ok: false,
            error: chrome.runtime.lastError?.message || "download failed",
          });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      }
    );
  } catch (err) {
    sendResponse({ ok: false, error: String(err) });
  }

  // Keep the message channel open for the async sendResponse above.
  return true;
});

// ---------------------------------------------------------------------------
// Message Logger media bridge.
//
// Same cross-origin problem as the downloader, different destination: the
// logger needs the image BYTES in the page (to keep in IndexedDB), not a file
// on disk, so chrome.downloads is no use here. A page-context fetch of an
// fbcdn url hits CORS; a fetch from here doesn't, because the manifest grants
// host permissions for cdninstagram / fbcdn / fbsbx.
//
// Bytes come back as a data: url. runtime messaging serializes as JSON, so an
// ArrayBuffer or Blob wouldn't survive the trip — base64 costs ~33% on a
// transient message, which is cheaper than the alternatives.
// ---------------------------------------------------------------------------

// Hard ceiling on what we'll pull. Chat photos land far under this; the cap is
// here so a mis-detected video url can't drag megabytes through the message
// channel and into IndexedDB.
const MEDIA_FETCH_MAX_BYTES = 8 * 1024 * 1024;

// btoa() on a whole image blows the argument limit via String.fromCharCode's
// spread, so encode in chunks.
function bytesToBase64(bytes) {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "INSTAFN_FETCH_MEDIA") return;

  (async () => {
    try {
      // force-cache so a copy already in the HTTP cache is reused instead of
      // hitting the CDN again. This path is a fallback either way — the logger
      // normally reads the bytes straight off the rendered image.
      const res = await fetch(message.url, {
        credentials: "omit",
        cache: "force-cache",
      });
      if (!res.ok) {
        sendResponse({ ok: false, error: `http ${res.status}` });
        return;
      }

      // Trust the header when it's there so an oversized asset is rejected
      // before we buffer it, but keep the post-read check for chunked
      // responses that don't declare a length.
      const declared = parseInt(res.headers.get("content-length") || "", 10);
      if (!isNaN(declared) && declared > MEDIA_FETCH_MAX_BYTES) {
        sendResponse({ ok: false, error: "too large" });
        return;
      }

      const buf = await res.arrayBuffer();
      if (buf.byteLength > MEDIA_FETCH_MAX_BYTES) {
        sendResponse({ ok: false, error: "too large" });
        return;
      }

      const mime = (res.headers.get("content-type") || "image/jpeg").split(";")[0];
      sendResponse({
        ok: true,
        dataUrl: `data:${mime};base64,${bytesToBase64(new Uint8Array(buf))}`,
        mime,
        bytes: buf.byteLength,
      });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  // Keep the message channel open for the async sendResponse above.
  return true;
});
