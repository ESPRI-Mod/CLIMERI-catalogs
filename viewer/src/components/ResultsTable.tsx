import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
} from 'lucide-react';
import type { TablePage } from '../types';

interface ResultsTableProps {
  table: TablePage | null;
  viewMode: 'datasets' | 'files';
  facetColumns: string[];
  pathColumn: string | null;
  sortColumn: string | null;
  sortDir: 'asc' | 'desc';
  loading: boolean;
  onSort: (col: string) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  onCellFilterClick: (col: string, value: string) => void;
}

const COLUMN_LABELS: Record<string, string> = {
  __file_count: 'Fichiers',
  __min_start: 'Début',
  __max_end: 'Fin',
};

function formatDateShort(val: unknown): string {
  if (val === null || val === undefined || val === '') return '—';
  const s = String(val);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

export function ResultsTable({
  table,
  viewMode,
  facetColumns,
  pathColumn,
  sortColumn,
  sortDir,
  loading,
  onSort,
  onPageChange,
  onPageSizeChange,
  onCellFilterClick,
}: ResultsTableProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  if (!table) {
    return (
      <div className="flex h-64 items-center justify-center rounded-xl border border-slate-800 bg-slate-900/40 text-sm text-slate-500">
        Chargement des résultats…
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(table.totalRows / table.pageSize));
  const startIdx = table.totalRows === 0 ? 0 : (table.page - 1) * table.pageSize + 1;
  const endIdx = Math.min(table.totalRows, table.page * table.pageSize);

  const handleCopyPath = async (p: string) => {
    try {
      await navigator.clipboard.writeText(p);
      setCopiedPath(p);
      setTimeout(() => setCopiedPath(null), 1500);
    } catch {
      // ignore
    }
  };

  const handleExportCsv = () => {
    const header = table.columns.join(',');
    const lines = table.rows.map((r) =>
      table.columns
        .map((c) => {
          const val = r[c];
          if (val === null || val === undefined) return '';
          const s = String(val);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(','),
    );
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `catalog-${viewMode}-page${table.page}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-slate-800/90 bg-slate-900/50">
      {/* Table Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-2.5 text-xs text-slate-400">
        <div>
          Affichage{' '}
          <span className="font-mono font-semibold text-slate-200">
            {startIdx.toLocaleString('fr-FR')}–{endIdx.toLocaleString('fr-FR')}
          </span>{' '}
          sur{' '}
          <span className="font-mono font-semibold text-slate-200">
            {table.totalRows.toLocaleString('fr-FR')}
          </span>{' '}
          {viewMode === 'datasets' ? 'datasets' : 'fichiers'}
          <span className="ml-2 hidden text-slate-500 sm:inline">
            · Cliquez sur une cellule pour filtrer
          </span>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={table.pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
            className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-xs text-slate-300 focus:border-sky-500 focus:outline-none"
          >
            <option value={50}>50 / page</option>
            <option value={100}>100 / page</option>
            <option value={250}>250 / page</option>
          </select>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={table.rows.length === 0}
            className="flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950 px-2.5 py-1 text-xs text-slate-300 hover:border-slate-700 hover:text-white disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" />
            CSV (page)
          </button>
        </div>
      </div>

      {/* Scrollable Table */}
      <div className={`overflow-x-auto transition-opacity ${loading ? 'opacity-60' : 'opacity-100'}`}>
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-800 bg-slate-950/70 text-[11px] font-semibold text-slate-400">
              {table.columns.map((col) => {
                const isSorted = sortColumn === col;
                return (
                  <th
                    key={col}
                    onClick={() => onSort(col)}
                    className="cursor-pointer select-none whitespace-nowrap px-3 py-2.5 font-mono hover:bg-slate-900 hover:text-slate-100"
                  >
                    <span className="inline-flex items-center gap-1">
                      {COLUMN_LABELS[col] ?? col}
                      {isSorted ? (
                        sortDir === 'asc' ? (
                          <ArrowUp className="h-3 w-3 text-sky-400" />
                        ) : (
                          <ArrowDown className="h-3 w-3 text-sky-400" />
                        )
                      ) : (
                        <ArrowUpDown className="h-3 w-3 opacity-30" />
                      )}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60">
            {table.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={table.columns.length}
                  className="px-4 py-12 text-center text-sm text-slate-500"
                >
                  Aucun résultat ne correspond aux filtres sélectionnés.
                </td>
              </tr>
            ) : (
              table.rows.map((row, idx) => (
                <tr key={idx} className="hover:bg-slate-800/40">
                  {table.columns.map((col) => {
                    const val = row[col];
                    const isFacet = facetColumns.includes(col);
                    const isPath = col === pathColumn;
                    const isDate =
                      col === '__min_start' ||
                      col === '__max_end' ||
                      col === 'period_start' ||
                      col === 'period_end';

                    if (col === '__file_count') {
                      return (
                        <td key={col} className="whitespace-nowrap px-3 py-2 font-mono">
                          <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-sky-300">
                            {Number(val ?? 0).toLocaleString('fr-FR')}
                          </span>
                        </td>
                      );
                    }

                    if (isDate) {
                      return (
                        <td
                          key={col}
                          className="whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums text-slate-400"
                        >
                          {formatDateShort(val)}
                        </td>
                      );
                    }

                    if (isPath && val) {
                      const str = String(val);
                      return (
                        <td key={col} className="max-w-md px-3 py-2 font-mono text-[11px]">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleCopyPath(str)}
                              title="Copier le chemin"
                              className="shrink-0 rounded p-0.5 text-slate-500 hover:bg-slate-700 hover:text-slate-100"
                            >
                              {copiedPath === str ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <span className="truncate text-slate-300" title={str}>
                              {str}
                            </span>
                          </div>
                        </td>
                      );
                    }

                    if (val === null || val === undefined || val === '') {
                      return (
                        <td key={col} className="whitespace-nowrap px-3 py-2 text-slate-600">
                          —
                        </td>
                      );
                    }

                    const str = String(val);
                    if (isFacet) {
                      return (
                        <td key={col} className="whitespace-nowrap px-3 py-2 font-mono">
                          <button
                            type="button"
                            onClick={() => onCellFilterClick(col, str)}
                            title={`Filtrer sur ${col} = "${str}"`}
                            className="rounded px-1 py-0.5 text-left text-[11.5px] text-slate-200 hover:bg-sky-500/20 hover:text-sky-200"
                          >
                            {str}
                          </button>
                        </td>
                      );
                    }

                    return (
                      <td
                        key={col}
                        className="whitespace-nowrap px-3 py-2 font-mono text-[11.5px] text-slate-300"
                      >
                        {str}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      <div className="flex items-center justify-between border-t border-slate-800/80 bg-slate-950/40 px-4 py-2.5 text-xs">
        <span className="text-slate-400">
          Page <strong className="text-slate-200">{table.page.toLocaleString('fr-FR')}</strong> /{' '}
          {totalPages.toLocaleString('fr-FR')}
        </span>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={table.page <= 1}
            onClick={() => onPageChange(table.page - 1)}
            className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            Précédent
          </button>
          <button
            type="button"
            disabled={table.page >= totalPages}
            onClick={() => onPageChange(table.page + 1)}
            className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
          >
            Suivant
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
