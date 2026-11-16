export const HISTORY_LIMIT = 100;
const LEGACY_KEYS = ["instafn_follow_snapshot", "instafn_follow_snapshot_prev"];
let dbPromise;

function openDatabase() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("instafn_follow_history", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("accounts", { keyPath: "userId" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { dbPromise = null; throw error; });
  }
  return dbPromise;
}

const names = users => [...new Set((users || []).map(user =>
  typeof user === "string" ? user : user.username
).filter(Boolean))];
const CHANGE_FIELDS = ["peopleYouFollowed", "peopleYouUnfollowed", "newFollowers", "lostFollowers"];

function append(account, snapshot) {
  for (const user of [...snapshot.followers, ...snapshot.following]) {
    if (typeof user === "string" || !user.username) continue;
    // Photos are referenced once per person, never copied as base64 per scan.
    account.profiles[user.username] = {
      username: user.username,
      id: String(user.id || user.pk || ""),
      fullName: user.fullName || "",
      profilePicUrl: user.profilePicUrl || "",
      isPrivate: !!user.isPrivate,
      isVerified: !!user.isVerified,
    };
  }
  const compact = {
    userId: account.userId,
    username: snapshot.username,
    ts: snapshot.ts,
    startedAt: snapshot.startedAt || snapshot.ts,
    followers: names(snapshot.followers),
    following: names(snapshot.following),
  };
  for (const field of CHANGE_FIELDS) compact[field] = names(snapshot[field]);
  account.scans = account.scans.filter(scan => scan.ts !== compact.ts);
  account.scans.push(compact);
  account.scans.sort((a, b) => b.ts - a.ts);
  account.scans = account.scans.slice(0, HISTORY_LIMIT);
  const retained = new Set(account.scans.flatMap(scan =>
    [...scan.followers, ...scan.following, ...CHANGE_FIELDS.flatMap(field => scan[field])]
  ));
  for (const username of Object.keys(account.profiles)) {
    if (!retained.has(username)) delete account.profiles[username];
  }
}

function hydrate(account, scan) {
  if (!scan) return null;
  const users = list => list.map(username => account.profiles[username] || { username });
  return {
    ...scan,
    followers: users(scan.followers),
    following: users(scan.following),
    changedUsers: users(names(CHANGE_FIELDS.flatMap(field => scan[field]))),
  };
}

// Runs in the extension's service worker, so history survives clearing the
// Instagram website's storage and doesn't consume chrome.storage.local's quota.
export async function handleFollowHistory({ action, me, snapshot, ts }) {
  if (!/^\d+$/.test(String(me?.userId)) || !me?.username) throw new Error("Missing scan account.");
  if (!["list", "get", "latest", "save"].includes(action)) throw new Error("Unknown history action.");
  if (action === "save" && (
    String(snapshot?.userId) !== String(me.userId) || !Number.isFinite(snapshot?.ts) ||
    !Array.isArray(snapshot?.followers) || !Array.isArray(snapshot?.following)
  )) throw new Error("Invalid scan snapshot.");

  const legacy = await new Promise((resolve, reject) => {
    chrome.storage.local.get(LEGACY_KEYS, values => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(values);
    });
  });
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("accounts", "readwrite");
    const store = transaction.objectStore("accounts");
    const request = store.get(String(me.userId));
    let result;
    const migratedKeys = [];
    transaction.oncomplete = () => {
      if (migratedKeys.length) chrome.storage.local.remove(migratedKeys);
      resolve(result);
    };
    transaction.onabort = () => reject(transaction.error || new Error("Could not save scan history."));
    request.onsuccess = () => {
      const account = request.result || { userId: String(me.userId), scans: [], profiles: {} };
      account.profiles = Object.assign(Object.create(null), account.profiles);
      if (!account.migrated) {
        for (const key of [...LEGACY_KEYS].reverse()) {
          const old = legacy[key];
          const matches = old?.userId
            ? String(old.userId) === account.userId
            : old?.username?.toLowerCase() === me.username.toLowerCase();
          if (matches && Array.isArray(old.followers) && Array.isArray(old.following) && Number.isFinite(old.ts)) {
            append(account, old);
            migratedKeys.push(key);
          }
        }
        account.migrated = true;
      }
      if (action === "save") append(account, snapshot);
      if (!request.result?.migrated || action === "save") store.put(account);
      if (action === "list") {
        result = account.scans.map(scan => ({
          ts: scan.ts,
          username: scan.username,
          followers: scan.followers.length,
          following: scan.following.length,
          newFollowers: scan.newFollowers.length,
          lostFollowers: scan.lostFollowers.length,
        }));
      } else {
        const index = action === "get" ? account.scans.findIndex(scan => scan.ts === ts) : 0;
        result = {
          current: index < 0 ? null : hydrate(account, account.scans[index]),
          previous: index < 0 ? null : hydrate(account, account.scans[index + 1]),
          latest: hydrate(account, account.scans[0]),
        };
      }
    };
  });
}
