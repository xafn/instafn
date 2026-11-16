/**
 * Download photo and video attachments sent in DMs.
 *
 * Adds a download button to Instagram's own on-hover message action row (the
 * React / Reply / More cluster) for plain attachments, not shared posts/reels,
 * link previews or avatars.
 *
 * To match the row's spacing/sizing exactly, we CLONE one of IG's existing
 * button spans (same obfuscated classes → same layout), swap its glyph for the
 * download icon, strip its aria wiring, and wire our own click handler. A cloned
 * node carries no React listeners, so clicking it runs only our code; and it
 * uses a distinct aria-label, so the quick react/reply/edit pipelines (which key
 * off the React/Reply/More aria-labels) are untouched. Appended as the row's
 * LAST child → it lands on the outer edge in both the normal and reversed
 * (messages-you-sent) layouts.
 *
 * Photo URL = the bubble's rendered <img> (IG serves a full-size image there),
 * resolved at CLICK time so a recycled row always targets the current image.
 */

import { downloadMedia, maybePromptQuality } from "./downloader.js";
import { showToast, CHECK_ICON } from "../../ui/toast.js";
import { resolveFullImage, resolveVideoForPoster } from "./image-source.js";
import { setButtonLoading } from "./inject-common.js";

const VARIANT = "instafn-dl-chatimg";
const REACT_SVG = 'svg[aria-label^="React to message"]';

// DM photo bubbles render a *resized* rendition: the fbcdn/cdninstagram URL
// carries an `stp=` transform token (e.g. dst-jpg_e35_s640x640) that caps the
// image at the bubble's display size. The same URL WITHOUT `stp` returns the
// stored original (full resolution). The signature (oh/oe) covers the resource,
// not the transform, so dropping `stp` keeps the URL valid.
function fullResUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, location.href);
    if (!/cdninstagram|fbcdn/i.test(u.hostname)) return rawUrl;
    if (!u.searchParams.has("stp")) return rawUrl;
    u.searchParams.delete("stp");
    return u.toString();
  } catch (_) {
    return rawUrl;
  }
}

// Confirm a candidate URL actually serves before we commit to it — a 1-byte
// range request is cheap and tells us the CDN accepts the un-transformed URL
// (it returns 206/200) without pulling the whole image. cdninstagram/fbcdn are
// in host_permissions and CORS-enabled for images, so this fetch is allowed.
async function urlServes(url) {
  try {
    const resp = await fetch(url, {
      credentials: "omit",
      headers: { Range: "bytes=0-0" },
    });
    return resp.ok; // 200 or 206
  } catch (_) {
    return false;
  }
}

const DL_PATHS =
  '<path d="M12 3v12"></path><path d="M7 11l5 5 5-5"></path><path d="M4 20h16"></path>';

function isSharedMedia(element, scope) {
  if (element.closest("a[href]")) return true;
  // Shared cards can open via role=button instead of a permalink around the
  // media. Their author link or Clip badge still distinguishes them from plain
  // attachments. Stay inside the message so a neighbouring sender avatar/link
  // doesn't suppress downloads for an actual attachment.
  const message = element.closest('article, [role="article"], [aria-roledescription="message"]');
  const card = message && scope.contains(message)
    ? message
    : element.closest('[role="button"], button');
  return !!(card && scope.contains(card) && card.querySelector('a[href], svg[aria-label="Clip"]'));
}

// The downloadable photo for this action row, excluding shared cards and tiny
// inline glyphs. Limit the search to the wrapper shared by the bubble and row.
// A video can initially be rendered as a photo with a play-button overlay.
function attachmentImageNear(barWrapper) {
  const scope = barWrapper?.parentElement;
  if (!scope) return null;
  for (const img of scope.querySelectorAll("img")) {
    if (isSharedMedia(img, scope)) continue;
    const src = img.currentSrc || img.src || "";
    if (!/fbcdn|cdninstagram|fbsbx/i.test(src)) continue;
    const w = img.naturalWidth || parseInt(img.getAttribute("width"), 10) || 0;
    if (w && w < 80) continue; // skip tiny inline glyphs
    return img;
  }
  return null;
}

function attachmentVideoNear(barWrapper) {
  const scope = barWrapper?.parentElement;
  if (!scope) return null;
  const video = Array.from(scope.querySelectorAll("video")).find((el) => !isSharedMedia(el, scope));
  const play = Array.from(scope.querySelectorAll('img[src*="playButton"], [aria-label="Play video"]'))
    .find((el) => !isSharedMedia(el, scope));
  if (!video && !play) return null;
  const url = video?.currentSrc || video?.getAttribute("src") || video?.querySelector("source[src]")?.getAttribute("src") || "";
  // MediaSource blobs and streaming manifests aren't downloadable video files.
  const directUrl = /^https?:\/\//i.test(url) && !/\.(?:m3u8|mpd|jpe?g|png|webp)(?:[?#]|$)/i.test(url) ? url : "";
  return { url: directUrl };
}

// Clone an existing action-row button span into our download button (identical
// spacing), swap the glyph, strip aria wiring, and attach our handler.
function buildClone(templateSpan, onClick, label) {
  const clone = templateSpan.cloneNode(true);
  clone.classList.add(VARIANT);
  clone.removeAttribute("aria-describedby");

  const svg = clone.querySelector("svg");
  if (svg) {
    svg.setAttribute("aria-label", label);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.innerHTML = `<title>${label}</title>${DL_PATHS}`;
  }

  const roleBtn = clone.querySelector('[role="button"]') || clone;
  roleBtn.removeAttribute("aria-haspopup");
  roleBtn.removeAttribute("aria-expanded");
  roleBtn.setAttribute("aria-label", label);
  roleBtn.title = label;

  let busy = false;
  roleBtn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    busy = true;
    setButtonLoading(clone, true);
    try {
      await onClick();
    } finally {
      busy = false;
      setButtonLoading(clone, false);
    }
  });
  // Keep IG's message handlers (open lightbox, etc.) from firing on our button.
  ["mousedown", "pointerdown"].forEach((t) =>
    roleBtn.addEventListener(t, (e) => e.stopPropagation())
  );

  return clone;
}

function injectForRow(reactSvg) {
  const templateSpan = reactSvg.closest("span");
  const innerRow = templateSpan?.parentElement;
  if (!innerRow) return;
  const existing = innerRow.querySelector(`.${VARIANT}`);

  // Newer markup wraps the action row in a labelled group inside the width
  // placeholder. The photo is a sibling of that placeholder, not the group.
  const actionsGroup = innerRow.closest('[role="group"][aria-label="Message actions"]');
  const barWrapper = actionsGroup?.parentElement || innerRow.parentElement;
  const img = attachmentImageNear(barWrapper);
  const video = attachmentVideoNear(barWrapper);
  if (!img && !video) {
    // Instagram can recycle a row or finish rendering a shared card after our
    // first scan. Revalidate before deduplicating so its old button is removed.
    existing?.remove();
    return;
  }
  if (existing) return;

  const clone = buildClone(templateSpan, async () => {
    const live = attachmentImageNear(barWrapper);
    const liveVideo = attachmentVideoNear(barWrapper);
    const rendered = live?.currentSrc || live?.src || "";
    if (!rendered && !liveVideo) {
      showToast("Couldn't find this attachment.", { duration: 2000 });
      return;
    }
    let matchedVideo = null;
    if (rendered) {
      try {
        matchedVideo = await resolveVideoForPoster(rendered);
      } catch (_) {
        // A visible video must never fall back to its still image.
      }
    }
    if (liveVideo || matchedVideo) {
      const candidates = matchedVideo?.candidates || [];
      const url = candidates[0]?.url || liveVideo?.url;
      if (!url) {
        showToast("Couldn't find this video's download link. Try playing it first.", { duration: 3000 });
        return;
      }
      const picked = await maybePromptQuality([{
        type: "video", username: "instagram", code: "dm_video", index: 1, total: 1,
        url, candidates: candidates.length ? candidates : [{ url, width: 0, height: 0 }],
      }]);
      if (picked === null) return;
      const ok = await downloadMedia(picked[0]);
      if (ok) showToast("Saved", { duration: 1500, icon: CHECK_ICON });
      else showToast("Couldn't save this video.", { duration: 1500 });
      return;
    }
    // Highest quality, in order of reliability:
    //  1) Instagram's DM API (image_versions2 — full ladder; also feeds the
    //     quality picker),
    //  2) the rendered URL with its `stp=` resize transform stripped,
    //  3) the rendered URL as-is.
    const base = {
      type: "image",
      username: "instagram",
      code: "dm_image",
      index: 1,
      total: 1,
    };
    let media = null;
    try {
      const full = await resolveFullImage(rendered);
      if (full?.candidates?.length) {
        media = { ...base, url: full.url, candidates: full.candidates };
      }
    } catch (_) {
      /* fall through to URL heuristics */
    }
    if (!media) {
      const upgraded = fullResUrl(rendered);
      const url =
        upgraded !== rendered && (await urlServes(upgraded))
          ? upgraded
          : rendered;
      media = { ...base, url };
    }

    const picked = await maybePromptQuality([media]);
    if (picked === null) return; // cancelled at the quality prompt
    const ok = await downloadMedia(picked[0]);
    if (ok) showToast("Saved", { duration: 1500, icon: CHECK_ICON });
    else showToast("Couldn't save this image.", { duration: 1500 });
  }, video ? "Download video" : "Download image");

  innerRow.appendChild(clone); // last child → outer edge in both layouts
}

export function injectChatImageButtons() {
  if (!location.pathname.startsWith("/direct/")) return;
  document.querySelectorAll(REACT_SVG).forEach(injectForRow);
}

export function removeChatImageButtons() {
  document.querySelectorAll(`.${VARIANT}`).forEach((el) => el.remove());
}
