/* =========================================================================
   youtube-playlist-folder-service.js
   -------------------------------------------------------------------------
   A local-folder sync target for the 🎵 YouTube window's "My Playlists"
   feature, sitting ALONGSIDE the existing localStorage-backed persistence
   in youtube-window.js (loadPlaylistsFromStorage/savePlaylistsToStorage)
   rather than replacing it outright — localStorage stays the default for
   anyone who never connects a folder, and the automatic fallback if a
   folder write ever fails mid-session. See the "PLAYLIST FOLDER SYNC"
   block in youtube-window.js for how the two are wired together.

   Same File System Access API approach wallpaper-folder-service.js
   already uses for wallpapers, trimmed down for a single JSON file
   instead of a folder of images:
     - showDirectoryPicker({ mode: "readwrite" }) gives a real, reusable
       FileSystemDirectoryHandle, stored in IndexedDB (structured-
       cloneable, unlike localStorage) so the SAME folder can be silently
       re-attached next visit. The browser still requires a fresh
       permission grant each session (spec requirement, not a bug) — the
       person just clicks "Allow", never re-browses to the folder.
     - Playlists are written as one plain JSON file
       (YOUTUBE_PLAYLISTS_FILENAME) inside that folder — human-readable,
       diffable, and trivially the same shape as this app's own
       Export-to-JSON download, so a person can point Export/Import and a
       synced folder at the exact same file if they want to.
     - No fallback backend for browsers without the File System Access
       API (Firefox/Safari): unlike the wallpaper picker, a folder of
       PLAYLISTS needs to be WRITTEN to, not just read from, and the
       plain <input webkitdirectory> fallback only ever yields read-only
       File objects with no write access at all. Those browsers simply
       don't get live folder sync — supportsFileSystemAccess tells the
       caller so it can grey out the UI with an explanatory tooltip
       rather than offering a feature that can't actually save anything.
   ========================================================================= */

(function () {
"use strict";

const YPF_DB_NAME = "litVocabYoutubePlaylistFS";
const YPF_DB_VERSION = 2;
const YPF_STORE = "handles";
const YPF_CACHE_STORE = "playlistsCache";
const YPF_HANDLE_KEY = "playlistFolder";
const YPF_CACHE_KEY = "fallbackPlaylists";

// localStorage: folder label ONLY (for display) — never the handle
// itself (not JSON-serializable) and never playlist data (that's the
// whole point of this file — playlist data goes to disk, not here).
const YPF_META_STORAGE = "litVocabYoutubePlaylistFolderMeta";

const YOUTUBE_PLAYLISTS_FILENAME = "youtube-playlists.json";

const supportsFileSystemAccess = "showDirectoryPicker" in window;
const supportsDirectoryInput = typeof document !== "undefined" && "webkitdirectory" in document.createElement("input");

// ---- tiny IndexedDB helper ---
function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(YPF_DB_NAME, YPF_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(YPF_STORE)) db.createObjectStore(YPF_STORE);
      if (!db.objectStoreNames.contains(YPF_CACHE_STORE)) db.createObjectStore(YPF_CACHE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGetFrom(storeName, key) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
async function idbSetIn(storeName, key, value) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function idbDeleteFrom(storeName, key) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function readMeta() {
  try {
    return JSON.parse(localStorage.getItem(YPF_META_STORAGE)) || { folderLabel: null };
  } catch {
    return { folderLabel: null };
  }
}
function writeMeta(meta) {
  try { localStorage.setItem(YPF_META_STORAGE, JSON.stringify(meta)); } catch { /* non-fatal */ }
}

let dirHandle = null; // FileSystemDirectoryHandle | null — the live in-memory handle for this tab
let fallbackFolderConnected = false;
let fallbackReadPayload = null;

// Serializes writes so two rapid saves can never race and interleave
// partial writes to the same file — each write waits for the previous
// one (success or failure) to finish before starting.
let writeQueue = Promise.resolve();

async function ensureReadWritePermission(handle) {
  try {
    let perm = await handle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") perm = await handle.requestPermission({ mode: "readwrite" });
    return perm === "granted";
  } catch {
    return false; // handle can throw if the folder was moved/deleted since
  }
}

function pickDirectoryViaInput() {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
    input.multiple = true;
    input.style.display = "none";
    document.body.appendChild(input);

    let settled = false;
    const cleanup = () => {
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      window.removeEventListener("focus", onFocus);
      input.remove();
    };
    const onCancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
    };
    const onFocus = () => {
      setTimeout(() => {
        if (!settled && !(input.files && input.files.length)) onCancel();
      }, 1200);
    };
    const onChange = () => {
      if (settled) return;
      settled = true;
      const files = Array.from(input.files || []);
      cleanup();
      resolve(files);
    };
    input.addEventListener("change", onChange, { once: true });
    input.addEventListener("cancel", onCancel, { once: true });
    window.addEventListener("focus", onFocus, { once: true });
    input.click();
  });
}

// Opens the native folder picker (desktop File System Access API, or Android
// SD-card/local folder picker via <input webkitdirectory>).
async function connect() {
  if (supportsFileSystemAccess) {
    const handle = await window.showDirectoryPicker({ id: "youtubePlaylists", mode: "readwrite" });
    const granted = await ensureReadWritePermission(handle);
    if (!granted) return null;
    dirHandle = handle;
    fallbackFolderConnected = false;
    fallbackReadPayload = null;
    await idbSetIn(YPF_STORE, YPF_HANDLE_KEY, handle);
    writeMeta({ folderLabel: handle.name });
    return handle.name;
  }

  if (!supportsDirectoryInput) return null;
  const files = await pickDirectoryViaInput();
  const firstRel = files[0]?.webkitRelativePath || "";
  const label = firstRel.includes("/") ? firstRel.split("/")[0] : "SD Card / Device Folder";

  // Locate youtube-playlists.json (or any JSON file with a playlists array)
  fallbackReadPayload = null;
  const preferred =
    files.find((f) => f.name.toLowerCase() === YOUTUBE_PLAYLISTS_FILENAME) ||
    files.find((f) => /\.json$/i.test(f.name) && /playlist/i.test(f.name));
  const candidates = preferred ? [preferred, ...files.filter((f) => f !== preferred && /\.json$/i.test(f.name))] : files.filter((f) => /\.json$/i.test(f.name));
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed && Array.isArray(parsed.playlists)) {
        fallbackReadPayload = parsed;
        break;
      }
    } catch {
      // skip invalid JSON
    }
  }

  fallbackFolderConnected = true;
  writeMeta({ folderLabel: label });
  if (fallbackReadPayload) {
    try {
      await idbSetIn(YPF_CACHE_STORE, YPF_CACHE_KEY, fallbackReadPayload);
    } catch {
      // non-fatal
    }
  }
  return label;
}

// Re-attaches to the last-used folder on page load.
async function restoreConnection() {
  if (!supportsFileSystemAccess) {
    const label = getFolderLabel();
    if (!label) return null;
    try {
      const cached = await idbGetFrom(YPF_CACHE_STORE, YPF_CACHE_KEY);
      if (cached && Array.isArray(cached.playlists)) {
        fallbackReadPayload = cached;
        fallbackFolderConnected = true;
        return label;
      }
    } catch {
      // non-fatal
    }
    return null;
  }
  const handle = await idbGetFrom(YPF_STORE, YPF_HANDLE_KEY);
  if (!handle) return null;
  const granted = await ensureReadWritePermission(handle);
  if (!granted) return null;
  dirHandle = handle;
  writeMeta({ folderLabel: handle.name });
  return handle.name;
}

async function disconnect() {
  dirHandle = null;
  fallbackFolderConnected = false;
  fallbackReadPayload = null;
  writeMeta({ folderLabel: null });
  try {
    await idbDeleteFrom(YPF_STORE, YPF_HANDLE_KEY);
    await idbDeleteFrom(YPF_CACHE_STORE, YPF_CACHE_KEY);
  } catch {
    /* non-fatal */
  }
}

function isConnected() {
  return !!(dirHandle || fallbackFolderConnected);
}

function getFolderLabel() {
  return readMeta().folderLabel;
}

async function readPlaylists() {
  if (dirHandle) {
    try {
      const fileHandle = await dirHandle.getFileHandle(YOUTUBE_PLAYLISTS_FILENAME, { create: false });
      const file = await fileHandle.getFile();
      const text = await file.text();
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (fallbackFolderConnected) {
    if (fallbackReadPayload) return fallbackReadPayload;
    try {
      return await idbGetFrom(YPF_CACHE_STORE, YPF_CACHE_KEY);
    } catch {
      return null;
    }
  }
  return null;
}

async function writePlaylists(playlistsArray) {
  if (!dirHandle && !fallbackFolderConnected) return false;
  const payload = {
    app: "vocabRegister-youtube-playlists",
    syncedAt: Date.now(),
    playlists: Array.isArray(playlistsArray) ? playlistsArray : [],
  };
  if (!dirHandle && fallbackFolderConnected) {
    fallbackReadPayload = payload;
    try {
      await idbSetIn(YPF_CACHE_STORE, YPF_CACHE_KEY, payload);
      return true;
    } catch {
      return false;
    }
  }
  const run = async () => {
    try {
      const fileHandle = await dirHandle.getFileHandle(YOUTUBE_PLAYLISTS_FILENAME, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(JSON.stringify(payload, null, 2));
      await writable.close();
      return true;
    } catch {
      return false;
    }
  };
  const result = writeQueue.then(run, run);
  writeQueue = result.catch(() => {});
  return result;
}

window.YouTubePlaylistFolder = {
  supportsFileSystemAccess,
  supportsDirectoryInput,
  supportsFolderConnect: supportsFileSystemAccess || supportsDirectoryInput,
  connect,
  restoreConnection,
  disconnect,
  isConnected,
  getFolderLabel,
  readPlaylists,
  writePlaylists,
};

})();
