import type { CacheBackend, CatalogMeta } from '../types';

export const CACHE_SCHEMA_VERSION = 2;
const OPFS_ROOT_DIR = 'catalog-explorer-v2';
const IDB_NAME = 'catalog-explorer-cache-v2';
const IDB_STORE = 'catalogs';

export interface CachedCatalogEntry {
  meta: CatalogMeta;
  datasetsFile: File;
  sourceFile: File | null;
}

function sanitizeKey(key: string): string {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  const slug = key
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 48)
    .replace(/^_+|_+$/g, '');
  return `${slug || 'catalog'}_${hex}`;
}

async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist) {
      await navigator.storage.persist();
    }
  } catch {
    // Non-fatal
  }
}

async function getOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (!navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: true });
  } catch {
    return null;
  }
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

interface IdbRecord {
  id: string;
  meta: CatalogMeta;
  datasetsBlob: Blob;
  sourceBlob: Blob | null;
}

export async function getStorageQuota(): Promise<{ usage: number; quota: number } | null> {
  try {
    if (!navigator.storage?.estimate) return null;
    const est = await navigator.storage.estimate();
    return {
      usage: est.usage ?? 0,
      quota: est.quota ?? 0,
    };
  } catch {
    return null;
  }
}

export async function writeCache(
  cacheKey: string,
  meta: CatalogMeta,
  datasetsBytes: Uint8Array,
  sourceFile: Blob | null,
): Promise<CacheBackend> {
  await requestPersistentStorage();
  const dirId = sanitizeKey(cacheKey);
  const sourceFilename = meta.sourceFormat === 'gzip-csv' ? 'source.csv.gz' : 'source.csv';

  // 1. Primary: OPFS (streaming File handles, zero RAM duplication on reload)
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      const entryDir = await opfsRoot.getDirectoryHandle(dirId, { create: true });
      const metaToSave: CatalogMeta = {
        ...meta,
        hasRawSource: sourceFile !== null,
        cachedIn: 'opfs',
      };

      const writeOpfs = async (filename: string, payload: Uint8Array | Blob | string) => {
        const fh = await entryDir.getFileHandle(filename, { create: true });
        const writable = await fh.createWritable();
        if (typeof payload === 'string' || payload instanceof Blob) {
          await writable.write(payload);
        } else {
          const buf = payload.buffer.slice(
            payload.byteOffset,
            payload.byteOffset + payload.byteLength,
          ) as ArrayBuffer;
          await writable.write(buf);
        }
        await writable.close();
      };

      await writeOpfs('datasets.csv.gz', datasetsBytes);
      if (sourceFile) {
        await writeOpfs(sourceFilename, sourceFile);
      }
      // Commit marker written last
      await writeOpfs('meta.json', JSON.stringify(metaToSave));
      return 'opfs';
    } catch (err) {
      console.warn('OPFS write failed, falling back to IndexedDB:', err);
    }
  }

  // 2. Fallback: IndexedDB
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openIdb();
      const metaToSave: CatalogMeta = {
        ...meta,
        hasRawSource: sourceFile !== null,
        cachedIn: 'indexeddb',
      };
      const dsBuf = datasetsBytes.buffer.slice(
        datasetsBytes.byteOffset,
        datasetsBytes.byteOffset + datasetsBytes.byteLength,
      ) as ArrayBuffer;
      const record: IdbRecord = {
        id: dirId,
        meta: metaToSave,
        datasetsBlob: new Blob([dsBuf], { type: 'application/gzip' }),
        sourceBlob: sourceFile,
      };

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return 'indexeddb';
    } catch (err) {
      console.warn('IndexedDB write failed, continuing in-memory only:', err);
    }
  }

  return 'memory';
}

export async function readCache(cacheKey: string): Promise<CachedCatalogEntry | null> {
  const dirId = sanitizeKey(cacheKey);

  // 1. Try OPFS
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      const entryDir = await opfsRoot.getDirectoryHandle(dirId, { create: false });
      const metaHandle = await entryDir.getFileHandle('meta.json');
      const metaFile = await metaHandle.getFile();
      const meta = JSON.parse(await metaFile.text()) as CatalogMeta;

      if (meta.schemaVersion !== CACHE_SCHEMA_VERSION) {
        return null;
      }

      const dsHandle = await entryDir.getFileHandle('datasets.csv.gz');
      const datasetsFile = await dsHandle.getFile();

      let sourceFile: File | null = null;
      if (meta.hasRawSource !== false) {
        const sourceFilename = meta.sourceFormat === 'gzip-csv' ? 'source.csv.gz' : 'source.csv';
        try {
          const srcHandle = await entryDir.getFileHandle(sourceFilename);
          sourceFile = await srcHandle.getFile();
        } catch {
          return null;
        }
      }

      return {
        meta: { ...meta, cachedIn: 'opfs' },
        datasetsFile,
        sourceFile,
      };
    } catch {
      // Not in OPFS
    }
  }

  // 2. Try IndexedDB
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openIdb();
      const record = await new Promise<IdbRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(dirId);
        req.onsuccess = () => resolve(req.result as IdbRecord | undefined);
        req.onerror = () => reject(req.error);
      });
      db.close();

      if (record && record.meta.schemaVersion === CACHE_SCHEMA_VERSION) {
        const sourceFilename =
          record.meta.sourceFormat === 'gzip-csv' ? 'source.csv.gz' : 'source.csv';
        return {
          meta: { ...record.meta, cachedIn: 'indexeddb' },
          datasetsFile: new File([record.datasetsBlob], 'datasets.csv.gz'),
          sourceFile: record.sourceBlob ? new File([record.sourceBlob], sourceFilename) : null,
        };
      }
    } catch {
      // Ignore
    }
  }

  return null;
}

export async function listCachedCatalogs(): Promise<CatalogMeta[]> {
  const results: CatalogMeta[] = [];
  const seen = new Set<string>();

  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const [, handle] of (opfsRoot as any).entries()) {
        if (handle.kind === 'directory') {
          try {
            const mh = await handle.getFileHandle('meta.json');
            const mf = await mh.getFile();
            const meta = JSON.parse(await mf.text()) as CatalogMeta;
            if (meta.schemaVersion === CACHE_SCHEMA_VERSION && !seen.has(meta.cacheKey)) {
              seen.add(meta.cacheKey);
              results.push({ ...meta, cachedIn: 'opfs' });
            }
          } catch {
            // Incomplete entry
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openIdb();
      const records = await new Promise<IdbRecord[]>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => resolve((req.result as IdbRecord[]) ?? []);
        req.onerror = () => reject(req.error);
      });
      db.close();
      for (const r of records) {
        if (r.meta.schemaVersion === CACHE_SCHEMA_VERSION && !seen.has(r.meta.cacheKey)) {
          seen.add(r.meta.cacheKey);
          results.push({ ...r.meta, cachedIn: 'indexeddb' });
        }
      }
    } catch {
      // Ignore
    }
  }

  return results.sort((a, b) => b.createdAt - a.createdAt);
}

export async function findLatestCacheByUrl(sourceUrl: string): Promise<CachedCatalogEntry | null> {
  const all = await listCachedCatalogs();
  const match = all.find((m) => m.sourceUrl === sourceUrl);
  if (!match) return null;
  return readCache(match.cacheKey);
}

export async function findCacheByName(
  sourceName: string,
  expectedSizeBytes?: number,
): Promise<CachedCatalogEntry | null> {
  const all = await listCachedCatalogs();
  const clean = sourceName.trim().toLowerCase();
  const baseName = clean.split('/').pop() || clean;

  // Prefer exact name + byte size match if size is known
  if (expectedSizeBytes && expectedSizeBytes > 0) {
    const exact = all.find(
      (m) =>
        m.sourceName.toLowerCase() === baseName &&
        m.sourceSizeBytes === expectedSizeBytes,
    );
    if (exact) return readCache(exact.cacheKey);
  }

  const byName = all.find(
    (m) =>
      m.sourceName.toLowerCase() === baseName ||
      m.sourceUrl?.toLowerCase() === clean,
  );
  if (!byName) return null;
  return readCache(byName.cacheKey);
}

const LAST_CATALOG_KEY = 'catalog-explorer:last-active-v2';

export interface LastActiveCatalog {
  cacheKey: string;
  sourceName: string;
  sourceType: 'url' | 'file';
  sourceUrl?: string;
}

export function saveLastActiveCatalog(meta: CatalogMeta): void {
  try {
    const payload: LastActiveCatalog = {
      cacheKey: meta.cacheKey,
      sourceName: meta.sourceName,
      sourceType: meta.sourceType,
      sourceUrl: meta.sourceUrl,
    };
    localStorage.setItem(LAST_CATALOG_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage restrictions
  }
}

export function getLastActiveCatalog(): LastActiveCatalog | null {
  try {
    const raw = localStorage.getItem(LAST_CATALOG_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as LastActiveCatalog;
  } catch {
    return null;
  }
}

export async function deleteCachedCatalog(cacheKey: string): Promise<void> {
  const dirId = sanitizeKey(cacheKey);
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      await opfsRoot.removeEntry(dirId, { recursive: true });
    } catch {
      // Ignore
    }
  }

  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openIdb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(dirId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch {
      // Ignore
    }
  }
}

export async function clearAllCache(): Promise<void> {
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const [name] of (opfsRoot as any).entries()) {
        await opfsRoot.removeEntry(name, { recursive: true });
      }
    } catch {
      // Ignore
    }
  }

  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openIdb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch {
      // Ignore
    }
  }
}
