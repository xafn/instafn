// Runs in the page world as an external script (no inline script or eval).
// Exposes the ranked-recipient query and the specific direct media-share mutation.
// Session tokens remain in this world; neither operation opens Instagram’s UI.
(function () {
  "use strict";
  if (window.__instafnQuickSendBridge) return;
  window.__instafnQuickSendBridge = true;
  const SOURCE = "instafn-quick-send";
  const QUERY = "PolarisShareSheetV3NullStateQuery";
  const MUTATION = "IGDirectMediaShareMutation";
  const sentRequests = new Map();
  const VARIABLES = { input: { count_per_page: 20, is_private_share: false, views: ["RESHARE_SHARE_SHEET"] } };
  const nativeFetch = window.fetch;
  let active = true;
  let cache = null;
  let template = null;
  let pending = null;
  const account = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/)?.[1] || "";
  const post = (payload) => window.postMessage({ source: SOURCE, ...payload }, location.origin);

  // The Reels tab can stay at /reels/ with no permalink in its action rail.
  // Read the committed media props belonging to the marked Share button in
  // the page world; the isolated content script cannot see React's properties.
  function resolveMedia(anchorId) {
    if (typeof anchorId !== "string" || !/^[a-f0-9-]{36}$/.test(anchorId)) return null;
    const source = document.querySelector(`[data-instafn-quick-send-anchor="${anchorId}"]`);
    const shareSelector = 'svg[aria-label^="Share"], svg[aria-label="Send post"], svg[aria-label="Direct"]';
    if (!source?.isConnected || !source.matches('button, [role="button"]') ||
        (!/^Share\b/i.test(source.getAttribute("aria-label") || "") && !source.querySelector(shareSelector))) return null;
    if (location.pathname?.startsWith("/stories/")) return null;

    function exactId(value) {
      // A media PK exceeds Number's integer precision; don't round it silently.
      if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
      if (typeof value !== "string" && typeof value !== "number") return null;
      const match = String(value).match(/^([1-9]\d{9,24})(?:_\d+)?$/);
      return match?.[1] || null;
    }
    function mediaIds(props) {
      const ids = new Set();
      const visited = new Set();
      function inspect(value, depth, mediaObject = false) {
        if (!value || typeof value !== "object" || Array.isArray(value) || visited.has(value) || depth > 4) return;
        visited.add(value);
        for (const key of ["mediaId", "mediaID", "media_id", "postId", "post_id"]) {
          const id = exactId(value[key]);
          if (id) ids.add(id);
        }
        if (mediaObject || value.media_type || value.product_type === "clips" || value.shortcode || value.code) {
          const id = exactId(value.pk) || exactId(value.id);
          if (id) ids.add(id);
        }
        // Follow singular media wrappers only. Traversing children, arrays,
        // owner/user objects or a feed's item list could select a different reel.
        for (const key of ["media", "post", "item", "reel", "clip", "node", "data", "props"]) {
          inspect(value[key], depth + 1, key === "media" || key === "post");
        }
      }
      inspect(props, 0);
      return ids;
    }
    const seenFibers = new Set();
    for (let node = source, depth = 0; node && node !== document.body && depth < 16; node = node.parentElement, depth++) {
      if (node.querySelectorAll(shareSelector).length > 1) break;
      const propsKey = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
      const own = mediaIds(propsKey ? node[propsKey] : null);
      if (own.size) return own.size === 1 ? [...own][0] : null;
      const fiberKey = Object.keys(node).find((key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"));
      let fiber = fiberKey ? node[fiberKey] : null;
      for (let hops = 0; fiber && hops < 40 && !seenFibers.has(fiber); hops++, fiber = fiber.return) {
        seenFibers.add(fiber);
        const host = fiber.stateNode;
        if (host?.nodeType === 1 && (host === document.body || host.querySelectorAll(shareSelector).length > 1)) break;
        const ids = mediaIds(fiber.memoizedProps);
        if (ids.size) return ids.size === 1 ? [...ids][0] : null;
      }
    }
    return null;
  }

  function readPayload(text) {
    const clean = text.replace(/^for\s*\(;;\);\s*/, "").trim();
    for (const line of [clean, ...clean.split("\n")]) {
      try {
        const data = JSON.parse(line);
        const items = data.data?.get_paginated_share_sheet_ranked_items?.ranked_items;
        if (Array.isArray(items)) return items;
      } catch { /* unrelated / streaming line */ }
    }
    throw new Error("Share suggestions are unavailable. Open the regular share menu and try again.");
  }

  function remember(text, owner) {
    if (!active || !owner || owner !== account()) return;
    try {
      const items = readPayload(text);
      // Keep only recipient fields; never forward auth tokens or other traffic.
      const safe = items.slice(0, 20).map((item) => ({
        __typename: item.__typename, pk: item.pk, thread_id: item.thread_id,
        username: item.username, thread_title: item.thread_title,
        profile_pic_url: item.profile_pic_url, thread_image_url: item.thread_image_url,
        is_meta_ai_bot: item.is_meta_ai_bot,
        friendship_status: { blocking: item.friendship_status?.blocking },
        users: item.users?.slice(0, 2).map((user) => ({ profile_pic_url: user.profile_pic_url })),
      }));
      cache = { owner, items: safe, time: Date.now() };
      post({ type: "recipients", owner, items: safe });
    } catch { /* Only successful ranked-item responses update the cache. */ }
  }

  function queryParams(body) {
    try {
      const params = body instanceof FormData
        ? new URLSearchParams([...body.entries()].filter(([, v]) => typeof v === "string"))
        : new URLSearchParams(body);
      return params.get("fb_api_req_friendly_name") === QUERY ? params : null;
    } catch { return null; }
  }

  function endpoint(value) {
    try {
      const url = new URL(value, location.origin);
      return url.origin === location.origin && /^\/(api\/graphql|graphql\/query)\/?$/.test(url.pathname);
    } catch { return false; }
  }

  // Observe the real query as well, including its current doc_id / parameters.
  window.fetch = function (input, options) {
    const owner = account();
    const url = input instanceof Request ? input.url : input;
    const body = active && endpoint(url)
      ? (options?.body ?? (input instanceof Request ? input.clone().text() : null)) : null;
    const result = nativeFetch.apply(this, arguments);
    if (body) Promise.resolve(body).then((value) => {
      const params = queryParams(value);
      if (!params || !active) return;
      template = { owner, params };
      return result.then((response) => response.ok && response.clone().text()
        .then((text) => remember(text, owner)));
    }).catch(() => {});
    return result;
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const urls = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url) {
    urls.set(this, url);
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const params = active && endpoint(urls.get(this)) && queryParams(body);
    if (params) {
      const owner = account();
      template = { owner, params };
      this.addEventListener("load", () => {
        if (this.status < 200 || this.status >= 300) return;
        try {
          remember(this.responseType === "json" ? JSON.stringify(this.response) : this.responseText, owner);
        } catch { /* binary response */ }
      }, { once: true });
    }
    return send.apply(this, arguments);
  };

  function moduleData(name) {
    try { return window.require?.(name) || {}; } catch { return {}; }
  }
  function token(name, field) {
    const data = moduleData(name);
    if (data[field]) return data[field];
    // Some builds do not expose require. Read the same bootstrap JSON, without
    // executing it. Session values stay in this world and are never persisted.
    const pattern = new RegExp(`\\["${name}",\\[\\],(\\{[^}]+\\})`);
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      const match = script.textContent.match(pattern);
      if (match) { try { return JSON.parse(match[1])[field] || ""; } catch { /* next */ } }
    }
    return "";
  }

  function buildParams(owner, name, variables, docId) {
    if (!owner) throw new Error("Sign in to Instagram to use quick send.");
    const params = new URLSearchParams(template?.owner === owner ? template.params : undefined);
    const dtsg = token("DTSGInitialData", "token") || params.get("fb_dtsg");
    const lsd = token("LSD", "token") || params.get("lsd");
    const actor = params.get("av") || token("CurrentUserInitialData", "ACCOUNT_ID");
    if (!dtsg || !lsd || !actor) throw new Error("Open the regular share menu once, then try quick send again.");
    params.set("av", actor);
    params.set("__d", "www");
    params.set("__user", "0");
    params.set("__a", "1");
    params.set("__comet_req", "7");
    params.set("fb_dtsg", dtsg);
    params.set("lsd", lsd);
    params.set("jazoest", `2${Array.from(dtsg).reduce((sum, ch) => sum + ch.charCodeAt(0), 0)}`);
    params.set("fb_api_caller_class", "RelayModern");
    params.set("fb_api_req_friendly_name", name);
    params.set("doc_id", name === QUERY ? params.get("doc_id") || docId : docId);
    params.set("variables", JSON.stringify(variables));
    params.delete("fb_api_analytics_tags");
    params.delete("qpl_active_flow_ids");
    params.set("server_timestamps", "true");
    return params;
  }

  async function request(params, owner) {
    if (!active || account() !== owner) throw new Error("Instagram account changed. Try again.");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await nativeFetch.call(window, "/api/graphql", {
        method: "POST", credentials: "include", signal: controller.signal,
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-FB-LSD": params.get("lsd"),
          "X-FB-Friendly-Name": params.get("fb_api_req_friendly_name"),
          "X-CSRFToken": document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] || "" },
        body: params.toString(),
      });
      const sending = params.get("fb_api_req_friendly_name") === MUTATION;
      if (!response.ok) throw new Error(sending
        ? "Couldn’t confirm the send. Check the chat before trying again."
        : "Couldn’t load share suggestions. Try again.");
      return await response.text();
    } finally { clearTimeout(timer); }
  }

  async function load(owner) {
    if (cache?.owner === owner && Date.now() - cache.time < 60000) return cache.items;
    const params = buildParams(owner, QUERY, VARIABLES, "36651079954537487");
    const text = await request(params, owner);
    readPayload(text);
    remember(text, owner);
    if (!active || account() !== owner) throw new Error("Instagram account changed. Try again.");
    return cache.items;
  }

  async function share(message, owner) {
    if (message.owner !== owner || !owner) throw new Error("Instagram account changed. Try again.");
    const { recipient, mediaId } = message;
    if (!/^[1-9]\d{0,24}$/.test(mediaId) || !recipient ||
        !/^[1-9]\d{0,49}$/.test(recipient.id) || !["user", "thread"].includes(recipient.kind))
      throw new Error("Couldn’t identify this post or recipient.");
    // Only send to an actual suggestion returned for this signed-in account.
    const allowed = cache?.owner === owner && cache.items.some((item) =>
      recipient.kind === "thread"
        ? item.__typename === "ShareSheetThread" && String(item.thread_id) === recipient.id
        : item.__typename === "ShareSheetUser" && String(item.pk) === recipient.id &&
          !item.is_meta_ai_bot && !item.friendship_status?.blocking);
    if (!allowed) throw new Error("Share suggestions changed. Hold the share icon again.");
    const random = crypto.getRandomValues(new Uint32Array(1))[0] & 0x3fffff;
    const offlineId = ((BigInt(Date.now()) << 22n) | BigInt(random)).toString();
    const variables = {
      send_data: {
        forwarded_from_thread_id: null,
        is_forwarded_from_own_message: null,
        offline_threading_id: offlineId,
        recipient_users: recipient.kind === "user" ? JSON.stringify([recipient.id]) : null,
        thread_id: recipient.kind === "thread" ? recipient.id : null,
      },
      data: { media_id: mediaId },
    };
    const params = buildParams(owner, MUTATION, variables, "29164221929874709");
    let text;
    try { text = await request(params, owner); }
    catch { throw new Error("Couldn’t confirm the send. Check the chat before trying again."); }
    const clean = text.replace(/^for\s*\(;;\);\s*/, "").trim();
    for (const part of [clean, ...clean.split("\n")]) {
      let response;
      try { response = JSON.parse(part); } catch { continue; }
      const result = response.data?.direct_media_share_with_slide_response;
      if (typeof result?.message_id === "string" && result.message_id) {
        // Keep ranking stable for this gesture; refresh it on the next hold.
        if (cache?.owner === owner) cache.time = 0;
        return { messageId: result.message_id };
      }
      if (response.errors?.length) throw new Error("Instagram couldn’t send this post. Try again later.");
    }
    throw new Error("Couldn’t confirm the send. Check the chat before trying again.");
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== SOURCE) return;
    const message = event.data;
    if (message.type === "configure") {
      active = !!message.enabled;
      if (!active) { cache = null; template = null; }
      return;
    }
    if (!["load", "send", "resolve-media"].includes(message.type) || !active || typeof message.requestId !== "string") return;
    const owner = account();
    try {
      if (message.type === "resolve-media") {
        if (message.owner !== owner) throw new Error("Instagram account changed. Try again.");
        post({ type: "result", requestId: message.requestId, owner, mediaId: resolveMedia(message.anchorId) });
        return;
      }
      if (message.type === "send") {
        // Repeated bridge delivery must never dispatch a second mutation.
        const key = `${owner}:${message.requestId}`;
        if (!sentRequests.has(key)) {
          const result = share(message, owner);
          sentRequests.set(key, result);
          // Bound memory without dropping an in-flight duplicate guard.
          result.finally(() => setTimeout(() => sentRequests.delete(key), 60000)).catch(() => {});
        }
        const result = await sentRequests.get(key);
        post({ type: "result", requestId: message.requestId, owner, ...result });
        return;
      }
      if (!pending || pending.owner !== owner) {
        const entry = { owner, promise: load(owner) };
        pending = entry;
        entry.promise.finally(() => { if (pending === entry) pending = null; }).catch(() => {});
      }
      const items = await pending.promise;
      post({ type: "result", requestId: message.requestId, owner, items });
    } catch (error) {
      post({ type: "result", requestId: message.requestId, owner, error: error.message });
    }
  });
})();
