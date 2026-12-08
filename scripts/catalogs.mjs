import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/** Use the Intake-ESM descriptors without rewriting their scientific paths. */
export async function collectCatalogs(rootDir) {
  const entries = [];
  for (const name of (await readdir(rootDir)).sort()) {
    if (!name.endsWith('.json')) continue;
    const descriptor = JSON.parse(await readFile(path.join(rootDir, name), 'utf8'));
    if (!descriptor.esmcat_version || typeof descriptor.catalog_file !== 'string') continue;
    const fileName = path.posix.basename(descriptor.catalog_file);
    if (!/\.csv(?:\.gz)?$/i.test(fileName)) {
      throw new Error(`Unsupported catalog_file in ${name}: ${descriptor.catalog_file}`);
    }
    const info = await stat(path.join(rootDir, fileName));
    if (!info.isFile()) throw new Error(`Missing catalog file for ${name}: ${fileName}`);
    entries.push({
      name: fileName,
      url: `../${encodeURIComponent(fileName)}`,
      catalogJsonPath: `/modfs/catalogs/${name}`,
      kind: 'raw',
      sizeBytes: info.size,
    });
  }
  if (entries.length === 0) throw new Error('No Intake-ESM catalogs found.');
  return entries;
}
