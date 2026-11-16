import { injectScript } from "../../utils/scriptInjector.js";
import { injectStylesheet } from "../../utils/styleLoader.js";
import { watchUrlChanges } from "../../utils/domObserver.js";
import { showToast, CHECK_ICON } from "../../ui/toast.js";
import { normalizeRecipients } from "./recipients.js";
import { resolveSharedMedia } from "./media.js";

const SOURCE = "instafn-quick-send";
const HOLD_MS = 350;
let enabled = false;
let wired = false;
let bridgeReady;
let press = null;
let pill = null;
let anchor = null;
let activeMediaId = null;
let frame = 0;
let generation = 0;
let swallowUntil = 0;
let sending = null;
let cancelledHoldId = null;
const account = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/)?.[1] || "";
const post = (payload) => window.postMessage({ source: SOURCE, ...payload }, location.origin);

function ensureBridge() {
  if (!bridgeReady) bridgeReady = new Promise((resolve, reject) => {
    injectScript("content/features/quick-send/bridge.js", {
      onLoad: resolve,
      onError: () => reject(new Error("Quick send couldn’t load. Reload Instagram and try again.")),
    });
  });
  return bridgeReady;
}

async function requestBridge(type, payload = {}, signal) {
  await ensureBridge();
  if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
  const owner = account();
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = (error, result) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      error ? reject(error) : resolve(result);
    };
    const receive = (event) => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin ||
          data?.source !== SOURCE || data.type !== "result" || data.requestId !== requestId) return;
      if (owner !== account() || data.owner !== owner) return finish(new Error("Instagram account changed. Try again."));
      finish(data.error ? new Error(data.error) : null, data);
    };
    const timer = setTimeout(() => finish(new Error(type === "send"
      ? "Couldn’t confirm the send. Check the chat before trying again."
      : "Couldn’t load suggestions. Try the regular share menu.")), 12000);
    window.addEventListener("message", receive);
    post({ type, requestId, owner, ...payload });
  });
}

async function resolveSourceMedia(source, signal) {
  const id = resolveSharedMedia(source);
  if (id || !source?.isConnected) return id;
  const anchorId = crypto.randomUUID();
  source.setAttribute("data-instafn-quick-send-anchor", anchorId);
  try {
    const result = await requestBridge("resolve-media", { anchorId }, signal);
    return source.isConnected ? result.mediaId || null : null;
  } finally {
    if (source.getAttribute("data-instafn-quick-send-anchor") === anchorId)
      source.removeAttribute("data-instafn-quick-send-anchor");
  }
}

export function findShareButton(target) {
  if (!target?.closest || target.closest('.instafn-quick-send, [data-instafn-dl-injected], nav, a[href^="/direct"]')) return null;
  const controls = 'button, [role="button"]';
  const icons = 'svg[aria-label^="Share"], svg[aria-label="Send post"], svg[aria-label="Direct"]';
  const button = target.closest(controls);
  if (button && (/^Share(?:\s|$)/i.test(button.getAttribute("aria-label") || "") || button.querySelector(icons))) return button;

  // Instagram renders the share count as a sibling button, inside a small
  // wrapper with the icon. Include that wrapper and its gap in the hold target,
  // but always return the icon's actual button for media lookup / positioning.
  for (let node = target, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
    if (node.matches('article, section, main, nav, body, [role="dialog"]')) break;
    const shares = [...node.querySelectorAll(icons)];
    if (shares.length > 1) return null;
    if (!shares.length) continue;
    const source = shares[0].closest(controls);
    if (!source || !node.contains(source)) return null;
    if ([...node.querySelectorAll('svg, a[href], input, textarea')].some((el) => !source.contains(el))) return null;
    const others = [...node.querySelectorAll(controls)].filter((el) => el !== source && !source.contains(el));
    // Count-only siblings are allowed. Likes, comments, reposts and other
    // neighboring actions must never inherit this share button's hold handler.
    if (others.some((el) => !/^[\d\s.,\u00a0]+[\p{L}]*\+?$/u.test(el.textContent.trim()))) return null;
    const rect = node.getBoundingClientRect();
    if (rect.width > 180 || rect.height > 180) return null;
    return source;
  }
  return null;
}

function cancelPress() { clearTimeout(press?.timer); press = null; }
function close(restoreFocus = false, animate = false) {
  const source = anchor;
  if (press?.opened) cancelledHoldId = press.id;
  generation++;
  cancelPress();
  cancelAnimationFrame(frame);
  const leaving = pill;
  if (leaving && animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const visual = getComputedStyle(leaving);
    leaving.style.setProperty("--iqs-exit-opacity", visual.opacity);
    leaving.style.setProperty("--iqs-exit-filter", visual.filter);
    leaving.style.setProperty("--iqs-exit-transform", visual.transform);
    // Retire the interactive pill immediately; only its visual exit remains.
    leaving.removeAttribute("id");
    leaving.setAttribute("aria-hidden", "true");
    leaving.inert = true;
    leaving.classList.add("iqs-leaving");
    leaving.addEventListener("animationend", () => leaving.remove(), { once: true });
    setTimeout(() => leaving.remove(), 170);
  } else leaving?.remove();
  pill = null;
  anchor = null;
  activeMediaId = null;
  if (restoreFocus && source?.isConnected) source.focus({ preventScroll: true });
}

function place() {
  if (!pill || !anchor?.isConnected || pill.dataset.owner !== account()) return close();
  const rect = anchor.getBoundingClientRect();
  if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) return close();
  const width = pill.offsetWidth;
  const height = pill.offsetHeight;
  const left = Math.max(12, Math.min(innerWidth - width - 12, rect.left + rect.width / 2 - width / 2));
  const above = rect.top - height - 2;
  // Leave room above the pill for the enlarged avatar and its name.
  const placeAbove = above >= 40;
  const top = placeAbove ? above : Math.max(40, Math.min(innerHeight - height - 12, rect.bottom + 2));
  const icon = anchor.querySelector("svg")?.getBoundingClientRect() || rect;
  pill.style.left = `${left}px`;
  pill.style.top = `${top}px`;
  // The origin intentionally sits outside the pill, at the share glyph itself,
  // so the whole surface grows out of that icon rather than its own lower edge.
  pill.style.transformOrigin = `${icon.left + icon.width / 2 - left}px ${icon.top + icon.height / 2 - top}px`;
  // Keep the hovered username within the viewport, too.
  pill.querySelectorAll('.iqs-name').forEach((label) => {
    const button = label.parentElement.getBoundingClientRect();
    const half = label.offsetWidth / 2;
    const center = button.left + button.width / 2;
    label.style.marginLeft = `${Math.max(0, 12 + half - center) - Math.max(0, center + half - innerWidth + 12)}px`;
  });
  frame = requestAnimationFrame(place);
}

function status(message) {
  if (!pill) return;
  pill.removeAttribute("aria-busy");
  pill.replaceChildren();
  const text = document.createElement("span");
  text.className = "iqs-status";
  text.setAttribute("role", "status");
  text.textContent = message;
  pill.append(text);
}

function loading() {
  pill.setAttribute("aria-busy", "true");
  pill.setAttribute("aria-label", "Loading quick send suggestions");
  // Reserve the final geometry so the pill doesn't jump as names arrive.
  for (let i = 0; i < 4; i++) {
    const slot = document.createElement("span");
    slot.className = "iqs-skeleton";
    slot.setAttribute("aria-hidden", "true");
    const circle = document.createElement("span");
    circle.className = "iqs-avatar";
    slot.append(circle);
    pill.append(slot);
  }
}

function avatar(recipient) {
  const element = document.createElement("span");
  element.className = "iqs-avatar";
  const urls = recipient.image ? [recipient.image] : recipient.avatars;
  if (!urls.length) element.textContent = Array.from(recipient.label)[0].toUpperCase();
  if (urls.length > 1) element.classList.add("iqs-composite");
  for (const url of urls) {
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.referrerPolicy = "no-referrer";
    let revealing = false;
    const reveal = () => {
      if (revealing || !img.naturalWidth) return;
      revealing = true;
      // Decode before fading, and allow the transparent state to paint even
      // when the browser serves a cached image before the pill is mounted.
      Promise.resolve(img.decode?.()).catch(() => {}).then(() => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (img.isConnected) img.classList.add("iqs-loaded");
        }));
      });
    };
    img.addEventListener("load", reveal, { once: true });
    img.addEventListener("error", () => {
      element.classList.remove("iqs-composite");
      element.textContent = Array.from(recipient.label)[0].toUpperCase();
    }, { once: true });
    img.src = url;
    element.append(img);
    if (img.complete) reveal();
  }
  return element;
}

async function choose(recipient) {
  if (sending || !enabled || !pill || pill.dataset.owner !== account()) return;
  const mediaId = activeMediaId;
  const source = anchor;
  close(false, true);
  const controller = new AbortController();
  sending = controller;
  try {
    if (!mediaId || await resolveSourceMedia(source, controller.signal) !== mediaId) {
      showToast("The post changed. Hold its share icon again.");
      return;
    }
    showToast(`Sending to ${recipient.label}…`, { id: "instafn-quick-send-status", duration: 12000 });
    const result = await requestBridge("send", {
      mediaId, recipient: { kind: recipient.group ? "thread" : "user", id: recipient.id },
    }, controller.signal);
    if (!result.messageId) throw new Error("Couldn’t confirm the send. Check the chat before trying again.");
    showToast(`Sent to ${recipient.label}`, { id: "instafn-quick-send-status", icon: CHECK_ICON });
  } catch (error) {
    if (error.name !== "AbortError") showToast(error.message, { id: "instafn-quick-send-status", duration: 4500 });
    else document.getElementById("instafn-quick-send-status")?.remove();
  } finally {
    if (sending === controller) sending = null;
  }
}

async function open(source) {
  close();
  anchor = source;
  const current = generation;
  injectStylesheet("content/features/quick-send/quick-send.css");
  pill = document.createElement("div");
  pill.id = "instafn-quick-send";
  pill.className = "instafn-quick-send";
  pill.dataset.owner = account();
  pill.setAttribute("role", "group");
  pill.setAttribute("aria-label", "Quick send — choose a recipient");
  document.body.append(pill);
  loading();
  place();
  try {
    const mediaId = await resolveSourceMedia(source);
    if (generation !== current || !enabled || !pill) return;
    if (!mediaId) return status("Couldn’t identify a post or reel here. Use a regular click to share.");
    activeMediaId = mediaId;
    const result = await requestBridge("load");
    const recipients = normalizeRecipients(result.items);
    if (generation !== current || !enabled || !pill) return;
    if (!recipients.length) return status("No recent recipients yet.");
    pill.removeAttribute("aria-busy");
    pill.setAttribute("aria-label", "Quick send — choose a recipient");
    pill.replaceChildren();
    for (const recipient of recipients) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "iqs-person";
      button.setAttribute("aria-label", `Send to ${recipient.label}`);
      const name = document.createElement("span");
      name.className = "iqs-name";
      name.textContent = recipient.label;
      button.append(avatar(recipient), name);
      button.addEventListener("click", () => choose(recipient));
      pill.append(button);
    }
  } catch (error) {
    if (generation === current && pill) status(error.message);
  }
}

function onDown(event) {
  if (!enabled || event.button !== 0 || event.isPrimary === false || sending) return;
  if (pill?.contains(event.target)) { swallowUntil = 0; return; }
  cancelledHoldId = null;
  swallowUntil = 0;
  const source = findShareButton(event.target);
  close();
  if (!source) return;
  const state = { source, id: event.pointerId, x: event.clientX, y: event.clientY, opened: false };
  press = state;
  state.timer = setTimeout(() => {
    if (press !== state || !source.isConnected) return;
    state.opened = true;
    open(source);
    // open() closes any previous pill, so restore the current hold afterwards.
    press = state;
    try { if (event.target.hasPointerCapture?.(event.pointerId)) event.target.releasePointerCapture(event.pointerId); } catch { /* no capture */ }
  }, HOLD_MS);
}

function onMove(event) {
  if (!press || press.id !== event.pointerId) return;
  if (!press.opened) {
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10 &&
        findShareButton(document.elementFromPoint(event.clientX, event.clientY)) !== press.source) cancelPress();
    return;
  }
  const hovered = document.elementFromPoint(event.clientX, event.clientY)?.closest('.iqs-person');
  pill?.querySelectorAll('.iqs-person').forEach((button) => { button.dataset.active = String(button === hovered); });
}

function onUp(event) {
  if (cancelledHoldId === event.pointerId) {
    swallowUntil = performance.now() + 700;
    cancelledHoldId = null;
  }
  if (!press || press.id !== event.pointerId) return;
  const opened = press.opened;
  cancelPress();
  if (!opened) return;
  swallowUntil = performance.now() + 700;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.iqs-person');
  if (target && pill?.contains(target)) target.click();
  // Releasing anywhere else cancels, even while suggestions are still loading.
  // close() advances the generation so a late response cannot reopen the pill.
  if (pill) close(false, true);
}

function onKey(event) {
  if (!enabled) return;
  if (event.key === "Escape") {
    if (pill || press) { event.preventDefault(); event.stopPropagation(); }
    sending?.abort();
    close(true);
    return;
  }
  if (pill) {
    if (event.key === "Tab") { close(); return; }
    const buttons = [...pill.querySelectorAll("button")];
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) && buttons.length) {
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
        (index + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next].focus();
    }
    return;
  }
}

export function initQuickSend(value) {
  enabled = !!value;
  if (!enabled) { sending?.abort(); close(); swallowUntil = 0; }
  if (enabled || bridgeReady) ensureBridge().then(() => post({ type: "configure", enabled })).catch(() => {});
  if (wired) return;
  wired = true;
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("pointermove", onMove, true);
  document.addEventListener("pointerup", onUp, true);
  document.addEventListener("pointercancel", (event) => {
    if (press && event.pointerId === press.id) close();
  }, true);
  document.addEventListener("click", (event) => {
    if (event.isTrusted && (press?.opened || performance.now() < swallowUntil)) {
      // Permit our explicit avatar click on pointerup; eat the browser's
      // subsequent click, which can be retargeted to the underlying post.
      event.preventDefault(); event.stopImmediatePropagation();
      swallowUntil = 0;
    }
  }, true);
  document.addEventListener("contextmenu", (event) => {
    if (press?.opened || (press && findShareButton(event.target))) event.preventDefault();
  }, true);
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("scroll", (event) => {
    if (!press || press.opened) return;
    const scroller = event.target;
    if (scroller === document || scroller === window || scroller.contains?.(press.source)) cancelPress();
  }, true);
  window.addEventListener("blur", () => { sending?.abort(); close(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { sending?.abort(); close(); } });
  watchUrlChanges(() => { sending?.abort(); close(); });
}
