import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { collectCatalogs } from './catalogs.mjs';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const catalogs = await collectCatalogs(rootDir);
const publicDir = new URL('../viewer/public/', import.meta.url);
await mkdir(publicDir, { recursive: true });
await writeFile(new URL('catalogs.json', publicDir), `${JSON.stringify(catalogs, null, 2)}\n`);
console.log(`Manifest generated for ${catalogs.length} catalogs.`);
