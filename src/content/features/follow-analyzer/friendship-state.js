// Keep action results separate from scan snapshots so history comparisons stay
// meaningful. Each target gets its own key, avoiding competing map rewrites.
const PREFIX = "instafn_friendship:";

function readLocal(key) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get([key], (values) => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(values[key]);
    });
  });
}

function writeLocal(key, value) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [key]: value }, () => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

export function getFollowConfirmationSetting() {
  return new Promise((resolve, reject) => {
    chrome.storage.sync.get({ confirmFollow: false }, (settings) => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(settings.confirmFollow === true);
    });
  });
}

export function friendshipFromResponse(data, requestedFollowing) {
  const status = data?.friendship_status;
  const outgoingRequest = status?.outgoing_request === true;
  if (data?.status !== "ok" || typeof status?.following !== "boolean" ||
      (requestedFollowing ? !status.following && !outgoingRequest : status.following || outgoingRequest)) {
    throw new Error("Instagram didn’t confirm the follow status. Check the profile before trying again.");
  }
  return {
    following: status.following,
    outgoingRequest,
  };
}

export function createFriendshipStore(viewerId, snapshotTime = 0) {
  const records = new Map();
  return {
    viewerId: String(viewerId || ""),
    get(user, following) {
      const target = user.id || user.pk || `username:${user.username.toLowerCase()}`;
      const key = `${PREFIX}${viewerId}:${target}`;
      if (records.has(key)) return records.get(key);
      const listeners = new Set();
      const record = {
        following: !!following,
        outgoingRequest: false,
        updatedAt: snapshotTime,
        busy: false,
        subscribe(listener) { listeners.add(listener); },
        notify() { listeners.forEach(listener => listener(record)); },
        async refresh() {
          if (!viewerId) return;
          const saved = await readLocal(key);
          if (saved && typeof saved.following === "boolean" && saved.updatedAt > record.updatedAt) {
            Object.assign(record, {
              following: saved.following,
              outgoingRequest: saved.outgoingRequest === true,
              updatedAt: saved.updatedAt,
            });
            record.notify();
          }
        },
        async save(state) {
          const saved = { ...state, updatedAt: Math.max(Date.now(), record.updatedAt + 1) };
          Object.assign(record, saved);
          record.notify();
          await writeLocal(key, saved);
        },
      };
      records.set(key, record);
      return record;
    },
  };
}
