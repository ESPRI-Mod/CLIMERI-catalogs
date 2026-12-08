import type { CatalogMeta, ColumnMeta, FilterState } from '../types';

export interface IntakeCodeOptions {
  catalogVar?: string;
  multiline?: boolean;
  includeOpenSnippet?: boolean;
  catalogJsonPath?: string;
}

function escapePythonString(val: string): string {
  return val
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

function formatPythonScalar(val: string, colMeta?: ColumnMeta): string {
  if (colMeta?.kind === 'boolean') {
    const low = val.toLowerCase();
    if (low === 'true') return 'True';
    if (low === 'false') return 'False';
  }
  if (colMeta?.kind === 'numeric_facet' && /^-?\d+$/.test(val.trim())) {
    return val.trim();
  }
  return `"${escapePythonString(val)}"`;
}

function escapeRegexForPython(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface GeneratedIntakeResult {
  searchCall: string;
  fullSnippet: string;
  hasPeriodPostFilter: boolean;
  periodPostFilterCode: string;
  activeArgCount: number;
}

export function generateIntakeCode(
  filters: FilterState,
  meta: CatalogMeta | null,
  options: IntakeCodeOptions = {},
): GeneratedIntakeResult {
  const catalogVar = (options.catalogVar || 'cat').trim() || 'cat';
  const multiline = options.multiline ?? true;
  const catalogName = meta?.sourceName.replace(/\.csv(?:\.gz)?$/i, '');
  const catalogJsonPath = options.catalogJsonPath
    || (catalogName ? `/modfs/catalogs/${catalogName}.json` : 'path/to/catalog.json');

  const colMap = new Map<string, ColumnMeta>();
  if (meta) {
    for (const c of meta.columns) {
      colMap.set(c.name, c);
    }
  }

  const orderedCols = meta
    ? meta.facetColumns
    : Object.keys(filters.facets);

  const args: string[] = [];

  for (const col of orderedCols) {
    const vals = filters.facets[col];
    if (!vals || vals.length === 0) continue;
    const colMeta = colMap.get(col);

    if (vals.length === 1) {
      args.push(`${col}=${formatPythonScalar(vals[0], colMeta)}`);
    } else {
      const formatted = vals.map((v) => formatPythonScalar(v, colMeta)).join(', ');
      args.push(`${col}=[${formatted}]`);
    }
  }

  // Handle any extra facet keys not in orderedCols
  for (const [col, vals] of Object.entries(filters.facets)) {
    if (orderedCols.includes(col) || !vals || vals.length === 0) continue;
    const colMeta = colMap.get(col);
    if (vals.length === 1) {
      args.push(`${col}=${formatPythonScalar(vals[0], colMeta)}`);
    } else {
      const formatted = vals.map((v) => formatPythonScalar(v, colMeta)).join(', ');
      args.push(`${col}=[${formatted}]`);
    }
  }

  // Path filter -> intake-esm supports regex matching in cat.search(path=...)
  const trimmedPath = filters.pathQuery.trim();
  if (trimmedPath && meta?.pathColumn) {
    const pattern = filters.pathRegex
      ? trimmedPath
      : `.*${escapeRegexForPython(trimmedPath)}.*`;
    args.push(`${meta.pathColumn}=r"${pattern.replace(/"/g, '\\"')}"`);
  }

  // require_all_on
  if (filters.requireAllOn.length > 0) {
    if (filters.requireAllOn.length === 1) {
      args.push(`require_all_on=["${escapePythonString(filters.requireAllOn[0])}"]`);
    } else {
      const formatted = filters.requireAllOn
        .map((c) => `"${escapePythonString(c)}"`)
        .join(', ');
      args.push(`require_all_on=[${formatted}]`);
    }
  }

  let searchCall: string;
  if (args.length === 0) {
    searchCall = `${catalogVar}.search()`;
  } else if (!multiline || (args.length <= 2 && args.join(', ').length < 72)) {
    searchCall = `${catalogVar}.search(${args.join(', ')})`;
  } else {
    const body = args.map((a) => `    ${a},`).join('\n');
    searchCall = `${catalogVar}.search(\n${body}\n)`;
  }

  // Period range filter (intake-esm cat.search doesn't natively support >= / <= date range comparisons)
  const yFrom = filters.yearFrom.trim();
  const yTo = filters.yearTo.trim();
  const hasPeriodPostFilter = Boolean(
    (yFrom || yTo) && (meta?.periodStartColumn || meta?.periodEndColumn),
  );

  let periodPostFilterCode = '';
  if (hasPeriodPostFilter) {
    const pStart = meta?.periodStartColumn || 'period_start';
    const pEnd = meta?.periodEndColumn || 'period_end';
    const conds: string[] = [];
    if (yFrom) {
      const bound = /^\d{4}$/.test(yFrom) ? `${yFrom.padStart(4, '0')}-01-01` : yFrom;
      conds.push(`(df["${pEnd}"] >= "${escapePythonString(bound)}")`);
    }
    if (yTo) {
      const bound = /^\d{4}$/.test(yTo) ? `${yTo.padStart(4, '0')}-12-31T23:59:59` : yTo;
      conds.push(`(df["${pStart}"] <= "${escapePythonString(bound)}")`);
    }
    periodPostFilterCode = [
      `# Filtre temporel (chevauchement de période) sur le DataFrame du sous-catalogue`,
      `df = subset.df`,
      `df = df[${conds.join(' & ')}]`,
    ].join('\n');
  }

  const fullLines: string[] = [
    `import intake`,
    ``,
    `${catalogVar} = intake.open_esm_datastore("${escapePythonString(catalogJsonPath)}")`,
    `subset = ${searchCall}`,
  ];

  if (hasPeriodPostFilter) {
    fullLines.push('', periodPostFilterCode, '', 'print(f"{len(df):,} fichiers sélectionnés")');
  } else {
    fullLines.push(
      ``,
      `print(subset)`,
      `# Charger en dictionnaire de xarray.Dataset :`,
      `# dsets = subset.to_dataset_dict()`,
    );
  }

  return {
    searchCall,
    fullSnippet: fullLines.join('\n'),
    hasPeriodPostFilter,
    periodPostFilterCode,
    activeArgCount: args.length,
  };
}

export function countActiveFilters(filters: FilterState): number {
  let count = 0;
  for (const vals of Object.values(filters.facets)) {
    if (vals.length > 0) count++;
  }
  if (filters.pathQuery.trim()) count++;
  if (filters.yearFrom.trim() || filters.yearTo.trim()) count++;
  if (filters.requireAllOn.length > 0) count++;
  return count;
}
