import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import type { FacetResult } from '../types';

interface FacetCardProps {
  column: string;
  result?: FacetResult;
  selectedValues: string[];
  searchTerm: string;
  onSearchChange: (col: string, term: string) => void;
  onToggleValue: (col: string, value: string) => void;
  onSelectMany: (col: string, values: string[]) => void;
  onClearColumn: (col: string) => void;
  defaultOpen?: boolean;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString('fr-FR');
}

export function FacetCard({
  column,
  result,
  selectedValues,
  searchTerm,
  onSearchChange,
  onToggleValue,
  onSelectMany,
  onClearColumn,
  defaultOpen = false,
}: FacetCardProps) {
  const [open, setOpen] = useState(defaultOpen || selectedValues.length > 0);
  const [showAll, setShowAll] = useState(false);

  const values = result?.values ?? [];
  const totalDistinct = result?.totalDistinct ?? 0;
  const maxCount = values.reduce((m, v) => (v.fileCount > m ? v.fileCount : m), 1);
  const visibleValues = showAll ? values : values.slice(0, 12);

  const showSearch = totalDistinct > 8 || searchTerm.length > 0;

  return (
    <div
      className={`rounded-xl border transition-colors ${
        selectedValues.length > 0
          ? 'border-sky-500/40 bg-slate-900/90'
          : 'border-slate-800/80 bg-slate-900/50 hover:border-slate-700/80'
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
          )}
          <span className="truncate font-mono text-xs font-semibold tracking-tight text-slate-100">
            {column}
          </span>
          {selectedValues.length > 0 && (
            <span className="rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
              {selectedValues.length}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1.5">
          {selectedValues.length > 0 && (
            <button
              type="button"
              onClick={() => onClearColumn(column)}
              title={`Effacer le filtre ${column}`}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-rose-300"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="text-[11px] tabular-nums text-slate-500">
            {totalDistinct.toLocaleString('fr-FR')}
          </span>
        </div>
      </div>

      {open && (
        <div className="border-t border-slate-800/70 px-2.5 pb-2.5 pt-2">
          {showSearch && (
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => onSearchChange(column, e.target.value)}
                placeholder={`Filtrer ${column}…`}
                className="w-full rounded-lg border border-slate-800 bg-slate-950/80 py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => onSearchChange(column, '')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {searchTerm && values.length > 0 && values.length <= 30 && (
            <div className="mb-1.5 flex justify-end">
              <button
                type="button"
                onClick={() =>
                  onSelectMany(
                    column,
                    values.filter((v) => v.fileCount > 0).map((v) => v.value),
                  )
                }
                className="text-[11px] font-medium text-sky-400 hover:text-sky-300"
              >
                Tout cocher ({values.filter((v) => v.fileCount > 0).length})
              </button>
            </div>
          )}

          {values.length === 0 ? (
            <p className="py-2 text-center text-xs text-slate-500">Aucune valeur correspondante</p>
          ) : (
            <div className="max-h-56 space-y-0.5 overflow-y-auto pr-0.5">
              {visibleValues.map((item) => {
                const pct = maxCount > 0 ? Math.max(2, (item.fileCount / maxCount) * 100) : 0;
                return (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => onToggleValue(column, item.value)}
                    title={`${item.value} — ${item.fileCount.toLocaleString('fr-FR')} fichiers · ${item.datasetCount.toLocaleString('fr-FR')} datasets`}
                    className={`group relative flex w-full items-center justify-between gap-2 overflow-hidden rounded-md px-2 py-1 text-left text-xs transition-colors ${
                      item.selected
                        ? 'bg-sky-500/15 text-sky-100'
                        : item.fileCount === 0
                          ? 'text-slate-600 hover:bg-slate-800/50'
                          : 'text-slate-300 hover:bg-slate-800/70'
                    }`}
                  >
                    <span
                      className={`pointer-events-none absolute inset-y-0 left-0 transition-all ${
                        item.selected ? 'bg-sky-500/15' : 'bg-slate-700/20 group-hover:bg-slate-700/30'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                    <span className="relative flex min-w-0 items-center gap-2">
                      <span
                        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                          item.selected
                            ? 'border-sky-400 bg-sky-500 text-slate-950'
                            : 'border-slate-600 bg-slate-950/60 group-hover:border-slate-500'
                        }`}
                      >
                        {item.selected && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                      </span>
                      <span className="truncate font-mono text-[11.5px]">{item.value}</span>
                    </span>
                    <span className="relative shrink-0 font-mono text-[10.5px] tabular-nums text-slate-400">
                      {formatCompact(item.fileCount)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {values.length > 12 && (
            <button
              type="button"
              onClick={() => setShowAll((s) => !s)}
              className="mt-1.5 w-full rounded-md py-1 text-center text-[11px] font-medium text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            >
              {showAll
                ? 'Réduire'
                : `Voir plus (${values.length - 12}${result?.truncated ? '+' : ''})`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
