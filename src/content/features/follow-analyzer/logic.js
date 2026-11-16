import { requestScanHistory } from "./history.js";
export { requestFriendship as updateFriendship } from "./friendship-api.js";

export function getSessionUserId() {
  // Unlike sessionid, ds_user_id is readable by content scripts. It identifies
  // the signed-in viewer, regardless of whose profile is currently open.
  return document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)(?:;|$)/)?.[1] || "";
}

export async function fetchUserInfo(username) {
  try {
    const response = await fetch(
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(
        username
      )}`,
      {
        credentials: "include",
        headers: {
          "X-IG-App-ID": "936619743392459",
          "X-Requested-With": "XMLHttpRequest",
        },
      }
    );
    if (!response.ok) {
      if (response.status === 429) {
        throw new Error(
          "Rate limited by Instagram (HTTP 429). Please try again in 2-3 hours."
        );
      }
      if (response.status === 404) {
        // An unavailable endpoint is not evidence that an account deactivated.
        return null;
      }
      throw new Error(`HTTP ${response.status}`);
    }
    const info = await response.json();
    const user = info?.data?.user;
    if (user) {
      return {
        username: user.username,
        fullName: user.full_name,
        profilePic: user.profile_pic_url_hd || user.profile_pic_url,
        isPrivate: user.is_private,
        isVerified: user.is_verified,
        isFollowed: user.follows_viewer,
        isFollowing: user.followed_by_viewer,
        id: user.id || user.pk,
      };
    }
  } catch (_) {}
  return null;
}

async function safeFetchJson(url) {
  const csrftoken = (document.cookie.match(/(?:^|; )csrftoken=([^;]+)/) ||
    [])[1];
  const headers = {
    Accept: "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Referer: "https://www.instagram.com/",
    "X-IG-App-ID": "936619743392459",
  };
  if (csrftoken) headers["X-CSRFToken"] = decodeURIComponent(csrftoken);

  const resp = await fetch(url, {
    method: "GET",
    credentials: "include",
    headers,
  });
  if (!resp.ok) {
    const message = resp.status === 429
      ? "Rate limited by Instagram (HTTP 429). Please wait before trying again."
      : resp.status === 401 || resp.status === 403
      ? `Instagram denied access (HTTP ${resp.status}). Open Instagram and check that you are signed in.`
      : `Instagram request failed (HTTP ${resp.status}).`;
    throw Object.assign(new Error(message), { status: resp.status });
  }
  let data;
  try {
    data = await resp.json();
  } catch (_) {
    throw new Error("Instagram returned an unreadable response. Refresh Instagram and try again.");
  }
  if (
    data?.status === "fail" || data?.status === "failed" ||
    data?.message === "login_required"
  ) {
    const reason = String(data.message || data.error_type || "Request failed");
    throw Object.assign(new Error(`Instagram: ${reason}`), {
      stopRetry: true,
    });
  }
  return data;
}

export async function getCurrentUser() {
  const sessionUserId = getSessionUserId();
  const endpoints = ["accounts/edit/web_form_data/"];
  if (sessionUserId) endpoints.push(`users/${sessionUserId}/info/`);
  endpoints.push("accounts/current_user/");
  let lastError;

  for (const endpoint of endpoints) {
    try {
      const data = await safeFetchJson(`https://www.instagram.com/api/v1/${endpoint}`);
      const user = data?.user;
      const username = data?.form_data?.username || user?.username;
      // web_form_data commonly contains only form fields, with no `user`.
      const responseUserId = String(user?.pk || user?.pk_id || user?.id || "");
      if (
        getSessionUserId() !== sessionUserId ||
        (sessionUserId && responseUserId && responseUserId !== sessionUserId)
      ) {
        throw Object.assign(
          new Error("Your Instagram account changed. Refresh the page and try again."),
          { stopRetry: true }
        );
      }
      const userId = responseUserId || sessionUserId;
      if (username && /^\d+$/.test(userId)) return { username, userId };
    } catch (err) {
      // Changing endpoints won't fix an authentication failure or rate limit.
      if (err.stopRetry || [401, 403, 429].includes(err.status)) throw err;
      lastError = err;
    }
  }

  // Never infer the viewer from the route: it may be somebody else's profile.
  throw new Error(
    "Instafn: Could not determine the signed-in account. Refresh Instagram and make sure you are signed in." +
      (lastError ? ` ${lastError.message}` : "")
  );
}

// Profile sub-tabs that still render the same profile header (and so should
// keep reporting the profile's username, e.g. /username/reels/, /username/tagged/).
const PROFILE_SUBTABS = new Set([
  "reels",
  "tagged",
  "saved",
  "channel",
  "feed",
  "reposts",
]);

export function getProfileUsernameFromPath() {
  const segments = location.pathname.split("/").filter(Boolean);
  if (segments.length === 1) return segments[0];
  if (segments.length === 2 && PROFILE_SUBTABS.has(segments[1].toLowerCase())) {
    return segments[0];
  }
  return null;
}

let cachedMe = null;
let meCacheTime = 0;
let cachedSessionUserId = null;
const ME_CACHE_DURATION = 5 * 60 * 1000;

export async function getMeCached() {
  const now = Date.now();
  const sessionUserId = getSessionUserId();
  if (cachedSessionUserId !== sessionUserId) cachedMe = null;
  if (cachedMe && now - meCacheTime < ME_CACHE_DURATION) return cachedMe;
  try {
    cachedMe = await getCurrentUser();
    cachedSessionUserId = sessionUserId;
    meCacheTime = now;
  } catch (_) {
    cachedMe = null;
  }
  return cachedMe;
}

export async function isOwnProfile() {
  const username = getProfileUsernameFromPath();
  if (!username) return false;
  const me = await getMeCached();
  if (!me) return false;
  return username.toLowerCase() === me.username.toLowerCase();
}

export async function fetchFriendList(userId, type) {
  const results = [];
  const seenCursors = new Set();
  let cursor = null;
  let safety = 0;

  while (safety < 100) {
    safety++;
    const params = new URLSearchParams();
    params.set("count", "200");
    if (cursor) params.set("max_id", cursor);

    const url = `https://www.instagram.com/api/v1/friendships/${encodeURIComponent(
      userId
    )}/${type}/?${params.toString()}`;
    const data = await safeFetchJson(url);
    const users = data?.users ?? data?.profiles;
    if (!Array.isArray(users)) {
      throw new Error(`Instagram did not return a valid ${type} list. Your previous scan has been kept.`);
    }

    for (const u of users) {
      const username = u?.username;
      const pk = String(u?.pk || u?.id || "");
      const profilePicUrl = u?.profile_pic_url || u?.profile_picture_url || "";
      const fullName = u?.full_name || "";
      const isPrivate = u?.is_private || false;
      const isVerified = u?.is_verified || false;
      // Instagram flags are viewer-relative:
      // followed_by_viewer => viewer follows target
      // follows_viewer     => target follows viewer
      let isFollowing =
        typeof u?.followed_by_viewer === "boolean"
          ? u.followed_by_viewer
          : type === "following";
      let isFollowed =
        typeof u?.follows_viewer === "boolean"
          ? u.follows_viewer
          : type === "followers";

      if (username) {
        results.push({
          username,
          id: pk,
          profilePicUrl,
          fullName,
          isPrivate,
          isVerified,
          isFollowed,
          isFollowing,
        });
      }
    }

    const next = data?.next_max_id;
    if (!next) return results;
    cursor = String(next);
    if (seenCursors.has(cursor)) {
      throw new Error(`Instagram repeated a ${type} page. Your previous scan has been kept.`);
    }
    seenCursors.add(cursor);
  }
  throw new Error(`The ${type} scan exceeded the page limit. Your previous scan has been kept.`);
}

function toSet(arr) {
  const s = new Set();
  for (const x of arr) s.add(x.username);
  return s;
}

export function extractUsernames(data) {
  if (!data || !Array.isArray(data)) return [];
  return data.map((u) => (typeof u === "string" ? u : u.username));
}

function processPreviousData(prev) {
  if (!prev || !prev.current)
    return { prevFollowers: new Set(), prevFollowing: new Set() };
  const prevFollowers = new Set(extractUsernames(prev.current.followers));
  const prevFollowing = new Set(extractUsernames(prev.current.following));
  return { prevFollowers, prevFollowing };
}

export function getProfilePicData(username, cachedData) {
  if (!cachedData) return null;
  const follower = cachedData.followers?.find((u) => u.username === username);
  if (follower) return follower;
  const following = cachedData.following?.find((u) => u.username === username);
  if (following) return following;
  return cachedData.changedUsers?.find(u => u.username === username) || null;
}

export async function loadPreviousSnapshot(currentUser = null) {
  const me = currentUser || await getCurrentUser();
  return requestScanHistory("latest", me);
}

export async function saveSnapshot(snapshot) {
  return requestScanHistory("save", {
    username: snapshot.username,
    userId: snapshot.userId,
  }, { snapshot });
}

export async function computeFollowAnalysis() {
  const startedAt = Date.now();
  const initialSessionUserId = getSessionUserId();
  const me = await getCurrentUser();
  const [followers, following] = await Promise.all([
    fetchFriendList(me.userId, "followers"),
    fetchFriendList(me.userId, "following"),
  ]);

  const followerSet = toSet(followers);
  const followingSet = toSet(following);

  // Normalize relationship flags for consistency
  followers.forEach((u) => {
    u.isFollowed = true; // they follow me
    u.isFollowing = followingSet.has(u.username); // I follow them
    u.isDeactivated = u.isDeactivated || false;
  });
  following.forEach((u) => {
    u.isFollowing = true; // I follow them
    u.isFollowed = followerSet.has(u.username); // they follow me
    u.isDeactivated = u.isDeactivated || false;
  });

  const dontFollowYouBack = setDiff(followingSet, followerSet);
  const youDontFollowBack = setDiff(followerSet, followingSet);
  const mutuals = setInter(followerSet, followingSet);

  const prev = await loadPreviousSnapshot(me);

  let peopleYouFollowed = [];
  let peopleYouUnfollowed = [];
  let newFollowers = [];
  let lostFollowers = [];

  if (prev.current) {
    const { prevFollowers, prevFollowing } = processPreviousData(prev);
    peopleYouFollowed = setDiff(followingSet, prevFollowing);
    peopleYouUnfollowed = setDiff(prevFollowing, followingSet);
    newFollowers = setDiff(followerSet, prevFollowers);
    lostFollowers = setDiff(prevFollowers, followerSet);
  }

  const snapshot = {
    username: me.username,
    userId: me.userId,
    ts: Date.now(),
    startedAt,
    followers,
    following,
    peopleYouFollowed,
    peopleYouUnfollowed,
    newFollowers,
    lostFollowers,
  };
  const sessionUserId = getSessionUserId();
  if (sessionUserId !== initialSessionUserId || (sessionUserId && sessionUserId !== me.userId)) {
    throw new Error("Your Instagram account changed during the scan. Please refresh and try again.");
  }
  await saveSnapshot(snapshot);

  return {
    me,
    dontFollowYouBack,
    youDontFollowBack,
    mutuals,
    peopleYouFollowed,
    peopleYouUnfollowed,
    newFollowers,
    lostFollowers,
    hasPrev: !!prev.current,
    cachedSnapshot: snapshot,
    previousSnapshot: prev.current || null,
    followers,
    following,
  };
}

export async function scanFollowersAndFollowing() {
  const me = await getCurrentUser();
  const [followers, following] = await Promise.all([
    fetchFriendList(me.userId, "followers"),
    fetchFriendList(me.userId, "following"),
  ]);

  const followerSet = toSet(followers);
  const followingSet = toSet(following);

  const dontFollowYouBack = setDiff(followingSet, followerSet);
  const youDontFollowBack = setDiff(followerSet, followingSet);
  const mutuals = setInter(followerSet, followingSet);

  console.group("Instafn: Follow analysis");
  logSection("People who don't follow you back", dontFollowYouBack);
  logSection("People you don't follow back", youDontFollowBack);
  logSection("Mutual followers", mutuals);
  console.groupEnd();
}

function setDiff(a, b) {
  const out = [];
  for (const x of a) if (!b.has(x)) out.push(x);
  return out.sort();
}

function setInter(a, b) {
  const out = [];
  for (const x of a) if (b.has(x)) out.push(x);
  return out.sort();
}

function logSection(title, items) {
  console.groupCollapsed(`${title} (${items.length})`);
  for (const it of items) console.log(it);
  console.groupEnd();
}
