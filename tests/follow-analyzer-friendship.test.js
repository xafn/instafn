import assert from "node:assert/strict";
import { test } from "node:test";
import { friendshipPage, friendshipPayload } from "./helpers/friendship-page.js";

for (const following of [false, true]) {
  test(`${following ? "follow" : "unfollow"} uses the loaded web document and current session`, async () => {
    const p = friendshipPage({ fetchImpl: async () => Response.json(friendshipPayload(following)) });
    const reply = await p.dispatch({ following, target: "90071992547409931234" });
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.friendship_status.following, following);
    assert.equal(p.requests.length, 1);
    const [url, options] = p.requests[0];
    assert.equal(url, "/api/graphql");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "include");
    const params = new URLSearchParams(options.body);
    assert.equal(params.get("doc_id"), `current-${following ? "Follow" : "Unfollow"}-document`);
    assert.equal(params.get("fb_dtsg"), "fresh-dtsg");
    assert.equal(params.get("lsd"), "fresh-lsd");
    assert.equal(options.headers["X-CSRFToken"], "fresh-csrf");
    assert.deepEqual(JSON.parse(params.get("variables")), {
      target_user_id: "90071992547409931234", container_module: "profile", nav_chain: null,
    });
    assert.ok(!JSON.stringify(reply).includes("fresh-"));
  });
}

test("missing native mutation stops before any write", async () => {
  const p = friendshipPage();
  delete p.modules["usePolarisUnfollowMutation.graphql"];
  assert.match((await p.dispatch()).error, /controls aren’t loaded/);
  assert.equal(p.requests.length, 0);
});

for (const [label, response, message] of [
  ["HTML", () => new Response("<!DOCTYPE html><html>Log in</html>"), /returned a page/],
  ["rate limit", () => new Response("", { status: 429 }), /limiting actions/],
  ["authentication error", () => new Response("", { status: 403 }), /sign in/],
  ["GraphQL error", () => Response.json({ errors: [{ message: "Please wait" }], ...friendshipPayload(false) }), /Please wait/],
  ["no status", () => Response.json({ data: {} }), /didn’t confirm/],
]) {
  test(`${label} returns an error without retrying the mutation`, async () => {
    const p = friendshipPage({ fetchImpl: response });
    const reply = await p.dispatch();
    assert.match(reply.error, message);
    assert.equal(reply.result, undefined);
    assert.equal(p.requests.length, 1);
  });
}

test("anti-JSON prefix and streamed errors are handled before confirming success", async () => {
  let body = `for (;;);${JSON.stringify(friendshipPayload(false))}`;
  const p = friendshipPage({ fetchImpl: async () => new Response(body) });
  assert.equal((await p.dispatch()).result.friendship_status.following, false);
  body = `${JSON.stringify(friendshipPayload(false))}\n${JSON.stringify({ errors: [{ message: "Failed" }] })}`;
  assert.equal((await p.dispatch()).error, "Failed");
});

test("duplicate requests are not sent twice and account switches invalidate the result", async () => {
  let release;
  const p = friendshipPage({ fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  const first = p.dispatch({ requestId: "same" });
  await p.dispatch({ requestId: "same" });
  assert.equal(p.requests.length, 1);
  assert.match((await p.dispatch({ requestId: "second" })).error, /already in progress/);
  p.context.document.cookie = "ds_user_id=999";
  release(Response.json(friendshipPayload(false)));
  await first;
  assert.match(p.messages.at(-1).error, /account changed/);
  assert.equal(p.messages.at(-1).result, undefined);
  const wrongAccount = await p.dispatch();
  assert.match(wrongAccount.error, /account changed/);
  assert.equal(p.requests.length, 1);
});
