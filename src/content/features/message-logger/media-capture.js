/**
 * Finds the image in a DM delta and gets its bytes onto disk.
 *
 * The reason this keeps bytes at all, rather than just saving the CDN url next
 * to the logged text: fbcdn urls are signed and expire (`oe=`, `_nc_ohc`)
 * within hours. A stored url renders a broken image the next day, which is
 * exactly when someone opens the log. The bytes have to be captured while the
 * message is still live.
 *
 * Bytes come from the copy Instagram already served us — the rendered bubble,
 * read off a canvas (see media-dom-capture.js). Re-requesting the url would
 * double our CDN traffic for every photo in the inbox and invite rate limiting,
 * to fetch something the browser is already holding. The network fetch survives
 * only as a fallback for the cases the DOM can't cover: a photo unsent while
 * the thread was never opened, or a tainted canvas.
 *
 * Capture is speculative — we don't know at arrival time which message is about
 * to be unsent — so it's bounded by the rolling window in media-store.js.
 */

import { putMedia, pinMedia, getMedia } from "./media-store.js";
import { captureFromDom, mediaToken } from "./media-dom-capture.js";

const FETCH_MSG = "INSTAFN_FETCH_MEDIA";

// Hosts the manifest grants us. A url outside this set can't be fetched from
// the service worker, so there's no point recording it as capturable.
const CDN_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net|fbsbx\.com)$/i;

// Instagram serves photos from /v/t51... paths; the extension is only ever
// pointed at explicit image renditions, never the .mp4/.ogg siblings.
const IMAGE_PATH = /\.(jpe?g|png|webp|heic)($|\?)|\/v\/t5[0-9]/i;
const NON_IMAGE_PATH = /\.(mp4|mov|webm|ogg|mp3|m4a)($|\?)/i;

// Profile pictures live under the t51.2885-19 prefix, message media under -15.
// The sender's avatar is frequently the first CDN url in a delta, so without
// this the fallback scan would happily log an avatar as "the deleted photo".
const AVATAR_PATH = /t51\.2885-19/i;

// Guard against pathological deltas — the walk is over untrusted JSON.
const MAX_WALK_NODES = 4000;

function isCapturableUrl(url) {
  if (typeof url !== "string" || url.indexOf("http") !== 0) return false;
  try {
    const u = new URL(url);
    if (!CDN_HOST.test(u.hostname)) return false;
    if (NON_IMAGE_PATH.test(u.pathname)) return false;
    if (AVATAR_PATH.test(u.pathname)) return false;
    return IMAGE_PATH.test(u.pathname);
  } catch (e) {
    return false;
  }
}

// Largest rung of an image_versions2 ladder, which is the shape Instagram uses
// wherever it exposes a real photo (see media-downloader/image-source.js).
function bestCandidate(candidates) {
  let best = null;
  for (const c of candidates) {
    if (!c || !isCapturableUrl(c.url)) continue;
    const area = (c.width || 0) * (c.height || 0);
    if (!best || area > best.area) {
      best = { url: c.url, width: c.width || 0, height: c.height || 0, area };
    }
  }
  return best;
}

/**
 * Pull the displayable image out of a raw delta message, or null if it carries
 * none (plain text, reaction, call event, …).
 *
 * Deliberately shape-agnostic. Photo messages nest their media differently
 * across Instagram's backends and the delta format has changed under this
 * extension before, so rather than hard-coding a path we walk the object for
 * anything that looks like an image: an `image_versions2` ladder first, else
 * any bare CDN image url. A video message resolves to its poster frame — the
 * thumbnail is worth logging, the video itself is far too large.
 */
export function extractMedia(message) {
  if (!message || typeof message !== "object") return null;

  let ladder = null;
  let bare = null;
  let isVideo = false;
  let nodes = 0;

  const seen = new Set();
  (function walk(v) {
    if (!v || typeof v !== "object" || seen.has(v) || nodes > MAX_WALK_NODES) return;
    seen.add(v);
    nodes++;

    if (!Array.isArray(v)) {
      if (v.video_versions || v.playable_url || v.video_dash_manifest) isVideo = true;

      const cands = v.image_versions2?.candidates || v.image_versions?.candidates;
      if (Array.isArray(cands) && cands.length) {
        const best = bestCandidate(cands);
        // Keep the largest ladder found anywhere in the delta.
        if (best && (!ladder || best.area > ladder.area)) ladder = best;
      }
    }

    for (const k in v) {
      const child = v[k];
      if (typeof child === "string") {
        if (!bare && isCapturableUrl(child)) bare = { url: child, width: 0, height: 0 };
      } else {
        walk(child);
      }
    }
  })(message);

  const picked = ladder || bare;
  if (!picked) return null;

  return {
    url: picked.url,
    width: picked.width,
    height: picked.height,
    kind: isVideo ? "video" : "photo",
    // How the rendered bubble is matched back to this message. Recorded up
    // front because the url it came from may be long expired by the time
    // anything needs to look the image up.
    token: mediaToken(picked.url),
  };
}

// Ask the background worker for the bytes. Resolves {ok, ...} — never rejects.
function requestBytes(url) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: FETCH_MSG, url }, (resp) => {
        const err = chrome.runtime.lastError?.message;
        if (err) resolve({ ok: false, error: err });
        else resolve(resp || { ok: false, error: "no response" });
      });
    } catch (e) {
      resolve({ ok: false, error: String(e?.message || e) });
    }
  });
}

// Decode the data: url the worker sent back. Done by hand rather than
// fetch(dataUrl) so the conversion doesn't depend on Instagram's page CSP.
function dataUrlToBlob(dataUrl, fallbackMime) {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  const header = dataUrl.slice(0, comma);
  const mime = (header.match(/data:([^;]+)/) || [])[1] || fallbackMime || "image/jpeg";
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// Capture in progress, by message id -> its promise. The speculative capture
// spends several seconds waiting for the bubble to paint, and an unsend very
// often lands inside exactly that window — so a second caller has to be able to
// join the running capture rather than be turned away.
const inFlight = new Map();

async function runCapture(id, media, pinned, allowNetwork) {
  try {
    // Preferred: the bytes Instagram already sent us, off the rendered bubble.
    // With allowNetwork the message is already gone, so there's no bubble left
    // to wait for — check once and move on.
    let blob = await captureFromDom(media.token, allowNetwork ? 0 : undefined);

    if (!blob && allowNetwork && media.url) {
      const resp = await requestBytes(media.url);
      if (resp.ok) blob = dataUrlToBlob(resp.dataUrl, resp.mime);
    }

    if (!blob || !blob.size) return false;
    return await putMedia(id, blob, media, pinned);
  } catch (e) {
    return false;
  }
}

/**
 * Store the bytes for a message. `pinned` marks the result as log content
 * (exempt from the rolling window) rather than a speculative capture.
 * Resolves true if bytes are now on disk.
 *
 * `allowNetwork` is off for the speculative path — that path runs for every
 * photo in the inbox, so it must never generate a request. It's only turned on
 * for the one-shot recovery attempt when a message is actually unsent and we
 * find we never got a DOM copy.
 */
export async function captureMedia(messageId, media, pinned, allowNetwork) {
  const id = String(messageId);
  if (!media) return false;

  // Already held — just make sure it's pinned if this call needs it to be.
  if (await getMedia(id)) {
    if (pinned) await pinMedia(id);
    return true;
  }

  const running = inFlight.get(id);
  if (running) {
    // Join the capture already under way. If it succeeds this call's only job
    // is to apply its pin; if it fails and this call is allowed the network,
    // fall through and retry properly.
    const ok = await running;
    if (ok) {
      if (pinned) await pinMedia(id);
      return true;
    }
    if (!allowNetwork) return false;
  }

  const attempt = runCapture(id, media, pinned, allowNetwork);
  inFlight.set(id, attempt);
  try {
    return await attempt;
  } finally {
    inFlight.delete(id);
  }
}

/**
 * Get displayable bytes for a logged entry. Returns a Blob or null.
 *
 * Only ever reads what's already stored. Recovery attempts happen at unsend
 * time, not here — opening the log shouldn't fire a burst of requests for every
 * entry whose bytes are missing.
 */
export async function resolveMedia(messageId) {
  const row = await getMedia(messageId);
  return row?.blob || null;
}
