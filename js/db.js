const DB_NAME = 'ImageVaultDB';
const DB_VERSION = 2;

const META_STORE = 'staged_images';
const PREVIEW_STORE = 'image_previews';
const ORIGINAL_STORE = 'image_originals';

let dbInstance = null;
let openPromise = null;

function normalizeIDBError(error, fallbackMessage) {
  if (!error) return new Error(fallbackMessage);
  if (error.name === 'QuotaExceededError') {
    return new Error('Device storage quota exceeded. Please remove old items or clear local cache.');
  }
  if (error.name === 'AbortError') {
    return new Error('Storage transaction was aborted before completion.');
  }
  return error instanceof Error ? error : new Error(fallbackMessage);
}

function promisifyTransaction(tx, resolveValue) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err, fallback) => {
      if (settled) return;
      settled = true;
      reject(normalizeIDBError(err, fallback));
    };

    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve(resolveValue);
    };
    tx.onerror = () => fail(tx.error, 'IndexedDB transaction failed.');
    tx.onabort = () => fail(tx.error, 'IndexedDB transaction aborted.');
  });
}

export function openVaultDB() {
  if (dbInstance) {
    return Promise.resolve(dbInstance);
  }
  if (openPromise) {
    return openPromise;
  }

  openPromise = new Promise((resolve, reject) => {
    let settled = false;
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      const tx = event.target.transaction;

      if (!db.objectStoreNames.contains(META_STORE)) {
        const store = db.createObjectStore(META_STORE, { keyPath: 'id' });
        store.createIndex('by_createdAt', 'createdAt', { unique: false });
      }

      if (!db.objectStoreNames.contains(PREVIEW_STORE)) {
        db.createObjectStore(PREVIEW_STORE, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(ORIGINAL_STORE)) {
        db.createObjectStore(ORIGINAL_STORE, { keyPath: 'id' });
      }

      // Migrate v1 records safely (previewBlob extracted to PREVIEW_STORE)
      if (event.oldVersion > 0 && event.oldVersion < 2 && tx) {
        const metaStore = tx.objectStore(META_STORE);
        const previewStore = tx.objectStore(PREVIEW_STORE);
        const cursorReq = metaStore.openCursor();
        cursorReq.onsuccess = (cursorEvent) => {
          const cursor = cursorEvent.target.result;
          if (!cursor) return;
          const record = cursor.value;
          if (record.previewBlob) {
            previewStore.put({ id: record.id, blob: record.previewBlob });
            const migrated = {
              ...record,
              thumbSize: record.thumbBlob ? record.thumbBlob.size : 0,
              previewSize: record.previewBlob.size,
              originalStored: false,
              previewMode: record.type === 'image/gif' ? 'original-animated' : 'preview-1080'
            };
            delete migrated.previewBlob;
            cursor.update(migrated);
          }
          cursor.continue();
        };
      }
    };

    request.onblocked = () => {
      openPromise = null;
      if (!settled) {
        settled = true;
        reject(new Error('Database upgrade is blocked by another open ImageVault tab. Please close other tabs and reload.'));
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      dbInstance = db;
      openPromise = null;

      db.onversionchange = () => {
        db.close();
        if (dbInstance === db) {
          dbInstance = null;
        }
      };

      db.onclose = () => {
        if (dbInstance === db) {
          dbInstance = null;
        }
      };

      if (!settled) {
        settled = true;
        resolve(db);
      }
    };

    request.onerror = () => {
      openPromise = null;
      if (!settled) {
        settled = true;
        reject(normalizeIDBError(request.error, 'Failed to open IndexedDB.'));
      }
    };
  });

  return openPromise;
}

export async function saveStagedImage(bundle) {
  const db = await openVaultDB();
  const tx = db.transaction([META_STORE, PREVIEW_STORE, ORIGINAL_STORE], 'readwrite');

  const { meta, previewBlob, originalBlob } = bundle;
  tx.objectStore(META_STORE).put(meta);
  tx.objectStore(ORIGINAL_STORE).put({ id: meta.id, blob: originalBlob });

  if (previewBlob) {
    tx.objectStore(PREVIEW_STORE).put({ id: meta.id, blob: previewBlob });
  }

  return promisifyTransaction(tx, meta);
}

export async function getAllStagedImages() {
  const db = await openVaultDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, 'readonly');
    const index = tx.objectStore(META_STORE).index('by_createdAt');
    const items = [];

    tx.onabort = () => reject(normalizeIDBError(tx.error, 'Failed to read staged metadata.'));
    tx.onerror = () => reject(normalizeIDBError(tx.error, 'Failed to read staged metadata.'));

    const cursorReq = index.openCursor(null, 'prev');
    cursorReq.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor) {
        items.push(cursor.value);
        cursor.continue();
      } else {
        resolve(items);
      }
    };
    cursorReq.onerror = () => reject(normalizeIDBError(cursorReq.error, 'Failed to iterate staged images.'));
  });
}

export async function getPreviewBlob(id) {
  const db = await openVaultDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PREVIEW_STORE, 'readonly');
    tx.onabort = () => reject(normalizeIDBError(tx.error, 'Failed to load preview.'));
    tx.onerror = () => reject(normalizeIDBError(tx.error, 'Failed to load preview.'));

    const req = tx.objectStore(PREVIEW_STORE).get(id);
    req.onsuccess = () => resolve(req.result ? req.result.blob : null);
    req.onerror = () => reject(normalizeIDBError(req.error, 'Failed to load preview.'));
  });
}

export async function getOriginalBlob(id) {
  const db = await openVaultDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ORIGINAL_STORE, 'readonly');
    tx.onabort = () => reject(normalizeIDBError(tx.error, 'Failed to load original image.'));
    tx.onerror = () => reject(normalizeIDBError(tx.error, 'Failed to load original image.'));

    const req = tx.objectStore(ORIGINAL_STORE).get(id);
    req.onsuccess = () => resolve(req.result ? req.result.blob : null);
    req.onerror = () => reject(normalizeIDBError(req.error, 'Failed to load original image.'));
  });
}

export async function deleteStagedImage(id) {
  const db = await openVaultDB();
  const tx = db.transaction([META_STORE, PREVIEW_STORE, ORIGINAL_STORE], 'readwrite');

  tx.objectStore(META_STORE).delete(id);
  tx.objectStore(PREVIEW_STORE).delete(id);
  tx.objectStore(ORIGINAL_STORE).delete(id);

  return promisifyTransaction(tx);
}

export async function clearAllStagedImages() {
  const db = await openVaultDB();
  const tx = db.transaction([META_STORE, PREVIEW_STORE, ORIGINAL_STORE], 'readwrite');

  tx.objectStore(META_STORE).clear();
  tx.objectStore(PREVIEW_STORE).clear();
  tx.objectStore(ORIGINAL_STORE).clear();

  return promisifyTransaction(tx);
}
