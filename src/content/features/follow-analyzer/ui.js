import {
  loadPreviousSnapshot,
  extractUsernames,
  computeFollowAnalysis,
  getProfilePicData,
  fetchUserInfo,
  updateFriendship,
  getMeCached,
  isOwnProfile,
  getProfileUsernameFromPath,
  getSessionUserId,
} from "./logic.js";
import {
  createFriendshipStore,
  friendshipFromResponse,
  getFollowConfirmationSetting,
} from "./friendship-state.js";
import { injectStylesheet } from "../../utils/styleLoader.js";
import { createModal, confirmModal } from "../../ui/modal.js";
import { showToast } from "../../ui/toast.js";
import { findReferenceButton } from "./find-reference-button.js";
import { requestScanHistory } from "./history.js";
import { createLogTable, createLogRow, createLogCell, createLogAction, createLogEmptyRow, formatLogTimestamp } from "../../ui/log-table.js";

const ensureStyles = () =>
  injectStylesheet(
    "content/features/follow-analyzer/follow-analyzer.css",
    "instafn-follow-analyzer"
  );

const INLINE_SCAN_BUTTON_SELECTOR = ".instafn-scan-btn:not(.instafn-scan-fab)";
const SCAN_BUTTON_ID = "instafn-scan-button";

let currentUsername = null;
let isInjecting = false;
let retryCount = 0;
// Retries are frame-tight (requestAnimationFrame, ~16ms) rather than every
// 500ms, so when Instagram paints its profile buttons incrementally and the
// first injection attempt misses the reference, we recover within a frame or
// two — before the late insertion is perceptible — instead of popping in half a
// second later and shifting the button row. ~90 frames ≈ 1.5s covers a slow
// header render; the always-on observer remains the primary, immediate path.
const MAX_RETRIES = 90;

/**
 * Check if we're on the user's own profile by looking for "Edit profile" or "View archive" buttons
 * This is synchronous and doesn't require async API calls
 */
function isOwnProfileSync() {
  const buttonTexts = ["Edit profile", "Edit Profile", "View archive"];
  const allButtons = Array.from(
    document.querySelectorAll("button, [role='button'], a[role='link']")
  );

  return buttonTexts.some((buttonText) => {
    return allButtons.some((el) => {
      const text = el.textContent?.trim();
      return text === buttonText;
    });
  });
}

/**
 * Create the Follow Analyzer button wrapper
 * Clones the structure of a reference button to match Instagram's styling
 */
function createScanButtonWrapper(reference) {
  const buttonWrapper = reference.wrapper.cloneNode(true);
  const button = reference.wrapper === reference.button
    ? buttonWrapper
    : buttonWrapper.querySelector("button, [role='button'], a[role='link']");
  // DOM cloning preserves the native layout without copying React listeners.
  for (const node of [buttonWrapper, ...buttonWrapper.querySelectorAll("*")]) {
    for (const attr of [...node.attributes]) {
      if (/^on/i.test(attr.name) || ["id", "href", "target", "aria-labelledby", "aria-describedby"].includes(attr.name)) {
        node.removeAttribute(attr.name);
      }
    }
  }
  buttonWrapper.id = SCAN_BUTTON_ID;
  button.classList.add("instafn-scan-btn");
  button.setAttribute("role", "button");
  button.setAttribute("tabindex", "0");
  button.setAttribute("aria-label", "Analyze");
  if (button.tagName === "BUTTON") button.type = "button";
  // The native action can be an anchor; its active/link rules otherwise turn
  // the cloned label blue or underline it when pressed.
  for (const node of [button, ...button.querySelectorAll("*")]) {
    node.style.setProperty("color", "rgb(var(--ig-colors-button-secondary-text, var(--ig-primary-text)))", "important");
    node.style.setProperty("text-decoration", "none", "important");
  }
  function replaceLabel(node) {
    for (const child of node.childNodes) {
      if (child.nodeType === 3 && child.textContent.trim()) child.textContent = "Analyze";
      else if (child.nodeType === 1) replaceLabel(child);
    }
  }
  replaceLabel(button);
  return { buttonWrapper, button };
}

export function createFollowButton(
  username,
  isFollowing,
  cachedUserData = null,
  store = createFriendshipStore(getSessionUserId())
) {
  ensureStyles();
  const btn = document.createElement("button");
  btn.className = "instafn-follow-btn";
  const record = store.get({ ...cachedUserData, username }, isFollowing);
  const render = () => {
    btn.classList.toggle("following", record.following || record.outgoingRequest);
    btn.textContent = record.outgoingRequest ? "Requested" : record.following ? "Following" : "Follow";
    btn.disabled = record.busy || !store.viewerId;
  };
  record.subscribe(render);
  render();
  // Hydrate locally when a history view opens; no Instagram request is needed.
  record.refresh().catch(() => {});
  btn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (record.busy || !store.viewerId) return;
    record.busy = true;
    record.notify();
    try {
      await record.refresh();
      const shouldFollow = !record.following && !record.outgoingRequest;
      const action = record.outgoingRequest ? "cancel the follow request for" : shouldFollow ? "follow" : "unfollow";
      if (await getFollowConfirmationSetting()) {
        const confirmed = await confirmModal({
          title: record.outgoingRequest ? "Cancel follow request" : `Confirm ${shouldFollow ? "follow" : "unfollow"}`,
          message: `Do you want to ${action} @${username}?`,
          confirmText: record.outgoingRequest ? "Cancel request" : shouldFollow ? "Follow" : "Unfollow",
        });
        if (!confirmed) return;
      }
      const userInfo = cachedUserData?.id || cachedUserData?.pk
        ? cachedUserData
        : await fetchUserInfo(username);
      const userId = userInfo?.id || userInfo?.pk;
      if (!userId) throw new Error("Could not get the user ID for this action.");
      if (getSessionUserId() !== store.viewerId) {
        throw new Error("Your Instagram account changed. Reopen the analyzer and try again.");
      }
      const result = await updateFriendship(userId, shouldFollow);
      const state = friendshipFromResponse(result, shouldFollow);
      try {
        await record.save(state);
      } catch (_) {
        // The action succeeded: keep the confirmed state even if disk storage fails.
        showToast("Follow status updated, but could not be saved locally.");
      }
    } catch (err) {
      showToast(`Could not update @${username}: ${err.message}`);
    } finally {
      record.busy = false;
      record.notify();
    }
  });
  return btn;
}

let scanBtnObserver = null;

let isEnabled = false;

// Install the row sizing before inserting Analyze, so all three slots are
// measured together on the first paint. Keep Instagram's row spacing intact.
function ensureProfileRowSizing() {
  if (document.getElementById("instafn-profile-row-sizing")) return;
  const style = document.createElement("style");
  style.id = "instafn-profile-row-sizing";
  style.textContent = `
    .instafn-profile-action-row > .instafn-profile-action-slot {
      flex: 1 1 0% !important;
      min-width: 0 !important;
      box-sizing: border-box !important;
    }
    .instafn-profile-action-row .instafn-profile-action-button {
      width: 100% !important;
      box-sizing: border-box !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

/**
 * Inject the Follow Analyzer button
 * Only works on own profile (when "Edit profile" or "View archive" buttons are present)
 */
export function injectScanButton() {
  if (!isEnabled) return;
  if (isInjecting) return;

  // Only inject on own profile by looking for "Edit profile" or "View archive" buttons
  if (!isOwnProfileSync()) {
    removeScanButton();
    retryCount = 0;
    return;
  }

  const username = getProfileUsernameFromPath();
  if (!username) {
    const existing = document.getElementById(SCAN_BUTTON_ID);
    if (existing) existing.remove();
    currentUsername = null;
    retryCount = 0;
    return;
  }

  // Check if button already exists for this profile
  const existing = document.getElementById(SCAN_BUTTON_ID);
  if (existing && currentUsername === username) {
    return; // Already injected for this profile
  }

  // Remove button if it's for a different profile
  if (existing && currentUsername !== username) {
    existing.remove();
  }

  currentUsername = username;

  // Find reference button (Edit profile or View archive)
  const reference = findReferenceButton();
  if (!reference) {
    if (retryCount < MAX_RETRIES) {
      retryCount++;
      requestAnimationFrame(() => injectScanButton());
    } else {
      console.warn(
        "[Instafn Follow Analyzer] Max retries reached, giving up on button injection"
      );
      retryCount = 0;
    }
    return;
  }

  // Check if button already exists in this container
  if (reference.container.querySelector(`#${SCAN_BUTTON_ID}`)) {
    retryCount = 0;
    return;
  }

  isInjecting = true;
  try {
    const { buttonWrapper, button } = createScanButtonWrapper(reference);
    if (button) {
      button.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          const overlay = await openModal("Follow analysis");
          await renderScanButton(
            overlay.querySelector(".instafn-content"),
            overlay
          );
        } catch (err) {
          showToast("Failed to open analyzer: " + (err?.message || String(err)));
        }
      });
    }

    if (button.tagName !== "BUTTON") button.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        button.click();
      }
    });

    ensureProfileRowSizing();
    reference.container.classList.add("instafn-profile-action-row");
    reference.branches.forEach(branch => branch.classList.add("instafn-profile-action-slot"));
    reference.actions.forEach(action => {
      if (reference.branches.some(branch => branch === action || branch.contains(action))) {
        action.classList.add("instafn-profile-action-button");
      }
    });
    buttonWrapper.classList.add("instafn-profile-action-slot");
    button.classList.add("instafn-profile-action-button");
    // Put Analyze after the existing profile actions.
    reference.container.appendChild(buttonWrapper);

    console.log("[Instafn Follow Analyzer] Button injected successfully");
    retryCount = 0;
  } finally {
    isInjecting = false;
  }
}

export function setScanButtonEnabled(enabled) {
  isEnabled = enabled;
  if (enabled) {
    setupScanButtonObserver();
  } else {
    scanBtnObserver?.disconnect();
    scanBtnObserver = null;
    removeScanButton();
    currentUsername = null;
    retryCount = 0;
  }
}

/**
 * Set up DOM observer to watch for button container changes
 * Should be called once during initialization
 */
export function setupScanButtonObserver() {
  if (scanBtnObserver) return; // Already set up

  scanBtnObserver = new MutationObserver(() => {
    // Only inject on own profile
    if (!isOwnProfileSync()) {
      removeScanButton();
      return;
    }
    const username = getProfileUsernameFromPath();
    if (username && !document.getElementById(SCAN_BUTTON_ID)) {
      // Button doesn't exist but we're on own profile - try to inject
      injectScanButton();
    }
  });
  scanBtnObserver.observe(document.documentElement || document, {
    childList: true,
    subtree: true,
  });
}

export function removeScanButton() {
  const existing = document.getElementById(SCAN_BUTTON_ID);
  if (existing) {
    const row = existing.parentElement;
    existing.remove();
    if (row?.classList.contains("instafn-profile-action-row")) {
      row.classList.remove("instafn-profile-action-row");
      row.querySelectorAll(".instafn-profile-action-slot").forEach(slot => slot.classList.remove("instafn-profile-action-slot"));
      row.querySelectorAll(".instafn-profile-action-button").forEach(button => button.classList.remove("instafn-profile-action-button"));
    }
  }
  // Also remove any FAB buttons
  document.querySelectorAll(".instafn-scan-fab").forEach((el) => el.remove());
  currentUsername = null;
  retryCount = 0;
}

export function resetRetryCount() {
  retryCount = 0;
}

export function getCurrentUsername() {
  return currentUsername;
}

export function initFollowAnalyzerEarly() {
  setScanButtonEnabled(true);
  injectScanButton();
}

function configureAnalyzerModal(modal, viewingScan = false) {
  modal.classList.add("instafn-follow-analyzer-modal");
  modal.classList.toggle("instafn-follow-analyzer-results", viewingScan);
  modal.classList.remove("instafn-follow-analyzer-history");
  modal.classList.remove("instafn-modal--wide");
}

export async function openModal(titleText) {
  ensureStyles();
  const overlay = await createModal(titleText || "Follow analyzer", {
    showTabs: true,
  });
  configureAnalyzerModal(overlay.querySelector(".instafn-modal"));
  renderHomeShell(overlay.querySelector(".instafn-content"));
  return overlay;
}

export function confirmWithModal({
  title = "Confirm",
  message = "Are you sure?",
  confirmText = "Confirm",
  cancelText = "Cancel",
  container,
} = {}) {
  ensureStyles();
  return confirmModal({ title, message, confirmText, cancelText, container });
}

function renderHomeShell(content) {
  content.innerHTML = `
    <div class="instafn-analyzer-screen">
      <svg class="instafn-analyzer-home-icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="9" cy="8" r="3.5"/><path d="M2.5 20v-1.5A5.5 5.5 0 0 1 8 13h2a5.5 5.5 0 0 1 5.5 5.5V20M16 4.5a3.5 3.5 0 0 1 0 7M18 14a5 5 0 0 1 3.5 4.8V20"/>
      </svg>
      <p class="instafn-modal-description">
        See who follows you back and what’s changed.
      </p>
      <p class="instafn-modal-description instafn-analyzer-note">
        Scan once a day at most. Ensure your combined follower and following count is below 13,000 before using.
      </p>
      <div class="instafn-button-container">
        <button id="instafn-view-history" class="instafn-secondary-button">View History</button>
        <button id="instafn-start-scan" class="instafn-primary-button">New Scan</button>
      </div>
    </div>
  `;
}

export async function renderScanButton(content, overlay, me = null) {
  ensureStyles();
  overlay.querySelector(".instafn-modal-title").textContent = "Follow analysis";
  overlay.querySelector(".instafn-tabs").replaceChildren();
  configureAnalyzerModal(overlay.querySelector(".instafn-modal"));
  overlay.querySelector(".instafn-back")?.remove();
  renderHomeShell(content);
  const scanBtn = content.querySelector("#instafn-start-scan");
  const viewHistoryBtn = content.querySelector("#instafn-view-history");
  const rememberHomeHeight = () => {
    const modal = overlay.querySelector(".instafn-modal");
    const height = modal.getBoundingClientRect().height;
    if (height > 0) modal.style.setProperty("--instafn-analyzer-home-height", `${height}px`);
  };
  viewHistoryBtn.addEventListener("click", () => {
    rememberHomeHeight();
    renderScanHistory(content, overlay, me);
  });

  scanBtn.addEventListener("click", async () => {
    rememberHomeHeight();
    try {
      overlay.querySelector(".instafn-modal-title").textContent = "Scanning...";
      content.innerHTML = `
        <div class="instafn-loading-container instafn-analyzer-screen">
          <div class="instafn-loading-spinner"></div>
          <p class="instafn-loading-text">Scanning followers and following...</p>
        </div>
      `;
      const data = await computeFollowAnalysis();
      await renderAnalysisInto(content, data);
      setAnalyzerBack(overlay, () => renderScanHistory(content, overlay, data.me));
    } catch (err) {
      const isRateLimited = /429|Rate limited/i.test(err?.message || "");
      overlay.querySelector(".instafn-modal-title").textContent = "Scan Failed";
      content.innerHTML = `
        <div class="instafn-analyzer-screen">
          <div class="instafn-error-icon">⚠️</div>
          <h3 class="instafn-error-title">${
            isRateLimited ? "Rate Limited" : "Scan Failed"
          }</h3>
          <p class="instafn-error-message"></p>
          ${
            isRateLimited
              ? '<div class="instafn-error-hint">Tips: keep one Instagram tab open, disable ad blockers for instagram.com, and wait before retrying.</div>'
              : ""
          }
          <button data-instafn-close-error class="instafn-primary-button">Close</button>
        </div>
      `;
      content.querySelector(".instafn-error-message").textContent = isRateLimited
        ? "Instagram is rate limiting requests right now. Please wait before retrying and avoid running scans repeatedly."
        : err?.message || "The scan could not be completed. Please try again.";
      content.querySelector("[data-instafn-close-error]").addEventListener("click", () => {
        overlay._close();
      });
    }
  });
}

function getUserInfo(username, data, currentFollowerSet, currentFollowingSet) {
  const cached = getProfilePicData(username, data.latestSnapshot) ||
    getProfilePicData(username, data.cachedSnapshot) ||
    getProfilePicData(username, data.previousSnapshot);
  return {
    username,
    fullName: cached?.fullName || username,
    profilePic: cached?.profilePicBase64 || cached?.profilePicUrl || cached?.profilePic || null,
    isPrivate: !!cached?.isPrivate,
    isVerified: !!cached?.isVerified,
    id: cached?.id || null,
    isDeactivated: !!cached?.isDeactivated,
    isFollowing: currentFollowingSet.has(username),
    isFollowed: currentFollowerSet.has(username),
  };
}

function setAnalyzerBack(overlay, navigate) {
  overlay.querySelector(".instafn-back")?.remove();
  const back = document.createElement("button");
  back.className = "instafn-back";
  back.type = "button";
  back.setAttribute("aria-label", "Back");
  back.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m14 5-7 7 7 7"/></svg>';
  back.addEventListener("click", () => Promise.resolve(navigate()).catch(error => showToast(error.message)));
  overlay.querySelector(".instafn-modal-header").appendChild(back);
}

function analysisFromSnapshot(current, previous, latest) {
  const followers = new Set(extractUsernames(current.followers));
  const following = new Set(extractUsernames(current.following));
  return {
    me: { username: current.username, userId: current.userId },
    dontFollowYouBack: [...following].filter(u => !followers.has(u)),
    youDontFollowBack: [...followers].filter(u => !following.has(u)),
    mutuals: [...followers].filter(u => following.has(u)),
    peopleYouFollowed: current.peopleYouFollowed || [],
    peopleYouUnfollowed: current.peopleYouUnfollowed || [],
    newFollowers: current.newFollowers || [],
    lostFollowers: current.lostFollowers || [],
    cachedSnapshot: current,
    previousSnapshot: previous,
    latestSnapshot: latest,
    followers: current.followers,
    following: current.following,
  };
}

export async function renderScanHistory(content, overlay, me) {
  overlay.querySelector(".instafn-modal-title").textContent = "Scan history";
  configureAnalyzerModal(overlay.querySelector(".instafn-modal"));
  overlay.querySelector(".instafn-modal").classList.add("instafn-follow-analyzer-history");
  overlay.querySelector(".instafn-tabs").replaceChildren();
  setAnalyzerBack(overlay, () => renderScanButton(content, overlay, me));
  const headers = ["Scanned", "Followers", "Following", "New", "Lost", ""];
  const { container: tableContainer, table, tbody: body } = createLogTable(headers);
  table.classList.add("instafn-history-table");
  content.replaceChildren(tableContainer);
  tableContainer.setAttribute("aria-busy", "true");
  tableContainer.setAttribute("aria-label", "Loading scan history");
  for (let i = 0; i < 4; i++) {
    const row = document.createElement("tr");
    row.setAttribute("aria-hidden", "true");
    headers.forEach((_, index) => {
      const cell = createLogCell();
      const placeholder = document.createElement("span");
      placeholder.className = "instafn-history-skeleton";
      if (index === 0) placeholder.classList.add("instafn-history-skeleton-date");
      cell.appendChild(placeholder);
      row.appendChild(cell);
    });
    body.appendChild(row);
  }
  let rows;
  try {
    me = me || await getMeCached();
    if (!me) throw new Error("Could not determine your Instagram account.");
    if (!content.contains(tableContainer)) return;
    rows = await requestScanHistory("list", me);
  } catch (error) {
    if (!content.contains(tableContainer)) return;
    tableContainer.removeAttribute("aria-busy");
    tableContainer.removeAttribute("aria-label");
    body.replaceChildren(createLogEmptyRow(headers.length, error.message || "Could not load scan history."));
    return;
  }
  if (!content.contains(tableContainer)) return;
  tableContainer.removeAttribute("aria-busy");
  tableContainer.removeAttribute("aria-label");
  body.replaceChildren();
  if (!rows.length) {
    body.appendChild(createLogEmptyRow(headers.length, "No scans yet."));
    return;
  }
  for (const scan of rows) {
    const row = createLogRow();
    row.style.cursor = "pointer";
    const date = formatLogTimestamp(scan.ts);
    const timestampCell = createLogCell({ secondary: true });
    timestampCell.textContent = date;
    row.appendChild(timestampCell);
    for (const value of [scan.followers, scan.following, scan.newFollowers, scan.lostFollowers]) {
      const cell = createLogCell();
      cell.textContent = String(value);
      row.appendChild(cell);
    }
    const { cell, button: view } = createLogAction(`View scan from ${date}`);
    view.className = "instafn-history-view";
    view.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';
    row.appendChild(cell);
    row.addEventListener("click", async () => {
      if (view.disabled) return;
      view.disabled = true;
      try {
        const { current, previous, latest } = await requestScanHistory("get", me, { ts: scan.ts });
        if (!current) throw new Error("This scan is no longer in history.");
        overlay.querySelector(".instafn-modal-title").textContent = `Scan · ${date}`;
        await renderAnalysisInto(content, analysisFromSnapshot(current, previous, latest));
        setAnalyzerBack(overlay, () => renderScanHistory(content, overlay, me));
      } catch (error) {
        showToast(error.message);
      } finally {
        view.disabled = false;
      }
    });
    body.appendChild(row);
  }
  body.lastElementChild.style.borderBottom = "none";
}

function createUserItem(username, info, store) {
  const item = document.createElement("div");
  item.className = "instafn-item";
  const itemLeft = document.createElement("div");
  itemLeft.className = "instafn-item-left";
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.src =
    info?.profilePic ||
    "data:image/jpeg;base64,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";
  const itemInfo = document.createElement("div");
  itemInfo.className = "instafn-item-info";
  const usernameEl = document.createElement("div");
  usernameEl.className = "instafn-item-username";
  const usernameLink = document.createElement("a");
  usernameLink.href = `https://www.instagram.com/${username}/`;
  usernameLink.target = "_blank";
  usernameLink.rel = "noopener noreferrer";
  usernameLink.textContent = username;
  usernameEl.appendChild(usernameLink);
  if (info.isDeactivated) {
    const deactivatedTag = document.createElement("span");
    deactivatedTag.className = "instafn-deactivated-tag";
    deactivatedTag.title = "This account appears deactivated/unavailable.";
    deactivatedTag.textContent = "⚠️";
    usernameEl.appendChild(deactivatedTag);
  }
  const nameEl = document.createElement("div");
  nameEl.className = "instafn-item-name";
  nameEl.textContent = info?.fullName || "";
  itemInfo.appendChild(usernameEl);
  itemInfo.appendChild(nameEl);
  itemLeft.appendChild(img);
  itemLeft.appendChild(itemInfo);
  item.appendChild(itemLeft);
  item.appendChild(createFollowButton(username, info.isFollowing, info, store));
  return item;
}

// Reuse Instagram's input classes, with scoped sizing for the analyzer panel.
// Copy only the classes: Instagram owns the original input and its handlers.
function createPeopleSearch(section) {
  const native = [...document.querySelectorAll('input[aria-label="Search input"]')]
    .find(input => !input.closest(".instafn-modal-overlay"));
  const input = document.createElement("input");
  input.className = native?.className || "x1lugfcp xnz67gz x1rsuxf0 xcgujcq x1igtfuo x13up0n2 x972fbf x10w94by x1qhh985 x14e42zd x9f619 x5n08af x5yr21d x1a2a7pz x1y1aw1k xv54qhq xwib8y2 xf7dkkf x1yc453h xh8yej3 x1vjfegm x1sj87d8 xs3hnx8 x143jofa x7xwk5j xvs91rp xp001vz";
  input.classList.add("instafn-people-search-input");
  input.type = "text";
  input.placeholder = "Search";
  input.setAttribute("aria-label", `Search ${section.toLowerCase()}`);
  input.setAttribute("autocapitalize", "none");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("spellcheck", "false");
  const container = document.createElement("div");
  container.className = "instafn-people-search";
  const field = document.createElement("div");
  field.className = "instafn-people-search-field";
  field.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/></svg>';
  field.appendChild(input);
  container.appendChild(field);
  return { container, input };
}

export async function renderAnalysisInto(container, data) {
  ensureStyles();
  const latest = data.latestSnapshot || data.cachedSnapshot;
  const store = createFriendshipStore(data.me.userId, latest?.startedAt || latest?.ts || 0);
  const currentFollowerSet = new Set(extractUsernames(latest?.followers || data.followers || []));
  const currentFollowingSet = new Set(extractUsernames(latest?.following || data.following || []));

  const tabDefs = [
    {
      key: "dontFollowYouBack",
      label: "Don't follow you back",
    },
    {
      key: "youDontFollowBack",
      label: "You don't follow back",
    },
    {
      key: "lostFollowers",
      label: "Since last: Unfollowed you",
    },
    {
      key: "newFollowers",
      label: "Since last: Followed you",
    },
    {
      key: "peopleYouFollowed",
      label: "Since last: You followed",
    },
    {
      key: "peopleYouUnfollowed",
      label: "Since last: You unfollowed",
    },
    { key: "mutuals", label: "Mutual followers" },
  ];

  const modal = container.closest(".instafn-modal");
  configureAnalyzerModal(modal, true);
  const tabsBar = modal.querySelector(".instafn-tabs");
  tabsBar.innerHTML = "";
  tabsBar.scrollLeft = 0;
  const views = new Map();

  for (const def of tabDefs) {
    const items = data[def.key] || [];
    const btn = document.createElement("button");
    btn.className = "instafn-tab";
    btn.textContent = `${def.label} (${items.length})`;
    tabsBar.appendChild(btn);

    const view = document.createElement("div");
    view.className = "instafn-analysis-view";
    view.style.display = "none";
    const search = createPeopleSearch(def.label);
    const results = document.createElement("div");
    results.className = "instafn-analysis-results";
    const empty = document.createElement("div");
    empty.className = "instafn-people-empty";
    empty.setAttribute("role", "status");
    empty.innerHTML = `
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>
            <circle cx="9" cy="7" r="4"/>
          </svg>
          <span>No people found</span>`;
    empty.hidden = items.length > 0;
    results.appendChild(empty);
    if (items.length) {
      const list = document.createElement("div");
      list.className = "instafn-list";
      const userInfos = await Promise.all(
        items.map((username) =>
          getUserInfo(
            username,
            data,
            currentFollowerSet,
            currentFollowingSet
          )
        )
      );
      userInfos.forEach((info, i) => {
        list.appendChild(createUserItem(items[i], info, store));
      });
      results.appendChild(list);
      const rows = [...list.children];
      const terms = userInfos.map(info => `${info.username}\n${info.fullName}`.normalize("NFKC").toLocaleLowerCase());
      search.input.addEventListener("input", () => {
        const query = search.input.value.trim().replace(/^@/, "").normalize("NFKC").toLocaleLowerCase();
        let visible = 0;
        rows.forEach((row, i) => {
          row.hidden = !terms[i].includes(query);
          if (!row.hidden) visible++;
        });
        empty.hidden = visible > 0;
        list.hidden = visible === 0;
        results.scrollTop = 0;
      });
    }
    view.append(search.container, results);
    views.set(btn, view);
  }

  function activate(btn, behavior = "smooth") {
    for (const [b, v] of views.entries()) {
      b.classList.toggle("active", b === btn);
      v.style.display = b === btn ? "flex" : "none";
    }
    container.replaceChildren(views.get(btn));
    if (tabsBar.scrollWidth > tabsBar.clientWidth) {
      const btnRect = btn.getBoundingClientRect();
      const tabsBarRect = tabsBar.getBoundingClientRect();
      // Center every selection in the strip, including fully visible tabs.
      // Scrolling this element directly leaves the page and modal in place.
      const left = tabsBar.scrollLeft + btnRect.left - tabsBarRect.left -
        (tabsBarRect.width - btnRect.width) / 2;
      tabsBar.scrollTo({
        left: Math.max(0, Math.min(left, tabsBar.scrollWidth - tabsBar.clientWidth)),
        behavior,
      });
    }
  }

  for (const [btn] of views.entries())
    btn.addEventListener("click", () => activate(btn));
  const firstBtn = tabsBar.querySelector(".instafn-tab");
  if (firstBtn) activate(firstBtn, "instant");
  const titleEl = modal.querySelector(".instafn-modal-title");
  if (!titleEl.textContent.startsWith("Scan · ")) {
    titleEl.textContent = `Follow analysis for @${data.me.username}`;
  }
}
