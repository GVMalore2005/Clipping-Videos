const DB_NAME = 'cutline-media-vault';
const DB_VERSION = 1;
const STORE_META = 'video_meta';
const STORE_BLOBS = 'video_blobs';

export interface VaultEntryMeta {
  videoId: string;
  originalName: string;
  sizeBytes: number;
  mimeType: string;
  engine: 'opfs' | 'indexeddb';
  storedAt: number;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'videoId' });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open local media vault.'));
  });
}

async function getOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle('cutline-videos', { create: true });
  } catch {
    return null;
  }
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed.'));
  });
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

function safeFileKey(videoId: string): string {
  return videoId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export async function saveVideoToVault(videoId: string, file: File): Promise<VaultEntryMeta> {
  const key = safeFileKey(videoId);
  let engine: 'opfs' | 'indexeddb' = 'indexeddb';

  // Prefer OPFS streaming for multi-gigabyte files so RAM stays minimal
  const opfsDir = await getOpfsRoot();
  if (opfsDir) {
    try {
      const fileHandle = await opfsDir.getFileHandle(key, { create: true });
      if (typeof fileHandle.createWritable === 'function') {
        const writable = await fileHandle.createWritable();
        await file.stream().pipeTo(writable);
        engine = 'opfs';
      }
    } catch {
      engine = 'indexeddb';
    }
  }

  const db = await openVaultDb();
  const meta: VaultEntryMeta = {
    videoId,
    originalName: file.name,
    sizeBytes: file.size,
    mimeType: file.type || 'video/mp4',
    engine,
    storedAt: Date.now(),
  };

  if (engine === 'indexeddb') {
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).put(meta);
    tx.objectStore(STORE_BLOBS).put(file, key);
    await idbTxDone(tx);
  } else {
    const tx = db.transaction([STORE_META], 'readwrite');
    tx.objectStore(STORE_META).put(meta);
    await idbTxDone(tx);
  }

  db.close();
  return meta;
}

export async function getVideoFromVault(videoId: string): Promise<File | null> {
  try {
    const key = safeFileKey(videoId);
    const db = await openVaultDb();
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readonly');
    const meta = (await idbRequest(tx.objectStore(STORE_META).get(videoId))) as
      | VaultEntryMeta
      | undefined;

    if (!meta) {
      db.close();
      return null;
    }

    if (meta.engine === 'opfs') {
      db.close();
      const opfsDir = await getOpfsRoot();
      if (!opfsDir) return null;
      try {
        const handle = await opfsDir.getFileHandle(key);
        const opfsFile = await handle.getFile();
        return new File([opfsFile], meta.originalName, {
          type: meta.mimeType || opfsFile.type || 'video/mp4',
        });
      } catch {
        return null;
      }
    }

    const blob = (await idbRequest(tx.objectStore(STORE_BLOBS).get(key))) as Blob | undefined;
    db.close();
    if (!blob) return null;
    return blob instanceof File
      ? blob
      : new File([blob], meta.originalName, { type: meta.mimeType || 'video/mp4' });
  } catch {
    return null;
  }
}

export async function deleteVideoFromVault(videoId: string): Promise<void> {
  try {
    const key = safeFileKey(videoId);
    const opfsDir = await getOpfsRoot();
    if (opfsDir) {
      await opfsDir.removeEntry(key).catch(() => {});
    }
    const db = await openVaultDb();
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).delete(videoId);
    tx.objectStore(STORE_BLOBS).delete(key);
    await idbTxDone(tx);
    db.close();
  } catch {
    // Non-fatal cleanup error
  }
}

export async function getVaultSummary(): Promise<{
  count: number;
  totalBytes: number;
}> {
  try {
    const db = await openVaultDb();
    const tx = db.transaction([STORE_META], 'readonly');
    const all = (await idbRequest(tx.objectStore(STORE_META).getAll())) as VaultEntryMeta[];
    db.close();
    return {
      count: all.length,
      totalBytes: all.reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
    };
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}
