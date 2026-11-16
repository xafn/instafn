import { readFile } from "node:fs/promises";
import vm from "node:vm";

const bridge = await readFile(new URL("../../src/content/features/follow-analyzer/friendship-bridge.js", import.meta.url), "utf8");
export const friendshipPayload = (following, outgoing = false) => ({
  data: { [following || outgoing ? "xdt_create_friendship" : "xdt_destroy_friendship"]: {
    friendship_status: { following, outgoing_request: outgoing },
  } },
});
export const isFollow = options => new URLSearchParams(options.body).get("fb_api_req_friendly_name") === "usePolarisFollowMutation";

export function friendshipPage({ fetchImpl = async () => Response.json(friendshipPayload(false)), onMessage = () => {}, document } = {}) {
  const messages = [], requests = [], listeners = {};
  const modules = {
    DTSGInitialData: { token: "fresh-dtsg" }, LSD: { token: "fresh-lsd" },
    CurrentUserInitialData: { ACCOUNT_ID: "123" },
  };
  for (const action of ["Follow", "Unfollow"]) {
    const name = `usePolaris${action}Mutation`;
    modules[name + ".graphql"] = {
      params: { id: `current-${action}-document`, name },
      operation: { argumentDefinitions: [{ kind: "LocalArgument", name: "nav_chain", defaultValue: null }] },
    };
  }
  const context = {
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    location: { origin: "https://www.instagram.com" },
    document: document || { cookie: "ds_user_id=123; csrftoken=fresh-csrf", querySelectorAll: () => [] },
    require: name => modules[name],
    fetch: async (...args) => { requests.push(args); return fetchImpl(...args); },
    postMessage(message) { messages.push(message); onMessage(message); },
    addEventListener(type, callback) { listeners[type] = callback; },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(bridge, context);
  context.receive = listeners.message;
  let sequence = 0;
  async function dispatch(overrides = {}) {
    context.message = { source: "instafn-friendship", type: "update", requestId: `request-${++sequence}`, owner: "123", target: "456", following: false, ...overrides };
    await vm.runInContext("receive({ source: window, origin: location.origin, data: message })", context);
    return messages.at(-1);
  }
  return { context, modules, dispatch, messages, requests };
}
