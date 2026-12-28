/**
 * Tiny IndexedDB translation cache used by the MV3 service worker.
 * Keys are SHA-256 hashes of (version, prompt, target language, model, text).
 */

const DB_NAME = "bilingual-lens-cache"; // Keep cached translations from earlier installs.
const STORE = "translations";
const DB_VERSION = 1;
export const MAX_CACHE_ENTRIES = 6000;

let databasePromise = null;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
  });
}

export function openCacheDatabase(indexedDBImpl = globalThis.indexedDB) {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDBImpl.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "key" });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Unable to open cache database"));
    request.onblocked = () => reject(new Error("Cache database upgrade blocked"));
  });
  return databasePromise;
}

/** Look up many keys at once; missing keys are returned as undefined. */
export async function getManyFromCache(keys) {
  if (!keys.length) return [];
  const db = await openCacheDatabase();
  const transaction = db.transaction(STORE, "readonly");
  const store = transaction.objectStore(STORE);
  const requests = keys.map((key) => requestToPromise(store.get(key)));
  const rows = await Promise.all(requests);
  await transactionDone(transaction);
  return rows.map((row) => (row && typeof row.value === "string" ? row.value : undefined));
}

/**
 * Write entries, then prune oldest rows if the cache grew beyond the cap.
 */
export async function putManyInCache(entries) {
  if (!entries.length) return;
  const db = await openCacheDatabase();
  const transaction = db.transaction(STORE, "readwrite");
  const store = transaction.objectStore(STORE);
  for (const entry of entries) {
    if (!entry || !entry.key || typeof entry.value !== "string") continue;
    store.put({
      key: entry.key,
      value: entry.value,
      createdAt: Number(entry.createdAt) || Date.now()
    });
  }
  await transactionDone(transaction);
  await pruneCache(db);
}

async function pruneCache(db) {
  const countTx = db.transaction(STORE, "readonly");
  const count = await requestToPromise(countTx.objectStore(STORE).count());
  await transactionDone(countTx);
  if (count <= MAX_CACHE_ENTRIES) return;

  let toDelete = count - MAX_CACHE_ENTRIES;
  const transaction = db.transaction(STORE, "readwrite");
  const store = transaction.objectStore(STORE);
  const cursorRequest = store.index("createdAt").openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor || toDelete <= 0) return;
    cursor.delete();
    toDelete -= 1;
    cursor.continue();
  };
  await transactionDone(transaction);
}

export async function clearCache() {
  const db = await openCacheDatabase();
  const transaction = db.transaction(STORE, "readwrite");
  transaction.objectStore(STORE).clear();
  await transactionDone(transaction);
}

export async function getCacheCount() {
  const db = await openCacheDatabase();
  const transaction = db.transaction(STORE, "readonly");
  const count = await requestToPromise(transaction.objectStore(STORE).count());
  await transactionDone(transaction);
  return count;
}
