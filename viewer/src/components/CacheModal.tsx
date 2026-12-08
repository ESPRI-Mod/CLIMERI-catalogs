import { useEffect, useState } from 'react';
import { Database, HardDrive, RefreshCw, Trash2, X } from 'lucide-react';
import {
  clearAllCache,
  deleteCachedCatalog,
  getStorageQuota,
  listCachedCatalogs,
} from '../lib/cacheStore';
import type { CatalogMeta } from '../types';

interface CacheModalProps {
  open: boolean;
  onClose: () => void;
  activeMeta: CatalogMeta | null;
  onSelectCached: (cacheKey: string) => void;
  onRebuildActive: () => void;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} Ko`;
  return `${bytes} o`;
}

export function CacheModal({
  open,
  onClose,
  activeMeta,
  onSelectCached,
  onRebuildActive,
}: CacheModalProps) {
  const [entries, setEntries] = useState<CatalogMeta[]>([]);
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    const [list, q] = await Promise.all([listCachedCatalogs(), getStorageQuota()]);
    setEntries(list);
    setQuota(q);
  };

  useEffect(() => {
    if (open) {
      void refresh();
    }
  }, [open]);

  if (!open) return null;

  const handleDelete = async (key: string) => {
    setBusy(true);
    await deleteCachedCatalog(key);
    await refresh();
    setBusy(false);
  };

  const handleClearAll = async () => {
    setBusy(true);
    await clearAllCache();
    await refresh();
    setBusy(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-5 w-5 text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Cache local persistant (OPFS / DuckDB)
              </h2>
              <p className="text-xs text-slate-400">
                Le CSV.gz est indexé une seule fois dans un index ultra-compact, puis réouvert instantanément.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {quota && quota.quota > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">Espace stockage navigateur utilisé</span>
                <span className="font-mono text-slate-200">
                  {fmtBytes(quota.usage)} / {fmtBytes(quota.quota)}
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-emerald-500"
                  style={{
                    width: `${Math.min(100, Math.max(1, (quota.usage / quota.quota) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              Catalogues en cache ({entries.length})
            </h3>
            {entries.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                Aucun catalogue enregistré en cache local.
              </p>
            ) : (
              <div className="space-y-2">
                {entries.map((entry) => {
                  const isActive = activeMeta?.cacheKey === entry.cacheKey;
                  const totalCachedBytes =
                    entry.hasRawSource === false
                      ? entry.indexBytes
                      : entry.indexBytes + entry.sourceSizeBytes;
                  return (
                    <div
                      key={entry.cacheKey}
                      className={`flex items-center justify-between gap-3 rounded-xl border p-3.5 ${
                        isActive
                          ? 'border-emerald-500/40 bg-emerald-500/5'
                          : 'border-slate-800 bg-slate-950/50'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <Database className="h-4 w-4 shrink-0 text-sky-400" />
                          <span className="truncate font-mono text-xs font-semibold text-slate-100">
                            {entry.sourceName}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-300">
                            {entry.cachedIn}
                          </span>
                          {isActive && (
                            <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                              Actif
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                          <span>{entry.totalFiles.toLocaleString('fr-FR')} fichiers</span>
                          <span>{entry.totalDatasets.toLocaleString('fr-FR')} datasets</span>
                          <span>
                            Index : {fmtBytes(entry.indexBytes)}
                            {entry.hasRawSource !== false && ` (total ${fmtBytes(totalCachedBytes)})`}
                          </span>
                          <span>
                            {new Date(entry.createdAt).toLocaleString('fr-FR', {
                              dateStyle: 'short',
                              timeStyle: 'short',
                            })}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {!isActive && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              onSelectCached(entry.cacheKey);
                              onClose();
                            }}
                            className="rounded-lg bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/25"
                          >
                            Charger
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDelete(entry.cacheKey)}
                          title="Supprimer du cache"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-slate-800 bg-slate-950/60 px-6 py-3.5">
          <button
            type="button"
            disabled={busy || entries.length === 0}
            onClick={handleClearAll}
            className="flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Tout vider
          </button>

          <div className="flex items-center gap-2">
            {activeMeta?.sourceType === 'url' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  onClose();
                  onRebuildActive();
                }}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Re-télécharger & réindexer
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg bg-slate-800 px-4 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Fermer
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
