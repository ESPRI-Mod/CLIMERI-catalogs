#!/usr/bin/env node
/**
 * Build-time / CI THREDDS catalog pre-indexer.
 *
 * Scans one or more THREDDS catalog URLs (.html or .xml) from Node (no CORS
 * restrictions!), streams each discovered .csv.gz / .csv through DuckDB-WASM
 * to produce an ultra-compact aggregated facet index (~1-4 MB per catalog),
 * and writes `public/catalogs.json` + `public/prebuilt/*` ready for static
 * hosting on GitLab Pages / GitHub Pages.
 *
 * Usage:
 *   THREDDS_CATALOG_URL=https://.../catalog.html npm run sync-thredds
 *   node scripts/sync-thredds.mjs --url https://.../catalog.html
 *   node scripts/sync-thredds.mjs --local .            # pre-index local *.csv.gz files
 *   node scripts/sync-thredds.mjs --force              # rebuild even if unchanged
 */

import * as duckdb from '@duckdb/duckdb-wasm/blocking';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const CACHE_SCHEMA_VERSION = 2;
const CATALOG_EXT_RE = /\.(csv\.gz|csv)$/i;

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
const PATH_COLUMN_NAMES = new Set(['path', 'uri', 'file', 'filepath', 'filename', 'zstore', 'url']);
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

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function toNum(v) {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  return v == null ? 0 : Number(v);
}

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function loadEnvFiles() {
  const vars = {};
  for (const filename of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    const p = path.resolve(filename);
    if (!fs.existsSync(p)) continue;
    const content = fs.readFileSync(p, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      vars[key] = val;
    }
  }
  return vars;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const urls = [];
  let localDir = null;
  let force = false;
  let outDir = path.resolve('public');

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--url' && args[i + 1]) {
      urls.push(args[++i]);
    } else if (a === '--local') {
      localDir = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : '.';
    } else if (a === '--out' && args[i + 1]) {
      outDir = path.resolve(args[++i]);
    } else if (a === '--force') {
      force = true;
    }
  }

  const envFiles = loadEnvFiles();
  const envUrlRaw =
    process.env.THREDDS_CATALOG_URL ||
    process.env.VITE_THREDDS_CATALOG_URL ||
    envFiles.THREDDS_CATALOG_URL ||
    envFiles.VITE_THREDDS_CATALOG_URL ||
    '';

  if (urls.length === 0 && envUrlRaw) {
    for (const part of envUrlRaw.split(/[\n,;]+/)) {
      const t = part.trim();
      if (/^https?:\/\//i.test(t)) urls.push(t);
    }
  }

  return { urls, localDir, force, outDir };
}

function parseSizeToBytes(valueStr, units) {
  const num = Number.parseFloat(String(valueStr).trim().replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const u = (units || 'bytes').trim().toLowerCase();
  if (u.startsWith('t')) return Math.round(num * 1024 ** 4);
  if (u.startsWith('g')) return Math.round(num * 1024 ** 3);
  if (u.startsWith('m')) return Math.round(num * 1024 ** 2);
  if (u.startsWith('k')) return Math.round(num * 1024);
  return Math.round(num);
}

function toThreddsXmlUrl(inputUrl) {
  const u = new URL(inputUrl);
  if (/\.xml$/i.test(u.pathname)) return u.href;
  if (/\.html?$/i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/\.html?$/i, '.xml');
    u.search = '';
    u.hash = '';
    return u.href;
  }
  if (u.pathname.endsWith('/')) {
    u.pathname = `${u.pathname}catalog.xml`;
    u.search = '';
    u.hash = '';
    return u.href;
  }
  return null;
}

function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tagStr);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

function joinUrlPath(baseUrl, basePath, relPath) {
  const cleanBase = basePath.replace(/\/+$/, '');
  const cleanRel = relPath.replace(/^\/+/, '');
  if (/^https?:\/\//i.test(cleanBase)) return `${cleanBase}/${cleanRel}`;
  const combined = `${cleanBase}/${cleanRel}`.replace(/^\/+/, '/');
  return new URL(combined, baseUrl).href;
}

function parseThreddsXmlNode(xmlText, catalogUrl) {
  // Find HTTPServer service base
  let httpBase = '/thredds/fileServer/';
  const svcRe = /<(?:\w+:)?service\b[^>]*>/gi;
  let m;
  while ((m = svcRe.exec(xmlText)) !== null) {
    const tag = m[0];
    const svcType = getAttr(tag, 'serviceType').toLowerCase();
    const base = getAttr(tag, 'base');
    if ((svcType === 'httpserver' || svcType === 'http') && base) {
      httpBase = base;
    }
  }

  const results = [];
  const seen = new Set();

  // Match <dataset ...>...</dataset> or self-closing <dataset .../>
  const dsRe = /<(?:\w+:)?dataset\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?dataset>)/gi;
  while ((m = dsRe.exec(xmlText)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    let urlPath = getAttr(attrs, 'urlPath');
    const rawName = getAttr(attrs, 'name').trim();

    if (!urlPath && inner) {
      const accRe = /<(?:\w+:)?access\b[^>]*>/gi;
      let am;
      while ((am = accRe.exec(inner)) !== null) {
        const up = getAttr(am[0], 'urlPath');
        const st = getAttr(am[0], 'serviceType').toLowerCase();
        const sn = getAttr(am[0], 'serviceName').toLowerCase();
        if (up && (st === 'httpserver' || sn.includes('http'))) {
          urlPath = up;
          break;
        }
      }
    }

    if (!urlPath) continue;
    const fileName = decodeURIComponent(
      (rawName && CATALOG_EXT_RE.test(rawName) ? rawName : urlPath.split('/').pop() || rawName).trim(),
    );
    if (!CATALOG_EXT_RE.test(fileName)) continue;

    const downloadUrl = joinUrlPath(catalogUrl, httpBase, urlPath);
    if (seen.has(downloadUrl)) continue;
    seen.add(downloadUrl);

    let sizeBytes;
    const sizeMatch = /<(?:\w+:)?dataSize\b([^>]*)>([^<]+)<\/(?:\w+:)?dataSize>/i.exec(inner);
    if (sizeMatch) {
      sizeBytes = parseSizeToBytes(sizeMatch[2], getAttr(sizeMatch[1], 'units'));
    }

    let modified;
    const dateMatch = /<(?:\w+:)?date\b[^>]*>([^<]+)<\/(?:\w+:)?date>/i.exec(inner);
    if (dateMatch) {
      modified = dateMatch[1].trim();
    }

    results.push({ name: fileName, url: downloadUrl, sizeBytes, modified });
  }

  return results;
}

function parseCatalogHtmlNode(htmlText, pageUrl) {
  const results = [];
  const seen = new Set();
  const parsedPage = new URL(pageUrl);
  const mDir = /^(.*\/thredds)\/catalog\/(.*?)(?:\/catalog\.html?)?$/i.exec(parsedPage.pathname);
  const threddsFileServerDir = mDir
    ? `${mDir[1]}/fileServer/${mDir[2].replace(/^\/+|\/+$/g, '')}${mDir[2].replace(/^\/+|\/+$/g, '') ? '/' : ''}`
    : null;

  const anchorRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(htmlText)) !== null) {
    const href = (m[1] ?? m[2] ?? '').trim();
    const text = (m[3] || '').replace(/<[^>]+>/g, '').trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;

    let resolved;
    try {
      resolved = new URL(href, pageUrl);
    } catch {
      continue;
    }

    let downloadUrl = null;
    let fileName = '';
    const pathBase = decodeURIComponent(resolved.pathname.split('/').pop() || '');

    if (CATALOG_EXT_RE.test(pathBase)) {
      downloadUrl = resolved.href;
      fileName = pathBase;
    } else if (resolved.searchParams.has('dataset')) {
      const dsParam = decodeURIComponent(resolved.searchParams.get('dataset') || '').trim();
      const cand = CATALOG_EXT_RE.test(text)
        ? text
        : decodeURIComponent(dsParam.split('/').pop() || '');
      if (CATALOG_EXT_RE.test(cand)) {
        fileName = cand;
        if (dsParam.includes('/')) {
          const rootMatch = /^(.*\/thredds)\//i.exec(resolved.pathname);
          const prefix = rootMatch ? rootMatch[1] : '/thredds';
          downloadUrl = `${parsedPage.origin}${prefix}/fileServer/${dsParam.replace(/^\/+/, '')}`;
        } else if (threddsFileServerDir) {
          downloadUrl = `${parsedPage.origin}${threddsFileServerDir}${encodeURIComponent(fileName)}`;
        }
      }
    }

    if (!downloadUrl || !fileName || seen.has(downloadUrl)) continue;
    seen.add(downloadUrl);
    results.push({ name: fileName, url: downloadUrl });
  }

  return results;
}

async function scanThredds(inputUrl) {
  const xmlUrl = toThreddsXmlUrl(inputUrl);
  if (xmlUrl) {
    try {
      const resp = await fetch(xmlUrl);
      if (resp.ok) {
        const text = await resp.text();
        if (text.includes('<catalog') || text.includes('<dataset')) {
          const parsed = parseThreddsXmlNode(text, xmlUrl);
          if (parsed.length > 0) {
            console.log(`  Found ${parsed.length} catalog(s) via XML: ${xmlUrl}`);
            return parsed;
          }
        }
      }
    } catch (err) {
      console.warn(`  XML scan failed (${err.message}), falling back to HTML...`);
    }
  }

  const resp = await fetch(inputUrl);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${inputUrl}`);
  const text = await resp.text();
  const parsed =
    text.trimStart().startsWith('<?xml') || text.includes('<catalog')
      ? parseThreddsXmlNode(text, inputUrl)
      : parseCatalogHtmlNode(text, inputUrl);
  console.log(`  Found ${parsed.length} catalog(s) via HTML: ${inputUrl}`);
  return parsed;
}

function sniffFormat(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(2);
  const bytesRead = fs.readSync(fd, buf, 0, 2, 0);
  fs.closeSync(fd);
  return bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? 'gzip-csv' : 'csv';
}

async function createDuckDbInstance() {
  const distDir = path.resolve('node_modules/@duckdb/duckdb-wasm/dist');
  const db = await duckdb.createDuckDB(
    {
      mvp: { mainModule: path.join(distDir, 'duckdb-mvp.wasm'), mainWorker: '' },
      eh: { mainModule: path.join(distDir, 'duckdb-eh.wasm'), mainWorker: '' },
    },
    new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING),
    duckdb.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({});
  const conn = db.connect();
  conn.query('SET preserve_insertion_order = false;');
  return { db, conn };
}

function runRows(conn, sql) {
  return conn
    .query(sql)
    .toArray()
    .map((r) => r.toJSON());
}

async function buildPrebuiltIndex({ db, conn, localFilePath, sourceName, sourceUrl, prebuiltDir, slug, tmpRoot }) {
  const t0 = performance.now();
  const format = sniffFormat(localFilePath);
  const compression = format === 'gzip-csv' ? 'gzip' : 'none';
  const stat = fs.statSync(localFilePath);

  const virtualInput = format === 'gzip-csv' ? 'sync_in.csv.gz' : 'sync_in.csv';
  const rawBuf = fs.readFileSync(localFilePath);
  db.registerFileBuffer(virtualInput, new Uint8Array(rawBuf));

  const readSql = `read_csv(${quoteLiteral(virtualInput)}, auto_detect=true, all_varchar=true, header=true, strict_mode=false, compression=${quoteLiteral(compression)})`;

  const descRows = runRows(conn, `DESCRIBE SELECT * FROM ${readSql} LIMIT 1;`);
  const colNames = descRows.map((r) => String(r.column_name));

  const pathColumn = colNames.find((c) => PATH_COLUMN_NAMES.has(c.toLowerCase())) ?? null;
  const periodStartColumn = colNames.find((c) => PERIOD_START_NAMES.has(c.toLowerCase())) ?? null;
  const periodEndColumn = colNames.find((c) => PERIOD_END_NAMES.has(c.toLowerCase())) ?? null;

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

  const selectFacets = facetColumns.map(quoteIdent).join(', ');
  const minStartExpr = periodStartColumn
    ? `MIN(${quoteIdent(periodStartColumn)}) AS __min_start`
    : `NULL::VARCHAR AS __min_start`;
  const maxEndExpr = periodEndColumn
    ? `MAX(${quoteIdent(periodEndColumn)}) AS __max_end`
    : `NULL::VARCHAR AS __max_end`;
  const orderCols = facetColumns.slice(0, 5).map(quoteIdent).join(', ');

  if (facetColumns.length > 0) {
    conn.query(`
      CREATE OR REPLACE TABLE datasets AS
      SELECT ${selectFacets}, COUNT(*)::BIGINT AS __file_count, ${minStartExpr}, ${maxEndExpr}
      FROM ${readSql}
      GROUP BY ${selectFacets}
      ${orderCols ? `ORDER BY ${orderCols}` : ''};
    `);
  } else {
    conn.query(`
      CREATE OR REPLACE TABLE datasets AS
      SELECT COUNT(*)::BIGINT AS __file_count, ${minStartExpr}, ${maxEndExpr}
      FROM ${readSql};
    `);
  }

  db.dropFile(virtualInput);

  const statExprs = [
    'COALESCE(SUM(__file_count), 0)::BIGINT AS __total_files',
    'COUNT(*)::BIGINT AS __total_datasets',
    ...facetColumns.flatMap((c, i) => [
      `COUNT(DISTINCT ${quoteIdent(c)})::BIGINT AS __d_${i}`,
      `SUM(CASE WHEN ${quoteIdent(c)} IS NOT NULL AND ${quoteIdent(c)} != '' THEN __file_count ELSE 0 END)::BIGINT AS __c_${i}`,
    ]),
  ];
  const statsRows = runRows(conn, `SELECT ${statExprs.join(', ')} FROM datasets;`);
  const totalFiles = toNum(statsRows[0]?.__total_files);
  const totalDatasets = toNum(statsRows[0]?.__total_datasets);

  const columns = [];
  for (const name of colNames) {
    if (name === pathColumn) {
      columns.push({ name, kind: 'path', distinctCount: totalFiles, nonNullCount: totalFiles });
      continue;
    }
    if (name === periodStartColumn) {
      columns.push({ name, kind: 'period_start', distinctCount: 0, nonNullCount: totalFiles });
      continue;
    }
    if (name === periodEndColumn) {
      columns.push({ name, kind: 'period_end', distinctCount: 0, nonNullCount: totalFiles });
      continue;
    }

    const idx = facetColumns.indexOf(name);
    const distinctCount = idx >= 0 ? toNum(statsRows[0]?.[`__d_${idx}`]) : 0;
    const nonNullCount = idx >= 0 ? toNum(statsRows[0]?.[`__c_${idx}`]) : 0;
    const low = name.toLowerCase();

    let kind = 'facet';
    if (NUMERIC_FACET_NAMES.has(low)) {
      kind = 'numeric_facet';
    } else if (distinctCount > 0 && distinctCount <= 3) {
      const sampleRows = runRows(
        conn,
        `SELECT DISTINCT ${quoteIdent(name)} AS v FROM datasets WHERE ${quoteIdent(name)} IS NOT NULL AND ${quoteIdent(name)} != '' LIMIT 5;`,
      );
      const vals = sampleRows.map((r) => String(r.v).toLowerCase());
      if (vals.length > 0 && vals.every((v) => v === 'true' || v === 'false')) {
        kind = 'boolean';
      }
    }
    columns.push({ name, kind, distinctCount, nonNullCount });
  }

  const indexFileName = `${slug}.index.csv.gz`;
  const metaFileName = `${slug}.meta.json`;
  const indexDest = path.join(prebuiltDir, indexFileName);
  const metaDest = path.join(prebuiltDir, metaFileName);
  const tmpOutPath = path.join(tmpRoot, `${slug}.out.csv.gz`);

  conn.query(
    `COPY datasets TO ${quoteLiteral(tmpOutPath)} (FORMAT CSV, HEADER true, COMPRESSION GZIP);`,
  );
  conn.query('DROP TABLE datasets;');

  fs.copyFileSync(tmpOutPath, indexDest);
  fs.rmSync(tmpOutPath, { force: true });
  const indexSize = fs.statSync(indexDest).size;

  const meta = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    cacheKey: `prebuilt:${slug}|sz:${stat.size}|rows:${totalFiles}`,
    sourceName,
    sourceType: 'url',
    sourceFormat: format,
    sourceUrl: `./prebuilt/${indexFileName}`,
    downloadUrl: sourceUrl,
    hasRawSource: false,
    sourceSizeBytes: stat.size,
    totalFiles,
    totalDatasets,
    columns,
    facetColumns,
    pathColumn,
    periodStartColumn,
    periodEndColumn,
    createdAt: Date.now(),
    indexBytes: indexSize,
    cachedIn: 'memory',
  };

  fs.writeFileSync(metaDest, JSON.stringify(meta, null, 2));

  const dt = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(
    `  ✓ ${sourceName}: ${totalFiles.toLocaleString('en-US')} rows -> ${totalDatasets.toLocaleString('en-US')} datasets | ${(stat.size / 1048576).toFixed(1)} MB -> ${(indexSize / 1048576).toFixed(2)} MB (${dt}s)`,
  );

  return {
    name: sourceName,
    url: `./prebuilt/${indexFileName}`,
    metaUrl: `./prebuilt/${metaFileName}`,
    downloadUrl: sourceUrl,
    kind: 'prebuilt',
    sizeBytes: indexSize,
    sourceSizeBytes: stat.size,
    totalFiles,
    totalDatasets,
  };
}

async function downloadToTemp(url, destPath) {
  const resp = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
  if (!resp.ok || !resp.body) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(destPath));
}

async function main() {
  const { urls, localDir, force, outDir } = parseArgs();

  if (urls.length === 0 && !localDir) {
    console.log(
      'No THREDDS_CATALOG_URL / VITE_THREDDS_CATALOG_URL configured and no --local dir passed; skipping pre-indexing.',
    );
    process.exit(0);
  }

  const prebuiltDir = path.join(outDir, 'prebuilt');
  fs.mkdirSync(prebuiltDir, { recursive: true });

  const jobs = [];

  for (const url of urls) {
    console.log(`Scanning THREDDS: ${url}`);
    const discovered = await scanThredds(url);
    for (const item of discovered) {
      jobs.push({ type: 'remote', ...item });
    }
  }

  if (localDir) {
    const resolvedDir = path.resolve(localDir);
    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    for (const e of entries) {
      if (
        (e.isFile() || e.isSymbolicLink()) &&
        CATALOG_EXT_RE.test(e.name) &&
        !/\.index\.csv\.gz$/i.test(e.name)
      ) {
        const full = path.join(resolvedDir, e.name);
        jobs.push({
          type: 'local',
          name: e.name,
          filePath: full,
          sizeBytes: fs.statSync(full).size,
        });
      }
    }
  }

  if (jobs.length === 0) {
    console.warn('No .csv.gz / .csv catalogs found.');
    process.exit(0);
  }

  // Sort full catalogs before -half/sample files
  jobs.sort((a, b) => {
    const aHalf = /half|sample|test/i.test(a.name) ? 1 : 0;
    const bHalf = /half|sample|test/i.test(b.name) ? 1 : 0;
    if (aHalf !== bHalf) return aHalf - bHalf;
    return a.name.localeCompare(b.name);
  });

  const { db, conn } = await createDuckDbInstance();
  const manifestEntries = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-sync-'));

  try {
    for (const job of jobs) {
      const slug = slugify(job.name);
      const existingMetaPath = path.join(prebuiltDir, `${slug}.meta.json`);
      const existingIndexPath = path.join(prebuiltDir, `${slug}.index.csv.gz`);

      // Reuse unchanged prebuilt index if size matches and not --force
      if (!force && fs.existsSync(existingMetaPath) && fs.existsSync(existingIndexPath)) {
        try {
          const prev = JSON.parse(fs.readFileSync(existingMetaPath, 'utf8'));
          let remoteSize = job.sizeBytes;
          if (job.type === 'remote' && !remoteSize) {
            const head = await fetch(job.url, { method: 'HEAD' });
            if (head.ok) remoteSize = Number(head.headers.get('content-length') || 0) || undefined;
          }
          if (
            prev.schemaVersion === CACHE_SCHEMA_VERSION &&
            remoteSize &&
            prev.sourceSizeBytes === remoteSize
          ) {
            console.log(`  ↺ ${job.name}: unchanged (${(prev.indexBytes / 1048576).toFixed(2)} MB index reused)`);
            manifestEntries.push({
              name: prev.sourceName,
              url: `./prebuilt/${slug}.index.csv.gz`,
              metaUrl: `./prebuilt/${slug}.meta.json`,
              downloadUrl: job.type === 'remote' ? job.url : undefined,
              kind: 'prebuilt',
              sizeBytes: prev.indexBytes,
              sourceSizeBytes: prev.sourceSizeBytes,
              totalFiles: prev.totalFiles,
              totalDatasets: prev.totalDatasets,
            });
            continue;
          }
        } catch {
          // Rebuild on error
        }
      }

      let fileToIndex = job.filePath;
      let tmpFile = null;
      if (job.type === 'remote') {
        console.log(`  ↓ Downloading ${job.name} from THREDDS...`);
        tmpFile = path.join(tmpRoot, job.name);
        await downloadToTemp(job.url, tmpFile);
        fileToIndex = tmpFile;
      }

      try {
        const entry = await buildPrebuiltIndex({
          db,
          conn,
          localFilePath: fileToIndex,
          sourceName: job.name,
          sourceUrl: job.type === 'remote' ? job.url : undefined,
          prebuiltDir,
          slug,
          tmpRoot,
        });
        manifestEntries.push(entry);
      } finally {
        if (tmpFile && fs.existsSync(tmpFile)) {
          fs.rmSync(tmpFile, { force: true });
        }
      }
    }
  } finally {
    conn.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const manifestPath = path.join(outDir, 'catalogs.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifestEntries, null, 2));
  console.log(`\nWrote ${manifestEntries.length} prebuilt catalog(s) to ${manifestPath}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('sync-thredds failed:', err);
  process.exit(1);
});
