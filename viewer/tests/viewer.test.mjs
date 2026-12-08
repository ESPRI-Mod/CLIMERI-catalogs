import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const temp = await mkdtemp(path.join(os.tmpdir(), 'climeri-viewer-'));
after(() => rm(temp, { recursive: true, force: true }));
await mkdir(path.join(temp, 'lib'));
for (const name of ['types', 'lib/urlState', 'lib/intakeCodegen', 'lib/threddsScanner']) {
  const source = await readFile(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } });
  const js = outputText.replace(/from '\.\.\/types'/g, "from '../types.mjs'")
    .replaceAll('import.meta.env', '({ VITE_THREDDS_CATALOG_URL: "https://thredds.example.org/catalog.xml" })');
  await writeFile(path.join(temp, `${name}.mjs`), js);
}
const { toCatalogUrl } = await import(pathToFileURL(path.join(temp, 'lib/urlState.mjs')));
const { generateIntakeCode } = await import(pathToFileURL(path.join(temp, 'lib/intakeCodegen.mjs')));
const { scanConfiguredThreddsCatalogs, getConfiguredThreddsUrls } = await import(pathToFileURL(path.join(temp, 'lib/threddsScanner.mjs')));

test('relative and remote shared catalog links keep their paths', () => {
  assert.deepEqual(toCatalogUrl('../CMIP7.csv.gz'), { name: 'CMIP7.csv.gz', url: '../CMIP7.csv.gz' });
  assert.equal(toCatalogUrl('catalog with spaces.csv.gz').url, './catalog%20with%20spaces.csv.gz');
  assert.equal(toCatalogUrl('https://example.org/a/CMIP7.csv.gz?version=1').name, 'CMIP7.csv.gz');
});

test('Intake commands preserve institutional paths independently of browser URLs', () => {
  const meta = { sourceName: 'CMIP7-IPSL-noQC.csv.gz', sourceUrl: '../CMIP7-IPSL-noQC.csv.gz',
    columns: [{ name: 'latest', kind: 'boolean' }], facetColumns: ['latest'], pathColumn: 'path' };
  const filters = { facets: { latest: ['true'] }, pathQuery: '/thredds/tgcc/work/',
    pathRegex: false, yearFrom: '', yearTo: '', requireAllOn: [] };
  const generated = generateIntakeCode(filters, meta);
  assert.match(generated.fullSnippet, /open_esm_datastore\("\/modfs\/catalogs\/CMIP7-IPSL-noQC.json"\)/);
  assert.match(generated.searchCall, /latest=True/);
  assert.match(generated.searchCall, /\/thredds\/tgcc\/work\//);
  assert.doesNotMatch(generated.fullSnippet, /\.\.\/CMIP7/);
  assert.match(generateIntakeCode(filters, meta, { catalogJsonPath: '/custom/catalog.json' }).fullSnippet,
    /open_esm_datastore\("\/custom\/catalog.json"\)/);
});

test('static configuration prevents all THREDDS requests, including a baked-in URL', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    assert.equal(url, './config.json');
    return new Response(JSON.stringify({ scanThredds: false }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    assert.deepEqual(await scanConfiguredThreddsCatalogs(), { catalogs: [], errors: [] });
    assert.equal(calls.length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('THREDDS configuration retains environment and runtime catalog URLs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ scanThredds: true,
    threddsUrls: ['https://other.example.org/catalog.xml'] }), { headers: { 'content-type': 'application/json' } });
  try {
    assert.deepEqual(await getConfiguredThreddsUrls(), [
      'https://thredds.example.org/catalog.xml', 'https://other.example.org/catalog.xml',
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
