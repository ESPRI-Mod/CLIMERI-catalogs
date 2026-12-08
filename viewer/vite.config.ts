import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

function parseAllowedOrigins(rawUrls: string): Set<string> {
  const origins = new Set<string>();
  for (const part of rawUrls.split(/[\n,;]+/)) {
    const t = part.trim();
    if (!t) continue;
    try {
      const u = new URL(t);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        origins.add(u.origin);
      }
    } catch {
      // Relative URL or invalid — no proxy needed
    }
  }
  return origins;
}

/**
 * Serves local catalog files (*.csv.gz, *.csv) from the project root during
 * dev and preview WITHOUT Content-Encoding: gzip, exposes /catalogs.json,
 * and provides an origin-locked /_thredds_proxy endpoint for local dev/preview
 * when the configured THREDDS server does not send CORS headers.
 */
function serveLocalCatalogPlugin(allowedThreddsOrigins: Set<string>): Plugin {
  const rootDir = process.cwd();
  const catalogDir = path.resolve(rootDir, '..');

  const listCatalogFiles = () => {
    const entries = fs.readdirSync(catalogDir, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && /\.(csv\.gz|csv)$/i.test(e.name))
      .map((e) => {
        const fullPath = path.join(catalogDir, e.name);
        const stat = fs.statSync(fullPath);
        return {
          name: e.name,
          url: `../${encodeURIComponent(e.name)}`,
          sizeBytes: stat.size,
        };
      })
      .sort((a, b) => {
        const aHalf = /half|sample|test/i.test(a.name) ? 1 : 0;
        const bHalf = /half|sample|test/i.test(b.name) ? 1 : 0;
        if (aHalf !== bHalf) return aHalf - bHalf;
        return a.name.localeCompare(b.name);
      });
  };

  const handleThreddsProxy = async (
    req: import('http').IncomingMessage,
    res: import('http').ServerResponse,
  ) => {
    res.setHeader('X-Thredds-Proxy', '1');
    const parsedReq = new URL(req.url || '/', 'http://localhost');
    const targetParam = parsedReq.searchParams.get('url');
    if (!targetParam) {
      res.statusCode = 400;
      res.end('Missing url parameter');
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(targetParam);
    } catch {
      res.statusCode = 400;
      res.end('Invalid url parameter');
      return;
    }

    // Also allow origins listed in local config.json if present
    const runtimeOrigins = new Set(allowedThreddsOrigins);
    try {
      const cfgPath = path.join(rootDir, 'public', 'config.json');
      const altCfgPath = path.join(rootDir, 'config.json');
      const foundCfg = fs.existsSync(cfgPath)
        ? cfgPath
        : fs.existsSync(altCfgPath)
          ? altCfgPath
          : null;
      if (foundCfg) {
        const cfg = JSON.parse(fs.readFileSync(foundCfg, 'utf8')) as {
          threddsUrl?: string;
          threddsUrls?: string[];
        };
        if (cfg.threddsUrl) {
          for (const o of parseAllowedOrigins(cfg.threddsUrl)) runtimeOrigins.add(o);
        }
        if (Array.isArray(cfg.threddsUrls)) {
          for (const u of cfg.threddsUrls) {
            for (const o of parseAllowedOrigins(u)) runtimeOrigins.add(o);
          }
        }
      }
    } catch {
      // ignore
    }

    if (!runtimeOrigins.has(targetUrl.origin)) {
      res.statusCode = 403;
      res.end(`Origin not allowed by local THREDDS proxy: ${targetUrl.origin}`);
      return;
    }

    try {
      const upstreamHeaders: Record<string, string> = {
        'Accept-Encoding': 'identity',
      };
      if (req.headers.range) {
        upstreamHeaders.Range = String(req.headers.range);
      }

      const upstream = await fetch(targetUrl.href, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        redirect: 'follow',
      });

      res.statusCode = upstream.status;

      const isCatalogArchive = /\.csv\.gz$/i.test(targetUrl.pathname);
      const ct = upstream.headers.get('content-type');
      res.setHeader(
        'Content-Type',
        isCatalogArchive ? 'application/octet-stream' : ct || 'application/octet-stream',
      );

      for (const h of ['content-length', 'etag', 'last-modified', 'accept-ranges', 'content-range']) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      res.setHeader('Cache-Control', isCatalogArchive ? 'public, max-age=3600' : 'no-cache');

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Readable.fromWeb(upstream.body as any).pipe(res);
    } catch (err) {
      res.statusCode = 502;
      res.end(`THREDDS proxy error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const middleware = (
    req: import('http').IncomingMessage,
    res: import('http').ServerResponse,
    next: () => void,
  ) => {
    const rawUrl = (req.url || '').split('?')[0];
    const reqUrl = rawUrl.startsWith('/viewer/') ? rawUrl.slice('/viewer'.length) : rawUrl;
    if (!reqUrl || reqUrl === '/') return next();

    if (reqUrl === '/_thredds_proxy') {
      void handleThreddsProxy(req, res);
      return;
    }

    if (reqUrl === '/catalogs.json') {
      const publicManifest = path.join(rootDir, 'public', 'catalogs.json');
      const staticManifest = fs.existsSync(publicManifest)
        ? publicManifest
        : path.join(rootDir, 'catalogs.json');
      if (fs.existsSync(staticManifest)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.statusCode = 200;
        fs.createReadStream(staticManifest).pipe(res);
        return;
      }
      const list = listCatalogFiles();
      const body = JSON.stringify(list);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', String(Buffer.byteLength(body)));
      res.statusCode = 200;
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    // Also serve prebuilt *.index.csv.gz under /prebuilt/ without Content-Encoding: gzip
    if (reqUrl.startsWith('/prebuilt/') && /\.csv\.gz$/i.test(reqUrl)) {
      const relFile = path.basename(decodeURIComponent(reqUrl));
      const prebuiltFile = path.join(rootDir, 'public', 'prebuilt', relFile);
      if (fs.existsSync(prebuiltFile)) {
        const stat = fs.statSync(prebuiltFile);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.statusCode = 200;
        if (req.method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(prebuiltFile).pipe(res);
        }
        return;
      }
    }

    const cleanName = path.basename(decodeURIComponent(reqUrl));
    if (!/\.(csv\.gz|csv)$/i.test(cleanName)) return next();

    if (reqUrl !== `/${encodeURIComponent(cleanName)}` && reqUrl !== `/${cleanName}`) {
      return next();
    }

    const fullPath = path.join(catalogDir, cleanName);
    if (!fs.existsSync(fullPath)) return next();

    const stat = fs.statSync(fullPath);
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Last-Modified', stat.mtime.toUTCString());
    res.setHeader('ETag', etag);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    if (req.method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }

    if (req.headers['if-none-match'] === etag) {
      res.statusCode = 304;
      res.end();
      return;
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }

    res.statusCode = 200;
    fs.createReadStream(fullPath).pipe(res);
  };

  return {
    name: 'serve-local-catalog',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig(({ mode, command, isPreview }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const allowedThreddsOrigins = parseAllowedOrigins(env.VITE_THREDDS_CATALOG_URL || '');

  return {
    base: command === 'serve' && !isPreview ? '/viewer/' : './',
    plugins: [react(), tailwindcss(), serveLocalCatalogPlugin(allowedThreddsOrigins)],
    optimizeDeps: {
      exclude: ['@duckdb/duckdb-wasm'],
    },
    worker: {
      format: 'es',
    },
    build: {
      target: 'es2022',
    },
  };
});
