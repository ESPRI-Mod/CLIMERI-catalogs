import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { collectCatalogs } from './catalogs.mjs';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const catalogs = await collectCatalogs(rootDir);
const build = spawnSync('npm', ['run', 'build'], {
  cwd: path.join(rootDir, 'viewer'),
  stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const siteDir = path.join(rootDir, 'dist');
await rm(siteDir, { recursive: true, force: true });
await mkdir(siteDir, { recursive: true });
await cp(path.join(rootDir, 'viewer', 'dist'), path.join(siteDir, 'viewer'), { recursive: true });
for (const catalog of catalogs) {
  const jsonName = path.posix.basename(catalog.catalogJsonPath);
  await cp(path.join(rootDir, jsonName), path.join(siteDir, jsonName));
  await cp(path.join(rootDir, catalog.name), path.join(siteDir, catalog.name));
}
await cp(path.join(rootDir, 'master.yml'), path.join(siteDir, 'master.yml'));
await writeFile(path.join(siteDir, '.nojekyll'), '');
// Ensure a Pages build cannot accidentally inherit a THREDDS URL or prebuilt manifest.
await writeFile(path.join(siteDir, 'viewer', 'catalogs.json'), `${JSON.stringify(catalogs, null, 2)}\n`);
await writeFile(path.join(siteDir, 'viewer', 'config.json'), '{"scanThredds":false}\n');
await writeFile(path.join(siteDir, 'index.html'), `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>ClimERI-France</title></head>
<body><a href="./viewer/">Explorer les catalogues ClimERI-France</a>
<script>location.replace('./viewer/' + location.search + location.hash);</script></body></html>
`);
console.log(`Static site prepared in dist/: ${catalogs.length} catalogs and /viewer/.`);
