export interface DiscoveredCatalog {
  name: string;
  url: string;
  metaUrl?: string;
  downloadUrl?: string;
  catalogJsonPath?: string;
  kind?: 'raw' | 'prebuilt';
  sizeBytes?: number;
  sourceSizeBytes?: number;
  totalFiles?: number;
  totalDatasets?: number;
  modified?: string;
  source: 'local' | 'thredds' | 'prebuilt';
  sourceLabel?: string;
}

export interface ThreddsScanResult {
  catalogs: DiscoveredCatalog[];
  errors: { url: string; message: string }[];
}

const CATALOG_EXT_RE = /\.(csv\.gz|csv)$/i;

let cachedProxyPrefix: string | null | undefined;
let detectedLocalViteProxy: boolean | null = null;

function getBaseHref(): string {
  return typeof window !== 'undefined' && window.location?.href
    ? window.location.href
    : 'http://localhost/';
}

export function isCrossOriginUrl(urlStr: string): boolean {
  try {
    const resolved = new URL(urlStr, getBaseHref());
    if (typeof window === 'undefined' || !window.location?.origin) return false;
    return resolved.origin !== window.location.origin;
  } catch {
    return false;
  }
}

export function parseSizeToBytes(valueStr: string, units?: string | null): number | undefined {
  const num = Number.parseFloat(valueStr.trim().replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const u = (units || 'bytes').trim().toLowerCase();
  if (u.startsWith('t')) return Math.round(num * 1024 ** 4);
  if (u.startsWith('g')) return Math.round(num * 1024 ** 3);
  if (u.startsWith('m')) return Math.round(num * 1024 ** 2);
  if (u.startsWith('k')) return Math.round(num * 1024);
  return Math.round(num);
}

export function toThreddsXmlUrl(inputUrl: string): string | null {
  try {
    const u = new URL(inputUrl, getBaseHref());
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
  } catch {
    return null;
  }
}

function joinUrlPath(baseUrl: string, basePath: string, relPath: string): string {
  const cleanBase = basePath.replace(/\/+$/, '');
  const cleanRel = relPath.replace(/^\/+/, '');
  if (/^https?:\/\//i.test(cleanBase)) {
    return `${cleanBase}/${cleanRel}`;
  }
  const combined = `${cleanBase}/${cleanRel}`.replace(/^\/+/, '/');
  return new URL(combined, new URL(baseUrl, getBaseHref())).href;
}

function extractHostLabel(urlStr: string): string {
  try {
    return new URL(urlStr, getBaseHref()).hostname;
  } catch {
    return 'THREDDS';
  }
}

/**
 * Parses a standard THREDDS InvCatalog XML document (v1.0 / v1.2).
 * Extracts HTTPServer service base + all .csv / .csv.gz datasets with size & date.
 */
export function parseThreddsXml(xmlText: string, catalogUrl: string): DiscoveredCatalog[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return [];
  }

  const services = Array.from(doc.getElementsByTagNameNS('*', 'service'));
  let httpBase = '/thredds/fileServer/';
  const httpServiceNames = new Set<string>();

  for (const svc of services) {
    const svcType = (svc.getAttribute('serviceType') || '').toLowerCase();
    const name = svc.getAttribute('name') || '';
    const base = svc.getAttribute('base') || '';
    if (svcType === 'httpserver' || svcType === 'http') {
      if (base) httpBase = base;
      if (name) httpServiceNames.add(name);
    }
  }

  const datasets = Array.from(doc.getElementsByTagNameNS('*', 'dataset'));
  const results: DiscoveredCatalog[] = [];
  const seenUrls = new Set<string>();
  const hostLabel = extractHostLabel(catalogUrl);

  for (const ds of datasets) {
    let urlPath = ds.getAttribute('urlPath') || '';
    const rawName = (ds.getAttribute('name') || '').trim();

    if (!urlPath) {
      const accesses = Array.from(ds.children).filter(
        (el) => el.localName.toLowerCase() === 'access',
      );
      const httpAccess = accesses.find((el) => {
        const sName = el.getAttribute('serviceName') || '';
        const sType = (el.getAttribute('serviceType') || '').toLowerCase();
        return httpServiceNames.has(sName) || sType === 'httpserver';
      });
      if (httpAccess) {
        urlPath = httpAccess.getAttribute('urlPath') || '';
      }
    }

    if (!urlPath) continue;

    const fileName = decodeURIComponent(
      (rawName && CATALOG_EXT_RE.test(rawName) ? rawName : urlPath.split('/').pop() || rawName).trim(),
    );
    if (!CATALOG_EXT_RE.test(fileName)) continue;

    const downloadUrl = joinUrlPath(catalogUrl, httpBase, urlPath);
    if (seenUrls.has(downloadUrl)) continue;
    seenUrls.add(downloadUrl);

    let sizeBytes: number | undefined;
    let modified: string | undefined;
    for (const child of Array.from(ds.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === 'datasize') {
        sizeBytes = parseSizeToBytes(child.textContent || '', child.getAttribute('units'));
      } else if (tag === 'date' && !modified) {
        const txt = (child.textContent || '').trim();
        if (txt) modified = txt;
      }
    }

    results.push({
      name: fileName,
      url: downloadUrl,
      sizeBytes,
      modified,
      source: 'thredds',
      sourceLabel: hostLabel,
    });
  }

  return sortDiscoveredCatalogs(results);
}

/**
 * Fallback parser for THREDDS catalog.html pages AND standard Apache/Nginx
 * HTML directory listings containing links to .csv / .csv.gz files.
 */
export function parseCatalogHtml(htmlText: string, pageUrl: string): DiscoveredCatalog[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlText, 'text/html');
  const anchors = Array.from(doc.querySelectorAll('a[href]'));
  const results: DiscoveredCatalog[] = [];
  const seenUrls = new Set<string>();
  const resolvedPageUrl = new URL(pageUrl, getBaseHref());
  const hostLabel = extractHostLabel(resolvedPageUrl.href);

  let threddsFileServerDir: string | null = null;
  const threddsOrigin = resolvedPageUrl.origin;
  const m = /^(.*\/thredds)\/catalog\/(.*?)(?:\/catalog\.html?)?$/i.exec(
    resolvedPageUrl.pathname,
  );
  if (m) {
    const threddsPrefix = m[1];
    const subDir = m[2].replace(/^\/+|\/+$/g, '');
    threddsFileServerDir = subDir
      ? `${threddsPrefix}/fileServer/${subDir}/`
      : `${threddsPrefix}/fileServer/`;
  }

  for (const a of anchors) {
    const href = (a.getAttribute('href') || '').trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    const text = (a.textContent || '').trim();

    let resolved: URL;
    try {
      resolved = new URL(href, resolvedPageUrl.href);
    } catch {
      continue;
    }

    let downloadUrl: string | null = null;
    let fileName = '';

    const pathBase = decodeURIComponent(resolved.pathname.split('/').pop() || '');
    if (CATALOG_EXT_RE.test(pathBase)) {
      downloadUrl = resolved.href;
      fileName = pathBase;
    } else if (resolved.searchParams.has('dataset')) {
      const dsParam = decodeURIComponent(resolved.searchParams.get('dataset') || '').trim();
      const candidateName = CATALOG_EXT_RE.test(text)
        ? text
        : decodeURIComponent(dsParam.split('/').pop() || '');

      if (CATALOG_EXT_RE.test(candidateName)) {
        fileName = candidateName;
        if (dsParam.includes('/') && threddsOrigin) {
          const threddsRootMatch = /^(.*\/thredds)\//i.exec(resolved.pathname);
          const prefix = threddsRootMatch ? threddsRootMatch[1] : '/thredds';
          downloadUrl = `${threddsOrigin}${prefix}/fileServer/${dsParam.replace(/^\/+/, '')}`;
        } else if (threddsFileServerDir && threddsOrigin) {
          downloadUrl = `${threddsOrigin}${threddsFileServerDir}${encodeURIComponent(fileName)}`;
        }
      }
    }

    if (!downloadUrl || !fileName || seenUrls.has(downloadUrl)) continue;
    seenUrls.add(downloadUrl);

    let sizeBytes: number | undefined;
    const row = a.closest('tr');
    if (row) {
      const cells = Array.from(row.querySelectorAll('td'));
      for (const cell of cells) {
        const cellText = (cell.textContent || '').trim();
        const sizeMatch =
          /^(\d+(?:[.,]\d+)?)\s*(T|G|M|K)?bytes?$/i.exec(cellText) ||
          /^(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB|B)$/i.exec(cellText);
        if (sizeMatch) {
          sizeBytes = parseSizeToBytes(sizeMatch[1], sizeMatch[2] || 'bytes');
          break;
        }
      }
    }

    results.push({
      name: fileName,
      url: downloadUrl,
      sizeBytes,
      source: 'thredds',
      sourceLabel: hostLabel,
    });
  }

  return sortDiscoveredCatalogs(results);
}

export function sortDiscoveredCatalogs<T extends { name: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const aHalf = /half|sample|test/i.test(a.name) ? 1 : 0;
    const bHalf = /half|sample|test/i.test(b.name) ? 1 : 0;
    if (aHalf !== bHalf) return aHalf - bHalf;
    return a.name.localeCompare(b.name);
  });
}

function splitUrlList(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s) || s.startsWith('/') || s.startsWith('./'));
}

async function readRuntimeConfig(): Promise<{
  threddsUrl?: string;
  threddsUrls?: string[];
  threddsProxyUrl?: string;
  scanThredds?: boolean;
} | null> {
  try {
    const resp = await fetch('./config.json', { cache: 'no-cache' });
    if (resp.ok) {
      const ct = resp.headers.get('content-type') || '';
      if (ct.includes('json') || ct.includes('text/plain')) {
        return (await resp.json()) as {
          threddsUrl?: string;
          threddsUrls?: string[];
          threddsProxyUrl?: string;
          scanThredds?: boolean;
        };
      }
    }
  } catch {
    // Optional config.json absent
  }
  return null;
}

export async function getConfiguredProxyPrefix(): Promise<string | null> {
  if (cachedProxyPrefix !== undefined) return cachedProxyPrefix;

  const envProxy = ((import.meta.env.VITE_THREDDS_PROXY_URL as string | undefined) || '').trim();
  if (envProxy) {
    cachedProxyPrefix = envProxy;
    return cachedProxyPrefix;
  }

  const cfg = await readRuntimeConfig();
  const cfgProxy = (cfg?.threddsProxyUrl || '').trim();
  cachedProxyPrefix = cfgProxy || null;
  return cachedProxyPrefix;
}

function buildProxiedUrl(prefix: string, targetUrl: string): string {
  const encoded = encodeURIComponent(targetUrl);
  if (prefix.includes('{url}')) {
    return prefix.replace('{url}', encoded);
  }
  if (prefix.endsWith('=') || prefix.endsWith('/') || prefix.endsWith('?')) {
    return `${prefix}${encoded}`;
  }
  const sep = prefix.includes('?') ? '&' : '?';
  return `${prefix}${sep}url=${encoded}`;
}

/**
 * Fetches a THREDDS/catalog URL with automatic CORS fallback:
 * 1. If `VITE_THREDDS_PROXY_URL` (or `config.json.threddsProxyUrl`) is configured for cross-origin URLs, uses it.
 * 2. If running under `vite dev` / `vite preview` and the built-in `/_thredds_proxy` was already detected, uses it directly.
 * 3. Otherwise tries direct `fetch`; if blocked by CORS/network error, probes `./_thredds_proxy?url=...` (enabled automatically in Vite dev & preview).
 */
export async function fetchWithThreddsProxy(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  if (!isCrossOriginUrl(url)) {
    return fetch(url, init);
  }

  const customProxy = await getConfiguredProxyPrefix();
  if (customProxy) {
    return fetch(buildProxiedUrl(customProxy, url), init);
  }

  if (detectedLocalViteProxy === true) {
    return fetch(`./_thredds_proxy?url=${encodeURIComponent(url)}`, init);
  }

  try {
    return await fetch(url, init);
  } catch (directErr) {
    if (detectedLocalViteProxy !== false) {
      try {
        const proxyResp = await fetch(`./_thredds_proxy?url=${encodeURIComponent(url)}`, init);
        if (proxyResp.headers.get('x-thredds-proxy') === '1') {
          detectedLocalViteProxy = true;
          return proxyResp;
        }
        detectedLocalViteProxy = false;
      } catch {
        detectedLocalViteProxy = false;
      }
    }
    throw directErr;
  }
}

/**
 * Reads configured THREDDS catalog URLs from:
 * 1. Build-time env var `VITE_THREDDS_CATALOG_URL` (set in `.env.local` before `npm run build`)
 * 2. Optional runtime `./config.json` (`{ "threddsUrls": ["..."] }` or `{ "threddsUrl": "..." }`)
 */
export async function getConfiguredThreddsUrls(): Promise<string[]> {
  const cfg = await readRuntimeConfig();
  if (cfg?.scanThredds === false) return [];

  const urls = new Set<string>();

  const envRaw = (import.meta.env.VITE_THREDDS_CATALOG_URL as string | undefined) || '';
  for (const u of splitUrlList(envRaw)) {
    urls.add(u);
  }

  if (cfg) {
    if (typeof cfg.threddsUrl === 'string') {
      for (const u of splitUrlList(cfg.threddsUrl)) urls.add(u);
    }
    if (Array.isArray(cfg.threddsUrls)) {
      for (const item of cfg.threddsUrls) {
        if (typeof item === 'string') {
          for (const u of splitUrlList(item)) urls.add(u);
        }
      }
    }
  }

  return Array.from(urls);
}

/**
 * Scans a single THREDDS catalog URL (preferring catalog.xml for exact HTTPServer
 * paths & file sizes, falling back seamlessly to parsing the HTML page).
 */
export async function scanThreddsUrl(inputUrl: string): Promise<DiscoveredCatalog[]> {
  const xmlUrl = toThreddsXmlUrl(inputUrl);

  // 1. Prefer THREDDS catalog.xml (exact HTTPServer service base + urlPath + size + date)
  if (xmlUrl) {
    try {
      const resp = await fetchWithThreddsProxy(xmlUrl, { cache: 'no-cache' });
      if (resp.ok) {
        const text = await resp.text();
        if (text.includes('<catalog') || text.includes('<dataset')) {
          const parsed = parseThreddsXml(text, xmlUrl);
          if (parsed.length > 0) return parsed;
        }
      }
    } catch {
      // Fall back to fetching the exact configured URL (HTML)
    }
  }

  // 2. Fallback: fetch the configured HTML URL directly
  const resp = await fetchWithThreddsProxy(inputUrl, { cache: 'no-cache' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} lors de la lecture de ${inputUrl}`);
  }
  const text = await resp.text();
  if (text.trimStart().startsWith('<?xml') || text.includes('<catalog')) {
    const xmlParsed = parseThreddsXml(text, inputUrl);
    if (xmlParsed.length > 0) return xmlParsed;
  }
  return parseCatalogHtml(text, inputUrl);
}

export async function scanConfiguredThreddsCatalogs(): Promise<ThreddsScanResult> {
  const urls = await getConfiguredThreddsUrls();
  if (urls.length === 0) {
    return { catalogs: [], errors: [] };
  }

  const catalogs: DiscoveredCatalog[] = [];
  const errors: { url: string; message: string }[] = [];
  const seen = new Set<string>();

  await Promise.all(
    urls.map(async (url) => {
      try {
        const found = await scanThreddsUrl(url);
        for (const item of found) {
          if (!seen.has(item.url)) {
            seen.add(item.url);
            catalogs.push(item);
          }
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const hint = /failed to fetch|networkerror|load failed/i.test(rawMsg)
          ? `${rawMsg} — le serveur THREDDS bloque probablement CORS. En local utilisez npm run dev/preview (proxy intégré), ou en prod passez par un reverse proxy same-origin (/thredds/...) ou VITE_THREDDS_PROXY_URL.`
          : rawMsg;
        errors.push({ url, message: hint });
      }
    }),
  );

  return { catalogs: sortDiscoveredCatalogs(catalogs), errors };
}
