import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { normalizeRecipients } from "../src/content/features/quick-send/recipients.js";

const bridge = await readFile(new URL("../src/content/features/quick-send/bridge.js", import.meta.url), "utf8");
const pic = "https://scontent.cdninstagram.com/avatar.jpg";
const user = (pk, username) => ({ __typename: "ShareSheetUser", pk, username, profile_pic_url: pic });
const group = { __typename: "ShareSheetThread", thread_id: "340282366841710301281159903481315507181", thread_title: "Friends", thread_image_url: pic };
const payload = (items) => ({ data: { get_paginated_share_sheet_ranked_items: { ranked_items: items } } });

test("preserves share ranking, group IDs and usernames while limiting to four unique recipients", () => {
  const result = normalizeRecipients([user("11", "alex"), group, user("22", "sam"), user("11", "alex"), user("33", "lee"), user("44", "pat")]);
  assert.deepEqual(result.map((r) => r.label), ["alex", "Friends", "sam", "lee"]);
  assert.equal(result[1].id, group.thread_id);
  assert.equal(result[1].group, true);
});

test("filters blocked users, bots, invalid IDs and unsafe images", () => {
  const result = normalizeRecipients([
    { ...user("11", "blocked"), friendship_status: { blocking: true } },
    { ...user("12", "bot"), is_meta_ai_bot: true }, user("1.2", "bad"),
    { ...user("13", "safe"), profile_pic_url: "https://evil.test/avatar.jpg" },
    { ...group, thread_image_url: null, users: [{ profile_pic_url: pic }, { profile_pic_url: "javascript:alert(1)" }] },
  ]);
  assert.equal(result.length, 2);
  assert.equal(result[0].image, "");
  assert.deepEqual(result[1].avatars, [pic]);
  assert.deepEqual(normalizeRecipients(null), []);
});

function page(fetchImpl = async () => Response.json(payload([user("11", "alex"), group]))) {
  const messages = [];
  const listeners = {};
  const requests = [];
  class XHR { open() {} send() {} addEventListener() {} }
  const context = {
    URL, URLSearchParams, FormData, Request, Response, AbortController, crypto: globalThis.crypto,
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); if (ms >= 60000) timer.unref(); return timer; },
    clearTimeout, Date, XMLHttpRequest: XHR,
    location: { origin: "https://www.instagram.com" },
    document: { cookie: "ds_user_id=123; csrftoken=fresh-csrf", querySelectorAll: () => [] },
    require: (name) => ({ DTSGInitialData: { token: "fresh-dtsg" }, LSD: { token: "fresh-lsd" }, CurrentUserInitialData: { ACCOUNT_ID: "456" } })[name],
    fetch: async (...args) => { requests.push(args); return fetchImpl(...args); },
    postMessage: (data) => messages.push(data),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(bridge, context);
  // `window` inside the VM is a context proxy, so dispatch inside that VM too.
  context.handler = listeners.message;
  const dispatch = async (data) => {
    context.message = { source: "instafn-quick-send", ...data };
    await vm.runInContext("handler({source: window, origin: location.origin, data: message})", context);
  };
  return { context, messages, requests, dispatch };
}

test("fetches the supplied query with fresh tokens and caches only within the current account", async () => {
  const p = page();
  await p.dispatch({ type: "load", requestId: "a" });
  assert.equal(p.requests.length, 1);
  const [url, options] = p.requests[0];
  assert.equal(url, "/api/graphql");
  assert.equal(options.credentials, "include");
  const body = new URLSearchParams(options.body);
  assert.equal(body.get("doc_id"), "36651079954537487");
  assert.equal(body.get("fb_dtsg"), "fresh-dtsg");
  assert.equal(body.get("av"), "456");
  assert.deepEqual(JSON.parse(body.get("variables")), { input: { count_per_page: 20, is_private_share: false, views: ["RESHARE_SHARE_SHEET"] } });
  assert.ok(!JSON.stringify(p.messages).includes("fresh-dtsg"));
  await p.dispatch({ type: "load", requestId: "b" });
  assert.equal(p.requests.length, 1);
  p.context.document.cookie = "ds_user_id=789; csrftoken=changed";
  await p.dispatch({ type: "load", requestId: "c" });
  assert.equal(p.requests.length, 2);
  assert.equal(p.messages.at(-1).owner, "789");
});

test("rejects GraphQL errors and HTTP failures without retrying", async () => {
  for (const response of [Response.json({ errors: [{ message: "no" }] }), new Response("", { status: 429 })]) {
    const p = page(async () => response);
    await p.dispatch({ type: "load", requestId: "error" });
    assert.ok(p.messages.at(-1).error);
    assert.equal(p.requests.length, 1);
  }
});

test("disabling the bridge prevents queries and clears cached recipients", async () => {
  const p = page();
  await p.dispatch({ type: "load", requestId: "a" });
  await p.dispatch({ type: "configure", enabled: false });
  await p.dispatch({ type: "load", requestId: "b" });
  assert.equal(p.requests.length, 1);
  await p.dispatch({ type: "configure", enabled: true });
  await p.dispatch({ type: "load", requestId: "c" });
  assert.equal(p.requests.length, 2);
});

test("account switches during a response never expose the old recipients", async () => {
  let reply;
  const p = page(() => new Promise((resolve) => { reply = resolve; }));
  const loading = p.dispatch({ type: "load", requestId: "a" });
  p.context.document.cookie = "ds_user_id=789";
  reply(Response.json(payload([user("11", "old-account-recipient")])));
  await loading;
  assert.ok(p.messages.at(-1).error);
  assert.ok(!JSON.stringify(p.messages).includes("old-account-recipient"));
});

test("observes real fetch Request responses and reuses the live query version", async () => {
  const p = page();
  const body = new URLSearchParams({ fb_api_req_friendly_name: "PolarisShareSheetV3NullStateQuery", doc_id: "new-query", av: "456" });
  await p.context.fetch(new Request("https://www.instagram.com/api/graphql", { method: "POST", body }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await p.dispatch({ type: "load", requestId: "a" });
  assert.equal(p.requests.length, 1);
  assert.equal(p.messages.at(-1).items.length, 2);
});

const sendMessage = (overrides = {}) => ({ type: "send", requestId: "send-1", owner: "123",
  mediaId: "4018604680703858168", recipient: { kind: "user", id: "11" }, ...overrides });
const acknowledged = () => Response.json({ data: { direct_media_share_with_slide_response: {
  message_id: "mid.test", timestamp_ms: "1794740520654", id: "mid.test",
} } });
function sendingPage(response = acknowledged) {
  return page(async (_, options) => new URLSearchParams(options.body).get("fb_api_req_friendly_name") === "IGDirectMediaShareMutation"
    ? response() : Response.json(payload([user("11", "alex"), group])));
}

test("sends the supplied mutation to one user and requires an acknowledged message ID", async () => {
  const p = sendingPage();
  await p.dispatch({ type: "load", requestId: "load" });
  await p.dispatch(sendMessage());
  const body = new URLSearchParams(p.requests[1][1].body);
  assert.equal(body.get("doc_id"), "29164221929874709");
  assert.equal(body.get("fb_dtsg"), "fresh-dtsg");
  const variables = JSON.parse(body.get("variables"));
  assert.equal(variables.data.media_id, "4018604680703858168");
  assert.equal(variables.send_data.recipient_users, '["11"]');
  assert.equal(variables.send_data.thread_id, null);
  assert.equal(variables.send_data.forwarded_from_thread_id, null);
  assert.match(variables.send_data.offline_threading_id, /^\d{19}$/);
  assert.equal(p.messages.at(-1).messageId, "mid.test");
});

test("sends to the exact group thread ID, without converting it to a Number", async () => {
  const p = sendingPage();
  await p.dispatch({ type: "load", requestId: "load" });
  await p.dispatch(sendMessage({ recipient: { kind: "thread", id: group.thread_id } }));
  const variables = JSON.parse(new URLSearchParams(p.requests[1][1].body).get("variables"));
  assert.equal(variables.send_data.thread_id, group.thread_id);
  assert.equal(variables.send_data.recipient_users, null);
});

test("duplicate bridge delivery issues only one mutation, including while in flight", async () => {
  let reply;
  const p = sendingPage(() => new Promise((resolve) => { reply = resolve; }));
  await p.dispatch({ type: "load", requestId: "load" });
  const first = p.dispatch(sendMessage());
  const second = p.dispatch(sendMessage());
  assert.equal(p.requests.length, 2); // one query, one mutation
  reply(acknowledged());
  await Promise.all([first, second]);
  await p.dispatch(sendMessage());
  assert.equal(p.requests.length, 2);
});

test("failed or ambiguous sends never report success or retry automatically", async () => {
  for (const response of [
    () => Response.json({ errors: [{ message: "not allowed" }] }),
    () => Response.json({ data: { direct_media_share_with_slide_response: null } }),
    () => new Response("", { status: 429 }),
    () => { throw new TypeError("Network failed"); },
  ]) {
    const p = sendingPage(response);
    await p.dispatch({ type: "load", requestId: "load" });
    await p.dispatch(sendMessage());
    assert.ok(p.messages.at(-1).error);
    assert.equal(p.messages.at(-1).messageId, undefined);
    assert.equal(p.requests.length, 2);
  }
});

test("invalid recipients and switched accounts cannot dispatch a mutation", async () => {
  for (const message of [sendMessage({ recipient: { kind: "user", id: "999" } }),
    sendMessage({ owner: "789" }), sendMessage({ mediaId: "not-an-id" })]) {
    const p = sendingPage();
    await p.dispatch({ type: "load", requestId: "load" });
    await p.dispatch(message);
    assert.ok(p.messages.at(-1).error);
    assert.equal(p.requests.length, 1);
  }
});

function reelSource(p, fiber) {
  const source = {
    isConnected: true, parentElement: null,
    matches: () => true, getAttribute: () => "Share",
    querySelector: () => ({}), querySelectorAll: () => [{}],
    __reactFiber$test: fiber,
  };
  p.context.document.querySelector = () => source;
  return source;
}
const resolveMessage = { type: "resolve-media", requestId: "resolve", owner: "123", anchorId: "12345678-1234-1234-1234-123456789abc" };

test("resolves a Reel without a permalink from its Share button's committed props", async () => {
  const p = page();
  reelSource(p, { memoizedProps: {}, return: { memoizedProps: { media: {
    pk: "4018604680703858168", id: "4018604680703858168_111", media_type: 2,
  } } } });
  await p.dispatch(resolveMessage);
  assert.equal(p.messages.at(-1).mediaId, "4018604680703858168");
  assert.equal(p.requests.length, 0);
});

test("uses the committed reel, never the pending next reel or the account's ID", async () => {
  const p = page();
  reelSource(p, { memoizedProps: { user: { id: "8888888888888888888" }, id: "7777777777777777777" },
    pendingProps: { mediaId: "9999999999999999999" },
    return: { memoizedProps: { mediaId: "4018604680703858168" } } });
  await p.dispatch(resolveMessage);
  assert.equal(p.messages.at(-1).mediaId, "4018604680703858168");
});

test("does not escape into a multi-reel container or inspect neighboring item arrays", async () => {
  const p = page();
  reelSource(p, { memoizedProps: { items: [{ media: { pk: "9999999999999999999" } }] },
    return: { stateNode: { nodeType: 1, querySelectorAll: () => [{}, {}] },
      memoizedProps: { mediaId: "8888888888888888888" } } });
  await p.dispatch(resolveMessage);
  assert.equal(p.messages.at(-1).mediaId, null);
});

test("rejects ambiguous media props and IDs already rounded by Number", async () => {
  for (const props of [{ mediaId: "4018604680703858168", postId: "4018604680703858169" },
    { media: { pk: Number("4018604680703858168") } }]) {
    const p = page();
    reelSource(p, { memoizedProps: props });
    await p.dispatch(resolveMessage);
    assert.equal(p.messages.at(-1).mediaId, null);
  }
});
