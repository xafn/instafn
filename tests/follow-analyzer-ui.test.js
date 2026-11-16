import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { IDBFactory } from "fake-indexeddb";
import { createModal } from "../src/content/ui/modal.js";
import { createFollowButton, renderScanButton, renderScanHistory, renderAnalysisInto, setScanButtonEnabled, injectScanButton } from "../src/content/features/follow-analyzer/ui.js";
import { createFriendshipStore } from "../src/content/features/follow-analyzer/friendship-state.js";
import { friendshipPage, friendshipPayload, isFollow } from "./helpers/friendship-page.js";

let fixtureId = 0;
const me = { username: "viewer", userId: "123" };
const target = { username: "target", id: "456", fullName: "Target" };
const click = element => element.dispatchEvent(new window.Event("click", { bubbles: true }));
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.ok(predicate(), "UI did not reach the expected state");
}

async function fixture(t) {
  const dom = parseHTML("<html><head></head><body></body></html>");
  dom.document.cookie = "ds_user_id=123";
  const stored = {};
  const settings = { confirmFollow: false };
  const history = await import(`../src/background/follow-history.js?ui=${++fixtureId}`);
  const globals = {
    window: dom.window,
    document: dom.document,
    location: { origin: "https://www.instagram.com", pathname: "/viewer/" },
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: () => 0,
    indexedDB: new IDBFactory(),
    chrome: {
      runtime: {
        getURL: path => `chrome-extension://instafn/${path}`,
        sendMessage(message, callback) {
          history.handleFollowHistory(structuredClone(message)).then(
            data => callback({ ok: true, data }),
            error => callback({ ok: false, error: error.message })
          );
        },
      },
      storage: {
        sync: { get(defaults, callback) { callback({ ...defaults, ...settings }); } },
        local: {
          get(keys, callback) { callback(structuredClone(stored)); },
          set(values, callback) { Object.assign(stored, structuredClone(values)); callback?.(); },
          remove(keys) { keys.forEach(key => delete stored[key]); },
        },
      },
    },
    confirm: () => assert.fail("Native confirm must not be used"),
    alert: () => assert.fail("Native alert must not be used"),
  };
  t.after(() => setScanButtonEnabled(false));
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.mock.method(globalThis, "setTimeout", () => 0); // Toast timers don't hold tests open.
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected Instagram request"));
  const page = friendshipPage({
    document: dom.document,
    fetchImpl: (...args) => globalThis.fetch(...args),
    onMessage(data) {
      const event = new dom.window.Event("message");
      Object.assign(event, { data, source: dom.window, origin: location.origin });
      dom.window.dispatchEvent(event);
    },
  });
  const previousPost = Object.getOwnPropertyDescriptor(dom.window, "postMessage");
  Object.defineProperty(dom.window, "postMessage", { configurable: true, value: data => { void page.dispatch(data); } });
  t.after(() => previousPost ? Object.defineProperty(dom.window, "postMessage", previousPost) : delete dom.window.postMessage);
  const append = dom.document.head.appendChild.bind(dom.document.head);
  t.mock.method(dom.document.head, "appendChild", node => {
    const result = append(node);
    if (node.tagName === "SCRIPT" && node.src.endsWith("friendship-bridge.js")) queueMicrotask(() => node.onload());
    return result;
  });
  return { stored, settings, history, fetch };
}

test("unfollow persists across reopened views, updates duplicates, and toggles back correctly", async (t) => {
  const { fetch } = await fixture(t);
  fetch.mock.mockImplementation(async (url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(url, "/api/graphql");
    return Response.json(friendshipPayload(isFollow(options)));
  });
  const store = createFriendshipStore(me.userId);
  const first = createFollowButton(target.username, true, target, store);
  const duplicate = createFollowButton(target.username, true, target, store);
  click(first);
  await until(() => !first.disabled && first.textContent === "Follow");
  assert.equal(duplicate.textContent, "Follow");
  const reopened = createFollowButton(target.username, true, target, createFriendshipStore(me.userId));
  await until(() => reopened.textContent === "Follow");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(document.querySelector(".instafn-modal-overlay"), null);
  click(first);
  await until(() => !first.disabled && first.textContent === "Following");
  assert.equal(duplicate.textContent, "Following");
  assert.equal(isFollow(fetch.mock.calls[0].arguments[1]), false);
  assert.equal(isFollow(fetch.mock.calls[1].arguments[1]), true);
});

test("Confirm Follows uses the Instafn dialog and reads setting changes for each action", async (t) => {
  const { fetch, settings } = await fixture(t);
  settings.confirmFollow = true;
  fetch.mock.mockImplementation(async (url, options) => Response.json(friendshipPayload(isFollow(options))));
  const button = createFollowButton(target.username, false, target);
  click(button);
  await until(() => document.querySelector("[data-instafn-confirm]"));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(document.querySelector(".instafn-modal-title").textContent, "Confirm follow");
  click(document.querySelector("[data-instafn-confirm]"));
  await until(() => !button.disabled);
  assert.equal(button.textContent, "Following");
  settings.confirmFollow = false;
  click(button);
  await until(() => !button.disabled);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(document.querySelector(".instafn-modal-overlay"), null);
});

for (const dismissal of ["cancel", "close", "backdrop", "escape"]) {
  test(`dismissing confirmation with ${dismissal} sends no action and keeps the analyzer open`, async (t) => {
    const { fetch, settings, stored } = await fixture(t);
    settings.confirmFollow = true;
    const parent = await createModal("Follow analysis");
    const button = createFollowButton(target.username, true, target);
    parent.querySelector(".instafn-content").appendChild(button);
    click(button);
    await until(() => document.querySelector("[data-instafn-confirm]"));
    const dialog = document.querySelectorAll(".instafn-modal-overlay")[1];
    assert.equal(dialog.querySelector(".instafn-modal-title").textContent, "Confirm unfollow");
    if (dismissal === "escape") {
      const event = new window.Event("keydown");
      event.key = "Escape";
      document.dispatchEvent(event);
    } else if (dismissal === "backdrop") click(dialog);
    else click(dialog.querySelector(dismissal === "cancel" ? "[data-instafn-cancel]" : ".instafn-close"));
    await until(() => !button.disabled);
    assert.equal(button.textContent, "Following");
    assert.ok(parent.isConnected);
    assert.equal(document.querySelectorAll(".instafn-modal-overlay").length, 1);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(stored, {});
  });
}

test("Instagram JSON failure doesn't update the button or persisted relationship", async (t) => {
  const { fetch, stored } = await fixture(t);
  fetch.mock.mockImplementation(async () => Response.json({ status: "fail", message: "Please wait" }));
  const button = createFollowButton(target.username, true, target);
  click(button);
  await until(() => !button.disabled);
  assert.equal(button.textContent, "Following");
  assert.deepEqual(stored, {});
  assert.match(document.querySelector(".instafn-toast-label").textContent, /Please wait/);
});

test("pending private-account requests persist and can be cancelled", async (t) => {
  const { fetch } = await fixture(t);
  fetch.mock.mockImplementation(async (url, options) => Response.json(friendshipPayload(false, isFollow(options))));
  const button = createFollowButton(target.username, false, target);
  click(button);
  await until(() => !button.disabled);
  assert.equal(button.textContent, "Requested");
  const reopened = createFollowButton(target.username, false, target);
  await until(() => reopened.textContent === "Requested");
  click(reopened);
  await until(() => !reopened.disabled);
  assert.equal(reopened.textContent, "Follow");
  assert.equal(isFollow(fetch.mock.calls[1].arguments[1]), false);
});

test("new scans supersede old local actions and account caches stay separate", async (t) => {
  await fixture(t);
  const record = createFriendshipStore("123").get(target, true);
  await record.save({ following: false, outgoingRequest: false });
  const newer = createFriendshipStore("123", record.updatedAt + 1).get(target, true);
  await newer.refresh();
  assert.equal(newer.following, true);
  const otherAccount = createFriendshipStore("999").get(target, true);
  await otherAccount.refresh();
  assert.equal(otherAccount.following, true);
});

test("historical categories don't override the latest scan's following state", async (t) => {
  const { fetch } = await fixture(t);
  const overlay = await createModal("Scan · earlier");
  const content = overlay.querySelector(".instafn-content");
  await renderAnalysisInto(content, {
    me,
    dontFollowYouBack: [target.username],
    cachedSnapshot: { ts: 1, following: [target], followers: [] },
    latestSnapshot: { ts: 2, following: [], followers: [] },
  });
  assert.equal(content.querySelector(".instafn-follow-btn").textContent, "Follow");
  assert.equal(fetch.mock.callCount(), 0);
});

test("history rows open a scan and back arrows return through history to the start page locally", async (t) => {
  const { history, fetch } = await fixture(t);
  for (const ts of [1, 2]) await history.handleFollowHistory({
    action: "save", me,
    snapshot: { ...me, ts, followers: [], following: [target], newFollowers: [], lostFollowers: [] },
  });
  const overlay = await createModal("Follow analysis");
  const content = overlay.querySelector(".instafn-content");
  const modal = overlay.querySelector(".instafn-modal");
  await renderScanHistory(content, overlay, me);
  assert.equal(modal.classList.contains("instafn-modal--wide"), false);
  assert.equal(modal.classList.contains("instafn-follow-analyzer-results"), false);
  assert.equal(content.querySelectorAll("tbody tr").length, 2);
  click(content.querySelector(".instafn-history-view"));
  await until(() => content.querySelector(".instafn-follow-btn"));
  assert.equal(modal.classList.contains("instafn-modal--wide"), false);
  assert.equal(modal.classList.contains("instafn-follow-analyzer-results"), true);
  assert.match(overlay.querySelector(".instafn-modal-title").textContent, /^Scan · /);
  click(overlay.querySelector(".instafn-back"));
  await until(() => content.querySelector(".instafn-history-table"));
  assert.equal(modal.classList.contains("instafn-modal--wide"), false);
  assert.equal(modal.classList.contains("instafn-follow-analyzer-results"), false);
  click(overlay.querySelector(".instafn-back"));
  await until(() => content.querySelector("#instafn-view-history"));
  assert.equal(content.querySelector("#instafn-view-history").textContent, "View History");
  assert.equal(modal.classList.contains("instafn-follow-analyzer-results"), false);
  assert.ok(content.querySelector(".instafn-analyzer-home-icon"));
  assert.equal(overlay.querySelector(".instafn-back"), null);
  assert.equal(fetch.mock.callCount(), 0);
});

test("clicking a fully visible tab centers the strip without scrolling the modal or page", async (t) => {
  await fixture(t);
  const overlay = await createModal("Follow analysis");
  const content = overlay.querySelector(".instafn-content");
  await renderAnalysisInto(content, { me, followers: [], following: [] });
  const bar = overlay.querySelector(".instafn-tabs");
  const tabs = [...bar.querySelectorAll(".instafn-tab")];
  Object.defineProperties(bar, {
    scrollWidth: { value: 1600 },
    clientWidth: { value: 400 },
  });
  bar.scrollLeft = 200;
  bar.getBoundingClientRect = () => ({ left: 0, right: 400, width: 400 });
  bar.scrollTo = t.mock.fn();
  // Fully within the strip: the previous clipping-only check did nothing.
  tabs[2].getBoundingClientRect = () => ({ left: 240, right: 340, width: 100 });
  tabs[2].scrollIntoView = t.mock.fn();
  click(tabs[2]);
  assert.deepEqual(bar.scrollTo.mock.calls[0].arguments[0], { left: 290, behavior: "smooth" });
  assert.ok(tabs[2].classList.contains("active"));
  assert.equal(tabs[2].scrollIntoView.mock.callCount(), 0);
  tabs[0].getBoundingClientRect = () => ({ left: -200, right: -100, width: 100 });
  click(tabs[0]);
  assert.equal(bar.scrollTo.mock.calls[1].arguments[0].left, 0);
  tabs.at(-1).getBoundingClientRect = () => ({ left: 1500, right: 1600, width: 100 });
  click(tabs.at(-1));
  assert.equal(bar.scrollTo.mock.calls[2].arguments[0].left, 1200);
});

test("scan error messages are plain text and Close works without inline handlers", async (t) => {
  const { fetch } = await fixture(t);
  const error = '<img src=x onerror="alert(1)">';
  fetch.mock.mockImplementation(async () => Response.json({ status: "fail", message: error }));
  const overlay = await createModal("Follow analysis");
  const content = overlay.querySelector(".instafn-content");
  await renderScanButton(content, overlay, me);
  click(content.querySelector("#instafn-start-scan"));
  await until(() => content.querySelector("[data-instafn-close-error]"));
  assert.equal(content.querySelector(".instafn-error-message").textContent, `Instagram: ${error}`);
  assert.equal(content.querySelector("img"), null);
  assert.equal(content.querySelector("[onclick]"), null);
  click(content.querySelector("[data-instafn-close-error]"));
  assert.equal(overlay.isConnected, false);
});

test("migrates legacy scans, retains 100 newest per account, and stores profile metadata once", async (t) => {
  const { history, stored } = await fixture(t);
  const user = { ...target, profilePicUrl: "https://example.test/photo.jpg", profilePicBase64: "data:image/jpeg;base64,large" };
  stored.instafn_follow_snapshot_prev = { ...me, ts: 1, followers: [], following: [user] };
  stored.instafn_follow_snapshot = { ...me, ts: 2, followers: [user], following: [user] };
  let rows = await history.handleFollowHistory({ action: "list", me });
  assert.deepEqual(rows.map(row => row.ts), [2, 1]);
  assert.equal(stored.instafn_follow_snapshot, undefined);
  for (let ts = 3; ts <= 105; ts++) await history.handleFollowHistory({
    action: "save", me, snapshot: { ...me, ts, followers: [user], following: [user] },
  });
  rows = await history.handleFollowHistory({ action: "list", me });
  assert.equal(rows.length, 100);
  assert.equal(rows[0].ts, 105);
  assert.equal(rows.at(-1).ts, 6);
  assert.deepEqual(await history.handleFollowHistory({ action: "list", me: { username: "other", userId: "999" } }), []);
  const db = await new Promise(resolve => { const r = indexedDB.open("instafn_follow_history"); r.onsuccess = () => resolve(r.result); });
  const raw = await new Promise(resolve => { const r = db.transaction("accounts").objectStore("accounts").get(me.userId); r.onsuccess = () => resolve(r.result); });
  assert.equal(Object.keys(raw.profiles).length, 1);
  assert.deepEqual(raw.scans[0].following, [target.username]);
  assert.ok(!JSON.stringify(raw).includes("base64"));
  const selected = await history.handleFollowHistory({ action: "get", me, ts: 50 });
  assert.equal(selected.current.ts, 50);
  assert.equal(selected.previous.ts, 49);
  assert.equal(selected.latest.ts, 105);
  assert.equal(selected.current.following[0].id, target.id);
  db.close();
});

for (const [name, response] of [
  ["HTML instead of JSON", () => new Response('<!DOCTYPE html><html><body>Log in</body></html>')],
  ["missing relationship confirmation", () => Response.json({ data: { xdt_destroy_friendship: {} } })],
  ["unchanged following status", () => Response.json(friendshipPayload(true))],
]) {
  test(`${name} preserves the button and saved relationship without retrying`, async t => {
    const { fetch, stored } = await fixture(t);
    fetch.mock.mockImplementation(response);
    const button = createFollowButton(target.username, true, target);
    click(button);
    await until(() => !button.disabled);
    assert.equal(button.textContent, "Following");
    assert.deepEqual(stored, {});
    assert.equal(fetch.mock.callCount(), 1);
    assert.match(document.querySelector('.instafn-toast-label').textContent, /Instagram/);
    assert.doesNotMatch(document.querySelector('.instafn-toast-label').textContent, /Unexpected token/);
  });
}

test("each tab searches names and usernames locally and retains its own query", async t => {
  const { fetch } = await fixture(t);
  const native = document.createElement("input");
  native.setAttribute("aria-label", "Search input");
  native.className = "native-search-class";
  native.value = "Instagram's query";
  document.body.appendChild(native);
  const overlay = await createModal("Follow analysis");
  const content = overlay.querySelector(".instafn-content");
  const other = { username: "somebody", id: "789", fullName: "Alex Example" };
  await renderAnalysisInto(content, {
    me, dontFollowYouBack: [target.username, other.username], youDontFollowBack: [other.username],
    cachedSnapshot: { ts: 1, following: [target, other], followers: [] },
  });
  const tabs = overlay.querySelectorAll(".instafn-tab");
  const search = content.querySelector("input");
  assert.ok(search.classList.contains("native-search-class"));
  assert.equal(search.value, "");
  const type = value => { search.value = value; search.dispatchEvent(new window.Event("input")); };
  const visible = () => [...content.querySelectorAll(".instafn-item")].filter(row => !row.hidden);
  type(" aLeX ");
  assert.equal(visible().length, 1);
  assert.equal(visible()[0].querySelector("a").textContent, "somebody");
  type("@TARGET");
  assert.equal(visible().length, 1);
  assert.equal(visible()[0].querySelector("a").textContent, "target");
  type("missing");
  assert.equal(visible().length, 0);
  assert.equal(content.querySelector(".instafn-people-empty").hidden, false);
  click(tabs[1]);
  assert.equal(content.querySelector("input").value, "");
  click(tabs[0]);
  assert.equal(content.querySelector("input").value, "missing");
  type("");
  assert.equal(visible().length, 2);
  assert.equal(content.querySelector(".instafn-people-empty").hidden, true);
  click(tabs[2]);
  assert.ok(content.querySelector("input"));
  assert.equal(content.querySelector(".instafn-people-empty span").textContent, "No people found");
  assert.equal(native.value, "Instagram's query");
  assert.equal(fetch.mock.callCount(), 0);
});

test("Analyze waits for the native row, preserves its geometry classes, and survives navigation", async t => {
  await fixture(t);
  setScanButtonEnabled(true);
  injectScanButton(); // No header yet: the observer must stay connected.
  document.body.innerHTML = `<header><section><div class="native-spacing">
    <div class="native-row" id="row"><div class="html-div native-slot" id="edit-slot">
      <a class="native-button" role="button" href="/accounts/edit/" onclick="bad()"><span class="native-label">Edit profile</span></a>
    </div></div>
  </div></section></header>`;
  await setImmediate();
  assert.equal(document.querySelector(".instafn-scan-btn"), null);
  const row = document.getElementById("row");
  const archive = document.createElement("div");
  archive.className = "html-div native-slot";
  archive.innerHTML = '<button class="native-button">View archive</button>';
  row.appendChild(archive);
  await until(() => document.querySelector(".instafn-scan-btn"));
  assert.equal(row.className, "native-row");
  assert.equal(row.parentElement.className, "native-spacing");
  const injected = document.getElementById("instafn-scan-button");
  assert.equal(injected.parentElement, row);
  assert.equal(injected.className, "html-div native-slot");
  assert.ok(injected.querySelector(".native-button.instafn-scan-btn .native-label"));
  assert.equal(injected.textContent.trim(), "Analyze");
  assert.equal(injected.querySelector("[href], [onclick]"), null);
  assert.equal(injected.querySelector(".instafn-scan-btn").getAttribute("style"), null);
  injectScanButton();
  assert.equal(document.querySelectorAll(".instafn-scan-btn").length, 1);
  const header = document.querySelector("header").cloneNode(true);
  header.querySelector("#instafn-scan-button").remove();
  document.body.replaceChildren();
  await setImmediate();
  document.body.appendChild(header);
  await until(() => document.querySelector(".instafn-scan-btn"));
  setScanButtonEnabled(false);
  assert.equal(document.querySelector(".instafn-scan-btn"), null);
  assert.equal(document.getElementById("row").className, "native-row");
});
