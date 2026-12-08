import { useEffect, useState } from 'react';
import { Check, Code2, Copy, Link2, Sparkles, Terminal, X } from 'lucide-react';
import { generateIntakeCode } from '../lib/intakeCodegen';
import { catalogEngine } from '../lib/duckdbEngine';
import type { CatalogMeta, FilterState, QueryStats } from '../types';

interface ValidateModalProps {
  open: boolean;
  onClose: () => void;
  filters: FilterState;
  meta: CatalogMeta | null;
  catalogJsonPath?: string;
  stats: QueryStats | null;
  onCopyShareUrl: () => void;
  shareCopied: boolean;
}

type CodeTab = 'search' | 'full' | 'sql';

export function ValidateModal({
  open,
  onClose,
  filters,
  meta,
  catalogJsonPath,
  stats,
  onCopyShareUrl,
  shareCopied,
}: ValidateModalProps) {
  const [tab, setTab] = useState<CodeTab>('search');
  const [catalogVar, setCatalogVar] = useState('cat');
  const [multiline, setMultiline] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const generated = generateIntakeCode(filters, meta, {
    catalogVar,
    multiline,
    catalogJsonPath,
  });

  const sqlCode = catalogEngine.buildDuckDbSqlPreview(filters);

  const displayedCode =
    tab === 'search'
      ? generated.hasPeriodPostFilter
        ? `${generated.searchCall}\n\n${generated.periodPostFilterCode}`
        : generated.searchCall
      : tab === 'full'
        ? generated.fullSnippet
        : sqlCode;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayedCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback textarea copy
      const ta = document.createElement('textarea');
      ta.value = displayedCode;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl shadow-black/60">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 px-6 py-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
                <Sparkles className="h-4 w-4" />
              </span>
              <h2 className="text-base font-semibold text-slate-100">
                Requête Intake-ESM validée
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              {stats ? (
                <>
                  Sélectionne{' '}
                  <span className="font-semibold text-sky-300">
                    {stats.matchingFiles.toLocaleString('fr-FR')} fichiers
                  </span>{' '}
                  répartis sur{' '}
                  <span className="font-semibold text-slate-200">
                    {stats.matchingDatasets.toLocaleString('fr-FR')} datasets
                  </span>
                </>
              ) : (
                'Copiez-collez cette requête directement dans votre notebook Python.'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tabs & Formatting Options */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-950/40 px-6 py-2.5">
          <div className="flex items-center gap-1 rounded-lg bg-slate-950/80 p-1">
            <button
              type="button"
              onClick={() => setTab('search')}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === 'search'
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              cat.search(...)
            </button>
            <button
              type="button"
              onClick={() => setTab('full')}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === 'full'
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              Script complet
            </button>
            <button
              type="button"
              onClick={() => setTab('sql')}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === 'sql'
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              SQL DuckDB
            </button>
          </div>

          {tab !== 'sql' && (
            <div className="flex items-center gap-3 text-xs">
              <label className="flex items-center gap-1.5 text-slate-400">
                <span>Variable :</span>
                <input
                  type="text"
                  value={catalogVar}
                  onChange={(e) => setCatalogVar(e.target.value)}
                  className="w-20 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </label>

              <label className="flex cursor-pointer items-center gap-1.5 text-slate-400">
                <input
                  type="checkbox"
                  checked={multiline}
                  onChange={(e) => setMultiline(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950 text-sky-500"
                />
                <span>Multi-lignes</span>
              </label>
            </div>
          )}
        </div>

        {/* Code Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {generated.activeArgCount === 0 && !generated.hasPeriodPostFilter && (
            <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
              Aucun filtre actif : <code className="font-mono">{catalogVar}.search()</code>{' '}
              sélectionnera l’intégralité du catalogue.
            </div>
          )}

          {generated.hasPeriodPostFilter && tab !== 'sql' && (
            <div className="mb-4 rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-200">
              Note : <code className="font-mono">intake-esm</code> ne gère pas nativement les
              intervalles de dates dans <code className="font-mono">cat.search()</code>. Le filtre
              temporel équivalent sur <code className="font-mono">subset.df</code> est ajouté juste
              en dessous.
            </div>
          )}

          <div className="relative overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
            <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-2 text-[11px] text-slate-400">
              <span className="font-mono uppercase tracking-wider">
                {tab === 'sql' ? 'SQL (DuckDB)' : 'Python (intake-esm)'}
              </span>
              <button
                type="button"
                onClick={handleCopy}
                className="flex items-center gap-1.5 rounded-md bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                    <span className="text-emerald-300">Copié !</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copier</span>
                  </>
                )}
              </button>
            </div>
            <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-sky-100">
              <code>{displayedCode}</code>
            </pre>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 bg-slate-950/60 px-6 py-3.5">
          <button
            type="button"
            onClick={onCopyShareUrl}
            className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:border-slate-600 hover:text-white"
          >
            {shareCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                <span className="text-emerald-300">Lien copié !</span>
              </>
            ) : (
              <>
                <Link2 className="h-3.5 w-3.5" />
                <span>Copier le lien des filtres</span>
              </>
            )}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            >
              Fermer
            </button>
            <button
              type="button"
              onClick={handleCopy}
              className="flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 shadow-lg shadow-sky-500/20 hover:bg-sky-400"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? 'Code copié dans le presse-papiers' : 'Copier le code'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
