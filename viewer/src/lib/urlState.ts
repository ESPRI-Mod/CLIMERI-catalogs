import { EMPTY_FILTERS, type CatalogMeta, type FilterState } from '../types';

export function serializeFiltersToHash(filters: FilterState): string {
  const params = new URLSearchParams();

  for (const [col, vals] of Object.entries(filters.facets)) {
    if (vals.length > 0) {
      params.set(`f.${col}`, vals.join(','));
    }
  }
  if (filters.pathQuery.trim()) {
    params.set('path', filters.pathQuery.trim());
    if (filters.pathRegex) params.set('re', '1');
  }
  if (filters.yearFrom.trim()) params.set('y0', filters.yearFrom.trim());
  if (filters.yearTo.trim()) params.set('y1', filters.yearTo.trim());
  if (filters.requireAllOn.length > 0) {
    params.set('req', filters.requireAllOn.join(','));
  }

  const qs = params.toString();
  return qs ? `#${qs}` : '';
}

export function parseFiltersFromHash(hash: string): FilterState {
  const clean = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!clean) return { ...EMPTY_FILTERS, facets: {}, requireAllOn: [] };

  const params = new URLSearchParams(clean);
  const facets: Record<string, string[]> = {};

  params.forEach((value, key) => {
    if (key.startsWith('f.') && value) {
      const col = key.slice(2);
      const vals = value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (vals.length > 0) {
        facets[col] = vals;
      }
    }
  });

  const req = params.get('req');

  return {
    facets,
    pathQuery: params.get('path') ?? '',
    pathRegex: params.get('re') === '1',
    yearFrom: params.get('y0') ?? '',
    yearTo: params.get('y1') ?? '',
    requireAllOn: req ? req.split(',').filter(Boolean) : [],
  };
}

export function getCatalogParamFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  const val = params.get('catalog')?.trim();
  return val || null;
}

export function buildCatalogUrl(
  catalogName: string | null,
  filters: FilterState,
): string {
  const url = new URL(window.location.href);
  if (catalogName) {
    url.searchParams.set('catalog', catalogName);
  } else {
    url.searchParams.delete('catalog');
  }
  url.hash = serializeFiltersToHash(filters);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Keeps only filters whose columns exist in the target catalog so switching
 * catalogs or loading a shared URL never drops valid filters, while stripping
 * columns absent from an unrelated dataset schema.
 */
export function filterCompatibleFilters(
  filters: FilterState,
  meta: CatalogMeta,
): FilterState {
  const facetSet = new Set(meta.facetColumns);
  const nextFacets: Record<string, string[]> = {};
  for (const [col, vals] of Object.entries(filters.facets)) {
    if (facetSet.has(col) && vals.length > 0) {
      nextFacets[col] = vals;
    }
  }

  return {
    facets: nextFacets,
    pathQuery: meta.pathColumn ? filters.pathQuery : '',
    pathRegex: meta.pathColumn ? filters.pathRegex : false,
    yearFrom: meta.periodStartColumn || meta.periodEndColumn ? filters.yearFrom : '',
    yearTo: meta.periodStartColumn || meta.periodEndColumn ? filters.yearTo : '',
    requireAllOn: filters.requireAllOn.filter((c) => facetSet.has(c)),
  };
}

/** Keep relative paths intact, including ../ links from /viewer/ to root catalogs. */
export function toCatalogUrl(nameOrUrl: string): { url: string; name: string } {
  const url = /^(https?:\/\/|\/|\.\.?\/)/i.test(nameOrUrl)
    ? nameOrUrl
    : `./${encodeURIComponent(nameOrUrl)}`;
  const resolved = new URL(url, 'http://localhost/');
  const name = decodeURIComponent(resolved.pathname.split('/').pop() || nameOrUrl);
  return { url, name };
}
