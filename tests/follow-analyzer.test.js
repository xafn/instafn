import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import {
  loadPreviousSnapshot,
  getCurrentUser,
  getMeCached,
  fetchFriendList,
  fetchUserInfo,
  computeFollowAnalysis,
} from "../src/content/features/follow-analyzer/logic.js";

const SNAPSHOT_KEY = "instafn_follow_snapshot";
const json = (data, status = 200) => Response.json(data, { status });

let databaseId = 0;
function browser(t, cookie = "ds_user_id=123; csrftoken=test") {
  const stored = {};
  const backend = import(`../src/background/follow-history.js?test=${++databaseId}`);
  const writes = [];
  const values = {
    indexedDB: new IDBFactory(),
    document: { cookie },
    location: { pathname: "/someone_else/" },
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          backend.then(module => module.handleFollowHistory(message)).then(
            data => callback({ ok: true, data }),
            error => callback({ ok: false, error: error.message })
          );
        },
      },
      storage: {
        local: {
          get(keys, callback) { callback(structuredClone(stored)); },
          remove(keys) { keys.forEach(key => delete stored[key]); },
          set(value, callback) {
            writes.push(value);
            Object.assign(stored, value);
            callback();
          },
        },
      },
    },
  };
  values.window = { location: values.location };
  for (const [key, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  return { stored, writes };
}

test("resolves the viewer from form_data plus ds_user_id without web_profile_info", async (t) => {
  browser(t);
  const request = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.endsWith("accounts/edit/web_form_data/"));
    assert.equal(options.credentials, "include");
    assert.equal(options.headers["X-CSRFToken"], "test");
    return json({ status: "ok", form_data: { username: "affpn" } });
  });
  assert.deepEqual(await getCurrentUser(), { username: "affpn", userId: "123" });
  assert.equal(request.mock.callCount(), 1);
});

test("falls back to the session user's ID when the form endpoint is unavailable", async (t) => {
  browser(t);
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(url);
    if (url.endsWith("web_form_data/")) return json({}, 404);
    assert.ok(url.endsWith("users/123/info/"));
    return json({ user: { pk: 123, username: "affpn" } });
  });
  assert.deepEqual(await getCurrentUser(), { username: "affpn", userId: "123" });
  assert.equal(urls.length, 2);
});

test("can use an authenticated current_user response without a readable ID cookie", async (t) => {
  browser(t, "csrftoken=test");
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("web_form_data/")) return json({ form_data: { username: "affpn" } });
    assert.ok(url.endsWith("accounts/current_user/"));
    return json({ user: { pk_id: "123", username: "affpn" } });
  });
  assert.deepEqual(await getCurrentUser(), { username: "affpn", userId: "123" });
});

test("never uses the visited profile as the signed-in viewer", async (t) => {
  browser(t, "");
  const request = t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok(!url.includes("web_profile_info"));
    assert.ok(!url.includes("someone_else"));
    return json({}, 404);
  });
  await assert.rejects(getCurrentUser(), /Could not determine the signed-in account.*HTTP 404/);
  assert.equal(request.mock.callCount(), 2);
});

for (const status of [401, 403, 429]) {
  test(`surfaces HTTP ${status} without retrying other identity endpoints`, async (t) => {
    browser(t);
    const request = t.mock.method(globalThis, "fetch", async () => json({}, status));
    await assert.rejects(getCurrentUser(), new RegExp(`HTTP ${status}`));
    assert.equal(request.mock.callCount(), 1);
  });
}

test("surfaces Instagram's JSON failure even on HTTP 200", async (t) => {
  browser(t);
  const request = t.mock.method(globalThis, "fetch", async () =>
    json({ status: "fail", message: "login_required" })
  );
  await assert.rejects(getCurrentUser(), /login_required/);
  assert.equal(request.mock.callCount(), 1);
});

test("rejects an account change while resolving identity", async (t) => {
  browser(t);
  t.mock.method(globalThis, "fetch", async () => {
    document.cookie = "ds_user_id=456";
    return json({ form_data: { username: "affpn" } });
  });
  await assert.rejects(getCurrentUser(), /account changed/);
});

test("doesn't return a cached identity after switching accounts", async (t) => {
  browser(t, "ds_user_id=700");
  const request = t.mock.method(globalThis, "fetch", async () =>
    json({ form_data: { username: "first_account" } })
  );
  assert.equal((await getMeCached()).userId, "700");
  document.cookie = "ds_user_id=701";
  request.mock.mockImplementation(async () => json({}, 401));
  assert.equal(await getMeCached(), null);
});

test("a profile endpoint 404 doesn't label an account deactivated", async (t) => {
  browser(t);
  t.mock.method(globalThis, "fetch", async () => json({}, 404));
  assert.equal(await fetchUserInfo("affpn"), null);
});

test("fetches every friend-list page", async (t) => {
  browser(t);
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    count++;
    if (count === 1) return json({ users: [{ pk: "1", username: "alice" }], next_max_id: "page2" });
    assert.equal(new URL(url).searchParams.get("max_id"), "page2");
    return json({ users: [{ pk: "2", username: "bob" }] });
  });
  assert.deepEqual((await fetchFriendList("123", "followers")).map(u => u.username), ["alice", "bob"]);
});

test("rejects a pagination loop instead of saving partial results", async (t) => {
  browser(t);
  t.mock.method(globalThis, "fetch", async () => json({ users: [], next_max_id: "same" }));
  await assert.rejects(fetchFriendList("123", "followers"), /repeated a followers page/);
});

test("failed list responses preserve the previous scan", async (t) => {
  const { stored, writes } = browser(t);
  const previous = { username: "affpn", followers: ["alice"], following: [] };
  stored[SNAPSHOT_KEY] = previous;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("web_form_data/")) return json({ form_data: { username: "affpn" } });
    return json({ status: "ok" }); // Missing users must not become an empty list.
  });
  await assert.rejects(computeFollowAnalysis(), /did not return a valid/);
  assert.equal(stored[SNAPSHOT_KEY], previous);
  assert.equal(writes.length, 0);
});

test("full scan computes comparisons and saves results using one identity lookup", async (t) => {
  const { stored } = browser(t);
  stored[SNAPSHOT_KEY] = {
    username: "affpn", userId: "123", ts: 100, followers: ["lost"], following: ["mutual"],
  };
  let identityRequests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("web_form_data/")) {
      identityRequests++;
      return json({ form_data: { username: "affpn" } });
    }
    assert.ok(url.includes("friendships/123/"));
    const names = url.includes("/followers/") ? ["fan", "mutual"] : ["mutual", "followed"];
    return json({ users: names.map((username, i) => ({ pk: String(i + 10), username })) });
  });
  const result = await computeFollowAnalysis();
  assert.deepEqual(result.dontFollowYouBack, ["followed"]);
  assert.deepEqual(result.youDontFollowBack, ["fan"]);
  assert.deepEqual(result.mutuals, ["mutual"]);
  assert.deepEqual(result.lostFollowers, ["lost"]);
  assert.deepEqual(result.peopleYouFollowed, ["followed"]);
  assert.equal(identityRequests, 1);
  const saved = await loadPreviousSnapshot(result.me);
  assert.equal(saved.current.ts, result.cachedSnapshot.ts);
  assert.deepEqual(saved.previous.followers.map(u => u.username), ["lost"]);
});

test("logout during a scan prevents saving its result", async (t) => {
  const { writes } = browser(t);
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("web_form_data/")) return json({ form_data: { username: "affpn" } });
    document.cookie = "";
    return json({ users: [] });
  });
  await assert.rejects(computeFollowAnalysis(), /account changed during the scan/);
  assert.equal(writes.length, 0);
});

