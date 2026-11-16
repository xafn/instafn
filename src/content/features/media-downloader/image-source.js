/**
 * Full-resolution source for DM photo attachments.
 *
 * The rendered bubble <img> is a downscaled rendition — its fbcdn URL carries an
 * `stp=` transform that caps it at the bubble's display size, so saving that URL
 * yields e.g. a 720p copy of a 2K photo. The ORIGINAL lives in Instagram's
 * private DM API: each thread item exposes `image_versions2.candidates`, the full
 * resolution ladder. We fetch the thread (see dm-thread-api.js), index every
 * image by its CDN media token, and map a rendered bubble to the largest
 * candidate by that token.
 *
 * Every rung of one image shares the same long numeric id in its filename, so the
 * rendered (small) URL and the API's (large) URL match on that token — the same
 * trick the post carousel uses to line a slide up with its API entry.
 */

import { currentThreadUrlId, fetchThreadItems } from "./dm-thread-api.js";

// The long numeric id in a CDN media filename, shared across every rendition of
// the same image. Position-independent, so it survives IG's URL transforms.
function mediaToken(url) {
  try {
    const file = new URL(url, location.href).pathname.split("/").pop() || "";
    const m = file.match(/\d{10,}/);
    return m ? m[0] : "";
  } catch (_) {
    return "";
  }
}

// Normalize an image_versions2 candidate list into sorted {url,width,height}
// rungs (largest first), dropping urlless entries.
function normCandidates(cands) {
  return [...cands]
    .filter((c) => c && c.url)
    .map((c) => ({ url: c.url, width: c.width || 0, height: c.height || 0 }))
    .sort((a, b) => b.width * b.height - a.width * a.height);
}

// Walk a thread item, mapping every image's token(s) -> its full candidate
// ladder. Shape-agnostic: photo messages nest the media differently across
// backends, so we recurse and key off any image_versions2 we find.
function indexItem(item, byToken) {
  const seen = new Set();
  (function walk(v) {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    const cands = v.image_versions2?.candidates;
    if (Array.isArray(cands) && cands.length) {
      const ladder = normCandidates(cands);
      if (ladder.length) {
        // Key by EVERY rung's token (they're identical in practice, but a few
        // backends differ) so the rendered URL always finds the ladder.
        for (const c of cands) {
          const t = mediaToken(c.url);
          if (t && !byToken.has(t)) byToken.set(t, ladder);
        }
      }
    }
    for (const k in v) walk(v[k]);
  })(item);
}

// Associate a video's poster with its playable renditions from the same thread
// item. Refuse ambiguous items containing multiple video objects: a thumbnail
// must never lead to another message's video.
function indexVideoItem(item, byToken) {
  const seen = new Set();
  const imageTokens = new Set();
  const videos = [];
  let videoMarked = false;
  (function walk(v) {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (!Array.isArray(v)) {
      const videoVersions = Array.isArray(v.video_versions) ? v.video_versions : [];
      const candidates = videoVersions.filter((c) => c && typeof c.url === "string" && /^https?:\/\//i.test(c.url));
      const isVideoAttachment = /video/i.test(v.__typename || "") || v.media_type === 2 || v.media_type === "video";
      for (const key of ["playable_url", "playable_url_quality_hd", "video_url", ...(isVideoAttachment ? ["attachment_cdn_url"] : [])]) {
        if (typeof v[key] === "string" && /^https?:\/\//i.test(v[key])) {
          candidates.push({ url: v[key], width: v.width || 0, height: v.height || 0 });
        }
      }
      if (candidates.length) videos.push(normCandidates(candidates));
      if (v.media_type === 2 || v.media_type === "video" || videoVersions.length || v.video_dash_manifest || v.playable_url || v.video_url) videoMarked = true;
      for (const [key, value] of Object.entries(v)) {
        if (typeof value === "string" && /^(?:thumbnail|preview|image|poster).*url$/i.test(key)) {
          const token = mediaToken(value);
          if (token) imageTokens.add(token);
        }
      }
      for (const c of v.image_versions2?.candidates || v.image_versions?.candidates || []) {
        const token = mediaToken(c?.url);
        if (token) imageTokens.add(token);
      }
    }
    for (const child of Object.values(v)) walk(child);
  })(item);

  if (!videoMarked) return;
  const ladder = videos.length === 1 ? videos[0] : [];
  for (const token of imageTokens) {
    // A duplicate poster mapping is ambiguous, so never guess.
    if (byToken.has(token)) byToken.set(token, null);
    else byToken.set(token, ladder);
  }
}

const TTL_MS = 30 * 1000;
let cache = null; // { ts, byToken:Map<token, candidates[]> }
const capturedVideos = new Map();
let videoListenerInstalled = false;

function ensureVideoListener() {
  if (videoListenerInstalled || typeof window === "undefined") return;
  videoListenerInstalled = true;
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "instafn-video-dl" || !Array.isArray(event.data.pairs)) return;
    for (const pair of event.data.pairs) {
      const token = mediaToken(pair?.poster);
      if (!token || typeof pair.url !== "string" || !/^https?:\/\//i.test(pair.url)) continue;
      const existing = capturedVideos.get(token);
      if (existing && existing !== pair.url) capturedVideos.set(token, null);
      else if (!capturedVideos.has(token)) capturedVideos.set(token, pair.url);
    }
  });
}

ensureVideoListener();

async function getImageMap(force) {
  if (!force && cache && cache.threadId === currentThreadUrlId() && Date.now() - cache.ts < TTL_MS) return cache;
  const items = await fetchThreadItems(2); // best-effort: two newest pages
  const byToken = new Map();
  const videosByToken = new Map();
  for (const it of items) {
    indexItem(it, byToken);
    indexVideoItem(it, videosByToken);
  }
  cache = { ts: Date.now(), threadId: currentThreadUrlId(), byToken, videosByToken };
  return cache;
}

/**
 * Resolve a rendered DM image URL to its full-resolution original via the thread
 * API. Returns { url, candidates } (largest first), or null when it can't be
 * matched (caller should then fall back to the rendered URL).
 */
export async function resolveFullImage(renderedUrl) {
  const token = mediaToken(renderedUrl);
  if (!token) return null;

  let map = await getImageMap(false);
  let ladder = map.byToken.get(token);
  if (!ladder) {
    // Cache miss (e.g. an image loaded after our last fetch) — refresh once.
    map = await getImageMap(true);
    ladder = map.byToken.get(token);
  }
  if (!ladder || !ladder.length) return null;
  return { url: ladder[0].url, candidates: ladder };
}

/** Resolve a poster URL to its video's renditions, if the thread identifies it. */
export async function resolveVideoForPoster(renderedUrl) {
  ensureVideoListener();
  const token = mediaToken(renderedUrl);
  if (!token) return null;
  if (capturedVideos.has(token)) {
    const url = capturedVideos.get(token);
    return { candidates: url ? [{ url, width: 0, height: 0 }] : [] };
  }
  let map = await getImageMap(cache?.threadId !== currentThreadUrlId());
  if (!map.videosByToken.has(token)) map = await getImageMap(true);
  if (!map.videosByToken.has(token)) return null;
  return { candidates: map.videosByToken.get(token) || [] };
}
