/**
 * IndexedDB store for logged message media.
 *
 * Why not localStorage, like the rest of the logger: image bytes don't fit.
 * Everything else here shares the origin's ~5MB localStorage quota with a 2500
 * entry message index (see saveMessageStore in index.js, which already has a
 * quota-error retry path), and base64 would add another 33% on top. IndexedDB
 * stores Blobs natively and has a quota measured in hundreds of MB.
 *
 * Two tiers live in the same store, distinguished by `pinned`:
 *
 *   pinned = 0  The capture buffer. Every photo that arrives in a DM is fetched
 *               and parked here on the chance it gets unsent in the next few
 *               moments — which is when most unsends happen. Rolling window of
 *               CAPTURE_WINDOW; new captures evict the oldest.
 *
 *   pinned = 1  Log content. When a message is actually unsent, its captured
 *               bytes stop being speculative and become the thing the user
 *               opened the log to see, so they're promoted out of the rolling
 *               window. Otherwise receiving five more photos would silently
 *               blank an entry we'd successfully captured.
 *
 * Both tiers are capped by count and by total bytes, oldest evicted first.
 */

const DB_NAME = "instafn_message_log_media";
const DB_VERSION = 1;
const STORE = "media";

// Rolling window for speculative captures — the "5 most recent" budget.
export const CAPTURE_WINDOW = 5;
const CAPTURE_MAX_BYTES = 10 * 1024 * 1024;

// Promoted entries are real log content, so they get a longer leash. Still
// bounded: an unsend log that grows forever would eventually eat the quota.
const PINNED_MAX_ITEMS = 50;
const PINNED_MAX_BYTES = 50 * 1024 * 1024;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        // Trims walk oldest-first within a tier, so index on both.
        store.createIndex("storedAt", "storedAt");
        store.createIndex("pinned", "pinned");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    // Don't cache a rejected promise — a later call (e.g. after the user exits
    // a private window that blocked IDB) should be free to retry.
    dbPromise = null;
    throw e;
  });

  return dbPromise;
}

function tx(mode) {
  return openDb().then((db) => db.transaction(STORE, mode).objectStore(STORE));
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Every record in one tier, oldest first. The store holds at most a few dozen
 * entries and Chrome keeps Blob payloads out of memory until they're read, so
 * reading whole records here is cheaper than maintaining a parallel index.
 */
async function listTier(pinned) {
  const store = await tx("readonly");
  const rows = await wrap(store.index("storedAt").getAll());
  return rows.filter((r) => (r.pinned ? 1 : 0) === pinned);
}

// Evict oldest-first until the tier is inside both its count and byte budgets.
async function trim(pinned, maxItems, maxBytes) {
  const rows = await listTier(pinned);
  let total = rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
  let count = rows.length;

  const doomed = [];
  for (const row of rows) {
    if (count <= maxItems && total <= maxBytes) break;
    doomed.push(row.id);
    total -= row.bytes || 0;
    count--;
  }
  if (!doomed.length) return;

  const store = await tx("readwrite");
  for (const id of doomed) store.delete(id);
}

/**
 * Store bytes for a message. `pinned` decides which budget it counts against.
 * Returns false rather than throwing if IndexedDB is unavailable — a failed
 * capture should degrade the feature, not break message logging.
 */
export async function putMedia(id, blob, meta, pinned) {
  try {
    const store = await tx("readwrite");
    await wrap(
      store.put({
        id: String(id),
        blob,
        mime: blob.type || meta?.mime || "image/jpeg",
        bytes: blob.size,
        width: meta?.width || 0,
        height: meta?.height || 0,
        url: meta?.url || "",
        storedAt: Date.now(),
        pinned: pinned ? 1 : 0,
      })
    );
    if (pinned) await trim(1, PINNED_MAX_ITEMS, PINNED_MAX_BYTES);
    else await trim(0, CAPTURE_WINDOW, CAPTURE_MAX_BYTES);
    return true;
  } catch (e) {
    console.warn("[Instafn Message Logger] media store write failed:", e);
    return false;
  }
}

/**
 * Promote a speculative capture to log content, exempting it from the rolling
 * window. No-op when the id was already evicted or never captured.
 */
export async function pinMedia(id) {
  try {
    // Read and write in separate transactions. An IndexedDB transaction
    // auto-commits once its request queue drains, so holding one open across
    // an await is asking for a TransactionInactiveError.
    const readStore = await tx("readonly");
    const row = await wrap(readStore.get(String(id)));
    if (!row) return false;
    if (row.pinned) return true;

    row.pinned = 1;
    // Re-stamp so the pinned tier ages from the moment it became log content,
    // not from when it was speculatively captured.
    row.storedAt = Date.now();

    const writeStore = await tx("readwrite");
    await wrap(writeStore.put(row));
    await trim(1, PINNED_MAX_ITEMS, PINNED_MAX_BYTES);
    return true;
  } catch (e) {
    return false;
  }
}

export async function getMedia(id) {
  try {
    const store = await tx("readonly");
    return (await wrap(store.get(String(id)))) || null;
  } catch (e) {
    return null;
  }
}

export async function deleteMedia(id) {
  try {
    const store = await tx("readwrite");
    await wrap(store.delete(String(id)));
    return true;
  } catch (e) {
    return false;
  }
}

/** Drop everything — used when the user clears the log or disables the feature. */
export async function clearAllMedia() {
  try {
    const store = await tx("readwrite");
    await wrap(store.clear());
    return true;
  } catch (e) {
    return false;
  }
}

/** Total bytes held across both tiers, for the settings/viewer footprint line. */
export async function getMediaFootprint() {
  try {
    const store = await tx("readonly");
    const rows = await wrap(store.getAll());
    return {
      count: rows.length,
      bytes: rows.reduce((sum, r) => sum + (r.bytes || 0), 0),
    };
  } catch (e) {
    return { count: 0, bytes: 0 };
  }
}
