import type { FacetResult } from '../types';

interface DistributionViewProps {
  facets: Record<string, FacetResult>;
  facetColumns: string[];
  onToggleValue: (col: string, value: string) => void;
}

const PREFERRED_CHARTS = ['source_id', 'experiment_id', 'variable_id', 'table_id', 'activity_id', 'institution_id'];

export function DistributionView({
  facets,
  facetColumns,
  onToggleValue,
}: DistributionViewProps) {
  const chartCols = [
    ...PREFERRED_CHARTS.filter((c) => facetColumns.includes(c)),
    ...facetColumns.filter((c) => !PREFERRED_CHARTS.includes(c)),
  ]
    .filter((c) => (facets[c]?.values.length ?? 0) > 0)
    .slice(0, 6);

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {chartCols.map((col) => {
        const res = facets[col];
        if (!res) return null;
        const top = res.values.slice(0, 12);
        const maxFiles = Math.max(1, ...top.map((v) => v.fileCount));

        return (
          <div
            key={col}
            className="rounded-xl border border-slate-800/90 bg-slate-900/50 p-4"
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-mono text-xs font-semibold text-slate-100">{col}</h3>
              <span className="text-[11px] text-slate-400">
                {res.totalDistinct.toLocaleString('fr-FR')} valeurs · cliquez pour filtrer
              </span>
            </div>

            <div className="space-y-1.5">
              {top.map((item) => {
                const widthPct = Math.max(2, (item.fileCount / maxFiles) * 100);
                return (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => onToggleValue(col, item.value)}
                    className={`group flex w-full items-center gap-3 rounded-lg px-2 py-1 text-left transition-colors ${
                      item.selected ? 'bg-sky-500/15' : 'hover:bg-slate-800/60'
                    }`}
                  >
                    <span
                      className={`w-36 shrink-0 truncate font-mono text-[11px] ${
                        item.selected ? 'font-semibold text-sky-300' : 'text-slate-300'
                      }`}
                      title={item.value}
                    >
                      {item.value}
                    </span>
                    <div className="relative h-4 flex-1 overflow-hidden rounded bg-slate-950/80">
                      <div
                        className={`h-full rounded transition-all ${
                          item.selected
                            ? 'bg-sky-400'
                            : 'bg-sky-500/50 group-hover:bg-sky-400/70'
                        }`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                    <span className="w-16 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-400">
                      {item.fileCount.toLocaleString('fr-FR')}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
