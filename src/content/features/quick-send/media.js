import { shortcodeToMediaId } from "../media-downloader/ig-api.js";

const SHARE = 'svg[aria-label^="Share"], svg[aria-label="Send post"], svg[aria-label="Direct"]';
const LINKS = 'a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]';

export function mediaIdFromUrl(value) {
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin) return null;
    const code = url.pathname.match(/^\/(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})(?:\/|$)/)?.[1];
    if (!code || code === "audio") return null;
    return shortcodeToMediaId(code);
  } catch { return null; }
}

function inScope(scope, timestampOnly = false) {
  const ids = new Set([...scope.querySelectorAll(LINKS)]
    .filter((link) => !timestampOnly || link.querySelector("time"))
    .map((link) => mediaIdFromUrl(link.getAttribute("href"))).filter(Boolean));
  return ids.size === 1 ? [...ids][0] : null;
}

// Resolve from the icon's own post, never the first post elsewhere in the feed.
// Re-check at release time so a recycled reel node cannot send a different reel.
export function resolveSharedMedia(source) {
  if (!source?.isConnected || location.pathname.startsWith("/stories/")) return null;
  const article = source.closest("article");
  if (article) return inScope(article, true) || inScope(article);
  const dialog = source.closest('[role="dialog"]');
  for (let node = source.parentElement; node && node !== document.body; node = node.parentElement) {
    // A wrapper containing multiple share actions is already outside this item.
    if (node.querySelectorAll(SHARE).length > 1) break;
    const id = inScope(node, true) || inScope(node);
    if (id) return id;
    if (node === dialog) break;
  }
  // Bare post/reel routes sometimes have no permalink in the media wrapper.
  // The route is usable only if this is the sole visible share action in scope.
  const visible = [...(dialog || document).querySelectorAll(SHARE)].filter((icon) => {
    const r = icon.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  });
  return visible.length === 1 && source.contains(visible[0]) ? mediaIdFromUrl(location.href) : null;
}
