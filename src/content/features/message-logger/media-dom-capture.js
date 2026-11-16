/**
 * Capture a logged image from the copy the browser already has.
 *
 * Instagram has, by definition, just served us this photo — it's rendered in the
 * DM bubble. Asking the CDN for it a second time doubles the traffic for every
 * photo that crosses the inbox, which is both wasteful and the kind of pattern
 * that attracts rate limiting. So the primary capture path takes no network at
 * all: find the <img> that's already painted, draw it to a canvas, keep the
 * blob.
 *
 * Matching a rendered <img> to a delta is the same problem the media downloader
 * solves, with the same solution: every rendition of an Instagram image shares
 * the long numeric id in its filename, so the delta's url and the bubble's
 * (transformed, downscaled) url agree on that token even though they differ
 * everywhere else. See media-downloader/image-source.js.
 */

const CDN_RE = /fbcdn|cdninstagram|fbsbx/i;

// How long to keep looking for the bubble. The delta can arrive slightly before
// React paints the message, and an image sent while the thread is scrolled away
// may never mount at all — hence a bounded wait rather than an open one.
const RENDER_WAIT_MS = 6000;
const POLL_INTERVAL_MS = 250;

// Ignore avatars, reaction glyphs and other chrome that share the CDN host.
const MIN_DIMENSION = 80;

/**
 * The long numeric id in a CDN media filename, shared across every rendition of
 * the same image. Position-independent, so it survives Instagram's url
 * transforms.
 */
export function mediaToken(url) {
  try {
    const file = new URL(url, location.href).pathname.split("/").pop() || "";
    const m = file.match(/\d{10,}/);
    return m ? m[0] : "";
  } catch (e) {
    return "";
  }
}

/** The painted <img> for a token, or null if it isn't on screen (yet). */
export function findRenderedImage(token) {
  if (!token) return null;
  for (const img of document.querySelectorAll("img")) {
    const src = img.currentSrc || img.src || "";
    if (!CDN_RE.test(src)) continue;
    if (mediaToken(src) !== token) continue;
    const w = img.naturalWidth || 0;
    if (w && w < MIN_DIMENSION) continue;
    return img;
  }
  return null;
}

function waitForDecode(img) {
  if (img.complete && img.naturalWidth) return Promise.resolve(true);
  // decode() rejects on a broken image; either way we just report readiness.
  if (typeof img.decode === "function") {
    return img.decode().then(
      () => !!img.naturalWidth,
      () => !!img.naturalWidth
    );
  }
  return new Promise((resolve) => {
    img.addEventListener("load", () => resolve(!!img.naturalWidth), { once: true });
    img.addEventListener("error", () => resolve(false), { once: true });
  });
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => {
    try {
      // toBlob throws SecurityError synchronously on a tainted canvas, and hands
      // back null if encoding fails.
      canvas.toBlob((blob) => resolve(blob || null), "image/jpeg", 0.92);
    } catch (e) {
      resolve(null);
    }
  });
}

/**
 * Bytes for an already-rendered image, or null if it never showed up or the
 * canvas came back tainted (in which case the caller falls back to a fetch).
 *
 * Note this re-encodes rather than preserving the original file: the bubble
 * <img> is a display-sized rendition anyway, so what we keep is a faithful copy
 * of what was on screen, at a fraction of the original's size.
 */
export async function captureFromDom(token, waitMs) {
  if (!token) return null;

  const deadline = Date.now() + (waitMs === undefined ? RENDER_WAIT_MS : waitMs);
  let img = findRenderedImage(token);
  while (!img && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    img = findRenderedImage(token);
  }
  if (!img) return null;

  if (!(await waitForDecode(img))) return null;

  try {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    if (!canvas.width || !canvas.height) return null;

    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return await canvasToBlob(canvas);
  } catch (e) {
    // Tainted canvas (no CORS on the bubble image) lands here.
    return null;
  }
}
