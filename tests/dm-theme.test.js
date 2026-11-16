import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const bridge = await readFile(new URL("../src/content/features/dm-theme-debug/bridge.js", import.meta.url), "utf8");
const renderer = (await readFile(new URL("../src/content/features/dm-theme-debug/index.js", import.meta.url), "utf8"))
  .replace(/^import .*;$/m, "").replace("export function", "function");
const api = (await readFile(new URL("../src/content/features/dm-theme-debug/theme-api.js", import.meta.url), "utf8"))
  .replace(/^import .*;$/m, "").replaceAll("export ", "");
const threadKey = "29502668086046532"; // Preserve IDs beyond Number's safe range.
const palette = {
  app_color_mode: "NORMAL", gradient_colors: ["FFABCDEF"], thread_background_color: "FFEEEEEE",
  thread_background_asset: { url_480: "https://scontent.cdninstagram.com/small.jpg", url_1024: "https://scontent.cdninstagram.com/large.jpg" },
  alternative_themes: [{ app_color_mode: "DARK", gradient_colors: ["FF123456"], thread_background_color: "FF111111",
    thread_background_asset: { url_480: "https://scontent.cdninstagram.com/dark-small.jpg", url_1024: "https://scontent.cdninstagram.com/dark.jpg" } }],
};
const payload = (theme = palette) => ({ data: { get_slide_thread_nullable: { as_ig_direct_thread: {
  theme_data: theme, thread_id: "private-thread-id", users: [{ username: "private-name" }],
  slide_messages: { edges: [{ node: { text_body: "private-message" } }] },
} } } });
const theme = (data = palette) => ({ themeId: null, data });

function page(fetchImpl = async () => Response.json(payload()), queryId = "current-query-id") {
  const messages = [], requests = [];
  const listeners = {};
  const context = {
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    location: { origin: "https://www.instagram.com", pathname: `/direct/t/${threadKey}/` },
    document: { cookie: "ds_user_id=123; csrftoken=fresh-csrf", querySelectorAll: () => [] },
    require: (name) => ({
      "IGDThreadDetailQuery.graphql": { params: { id: queryId } },
      DTSGInitialData: { token: "fresh-dtsg" }, LSD: { token: "fresh-lsd" },
      CurrentUserInitialData: { ACCOUNT_ID: "456" },
    })[name],
    fetch: async (...args) => { requests.push(args); return fetchImpl(...args); },
    postMessage: (message) => messages.push(message),
    addEventListener: (type, callback) => { listeners[type] = callback; },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(bridge, context);
  context.receive = listeners.message;
  const dispatch = async (overrides = {}) => {
    context.message = { source: "instafn-dm-theme", type: "load", requestId: "request-1", owner: "123", urlId: threadKey, ...overrides };
    await vm.runInContext("receive({ source: window, origin: location.origin, data: message })", context);
    return messages.at(-1);
  };
  return { context, dispatch, messages, requests };
}

test("loads the current web query with the URL key and explicitly enables themes", async () => {
  const p = page();
  const result = await p.dispatch();
  assert.equal(p.requests.length, 1);
  const [url, options] = p.requests[0];
  assert.equal(url, "/api/graphql");
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "include");
  const params = new URLSearchParams(options.body);
  assert.equal(params.get("doc_id"), "current-query-id");
  assert.equal(params.get("fb_api_req_friendly_name"), "IGDThreadDetailQuery");
  assert.equal(params.get("fb_dtsg"), "fresh-dtsg");
  assert.deepEqual(JSON.parse(params.get("variables")), {
    thread_fbid: threadKey, min_uq_seq_id: null,
    __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: true,
    __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 1,
  });
  assert.equal(result.theme.thread_background_asset.url_1024, palette.thread_background_asset.url_1024);
  assert.equal(result.theme.alternative_themes[0].app_color_mode, "DARK");
  for (const secret of ["fresh-dtsg", "fresh-lsd", "fresh-csrf", "private-message", "private-name", "private-thread-id"]) {
    assert.ok(!JSON.stringify(p.messages).includes(secret), `must not forward ${secret}`);
  }
});

test("uses the observed query id when the query module is not yet loaded", async () => {
  const p = page(undefined, null);
  await p.dispatch();
  assert.equal(new URLSearchParams(p.requests[0][1].body).get("doc_id"), "29620840297508799");
});

test("accepts prefixed streaming responses and explicit default themes", async () => {
  const p = page(async () => new Response('for (;;);' + JSON.stringify({ data: {} }) + '\n' + JSON.stringify(payload(null))));
  const result = await p.dispatch();
  assert.equal(result.theme, null);
  assert.equal(result.error, undefined);
});

test("HTTP, GraphQL and missing-theme failures stay errors without retrying", async () => {
  for (const response of [new Response("", { status: 404 }), new Response("", { status: 429 }),
    Response.json({ errors: [{ message: "server failure" }] }), Response.json({ data: {} }),
    Response.json({ data: { get_slide_thread_nullable: { as_ig_direct_thread: {} } } })]) {
    const p = page(async () => response);
    const result = await p.dispatch();
    assert.ok(result.error);
    assert.equal(Object.hasOwn(result, "theme"), false);
    assert.equal(p.requests.length, 1);
  }
});

test("validates the current account and open thread before querying", async () => {
  for (const overrides of [{ urlId: "1" }, { urlId: "../inbox" }, { urlId: Number(threadKey) }, { owner: "789" }]) {
    const p = page();
    assert.ok((await p.dispatch(overrides)).error);
    assert.equal(p.requests.length, 0);
  }
  const p = page();
  p.context.message = { source: "instafn-dm-theme", type: "load", requestId: "request-1", owner: "123", urlId: threadKey };
  await vm.runInContext('receive({ source: {}, origin: location.origin, data: message })', p.context);
  await vm.runInContext('receive({ source: window, origin: "https://example.com", data: message })', p.context);
  assert.equal(p.requests.length, 0);
});

test("a response arriving after an account switch never exposes the old theme", async () => {
  let reply;
  const p = page(() => new Promise(resolve => { reply = resolve; }));
  const pending = p.dispatch();
  p.context.document.cookie = "ds_user_id=789";
  reply(Response.json(payload()));
  const result = await pending;
  assert.match(result.error, /account changed/);
  assert.equal(Object.hasOwn(result, "theme"), false);
});

function ui(fetchImpl = async () => theme()) {
  const { document } = parseHTML('<html class="__fb-light-mode"><head></head><body><section id="pane"><header data-pagelet="IGDInboxHeaderOffMsys"></header><div data-pagelet="IGDMessagesList"></div></section></body></html>');
  let owner = "123";
  const calls = [];
  const context = {
    document, location: { pathname: `/direct/t/${threadKey}/` },
    themeAccount: () => owner,
    requestTheme: (id) => { calls.push(id); return fetchImpl(id); },
    matchMedia: () => ({ matches: false }),
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(renderer, context);
  const run = code => vm.runInContext(code, context);
  return { context, calls, document, run, pane: document.getElementById("pane"), setOwner: value => { owner = value; } };
}

test("renders the largest GraphQL image in both modes, then reuses the chat cache", async () => {
  const p = ui();
  await p.run("refresh(true, false)");
  assert.match(p.pane.style.backgroundImage, /large\.jpg/);
  assert.equal(p.pane.style.backgroundColor, "rgba(238, 238, 238, 1)");
  p.document.documentElement.className = "__fb-dark-mode";
  p.run("applyCurrent(true)");
  assert.match(p.pane.style.backgroundImage, /dark\.jpg/);
  assert.equal(p.pane.style.backgroundColor, "rgba(17, 17, 17, 1)");
  await p.run("refresh(false, false)");
  assert.equal(p.calls.length, 1);
  p.context.location.pathname = "/direct/t/2/";
  await p.run("refresh(true, false)");
  p.context.location.pathname = `/direct/t/${threadKey}/`;
  await p.run("refresh(true, false)");
  assert.equal(p.calls.length, 2);
  assert.equal(p.run("themeStatusState"), "idle");
});

test("live changes replace backgrounds and default themes clear all styling", async () => {
  let data = palette;
  const p = ui(async () => theme(data));
  await p.run("refresh(true, false)");
  data = { app_color_mode: "NORMAL", thread_background_color: "FF000000" };
  await p.run("refresh(true, true)");
  assert.equal(p.pane.style.backgroundImage, "");
  assert.equal(p.pane.style.backgroundColor, "rgba(0, 0, 0, 1)");
  data = null;
  await p.run("refresh(true, true)");
  assert.equal(p.pane.hasAttribute("data-instafn-dm-pane"), false);
  assert.equal(p.pane.style.backgroundColor, "");
});

// Generated theme payloads no longer have a name in IGDThreadDetailQuery.
const unnamedImageTheme = {
  ...palette, gradient_colors: ["FFB4A0DC"], composer_input_background_color: "FF202020",
  alternative_themes: [{ ...palette.alternative_themes[0], gradient_colors: ["FFB4A0DC"], composer_input_background_color: "FF202020" }],
};

// Palette values from the user's failing AI theme; only asset URLs are fixtures.
const capturedAITheme = {
  app_color_mode: "NORMAL", composer_input_background_color: "FFF4E3DD",
  thread_background_color: "FFFFF4F0", incoming_message_bubble_color: "FFE8DDF7",
  gradient_colors: ["FFE11976"], thread_background_asset: palette.thread_background_asset,
  alternative_themes: [{
    app_color_mode: "DARK", composer_input_background_color: "FF2D1432",
    thread_background_color: "FF351A3A", incoming_message_bubble_color: "FF492B72",
    gradient_colors: ["FFEBB6E9"], thread_background_asset: palette.alternative_themes[0].thread_background_asset,
  }],
};

test("unnamed image themes with black inputs regain matching composer and reaction tints", async () => {
  const p = ui(async () => theme(unnamedImageTheme));
  // Minimal structure from the supplied Instagram markup, including its nested
  // rounded wrappers and the composer pagelet present in the full-page capture.
  p.pane.insertAdjacentHTML("beforeend", `<div data-pagelet="IGDComposerForCannes">
    <div class="x1ua1ujl xksyday"><div class="x1ua1ujl xksyday">
      <div contenteditable="true" role="textbox"></div>
    </div></div><button>Emoji</button>
  </div>`);
  p.document.querySelector('[data-pagelet="IGDMessagesList"]').insertAdjacentHTML("beforeend", '<div class="xu2v3tx x1rpy9zp x1iajtwn">Reaction</div>');
  const assertTint = color => {
    assert.equal(p.pane.style.getPropertyValue("--chat-composer-input-background-color"), color);
    const css = p.document.getElementById("instafn-dm-theme-style").textContent;
    const matches = [...css.matchAll(/([^{}]+)\{(?:background-image:none !important;)?background-color:([^{}]+) !important;\}/g)]
      .filter(([, , value]) => value === color)
      .flatMap(([, selector]) => [...p.document.querySelectorAll(selector.trim())]);
    assert.equal(matches.filter(node => node.matches(".x1ua1ujl.xksyday")).length, 2);
    assert.equal(matches.filter(node => node.matches(".xu2v3tx.x1rpy9zp.x1iajtwn")).length, 1);
    assert.ok(!matches.includes(p.document.querySelector("button")));
  };
  await p.run("refresh(true, false)");
  assertTint("rgba(221, 212, 239, 1)");
  p.document.documentElement.className = "__fb-dark-mode";
  p.run("applyCurrent(true)");
  assertTint("rgba(90, 80, 110, 1)");
  assert.equal(p.calls.length, 1);
});

test("ordinary dark, colored, and non-image composers also use the bubble tint", async () => {
  const standard = { ...unnamedImageTheme, composer_input_background_color: "FFF0F0F0" };
  const colored = { ...unnamedImageTheme, composer_input_background_color: "FF7050A0" };
  const noImage = { ...unnamedImageTheme, thread_background_asset: null,
    alternative_themes: [{ ...unnamedImageTheme.alternative_themes[0], thread_background_asset: null }] };
  const named = { ...unnamedImageTheme, name: "Midnight" };
  const darkOnly = { ...unnamedImageTheme.alternative_themes[0] };
  for (const data of [standard, colored, noImage, named, darkOnly]) {
    const p = ui(async () => theme(data));
    await p.run("refresh(true, false)");
    assert.equal(p.pane.style.getPropertyValue("--chat-composer-input-background-color"), "rgba(221, 212, 239, 1)");
  }
});

test("the captured AI palette gets the custom tint instead of its supplied purple input", async () => {
  // Exercise the bridge sanitizer too: the real response carries no AI name.
  const bridgePage = page(async () => Response.json(payload(capturedAITheme)));
  const result = await bridgePage.dispatch();
  assert.equal(result.theme.name, undefined);
  const p = ui(async () => theme(result.theme));
  p.pane.insertAdjacentHTML("beforeend", '<div data-pagelet="IGDComposerForCannes"><div class="x1ua1ujl xksyday"><div class="x1ua1ujl xksyday"><div contenteditable="true" role="textbox"></div></div></div></div>');
  await p.run("refresh(true, false)");
  assert.equal(p.pane.style.getPropertyValue("--chat-composer-input-background-color"), "rgba(242, 152, 193, 1)");
  p.document.documentElement.className = "__fb-dark-mode";
  p.run("applyCurrent(true)");
  assert.equal(p.pane.style.getPropertyValue("--chat-composer-input-background-color"), "rgba(118, 91, 117, 1)");
  const css = p.document.getElementById("instafn-dm-theme-style").textContent;
  const rule = [...css.matchAll(/([^{}]+)\{(?:background-image:none !important;)?background-color:rgba\(118, 91, 117, 1\) !important;\}/g)]
    .find(([, selector]) => selector.includes("IGDComposer"));
  assert.ok(rule);
  assert.equal(p.document.querySelectorAll(rule[1].trim()).length, 2);
  assert.equal(p.calls.length, 1);
});

test("changing the incoming bubble does not change the sent-bubble input tint", async () => {
  const data = { ...capturedAITheme, incoming_message_bubble_color: "FFBBBBBB" };
  const p = ui(async () => theme(data));
  await p.run("refresh(true, false)");
  assert.equal(p.pane.style.getPropertyValue("--chat-composer-input-background-color"), "rgba(242, 152, 193, 1)");
});

test("the pinned carousel outside the message list uses the theme's surface and text colors", async () => {
  const data = { ...capturedAITheme, inbound_message_text_color: "FF201020",
    alternative_themes: [{ ...capturedAITheme.alternative_themes[0], inbound_message_text_color: "FFFFFFFF" }] };
  const p = ui(async () => theme(data));
  const pinnedMarkup = `<div class="html-div xz9dl7a xpdmqnj xsag5q8 x1g0dm76 x1kmbdvd">
    <div><div role="button"><div><svg aria-label="Pinned message icon"></svg><span>Pinned content</span></div></div>
    <div><div role="button" aria-label="Previous pinned message"><svg></svg></div>
    <span>1/3</span><div role="button" aria-label="Next pinned message"><svg></svg></div></div></div>
  </div>`;
  // Insert after painting, like a live pin: CSS must apply without refetching.
  await p.run("refresh(true, false)");
  p.pane.insertAdjacentHTML("beforeend", pinnedMarkup);
  p.pane.insertAdjacentHTML("beforeend", '<div class="xz9dl7a xpdmqnj xsag5q8 x1g0dm76" id="unrelated-card"></div>');
  p.document.body.insertAdjacentHTML("beforeend", '<div role="dialog">' + pinnedMarkup + '</div>');
  const pinned = p.pane.querySelector('.x1kmbdvd');
  assert.ok(!p.document.querySelector('[data-pagelet="IGDMessagesList"]').contains(pinned));
  const checkRules = (background, foreground) => {
    const css = p.document.getElementById("instafn-dm-theme-style").textContent;
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .filter(([, selector]) => selector.includes('Pinned message icon'));
    const surface = rules.find(([, , declarations]) => declarations.includes("background-color:" + background));
    assert.ok(surface);
    assert.deepEqual([...p.document.querySelectorAll(surface[1].trim())], [pinned]);
    const text = rules.find(([, , declarations]) => declarations.includes("color:" + foreground));
    assert.ok(text);
    const matched = [...p.document.querySelectorAll(text[1].trim())];
    assert.ok(matched.includes(pinned.querySelector("span")));
    assert.ok(matched.includes(pinned.querySelector('[aria-label="Next pinned message"]')));
    assert.ok(!matched.includes(p.document.getElementById("unrelated-card")));
    assert.ok(!matched.includes(p.document.querySelector('[role="dialog"] .x1kmbdvd')));
  };
  checkRules("rgba(232, 221, 247, 1)", "rgba(32, 16, 32, 1)");
  p.document.documentElement.className = "__fb-dark-mode";
  p.run("applyCurrent(true)");
  checkRules("rgba(73, 43, 114, 1)", "rgba(255, 255, 255, 1)");
  assert.equal(p.calls.length, 1);
  p.run("clearTheme()");
  assert.equal(p.document.getElementById("instafn-dm-theme-style").textContent, "");
});

test("post and reel overlays preserve the mounted DM theme without making requests", async () => {
  for (const path of ["/p/example/", "/reel/example/", "/reels/example/"]) {
    const p = ui();
    p.run(`currentUrlId = "${threadKey}"`);
    await p.run("refresh(true, false)");
    const background = p.pane.style.backgroundImage;
    p.document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true"><article>Post</article></div>');
    p.context.location.pathname = path;
    p.run("handleNavigation()");
    assert.equal(p.pane.style.backgroundImage, background);
    assert.equal(p.run("current.urlId"), threadKey);
    // Polls/focus and palette flips still work even if the cache expires while
    // viewing media. A non-DM route must never request another thread query.
    p.run(`themeCache.get("${threadKey}").ts -= THEME_TTL_MS + 1`);
    await p.run("refresh(false, false)");
    assert.equal(p.calls.length, 1);
    p.document.documentElement.className = "__fb-dark-mode";
    p.run("applyCurrent(true)");
    assert.match(p.pane.style.backgroundImage, /dark\.jpg/);
    assert.equal(p.document.querySelector('[role="dialog"]').hasAttribute("data-instafn-dm-pane"), false);
    p.context.location.pathname = `/direct/t/${threadKey}/`;
    p.document.querySelector('[role="dialog"]').remove();
    p.run("handleNavigation()");
    assert.match(p.pane.style.backgroundImage, /dark\.jpg/);
  }
});

test("a theme arriving after a post opens still paints the chat behind the overlay", async () => {
  let reply;
  const p = ui(() => new Promise(resolve => { reply = resolve; }));
  p.run(`currentUrlId = "${threadKey}"`);
  const loading = p.run("refresh(true, false)");
  p.context.location.pathname = "/p/example/";
  p.run("handleNavigation()");
  reply(theme());
  await loading;
  assert.match(p.pane.style.backgroundImage, /large\.jpg/);
  assert.equal(p.run("themeStatusState"), "idle");
});

test("real navigation clears the theme, including when the background DM pane disappears", async () => {
  for (const path of ["/", "/direct/inbox/", "/p/example/"]) {
    const p = ui();
    p.run(`currentUrlId = "${threadKey}"`);
    await p.run("refresh(true, false)");
    p.context.location.pathname = path;
    if (path.startsWith("/p/")) p.document.querySelector('[data-pagelet="IGDMessagesList"]').remove();
    p.run("handleNavigation()");
    assert.equal(p.run("current"), null);
    assert.equal(p.run("currentUrlId"), null);
    assert.equal(p.pane.style.backgroundImage, "");
    assert.equal(p.document.getElementById("instafn-dm-theme-style").textContent, "");
  }
});

test("a slow old chat does not block the new chat or overwrite its status", async () => {
  let rejectOld;
  const p = ui(id => id === threadKey ? new Promise((resolve, reject) => { rejectOld = reject; }) : Promise.resolve(theme()));
  const old = p.run("refresh(true, false)");
  p.context.location.pathname = "/direct/t/2/";
  await p.run("refresh(true, false)");
  assert.match(p.pane.style.backgroundImage, /large\.jpg/);
  rejectOld(new Error("Old chat failed"));
  await old;
  assert.equal(p.run("current.urlId"), "2");
  assert.equal(p.run("themeStatusState"), "idle");
});

test("failed requests back off, successful caches expire, and account switches clear caches", async () => {
  let fail = true;
  const p = ui(async () => { if (fail) throw new Error("HTTP 429"); return theme(); });
  await p.run("refresh(true, false)");
  await p.run("refresh(false, false)");
  assert.equal(p.calls.length, 1);
  assert.equal(p.run("themeStatusState"), "error");
  fail = false;
  p.run(`errorBackoffAt.set("${threadKey}", Date.now() - ERROR_BACKOFF_MS - 1)`);
  await p.run("refresh(false, false)");
  p.run(`themeCache.get("${threadKey}").ts -= THEME_TTL_MS + 1`);
  await p.run("refresh(false, false)");
  assert.equal(p.calls.length, 3);
  p.setOwner("789");
  p.run("applyCurrent(false)");
  assert.equal(p.pane.hasAttribute("data-instafn-dm-pane"), false);
  await p.run("refresh(false, false)");
  assert.equal(p.calls.length, 4);
});

test("a theme change during a pending load gets one follow-up fetch", async () => {
  let resolveFirst;
  let count = 0;
  const p = ui(() => ++count === 1 ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve(theme(null)));
  const first = p.run("refresh(true, false)");
  await p.run("refresh(true, true)");
  await p.run("refresh(true, true)");
  resolveFirst(theme());
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.calls.length, 2);
  assert.equal(p.pane.hasAttribute("data-instafn-dm-pane"), false);
});

test("the renderer loads its page bridge and paints the returned theme end to end", async () => {
  const { document } = parseHTML('<html class="__fb-light-mode"><head></head><body><section id="pane"><header data-pagelet="IGDInboxHeaderOffMsys"></header><div data-pagelet="IGDMessagesList"></div></section></body></html>');
  document.cookie = "ds_user_id=123; csrftoken=csrf";
  const listeners = new Set();
  const requests = [], scripts = [], messages = [];
  const context = {
    document, URLSearchParams, AbortController, setTimeout, clearTimeout, crypto: globalThis.crypto,
    location: { origin: "https://www.instagram.com", pathname: `/direct/t/${threadKey}/` },
    require: name => ({ DTSGInitialData: { token: "dtsg" }, LSD: { token: "lsd" },
      CurrentUserInitialData: { ACCOUNT_ID: "456" } })[name],
    fetch: async (url, options) => { requests.push({ url, options }); return Response.json(payload()); },
    addEventListener: (type, fn) => { if (type === "message") listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === "message") listeners.delete(fn); },
    postMessage: data => {
      messages.push(data);
      for (const callback of [...listeners]) {
        context.callback = callback;
        context.message = data;
        vm.runInContext("callback({ source: window, origin: location.origin, data: message })", context);
      }
    },
    injectScript: (path, options) => {
      scripts.push(path);
      vm.runInContext(bridge, context);
      options.onLoad();
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(api + "\n" + renderer, context);
  await vm.runInContext("refresh(true, false)", context);
  assert.deepEqual(scripts, ["content/features/dm-theme-debug/bridge.js"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/graphql");
  assert.match(document.getElementById("pane").style.backgroundImage, /large\.jpg/);
  assert.equal(vm.runInContext("themeStatusState", context), "idle");
  assert.ok(!JSON.stringify(messages).includes("private-message"));
  // Only the permanent bridge listener remains after the content response.
  assert.equal(listeners.size, 1);
});
