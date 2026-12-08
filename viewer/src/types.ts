export type ColumnKind =
  | 'facet'
  | 'boolean'
  | 'numeric_facet'
  | 'path'
  | 'period_start'
  | 'period_end';

export interface ColumnMeta {
  name: string;
  kind: ColumnKind;
  distinctCount: number;
  nonNullCount: number;
}

export type CacheBackend = 'opfs' | 'indexeddb' | 'memory';
export type SourceFormat = 'gzip-csv' | 'csv';

export interface CatalogMeta {
  schemaVersion: number;
  cacheKey: string;
  sourceName: string;
  sourceType: 'url' | 'file';
  sourceFormat: SourceFormat;
  sourceUrl?: string;
  downloadUrl?: string;
  hasRawSource?: boolean;
  sourceSizeBytes: number;
  totalFiles: number;
  totalDatasets: number;
  columns: ColumnMeta[];
  facetColumns: string[];
  pathColumn: string | null;
  periodStartColumn: string | null;
  periodEndColumn: string | null;
  createdAt: number;
  indexBytes: number;
  cachedIn: CacheBackend;
}

export interface FilterState {
  facets: Record<string, string[]>;
  pathQuery: string;
  pathRegex: boolean;
  yearFrom: string;
  yearTo: string;
  requireAllOn: string[];
}

export const EMPTY_FILTERS: FilterState = {
  facets: {},
  pathQuery: '',
  pathRegex: false,
  yearFrom: '',
  yearTo: '',
  requireAllOn: [],
};

export interface FacetValue {
  value: string;
  fileCount: number;
  datasetCount: number;
  selected: boolean;
}

export interface FacetResult {
  column: string;
  values: FacetValue[];
  totalDistinct: number;
  truncated: boolean;
}

export interface QueryStats {
  matchingFiles: number;
  matchingDatasets: number;
  queryMs: number;
  usedAggTable: boolean;
  uniqueSources?: number;
  uniqueVariables?: number;
  uniqueExperiments?: number;
}

export interface TablePage {
  columns: string[];
  rows: Record<string, string | number | null>[];
  totalRows: number;
  page: number;
  pageSize: number;
}

export interface LoadProgress {
  stage:
    | 'idle'
    | 'checking-cache'
    | 'downloading'
    | 'parsing-csv'
    | 'building-index'
    | 'saving-cache'
    | 'loading-cache'
    | 'ready'
    | 'error';
  message: string;
  percent?: number;
  detail?: string;
}
