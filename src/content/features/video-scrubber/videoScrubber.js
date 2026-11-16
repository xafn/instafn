import { injectStylesheet } from "../../utils/styleLoader.js";

// Set to true to log detection/injection decisions to the console.
const DEBUG = false;
function dbg(...args) {
  if (DEBUG) console.log("[instafn-scrubber]", ...args);
}

const BAR_HEIGHT = 14; // container height used to bottom-align to the video
const HOST_CLASS = "instafn-scrubber-host";

let observer = null;
let isEnabled = false;

// A scrubber is mounted inside the video's surface so browser-composited
// scrolling and opacity transitions affect them together.
const activeVideos = new Set();
const hostUsers = new WeakMap();
let rafRunning = false;

// Latest cursor position. Hover is detected by testing this point against each
// video's rectangle every frame — we CAN'T use the video's own mouseenter,
// because Instagram layers overlays on top of the video so the pointer is never
// actually over the <video> element itself.
let mouseX = -1;
let mouseY = -1;
let mouseTracking = false;
let lastLocation = "";

function ensureMouseTracking() {
  if (mouseTracking) return;
  mouseTracking = true;
  document.addEventListener(
    "mousemove",
    (e) => {
      mouseX = e.clientX;
      mouseY = e.clientY;
    },
    { passive: true, capture: true }
  );
}

function pointInRect(x, y, rect) {
  return (
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  );
}

// Instagram puts its own playback controls in siblings above the video. A hit
// anywhere inside a similarly sized video surface is valid, but a hit on a
// separate panel or dialog must not make a background video's bar visible.
function isVideoSurfaceAt(video, rect, x, y) {
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
    return false;
  }
  const hit = document.elementsFromPoint(x, y).find(
    (element) => !element.closest(".instafn-reel-scrubber")
  );
  if (!hit) return false;

  const overlay = hit.closest(
    '[role="dialog"], [role="menu"], [aria-modal="true"]'
  );
  if (overlay && !overlay.contains(video)) return false;
  if (hit === video || hit.contains(video)) return true;

  let surface = video.parentElement;
  while (surface && surface !== document.body) {
    const bounds = surface.getBoundingClientRect();
    if (
      surface.contains(hit) &&
      bounds.width <= rect.width * 1.2 + 32 &&
      bounds.height <= rect.height * 1.2 + 32
    ) {
      return true;
    }
    surface = surface.parentElement;
  }
  return false;
}

function isBarUncovered(video, rect) {
  if (rect.bottom > window.innerHeight || rect.bottom <= 0) return false;
  const y = rect.bottom - Math.min(3, rect.height / 2);
  return [0.05, 0.5, 0.95].every((fraction) =>
    isVideoSurfaceAt(video, rect, rect.left + rect.width * fraction, y)
  );
}

function getVideoOpacity(video, host) {
  let opacity = 1;
  let insideHost = true;
  for (let element = video; element; element = element.parentElement) {
    const style = window.getComputedStyle(element);
    if (element === host) insideHost = false;
    if (
      style.display === "none" ||
      style.visibility !== "visible" ||
      Number(style.opacity) === 0
    ) {
      return 0;
    }
    // Opacity on the host and its ancestors is already inherited by the bar.
    if (insideHost) opacity *= Number(style.opacity);
  }
  return opacity;
}

/* -------------------------------------------------------------------------- */
/* Scrubber DOM                                                              */
/* -------------------------------------------------------------------------- */

function ensureReelScrubberCSS() {
  injectStylesheet(
    "content/features/video-scrubber/videoScrubber.css",
    "instafn-reel-scrubber"
  );
}

function findVideoHost(video, rect) {
  let host = video.parentElement;
  if (!host || !rect.width || !rect.height) return host;

  // Use the outermost video-sized ancestor. This includes Instagram's
  // playback overlays while keeping the scrubber inside the reel/story that
  // scrolls, clips, and fades as one unit.
  for (
    let candidate = host;
    candidate && candidate !== document.body;
    candidate = candidate.parentElement
  ) {
    const bounds = candidate.getBoundingClientRect();
    if (
      bounds.width >= rect.width * 0.9 &&
      bounds.height >= rect.height * 0.9 &&
      bounds.width <= rect.width * 1.2 + 32 &&
      bounds.height <= rect.height * 1.2 + 32 &&
      bounds.left <= rect.left + 2 &&
      bounds.right >= rect.right - 2 &&
      bounds.top <= rect.top + 2 &&
      bounds.bottom >= rect.bottom - 2
    ) {
      host = candidate;
    }
  }
  return host;
}

function setVideoHost(video, host) {
  const els = video._ifnScrubber;
  if (!els || !host || els.host === host) return;
  releaseVideoHost(els.host);
  let state = hostUsers.get(host);
  if (!state) {
    state = {
      count: 0,
      addedClass: window.getComputedStyle(host).position === "static",
    };
    if (state.addedClass) host.classList.add(HOST_CLASS);
    hostUsers.set(host, state);
  }
  state.count++;
  els.host = host;
  host.appendChild(els.container);
}

function releaseVideoHost(host) {
  const state = host && hostUsers.get(host);
  if (!state || --state.count > 0) return;
  if (state.addedClass) host.classList.remove(HOST_CLASS);
  hostUsers.delete(host);
}

function buildScrubberDOM() {
  const container = document.createElement("div");
  container.className = "instafn-reel-scrubber";

  const track = document.createElement("div");
  track.className = "instafn-reel-scrubber-track";

  const progress = document.createElement("div");
  progress.className = "instafn-reel-scrubber-progress";

  const pill = document.createElement("div");
  pill.className = "instafn-reel-time-pill";
  pill.textContent = "0:00 / 0:00";

  track.appendChild(progress);
  container.appendChild(track);
  container.appendChild(pill);
  return container;
}

function formatTime(seconds) {
  if (!isFinite(seconds) || isNaN(seconds)) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatRange(current, total) {
  return `${formatTime(current)} / ${formatTime(total)}`;
}

/* -------------------------------------------------------------------------- */
/* Per-frame positioning + progress                                           */
/* -------------------------------------------------------------------------- */

function refreshVisibility(video) {
  const els = video._ifnScrubber;
  const st = video._ifnState;
  if (!els || !st) return;
  const visible = st.hover || st.scrubbing;
  els.container.classList.toggle("instafn-scrubber-visible", visible);
}

function positionScrubber(video, rect) {
  const els = video._ifnScrubber;
  if (!els || !els.host) return;
  const host = els.host;
  const bounds = host.getBoundingClientRect();
  const scaleX = bounds.width / host.offsetWidth || 1;
  const scaleY = bounds.height / host.offsetHeight || 1;
  const c = els.container;
  c.style.display = "block";
  c.style.left = `${(rect.left - bounds.left) / scaleX + host.scrollLeft - host.clientLeft}px`;
  c.style.width = `${rect.width / scaleX}px`;
  c.style.top = `${(rect.bottom - bounds.top) / scaleY + host.scrollTop - host.clientTop - BAR_HEIGHT}px`;
}

function updateProgress(video) {
  const els = video._ifnScrubber;
  const st = video._ifnState;
  if (!els || !st || st.scrubbing) return;
  if (!video.duration || !isFinite(video.duration) || video.duration <= 0) {
    return;
  }
  const percent = Math.max(
    0,
    Math.min(100, (video.currentTime / video.duration) * 100)
  );
  els.progress.style.setProperty("width", `${percent}%`, "important");
}

function cleanupVideo(video) {
  activeVideos.delete(video);
  video.removeAttribute("data-instafn-scrubber");
  video._ifnState?.cancelScrub?.();
  const els = video._ifnScrubber;
  if (els && els.container) els.container.remove();
  if (els) releaseVideoHost(els.host);
  delete video._ifnScrubber;
  delete video._ifnState;
}

function ensureRaf() {
  if (rafRunning) return;
  rafRunning = true;
  const loop = () => {
    if (lastLocation !== window.location.href) {
      lastLocation = window.location.href;
      mouseX = -1;
      mouseY = -1;
      for (const video of activeVideos) video._ifnState?.cancelScrub?.();
    }
    for (const video of activeVideos) {
      if (!video.isConnected || hasNativeScrubber(video)) {
        cleanupVideo(video);
        continue;
      }
      const els = video._ifnScrubber;
      const st = video._ifnState;
      if (!els || !st) continue;

      const rect = video.getBoundingClientRect();
      if (
        (!els.host || !els.host.contains(video) || !st.hostResolved) &&
        rect.width &&
        rect.height
      ) {
        setVideoHost(video, findVideoHost(video, rect));
        st.hostResolved = true;
      }
      const onscreen =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth;

      // Hover = cursor within the video's box (grown a little at the bottom so
      // the thin bar itself stays reachable).
      const inVideo =
        onscreen &&
        pointInRect(mouseX, mouseY, {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom + 6,
        });
      // Test inside the video's rectangle even when the pointer is on the
      // small area just below it.
      st.hover = inVideo && isVideoSurfaceAt(
        video, rect, mouseX, Math.min(mouseY, rect.bottom - 1)
      );

      // Live streams and videos whose metadata has not loaded yet cannot be
      // scrubbed. Recheck every frame so the bar appears once duration is known.
      const seekable = Number.isFinite(video.duration) && video.duration > 0;
      const opacity = (inVideo || st.scrubbing)
        ? getVideoOpacity(video, els.host)
        : 0;
      if (inVideo || st.scrubbing) {
        els.container.style.setProperty("--instafn-video-opacity", opacity);
      }
      const uncovered =
        (inVideo || st.scrubbing) &&
        opacity > 0 &&
        isBarUncovered(video, rect);
      if (!uncovered && st.scrubbing) st.cancelScrub();
      const visible = seekable && uncovered && (st.hover || st.scrubbing);
      if (!onscreen) {
        els.container.style.display = "none";
      } else if (visible) {
        positionScrubber(video, rect);
        updateProgress(video);
      }
      els.container.classList.toggle("instafn-scrubber-visible", visible);
    }
    if (activeVideos.size === 0) {
      rafRunning = false;
      return;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/* -------------------------------------------------------------------------- */
/* Interactions                                                               */
/* -------------------------------------------------------------------------- */

function attachTrackListeners(video, track) {
  const st = video._ifnState;

  const percentFromEvent = (e) => {
    const rect = track.getBoundingClientRect();
    if (rect.width === 0) return null;
    const clientX =
      e.clientX !== undefined ? e.clientX : e.touches?.[0]?.clientX;
    if (clientX === undefined) return null;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    return (x / rect.width) * 100;
  };

  const showPill = (percent) => {
    const els = video._ifnScrubber;
    if (!els || !video.duration || !isFinite(video.duration)) return;
    els.pill.textContent = formatRange(
      (percent / 100) * video.duration,
      video.duration
    );
    els.pill.classList.add("visible");
  };

  const scrub = (e) => {
    if (!st.scrubbing) return;
    const els = video._ifnScrubber;
    const percent = percentFromEvent(e);
    if (percent === null || !els) return;
    if (video.duration && isFinite(video.duration) && video.duration > 0) {
      video.currentTime = (percent / 100) * video.duration;
      els.progress.style.setProperty("width", `${percent}%`, "important");
      showPill(percent);
    }
  };

  const onMove = (e) => {
    if (!st.scrubbing) return;
    if (e.cancelable && e.type === "touchmove") e.preventDefault();
    scrub(e);
  };

  const finishScrubbing = (resume) => {
    if (!st.scrubbing) return;
    st.scrubbing = false;
    const els = video._ifnScrubber;
    if (els) {
      els.pill.classList.remove("visible");
    }
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.removeEventListener("touchmove", onMove);
    document.removeEventListener("touchend", onUp);
    refreshVisibility(video);
    if (resume && st.wasPlaying) video.play().catch(() => {});
  };
  const onUp = () => finishScrubbing(true);
  st.cancelScrub = () => finishScrubbing(false);

  const onDown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    st.scrubbing = true;
    st.wasPlaying = !video.paused;
    video.pause();
    refreshVisibility(video);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onUp);
    scrub(e);
  };

  track.addEventListener("mousedown", onDown);
  track.addEventListener("touchstart", onDown, { passive: false });

  // A plain click (no drag) still seeks without triggering reel navigation.
  track.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (st.scrubbing) return;
    const percent = percentFromEvent(e);
    if (percent !== null && video.duration && isFinite(video.duration)) {
      video.currentTime = (percent / 100) * video.duration;
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Processing                                                                 */
/* -------------------------------------------------------------------------- */

function hasNativeScrubber(video) {
  // DM videos use "Open Video" even before their player controls mount.
  // Detect the sibling player too, without depending on translated labels or
  // the page URL (DM viewers can also open over other Instagram pages).
  if (
    video.hasAttribute("controls") ||
    video.getAttribute("aria-label")?.toLowerCase() === "open video"
  ) {
    return true;
  }
  return !!video.parentElement?.querySelector(
    ':scope > [data-instancekey] [role="slider"][aria-orientation="horizontal"]'
  );
}

function processVideo(video) {
  if (!isEnabled || !video || video.tagName !== "VIDEO") return;
  if (hasNativeScrubber(video)) {
    cleanupVideo(video);
    return;
  }
  if (video._ifnScrubber && video._ifnScrubber.container.isConnected) return;
  dbg("attach scrubber", { path: window.location.pathname });

  ensureReelScrubberCSS();
  video.dataset.instafnScrubber = "true";

  const container = buildScrubberDOM();

  video._ifnScrubber = {
    container,
    host: null,
    track: container.querySelector(".instafn-reel-scrubber-track"),
    progress: container.querySelector(".instafn-reel-scrubber-progress"),
    pill: container.querySelector(".instafn-reel-time-pill"),
  };
  video._ifnState = {
    scrubbing: false,
    wasPlaying: false,
    hover: false,
    hostResolved: false,
  };

  setVideoHost(video, video.parentElement);
  attachTrackListeners(video, video._ifnScrubber.track);

  ensureMouseTracking();
  activeVideos.add(video);
  ensureRaf();
}

function scanExistingVideos() {
  const videos = document.querySelectorAll("video");
  dbg(`scan: ${videos.length} <video>`);
  videos.forEach(processVideo);
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

function disableVideoScrubber() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  for (const video of Array.from(activeVideos)) {
    cleanupVideo(video);
  }
}

export function initVideoScrubber(enabled = false) {
  if (enabled && !isEnabled) lastLocation = window.location.href;
  isEnabled = enabled;
  dbg("init, enabled =", enabled);

  if (!isEnabled) {
    disableVideoScrubber();
    return;
  }

  scanExistingVideos();

  if (!observer) {
    observer = new MutationObserver((mutations) => {
      if (!isEnabled) return;
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          if (node.tagName === "VIDEO") {
            processVideo(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("video").forEach(processVideo);
          }
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

export function updateVideoScrubber() {
  scanExistingVideos();
}

export function isVideoScrubberActive() {
  return isEnabled;
}
