import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectCatalogs } from '../scripts/catalogs.mjs';

test('manifest resolves local archives while preserving scientific descriptors', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'climeri-manifest-'));
  try {
    const scientific = JSON.stringify({ esmcat_version: '0.1.0',
      catalog_file: '/modfs/catalogs/CMIP7.csv.gz', assets: { column_name: 'path' } });
    const relative = JSON.stringify({ esmcat_version: '0.1.0', catalog_file: 'CMIP7-IPSL-noQC.csv.gz' });
    await writeFile(path.join(root, 'CMIP7.json'), scientific);
    await writeFile(path.join(root, 'CMIP7-IPSL-noQC.json'), relative);
    await writeFile(path.join(root, 'CMIP7.csv.gz'), 'archive-one');
    await writeFile(path.join(root, 'CMIP7-IPSL-noQC.csv.gz'), 'archive-two');
    await writeFile(path.join(root, 'package.json'), '{}');
    const catalogs = await collectCatalogs(root);
    assert.equal(catalogs.length, 2);
    for (const entry of catalogs) {
      assert.equal(new URL(entry.url, 'https://example.org/CLIMERI-catalogs/viewer/').pathname,
        `/CLIMERI-catalogs/${entry.name}`);
      assert.equal(entry.catalogJsonPath, `/modfs/catalogs/${entry.name.replace(/\.csv\.gz$/, '.json')}`);
    }
    assert.equal(await readFile(path.join(root, 'CMIP7.json'), 'utf8'), scientific);
    assert.equal(await readFile(path.join(root, 'CMIP7-IPSL-noQC.json'), 'utf8'), relative);
    await rm(path.join(root, 'CMIP7.csv.gz'));
    await assert.rejects(collectCatalogs(root), /CMIP7\.csv\.gz/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
