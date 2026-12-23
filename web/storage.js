/**
 * Atomic IndexedDB storage for explicitly saved chats and their linked files.
 * Zero data is written to IndexedDB, localStorage, or sessionStorage until the user
 * chooses "Save on this device" on a dedicated or loopback origin.
 */

import { APP_CONFIG } from "./config.js";
import { classifyOriginPersistence } from "./origin-policy.js";

export const DB_NAME = "chat-archive-reader-db";
export const DB_VERSION = 1;
const STORE_CHATS = "chats";
const STORE_TRANSCRIPTS = "transcripts";
const STORE_FILES = "files";

export function getOriginPersistencePolicy() {
  return classifyOriginPersistence(
    typeof globalThis.location !== "undefined" ? globalThis.location : null,
    APP_CONFIG
  );
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(createStorageError("UNAVAILABLE", "IndexedDB is unavailable in this browser."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CHATS)) {
        db.createObjectStore(STORE_CHATS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_TRANSCRIPTS)) {
        db.createObjectStore(STORE_TRANSCRIPTS, { keyPath: "chatId" });
      }
      if (!db.objectStoreNames.contains(STORE_FILES)) {
        const filesStore = db.createObjectStore(STORE_FILES, { keyPath: "id" });
        filesStore.createIndex("byChatId", "chatId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(normalizeIdbError(req.error, "Unable to open browser storage."));
    req.onblocked = () =>
      reject(createStorageError("BLOCKED", "Browser storage upgrade is blocked by another open tab."));
  });
}

function createStorageError(code, message, cause = null) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

export function normalizeIdbError(rawError, fallbackMessage) {
  const name = rawError?.name || "";
  if (name === "QuotaExceededError") {
    return createStorageError(
      "QUOTA_EXCEEDED",
      "Browser storage is full. Delete an older saved chat or unlink large files, then try again. Your currently open chat remains readable in this session.",
      rawError
    );
  }
  if (name === "SecurityError") {
    return createStorageError(
      "SECURITY_ERROR",
      "Browser storage is disabled in this browsing mode or profile. Your open chat remains readable in this session.",
      rawError
    );
  }
  if (name === "AbortError") {
    return createStorageError(
      "ABORTED",
      "Saving was aborted before completion. Any previously saved version was kept intact.",
      rawError
    );
  }
  return createStorageError("STORAGE_ERROR", fallbackMessage || "Browser storage operation failed.", rawError);
}

/**
 * List metadata for all explicitly saved chats (does not load transcripts or file blobs).
 */
export async function listSavedChats() {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_CHATS], "readonly");
      const store = tx.objectStore(STORE_CHATS);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []).slice();
        list.sort((a, b) => (b.updatedAt || b.savedAt || 0) - (a.updatedAt || a.savedAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(normalizeIdbError(req.error, "Could not list saved chats."));
      tx.onabort = () => reject(normalizeIdbError(tx.error, "Could not list saved chats."));
    });
  } finally {
    db.close();
  }
}

/**
 * Atomically save or update a chat, its transcript, and its linked media files.
 * Removes any orphaned file records belonging to this chat that are no longer referenced.
 * If any step fails (e.g., QuotaExceededError), the entire transaction aborts and
 * preserves the previous saved state.
 *
 * @param {{
 *   metadata: object,
 *   transcriptText: string,
 *   originalFilename: string,
 *   fileRecords: Array<{ id: string, chatId: string, name: string, size: number, safeMime: string, downloadMime: string, previewKind: string, unsafeActive: boolean, spoofed: boolean, label: string, blob: Blob, createdAt: number }>,
 *   referencedFileIds: Set<string> | string[]
 * }} payload
 */
export async function saveChatAtomic(payload) {
  const policy = getOriginPersistencePolicy();
  if (!policy.persistentAllowed) {
    throw createStorageError(
      "SESSION_ONLY_ORIGIN",
      policy.detail || "Local browser saving is disabled on this origin. Use Download backup (.chatarchive.zip) instead."
    );
  }
  const { metadata, transcriptText, originalFilename, fileRecords, referencedFileIds } = payload;
  if (!metadata?.id) {
    throw createStorageError("INVALID_INPUT", "Missing chat ID.");
  }
  const chatId = metadata.id;
  const keepIds = new Set(referencedFileIds || []);

  // Validate strict ownership: refuse to persist any file belonging to another chat.
  for (const rec of fileRecords || []) {
    if (rec.chatId !== chatId) {
      throw createStorageError(
        "OWNERSHIP_MISMATCH",
        "Refused to save a file record belonging to a different chat."
      );
    }
  }

  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      let failed = false;
      const tx = db.transaction([STORE_CHATS, STORE_TRANSCRIPTS, STORE_FILES], "readwrite");
      const chatsStore = tx.objectStore(STORE_CHATS);
      const transcriptStore = tx.objectStore(STORE_TRANSCRIPTS);
      const filesStore = tx.objectStore(STORE_FILES);
      const byChatIdx = filesStore.index("byChatId");

      const abortWith = (err) => {
        if (failed) return;
        failed = true;
        try {
          tx.abort();
        } catch {
          // Ignore double-abort.
        }
        reject(err);
      };

      tx.oncomplete = () => {
        if (!failed) resolve();
      };
      tx.onabort = () => {
        if (!failed) {
          failed = true;
          reject(normalizeIdbError(tx.error, "Save transaction aborted; previous saved state preserved."));
        }
      };
      tx.onerror = () => {
        if (!failed) {
          failed = true;
          reject(normalizeIdbError(tx.error, "Could not save chat to this browser."));
        }
      };

      try {
        chatsStore.put(metadata);
        transcriptStore.put({
          chatId,
          text: transcriptText,
          byteLength: new TextEncoder().encode(transcriptText || "").byteLength,
          originalFilename: originalFilename || "",
        });

        for (const rec of fileRecords || []) {
          if (keepIds.has(rec.id)) {
            filesStore.put(rec);
          }
        }

        // Remove orphaned file blobs owned by this chat in the same atomic transaction.
        const cursorReq = byChatIdx.openCursor(IDBKeyRange.only(chatId));
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const existing = cursor.value;
          if (!keepIds.has(existing.id)) {
            cursor.delete();
          }
          cursor.continue();
        };
        cursorReq.onerror = () =>
          abortWith(normalizeIdbError(cursorReq.error, "Could not clean up old saved files."));
      } catch (syncErr) {
        abortWith(normalizeIdbError(syncErr, "Failed while writing chat data to browser storage."));
      }
    });
  } finally {
    db.close();
  }
}

/**
 * Load a saved chat's metadata, original transcript, and owned file records.
 * Verifies every linked file exists, belongs to chatId, and has a readable Blob.
 */
export async function loadSavedChat(chatId) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_CHATS, STORE_TRANSCRIPTS, STORE_FILES], "readonly");
      const chatsStore = tx.objectStore(STORE_CHATS);
      const transcriptStore = tx.objectStore(STORE_TRANSCRIPTS);
      const filesStore = tx.objectStore(STORE_FILES);
      const byChatIdx = filesStore.index("byChatId");

      let metadata = null;
      let transcript = null;
      let fileRecords = [];

      const chatReq = chatsStore.get(chatId);
      chatReq.onsuccess = () => {
        metadata = chatReq.result || null;
      };
      const trReq = transcriptStore.get(chatId);
      trReq.onsuccess = () => {
        transcript = trReq.result || null;
      };
      const filesReq = byChatIdx.getAll(IDBKeyRange.only(chatId));
      filesReq.onsuccess = () => {
        fileRecords = filesReq.result || [];
      };

      tx.oncomplete = () => {
        if (!metadata || !transcript) {
          resolve(null);
          return;
        }
        const verifiedFiles = new Map();
        for (const rec of fileRecords) {
          if (
            rec &&
            rec.chatId === chatId &&
            rec.blob &&
            typeof rec.blob.size === "number" &&
            typeof rec.blob.slice === "function"
          ) {
            verifiedFiles.set(rec.id, rec);
          }
        }
        resolve({
          metadata,
          transcriptText: transcript.text,
          originalFilename: transcript.originalFilename || "",
          filesById: verifiedFiles,
        });
      };
      tx.onerror = () => reject(normalizeIdbError(tx.error, "Could not load saved chat."));
      tx.onabort = () => reject(normalizeIdbError(tx.error, "Could not load saved chat."));
    });
  } finally {
    db.close();
  }
}

/**
 * Atomically delete a saved chat, its transcript, and all owned file blobs.
 */
export async function deleteSavedChat(chatId) {
  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_CHATS, STORE_TRANSCRIPTS, STORE_FILES], "readwrite");
      tx.objectStore(STORE_CHATS).delete(chatId);
      tx.objectStore(STORE_TRANSCRIPTS).delete(chatId);

      const filesIdx = tx.objectStore(STORE_FILES).index("byChatId");
      const cursorReq = filesIdx.openCursor(IDBKeyRange.only(chatId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(normalizeIdbError(tx.error, "Could not delete saved chat."));
      tx.onabort = () => reject(normalizeIdbError(tx.error, "Could not delete saved chat."));
    });
  } finally {
    db.close();
  }
}

/**
 * Compute exact saved transcript + attachment byte footprint in IndexedDB.
 */
export async function getSavedStorageUsage() {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_CHATS, STORE_TRANSCRIPTS, STORE_FILES], "readonly");
      let chatCount = 0;
      let transcriptBytes = 0;
      let fileBytes = 0;
      let fileCount = 0;

      const cReq = tx.objectStore(STORE_CHATS).count();
      cReq.onsuccess = () => {
        chatCount = cReq.result || 0;
      };

      const tCursor = tx.objectStore(STORE_TRANSCRIPTS).openCursor();
      tCursor.onsuccess = () => {
        const cur = tCursor.result;
        if (!cur) return;
        transcriptBytes += Number(cur.value?.byteLength) || 0;
        cur.continue();
      };

      const fCursor = tx.objectStore(STORE_FILES).openCursor();
      fCursor.onsuccess = () => {
        const cur = fCursor.result;
        if (!cur) return;
        fileCount += 1;
        fileBytes += Number(cur.value?.size ?? cur.value?.blob?.size) || 0;
        cur.continue();
      };

      tx.oncomplete = () => {
        resolve({
          chatCount,
          fileCount,
          transcriptBytes,
          fileBytes,
          totalBytes: transcriptBytes + fileBytes,
        });
      };
      tx.onerror = () => reject(normalizeIdbError(tx.error, "Could not compute local storage usage."));
      tx.onabort = () => reject(normalizeIdbError(tx.error, "Could not compute local storage usage."));
    });
  } finally {
    db.close();
  }
}

/**
 * Atomically clear all saved chats, transcripts, and linked files from this browser profile.
 */
export async function clearAllLocalData() {
  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_CHATS, STORE_TRANSCRIPTS, STORE_FILES], "readwrite");
      tx.objectStore(STORE_CHATS).clear();
      tx.objectStore(STORE_TRANSCRIPTS).clear();
      tx.objectStore(STORE_FILES).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(normalizeIdbError(tx.error, "Could not clear local browser data."));
      tx.onabort = () => reject(normalizeIdbError(tx.error, "Could not clear local browser data."));
    });
  } finally {
    db.close();
  }
}

