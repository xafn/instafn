// Runs in Instagram's page world so its current Relay query and session tokens
// are available. Only theme fields leave this world; messages and tokens do not.
(function () {
  "use strict";
  if (window.__instafnDMThemeBridge) return;
  window.__instafnDMThemeBridge = true;
  const SOURCE = "instafn-dm-theme";
  const QUERY = "IGDThreadDetailQuery";
  // Captured from the web client's query definition, November 2026. Prefer the
  // loaded definition below so a new Instagram build can supply its own doc id.
  const FALLBACK_QUERY_ID = "29620840297508799";
  const account = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/)?.[1] || "";
  const threadKey = () => location.pathname.match(/^\/direct\/t\/(\d+)\/?$/)?.[1];
  const FIELDS = [
    "name", // Optional in older/future query definitions; absent in the current one.
    "app_color_mode", "composer_input_background_color", "composer_placeholder_text_color",
    "composer_secondary_button_color", "fallback_color", "outbound_message_text_color",
    "inbound_message_text_color", "incoming_message_bubble_color", "navigation_bar_color",
    "navigation_bar_icon_color", "navigation_bar_title_color", "solid_composer_background_color",
    "solid_composer_border_color", "thread_background_color",
  ];

  function moduleData(name) {
    try { return window.require?.(name) || {}; } catch { return {}; }
  }

  function token(name, field) {
    const value = moduleData(name)[field];
    if (value) return value;
    const pattern = new RegExp(`\\["${name}",\\[\\],(\\{[^}]+\\})`);
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      const match = script.textContent.match(pattern);
      if (match) {
        try { return JSON.parse(match[1])[field] || ""; } catch { /* next script */ }
      }
    }
    return "";
  }

  function themeOnly(theme, alternatives = true) {
    if (theme === null) return null;
    if (!theme || typeof theme !== "object" || Array.isArray(theme)) {
      throw new Error("Instagram returned an invalid chat theme.");
    }
    const safe = {};
    for (const field of FIELDS) {
      if (typeof theme[field] === "string") safe[field] = theme[field];
    }
    safe.gradient_colors = Array.isArray(theme.gradient_colors)
      ? theme.gradient_colors.filter(color => typeof color === "string").slice(0, 20) : [];
    if (theme.thread_background_asset) {
      safe.thread_background_asset = {};
      for (const size of ["url_1024", "url_480"]) {
        const url = theme.thread_background_asset[size];
        if (typeof url === "string" && /^https:\/\//.test(url)) safe.thread_background_asset[size] = url;
      }
    }
    if (alternatives && Array.isArray(theme.alternative_themes)) {
      safe.alternative_themes = theme.alternative_themes.slice(0, 4)
        .filter(value => value && typeof value === "object")
        .map(value => themeOnly(value, false));
    }
    return safe;
  }

  function readTheme(text) {
    const clean = text.replace(/^for\s*\(;;\);\s*/, "").trim();
    let responses;
    try { responses = [JSON.parse(clean)]; }
    catch {
      responses = clean.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
    }
    for (const response of responses) {
      if (response.errors?.length) throw new Error("Instagram couldn’t load this chat’s theme. Try again later.");
    }
    for (const response of responses) {
      const thread = response.data?.get_slide_thread_nullable?.as_ig_direct_thread;
      // Missing data is a failed query, not a default theme. Do not cache it.
      if (thread && Object.hasOwn(thread, "theme_data")) return themeOnly(thread.theme_data);
    }
    throw new Error("Instagram didn’t return theme data. Reload the chat and try again.");
  }

  async function load(urlId, owner) {
    const dtsg = token("DTSGInitialData", "token");
    const lsd = token("LSD", "token");
    const actor = token("CurrentUserInitialData", "ACCOUNT_ID");
    if (!dtsg || !lsd || !actor) throw new Error("Reload Instagram to load chat themes.");
    const query = moduleData(QUERY + ".graphql");
    const variables = {
      thread_fbid: urlId, // This query takes the URL's thread_key, not the REST id.
      min_uq_seq_id: null,
      __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: true,
      __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 1,
    };
    const params = new URLSearchParams({
      av: actor, __d: "www", __user: "0", __a: "1", __comet_req: "7",
      fb_dtsg: dtsg, lsd,
      jazoest: `2${Array.from(dtsg).reduce((sum, ch) => sum + ch.charCodeAt(0), 0)}`,
      fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: QUERY,
      doc_id: query.params?.id || FALLBACK_QUERY_ID,
      variables: JSON.stringify(variables), server_timestamps: "true",
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("/api/graphql", {
        method: "POST", credentials: "include", signal: controller.signal,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded", "X-FB-LSD": lsd,
          "X-FB-Friendly-Name": QUERY,
          "X-CSRFToken": document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] || "",
        },
        body: params.toString(),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} — loading chat theme`);
      const theme = readTheme(await response.text());
      if (account() !== owner) throw new Error("Instagram account changed. Reload the chat.");
      return theme;
    } finally { clearTimeout(timer); }
  }

  window.addEventListener("message", async (event) => {
    const message = event.data;
    if (event.source !== window || event.origin !== location.origin ||
        message?.source !== SOURCE || message.type !== "load" ||
        typeof message.requestId !== "string") return;
    const owner = account();
    try {
      if (!owner || message.owner !== owner || typeof message.urlId !== "string" ||
          !/^\d+$/.test(message.urlId) || message.urlId !== threadKey()) {
        throw new Error("Open the conversation to load its theme.");
      }
      const theme = await load(message.urlId, owner);
      window.postMessage({ source: SOURCE, type: "result", requestId: message.requestId, owner, theme }, location.origin);
    } catch (error) {
      window.postMessage({ source: SOURCE, type: "result", requestId: message.requestId, owner,
        error: error.name === "AbortError" ? "Loading the chat theme timed out. Try again." : error.message }, location.origin);
    }
  });
})();
