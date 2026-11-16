// Runs in the page world to use Instagram's current web mutation definitions.
// Session tokens stay here; only a confirmed relationship returns to the UI.
(function () {
  "use strict";
  if (window.__instafnFriendshipBridge) return;
  window.__instafnFriendshipBridge = true;
  const SOURCE = "instafn-friendship";
  const seen = new Set();
  const pending = new Set();
  const cookie = name => document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || "";
  const account = () => cookie("ds_user_id");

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

  function readResult(text, following) {
    const clean = text.replace(/^\s*for\s*\(;;\);\s*/, "").trim();
    let responses;
    try { responses = [JSON.parse(clean)]; }
    catch {
      try { responses = clean.split("\n").filter(line => line.trim()).map(line => JSON.parse(line)); }
      catch { throw new Error("Instagram returned a page instead of confirming the action. Refresh Instagram and check the profile."); }
    }
    for (const response of responses) {
      if (!response || response.errors?.length || response.status === "fail") {
        throw new Error(response?.message || response?.errors?.[0]?.message || "Instagram couldn’t confirm this action.");
      }
    }
    for (const response of responses) {
      for (const payload of Object.values(response.data || {})) {
        const status = payload?.friendship_status;
        if (typeof status?.following !== "boolean") continue;
        const requested = status.outgoing_request === true;
        if (following ? !status.following && !requested : status.following || requested) continue;
        return { status: "ok", friendship_status: { following: status.following, outgoing_request: requested } };
      }
    }
    throw new Error("Instagram didn’t confirm the follow status. Check the profile before trying again.");
  }

  async function update(target, following, owner) {
    const name = following ? "usePolarisFollowMutation" : "usePolarisUnfollowMutation";
    const mutation = moduleData(name + ".graphql");
    // Use the current document id, never retry a write with guessed endpoints.
    if (!mutation.params?.id || mutation.params.name !== name) {
      throw new Error("Instagram’s follow controls aren’t loaded. Refresh the profile and try again.");
    }
    const dtsg = token("DTSGInitialData", "token");
    const lsd = token("LSD", "token");
    const actor = token("CurrentUserInitialData", "ACCOUNT_ID");
    if (!dtsg || !lsd || !actor) throw new Error("Your Instagram session couldn’t be loaded. Refresh the page.");
    const variables = {};
    for (const arg of mutation.operation?.argumentDefinitions || []) {
      if (arg.kind === "LocalArgument") variables[arg.name] = arg.defaultValue;
    }
    Object.assign(variables, { target_user_id: target, container_module: "profile" });
    for (const [key, provider] of Object.entries(mutation.params.providedVariables || {})) {
      variables[key] = provider.get();
    }
    const params = new URLSearchParams({
      av: actor, __d: "www", __user: "0", __a: "1", __comet_req: "7",
      fb_dtsg: dtsg, lsd,
      jazoest: `2${Array.from(dtsg).reduce((sum, ch) => sum + ch.charCodeAt(0), 0)}`,
      fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: name,
      doc_id: mutation.params.id, variables: JSON.stringify(variables), server_timestamps: "true",
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      if (account() !== owner) throw new Error("Your Instagram account changed. Reopen the analyzer.");
      const response = await fetch("/api/graphql", {
        method: "POST", credentials: "include", signal: controller.signal,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded", "X-FB-LSD": lsd,
          "X-FB-Friendly-Name": name, "X-CSRFToken": cookie("csrftoken"),
        },
        body: params.toString(),
      });
      if (response.redirected || response.status === 401 || response.status === 403) {
        throw new Error("Instagram needs you to sign in or check your account. Open the profile before trying again.");
      }
      if (response.status === 429) throw new Error("Instagram is limiting actions. Wait before trying again.");
      if (!response.ok) throw new Error(`Instagram couldn’t confirm the action (HTTP ${response.status}).`);
      const result = readResult(await response.text(), following);
      if (account() !== owner) throw new Error("Your Instagram account changed. Reopen the analyzer.");
      return result;
    } finally { clearTimeout(timer); }
  }

  window.addEventListener("message", async event => {
    const message = event.data;
    if (event.source !== window || event.origin !== location.origin ||
        message?.source !== SOURCE || message.type !== "update" ||
        typeof message.requestId !== "string" || seen.has(message.requestId)) return;
    seen.add(message.requestId);
    if (seen.size > 200) seen.delete(seen.values().next().value);
    const owner = account();
    const key = `${owner}:${message.target}`;
    let locked = false;
    try {
      if (!/^\d+$/.test(owner) || message.owner !== owner || typeof message.target !== "string" ||
          !/^\d+$/.test(message.target) || typeof message.following !== "boolean") {
        throw new Error("Your Instagram account changed. Reopen the analyzer.");
      }
      if (pending.has(key)) throw new Error("A follow action for this person is already in progress.");
      pending.add(key);
      locked = true;
      const result = await update(message.target, message.following, owner);
      window.postMessage({ source: SOURCE, type: "result", requestId: message.requestId, owner, result }, location.origin);
    } catch (error) {
      window.postMessage({ source: SOURCE, type: "result", requestId: message.requestId, owner,
        error: error.name === "AbortError" || error instanceof TypeError
          ? "Instagram didn’t confirm the action. Check the profile before trying again." : error.message }, location.origin);
    } finally { if (locked) pending.delete(key); }
  });
})();
