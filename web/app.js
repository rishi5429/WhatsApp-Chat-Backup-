/**
 * Chat Archive Reader — offline-only browser UI controller.
 * Zero runtime dependencies, zero innerHTML/eval, zero external requests.
 * Persistence to IndexedDB occurs only when the user explicitly clicks Save
 * on a dedicated or loopback origin.
 */

import { buildDemoBundle } from "./demo.js";
import { checkSingleFileMatch, getSafeBasename, planBatchMatches } from "./matcher.js";
import { formatBytes, inspectMediaFile } from "./media.js";
import { sanitizeDisplayFilename } from "./parser.js";
import {
  clearAllLocalData,
  deleteSavedChat,
  getOriginPersistencePolicy,
  getSavedStorageUsage,
  listSavedChats,
  loadSavedChat,
  saveChatAtomic,
} from "./storage.js";
import { ZIP_LIMITS } from "./zip.js";

const WINDOW_SIZE = 200;
const WINDOW_STEP = 120;
const JUMP_CONTEXT = 60;
const MAX_HIGHLIGHT_MATCHES = 80;
const MAX_REVIEW_CANDIDATE_EXTRACT_BYTES = 50 * 1024 * 1024;
const URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/g;
const STATUS_LABELS = {
  awaiting: "Awaiting file",
  omitted: "Media omitted",
  review: "Needs review",
  linked: "Linked",
  unavailable: "File unavailable",
};

const originPolicy = getOriginPersistencePolicy();

const state = {
  savedChats: [],
  activeChat: null,
  chatToken: 0,
  searchSeq: 0,
  searchQuery: "",
  searchResults: [],
  searchTotal: 0,
  searchTruncated: false,
  searchTimer: null,
  pendingSingleRefId: null,
  pendingReplaceExisting: false,
  activePreviewUrls: new Set(),
  modalState: null,
};

// DOM references
const el = {
  sidebar: document.getElementById("sidebar"),
  sidebarBackdrop: document.getElementById("sidebar-backdrop"),
  btnToggleSidebar: document.getElementById("btn-toggle-sidebar"),
  btnCloseSidebar: document.getElementById("btn-close-sidebar"),
  btnImport: document.getElementById("btn-import"),
  btnRestoreBackup: document.getElementById("btn-restore-backup"),
  btnSidebarDemo: document.getElementById("btn-sidebar-demo"),
  btnWelcomeImport: document.getElementById("btn-welcome-import"),
  btnWelcomeRestore: document.getElementById("btn-welcome-restore"),
  btnTryDemo: document.getElementById("btn-try-demo"),
  importFileInput: document.getElementById("import-file-input"),
  restoreFileInput: document.getElementById("restore-file-input"),
  dropZone: document.getElementById("drop-zone"),
  savedCount: document.getElementById("saved-count"),
  originPolicyNote: document.getElementById("origin-policy-note"),
  savedChatsList: document.getElementById("saved-chats-list"),
  savedEmpty: document.getElementById("saved-empty"),
  storageEstimate: document.getElementById("storage-estimate"),
  btnClearAllData: document.getElementById("btn-clear-all-data"),
  offlineStatus: document.getElementById("offline-status"),

  chatTitle: document.getElementById("chat-title"),
  chatMeta: document.getElementById("chat-meta"),
  chatActions: document.getElementById("chat-actions"),
  meSelect: document.getElementById("me-select"),
  btnToggleSearch: document.getElementById("btn-toggle-search"),
  btnAddFiles: document.getElementById("btn-add-files"),
  batchFileInput: document.getElementById("batch-file-input"),
  singleFileInput: document.getElementById("single-file-input"),
  btnToggleAttachments: document.getElementById("btn-toggle-attachments"),
  attachmentsBadge: document.getElementById("attachments-badge"),
  btnInfo: document.getElementById("btn-info"),
  btnDownloadBackup: document.getElementById("btn-download-backup"),
  btnSaveChat: document.getElementById("btn-save-chat"),

  statusBanner: document.getElementById("status-banner"),
  statusText: document.getElementById("status-text"),
  btnDismissStatus: document.getElementById("btn-dismiss-status"),

  searchPanel: document.getElementById("search-panel"),
  searchInput: document.getElementById("search-input"),
  filterSender: document.getElementById("filter-sender"),
  filterDateFrom: document.getElementById("filter-date-from"),
  filterDateTo: document.getElementById("filter-date-to"),
  filterAttachment: document.getElementById("filter-attachment"),
  btnClearSearch: document.getElementById("btn-clear-search"),
  searchResultsWrap: document.getElementById("search-results-wrap"),
  searchSummary: document.getElementById("search-summary"),
  searchResults: document.getElementById("search-results"),

  welcomeView: document.getElementById("welcome-view"),
  readerView: document.getElementById("reader-view"),
  jumpDateInput: document.getElementById("jump-date-input"),
  btnJumpDate: document.getElementById("btn-jump-date"),
  windowStatus: document.getElementById("window-status"),
  btnReturnLatest: document.getElementById("btn-return-latest"),
  timeline: document.getElementById("timeline"),
  btnLoadEarlier: document.getElementById("btn-load-earlier"),
  timelineContent: document.getElementById("timeline-content"),
  btnLoadNewer: document.getElementById("btn-load-newer"),

  attachmentsPanel: document.getElementById("attachments-panel"),
  btnCloseAttachments: document.getElementById("btn-close-attachments"),
  btnPanelAddFiles: document.getElementById("btn-panel-add-files"),
  attachmentsList: document.getElementById("attachments-list"),
  attachmentsEmpty: document.getElementById("attachments-empty"),

  modalRoot: document.getElementById("modal-root"),
  modalBackdrop: document.getElementById("modal-backdrop"),
  modalDialog: document.getElementById("modal-dialog"),
  modalTitle: document.getElementById("modal-title"),
  modalCloseBtn: document.getElementById("modal-close-btn"),
  modalBody: document.getElementById("modal-body"),
  modalFooter: document.getElementById("modal-footer"),
};

// Web Worker client (relative URL works both at / and under GitHub Pages repo paths)
class WorkerClient {
  constructor() {
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  _ensureWorker() {
    if (this.worker) return;
    const workerUrl = new URL("./worker.js", import.meta.url);
    this.worker = new Worker(workerUrl, { type: "module" });
    this.worker.onmessage = (event) => {
      const { requestId, ok, result, error } = event.data || {};
      const entry = this.pending.get(requestId);
      if (!entry) return;
      this.pending.delete(requestId);
      if (ok) entry.resolve(result);
      else entry.reject(error || { code: "WORKER_ERROR", message: "Processing failed." });
    };
    this.worker.onerror = () => {
      const err = {
        code: "WORKER_CRASH",
        message: "The background worker encountered an error. Your current chat remains open.",
      };
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
    };
  }

  call(payload, transfer = []) {
    this._ensureWorker();
    const requestId = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.worker.postMessage({ ...payload, requestId }, transfer);
    });
  }
}

const workerClient = new WorkerClient();

// Utility helpers
function makeEl(tag, options = {}, ...children) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined && options.text !== null) node.textContent = String(options.text);
  if (options.type) node.type = options.type;
  if (options.id) node.id = options.id;
  if (options.attrs) {
    for (const [k, v] of Object.entries(options.attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  if (options.on) {
    for (const [evt, fn] of Object.entries(options.on)) {
      node.addEventListener(evt, fn);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function generateId(prefix) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function showStatus(message, tone = "info") {
  el.statusText.textContent = String(message);
  el.statusBanner.classList.remove("is-error", "is-warn");
  if (tone === "error") {
    el.statusBanner.classList.add("is-error");
    el.statusBanner.setAttribute("role", "alert");
  } else if (tone === "warn") {
    el.statusBanner.classList.add("is-warn");
    el.statusBanner.setAttribute("role", "status");
  } else {
    el.statusBanner.setAttribute("role", "status");
  }
  el.statusBanner.hidden = false;
}

function hideStatus() {
  el.statusBanner.hidden = true;
}

function revokeAllObjectUrls() {
  for (const url of state.activePreviewUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already revoked URLs.
    }
  }
  state.activePreviewUrls.clear();
}

function createTrackedObjectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.activePreviewUrls.add(url);
  return url;
}

function revokeTrackedObjectUrl(url) {
  if (!url) return;
  state.activePreviewUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore errors.
  }
}

function senderToneClass(senderName, senderList) {
  if (!senderName) return "sender-tone-0";
  let hash = 0;
  for (let i = 0; i < senderName.length; i += 1) {
    hash = (hash * 31 + senderName.charCodeAt(i)) >>> 0;
  }
  const idx = senderList?.length ? hash % 6 : 0;
  return `sender-tone-${idx}`;
}

function getEffectiveAttachmentStatus(chat, ref) {
  const st = chat.attachmentStates[ref.id];
  if (st?.status) return st.status;
  return ref.kind === "omitted" ? "omitted" : "awaiting";
}

function buildStatusSummaryForWorker(chat) {
  const statusByRefId = {};
  const linkedNamesByRefId = {};
  for (const ref of chat.attachments) {
    const status = getEffectiveAttachmentStatus(chat, ref);
    statusByRefId[ref.id] = status;
    const st = chat.attachmentStates[ref.id];
    if (status === "linked" && st?.linkedFileName) {
      linkedNamesByRefId[ref.id] = st.linkedFileName;
    }
  }
  return { statusByRefId, linkedNamesByRefId };
}

function getFormatLabel(format) {
  if (format === "android") return "Android export";
  if (format === "iphone") return "iPhone export";
  if (format === "mixed") return "Mixed headers";
  return "Unknown format";
}

function setSidebarOpen(open) {
  el.sidebar.classList.toggle("is-open", open);
  el.sidebarBackdrop.hidden = !open;
  el.btnToggleSidebar.setAttribute("aria-expanded", String(open));
}

function setSearchOpen(open) {
  el.searchPanel.hidden = !open;
  el.btnToggleSearch.setAttribute("aria-expanded", String(open));
  if (open) {
    el.searchInput.focus();
  }
}

function setAttachmentsOpen(open) {
  el.attachmentsPanel.hidden = !open;
  el.btnToggleAttachments.setAttribute("aria-expanded", String(open));
}

// Accessible modal management with focus trap, Escape-to-close, and cleanup callbacks
function getFocusableElements(container) {
  return Array.from(
    container.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node.offsetParent !== null || node === container);
}

function openModal({ title, bodyNodes = [], footerButtons = [], onClose = null, initialFocus = null }) {
  if (state.modalState) {
    closeModal({ runOnClose: false });
  }
  const returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  el.modalTitle.textContent = title;
  clearNode(el.modalBody);
  clearNode(el.modalFooter);
  for (const node of bodyNodes) {
    if (node) el.modalBody.append(node);
  }
  for (const btn of footerButtons) {
    if (btn) el.modalFooter.append(btn);
  }
  el.modalRoot.hidden = false;
  state.modalState = { returnFocusEl, onClose };

  const target = initialFocus || getFocusableElements(el.modalDialog)[0] || el.modalDialog;
  requestAnimationFrame(() => {
    try {
      target.focus();
    } catch {
      el.modalDialog.focus();
    }
  });
}

function closeModal({ runOnClose = true } = {}) {
  if (!state.modalState) return;
  const { returnFocusEl, onClose } = state.modalState;
  state.modalState = null;
  el.modalRoot.hidden = true;
  clearNode(el.modalBody);
  clearNode(el.modalFooter);
  if (runOnClose && typeof onClose === "function") {
    onClose();
  }
  if (returnFocusEl && document.contains(returnFocusEl)) {
    try {
      returnFocusEl.focus();
    } catch {
      // Ignore focus restoration errors.
    }
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (state.modalState) {
      event.preventDefault();
      closeModal({ runOnClose: true });
      return;
    }
    if (el.sidebar.classList.contains("is-open")) {
      setSidebarOpen(false);
    } else if (!el.attachmentsPanel.hidden && window.innerWidth <= 980) {
      setAttachmentsOpen(false);
    }
    return;
  }

  if (event.key === "Tab" && state.modalState) {
    const focusables = getFocusableElements(el.modalDialog);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && (document.activeElement === first || !el.modalDialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});

el.modalCloseBtn.addEventListener("click", () => closeModal({ runOnClose: true }));
el.modalBackdrop.addEventListener("click", () => closeModal({ runOnClose: true }));

// Safe inline text renderer (URL detection + search term highlighting; ZERO innerHTML)
function appendHighlightedText(parent, text, queryLower, counter) {
  if (!queryLower || counter.count >= MAX_HIGHLIGHT_MATCHES) {
    parent.append(document.createTextNode(text));
    return;
  }
  const lower = text.toLowerCase();
  let cursor = 0;
  while (cursor < text.length && counter.count < MAX_HIGHLIGHT_MATCHES) {
    const idx = lower.indexOf(queryLower, cursor);
    if (idx < 0) break;
    if (idx > cursor) {
      parent.append(document.createTextNode(text.slice(cursor, idx)));
    }
    const mark = makeEl("mark", { text: text.slice(idx, idx + queryLower.length) });
    parent.append(mark);
    counter.count += 1;
    cursor = idx + queryLower.length;
  }
  if (cursor < text.length) {
    parent.append(document.createTextNode(text.slice(cursor)));
  }
}

async function copyTextToClipboard(text, feedbackBtn = null) {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    const temp = makeEl("textarea", { attrs: { readonly: "readonly", "aria-hidden": "true" } });
    temp.value = text;
    document.body.append(temp);
    temp.select();
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    temp.remove();
  }

  if (copied) {
    if (feedbackBtn) {
      const orig = feedbackBtn.textContent;
      feedbackBtn.textContent = "Copied";
      setTimeout(() => {
        if (document.contains(feedbackBtn)) {
          feedbackBtn.textContent = orig;
        }
      }, 1800);
    }
    showStatus("Copied URL to clipboard.");
  } else {
    showStatus("Copy failed — select the URL text directly and press Ctrl+C / Cmd+C.", "warn");
  }
}

function renderMessageBodyNodes(text, queryLower) {
  const frag = document.createDocumentFragment();
  if (!text) return frag;
  const counter = { count: 0 };
  URL_RE.lastIndex = 0;
  let lastIndex = 0;
  let match;
  while ((match = URL_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendHighlightedText(frag, text.slice(lastIndex, match.index), queryLower, counter);
    }
    let rawUrl = match[0];
    let trailing = "";
    while (rawUrl.length > 0 && /[.,;:!?)]$/.test(rawUrl)) {
      trailing = rawUrl.slice(-1) + trailing;
      rawUrl = rawUrl.slice(0, -1);
    }
    let safeUrlText = null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        safeUrlText = parsed.href;
      }
    } catch {
      safeUrlText = null;
    }

    if (safeUrlText) {
      const urlTextEl = makeEl("span", { className: "msg-url-text" });
      appendHighlightedText(urlTextEl, rawUrl, queryLower, counter);
      const copyBtn = makeEl("button", {
        type: "button",
        className: "btn-url-copy",
        text: "Copy",
        attrs: { "aria-label": `Copy URL ${rawUrl}` },
        on: {
          click: () => copyTextToClipboard(safeUrlText, copyBtn),
        },
      });
      frag.append(makeEl("span", { className: "msg-url-group" }, urlTextEl, copyBtn));
    } else {
      appendHighlightedText(frag, rawUrl, queryLower, counter);
    }
    if (trailing) {
      appendHighlightedText(frag, trailing, queryLower, counter);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    appendHighlightedText(frag, text.slice(lastIndex), queryLower, counter);
  }
  return frag;
}

// Storage listing, origin isolation notice, usage estimate, and clear-all action
async function refreshSavedChatsList() {
  if (!originPolicy.persistentAllowed) {
    el.originPolicyNote.textContent = `Session-only mode (${originPolicy.label}): ${originPolicy.detail}`;
    el.originPolicyNote.hidden = false;
  } else {
    el.originPolicyNote.hidden = true;
  }

  let savedList;
  try {
    savedList = await listSavedChats();
  } catch (err) {
    showStatus(err.message || "Could not read saved chats from browser storage.", "error");
    return;
  }

  const [savedStats, quotaEst] = await Promise.all([
    getSavedStorageUsage().catch(() => null),
    navigator.storage && typeof navigator.storage.estimate === "function"
      ? navigator.storage.estimate().catch(() => null)
      : Promise.resolve(null),
  ]);

  state.savedChats = savedList;
  clearNode(el.savedChatsList);
  el.savedCount.textContent = String(state.savedChats.length);
  el.savedEmpty.hidden = state.savedChats.length > 0 || !originPolicy.persistentAllowed;

  for (const chat of state.savedChats) {
    const isActive = state.activeChat?.id === chat.id;
    const spanText = chat.dateSpan ? `${chat.dateSpan.start} to ${chat.dateSpan.end}` : "No dates";
    const metaText = `${chat.messageCount} messages • ${spanText}`;
    const li = makeEl(
      "li",
      { className: `saved-item${isActive ? " is-active" : ""}` },
      makeEl("p", { className: "saved-item-title", text: chat.title }),
      makeEl("p", { className: "saved-item-meta", text: metaText }),
      makeEl(
        "div",
        { className: "saved-item-actions" },
        makeEl("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          text: "Open",
          attrs: { "aria-label": `Open saved chat ${chat.title}` },
          on: {
            click: () => openSavedChatById(chat.id),
          },
        }),
        makeEl("button", {
          type: "button",
          className: "btn btn-danger-outline btn-sm",
          text: "Delete",
          attrs: { "aria-label": `Delete saved chat ${chat.title}` },
          on: {
            click: () => confirmDeleteSavedChat(chat),
          },
        })
      )
    );
    el.savedChatsList.append(li);
  }

  let quotaText = "";
  if (quotaEst && typeof quotaEst.usage === "number" && typeof quotaEst.quota === "number" && quotaEst.quota > 0) {
    quotaText = ` • Browser quota: ${formatBytes(quotaEst.usage)} of ~${formatBytes(quotaEst.quota)}`;
  }

  if (savedStats && (originPolicy.persistentAllowed || savedStats.totalBytes > 0 || savedStats.chatCount > 0)) {
    el.storageEstimate.textContent = `Local data: ${formatBytes(savedStats.totalBytes)} (${savedStats.chatCount} chat${savedStats.chatCount === 1 ? "" : "s"}, ${savedStats.fileCount} file${savedStats.fileCount === 1 ? "" : "s"})${quotaText}`;
    el.storageEstimate.hidden = false;
  } else if (quotaText) {
    el.storageEstimate.textContent = quotaText.replace(/^ • /, "");
    el.storageEstimate.hidden = false;
  } else {
    el.storageEstimate.hidden = true;
  }

  const hasAnyLocalData =
    state.savedChats.length > 0 || Boolean(savedStats && (savedStats.chatCount > 0 || savedStats.totalBytes > 0));
  el.btnClearAllData.hidden = !hasAnyLocalData;
}

el.btnClearAllData.addEventListener("click", confirmClearAllLocalData);

function confirmClearAllLocalData() {
  const clearBtn = makeEl("button", {
    type: "button",
    className: "btn btn-danger",
    text: "Clear all local data",
    on: {
      click: async () => {
        clearBtn.disabled = true;
        try {
          await clearAllLocalData();
        } catch (err) {
          closeModal({ runOnClose: false });
          showStatus(err?.message || "Could not clear local browser data.", "error");
          return;
        }
        if (state.activeChat) {
          state.activeChat.isSaved = false;
          state.activeChat.dirty = false;
          state.activeChat.savedAt = null;
          state.activeChat.updatedAt = null;
          renderActiveChatChrome();
        }
        await refreshSavedChatsList();
        closeModal({ runOnClose: false });
        showStatus("Cleared all saved chats and local attachments from this browser profile.");
      },
    },
  });

  openModal({
    title: "Clear all local data?",
    bodyNodes: [
      makeEl("div", {
        className: "callout callout-danger",
        text: "This permanently deletes every saved chat, transcript, and linked media stored in this browser profile. Any .chatarchive.zip backups you downloaded on disk remain untouched.",
      }),
    ],
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Cancel", on: { click: () => closeModal() } }),
      clearBtn,
    ],
    initialFocus: clearBtn,
  });
}

// Import & Restore triggers
function triggerImportPicker() {
  el.importFileInput.value = "";
  el.importFileInput.click();
}

function triggerRestorePicker() {
  el.restoreFileInput.value = "";
  el.restoreFileInput.click();
}

el.btnImport.addEventListener("click", triggerImportPicker);
el.btnWelcomeImport.addEventListener("click", triggerImportPicker);
el.btnRestoreBackup.addEventListener("click", triggerRestorePicker);
el.btnWelcomeRestore.addEventListener("click", triggerRestorePicker);
el.btnTryDemo.addEventListener("click", openDemoChat);
el.btnSidebarDemo.addEventListener("click", openDemoChat);

el.importFileInput.addEventListener("change", () => {
  const file = el.importFileInput.files?.[0];
  el.importFileInput.value = "";
  if (file) {
    handleImportFile(file);
  }
});

el.restoreFileInput.addEventListener("change", () => {
  const file = el.restoreFileInput.files?.[0];
  el.restoreFileInput.value = "";
  if (file) {
    handleRestoreBackupFile(file);
  }
});

// Drag and drop for .txt, .zip, and .chatarchive.zip
function wireDropZone(zone) {
  zone.addEventListener("click", triggerImportPicker);
  zone.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      triggerImportPicker();
    }
  });
  zone.addEventListener("dragover", (ev) => {
    ev.preventDefault();
    zone.classList.add("is-dragover");
  });
  zone.addEventListener("dragleave", () => {
    zone.classList.remove("is-dragover");
  });
  zone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    zone.classList.remove("is-dragover");
    const files = Array.from(ev.dataTransfer?.files || []);
    if (files.length === 0) return;
    if (files.length > 1) {
      showStatus("Drop one .txt, .zip, or .chatarchive.zip file at a time. Opening the first selected file.", "warn");
    }
    handleImportFile(files[0]);
  });
}

wireDropZone(el.dropZone);

function makeLocalNamedFile(bytes, name, mimeType) {
  const safeName = sanitizeDisplayFilename(name) || "attachment";
  const safeType = mimeType || "application/octet-stream";
  try {
    return new File([bytes], safeName, { type: safeType });
  } catch {
    const blob = new Blob([bytes], { type: safeType });
    blob.name = safeName;
    return blob;
  }
}

async function handleImportFile(file) {
  if (!file) return;
  const lowerName = (file.name || "").toLowerCase();
  if (lowerName.endsWith(".chatarchive.zip")) {
    await handleRestoreBackupFile(file);
    return;
  }
  if (lowerName.endsWith(".zip")) {
    await handleImportZipFile(file);
    return;
  }

  if (file.size > ZIP_LIMITS.maxTranscriptBytes) {
    showStatus(
      `Transcript exceeds the ${Math.round(ZIP_LIMITS.maxTranscriptBytes / (1024 * 1024))} MB limit. Your current chat stays open.`,
      "error"
    );
    return;
  }

  let parsed;
  try {
    parsed = await workerClient.call({
      type: "decode_and_parse",
      file,
      filename: sanitizeDisplayFilename(file.name),
      dateOrder: null,
      activate: false, // Do not clobber active chat's search index until user commits.
    });
  } catch (err) {
    showStatus(err?.message || "Import failed. Your current chat remains open.", "error");
    return;
  }

  showImportPreviewModal(parsed, sanitizeDisplayFilename(file.name), null);
}

async function handleImportZipFile(file) {
  if (file.size > ZIP_LIMITS.maxArchiveBytes) {
    showStatus(
      `ZIP archive exceeds the ${Math.round(ZIP_LIMITS.maxArchiveBytes / (1024 * 1024))} MB safety limit. Your current chat stays open.`,
      "error"
    );
    return;
  }

  showStatus("Inspecting ZIP archive in background worker...");
  let result;
  try {
    result = await workerClient.call({
      type: "inspect_zip",
      file,
      filename: sanitizeDisplayFilename(file.name),
    });
  } catch (err) {
    showStatus(err?.message || "ZIP import failed. Your current chat remains open.", "error");
    return;
  }

  hideStatus();
  if (result.mode === "backup_preview") {
    showBackupRestorePreviewModal(result);
    return;
  }
  if (result.mode === "choose_transcript") {
    showZipTranscriptChooserModal(result);
    return;
  }
  if (result.mode === "preview") {
    showImportPreviewModal(result.parsed, result.originalFilename, result);
  }
}

function discardPendingImportQuietly(importId) {
  if (!importId) return;
  workerClient.call({ type: "discard_pending_import", importId }).catch(() => {});
}

function showZipTranscriptChooserModal(sessionResult) {
  let selectedKey = sessionResult.candidates[0]?.entryKey || "";
  const group = makeEl("div", { className: "radio-group" });

  for (const cand of sessionResult.candidates) {
    const spanText = cand.dateSpan ? `${cand.dateSpan.start} → ${cand.dateSpan.end}` : "No dates";
    const radio = makeEl("input", {
      type: "radio",
      attrs: { name: "zip-transcript-choice", value: cand.entryKey },
      on: {
        change: () => {
          selectedKey = cand.entryKey;
          continueBtn.disabled = !selectedKey;
        },
      },
    });
    if (cand.entryKey === selectedKey) radio.checked = true;
    group.append(
      makeEl(
        "label",
        { className: "radio-option" },
        radio,
        makeEl(
          "span",
          {},
          makeEl("strong", { text: cand.cleanPath }),
          makeEl("div", {
            className: "muted-note",
            text: `${cand.messageCount} messages • ${cand.senderCount} participants • ${spanText} • ${formatBytes(cand.byteLength)}`,
          })
        )
      )
    );
  }

  const continueBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Preview selected transcript",
    on: {
      click: async () => {
        if (!selectedKey) return;
        continueBtn.disabled = true;
        try {
          const preview = await workerClient.call({
            type: "select_zip_transcript",
            importId: sessionResult.importId,
            entryKey: selectedKey,
          });
          closeModal({ runOnClose: false });
          showImportPreviewModal(preview.parsed, preview.originalFilename, preview);
        } catch (err) {
          closeModal({ runOnClose: false });
          discardPendingImportQuietly(sessionResult.importId);
          showStatus(err?.message || "Could not open the selected transcript.", "error");
        }
      },
    },
  });

  openModal({
    title: "Multiple transcripts found in ZIP",
    bodyNodes: [
      makeEl("p", {
        text: `This ZIP archive contains ${sessionResult.candidates.length} possible WhatsApp transcripts (${sessionResult.zipSummary.entryCount} total entries). Choose which transcript to import:`,
      }),
      group,
    ],
    footerButtons: [
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost",
        text: "Cancel",
        on: { click: () => closeModal() },
      }),
      continueBtn,
    ],
    onClose: () => discardPendingImportQuietly(sessionResult.importId),
    initialFocus: continueBtn,
  });
}

function showImportPreviewModal(initialParsed, originalFilename, zipContext = null) {
  let previewData = initialParsed;
  let matchPlan = zipContext?.matchPlan || null;
  let chosenOrder = initialParsed.needsDateConfirmation ? null : initialParsed.dateOrder;

  // User selections scoped strictly to this preview modal (canceling mutates nothing)
  const selectedExactMap = new Map();
  const selectedNormalizedMap = new Map();
  const selectedReviewMap = new Map();

  function syncSelectionMapsFromPlan() {
    selectedExactMap.clear();
    selectedNormalizedMap.clear();
    selectedReviewMap.clear();
    if (!matchPlan) return;
    for (const item of matchPlan.exactMatches) {
      selectedExactMap.set(item.refId, item);
    }
    for (const group of matchPlan.reviewGroups) {
      for (const ref of group.refs) {
        selectedReviewMap.set(ref.id, "__PENDING__");
      }
    }
  }
  syncSelectionMapsFromPlan();

  const titleInput = makeEl("input", {
    type: "text",
    id: "import-title-input",
    attrs: { maxlength: "120", autocomplete: "off" },
  });
  titleInput.value = initialParsed.title;

  const contentWrap = makeEl("div", { className: "modal-preview-dynamic" });
  const openBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Open chat",
  });

  function renderPreviewContent() {
    clearNode(contentWrap);
    openBtn.disabled = previewData.needsDateConfirmation && !chosenOrder;

    const spanLabel = previewData.dateSpan
      ? `${previewData.dateSpan.start} → ${previewData.dateSpan.end}`
      : "—";

    const kvGrid = makeEl(
      "div",
      { className: "kv-grid" },
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Format" }), makeEl("div", { className: "kv-val", text: getFormatLabel(previewData.format) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Messages" }), makeEl("div", { className: "kv-val", text: String(previewData.messageCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Participants" }), makeEl("div", { className: "kv-val", text: String(previewData.senderCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Attachments" }), makeEl("div", { className: "kv-val", text: `${previewData.namedAttachmentCount} named / ${previewData.omittedAttachmentCount} omitted` })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Warnings" }), makeEl("div", { className: "kv-val", text: String(previewData.warningCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Date range" }), makeEl("div", { className: "kv-val", text: spanLabel }))
    );
    contentWrap.append(kvGrid);

    if (previewData.senders?.length > 0) {
      const chips = makeEl("div", { className: "participant-chips" });
      for (const s of previewData.senders.slice(0, 12)) {
        chips.append(makeEl("span", { className: "participant-chip", text: `${s.name} (${s.count})` }));
      }
      if (previewData.senders.length > 12) {
        chips.append(makeEl("span", { className: "participant-chip", text: `+${previewData.senders.length - 12} more` }));
      }
      contentWrap.append(makeEl("h3", { className: "section-title", text: "Participants" }), chips);
    }

    if (previewData.dateAmbiguous) {
      const dateBox = makeEl("div", {
        className: "callout callout-warn",
      });
      dateBox.append(
        makeEl("p", {
          text: chosenOrder
            ? `Date order selected: ${chosenOrder === "DMY" ? "Day-first (DD/MM/YYYY)" : "Month-first (MM/DD/YYYY)"}. Preview updated below.`
            : "This export has ambiguous dates where day-first and month-first both produce valid dates. Choose the correct order before opening:",
        })
      );

      const radioGroup = makeEl("div", { className: "radio-group" });
      for (const opt of [
        { code: "DMY", label: "Day-first (DD/MM/YYYY)", sampleKey: "dmyIso" },
        { code: "MDY", label: "Month-first (MM/DD/YYYY)", sampleKey: "mdyIso" },
      ]) {
        const sampleText = previewData.dateSamples
          .slice(0, 2)
          .map((s) => `${s.rawDate} → ${s[opt.sampleKey]}`)
          .join("  •  ");
        const radio = makeEl("input", {
          type: "radio",
          attrs: { name: "import-date-order", value: opt.code },
          on: {
            change: async () => {
              chosenOrder = opt.code;
              openBtn.disabled = true;
              try {
                if (zipContext) {
                  const updated = await workerClient.call({
                    type: "reparse_zip_transcript",
                    importId: zipContext.importId,
                    entryKey: zipContext.entryKey,
                    dateOrder: opt.code,
                  });
                  previewData = updated.parsed;
                  matchPlan = updated.matchPlan;
                  syncSelectionMapsFromPlan();
                } else {
                  const updated = await workerClient.call({
                    type: "reparse",
                    text: initialParsed.transcriptText,
                    dateOrder: opt.code,
                    filename: originalFilename,
                    activate: false,
                  });
                  previewData = {
                    ...updated,
                    transcriptText: initialParsed.transcriptText,
                    byteLength: initialParsed.byteLength,
                  };
                }
                renderPreviewContent();
              } catch (err) {
                showStatus(err?.message || "Could not re-parse with selected date order.", "error");
              }
            },
          },
        });
        if (chosenOrder === opt.code) radio.checked = true;
        radioGroup.append(
          makeEl(
            "label",
            { className: "radio-option" },
            radio,
            makeEl(
              "span",
              {},
              makeEl("strong", { text: opt.label }),
              makeEl("div", { className: "muted-note", text: sampleText })
            )
          )
        );
      }
      dateBox.append(radioGroup);
      contentWrap.append(dateBox);
    } else {
      contentWrap.append(
        makeEl("p", {
          className: "muted-note",
          text: `Detected date order: ${previewData.dateOrder === "DMY" ? "Day-first (DD/MM/YYYY)" : "Month-first (MM/DD/YYYY)"}. Timestamps remain local clock times.`,
        })
      );
    }

    if (matchPlan) {
      const reviewTotal = matchPlan.reviewGroups.reduce((sum, g) => sum + g.refs.length, 0) + matchPlan.normalizedProposals.length;
      const missingTotal = matchPlan.missingRefs.length + matchPlan.omittedRefs.length;

      const attGrid = makeEl(
        "div",
        { className: "kv-grid" },
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Matched (unique)" }), makeEl("div", { className: "kv-val", text: String(matchPlan.exactMatches.length) })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Missing / omitted" }), makeEl("div", { className: "kv-val", text: `${matchPlan.missingRefs.length} missing / ${matchPlan.omittedRefs.length} omitted` })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Needs review" }), makeEl("div", { className: "kv-val", text: String(reviewTotal) })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Extra ZIP files" }), makeEl("div", { className: "kv-val", text: String(matchPlan.unmatchedFiles.length) }))
      );
      contentWrap.append(makeEl("h3", { className: "section-title", text: "ZIP attachment matching" }), attGrid);

      if (matchPlan.exactMatches.length > 0) {
        const list = makeEl("ul", { className: "batch-list" });
        for (const m of matchPlan.exactMatches) {
          const cb = makeEl("input", {
            type: "checkbox",
            on: {
              change: () => {
                if (cb.checked) selectedExactMap.set(m.refId, m);
                else selectedExactMap.delete(m.refId);
              },
            },
          });
          cb.checked = selectedExactMap.has(m.refId);
          list.append(
            makeEl(
              "li",
              { className: "batch-item" },
              makeEl(
                "label",
                { className: "radio-option" },
                cb,
                makeEl("span", {
                  text: `${m.expectedFilename} ← ${m.relativePath} (${formatBytes(m.size)})`,
                })
              )
            )
          );
        }
        contentWrap.append(makeEl("h3", { className: "section-title", text: `Matched automatically (${matchPlan.exactMatches.length})` }), list);
      }

      if (matchPlan.normalizedProposals.length > 0) {
        const list = makeEl("ul", { className: "batch-list" });
        for (const m of matchPlan.normalizedProposals) {
          const cb = makeEl("input", {
            type: "checkbox",
            on: {
              change: () => {
                if (cb.checked) selectedNormalizedMap.set(m.refId, m);
                else selectedNormalizedMap.delete(m.refId);
              },
            },
          });
          cb.checked = selectedNormalizedMap.has(m.refId);
          list.append(
            makeEl(
              "li",
              { className: "batch-item" },
              makeEl(
                "label",
                { className: "radio-option" },
                cb,
                makeEl("span", {
                  text: `Link renamed/normalized "${m.name}" to "${m.expectedFilename}" (${formatBytes(m.size)})?`,
                })
              )
            )
          );
        }
        contentWrap.append(
          makeEl("h3", { className: "section-title", text: `Confirm close matches (${matchPlan.normalizedProposals.length})` }),
          makeEl("p", { className: "muted-note", text: "Close filename matches are never applied automatically—check any you want linked." }),
          list
        );
      }

      if (matchPlan.reviewGroups.length > 0) {
        contentWrap.append(
          makeEl("h3", { className: "section-title", text: "Needs review (duplicate or repeated filenames)" }),
          makeEl("p", { className: "muted-note", text: "Select a specific candidate now or leave pending to review inside the chat." })
        );
        for (const group of matchPlan.reviewGroups) {
          for (const ref of group.refs) {
            const box = makeEl("div", { className: "batch-review-group" });
            box.append(
              makeEl("strong", {
                text: `${ref.filename} (${ref.localDate} ${ref.localTime} — ${ref.sender})`,
              })
            );
            const select = makeEl("select", {
              className: "select-compact",
              attrs: { "aria-label": `Select candidate for ${ref.filename}` },
              on: {
                change: () => {
                  const val = select.value;
                  if (val === "__PENDING__") {
                    selectedReviewMap.set(ref.id, "__PENDING__");
                  } else {
                    const chosen = group.candidates.find((c) => c.entryKey === val);
                    selectedReviewMap.set(ref.id, chosen || "__PENDING__");
                  }
                },
              },
            });
            select.append(makeEl("option", { text: "Leave pending (Needs review)", attrs: { value: "__PENDING__" } }));
            group.candidates.forEach((cand) => {
              select.append(
                makeEl("option", {
                  text: `${cand.relativePath || cand.name} (${formatBytes(cand.size)})`,
                  attrs: { value: cand.entryKey },
                })
              );
            });
            box.append(select);
            contentWrap.append(box);
          }
        }
      }

      if (missingTotal > 0) {
        const missList = makeEl("ul", { className: "batch-list" });
        for (const r of matchPlan.missingRefs.slice(0, 15)) {
          missList.append(
            makeEl("li", {
              className: "batch-item",
              text: `Missing: ${r.filename} (${r.localDate} — ${r.sender})`,
            })
          );
        }
        if (matchPlan.missingRefs.length > 15) {
          missList.append(
            makeEl("li", {
              className: "muted-note",
              text: `Plus ${matchPlan.missingRefs.length - 15} more missing file(s).`,
            })
          );
        }
        for (const r of matchPlan.omittedRefs.slice(0, 10)) {
          missList.append(
            makeEl("li", {
              className: "batch-item",
              text: `Media omitted (${r.localDate} — ${r.sender})${r.hint ? `: ${r.hint}` : ""} — manual link only`,
            })
          );
        }
        contentWrap.append(makeEl("h3", { className: "section-title", text: `Missing & omitted (${missingTotal})` }), missList);
      }

      if (matchPlan.unmatchedFiles.length > 0) {
        const extraWrap = makeEl("details");
        extraWrap.append(
          makeEl("summary", {
            text: `${matchPlan.unmatchedFiles.length} unmatched extra file${matchPlan.unmatchedFiles.length === 1 ? "" : "s"} in ZIP (kept unlinked)`,
          })
        );
        const extraList = makeEl("ul", { className: "batch-list" });
        for (const f of matchPlan.unmatchedFiles.slice(0, 20)) {
          extraList.append(
            makeEl("li", {
              className: "batch-item",
              text: `${f.relativePath || f.name} (${formatBytes(f.size)})`,
            })
          );
        }
        extraWrap.append(extraList);
        contentWrap.append(extraWrap);
      }
    }

    if (previewData.warningCount > 0) {
      const warnWrap = makeEl("details");
      warnWrap.append(
        makeEl("summary", {
          text: `${previewData.warningCount} import warning${previewData.warningCount === 1 ? "" : "s"} (click to inspect)`,
        })
      );
      const warnList = makeEl("ul", { className: "warning-list" });
      for (const w of previewData.warnings.slice(0, 20)) {
        warnList.append(
          makeEl("li", {
            className: "warning-item",
            text: `Line ${w.line} [${w.code}]: ${w.excerpt}`,
          })
        );
      }
      if (previewData.warningCount > 20) {
        warnList.append(
          makeEl("li", {
            className: "muted-note",
            text: `Showing first 20 of ${previewData.warningCount} warnings.`,
          })
        );
      }
      warnWrap.append(warnList);
      contentWrap.append(warnWrap);
    }

    const sampleHeading = makeEl("h3", { className: "section-title", text: "Sample messages" });
    const sampleList = makeEl("ul", { className: "sample-list" });
    for (const msg of previewData.messages.slice(0, 4)) {
      const prefix = msg.kind === "system" ? "[System]" : msg.sender;
      const bodySummary = msg.body || (msg.attachmentIds.length ? "[Attachment marker]" : "");
      sampleList.append(
        makeEl("li", {
          className: "sample-item",
          text: `${msg.localDate} ${msg.localTime} — ${prefix}: ${bodySummary.slice(0, 120)}`,
        })
      );
    }
    contentWrap.append(sampleHeading, sampleList);
  }

  openBtn.addEventListener("click", async () => {
    if (previewData.needsDateConfirmation && !chosenOrder) return;
    openBtn.disabled = true;
    const customTitle = titleInput.value.trim() || previewData.title || "Imported chat";
    const chatId = generateId("chat");

    const filesById = new Map();
    const attachmentStates = {};
    const reviewCandidates = new Map();
    let linkedCount = 0;
    let reviewCount = 0;

    if (zipContext && matchPlan) {
      const keysToExtract = new Set();
      for (const item of selectedExactMap.values()) keysToExtract.add(item.entryKey);
      for (const item of selectedNormalizedMap.values()) keysToExtract.add(item.entryKey);

      let pendingCandBytes = 0;
      const pendingGroupsToExtract = [];
      for (const group of matchPlan.reviewGroups) {
        for (const ref of group.refs) {
          const choice = selectedReviewMap.get(ref.id);
          if (choice && choice !== "__PENDING__" && choice.entryKey) {
            keysToExtract.add(choice.entryKey);
          } else {
            pendingGroupsToExtract.push({ ref, group });
          }
        }
      }

      for (const { group } of pendingGroupsToExtract) {
        for (const cand of group.candidates) {
          if (pendingCandBytes + cand.size <= MAX_REVIEW_CANDIDATE_EXTRACT_BYTES) {
            keysToExtract.add(cand.entryKey);
            pendingCandBytes += cand.size;
          }
        }
      }

      let extractedMap = new Map();
      if (keysToExtract.size > 0) {
        try {
          const res = await workerClient.call({
            type: "commit_zip_import",
            importId: zipContext.importId,
            entryKeys: Array.from(keysToExtract),
          });
          extractedMap = new Map(res.extracted.map((item) => [item.entryKey, item]));
        } catch (err) {
          showStatus(err?.message || "Failed to extract files from ZIP. Your current chat stays open.", "error");
          closeModal({ runOnClose: false });
          return;
        }
      } else {
        discardPendingImportQuietly(zipContext.importId);
      }

      const fileRecordByEntryKey = new Map();
      const getOrCreateFileRec = (entryKey) => {
        if (fileRecordByEntryKey.has(entryKey)) return fileRecordByEntryKey.get(entryKey);
        const item = extractedMap.get(entryKey);
        if (!item) return null;
        const fileId = generateId("file");
        const fileObj = makeLocalNamedFile(item.bytes, item.name, item.inspection.safeMime);
        const rec = {
          id: fileId,
          chatId,
          name: item.name,
          size: item.size,
          safeMime: item.inspection.safeMime,
          downloadMime: item.inspection.downloadMime,
          previewKind: item.inspection.previewKind,
          unsafeActive: item.inspection.unsafeActive,
          spoofed: item.inspection.spoofed,
          label: item.inspection.label,
          blob: fileObj,
          createdAt: Date.now(),
        };
        filesById.set(fileId, rec);
        fileRecordByEntryKey.set(entryKey, rec);
        return rec;
      };

      const linkEntryToRef = (refId, entryKey) => {
        const rec = getOrCreateFileRec(entryKey);
        if (!rec) return;
        attachmentStates[refId] = {
          status: "linked",
          linkedFileId: rec.id,
          linkedFileName: rec.name,
          linkedFileSize: rec.size,
          safeMime: rec.safeMime,
          downloadMime: rec.downloadMime,
          previewKind: rec.previewKind,
          unsafeActive: rec.unsafeActive,
          spoofed: rec.spoofed,
          label: rec.label,
          updatedAt: Date.now(),
        };
        linkedCount += 1;
      };

      for (const [refId, item] of selectedExactMap.entries()) {
        linkEntryToRef(refId, item.entryKey);
      }
      for (const [refId, item] of selectedNormalizedMap.entries()) {
        linkEntryToRef(refId, item.entryKey);
      }
      for (const group of matchPlan.reviewGroups) {
        for (const ref of group.refs) {
          const choice = selectedReviewMap.get(ref.id);
          if (choice && choice !== "__PENDING__" && choice.entryKey) {
            linkEntryToRef(ref.id, choice.entryKey);
          } else {
            const cands = [];
            for (const cand of group.candidates) {
              const extracted = extractedMap.get(cand.entryKey);
              if (extracted) {
                cands.push({
                  key: cand.entryKey,
                  name: extracted.name,
                  size: extracted.size,
                  relativePath: cand.relativePath,
                  file: makeLocalNamedFile(extracted.bytes, extracted.name, extracted.inspection.safeMime),
                });
              }
            }
            if (cands.length > 0) {
              reviewCandidates.set(ref.id, cands);
            }
            attachmentStates[ref.id] = {
              status: "review",
              updatedAt: Date.now(),
            };
            reviewCount += 1;
          }
        }
      }
    }

    await activateChatSession({
      id: chatId,
      title: customTitle,
      originalFilename,
      parsed: previewData,
      meSender: "",
      attachmentStates,
      filesById,
      reviewCandidates,
      isSaved: false,
      dirty: false,
      savedAt: null,
      updatedAt: null,
    });
    setSidebarOpen(false);
    if (zipContext) {
      showStatus(
        `Opened "${customTitle}" from ZIP (${linkedCount} linked, ${reviewCount} awaiting review). Session-only until backed up or saved.`
      );
    } else {
      showStatus(
        originPolicy.persistentAllowed
          ? `Opened "${customTitle}" in session-only mode. Download backup (.chatarchive.zip) or select Save on this device to keep it.`
          : `Opened "${customTitle}" in session-only mode. Use Download backup (.chatarchive.zip) to save a portable copy.`
      );
    }
    closeModal({ runOnClose: false });
  });

  renderPreviewContent();

  openModal({
    title: zipContext ? "ZIP import preview" : "Import preview",
    bodyNodes: [
      makeEl(
        "label",
        { className: "field", attrs: { for: "import-title-input" } },
        makeEl("span", { className: "field-label", text: "Chat title" }),
        titleInput
      ),
      contentWrap,
      makeEl("p", {
        className: "muted-note",
        text: "Opening starts a session-only view. Canceling leaves any currently open chat untouched.",
      }),
    ],
    footerButtons: [
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost",
        text: "Cancel",
        on: { click: () => closeModal() },
      }),
      openBtn,
    ],
    onClose: zipContext ? () => discardPendingImportQuietly(zipContext.importId) : null,
    initialFocus: initialParsed.needsDateConfirmation ? el.modalDialog : openBtn,
  });
}

// Portable .chatarchive.zip Backup & Restore
async function handleRestoreBackupFile(file) {
  if (!file) return;
  if (file.size > ZIP_LIMITS.maxArchiveBytes) {
    showStatus(
      `Backup exceeds the ${Math.round(ZIP_LIMITS.maxArchiveBytes / (1024 * 1024))} MB safety limit. Your current chat stays open.`,
      "error"
    );
    return;
  }

  showStatus("Validating .chatarchive.zip backup in background worker...");
  let preview;
  try {
    preview = await workerClient.call({
      type: "inspect_backup",
      file,
      filename: sanitizeDisplayFilename(file.name),
    });
  } catch (err) {
    showStatus(err?.message || "Backup validation failed. Your current chat remains open.", "error");
    return;
  }

  hideStatus();
  showBackupRestorePreviewModal(preview);
}

function showBackupRestorePreviewModal(preview) {
  const s = preview.summary;
  const spanLabel = s.dateSpan ? `${s.dateSpan.start} → ${s.dateSpan.end}` : "—";

  const restoreBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Restore chat",
    on: {
      click: async () => {
        restoreBtn.disabled = true;
        let restoredData;
        try {
          restoredData = await workerClient.call({
            type: "commit_backup_restore",
            importId: preview.importId,
          });
        } catch (err) {
          closeModal({ runOnClose: false });
          showStatus(err?.message || "Failed to extract backup files. Your current chat stays open.", "error");
          return;
        }

        const chatId = generateId("chat");
        const filesById = new Map();
        const fileIdByBackupId = new Map();

        for (const f of restoredData.files) {
          const newFileId = generateId("file");
          const fileObj = makeLocalNamedFile(f.bytes, f.name, f.inspection.safeMime);
          filesById.set(newFileId, {
            id: newFileId,
            chatId,
            name: f.name,
            size: f.size,
            safeMime: f.inspection.safeMime,
            downloadMime: f.inspection.downloadMime,
            previewKind: f.inspection.previewKind,
            unsafeActive: f.inspection.unsafeActive,
            spoofed: f.inspection.spoofed,
            label: f.inspection.label,
            blob: fileObj,
            createdAt: Date.now(),
          });
          fileIdByBackupId.set(f.backupFileId, filesById.get(newFileId));
        }

        const attachmentStates = {};
        for (const att of preview.manifestAttachments || []) {
          const rec = fileIdByBackupId.get(att.fileId);
          if (rec) {
            attachmentStates[att.refId] = {
              status: "linked",
              linkedFileId: rec.id,
              linkedFileName: rec.name,
              linkedFileSize: rec.size,
              safeMime: rec.safeMime,
              downloadMime: rec.downloadMime,
              previewKind: rec.previewKind,
              unsafeActive: rec.unsafeActive,
              spoofed: rec.spoofed,
              label: rec.label,
              updatedAt: Date.now(),
            };
          } else {
            attachmentStates[att.refId] = {
              status: "unavailable",
              linkedFileName: att.linkedFileName || att.expectedFilename || "missing",
              updatedAt: Date.now(),
            };
          }
        }

        await activateChatSession({
          id: chatId,
          title: s.title,
          originalFilename: s.originalFilename,
          parsed: preview.parsed,
          meSender: s.meSender || "",
          attachmentStates,
          filesById,
          isSaved: false,
          dirty: false,
          savedAt: null,
          updatedAt: null,
        });
        setSidebarOpen(false);
        closeModal({ runOnClose: false });
        showStatus(
          `Restored "${s.title}" with ${filesById.size} linked file${filesById.size === 1 ? "" : "s"} in session-only mode.`
        );
      },
    },
  });

  const bodyNodes = [
    makeEl("div", {
      className: "callout",
      text: "Restoring a backup reopens this conversation, sender setting (Me), and linked attachments in Chat Archive Reader. Browser storage is untouched unless you choose Save on this device.",
    }),
    makeEl(
      "div",
      { className: "kv-grid" },
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Chat title" }), makeEl("div", { className: "kv-val", text: s.title })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Messages" }), makeEl("div", { className: "kv-val", text: String(s.messageCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Participants" }), makeEl("div", { className: "kv-val", text: String(s.senderCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Me setting" }), makeEl("div", { className: "kv-val", text: s.meSender || "Neutral layout" })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Date range" }), makeEl("div", { className: "kv-val", text: spanLabel })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Linked files" }), makeEl("div", { className: "kv-val", text: `${s.linkedRefsPresent} linked (${formatBytes(s.totalMediaBytes)})` }))
    ),
    makeEl("p", {
      className: "muted-note",
      text: `Backup format: Chat Archive Backup v1 (${s.encrypted ? "Encrypted" : "Unencrypted"})${s.exportedAt ? ` • Exported ${s.exportedAt.slice(0, 10)}` : ""}.`,
    }),
  ];

  if (s.linkedRefsMissing > 0) {
    bodyNodes.push(
      makeEl("div", {
        className: "callout callout-warn",
        text: `${s.linkedRefsMissing} attachment reference${s.linkedRefsMissing === 1 ? " is" : "s are"} missing from the backup archive and will appear as unavailable.`,
      })
    );
  }

  openModal({
    title: "Restore backup preview",
    bodyNodes,
    footerButtons: [
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost",
        text: "Cancel",
        on: { click: () => closeModal() },
      }),
      restoreBtn,
    ],
    onClose: () => discardPendingImportQuietly(preview.importId),
    initialFocus: restoreBtn,
  });
}

function openDownloadBackupModal(chat) {
  if (!chat) return;

  const linkedFiles = [];
  const seenFileIds = new Set();
  let linkedRefCount = 0;
  let unlinkedCount = 0;

  for (const ref of chat.attachments) {
    const st = chat.attachmentStates[ref.id];
    if (st?.status === "linked" && st.linkedFileId) {
      const rec = chat.filesById.get(st.linkedFileId);
      if (rec && rec.blob) {
        linkedRefCount += 1;
        if (!seenFileIds.has(rec.id)) {
          seenFileIds.add(rec.id);
          linkedFiles.push(rec);
        }
        continue;
      }
    }
    unlinkedCount += 1;
  }

  const totalMediaBytes = linkedFiles.reduce((sum, rec) => sum + (Number(rec.size) || 0), 0);

  const dlBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Download unencrypted .chatarchive.zip",
    on: {
      click: async () => {
        dlBtn.disabled = true;
        try {
          const res = await workerClient.call({
            type: "build_backup_zip",
            chatMeta: {
              title: chat.title,
              originalFilename: chat.originalFilename,
              format: chat.format,
              dateOrder: chat.dateOrder,
              meSender: chat.meSender || "",
              messageCount: chat.messageCount,
              senderCount: chat.senderCount,
              dateSpan: chat.dateSpan,
            },
            transcriptText: chat.transcriptText,
            attachments: chat.attachments,
            attachmentStates: chat.attachmentStates,
            files: linkedFiles.map((rec) => ({
              id: rec.id,
              name: rec.name,
              safeMime: rec.safeMime,
              downloadMime: rec.downloadMime,
              previewKind: rec.previewKind,
              unsafeActive: rec.unsafeActive,
              spoofed: rec.spoofed,
              label: rec.label,
              blob: rec.blob,
            })),
          });

          const zipBlob = new Blob([res.zipBytes], { type: "application/zip" });
          const url = createTrackedObjectUrl(zipBlob);
          const anchor = makeEl("a", {
            attrs: {
              href: url,
              download: res.filename || "chat-backup.chatarchive.zip",
            },
          });
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => revokeTrackedObjectUrl(url), 4000);
          closeModal({ runOnClose: false });
          showStatus(`Downloaded unencrypted backup "${res.filename}" (${formatBytes(res.zipBytes.byteLength)}).`);
        } catch (err) {
          dlBtn.disabled = false;
          showStatus(err?.message || "Failed to generate backup archive.", "error");
        }
      },
    },
  });

  const bodyNodes = [
    makeEl("div", {
      className: "callout callout-warn",
      text: "Unencrypted archive: this .chatarchive.zip file is NOT password-protected or encrypted. Anyone who obtains this file can read the transcript and open its attachments.",
    }),
    makeEl(
      "div",
      { className: "kv-grid" },
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Chat title" }), makeEl("div", { className: "kv-val", text: chat.title })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Me setting" }), makeEl("div", { className: "kv-val", text: chat.meSender || "Neutral layout" })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Linked files" }), makeEl("div", { className: "kv-val", text: `${linkedRefCount} (${formatBytes(totalMediaBytes)})` })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Encryption" }), makeEl("div", { className: "kv-val", text: "None (unencrypted)" }))
    ),
    makeEl("p", {
      className: "muted-note",
      text: "Browser saves can disappear when site data is cleared. This downloaded .chatarchive.zip is the portable copy you control—use Restore backup anytime to reopen it in Chat Archive Reader.",
    }),
  ];

  if (unlinkedCount > 0) {
    bodyNodes.push(
      makeEl("p", {
        className: "muted-note",
        text: `Note: ${unlinkedCount} missing or omitted attachment slot${unlinkedCount === 1 ? " is" : "s are"} not currently linked and will remain unlinked until connected.`,
      })
    );
  }

  openModal({
    title: "Download portable backup",
    bodyNodes,
    footerButtons: [
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost",
        text: "Cancel",
        on: { click: () => closeModal() },
      }),
      dlBtn,
    ],
    initialFocus: dlBtn,
  });
}

// Self-contained fictional demo conversation
async function openDemoChat() {
  const demo = buildDemoBundle();
  let parsed;
  try {
    const encoder = new TextEncoder();
    const rawBuf = encoder.encode(demo.transcriptText).buffer;
    parsed = await workerClient.call(
      {
        type: "decode_and_parse",
        buffer: rawBuf,
        filename: demo.originalFilename,
        dateOrder: "DMY",
        activate: false,
      },
      [rawBuf]
    );
  } catch (err) {
    showStatus(err?.message || "Could not load fictional demo conversation.", "error");
    return;
  }

  const chatId = generateId("chat");
  const filesById = new Map();
  const attachmentStates = {};

  for (const att of parsed.attachments) {
    if (att.kind !== "named" || !att.filename) continue;
    const mediaItem = demo.mediaByFilename.get(att.filename);
    if (!mediaItem) continue;
    const fileObj = makeLocalNamedFile(mediaItem.bytes, mediaItem.name, "application/octet-stream");
    const inspection = await inspectMediaFile(fileObj, mediaItem.name);
    const fileId = generateId("file");
    filesById.set(fileId, {
      id: fileId,
      chatId,
      name: mediaItem.name,
      size: fileObj.size,
      safeMime: inspection.safeMime,
      downloadMime: inspection.downloadMime,
      previewKind: inspection.previewKind,
      unsafeActive: inspection.unsafeActive,
      spoofed: inspection.spoofed,
      label: inspection.label,
      blob: fileObj,
      createdAt: Date.now(),
    });
    attachmentStates[att.id] = {
      status: "linked",
      linkedFileId: fileId,
      linkedFileName: mediaItem.name,
      linkedFileSize: fileObj.size,
      safeMime: inspection.safeMime,
      downloadMime: inspection.downloadMime,
      previewKind: inspection.previewKind,
      unsafeActive: inspection.unsafeActive,
      spoofed: inspection.spoofed,
      label: inspection.label,
      updatedAt: Date.now(),
    };
  }

  await activateChatSession({
    id: chatId,
    title: demo.title,
    originalFilename: demo.originalFilename,
    parsed,
    meSender: "Maya Patel",
    attachmentStates,
    filesById,
    isSaved: false,
    dirty: false,
    savedAt: null,
    updatedAt: null,
  });
  setSidebarOpen(false);
  showStatus(
    "Opened fictional demo conversation (100% synthetic). Try searching, viewing trail-map.png, or exporting a .chatarchive.zip backup."
  );
}

// Activate a chat (either fresh import, restored backup, demo, or reopened saved chat)
async function activateChatSession({
  id,
  title,
  originalFilename,
  parsed,
  meSender,
  attachmentStates,
  filesById,
  reviewCandidates = new Map(),
  isSaved,
  dirty,
  savedAt,
  updatedAt,
}) {
  const token = ++state.chatToken;
  revokeAllObjectUrls();
  clearSearchState(false);

  const attachmentById = new Map();
  const attachmentsByMsgId = new Map();
  for (const att of parsed.attachments) {
    attachmentById.set(att.id, att);
    if (!attachmentsByMsgId.has(att.messageId)) attachmentsByMsgId.set(att.messageId, []);
    attachmentsByMsgId.get(att.messageId).push(att);
  }

  // Reconcile saved attachment states against actually readable file records.
  const reconciledStates = { ...(attachmentStates || {}) };
  let unavailableCount = 0;
  for (const att of parsed.attachments) {
    const st = reconciledStates[att.id];
    if (st && st.status === "linked") {
      const rec = filesById.get(st.linkedFileId);
      if (!rec || rec.chatId !== id || !rec.blob) {
        reconciledStates[att.id] = {
          ...st,
          status: "unavailable",
        };
        unavailableCount += 1;
      }
    }
  }

  const total = parsed.messages.length;
  const windowEnd = total;
  const windowStart = Math.max(0, total - WINDOW_SIZE);

  try {
    await workerClient.call({
      type: "activate_index",
      messages: parsed.messages,
      attachments: parsed.attachments,
    });
  } catch (err) {
    if (token !== state.chatToken) return;
    showStatus(err?.message || "Search index could not be prepared.", "warn");
  }
  if (token !== state.chatToken) return;

  state.activeChat = {
    id,
    title,
    originalFilename,
    transcriptText: parsed.transcriptText,
    byteLength: parsed.byteLength,
    format: parsed.format,
    dateOrder: parsed.dateOrder,
    schemaVersion: parsed.schemaVersion,
    dateSpan: parsed.dateSpan,
    messageCount: parsed.messageCount,
    systemCount: parsed.systemCount,
    senderCount: parsed.senderCount,
    senders: parsed.senders,
    warningCount: parsed.warningCount,
    warnings: parsed.warnings,
    messages: parsed.messages,
    attachments: parsed.attachments,
    attachmentById,
    attachmentsByMsgId,
    meSender: meSender || "",
    attachmentStates: reconciledStates,
    filesById: new Map(filesById),
    reviewCandidates: new Map(reviewCandidates),
    isSaved: Boolean(isSaved),
    dirty: Boolean(dirty),
    savedAt,
    updatedAt,
    windowStart,
    windowEnd,
    highlightedMsgIndex: null,
  };

  renderActiveChatChrome();
  renderTimeline({ scrollMode: "bottom" });
  renderAttachmentsPanel();
  await refreshSavedChatsList();

  if (unavailableCount > 0) {
    showStatus(
      `${unavailableCount} saved attachment file${unavailableCount === 1 ? " is" : "s are"} unavailable. Use Relink on the affected cards.`,
      "warn"
    );
  }
}

function renderActiveChatChrome() {
  const chat = state.activeChat;
  if (!chat) {
    el.welcomeView.hidden = false;
    el.readerView.hidden = true;
    el.chatActions.hidden = true;
    el.chatMeta.hidden = true;
    el.searchPanel.hidden = true;
    el.attachmentsPanel.hidden = true;
    el.chatTitle.textContent = "Chat Archive Reader";
    return;
  }

  el.welcomeView.hidden = true;
  el.readerView.hidden = false;
  el.chatActions.hidden = false;
  el.chatMeta.hidden = false;
  el.chatTitle.textContent = chat.title;

  clearNode(el.chatMeta);
  const saveBadgeText = !originPolicy.persistentAllowed
    ? "Session only (shared origin)"
    : chat.isSaved
      ? chat.dirty
        ? "Saved (unsaved changes)"
        : "Saved on this device"
      : "Session only (not saved)";
  el.chatMeta.append(
    makeEl("span", { text: `${chat.messageCount} messages` }),
    makeEl("span", { text: chat.senderCount > 2 ? `Group (${chat.senderCount} senders)` : `${chat.senderCount} sender${chat.senderCount === 1 ? "" : "s"}` }),
    makeEl("span", { text: chat.dateOrder === "DMY" ? "DD/MM/YYYY" : "MM/DD/YYYY" }),
    makeEl("span", { text: saveBadgeText })
  );
  if (chat.warningCount > 0) {
    el.chatMeta.append(
      makeEl("span", { className: "pill pill-awaiting", text: `${chat.warningCount} warning${chat.warningCount === 1 ? "" : "s"}` })
    );
  }

  el.attachmentsBadge.textContent = String(chat.attachments.length);

  // Update save button label/state (disabled on shared GitHub Pages host until dedicated origin)
  if (!originPolicy.persistentAllowed) {
    el.btnSaveChat.textContent = "Session-only host";
    el.btnSaveChat.disabled = true;
    el.btnSaveChat.title = originPolicy.detail;
  } else if (!chat.isSaved) {
    el.btnSaveChat.textContent = "Save on this device";
    el.btnSaveChat.disabled = false;
    el.btnSaveChat.title = "Save this chat inside this browser profile";
  } else if (chat.dirty) {
    el.btnSaveChat.textContent = "Save changes";
    el.btnSaveChat.disabled = false;
    el.btnSaveChat.title = "Save updates to this browser profile";
  } else {
    el.btnSaveChat.textContent = "Saved";
    el.btnSaveChat.disabled = true;
    el.btnSaveChat.title = "All current changes are saved in this browser profile";
  }

  // Populate Me selector and Sender filter
  clearNode(el.meSelect);
  el.meSelect.append(makeEl("option", { value: "", text: "Neutral layout", attrs: { value: "" } }));
  clearNode(el.filterSender);
  el.filterSender.append(makeEl("option", { text: "All senders", attrs: { value: "" } }));

  for (const s of chat.senders) {
    const meOpt = makeEl("option", { text: s.name, attrs: { value: s.name } });
    if (chat.meSender === s.name) meOpt.selected = true;
    el.meSelect.append(meOpt);

    const filterOpt = makeEl("option", { text: `${s.name} (${s.count})`, attrs: { value: s.name } });
    el.filterSender.append(filterOpt);
  }

  if (chat.dateSpan) {
    el.jumpDateInput.min = chat.dateSpan.start;
    el.jumpDateInput.max = chat.dateSpan.end;
    el.filterDateFrom.min = chat.dateSpan.start;
    el.filterDateFrom.max = chat.dateSpan.end;
    el.filterDateTo.min = chat.dateSpan.start;
    el.filterDateTo.max = chat.dateSpan.end;
  }
}

el.meSelect.addEventListener("change", () => {
  if (!state.activeChat) return;
  state.activeChat.meSender = el.meSelect.value;
  if (state.activeChat.isSaved) state.activeChat.dirty = true;
  renderActiveChatChrome();
  renderTimeline({ scrollMode: "preserve" });
});

el.btnToggleSidebar.addEventListener("click", () => {
  setSidebarOpen(!el.sidebar.classList.contains("is-open"));
});
el.btnCloseSidebar.addEventListener("click", () => setSidebarOpen(false));
el.sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
el.btnToggleSearch.addEventListener("click", () => setSearchOpen(el.searchPanel.hidden));
el.btnToggleAttachments.addEventListener("click", () => setAttachmentsOpen(el.attachmentsPanel.hidden));
el.btnCloseAttachments.addEventListener("click", () => setAttachmentsOpen(false));
el.btnDismissStatus.addEventListener("click", hideStatus);

// Timeline rendering (windowed for large chats)
function buildAttachmentCard(chat, ref) {
  const status = getEffectiveAttachmentStatus(chat, ref);
  const st = chat.attachmentStates[ref.id] || {};
  const labelText = STATUS_LABELS[status] || status;
  const pill = makeEl("span", { className: `pill pill-${status}`, text: labelText });

  let titleText = ref.filename || (ref.kind === "omitted" ? "Media omitted" : "Attachment");
  let subText = "";
  const actions = makeEl("div", { className: "att-actions" });

  if (status === "linked") {
    titleText = st.linkedFileName || titleText;
    const typeLabel = st.label || st.safeMime || "Local file";
    subText = `${formatBytes(st.linkedFileSize || 0)} • ${typeLabel}`;
    if (st.unsafeActive || st.spoofed) {
      subText += " • Inline preview disabled for safety";
    }

    if (st.previewKind === "image" || st.previewKind === "audio" || st.previewKind === "video") {
      actions.append(
        makeEl("button", {
          type: "button",
          className: "btn btn-primary btn-sm",
          text: st.previewKind === "image" ? "Open image" : st.previewKind === "audio" ? "Play audio" : "Play video",
          attrs: { "aria-label": `${st.previewKind === "image" ? "Open image" : "Play"} ${titleText}` },
          on: { click: () => openPreviewModal(ref.id) },
        })
      );
    }

    actions.append(
      makeEl("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        text: "Download",
        attrs: { "aria-label": `Download ${titleText}` },
        on: { click: () => downloadLinkedAttachment(ref.id) },
      }),
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost btn-sm",
        text: "Relink",
        attrs: { "aria-label": `Relink ${titleText}` },
        on: { click: () => startSingleFilePick(ref.id, true) },
      }),
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost btn-sm",
        text: "Unlink",
        attrs: { "aria-label": `Unlink ${titleText}` },
        on: { click: () => confirmUnlinkAttachment(ref.id) },
      })
    );
  } else if (status === "awaiting") {
    subText = "Expected file not yet added.";
    actions.append(
      makeEl("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        text: "Choose file",
        attrs: { "aria-label": `Choose local file for ${titleText}` },
        on: { click: () => startSingleFilePick(ref.id, false) },
      })
    );
  } else if (status === "omitted") {
    subText = ref.hint ? `Hint: ${ref.hint}` : "File was omitted from the export. Link manually.";
    actions.append(
      makeEl("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        text: "Link a file",
        attrs: { "aria-label": `Link a local file for omitted media on ${ref.localDate}` },
        on: { click: () => startSingleFilePick(ref.id, false) },
      })
    );
  } else if (status === "review") {
    const candidates = chat.reviewCandidates.get(ref.id) || [];
    subText = `${candidates.length} candidate file${candidates.length === 1 ? "" : "s"} need review.`;
    actions.append(
      makeEl("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        text: "Review candidates",
        attrs: { "aria-label": `Review duplicate candidates for ${titleText}` },
        on: { click: () => openSingleReviewModal(ref.id) },
      }),
      makeEl("button", {
        type: "button",
        className: "btn btn-ghost btn-sm",
        text: "Choose file",
        on: { click: () => startSingleFilePick(ref.id, false) },
      })
    );
  } else if (status === "unavailable") {
    subText = `Saved file (${st.linkedFileName || ref.filename || "unknown"}) could not be read.`;
    actions.append(
      makeEl("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        text: "Relink",
        attrs: { "aria-label": `Relink unavailable file ${titleText}` },
        on: { click: () => startSingleFilePick(ref.id, true) },
      })
    );
  }

  return makeEl(
    "div",
    { className: "att-card", attrs: { "data-ref-id": ref.id } },
    makeEl(
      "div",
      { className: "att-card-top" },
      makeEl("span", { className: "att-name", text: titleText }),
      pill
    ),
    subText ? makeEl("div", { className: "att-sub", text: subText }) : null,
    actions
  );
}

function renderTimeline({ scrollMode = "preserve", focusMsgIndex = null } = {}) {
  const chat = state.activeChat;
  if (!chat) return;

  const prevScrollHeight = el.timeline.scrollHeight;
  const prevScrollTop = el.timeline.scrollTop;
  const queryLower = state.searchQuery.trim().toLowerCase();

  clearNode(el.timelineContent);
  const frag = document.createDocumentFragment();
  let lastDate = null;

  for (let i = chat.windowStart; i < chat.windowEnd; i += 1) {
    const msg = chat.messages[i];
    if (msg.localDate !== lastDate) {
      lastDate = msg.localDate;
      frag.append(
        makeEl("div", {
          className: "date-divider",
          text: msg.localDate,
          attrs: { role: "separator", "aria-label": `Date ${msg.localDate}` },
        })
      );
    }

    if (msg.kind === "system") {
      frag.append(
        makeEl(
          "div",
          {
            className: `system-row${chat.highlightedMsgIndex === i ? " is-highlighted" : ""}`,
            attrs: { "data-msg-index": i, tabindex: "-1" },
          },
          renderMessageBodyNodes(msg.body, queryLower),
          makeEl("span", { className: "system-time", text: msg.localTime })
        )
      );
      continue;
    }

    const isMe = Boolean(chat.meSender && msg.sender === chat.meSender);
    const senderEl = makeEl("span", {
      className: `msg-sender ${senderToneClass(msg.sender, chat.senders)}`,
      text: isMe ? `${msg.sender} (Me)` : msg.sender,
    });
    const timeEl = makeEl("span", {
      className: "msg-time",
      text: msg.localTime,
      attrs: { title: msg.originalTimestamp },
    });

    const bubbleChildren = [
      makeEl("div", { className: "msg-header" }, senderEl, timeEl),
    ];
    if (msg.body) {
      bubbleChildren.push(
        makeEl("p", { className: "msg-body" }, renderMessageBodyNodes(msg.body, queryLower))
      );
    }

    const refs = chat.attachmentsByMsgId.get(msg.id) || [];
    for (const ref of refs) {
      bubbleChildren.push(buildAttachmentCard(chat, ref));
    }

    const bubble = makeEl(
      "article",
      {
        className: `msg-bubble${chat.highlightedMsgIndex === i ? " is-highlighted" : ""}`,
        attrs: {
          "data-msg-index": i,
          "data-msg-id": msg.id,
          tabindex: "-1",
          "aria-label": `${msg.sender} at ${msg.localDate} ${msg.localTime}`,
        },
      },
      ...bubbleChildren
    );

    frag.append(
      makeEl("div", { className: `msg-row${isMe ? " is-me" : ""}` }, bubble)
    );
  }

  el.timelineContent.append(frag);

  el.btnLoadEarlier.hidden = chat.windowStart <= 0;
  el.btnLoadNewer.hidden = chat.windowEnd >= chat.messages.length;

  if (chat.messages.length === 0) {
    el.windowStatus.textContent = "0 messages";
  } else {
    el.windowStatus.textContent = `Showing ${chat.windowStart + 1}–${chat.windowEnd} of ${chat.messages.length}`;
  }

  if (scrollMode === "bottom") {
    el.timeline.scrollTop = el.timeline.scrollHeight;
  } else if (scrollMode === "prepend") {
    el.timeline.scrollTop = el.timeline.scrollHeight - prevScrollHeight + prevScrollTop;
  } else if (scrollMode === "preserve") {
    el.timeline.scrollTop = prevScrollTop;
  }

  if (focusMsgIndex !== null) {
    const target = el.timelineContent.querySelector(`[data-msg-index="${focusMsgIndex}"]`);
    if (target) {
      target.scrollIntoView({ block: "center" });
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  }
}

function jumpToMessageIndex(index) {
  const chat = state.activeChat;
  if (!chat || index < 0 || index >= chat.messages.length) return;
  if (index < chat.windowStart || index >= chat.windowEnd) {
    chat.windowStart = Math.max(0, index - JUMP_CONTEXT);
    chat.windowEnd = Math.min(chat.messages.length, index + JUMP_CONTEXT + 1);
  }
  chat.highlightedMsgIndex = index;
  renderTimeline({ scrollMode: "none", focusMsgIndex: index });
}

el.btnLoadEarlier.addEventListener("click", () => {
  const chat = state.activeChat;
  if (!chat || chat.windowStart <= 0) return;
  chat.windowStart = Math.max(0, chat.windowStart - WINDOW_STEP);
  renderTimeline({ scrollMode: "prepend" });
});

el.btnLoadNewer.addEventListener("click", () => {
  const chat = state.activeChat;
  if (!chat || chat.windowEnd >= chat.messages.length) return;
  chat.windowEnd = Math.min(chat.messages.length, chat.windowEnd + WINDOW_STEP);
  renderTimeline({ scrollMode: "preserve" });
});

el.btnReturnLatest.addEventListener("click", () => {
  const chat = state.activeChat;
  if (!chat) return;
  chat.windowEnd = chat.messages.length;
  chat.windowStart = Math.max(0, chat.messages.length - WINDOW_SIZE);
  chat.highlightedMsgIndex = null;
  renderTimeline({ scrollMode: "bottom" });
});

el.btnJumpDate.addEventListener("click", () => {
  const chat = state.activeChat;
  const targetDate = el.jumpDateInput.value;
  if (!chat || !targetDate) return;
  const idx = chat.messages.findIndex((m) => m.localDate >= targetDate);
  if (idx < 0) {
    showStatus(`No messages on or after ${targetDate}.`, "warn");
    return;
  }
  jumpToMessageIndex(idx);
});

// Attachments side panel
function renderAttachmentsPanel() {
  const chat = state.activeChat;
  clearNode(el.attachmentsList);
  if (!chat || chat.attachments.length === 0) {
    el.attachmentsEmpty.hidden = false;
    return;
  }
  el.attachmentsEmpty.hidden = true;

  for (const ref of chat.attachments) {
    const status = getEffectiveAttachmentStatus(chat, ref);
    const st = chat.attachmentStates[ref.id] || {};
    const displayName =
      status === "linked"
        ? st.linkedFileName || ref.filename || "Linked file"
        : ref.filename || (ref.kind === "omitted" ? "Media omitted" : "Attachment");

    const actionBtn =
      status === "linked"
        ? makeEl("button", {
            type: "button",
            className: "btn btn-primary btn-sm",
            text: st.previewKind === "download" ? "Download" : "Open",
            on: {
              click: () =>
                st.previewKind === "download"
                  ? downloadLinkedAttachment(ref.id)
                  : openPreviewModal(ref.id),
            },
          })
        : status === "review"
          ? makeEl("button", {
              type: "button",
              className: "btn btn-secondary btn-sm",
              text: "Review",
              on: { click: () => openSingleReviewModal(ref.id) },
            })
          : makeEl("button", {
              type: "button",
              className: "btn btn-secondary btn-sm",
              text: status === "omitted" ? "Link" : status === "unavailable" ? "Relink" : "Add",
              on: { click: () => startSingleFilePick(ref.id, status === "unavailable") },
            });

    el.attachmentsList.append(
      makeEl(
        "li",
        { className: "att-panel-item" },
        makeEl(
          "div",
          { className: "att-card-top" },
          makeEl("span", { className: "att-name", text: displayName }),
          makeEl("span", { className: `pill pill-${status}`, text: STATUS_LABELS[status] || status })
        ),
        makeEl("span", { className: "att-sub", text: `${ref.localDate} • ${ref.sender || ""}` }),
        makeEl(
          "div",
          { className: "att-actions" },
          makeEl("button", {
            type: "button",
            className: "btn btn-ghost btn-sm",
            text: "Jump",
            on: {
              click: () => {
                jumpToMessageIndex(ref.messageIndex);
                if (window.innerWidth <= 980) setAttachmentsOpen(false);
              },
            },
          }),
          actionBtn
        )
      )
    );
  }
}

// Search & filters via Web Worker
function clearSearchState(rerender = true) {
  state.searchSeq += 1;
  state.searchQuery = "";
  state.searchResults = [];
  state.searchTotal = 0;
  state.searchTruncated = false;
  el.searchInput.value = "";
  el.filterSender.value = "";
  el.filterDateFrom.value = "";
  el.filterDateTo.value = "";
  el.filterAttachment.value = "";
  el.searchResultsWrap.hidden = true;
  clearNode(el.searchResults);
  if (state.activeChat) state.activeChat.highlightedMsgIndex = null;
  if (rerender && state.activeChat) renderTimeline({ scrollMode: "preserve" });
}

async function runSearchNow() {
  const chat = state.activeChat;
  if (!chat) return;
  const query = el.searchInput.value.trim();
  const sender = el.filterSender.value;
  const dateFrom = el.filterDateFrom.value;
  const dateTo = el.filterDateTo.value;
  const attachmentStatus = el.filterAttachment.value;

  state.searchQuery = query;
  const hasFilter = Boolean(query || sender || dateFrom || dateTo || attachmentStatus);
  if (!hasFilter) {
    el.searchResultsWrap.hidden = true;
    clearNode(el.searchResults);
    renderTimeline({ scrollMode: "preserve" });
    return;
  }

  const seq = ++state.searchSeq;
  const chatToken = state.chatToken;
  const { statusByRefId, linkedNamesByRefId } = buildStatusSummaryForWorker(chat);

  let res;
  try {
    res = await workerClient.call({
      type: "search",
      params: {
        query,
        sender,
        dateFrom,
        dateTo,
        attachmentStatus,
        statusByRefId,
        linkedNamesByRefId,
        maxResults: 300,
      },
    });
  } catch {
    return;
  }
  if (seq !== state.searchSeq || chatToken !== state.chatToken) return;

  state.searchResults = res.results;
  state.searchTotal = res.total;
  state.searchTruncated = res.truncated;

  clearNode(el.searchResults);
  el.searchResultsWrap.hidden = false;
  el.searchSummary.textContent = res.truncated
    ? `Showing first ${res.results.length} of ${res.total} matches`
    : `${res.total} match${res.total === 1 ? "" : "es"}`;

  const queryLower = query.toLowerCase();
  for (const item of res.results) {
    const snippetEl = makeEl("span", { className: "search-result-snippet" });
    appendHighlightedText(snippetEl, item.snippet || "[Attachment]", queryLower, { count: 0 });
    const btn = makeEl(
      "button",
      {
        type: "button",
        className: "search-result-btn",
        on: {
          click: () => jumpToMessageIndex(item.messageIndex),
        },
      },
      makeEl(
        "span",
        { className: "search-result-meta" },
        makeEl("strong", { text: item.kind === "system" ? "System notice" : item.sender }),
        makeEl("span", { text: `${item.localDate} ${item.localTime}` })
      ),
      snippetEl
    );
    el.searchResults.append(makeEl("li", {}, btn));
  }

  renderTimeline({ scrollMode: "preserve" });
}

function scheduleSearch() {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(runSearchNow, 120);
}

el.searchInput.addEventListener("input", scheduleSearch);
el.filterSender.addEventListener("change", runSearchNow);
el.filterDateFrom.addEventListener("change", runSearchNow);
el.filterDateTo.addEventListener("change", runSearchNow);
el.filterAttachment.addEventListener("change", runSearchNow);
el.btnClearSearch.addEventListener("click", () => clearSearchState(true));

// Single attachment linking
function startSingleFilePick(refId, isReplace) {
  if (!state.activeChat) return;
  state.pendingSingleRefId = refId;
  state.pendingReplaceExisting = Boolean(isReplace);
  el.singleFileInput.value = "";
  el.singleFileInput.click();
}

el.singleFileInput.addEventListener("change", async () => {
  const file = el.singleFileInput.files?.[0];
  const refId = state.pendingSingleRefId;
  const isReplace = state.pendingReplaceExisting;
  el.singleFileInput.value = "";
  state.pendingSingleRefId = null;
  state.pendingReplaceExisting = false;

  if (!file || !refId || !state.activeChat) return;
  const chat = state.activeChat;
  const chatToken = state.chatToken;
  const ref = chat.attachmentById.get(refId);
  if (!ref) return;

  const inspection = await inspectMediaFile(file, file.name);
  if (chatToken !== state.chatToken) return;

  const matchCheck = checkSingleFileMatch(ref, { name: file.name });
  const currentStatus = getEffectiveAttachmentStatus(chat, ref);
  const alreadyLinked = currentStatus === "linked";

  if (!matchCheck.needsConfirm && !alreadyLinked && !inspection.unsafeActive && !inspection.spoofed) {
    await commitLinkFile(chat, ref, file, inspection);
    showStatus(`Linked "${getSafeBasename(file.name)}" to its message.`);
    return;
  }

  openLinkConfirmModal({ chat, ref, file, inspection, matchCheck, isReplace: alreadyLinked || isReplace });
});

function openLinkConfirmModal({ chat, ref, file, inspection, matchCheck, isReplace }) {
  const msg = chat.messages[ref.messageIndex];
  const chosenName = getSafeBasename(file.name);
  const reasons = [];
  if (ref.kind === "omitted") {
    reasons.push("This message says Media omitted, so confirm that this file belongs here.");
  } else if (matchCheck.reason === "different_name") {
    reasons.push(`Selected filename "${chosenName}" differs from expected "${ref.filename}".`);
  } else if (matchCheck.reason === "normalized_name_mismatch") {
    reasons.push(`Selected filename "${chosenName}" is only a close match to "${ref.filename}".`);
  }
  if (isReplace) {
    reasons.push("This will replace the existing link for this reference only.");
  }
  if (inspection.unsafeActive || inspection.spoofed) {
    reasons.push(`${inspection.label}.`);
  }

  const confirmBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: isReplace ? "Replace link" : "Confirm link",
    on: {
      click: async () => {
        confirmBtn.disabled = true;
        if (state.activeChat === chat) {
          await commitLinkFile(chat, ref, file, inspection);
          showStatus(`Linked "${chosenName}" to message from ${ref.sender} (${ref.localDate}).`);
        }
        closeModal({ runOnClose: false });
      },
    },
  });

  openModal({
    title: ref.kind === "omitted" ? "Confirm manual link" : isReplace ? "Replace linked file" : "Confirm attachment match",
    bodyNodes: [
      makeEl("div", { className: `callout${inspection.unsafeActive || inspection.spoofed ? " callout-danger" : " callout-warn"}`, text: reasons.join(" ") }),
      makeEl("div", {
        className: "kv-grid",
        },
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Message" }), makeEl("div", { className: "kv-val", text: `${msg?.sender || ""} • ${msg?.localDate || ""}` })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Expected reference" }), makeEl("div", { className: "kv-val", text: ref.filename || ref.hint || "Media omitted" })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Selected file" }), makeEl("div", { className: "kv-val", text: `${chosenName} (${formatBytes(file.size)})` })),
        makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Validated type" }), makeEl("div", { className: "kv-val", text: inspection.label }))
      ),
      msg?.body ? makeEl("p", { className: "sample-item", text: msg.body.slice(0, 200) }) : null,
    ],
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Cancel", on: { click: () => closeModal() } }),
      confirmBtn,
    ],
    initialFocus: confirmBtn,
  });
}

async function commitLinkFile(chat, ref, file, preInspection = null, options = {}) {
  const inspection = preInspection || (await inspectMediaFile(file, file.name));
  if (state.activeChat !== chat) return;
  const safeName = getSafeBasename(file.name) || "attachment";
  const fileId = generateId("file");
  const record = {
    id: fileId,
    chatId: chat.id,
    name: safeName,
    size: file.size,
    safeMime: inspection.safeMime,
    downloadMime: inspection.downloadMime,
    previewKind: inspection.previewKind,
    unsafeActive: inspection.unsafeActive,
    spoofed: inspection.spoofed,
    label: inspection.label,
    blob: file,
    createdAt: Date.now(),
  };

  chat.filesById.set(fileId, record);
  chat.attachmentStates[ref.id] = {
    status: "linked",
    linkedFileId: fileId,
    linkedFileName: safeName,
    linkedFileSize: file.size,
    safeMime: inspection.safeMime,
    downloadMime: inspection.downloadMime,
    previewKind: inspection.previewKind,
    unsafeActive: inspection.unsafeActive,
    spoofed: inspection.spoofed,
    label: inspection.label,
    updatedAt: Date.now(),
  };
  chat.reviewCandidates.delete(ref.id);
  cleanupUnreferencedInMemoryFiles(chat);

  if (chat.isSaved) chat.dirty = true;
  if (!options.deferRender) {
    renderActiveChatChrome();
    renderTimeline({ scrollMode: "preserve" });
    renderAttachmentsPanel();
    if (!el.searchPanel.hidden && el.filterAttachment.value) {
      runSearchNow();
    }
  }
}

function cleanupUnreferencedInMemoryFiles(chat) {
  const referenced = new Set();
  for (const st of Object.values(chat.attachmentStates)) {
    if (st?.status === "linked" && st.linkedFileId) {
      referenced.add(st.linkedFileId);
    }
  }
  for (const fileId of Array.from(chat.filesById.keys())) {
    if (!referenced.has(fileId)) {
      chat.filesById.delete(fileId);
    }
  }
}

function confirmUnlinkAttachment(refId) {
  const chat = state.activeChat;
  if (!chat) return;
  const ref = chat.attachmentById.get(refId);
  const st = chat.attachmentStates[refId];
  if (!ref || !st) return;

  const unlinkBtn = makeEl("button", {
    type: "button",
    className: "btn btn-danger",
    text: "Unlink file",
    on: {
      click: () => {
        closeModal({ runOnClose: false });
        if (state.activeChat !== chat) return;
        delete chat.attachmentStates[refId];
        cleanupUnreferencedInMemoryFiles(chat);
        if (chat.isSaved) chat.dirty = true;
        renderActiveChatChrome();
        renderTimeline({ scrollMode: "preserve" });
        renderAttachmentsPanel();
        showStatus("Attachment unlinked. Save changes to remove the file from saved browser storage.");
      },
    },
  });

  openModal({
    title: "Unlink attachment",
    bodyNodes: [
      makeEl("p", {
        text: `Remove the link to "${st.linkedFileName || ref.filename || "file"}" from this message? The original reference card stays intact.`,
      }),
    ],
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Cancel", on: { click: () => closeModal() } }),
      unlinkBtn,
    ],
    initialFocus: unlinkBtn,
  });
}

// Batch matching workflow
function triggerBatchPicker() {
  if (!state.activeChat) return;
  el.batchFileInput.value = "";
  el.batchFileInput.click();
}

el.btnAddFiles.addEventListener("click", triggerBatchPicker);
el.btnPanelAddFiles.addEventListener("click", triggerBatchPicker);

el.batchFileInput.addEventListener("change", () => {
  const files = Array.from(el.batchFileInput.files || []);
  el.batchFileInput.value = "";
  if (files.length === 0 || !state.activeChat) return;
  openBatchMatchReview(state.activeChat, files);
});

function openBatchMatchReview(chat, selectedFiles) {
  const references = chat.attachments.map((ref) => ({
    ...ref,
    status: getEffectiveAttachmentStatus(chat, ref),
  }));
  const fileItems = selectedFiles.map((file, idx) => ({
    key: `bf-${idx}`,
    name: file.name,
    size: file.size,
    relativePath: file.webkitRelativePath || "",
    file,
  }));

  const plan = planBatchMatches(references, fileItems, { includeAlreadyLinked: false });

  // Track user selections strictly inside modal scope — canceling mutates nothing!
  const applyExact = new Map(plan.exactMatches.map((m) => [m.refId, m.fileItem]));
  const applyNormalized = new Map(plan.normalizedProposals.map((m) => [m.refId, m.fileItem]));
  const reviewSelections = new Map(); // refId -> fileItem | "__PENDING__"

  const summaryGrid = makeEl(
    "div",
    { className: "kv-grid" },
    makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Exact matches" }), makeEl("div", { className: "kv-val", text: String(plan.counts.exact) })),
    makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Normalized" }), makeEl("div", { className: "kv-val", text: String(plan.counts.proposed) })),
    makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Needs review" }), makeEl("div", { className: "kv-val", text: String(plan.counts.ambiguous) })),
    makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Preserved linked" }), makeEl("div", { className: "kv-val", text: String(plan.counts.preserved) })),
    makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Unmatched files" }), makeEl("div", { className: "kv-val", text: String(plan.counts.unmatchedFiles) }))
  );

  const bodyNodes = [
    summaryGrid,
    makeEl("p", {
      className: "muted-note",
      text: "Existing links stay intact. Omitted media is never auto-matched. Canceling leaves every attachment unchanged.",
    }),
  ];

  if (plan.exactMatches.length > 0) {
    const list = makeEl("ul", { className: "batch-list" });
    for (const m of plan.exactMatches) {
      const cb = makeEl("input", {
        type: "checkbox",
        on: {
          change: () => {
            if (cb.checked) applyExact.set(m.refId, m.fileItem);
            else applyExact.delete(m.refId);
          },
        },
      });
      cb.checked = true;
      list.append(
        makeEl(
          "li",
          { className: "batch-item" },
          makeEl(
            "label",
            { className: "radio-option" },
            cb,
            makeEl("span", {
              text: `${m.ref.filename} ← ${m.fileItem.name} (${formatBytes(m.fileItem.size)}) • ${m.ref.localDate} ${m.ref.sender}`,
            })
          )
        )
      );
    }
    bodyNodes.push(makeEl("h3", { className: "section-title", text: "Exact literal matches" }), list);
  }

  if (plan.normalizedProposals.length > 0) {
    const list = makeEl("ul", { className: "batch-list" });
    for (const m of plan.normalizedProposals) {
      const cb = makeEl("input", {
        type: "checkbox",
        on: {
          change: () => {
            if (cb.checked) applyNormalized.set(m.refId, m.fileItem);
            else applyNormalized.delete(m.refId);
          },
        },
      });
      cb.checked = true;
      list.append(
        makeEl(
          "li",
          { className: "batch-item" },
          makeEl(
            "label",
            { className: "radio-option" },
            cb,
            makeEl("span", {
              text: `${m.ref.filename} ← ${m.fileItem.name} (${formatBytes(m.fileItem.size)}) [normalized match — confirm]`,
            })
          )
        )
      );
    }
    bodyNodes.push(makeEl("h3", { className: "section-title", text: "Proposed normalized matches" }), list);
  }

  if (plan.reviewGroups.length > 0) {
    bodyNodes.push(makeEl("h3", { className: "section-title", text: "Needs review (duplicate or repeated names)" }));
    for (const group of plan.reviewGroups) {
      for (const ref of group.refs) {
        reviewSelections.set(ref.id, "__PENDING__");
        const box = makeEl("div", { className: "batch-review-group" });
        box.append(
          makeEl("strong", {
            text: `${ref.filename} (${ref.localDate} ${ref.localTime} — ${ref.sender})`,
          })
        );
        const select = makeEl("select", {
          className: "select-compact",
          attrs: { "aria-label": `Select candidate for ${ref.filename}` },
          on: {
            change: () => {
              const val = select.value;
              if (val === "__PENDING__") {
                reviewSelections.set(ref.id, "__PENDING__");
              } else {
                const chosen = group.candidates.find((c) => c.key === val);
                reviewSelections.set(ref.id, chosen || "__PENDING__");
              }
            },
          },
        });
        select.append(makeEl("option", { text: "Leave pending (Needs review)", attrs: { value: "__PENDING__" } }));
        group.candidates.forEach((cand, candIdx) => {
          const pathHint = cand.relativePath ? ` — ${cand.relativePath}` : ` — Candidate #${candIdx + 1}`;
          select.append(
            makeEl("option", {
              text: `${cand.name} (${formatBytes(cand.size)})${pathHint}`,
              attrs: { value: cand.key },
            })
          );
        });
        box.append(select);
        bodyNodes.push(box);
      }
    }
  }

  if (plan.unmatchedFiles.length > 0) {
    const list = makeEl("ul", { className: "batch-list" });
    for (const f of plan.unmatchedFiles.slice(0, 15)) {
      list.append(
        makeEl("li", {
          className: "batch-item",
          text: `${f.name} (${formatBytes(f.size)})${f.relativePath ? ` — ${f.relativePath}` : ""}`,
        })
      );
    }
    bodyNodes.push(makeEl("h3", { className: "section-title", text: "Unmatched files (not linked)" }), list);
  }

  const applyBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Apply review",
    on: {
      click: async () => {
        applyBtn.disabled = true;
        if (state.activeChat !== chat) {
          closeModal({ runOnClose: false });
          return;
        }
        let linkedCount = 0;
        let reviewCount = 0;

        for (const [refId, fileItem] of applyExact.entries()) {
          const ref = chat.attachmentById.get(refId);
          if (ref && fileItem?.file) {
            await commitLinkFile(chat, ref, fileItem.file, null, { deferRender: true });
            linkedCount += 1;
          }
        }
        for (const [refId, fileItem] of applyNormalized.entries()) {
          const ref = chat.attachmentById.get(refId);
          if (ref && fileItem?.file) {
            await commitLinkFile(chat, ref, fileItem.file, null, { deferRender: true });
            linkedCount += 1;
          }
        }
        for (const group of plan.reviewGroups) {
          for (const ref of group.refs) {
            const choice = reviewSelections.get(ref.id);
            if (choice && choice !== "__PENDING__" && choice.file) {
              await commitLinkFile(chat, ref, choice.file, null, { deferRender: true });
              linkedCount += 1;
            } else if (getEffectiveAttachmentStatus(chat, ref) !== "linked") {
              chat.reviewCandidates.set(ref.id, group.candidates);
              chat.attachmentStates[ref.id] = {
                status: "review",
                updatedAt: Date.now(),
              };
              reviewCount += 1;
            }
          }
        }

        if (state.activeChat === chat) {
          renderActiveChatChrome();
          renderTimeline({ scrollMode: "preserve" });
          renderAttachmentsPanel();
          if (!el.searchPanel.hidden && el.filterAttachment.value) {
            runSearchNow();
          }
          showStatus(
            `Batch complete: ${linkedCount} linked, ${reviewCount} kept as Needs review, ${plan.counts.preserved} existing link${plan.counts.preserved === 1 ? "" : "s"} preserved.`
          );
        }
        closeModal({ runOnClose: false });
      },
    },
  });

  openModal({
    title: "Review batch attachment matches",
    bodyNodes,
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Cancel", on: { click: () => closeModal() } }),
      applyBtn,
    ],
    initialFocus: applyBtn,
  });
}

function openSingleReviewModal(refId) {
  const chat = state.activeChat;
  if (!chat) return;
  const ref = chat.attachmentById.get(refId);
  const candidates = chat.reviewCandidates.get(refId) || [];
  if (!ref || candidates.length === 0) {
    startSingleFilePick(refId, false);
    return;
  }

  let selectedKey = "";
  const pickBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Link selected",
    on: {
      click: async () => {
        const chosen = candidates.find((c) => c.key === selectedKey);
        if (!chosen?.file) return;
        pickBtn.disabled = true;
        await commitLinkFile(chat, ref, chosen.file);
        if (state.activeChat === chat) {
          showStatus(`Linked "${getSafeBasename(chosen.name)}" after review.`);
        }
        closeModal({ runOnClose: false });
      },
    },
  });
  pickBtn.disabled = true;

  const group = makeEl("div", { className: "radio-group" });
  candidates.forEach((cand, candIdx) => {
    const pathHint = cand.relativePath ? ` — ${cand.relativePath}` : ` — Candidate #${candIdx + 1}`;
    const radio = makeEl("input", {
      type: "radio",
      attrs: { name: "single-review-cand", value: cand.key },
      on: {
        change: () => {
          selectedKey = cand.key;
          pickBtn.disabled = false;
        },
      },
    });
    group.append(
      makeEl(
        "label",
        { className: "radio-option" },
        radio,
        makeEl("span", {
          text: `${cand.name} (${formatBytes(cand.size)})${pathHint}`,
        })
      )
    );
  });

  openModal({
    title: `Review candidates for ${ref.filename}`,
    bodyNodes: [
      makeEl("p", {
        text: "Multiple matching files were found. Select the intended file or leave this card pending.",
      }),
      group,
    ],
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Leave pending", on: { click: () => closeModal() } }),
      pickBtn,
    ],
  });
}

// Media preview & safe download
function openPreviewModal(refId) {
  const chat = state.activeChat;
  if (!chat) return;
  const st = chat.attachmentStates[refId];
  const ref = chat.attachmentById.get(refId);
  if (!st || st.status !== "linked" || !ref) return;
  const rec = chat.filesById.get(st.linkedFileId);
  if (!rec || rec.chatId !== chat.id || !rec.blob) {
    st.status = "unavailable";
    renderTimeline({ scrollMode: "preserve" });
    renderAttachmentsPanel();
    showStatus("This file is no longer readable. Use Relink to select it again.", "error");
    return;
  }

  const safeBlob = new Blob([rec.blob], { type: rec.safeMime || "application/octet-stream" });
  const previewUrl = createTrackedObjectUrl(safeBlob);
  const wrap = makeEl("div", { className: "preview-media-wrap" });
  const fallbackBox = makeEl("div", {
    className: "callout callout-warn",
    text: "This browser could not play or display this file format. Use Download below to open it locally.",
  });
  fallbackBox.hidden = true;

  if (rec.previewKind === "image") {
    const img = makeEl("img", {
      className: "preview-img",
      attrs: { src: previewUrl, alt: rec.name },
    });
    img.addEventListener("error", () => {
      img.hidden = true;
      fallbackBox.hidden = false;
    });
    wrap.append(img);
  } else if (rec.previewKind === "audio") {
    const audio = makeEl("audio", {
      className: "preview-audio",
      attrs: { src: previewUrl, controls: "controls", preload: "metadata" },
    });
    audio.addEventListener("error", () => {
      fallbackBox.hidden = false;
    });
    wrap.append(audio);
  } else if (rec.previewKind === "video") {
    const video = makeEl("video", {
      className: "preview-video",
      attrs: { src: previewUrl, controls: "controls", preload: "metadata", playsinline: "playsinline" },
    });
    video.addEventListener("error", () => {
      fallbackBox.hidden = false;
    });
    wrap.append(video);
  } else {
    fallbackBox.textContent = rec.label || "Inline preview is disabled for this file type. Use Download below.";
    fallbackBox.hidden = false;
  }

  wrap.append(fallbackBox);

  const dlBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Download file",
    on: { click: () => downloadLinkedAttachment(refId) },
  });

  openModal({
    title: rec.name,
    bodyNodes: [
      makeEl("p", {
        className: "muted-note",
        text: `${rec.label} • ${formatBytes(rec.size)} • From ${ref.sender || ""} (${ref.localDate} ${ref.localTime})`,
      }),
      wrap,
    ],
    footerButtons: [
      dlBtn,
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Close", on: { click: () => closeModal() } }),
    ],
    onClose: () => {
      revokeTrackedObjectUrl(previewUrl);
    },
    initialFocus: dlBtn,
  });
}

function downloadLinkedAttachment(refId) {
  const chat = state.activeChat;
  if (!chat) return;
  const st = chat.attachmentStates[refId];
  if (!st || st.status !== "linked") return;
  const rec = chat.filesById.get(st.linkedFileId);
  if (!rec || rec.chatId !== chat.id || !rec.blob) {
    showStatus("File is unavailable. Use Relink to choose it again.", "error");
    return;
  }

  // Force safe non-executing download MIME type so browsers download rather than execute inline.
  const dlBlob = new Blob([rec.blob], { type: "application/octet-stream" });
  const url = createTrackedObjectUrl(dlBlob);
  const safeDownloadName = sanitizeDisplayFilename(rec.name) || "download";
  const anchor = makeEl("a", {
    attrs: {
      href: url,
      download: safeDownloadName,
    },
  });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => revokeTrackedObjectUrl(url), 4000);
}

// Explicit Save / Reopen / Delete
el.btnSaveChat.addEventListener("click", saveActiveChat);

async function saveActiveChat() {
  const chat = state.activeChat;
  if (!chat) return;
  el.btnSaveChat.disabled = true;

  const referencedFileIds = new Set();
  const persistedAttachmentStates = {};
  for (const [refId, st] of Object.entries(chat.attachmentStates)) {
    if (st?.status === "linked" && st.linkedFileId) {
      const rec = chat.filesById.get(st.linkedFileId);
      if (rec && rec.chatId === chat.id && rec.blob) {
        referencedFileIds.add(st.linkedFileId);
        persistedAttachmentStates[refId] = { ...st };
      } else {
        persistedAttachmentStates[refId] = { ...st, status: "unavailable" };
      }
    } else if (st?.status === "unavailable") {
      persistedAttachmentStates[refId] = { ...st };
    }
  }

  const fileRecords = [];
  for (const fileId of referencedFileIds) {
    const rec = chat.filesById.get(fileId);
    if (rec) fileRecords.push(rec);
  }

  const now = Date.now();
  const metadata = {
    id: chat.id,
    title: chat.title,
    dateOrder: chat.dateOrder,
    meSender: chat.meSender || "",
    schemaVersion: chat.schemaVersion,
    messageCount: chat.messageCount,
    senderCount: chat.senderCount,
    attachmentCount: chat.attachments.length,
    warningCount: chat.warningCount,
    importWarnings: chat.warnings.slice(0, 100),
    dateSpan: chat.dateSpan,
    attachmentStates: persistedAttachmentStates,
    savedAt: chat.savedAt || now,
    updatedAt: now,
  };

  try {
    await saveChatAtomic({
      metadata,
      transcriptText: chat.transcriptText,
      originalFilename: chat.originalFilename,
      fileRecords,
      referencedFileIds,
    });
  } catch (err) {
    renderActiveChatChrome();
    showStatus(err?.message || "Failed to save chat. Your open chat remains readable in this session.", "error");
    return;
  }

  if (state.activeChat === chat) {
    chat.isSaved = true;
    chat.dirty = false;
    chat.savedAt = metadata.savedAt;
    chat.updatedAt = metadata.updatedAt;
  }
  await refreshSavedChatsList();
  if (state.activeChat === chat) {
    renderActiveChatChrome();
  }
  showStatus(`Saved "${chat.title}" and ${fileRecords.length} linked file${fileRecords.length === 1 ? "" : "s"} in this browser profile.`);
}

async function openSavedChatById(chatId) {
  let saved;
  try {
    saved = await loadSavedChat(chatId);
  } catch (err) {
    showStatus(err?.message || "Could not load that saved chat.", "error");
    return;
  }
  if (!saved) {
    showStatus("Saved chat record was missing or incomplete.", "error");
    await refreshSavedChatsList();
    return;
  }

  let parsed;
  try {
    parsed = await workerClient.call({
      type: "reparse",
      text: saved.transcriptText,
      dateOrder: saved.metadata.dateOrder,
      filename: saved.originalFilename || saved.metadata.title,
      activate: false,
    });
  } catch (err) {
    showStatus(err?.message || "Could not re-read saved transcript.", "error");
    return;
  }

  await activateChatSession({
    id: saved.metadata.id,
    title: saved.metadata.title,
    originalFilename: saved.originalFilename,
    parsed: {
      ...parsed,
      transcriptText: saved.transcriptText,
      byteLength: new TextEncoder().encode(saved.transcriptText).byteLength,
    },
    meSender: saved.metadata.meSender || "",
    attachmentStates: saved.metadata.attachmentStates || {},
    filesById: saved.filesById,
    isSaved: true,
    dirty: false,
    savedAt: saved.metadata.savedAt,
    updatedAt: saved.metadata.updatedAt,
  });
  setSidebarOpen(false);
}

function confirmDeleteSavedChat(chatMeta) {
  const deleteBtn = makeEl("button", {
    type: "button",
    className: "btn btn-danger",
    text: "Delete permanently",
    on: {
      click: async () => {
        deleteBtn.disabled = true;
        try {
          await deleteSavedChat(chatMeta.id);
        } catch (err) {
          closeModal({ runOnClose: false });
          showStatus(err?.message || "Could not delete saved chat.", "error");
          return;
        }
        if (state.activeChat?.id === chatMeta.id) {
          revokeAllObjectUrls();
          state.chatToken += 1;
          state.activeChat = null;
          clearSearchState(false);
          renderActiveChatChrome();
        }
        await refreshSavedChatsList();
        showStatus(`Deleted "${chatMeta.title}" and its saved files from this browser.`);
        closeModal({ runOnClose: false });
      },
    },
  });

  openModal({
    title: "Delete saved chat?",
    bodyNodes: [
      makeEl("div", {
        className: "callout callout-danger",
        text: `This permanently deletes "${chatMeta.title}", its saved transcript, and all linked local media stored in this browser profile. Your original exported files on disk are not touched.`,
      }),
    ],
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Cancel", on: { click: () => closeModal() } }),
      deleteBtn,
    ],
    initialFocus: deleteBtn,
  });
}

// Chat info / rename / warnings modal
el.btnInfo.addEventListener("click", () => {
  const chat = state.activeChat;
  if (!chat) return;
  const renameInput = makeEl("input", {
    type: "text",
    id: "chat-rename-input",
    attrs: { maxlength: "120", autocomplete: "off" },
  });
  renameInput.value = chat.title;

  const bodyNodes = [
    makeEl(
      "label",
      { className: "field", attrs: { for: "chat-rename-input" } },
      makeEl("span", { className: "field-label", text: "Display title" }),
      renameInput
    ),
    makeEl(
      "div",
      { className: "kv-grid" },
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Format" }), makeEl("div", { className: "kv-val", text: getFormatLabel(chat.format) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Date order" }), makeEl("div", { className: "kv-val", text: chat.dateOrder === "DMY" ? "DD/MM/YYYY" : "MM/DD/YYYY" })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Messages" }), makeEl("div", { className: "kv-val", text: String(chat.messageCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "System notices" }), makeEl("div", { className: "kv-val", text: String(chat.systemCount) })),
      makeEl("div", { className: "kv-card" }, makeEl("div", { className: "kv-label", text: "Source size" }), makeEl("div", { className: "kv-val", text: formatBytes(chat.byteLength || 0) }))
    ),
  ];

  const senderList = makeEl("ul", { className: "sample-list" });
  for (const s of chat.senders) {
    senderList.append(makeEl("li", { className: "sample-item", text: `${s.name}: ${s.count} message${s.count === 1 ? "" : "s"}` }));
  }
  bodyNodes.push(makeEl("h3", { className: "section-title", text: "Participants" }), senderList);

  if (chat.warningCount > 0) {
    const wList = makeEl("ul", { className: "warning-list" });
    for (const w of chat.warnings.slice(0, 40)) {
      wList.append(makeEl("li", { className: "warning-item", text: `Line ${w.line} [${w.code}]: ${w.excerpt}` }));
    }
    bodyNodes.push(makeEl("h3", { className: "section-title", text: `Import warnings (${chat.warningCount})` }), wList);
  }

  const applyTitleBtn = makeEl("button", {
    type: "button",
    className: "btn btn-primary",
    text: "Update title",
    on: {
      click: () => {
        const nextTitle = renameInput.value.trim();
        if (nextTitle && nextTitle !== chat.title) {
          chat.title = nextTitle;
          if (chat.isSaved) chat.dirty = true;
          renderActiveChatChrome();
        }
        closeModal();
      },
    },
  });

  openModal({
    title: "Chat details & warnings",
    bodyNodes,
    footerButtons: [
      makeEl("button", { type: "button", className: "btn btn-ghost", text: "Close", on: { click: () => closeModal() } }),
      applyTitleBtn,
    ],
  });
});

el.btnDownloadBackup.addEventListener("click", () => {
  if (state.activeChat) {
    openDownloadBackupModal(state.activeChat);
  }
});

// Defense against clickjacking on static hosts that ignore <meta> frame-ancestors
function enforceTopLevelFramingGuard() {
  try {
    if (window.top !== window.self) {
      document.body.textContent =
        "Chat Archive Reader cannot run inside an embedded frame. Open this app directly in its own browser tab.";
      return false;
    }
  } catch {
    document.body.textContent =
      "Chat Archive Reader cannot run inside an embedded frame. Open this app directly in its own browser tab.";
    return false;
  }
  return true;
}

// Scoped offline Service Worker registration (caches only versioned app shell assets)
async function registerOfflineServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) {
    return;
  }
  try {
    const swUrl = new URL("./sw.js", import.meta.url);
    const scopePath = new URL("./", import.meta.url).pathname;
    const reg = await navigator.serviceWorker.register(swUrl.href, { scope: scopePath });
    if (reg.active) {
      el.offlineStatus.textContent = "Offline ready • App shell cached";
      el.offlineStatus.hidden = false;
    }
    navigator.serviceWorker.ready
      .then(() => {
        el.offlineStatus.textContent = "Offline ready • App shell cached";
        el.offlineStatus.hidden = false;
      })
      .catch(() => {});
  } catch {
    // Service worker is optional if blocked by private mode or test environments.
  }
}

// Cleanup on unload
window.addEventListener("pagehide", revokeAllObjectUrls);

// Initial load (read-only list of explicitly saved chats)
if (enforceTopLevelFramingGuard()) {
  refreshSavedChatsList();
  registerOfflineServiceWorker();
}

