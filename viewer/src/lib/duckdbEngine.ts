import * as duckdb from '@duckdb/duckdb-wasm';
import duckdb_wasm from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url';
import mvp_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url';
import duckdb_wasm_eh from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import eh_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';

import {
  CACHE_SCHEMA_VERSION,
  findCacheByName,
  findLatestCacheByUrl,
  readCache,
  writeCache,
} from './cacheStore';
import {
  fetchWithThreddsProxy,
  scanConfiguredThreddsCatalogs,
  sortDiscoveredCatalogs,
  type DiscoveredCatalog,
} from './threddsScanner';
import { toCatalogUrl } from './urlState';
import type {
  CatalogMeta,
  ColumnKind,
  ColumnMeta,
  FacetResult,
  FacetValue,
  FilterState,
  LoadProgress,
  QueryStats,
  SourceFormat,
  TablePage,
} from '../types';

const CMIP6_FACET_PRIORITY = [
  'activity_id',
  'institution_id',
  'source_id',
  'experiment_id',
  'table_id',
  'variable_id',
  'member_id',
  'grid_label',
  'version',
  'init_year',
  'latest',
  'climatology',
  'project',
];

const PATH_COLUMN_NAMES = new Set([
  'path',
  'uri',
  'file',
  'filepath',
  'filename',
  'zstore',
  'url',
]);
const PERIOD_START_NAMES = new Set([
  'period_start',
  'start_date',
  'time_start',
  'date_start',
  'time_range_start',
]);
const PERIOD_END_NAMES = new Set([
  'period_end',
  'end_date',
  'time_end',
  'date_end',
  'time_range_end',
]);
const NUMERIC_FACET_NAMES = new Set(['init_year', 'year', 'start_year', 'end_year']);

export function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function toNum(v: unknown): number {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  if (v === null || v === undefined) return 0;
  return Number(v);
}

function normalizeYearBound(val: string, edge: 'start' | 'end'): string {
  const t = val.trim();
  if (/^\d{1,4}$/.test(t)) {
    const padded = t.padStart(4, '0');
    return edge === 'start' ? `${padded}-01-01T00:00:00` : `${padded}-12-31T23:59:59`;
  }
  return t;
}

async function sniffCsvFormat(file: Blob): Promise<SourceFormat> {
  const slice = file.slice(0, 2);
  const bytes = new Uint8Array(await slice.arrayBuffer());
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return 'gzip-csv';
  }
  return 'csv';
}

export type ServerCatalogEntry = DiscoveredCatalog;

export interface CatalogDiscoveryResult {
  catalogs: ServerCatalogEntry[];
  threddsErrors: { url: string; message: string }[];
}

const FALLBACK_CATALOG_CANDIDATES = ['CMIP6.csv.gz', 'CMIP6-half.csv.gz'];

/**
 * Discovers catalogs from:
 * 1. Local server manifest `./catalogs.json` (auto-generated in Vite dev/preview,
 *    or optional static JSON on Nginx/GitHub Pages/S3)
 * 2. Configured THREDDS catalog URL(s) (`VITE_THREDDS_CATALOG_URL` / `./config.json`)
 * 3. Lightweight HEAD probes for common local filenames if neither 1 nor 2 returned entries
 *
 * Never downloads any `.csv.gz` file — only lists metadata for on-demand caching.
 */
export async function discoverServerCatalogs(): Promise<CatalogDiscoveryResult> {
  const localFound: ServerCatalogEntry[] = [];
  let hasPrebuiltEntries = false;

  try {
    const resp = await fetch('./catalogs.json', { cache: 'no-cache' });
    if (resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('json') || contentType.includes('text/plain')) {
        const raw = (await resp.json()) as unknown;
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (typeof item === 'string' && item.trim()) {
              const { url, name } = toCatalogUrl(item);
              localFound.push({ name, url, kind: 'raw', source: 'local' });
            } else if (item && typeof item === 'object' && 'name' in item) {
              const obj = item as {
                name?: unknown;
                url?: unknown;
                metaUrl?: unknown;
                downloadUrl?: unknown;
                catalogJsonPath?: unknown;
                kind?: unknown;
                sizeBytes?: unknown;
                sourceSizeBytes?: unknown;
                totalFiles?: unknown;
                totalDatasets?: unknown;
              };
              const name = String(obj.name || '').trim();
              if (!name) continue;
              const isPrebuilt = obj.kind === 'prebuilt' && typeof obj.metaUrl === 'string';
              if (isPrebuilt) hasPrebuiltEntries = true;
              const url =
                typeof obj.url === 'string' && obj.url.trim()
                  ? obj.url.trim()
                  : `./${encodeURIComponent(name)}`;
              localFound.push({
                name,
                url,
                metaUrl: isPrebuilt ? String(obj.metaUrl) : undefined,
                downloadUrl: typeof obj.downloadUrl === 'string' ? obj.downloadUrl : undefined,
                catalogJsonPath: typeof obj.catalogJsonPath === 'string' ? obj.catalogJsonPath : undefined,
                kind: isPrebuilt ? 'prebuilt' : 'raw',
                sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : undefined,
                sourceSizeBytes:
                  typeof obj.sourceSizeBytes === 'number' ? obj.sourceSizeBytes : undefined,
                totalFiles: typeof obj.totalFiles === 'number' ? obj.totalFiles : undefined,
                totalDatasets:
                  typeof obj.totalDatasets === 'number' ? obj.totalDatasets : undefined,
                source: isPrebuilt ? 'prebuilt' : 'local',
              });
            }
          }
        }
      }
    }
  } catch {
    // No catalogs.json manifest
  }

  // If build-time prebuilt indexes exist (from `npm run sync-thredds` in CI), skip
  // live browser-side THREDDS scanning so Pages never triggers CORS errors.
  const threddsRes = hasPrebuiltEntries
    ? { catalogs: [] as ServerCatalogEntry[], errors: [] as { url: string; message: string }[] }
    : await scanConfiguredThreddsCatalogs();

  // Only probe fallback local filenames if neither catalogs.json nor THREDDS found anything
  if (localFound.length === 0 && threddsRes.catalogs.length === 0) {
    await Promise.all(
      FALLBACK_CATALOG_CANDIDATES.map(async (name) => {
        const url = `./${encodeURIComponent(name)}`;
        try {
          const head = await fetch(url, { method: 'HEAD' });
          if (head.ok) {
            const len = Number(head.headers.get('content-length') || 0);
            localFound.push({
              name,
              url,
              kind: 'raw',
              sizeBytes: len > 0 ? len : undefined,
              source: 'local',
            });
          }
        } catch {
          // ignore
        }
      }),
    );
  }

  // Merge prebuilt + THREDDS + local catalogs cleanly (deduplicating by URL)
  const merged: ServerCatalogEntry[] = [];
  const seenUrls = new Set<string>();
  for (const entry of [
    ...sortDiscoveredCatalogs(threddsRes.catalogs),
    ...sortDiscoveredCatalogs(localFound),
  ]) {
    if (!seenUrls.has(entry.url)) {
      seenUrls.add(entry.url);
      merged.push(entry);
    }
  }

  return {
    catalogs: merged,
    threddsErrors: threddsRes.errors,
  };
}

export interface ExplorerQueryResult {
  stats: QueryStats;
  facets: Record<string, FacetResult>;
  table: TablePage;
}

class CatalogDuckDBEngine {
  private db: duckdb.AsyncDuckDB | null = null;
  private conn: duckdb.AsyncDuckDBConnection | null = null;
  private initPromise: Promise<void> | null = null;
  private currentMeta: CatalogMeta | null = null;
  private sourceVirtualName = 'catalog_source.csv.gz';

  async init(): Promise<void> {
    if (this.db && this.conn) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const resolveUrl = (u: string) => new URL(u, window.location.href).href;

      const MANUAL_BUNDLES: duckdb.DuckDBBundles = {
        mvp: {
          mainModule: resolveUrl(duckdb_wasm),
          mainWorker: resolveUrl(mvp_worker),
        },
        eh: {
          mainModule: resolveUrl(duckdb_wasm_eh),
          mainWorker: resolveUrl(eh_worker),
        },
      };

      const bundle = await duckdb.selectBundle(MANUAL_BUNDLES);
      const worker = new Worker(bundle.mainWorker!, { type: 'module' });
      const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
      const db = new duckdb.AsyncDuckDB(logger, worker);
      await db.instantiate(bundle.mainModule, bundle.pthreadWorker);

      const conn = await db.connect();
      await conn.query(`SET preserve_insertion_order = false;`);

      this.db = db;
      this.conn = conn;
    })();

    return this.initPromise;
  }

  getMeta(): CatalogMeta | null {
    return this.currentMeta;
  }

  private sourceReadExpr(meta: CatalogMeta): string {
    const compression = meta.sourceFormat === 'gzip-csv' ? 'gzip' : 'none';
    return `read_csv(${quoteLiteral(this.sourceVirtualName)}, auto_detect=true, all_varchar=true, header=true, strict_mode=false, compression=${quoteLiteral(compression)})`;
  }

  private async runRows(sql: string): Promise<Record<string, unknown>[]> {
    if (!this.conn) throw new Error('DuckDB non initialisé');
    const res = await this.conn.query(sql);
    return res.toArray().map((row) => row.toJSON() as Record<string, unknown>);
  }

  private async mountCachedIndex(
    meta: CatalogMeta,
    datasetsFile: File,
    sourceFile: File | null,
  ): Promise<void> {
    if (!this.db || !this.conn) throw new Error('DuckDB non initialisé');

    for (const fname of [
      'datasets.csv.gz',
      'datasets.csv',
      'catalog_source.csv.gz',
      'catalog_source.csv',
    ]) {
      try {
        await this.db.dropFile(fname);
      } catch {
        // ignore
      }
    }

    const dsFormat = await sniffCsvFormat(datasetsFile);
    const dsVirtualName = dsFormat === 'gzip-csv' ? 'datasets.csv.gz' : 'datasets.csv';
    const dsCompression = dsFormat === 'gzip-csv' ? 'gzip' : 'none';

    await this.db.registerFileHandle(
      dsVirtualName,
      datasetsFile,
      duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
      true,
    );

    if (sourceFile) {
      const virtualSrc =
        meta.sourceFormat === 'gzip-csv' ? 'catalog_source.csv.gz' : 'catalog_source.csv';
      this.sourceVirtualName = virtualSrc;
      await this.db.registerFileHandle(
        virtualSrc,
        sourceFile,
        duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
        true,
      );
    }

    const colSpecEntries = [
      ...meta.facetColumns.map((c) => `${quoteLiteral(c)}: 'VARCHAR'`),
      `'__file_count': 'BIGINT'`,
      `'__min_start': 'VARCHAR'`,
      `'__max_end': 'VARCHAR'`,
    ];

    await this.conn.query(`
      CREATE OR REPLACE TABLE datasets AS
      SELECT * FROM read_csv(
        ${quoteLiteral(dsVirtualName)},
        auto_detect=false,
        header=true,
        delim=',',
        quote='"',
        escape='"',
        compression=${quoteLiteral(dsCompression)},
        columns={${colSpecEntries.join(', ')}}
      );
    `);

    try {
      await this.db.dropFile(dsVirtualName);
    } catch {
      // ignore
    }

    this.currentMeta = { ...meta, hasRawSource: sourceFile !== null };
  }

  async loadPrebuiltIndex(
    entry: ServerCatalogEntry,
    onProgress?: (p: LoadProgress) => void,
    forceRebuild = false,
  ): Promise<CatalogMeta> {
    await this.init();
    if (!entry.metaUrl) {
      throw new Error(`Métadonnées pré-indexées manquantes pour ${entry.name}`);
    }

    onProgress?.({
      stage: 'checking-cache',
      message: `Vérification de l’index ${entry.name}…`,
      percent: 10,
    });

    const metaResp = await fetch(entry.metaUrl, { cache: 'no-cache' });
    if (!metaResp.ok) {
      throw new Error(`Impossible de charger ${entry.metaUrl} (HTTP ${metaResp.status})`);
    }
    const remoteMeta = (await metaResp.json()) as CatalogMeta;
    const normalizedMeta: CatalogMeta = {
      ...remoteMeta,
      hasRawSource: false,
      sourceUrl: entry.url,
      downloadUrl: entry.downloadUrl ?? remoteMeta.downloadUrl,
    };

    if (!forceRebuild) {
      const cached = await readCache(normalizedMeta.cacheKey);
      if (cached) {
        onProgress?.({
          stage: 'loading-cache',
          message: 'Index déjà en cache — ouverture instantanée…',
          percent: 65,
          detail: `${cached.meta.totalFiles.toLocaleString('fr-FR')} fichiers`,
        });
        const t0 = performance.now();
        await this.mountCachedIndex(cached.meta, cached.datasetsFile, null);
        const ms = Math.round(performance.now() - t0);
        onProgress?.({
          stage: 'ready',
          message: `Prêt depuis le cache en ${ms} ms`,
          percent: 100,
        });
        return { ...cached.meta, hasRawSource: false };
      }
    }

    onProgress?.({
      stage: 'downloading',
      message: `Téléchargement de l’index compact ${entry.name}…`,
      percent: 25,
      detail: entry.sizeBytes
        ? `${(entry.sizeBytes / (1024 * 1024)).toFixed(2)} Mo (au lieu du CSV complet)`
        : undefined,
    });

    const resp = await fetch(entry.url);
    if (!resp.ok) {
      throw new Error(`Impossible de télécharger l'index ${entry.name} (HTTP ${resp.status})`);
    }

    const totalBytes = Number(resp.headers.get('content-length') || entry.sizeBytes || 0);
    const chunks: Uint8Array[] = [];
    let received = 0;

    if (resp.body) {
      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          const pct = totalBytes > 0 ? Math.min(72, 25 + (received / totalBytes) * 47) : 50;
          onProgress?.({
            stage: 'downloading',
            message: `Téléchargement de l’index ${entry.name}…`,
            percent: Math.round(pct),
            detail: `${(received / (1024 * 1024)).toFixed(2)} Mo`,
          });
        }
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer());
      chunks.push(buf);
      received = buf.byteLength;
    }

    const combined = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }

    onProgress?.({
      stage: 'saving-cache',
      message: 'Mise en cache locale (OPFS) et chargement DuckDB…',
      percent: 82,
    });

    normalizedMeta.indexBytes = combined.byteLength;
    const backend = await writeCache(normalizedMeta.cacheKey, normalizedMeta, combined, null);
    normalizedMeta.cachedIn = backend;

    const cachedAfter = await readCache(normalizedMeta.cacheKey);
    const dsFile =
      cachedAfter?.datasetsFile ??
      new File([combined.buffer], 'datasets.csv.gz', { type: 'application/gzip' });

    const t0 = performance.now();
    await this.mountCachedIndex(normalizedMeta, dsFile, null);
    const ms = Math.round(performance.now() - t0);

    onProgress?.({
      stage: 'ready',
      message: `Chargé et mis en cache (${backend.toUpperCase()}) en ${ms} ms`,
      percent: 100,
    });
    return normalizedMeta;
  }

  async loadFromCacheKey(
    cacheKey: string,
    onProgress?: (p: LoadProgress) => void,
  ): Promise<CatalogMeta | null> {
    await this.init();
    onProgress?.({
      stage: 'loading-cache',
      message: 'Chargement instantané depuis le cache local…',
      percent: 45,
    });
    const cached = await readCache(cacheKey);
    if (!cached) return null;

    const t0 = performance.now();
    await this.mountCachedIndex(cached.meta, cached.datasetsFile, cached.sourceFile);
    const ms = Math.round(performance.now() - t0);
    onProgress?.({
      stage: 'ready',
      message: `Chargé depuis le cache (${cached.meta.cachedIn.toUpperCase()}) en ${ms} ms`,
      percent: 100,
    });
    return cached.meta;
  }

  async loadFromUrl(
    url: string,
    sourceName: string,
    onProgress?: (p: LoadProgress) => void,
    forceRebuild = false,
  ): Promise<CatalogMeta> {
    await this.init();

    onProgress?.({
      stage: 'checking-cache',
      message: 'Vérification du cache local…',
      percent: 5,
      detail: sourceName,
    });

    let contentLength = 0;
    let etag = '';
    let lastModified = '';
    let headOk = false;

    try {
      const head = await fetchWithThreddsProxy(url, { method: 'HEAD' });
      if (head.ok) {
        headOk = true;
        contentLength = Number(head.headers.get('content-length') || 0);
        etag = head.headers.get('etag') || '';
        lastModified = head.headers.get('last-modified') || '';
      }
    } catch {
      // Offline or HEAD blocked
    }

    const cacheKey = headOk
      ? `url:${url}|sz:${contentLength}|et:${etag}|lm:${lastModified}`
      : `url:${url}`;

    if (!forceRebuild) {
      const exactCached = await readCache(cacheKey);
      if (exactCached) {
        onProgress?.({
          stage: 'loading-cache',
          message: 'Catalogue trouvé en cache — ouverture instantanée…',
          percent: 65,
          detail: `${exactCached.meta.totalFiles.toLocaleString('fr-FR')} fichiers · index ${(exactCached.meta.indexBytes / (1024 * 1024)).toFixed(2)} Mo`,
        });
        const t0 = performance.now();
        await this.mountCachedIndex(
          exactCached.meta,
          exactCached.datasetsFile,
          exactCached.sourceFile,
        );
        const ms = Math.round(performance.now() - t0);
        onProgress?.({
          stage: 'ready',
          message: `Prêt depuis le cache en ${ms} ms`,
          percent: 100,
        });
        return exactCached.meta;
      }

      // If HEAD succeeded, check if the exact same file (name + byte size) is already cached
      // (e.g. previously dropped locally from disk)
      if (headOk && contentLength > 0) {
        const sameFileCached = await findCacheByName(sourceName, contentLength);
        if (sameFileCached) {
          onProgress?.({
            stage: 'loading-cache',
            message: 'Fichier identique trouvé en cache — ouverture instantanée…',
            percent: 65,
            detail: `${sameFileCached.meta.totalFiles.toLocaleString('fr-FR')} fichiers`,
          });
          const t0 = performance.now();
          await this.mountCachedIndex(
            sameFileCached.meta,
            sameFileCached.datasetsFile,
            sameFileCached.sourceFile,
          );
          const ms = Math.round(performance.now() - t0);
          onProgress?.({
            stage: 'ready',
            message: `Prêt depuis le cache en ${ms} ms`,
            percent: 100,
          });
          return sameFileCached.meta;
        }
      }

      // If server file is absent (404) or offline, fall back to cached catalog by URL or filename
      if (!headOk) {
        const fallbackCached =
          (await findLatestCacheByUrl(url)) ?? (await findCacheByName(sourceName));
        if (fallbackCached) {
          onProgress?.({
            stage: 'loading-cache',
            message: 'Ouverture depuis le cache local…',
            percent: 70,
            detail: fallbackCached.meta.sourceName,
          });
          await this.mountCachedIndex(
            fallbackCached.meta,
            fallbackCached.datasetsFile,
            fallbackCached.sourceFile,
          );
          onProgress?.({ stage: 'ready', message: 'Prêt depuis le cache local', percent: 100 });
          return fallbackCached.meta;
        }
      }
    }

    // Cold download (1st visit ONLY)
    onProgress?.({
      stage: 'downloading',
      message: `Téléchargement de ${sourceName} (1ère fois uniquement)…`,
      percent: 10,
    });

    const resp = await fetchWithThreddsProxy(url);
    if (!resp.ok) {
      throw new Error(
        `Impossible de télécharger ${sourceName} (HTTP ${resp.status}). Déposez votre fichier .csv.gz manuellement.`,
      );
    }

    const totalBytes = Number(resp.headers.get('content-length') || contentLength || 0);
    const chunks: BlobPart[] = [];
    let received = 0;

    if (resp.body) {
      const reader = resp.body.getReader();
      let lastReport = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          const now = performance.now();
          if (now - lastReport > 120) {
            lastReport = now;
            const dlPct = totalBytes > 0 ? Math.min(35, 10 + (received / totalBytes) * 25) : 22;
            const mbDone = (received / (1024 * 1024)).toFixed(1);
            const mbTot = totalBytes > 0 ? ` / ${(totalBytes / (1024 * 1024)).toFixed(1)} Mo` : '';
            onProgress?.({
              stage: 'downloading',
              message: `Téléchargement de ${sourceName}…`,
              percent: Math.round(dlPct),
              detail: `${mbDone} Mo${mbTot}`,
            });
          }
        }
      }
    } else {
      const buf = await resp.arrayBuffer();
      chunks.push(buf);
      received = buf.byteLength;
    }

    const file = new File(chunks, sourceName, { type: 'application/octet-stream' });
    const finalKey = cacheKey || `url:${url}|sz:${received}`;

    return this.ingestCsvFile(
      file,
      {
        cacheKey: finalKey,
        sourceName,
        sourceType: 'url',
        sourceUrl: url,
      },
      onProgress,
    );
  }

  async loadFromLocalFile(
    file: File,
    onProgress?: (p: LoadProgress) => void,
    forceRebuild = false,
  ): Promise<CatalogMeta> {
    await this.init();
    const cacheKey = `file:${file.name}|sz:${file.size}|lm:${file.lastModified}`;

    if (!forceRebuild) {
      onProgress?.({
        stage: 'checking-cache',
        message: 'Vérification du cache pour ce fichier…',
        percent: 15,
      });
      const cached = await readCache(cacheKey);
      if (cached) {
        onProgress?.({
          stage: 'loading-cache',
          message: 'Fichier déjà indexé en cache — chargement instantané…',
          percent: 70,
        });
        const t0 = performance.now();
        await this.mountCachedIndex(cached.meta, cached.datasetsFile, cached.sourceFile);
        const ms = Math.round(performance.now() - t0);
        onProgress?.({
          stage: 'ready',
          message: `Chargé depuis le cache en ${ms} ms`,
          percent: 100,
        });
        return cached.meta;
      }
    }

    return this.ingestCsvFile(
      file,
      {
        cacheKey,
        sourceName: file.name,
        sourceType: 'file',
      },
      onProgress,
    );
  }

  private async ingestCsvFile(
    file: File,
    sourceInfo: {
      cacheKey: string;
      sourceName: string;
      sourceType: 'url' | 'file';
      sourceUrl?: string;
    },
    onProgress?: (p: LoadProgress) => void,
  ): Promise<CatalogMeta> {
    if (!this.db || !this.conn) throw new Error('DuckDB non initialisé');

    const format = await sniffCsvFormat(file);
    const virtualSrc = format === 'gzip-csv' ? 'catalog_source.csv.gz' : 'catalog_source.csv';
    this.sourceVirtualName = virtualSrc;
    const compression = format === 'gzip-csv' ? 'gzip' : 'none';

    for (const f of ['catalog_source.csv.gz', 'catalog_source.csv', 'datasets_tmp.csv.gz']) {
      try {
        await this.db.dropFile(f);
      } catch {
        // ignore
      }
    }

    await this.db.registerFileHandle(
      virtualSrc,
      file,
      duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
      true,
    );

    const readCsvSql = `read_csv(${quoteLiteral(virtualSrc)}, auto_detect=true, all_varchar=true, header=true, strict_mode=false, compression=${quoteLiteral(compression)})`;

    // Step 1: Detect header columns cleanly (reads only first few KB!)
    onProgress?.({
      stage: 'parsing-csv',
      message: 'Analyse du schéma et indexation en streaming (1ère fois uniquement)…',
      percent: 42,
      detail: `${(file.size / (1024 * 1024)).toFixed(1)} Mo — sans matérialiser les chemins en RAM`,
    });

    const descRows = await this.runRows(`DESCRIBE SELECT * FROM ${readCsvSql} LIMIT 1;`);
    const colNames = descRows.map((r) => String(r.column_name));

    // Classify columns by name first so we NEVER group by high-cardinality path / period columns
    const pathColumn = colNames.find((c) => PATH_COLUMN_NAMES.has(c.toLowerCase())) ?? null;
    const periodStartColumn =
      colNames.find((c) => PERIOD_START_NAMES.has(c.toLowerCase())) ?? null;
    const periodEndColumn =
      colNames.find((c) => PERIOD_END_NAMES.has(c.toLowerCase())) ?? null;

    const rawFacetCols = colNames.filter(
      (c) => c !== pathColumn && c !== periodStartColumn && c !== periodEndColumn,
    );

    const facetColumns = [...rawFacetCols].sort((a, b) => {
      const ia = CMIP6_FACET_PRIORITY.indexOf(a);
      const ib = CMIP6_FACET_PRIORITY.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return rawFacetCols.indexOf(a) - rawFacetCols.indexOf(b);
    });

    // Step 2: Stream CSV.gz DIRECTLY into compact aggregated `datasets` table!
    // Scales effortlessly to 7M+ rows with minimal RAM (~50-150 MB instead of 2+ GB)
    const selectFacets = facetColumns.map(quoteIdent).join(', ');
    const minStartExpr = periodStartColumn
      ? `MIN(${quoteIdent(periodStartColumn)}) AS __min_start`
      : `NULL::VARCHAR AS __min_start`;
    const maxEndExpr = periodEndColumn
      ? `MAX(${quoteIdent(periodEndColumn)}) AS __max_end`
      : `NULL::VARCHAR AS __max_end`;
    const orderCols = facetColumns.slice(0, 5).map(quoteIdent).join(', ');

    if (facetColumns.length > 0) {
      await this.conn.query(`
        CREATE OR REPLACE TABLE datasets AS
        SELECT
          ${selectFacets},
          COUNT(*)::BIGINT AS __file_count,
          ${minStartExpr},
          ${maxEndExpr}
        FROM ${readCsvSql}
        GROUP BY ${selectFacets}
        ${orderCols ? `ORDER BY ${orderCols}` : ''};
      `);
    } else {
      await this.conn.query(`
        CREATE OR REPLACE TABLE datasets AS
        SELECT
          COUNT(*)::BIGINT AS __file_count,
          ${minStartExpr},
          ${maxEndExpr}
        FROM ${readCsvSql};
      `);
    }

    // Step 3: Profile column cardinalities & boolean/numeric types from the tiny in-memory `datasets` table (takes ~30ms!)
    onProgress?.({
      stage: 'building-index',
      message: 'Profilage des facettes et compression de l’index…',
      percent: 76,
    });

    const statExprs = [
      'COALESCE(SUM(__file_count), 0)::BIGINT AS __total_files',
      'COUNT(*)::BIGINT AS __total_datasets',
      ...facetColumns.flatMap((c, i) => [
        `COUNT(DISTINCT ${quoteIdent(c)})::BIGINT AS __d_${i}`,
        `SUM(CASE WHEN ${quoteIdent(c)} IS NOT NULL AND ${quoteIdent(c)} != '' THEN __file_count ELSE 0 END)::BIGINT AS __c_${i}`,
      ]),
    ];

    const statsRows = await this.runRows(`SELECT ${statExprs.join(', ')} FROM datasets;`);
    const totalFiles = toNum(statsRows[0]?.__total_files);
    const totalDatasets = toNum(statsRows[0]?.__total_datasets);

    const columns: ColumnMeta[] = [];
    for (const name of colNames) {
      if (name === pathColumn) {
        columns.push({ name, kind: 'path', distinctCount: totalFiles, nonNullCount: totalFiles });
        continue;
      }
      if (name === periodStartColumn) {
        columns.push({
          name,
          kind: 'period_start',
          distinctCount: 0,
          nonNullCount: totalFiles,
        });
        continue;
      }
      if (name === periodEndColumn) {
        columns.push({
          name,
          kind: 'period_end',
          distinctCount: 0,
          nonNullCount: totalFiles,
        });
        continue;
      }

      const idx = facetColumns.indexOf(name);
      const distinctCount = idx >= 0 ? toNum(statsRows[0]?.[`__d_${idx}`]) : 0;
      const nonNullCount = idx >= 0 ? toNum(statsRows[0]?.[`__c_${idx}`]) : 0;
      const low = name.toLowerCase();

      let kind: ColumnKind = 'facet';
      if (NUMERIC_FACET_NAMES.has(low)) {
        kind = 'numeric_facet';
      } else if (distinctCount > 0 && distinctCount <= 3) {
        const sampleRows = await this.runRows(
          `SELECT DISTINCT ${quoteIdent(name)} AS v FROM datasets WHERE ${quoteIdent(name)} IS NOT NULL AND ${quoteIdent(name)} != '' LIMIT 5;`,
        );
        const vals = sampleRows.map((r) => String(r.v).toLowerCase());
        if (vals.length > 0 && vals.every((v) => v === 'true' || v === 'false')) {
          kind = 'boolean';
        }
      }

      columns.push({ name, kind, distinctCount, nonNullCount });
    }

    // Step 4: Export compact gzipped dataset index (~1.2 MB for 2M rows!) and save BOTH to OPFS ONCE AND FOR ALL
    onProgress?.({
      stage: 'saving-cache',
      message: 'Enregistrement définitif dans le cache navigateur (OPFS)…',
      percent: 88,
      detail: `${totalFiles.toLocaleString('fr-FR')} fichiers · ${totalDatasets.toLocaleString('fr-FR')} datasets`,
    });

    await this.conn.query(
      `COPY datasets TO 'datasets_tmp.csv.gz' (FORMAT CSV, HEADER true, COMPRESSION GZIP);`,
    );
    const datasetsBytes = await this.db.copyFileToBuffer('datasets_tmp.csv.gz');
    await this.db.dropFile('datasets_tmp.csv.gz');

    const meta: CatalogMeta = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      cacheKey: sourceInfo.cacheKey,
      sourceName: sourceInfo.sourceName,
      sourceType: sourceInfo.sourceType,
      sourceFormat: format,
      sourceUrl: sourceInfo.sourceUrl,
      sourceSizeBytes: file.size,
      totalFiles,
      totalDatasets,
      columns,
      facetColumns,
      pathColumn,
      periodStartColumn,
      periodEndColumn,
      createdAt: Date.now(),
      indexBytes: datasetsBytes.byteLength,
      cachedIn: 'memory',
    };

    const backend = await writeCache(sourceInfo.cacheKey, meta, datasetsBytes, file);
    meta.cachedIn = backend;

    // Re-bind source handle to OPFS File (frees original download Blob from JS RAM!)
    const cached = await readCache(sourceInfo.cacheKey);
    if (cached) {
      try {
        await this.db.dropFile(virtualSrc);
      } catch {
        // ignore
      }
      await this.db.registerFileHandle(
        virtualSrc,
        cached.sourceFile,
        duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
        true,
      );
    }

    this.currentMeta = meta;

    onProgress?.({
      stage: 'ready',
      message: `Indexé et mis en cache (${backend.toUpperCase()})`,
      percent: 100,
    });

    return meta;
  }

  private buildWhereClauses(
    filters: FilterState,
    meta: CatalogMeta,
    options: { excludeColumn?: string; useAggTable: boolean },
  ): string {
    const clauses: string[] = [];

    for (const [col, vals] of Object.entries(filters.facets)) {
      if (col === options.excludeColumn) continue;
      if (!vals || vals.length === 0) continue;
      if (!meta.facetColumns.includes(col)) continue;

      const list = vals.map((v) => quoteLiteral(v)).join(', ');
      clauses.push(`${quoteIdent(col)} IN (${list})`);
    }

    if (options.useAggTable) {
      if (meta.hasRawSource === false) {
        if (filters.yearFrom.trim() && meta.periodEndColumn) {
          const bound = normalizeYearBound(filters.yearFrom, 'start');
          clauses.push(`"__max_end" >= ${quoteLiteral(bound)}`);
        }
        if (filters.yearTo.trim() && meta.periodStartColumn) {
          const bound = normalizeYearBound(filters.yearTo, 'end');
          clauses.push(`"__min_start" <= ${quoteLiteral(bound)}`);
        }
      }
    } else {
      const pathTrim = filters.pathQuery.trim();
      if (pathTrim && meta.pathColumn) {
        if (filters.pathRegex) {
          clauses.push(
            `regexp_matches(COALESCE(${quoteIdent(meta.pathColumn)}, ''), ${quoteLiteral(pathTrim)})`,
          );
        } else {
          const escapedLike = pathTrim
            .replace(/\\/g, '\\\\')
            .replace(/%/g, '\\%')
            .replace(/_/g, '\\_');
          clauses.push(
            `${quoteIdent(meta.pathColumn)} ILIKE ${quoteLiteral(`%${escapedLike}%`)} ESCAPE '\\'`,
          );
        }
      }

      if (filters.yearFrom.trim() && meta.periodEndColumn) {
        const bound = normalizeYearBound(filters.yearFrom, 'start');
        clauses.push(`${quoteIdent(meta.periodEndColumn)} >= ${quoteLiteral(bound)}`);
      }
      if (filters.yearTo.trim() && meta.periodStartColumn) {
        const bound = normalizeYearBound(filters.yearTo, 'end');
        clauses.push(`${quoteIdent(meta.periodStartColumn)} <= ${quoteLiteral(bound)}`);
      }
    }

    return clauses.length > 0 ? clauses.join(' AND ') : '1=1';
  }

  private buildFilteredCte(
    filters: FilterState,
    meta: CatalogMeta,
    options: { excludeColumn?: string; useAggTable: boolean },
  ): string {
    const sourceTable = options.useAggTable ? 'datasets' : this.sourceReadExpr(meta);
    const whereSql = this.buildWhereClauses(filters, meta, options);

    const reqCols = filters.requireAllOn.filter((c) => meta.facetColumns.includes(c));
    if (reqCols.length === 0) {
      return `SELECT * FROM ${sourceTable} WHERE ${whereSql}`;
    }

    const queriedCols = Object.entries(filters.facets).filter(
      ([col, vals]) =>
        col !== options.excludeColumn &&
        vals.length > 0 &&
        meta.facetColumns.includes(col) &&
        !reqCols.includes(col),
    );

    if (queriedCols.length === 0) {
      return `SELECT * FROM ${sourceTable} WHERE ${whereSql}`;
    }

    const expectedCombos = queriedCols.reduce((acc, [, vals]) => acc * vals.length, 1);
    const reqIdentList = reqCols.map(quoteIdent).join(', ');
    const comboExpr =
      queriedCols.length === 1
        ? quoteIdent(queriedCols[0][0])
        : `(${queriedCols.map(([c]) => quoteIdent(c)).join(', ')})`;

    const joinCond = reqCols
      .map((c) => `b.${quoteIdent(c)} IS NOT DISTINCT FROM g.${quoteIdent(c)}`)
      .join(' AND ');

    return `
      SELECT b.*
      FROM (SELECT * FROM ${sourceTable} WHERE ${whereSql}) b
      SEMI JOIN (
        SELECT ${reqIdentList}
        FROM ${sourceTable}
        WHERE ${whereSql}
        GROUP BY ${reqIdentList}
        HAVING COUNT(DISTINCT ${comboExpr}) = ${expectedCombos}
      ) g ON ${joinCond}
    `;
  }

  async queryExplorer(
    filters: FilterState,
    options: {
      viewMode: 'datasets' | 'files';
      page: number;
      pageSize: number;
      sortColumn: string | null;
      sortDir: 'asc' | 'desc';
      facetLimit?: number;
      facetSearchTerms?: Record<string, string>;
    },
  ): Promise<ExplorerQueryResult> {
    if (!this.conn || !this.currentMeta) {
      throw new Error('Aucun catalogue chargé');
    }

    const t0 = performance.now();
    const meta = this.currentMeta;
    const facetLimit = options.facetLimit ?? 80;

    const hasRaw = meta.hasRawSource !== false;
    const effectiveViewMode = hasRaw ? options.viewMode : 'datasets';

    const needsFullCatalog =
      hasRaw &&
      Boolean(filters.pathQuery.trim() || filters.yearFrom.trim() || filters.yearTo.trim());
    const useAggTable = !needsFullCatalog;

    const baseCteSql = this.buildFilteredCte(filters, meta, { useAggTable });

    // 1. Summary KPIs
    const hasSource = meta.facetColumns.includes('source_id');
    const hasVar = meta.facetColumns.includes('variable_id');
    const hasExp = meta.facetColumns.includes('experiment_id');

    const filesExpr = useAggTable ? 'COALESCE(SUM(__file_count), 0)::BIGINT' : 'COUNT(*)::BIGINT';
    const dsetsExpr = useAggTable
      ? 'COUNT(*)::BIGINT'
      : meta.facetColumns.length > 0
        ? `COUNT(DISTINCT (${meta.facetColumns.slice(0, 8).map(quoteIdent).join(', ')}))::BIGINT`
        : 'COUNT(*)::BIGINT';

    const kpiSql = `
      WITH base AS (${baseCteSql})
      SELECT
        ${filesExpr} AS __files,
        ${dsetsExpr} AS __dsets
        ${hasSource ? `, COUNT(DISTINCT "source_id")::BIGINT AS __sources` : ''}
        ${hasVar ? `, COUNT(DISTINCT "variable_id")::BIGINT AS __vars` : ''}
        ${hasExp ? `, COUNT(DISTINCT "experiment_id")::BIGINT AS __exps` : ''}
      FROM base;
    `;
    const kpiRows = await this.runRows(kpiSql);
    const matchingFiles = toNum(kpiRows[0]?.__files);
    const matchingDatasets = toNum(kpiRows[0]?.__dsets);

    // 2. Disjunctive facets
    const facets: Record<string, FacetResult> = {};
    const filteredCols: string[] = [];
    const unfilteredCols: string[] = [];

    for (const col of meta.facetColumns) {
      if ((filters.facets[col]?.length ?? 0) > 0) {
        filteredCols.push(col);
      } else {
        unfilteredCols.push(col);
      }
    }

    const fileAgg = useAggTable ? 'SUM(__file_count)::BIGINT' : 'COUNT(*)::BIGINT';
    const dsetAgg = 'COUNT(*)::BIGINT';

    if (unfilteredCols.length > 0) {
      const unionParts = unfilteredCols.map((col) => {
        const searchTerm = (options.facetSearchTerms?.[col] ?? '').trim();
        const searchCond = searchTerm
          ? ` AND ${quoteIdent(col)} ILIKE ${quoteLiteral(`%${searchTerm.replace(/%/g, '\\%')}%`)} ESCAPE '\\'`
          : '';
        return `
          SELECT * FROM (
            SELECT
              ${quoteLiteral(col)} AS __col,
              ${quoteIdent(col)} AS __val,
              ${fileAgg} AS __files,
              ${dsetAgg} AS __dsets,
              COUNT(*) OVER()::BIGINT AS __total_distinct
            FROM base
            WHERE ${quoteIdent(col)} IS NOT NULL AND ${quoteIdent(col)} != ''${searchCond}
            GROUP BY 2
            ORDER BY __files DESC, __val ASC
            LIMIT ${facetLimit}
          )
        `;
      });

      const batchSql = `WITH base AS (${baseCteSql})\n${unionParts.join('\nUNION ALL\n')};`;
      const batchRows = await this.runRows(batchSql);

      const grouped = new Map<string, { values: FacetValue[]; totalDistinct: number }>();
      for (const col of unfilteredCols) {
        grouped.set(col, { values: [], totalDistinct: 0 });
      }
      for (const r of batchRows) {
        const col = String(r.__col);
        const bucket = grouped.get(col);
        if (!bucket) continue;
        bucket.totalDistinct = toNum(r.__total_distinct);
        bucket.values.push({
          value: String(r.__val),
          fileCount: toNum(r.__files),
          datasetCount: toNum(r.__dsets),
          selected: false,
        });
      }

      for (const col of unfilteredCols) {
        const b = grouped.get(col)!;
        facets[col] = {
          column: col,
          values: b.values,
          totalDistinct: b.totalDistinct,
          truncated: b.totalDistinct > b.values.length,
        };
      }
    }

    for (const col of filteredCols) {
      const selectedSet = new Set(filters.facets[col] ?? []);
      const disjCte = this.buildFilteredCte(filters, meta, {
        excludeColumn: col,
        useAggTable,
      });
      const searchTerm = (options.facetSearchTerms?.[col] ?? '').trim();
      const searchCond = searchTerm
        ? ` AND ${quoteIdent(col)} ILIKE ${quoteLiteral(`%${searchTerm.replace(/%/g, '\\%')}%`)} ESCAPE '\\'`
        : '';

      const selectedList = [...selectedSet].map(quoteLiteral).join(', ');
      const sql = `
        WITH base AS (${disjCte}),
        agg AS (
          SELECT
            ${quoteIdent(col)} AS __val,
            ${fileAgg} AS __files,
            ${dsetAgg} AS __dsets
          FROM base
          WHERE ${quoteIdent(col)} IS NOT NULL AND ${quoteIdent(col)} != ''${searchCond}
          GROUP BY 1
        )
        SELECT
          __val,
          __files,
          __dsets,
          COUNT(*) OVER()::BIGINT AS __total_distinct
        FROM agg
        ORDER BY
          CASE WHEN __val IN (${selectedList}) THEN 0 ELSE 1 END,
          __files DESC,
          __val ASC
        LIMIT ${Math.max(facetLimit, selectedSet.size + 40)};
      `;

      const rows = await this.runRows(sql);
      let totalDistinct = 0;
      const seenSelected = new Set<string>();
      const values: FacetValue[] = [];

      for (const r of rows) {
        totalDistinct = toNum(r.__total_distinct);
        const val = String(r.__val);
        const isSel = selectedSet.has(val);
        if (isSel) seenSelected.add(val);
        values.push({
          value: val,
          fileCount: toNum(r.__files),
          datasetCount: toNum(r.__dsets),
          selected: isSel,
        });
      }

      for (const sel of selectedSet) {
        if (!seenSelected.has(sel)) {
          values.unshift({
            value: sel,
            fileCount: 0,
            datasetCount: 0,
            selected: true,
          });
        }
      }

      facets[col] = {
        column: col,
        values,
        totalDistinct: Math.max(totalDistinct, values.length),
        truncated: totalDistinct > values.length,
      };
    }

    // 3. Paginated Table Results
    const offset = Math.max(0, (options.page - 1) * options.pageSize);
    let table: TablePage;

    if (effectiveViewMode === 'datasets') {
      const displayCols = meta.facetColumns.filter(
        (c) => c !== 'project' || meta.facetColumns.length <= 6,
      );
      const validSort =
        options.sortColumn &&
        (displayCols.includes(options.sortColumn) ||
          options.sortColumn === '__file_count' ||
          options.sortColumn === '__min_start' ||
          options.sortColumn === '__max_end')
          ? options.sortColumn
          : '__file_count';
      const dir = options.sortDir === 'asc' ? 'ASC' : 'DESC';

      if (useAggTable) {
        const selectList = [
          ...displayCols.map(quoteIdent),
          '__file_count',
          '__min_start',
          '__max_end',
        ].join(', ');
        const rows = await this.runRows(`
          WITH base AS (${baseCteSql})
          SELECT ${selectList}
          FROM base
          ORDER BY ${quoteIdent(validSort)} ${dir} NULLS LAST
          LIMIT ${options.pageSize} OFFSET ${offset};
        `);
        table = {
          columns: [...displayCols, '__file_count', '__min_start', '__max_end'],
          rows: rows.map((r) => {
            const out: Record<string, string | number | null> = {};
            for (const [k, v] of Object.entries(r)) {
              out[k] = typeof v === 'bigint' ? Number(v) : (v as string | number | null);
            }
            return out;
          }),
          totalRows: matchingDatasets,
          page: options.page,
          pageSize: options.pageSize,
        };
      } else {
        const groupCols = displayCols.map(quoteIdent).join(', ');
        const minExpr = meta.periodStartColumn
          ? `MIN(${quoteIdent(meta.periodStartColumn)}) AS __min_start`
          : `NULL::VARCHAR AS __min_start`;
        const maxExpr = meta.periodEndColumn
          ? `MAX(${quoteIdent(meta.periodEndColumn)}) AS __max_end`
          : `NULL::VARCHAR AS __max_end`;

        const rows = await this.runRows(`
          WITH base AS (${baseCteSql}),
          grouped AS (
            SELECT ${groupCols}, COUNT(*)::BIGINT AS __file_count, ${minExpr}, ${maxExpr}
            FROM base
            GROUP BY ${groupCols}
          )
          SELECT * FROM grouped
          ORDER BY ${quoteIdent(validSort)} ${dir} NULLS LAST
          LIMIT ${options.pageSize} OFFSET ${offset};
        `);

        table = {
          columns: [...displayCols, '__file_count', '__min_start', '__max_end'],
          rows: rows.map((r) => {
            const out: Record<string, string | number | null> = {};
            for (const [k, v] of Object.entries(r)) {
              out[k] = typeof v === 'bigint' ? Number(v) : (v as string | number | null);
            }
            return out;
          }),
          totalRows: matchingDatasets,
          page: options.page,
          pageSize: options.pageSize,
        };
      }
    } else {
      // File-level view streaming directly from OPFS-cached source.csv.gz (stops early at LIMIT!)
      const fileCte = this.buildFilteredCte(filters, meta, { useAggTable: false });
      const fileCols = [
        ...(meta.pathColumn ? [meta.pathColumn] : []),
        ...meta.facetColumns.slice(0, 7),
        ...(meta.periodStartColumn ? [meta.periodStartColumn] : []),
        ...(meta.periodEndColumn ? [meta.periodEndColumn] : []),
      ];
      const uniqueFileCols = [...new Set(fileCols)];
      const validSort =
        options.sortColumn && uniqueFileCols.includes(options.sortColumn)
          ? options.sortColumn
          : null;
      const dir = options.sortDir === 'asc' ? 'ASC' : 'DESC';

      const rows = await this.runRows(`
        WITH base AS (${fileCte})
        SELECT ${uniqueFileCols.map(quoteIdent).join(', ')}
        FROM base
        ${validSort ? `ORDER BY ${quoteIdent(validSort)} ${dir} NULLS LAST` : ''}
        LIMIT ${options.pageSize} OFFSET ${offset};
      `);

      table = {
        columns: uniqueFileCols,
        rows: rows.map((r) => {
          const out: Record<string, string | number | null> = {};
          for (const [k, v] of Object.entries(r)) {
            out[k] = typeof v === 'bigint' ? Number(v) : (v as string | number | null);
          }
          return out;
        }),
        totalRows: matchingFiles,
        page: options.page,
        pageSize: options.pageSize,
      };
    }

    const queryMs = Math.max(1, Math.round(performance.now() - t0));

    return {
      stats: {
        matchingFiles,
        matchingDatasets,
        queryMs,
        usedAggTable: useAggTable && effectiveViewMode === 'datasets',
        uniqueSources: hasSource ? toNum(kpiRows[0]?.__sources) : undefined,
        uniqueVariables: hasVar ? toNum(kpiRows[0]?.__vars) : undefined,
        uniqueExperiments: hasExp ? toNum(kpiRows[0]?.__exps) : undefined,
      },
      facets,
      table,
    };
  }

  buildDuckDbSqlPreview(filters: FilterState): string {
    const meta = this.currentMeta;
    const src = meta?.sourceName || 'CMIP6-half.csv.gz';
    if (!meta) {
      return `SELECT * FROM read_csv('${src}');`;
    }
    const whereSql = this.buildWhereClauses(filters, meta, { useAggTable: false });
    const reqCols = filters.requireAllOn.filter((c) => meta.facetColumns.includes(c));

    if (reqCols.length === 0) {
      return `SELECT *\nFROM read_csv('${src}')\nWHERE ${whereSql};`;
    }

    const queriedCols = Object.entries(filters.facets).filter(
      ([col, vals]) =>
        vals.length > 0 && meta.facetColumns.includes(col) && !reqCols.includes(col),
    );
    if (queriedCols.length === 0) {
      return `SELECT *\nFROM read_csv('${src}')\nWHERE ${whereSql};`;
    }

    const expectedCombos = queriedCols.reduce((acc, [, vals]) => acc * vals.length, 1);
    const reqIdentList = reqCols.map(quoteIdent).join(', ');
    const comboExpr =
      queriedCols.length === 1
        ? quoteIdent(queriedCols[0][0])
        : `(${queriedCols.map(([c]) => quoteIdent(c)).join(', ')})`;
    const joinCond = reqCols
      .map((c) => `b.${quoteIdent(c)} IS NOT DISTINCT FROM g.${quoteIdent(c)}`)
      .join(' AND ');

    return `WITH filtered AS (\n  SELECT *\n  FROM read_csv('${src}')\n  WHERE ${whereSql}\n),\nvalid_groups AS (\n  SELECT ${reqIdentList}\n  FROM filtered\n  GROUP BY ${reqIdentList}\n  HAVING COUNT(DISTINCT ${comboExpr}) = ${expectedCombos}\n)\nSELECT b.*\nFROM filtered b\nSEMI JOIN valid_groups g ON ${joinCond};`;
  }
}

export const catalogEngine = new CatalogDuckDBEngine();
