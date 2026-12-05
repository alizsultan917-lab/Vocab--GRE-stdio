/* =========================================================================
   wallpaper-folder-service.js
   -------------------------------------------------------------------------
   A dedicated local-folder wallpaper source for Literary Vocabulary
   Register, sitting ALONGSIDE the existing upload-and-compress-to-
   localStorage path in script.js (getWallpaperImage/setWallpaperImage/
   resizeAndSaveWallpaper) rather than replacing it. Nothing here writes
   image binaries to localStorage — see WFS_META_STORAGE below, which only
   ever holds a filename and a folder label string.

   Two backends, chosen automatically:
     1. File System Access API (Chromium/Edge) — showDirectoryPicker()
        gives a real, reusable FileSystemDirectoryHandle. That handle is
        stored in IndexedDB (structured-cloneable, unlike localStorage) so
        the SAME folder can be silently re-attached on the next visit —
        the browser still requires a fresh permission grant each session
        (spec requirement, not a bug), but the person never has to browse
        to the folder again, just click "Allow".
     2. Fallback (Firefox/Safari, or any browser without the API) — a
        hidden <input type="file" webkitdirectory> element. This yields
        plain File objects with no reusable handle, so the folder can't be
        silently re-attached next session; the person re-picks it, and we
        auto-reselect their last-used filename by name (see
        getSelectedWallpaperName) so the actual wallpaper choice still
        feels persistent even though the *folder grant* isn't.

   Decoded images are cached as short-lived blob: object URLs in an
   in-memory Map (LRU-capped) — never in localStorage/IndexedDB. Object
   URLs are cheap, GC'd on revoke, and have no size limit the way a
   base64 string in localStorage does.
   ========================================================================= */

(function () {
"use strict";

const WFS_DB_NAME = "litVocabWallpaperFS";
const WFS_DB_VERSION = 2;
const WFS_STORE = "handles";
const WFS_CACHE_STORE = "cachedFiles";
const WFS_HANDLE_KEY = "wallpaperFolder";
const WFS_CACHED_ENTRIES_KEY = "fallbackFolderFiles";

// localStorage: filename + folder label ONLY — never binary image data.
const WFS_META_STORAGE = "litVocabWallpaperFolderMeta";

const WFS_THUMB_MAX = 320;   // px, long edge of grid-preview thumbnails
const WFS_CACHE_LIMIT = 6;   // max decoded object URLs held at once (thumbs + full mixed)
const WFS_FALLBACK_MAX_SAVED = 60; // cap stored blobs for Android/fallback reload persistence
const WFS_IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;

const supportsFileSystemAccess = "showDirectoryPicker" in window;

function isImageFile(file) {
  if (!file) return false;
  if (WFS_IMAGE_EXT.test(file.name || "")) return true;
  return typeof file.type === "string" && file.type.startsWith("image/");
}

// ---- tiny IndexedDB helper ----------------------------------------------
// Stores the FileSystemDirectoryHandle (WFS_STORE) and, on mobile/Android
// browsers without showDirectoryPicker(), caches the picked folder's image
// blobs (WFS_CACHE_STORE) so connected SD card folders survive reloads.
function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WFS_DB_NAME, WFS_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WFS_STORE)) db.createObjectStore(WFS_STORE);
      if (!db.objectStoreNames.contains(WFS_CACHE_STORE)) db.createObjectStore(WFS_CACHE_STORE);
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

// ---- metadata: paths/names only ------------------------------------------
function readMeta() {
  try {
    return JSON.parse(localStorage.getItem(WFS_META_STORAGE)) || { selectedName: null, folderLabel: null };
  } catch {
    return { selectedName: null, folderLabel: null };
  }
}
function writeMeta(meta) {
  try { localStorage.setItem(WFS_META_STORAGE, JSON.stringify(meta)); } catch { /* non-fatal */ }
}
function getSelectedWallpaperName() { return readMeta().selectedName; }
function setSelectedWallpaperName(name) {
  const meta = readMeta();
  meta.selectedName = name;
  writeMeta(meta);
}
function getFolderLabel() { return readMeta().folderLabel; }
function setFolderLabel(label) {
  const meta = readMeta();
  meta.folderLabel = label;
  writeMeta(meta);
}

// ---- in-memory decode cache (object URLs, LRU) ---------------------------
const urlCache = new Map(); // key -> objectURL
function cachePut(key, url) {
  if (urlCache.has(key)) URL.revokeObjectURL(urlCache.get(key));
  urlCache.delete(key);        // re-insert at the end so it counts as freshly used
  urlCache.set(key, url);
  while (urlCache.size > WFS_CACHE_LIMIT) {
    const oldestKey = urlCache.keys().next().value;
    URL.revokeObjectURL(urlCache.get(oldestKey));
    urlCache.delete(oldestKey);
  }
}
function clearWallpaperFolderCache() {
  for (const url of urlCache.values()) URL.revokeObjectURL(url);
  urlCache.clear();
}

class WallpaperFolderService {
  constructor() {
    this.dirHandle = null;      // FileSystemDirectoryHandle | null (FS Access mode)
    this.entries = [];          // [{ name, handle }] or [{ name, file }] (fallback mode)
  }

  // Opens the native folder picker, or — on Android / browsers without
  // showDirectoryPicker() — triggers <input type="file" webkitdirectory directory multiple>
  // so SD card & local folders can be connected seamlessly.
  async chooseFolder(fallbackInput) {
    if (supportsFileSystemAccess) {
      this.dirHandle = await window.showDirectoryPicker({ id: "wallpapers", mode: "read" });
      await idbSetIn(WFS_STORE, WFS_HANDLE_KEY, this.dirHandle);
      setFolderLabel(this.dirHandle.name);
      return this.scan();
    }
    if (!fallbackInput) {
      throw new Error("This browser has no File System Access API — pass a fallback <input webkitdirectory> element.");
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        fallbackInput.removeEventListener("change", onChange);
        fallbackInput.removeEventListener("cancel", onCancel);
        window.removeEventListener("focus", onFocus);
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error("Folder selection cancelled."), { name: "AbortError" }));
      };
      const onFocus = () => {
        setTimeout(() => {
          if (!settled && !(fallbackInput.files && fallbackInput.files.length)) {
            onCancel();
          }
        }, 1200);
      };
      const onChange = async () => {
        if (settled) return;
        settled = true;
        cleanup();
        const files = Array.from(fallbackInput.files || [])
          .filter(isImageFile)
          .sort((a, b) => a.name.localeCompare(b.name));
        if (!files.length) {
          reject(new Error("No images found in that folder."));
          return;
        }
        const rel = files[0].webkitRelativePath || "";
        const folderName = rel.includes("/") ? rel.split("/")[0] : "SD Card / Device Folder";
        setFolderLabel(folderName);
        this.entries = files.map((f) => ({ name: f.name, file: f }));
        try {
          const toCache = this.entries.slice(0, WFS_FALLBACK_MAX_SAVED).map((e) => ({ name: e.name, file: e.file }));
          await idbSetIn(WFS_CACHE_STORE, WFS_CACHED_ENTRIES_KEY, toCache);
        } catch {
          // Non-fatal: in-memory entries still work for this session
        }
        resolve(this.entries);
      };
      fallbackInput.value = "";
      fallbackInput.addEventListener("change", onChange, { once: true });
      fallbackInput.addEventListener("cancel", onCancel, { once: true });
      window.addEventListener("focus", onFocus, { once: true });
      fallbackInput.click();
    });
  }

  // Re-attaches to the last-used folder on page load (handles both desktop
  // FileSystemDirectoryHandle and Android/fallback IndexedDB-cached SD card folder).
  async restoreFolder() {
    if (!supportsFileSystemAccess) {
      try {
        const cached = await idbGetFrom(WFS_CACHE_STORE, WFS_CACHED_ENTRIES_KEY);
        if (Array.isArray(cached) && cached.length) {
          this.entries = cached.filter((e) => e && e.name && e.file);
          return this.entries.length ? this.entries : null;
        }
      } catch {
        // non-fatal
      }
      return null;
    }
    const handle = await idbGetFrom(WFS_STORE, WFS_HANDLE_KEY);
    if (!handle) return null;
    try {
      let perm = await handle.queryPermission({ mode: "read" });
      if (perm !== "granted") perm = await handle.requestPermission({ mode: "read" });
      if (perm !== "granted") return null;
    } catch {
      return null; // handle can throw if the folder was moved/deleted since
    }
    this.dirHandle = handle;
    return this.scan();
  }

  async forgetFolder() {
    this.dirHandle = null;
    this.entries = [];
    clearWallpaperFolderCache();
    await idbDeleteFrom(WFS_STORE, WFS_HANDLE_KEY);
    try {
      await idbDeleteFrom(WFS_CACHE_STORE, WFS_CACHED_ENTRIES_KEY);
    } catch {
      // non-fatal
    }
    writeMeta({ selectedName: null, folderLabel: null });
  }

  // Non-recursive listing (wallpaper folders are flat by convention).
  async scan() {
    if (this.dirHandle) {
      const entries = [];
      for await (const [name, handle] of this.dirHandle.entries()) {
        if (handle.kind === "file" && WFS_IMAGE_EXT.test(name)) entries.push({ name, handle });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      this.entries = entries;
      return entries;
    }
    return this.entries; // fallback mode: populated already by chooseFolder()
  }

  async _getFile(entry) {
    return entry.file ? entry.file : entry.handle.getFile();
  }

  // Downscaled preview for the picker grid.
  async loadThumbnail(entry) {
    const cacheKey = `thumb:${entry.name}`;
    if (urlCache.has(cacheKey)) return urlCache.get(cacheKey);
    const file = await this._getFile(entry);
    const url = await this._decodeToObjectUrl(file, WFS_THUMB_MAX);
    cachePut(cacheKey, url);
    return url;
  }

  // Full-resolution decode for actually setting the wallpaper. No
  // aggressive downscale here (unlike resizeImageForWallpaper in
  // script.js) — that compression exists to fit localStorage's quota,
  // which doesn't apply to a blob URL pointing at a file on disk.
  async loadFull(entry) {
    const cacheKey = `full:${entry.name}`;
    if (urlCache.has(cacheKey)) return urlCache.get(cacheKey);
    const file = await this._getFile(entry);
    const url = URL.createObjectURL(file);
    cachePut(cacheKey, url);
    return url;
  }

  async _decodeToObjectUrl(file, maxDim) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    return URL.createObjectURL(blob);
  }

  findByName(name) {
    return this.entries.find((e) => e.name === name) || null;
  }
}

// ---- Public surface, attached to window (this file is a plain classic
// script, matching script.js — not an ES module) -------------------------
window.WallpaperFolder = {
  WallpaperFolderService,
  supportsFileSystemAccess,
  getSelectedWallpaperName,
  setSelectedWallpaperName,
  getFolderLabel,
  clearWallpaperFolderCache,
};

})();
