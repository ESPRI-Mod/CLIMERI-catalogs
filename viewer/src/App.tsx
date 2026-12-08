import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Check,
  ChevronDown,
  Cloud,
  Code2,
  Copy,
  Database,
  Download,
  FileSpreadsheet,
  Filter,
  FolderOpen,
  HardDrive,
  Layers,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { CacheModal } from './components/CacheModal';
import { DistributionView } from './components/DistributionView';
import { FacetCard } from './components/FacetCard';
import { ResultsTable } from './components/ResultsTable';
import { ValidateModal } from './components/ValidateModal';
import {
  findCacheByName,
  getLastActiveCatalog,
  listCachedCatalogs,
  saveLastActiveCatalog,
} from './lib/cacheStore';
import {
  catalogEngine,
  discoverServerCatalogs,
  type ServerCatalogEntry,
} from './lib/duckdbEngine';
import { countActiveFilters, generateIntakeCode } from './lib/intakeCodegen';
import {
  buildCatalogUrl,
  filterCompatibleFilters,
  getCatalogParamFromSearch,
  parseFiltersFromHash,
  toCatalogUrl,
} from './lib/urlState';
import {
  EMPTY_FILTERS,
  type CatalogMeta,
  type FacetResult,
  type FilterState,
  type LoadProgress,
  type QueryStats,
  type TablePage,
} from './types';

const DEFAULT_OPEN_FACETS = new Set([
  'activity_id',
  'source_id',
  'experiment_id',
  'table_id',
  'variable_id',
]);

function fmtSizeShort(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} Go`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
  return `${Math.round(bytes / 1024)} Ko`;
}

export function App() {
  const [meta, setMeta] = useState<CatalogMeta | null>(null);
  const [serverCatalogs, setServerCatalogs] = useState<ServerCatalogEntry[]>([]);
  const [threddsErrors, setThreddsErrors] = useState<{ url: string; message: string }[]>([]);
  const [cachedCatalogs, setCachedCatalogs] = useState<CatalogMeta[]>([]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [scanningCatalogs, setScanningCatalogs] = useState(false);

  const [loadProgress, setLoadProgress] = useState<LoadProgress>({
    stage: 'idle',
    message: 'Initialisation de DuckDB-WASM…',
    percent: 0,
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [bootMs, setBootMs] = useState<number | null>(null);

  const [filters, setFilters] = useState<FilterState>(() =>
    parseFiltersFromHash(window.location.hash),
  );
  const [facetSearchTerms, setFacetSearchTerms] = useState<Record<string, string>>({});
  const [debouncedFacetTerms, setDebouncedFacetTerms] = useState<Record<string, string>>({});
  const [debouncedTextFilters, setDebouncedTextFilters] = useState({
    pathQuery: filters.pathQuery,
    pathRegex: filters.pathRegex,
    yearFrom: filters.yearFrom,
    yearTo: filters.yearTo,
  });

  const [viewMode, setViewMode] = useState<'datasets' | 'files' | 'distribution'>('datasets');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sortColumn, setSortColumn] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const [stats, setStats] = useState<QueryStats | null>(null);
  const [facets, setFacets] = useState<Record<string, FacetResult>>({});
  const [table, setTable] = useState<TablePage | null>(null);
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);

  const [validateOpen, setValidateOpen] = useState(false);
  const [cacheModalOpen, setCacheModalOpen] = useState(false);
  const [inlineCopied, setInlineCopied] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const querySeqRef = useRef(0);

  const refreshCatalogLists = useCallback(async () => {
    setScanningCatalogs(true);
    try {
      const [discovery, cached] = await Promise.all([
        discoverServerCatalogs(),
        listCachedCatalogs(),
      ]);
      setServerCatalogs(discovery.catalogs);
      setThreddsErrors(discovery.threddsErrors);
      setCachedCatalogs(cached);
      return { srv: discovery.catalogs, cached, threddsErrors: discovery.threddsErrors };
    } finally {
      setScanningCatalogs(false);
    }
  }, []);

  // Only sync URL (?catalog=...#filters) once a catalog is actually loaded so
  // shared URL filters are NEVER overwritten before the catalog is selected.
  useEffect(() => {
    if (!meta) return;
    const target = buildCatalogUrl(meta.sourceName, filters);
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (target !== current) {
      window.history.replaceState(null, '', target);
    }
  }, [meta, filters]);

  // Close catalog switcher dropdown on outside click
  useEffect(() => {
    if (!switcherOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocClick);
    return () => window.removeEventListener('mousedown', onDocClick);
  }, [switcherOpen]);

  // Debounce text inputs (path, yearFrom, yearTo)
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedTextFilters({
        pathQuery: filters.pathQuery,
        pathRegex: filters.pathRegex,
        yearFrom: filters.yearFrom,
        yearTo: filters.yearTo,
      });
    }, 220);
    return () => clearTimeout(t);
  }, [filters.pathQuery, filters.pathRegex, filters.yearFrom, filters.yearTo]);

  // Debounce per-facet search terms
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedFacetTerms(facetSearchTerms);
    }, 150);
    return () => clearTimeout(t);
  }, [facetSearchTerms]);

  const effectiveFilters = useMemo<FilterState>(
    () => ({
      facets: filters.facets,
      requireAllOn: filters.requireAllOn,
      ...debouncedTextFilters,
    }),
    [filters.facets, filters.requireAllOn, debouncedTextFilters],
  );

  /**
   * Called after any catalog finishes loading: persists it as last active,
   * refreshes catalog lists, and preserves all URL/current filters compatible
   * with the loaded schema (instead of wiping filters!).
   */
  const commitLoadedCatalog = useCallback(
    (loadedMeta: CatalogMeta, elapsedMs: number) => {
      saveLastActiveCatalog(loadedMeta);
      setBootMs(elapsedMs);
      setFilters((prev) => filterCompatibleFilters(prev, loadedMeta));
      if (loadedMeta.hasRawSource === false) {
        setViewMode((v) => (v === 'files' ? 'datasets' : v));
      }
      setFacetSearchTerms({});
      setPage(1);
      setSortColumn(null);
      setMeta(loadedMeta);
      void refreshCatalogLists();
    },
    [refreshCatalogLists],
  );

  const loadUrlCatalog = useCallback(
    async (url: string, name: string, forceRebuild = false) => {
      setLoadError(null);
      const t0 = performance.now();
      try {
        const loadedMeta = await catalogEngine.loadFromUrl(
          url,
          name,
          (p) => setLoadProgress(p),
          forceRebuild,
        );
        commitLoadedCatalog(loadedMeta, Math.round(performance.now() - t0));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
        setLoadProgress({ stage: 'error', message: msg });
      }
    },
    [commitLoadedCatalog],
  );

  const loadPrebuiltCatalog = useCallback(
    async (entry: ServerCatalogEntry, forceRebuild = false) => {
      setLoadError(null);
      const t0 = performance.now();
      try {
        const loadedMeta = await catalogEngine.loadPrebuiltIndex(
          entry,
          (p) => setLoadProgress(p),
          forceRebuild,
        );
        commitLoadedCatalog(loadedMeta, Math.round(performance.now() - t0));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
        setLoadProgress({ stage: 'error', message: msg });
      }
    },
    [commitLoadedCatalog],
  );

  const loadCatalogEntry = useCallback(
    async (entry: ServerCatalogEntry, forceRebuild = false) => {
      if (entry.kind === 'prebuilt' && entry.metaUrl) {
        await loadPrebuiltCatalog(entry, forceRebuild);
      } else {
        await loadUrlCatalog(entry.url, entry.name, forceRebuild);
      }
    },
    [loadPrebuiltCatalog, loadUrlCatalog],
  );

  const loadFileCatalog = useCallback(
    async (file: File) => {
      setLoadError(null);
      const t0 = performance.now();
      try {
        const loadedMeta = await catalogEngine.loadFromLocalFile(file, (p) =>
          setLoadProgress(p),
        );
        commitLoadedCatalog(loadedMeta, Math.round(performance.now() - t0));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
        setLoadProgress({ stage: 'error', message: msg });
      }
    },
    [commitLoadedCatalog],
  );

  const loadCachedCatalog = useCallback(
    async (cacheKey: string) => {
      setLoadError(null);
      const t0 = performance.now();
      try {
        const loadedMeta = await catalogEngine.loadFromCacheKey(cacheKey, (p) =>
          setLoadProgress(p),
        );
        if (loadedMeta) {
          commitLoadedCatalog(loadedMeta, Math.round(performance.now() - t0));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
        setLoadProgress({ stage: 'error', message: msg });
      }
    },
    [commitLoadedCatalog],
  );

  // Smart multi-catalog startup resolution:
  // 1. Explicit ?catalog=<name-or-url> in URL (server or local OPFS cache)
  // 2. Last active catalog remembered in localStorage (if cached or still on server)
  // 3. Discovered server catalogs (./catalogs.json or HEAD probes: CMIP6.csv.gz, etc.)
  // 4. Most recent cached catalog in OPFS / IndexedDB
  // 5. Clean catalog picker / dropzone screen if nothing exists yet
  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      setLoadProgress({
        stage: 'checking-cache',
        message: 'Recherche des catalogues disponibles…',
        percent: 8,
      });

      const { srv, cached } = await refreshCatalogLists();
      if (cancelled) return;

      const requestedParam = getCatalogParamFromSearch(window.location.search);

      // 1. Explicit ?catalog= parameter in shared URL
      if (requestedParam) {
        const matchedServer = srv.find(
          (c) =>
            c.name.toLowerCase() === requestedParam.toLowerCase() ||
            c.url === requestedParam,
        );
        if (matchedServer) {
          await loadCatalogEntry(matchedServer);
          return;
        }
        // Check local cache by filename first (works even for locally dropped files!)
        const matchedCache = await findCacheByName(requestedParam);
        if (cancelled) return;
        if (matchedCache) {
          await loadCachedCatalog(matchedCache.meta.cacheKey);
          return;
        }
        // Try fetching the requested URL directly
        const { url, name } = toCatalogUrl(requestedParam);
        await loadUrlCatalog(url, name);
        return;
      }

      // 2. Last active catalog remembered for this browser (only auto-open if cached or local/prebuilt)
      const last = getLastActiveCatalog();
      if (last) {
        const stillCached = cached.find((c) => c.cacheKey === last.cacheKey);
        if (stillCached) {
          await loadCachedCatalog(stillCached.cacheKey);
          return;
        }
        const stillLocal = srv.find(
          (c) =>
            (c.source === 'local' || c.source === 'prebuilt') &&
            (c.name.toLowerCase() === last.sourceName.toLowerCase() ||
              (last.sourceUrl && c.url === last.sourceUrl)),
        );
        if (stillLocal) {
          await loadCatalogEntry(stillLocal);
          return;
        }
      }

      const prebuiltList = srv.filter((c) => c.source === 'prebuilt');
      const threddsList = srv.filter((c) => c.source === 'thredds');
      const localList = srv.filter((c) => c.source === 'local');

      // 3. Build-time prebuilt indexes (GitLab/GitHub Pages):
      //    - If 1 catalog only (or one already cached), open immediately (< 1s!)
      //    - If several prebuilt catalogs exist and none cached yet, show picker
      //      so users choose which one to download (~1-4 MB) & cache.
      if (prebuiltList.length > 0) {
        const cachedPrebuilt = cached.find((c) =>
          prebuiltList.some(
            (p) =>
              p.url === c.sourceUrl ||
              p.name.toLowerCase() === c.sourceName.toLowerCase(),
          ),
        );
        if (cachedPrebuilt) {
          await loadCachedCatalog(cachedPrebuilt.cacheKey);
          return;
        }
        if (prebuiltList.length === 1) {
          await loadCatalogEntry(prebuiltList[0]);
          return;
        }
        setLoadProgress({
          stage: 'idle',
          message: `${prebuiltList.length} catalogues pré-indexés disponibles`,
          percent: 0,
        });
        return;
      }

      // 4. Live THREDDS catalogs: never auto-download all remote files; show picker
      if (threddsList.length > 0) {
        const cachedThredds = cached.find((c) =>
          threddsList.some(
            (t) =>
              t.url === c.sourceUrl ||
              t.name.toLowerCase() === c.sourceName.toLowerCase(),
          ),
        );
        if (cachedThredds) {
          await loadCachedCatalog(cachedThredds.cacheKey);
          return;
        }
        setLoadProgress({
          stage: 'idle',
          message: `${threddsList.length} catalogue${threddsList.length > 1 ? 's' : ''} THREDDS détecté${threddsList.length > 1 ? 's' : ''}`,
          percent: 0,
        });
        return;
      }

      // 5. Local server catalogs (dev / preview / static files next to index.html)
      if (localList.length > 0) {
        const alreadyCachedLocal = localList.find((s) =>
          cached.some((c) => c.sourceName.toLowerCase() === s.name.toLowerCase()),
        );
        if (alreadyCachedLocal || localList.length === 1) {
          await loadCatalogEntry(alreadyCachedLocal ?? localList[0]);
          return;
        }
        setLoadProgress({
          stage: 'idle',
          message: `${localList.length} catalogues disponibles`,
          percent: 0,
        });
        return;
      }

      // 6. Most recent cached catalog in OPFS / IndexedDB
      if (cached.length > 0) {
        await loadCachedCatalog(cached[0].cacheKey);
        return;
      }

      // 7. No catalog found yet — show clean picker/dropzone
      setLoadProgress({
        stage: 'idle',
        message: 'Aucun catalogue détecté automatiquement',
        percent: 0,
      });
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadCachedCatalog, loadCatalogEntry, loadUrlCatalog, refreshCatalogLists]);

  // Execute DuckDB explorer query whenever filters/pagination/view change
  useEffect(() => {
    if (!meta) return;
    const seq = ++querySeqRef.current;
    setQueryLoading(true);
    setQueryError(null);

    const tableMode = viewMode === 'files' ? 'files' : 'datasets';

    catalogEngine
      .queryExplorer(effectiveFilters, {
        viewMode: tableMode,
        page,
        pageSize,
        sortColumn,
        sortDir,
        facetLimit: 80,
        facetSearchTerms: debouncedFacetTerms,
      })
      .then((res) => {
        if (seq !== querySeqRef.current) return;
        setStats(res.stats);
        setFacets(res.facets);
        setTable(res.table);
        setQueryLoading(false);
      })
      .catch((err) => {
        if (seq !== querySeqRef.current) return;
        setQueryError(err instanceof Error ? err.message : String(err));
        setQueryLoading(false);
      });
  }, [meta, effectiveFilters, viewMode, page, pageSize, sortColumn, sortDir, debouncedFacetTerms]);

  // Global keyboard shortcut: Ctrl/Cmd + Enter opens Validate modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && meta) {
        e.preventDefault();
        setValidateOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [meta]);

  // Filter mutators
  const toggleFacetValue = useCallback((col: string, value: string) => {
    setPage(1);
    setFilters((prev) => {
      const cur = prev.facets[col] ?? [];
      const exists = cur.includes(value);
      const nextVals = exists ? cur.filter((v) => v !== value) : [...cur, value];
      const nextFacets = { ...prev.facets };
      if (nextVals.length === 0) {
        delete nextFacets[col];
      } else {
        nextFacets[col] = nextVals;
      }
      return { ...prev, facets: nextFacets };
    });
  }, []);

  const selectManyFacetValues = useCallback((col: string, values: string[]) => {
    setPage(1);
    setFilters((prev) => {
      const merged = Array.from(new Set([...(prev.facets[col] ?? []), ...values]));
      return {
        ...prev,
        facets: { ...prev.facets, [col]: merged },
      };
    });
  }, []);

  const clearFacetColumn = useCallback((col: string) => {
    setPage(1);
    setFilters((prev) => {
      const nextFacets = { ...prev.facets };
      delete nextFacets[col];
      return { ...prev, facets: nextFacets };
    });
  }, []);

  const resetAllFilters = useCallback(() => {
    setPage(1);
    setFilters({ ...EMPTY_FILTERS, facets: {}, requireAllOn: [] });
    setFacetSearchTerms({});
  }, []);

  const handleFacetSearchChange = useCallback((col: string, term: string) => {
    setFacetSearchTerms((prev) => ({ ...prev, [col]: term }));
  }, []);

  const handleSort = useCallback((col: string) => {
    setPage(1);
    setSortColumn((prev) => {
      if (prev === col) {
        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
        return col;
      }
      setSortDir(col === '__file_count' ? 'desc' : 'asc');
      return col;
    });
  }, []);

  const toggleRequireAllOn = useCallback((col: string) => {
    setPage(1);
    setFilters((prev) => {
      const exists = prev.requireAllOn.includes(col);
      return {
        ...prev,
        requireAllOn: exists
          ? prev.requireAllOn.filter((c) => c !== col)
          : [...prev.requireAllOn, col],
      };
    });
  }, []);

  const activeFilterCount = useMemo(() => countActiveFilters(filters), [filters]);
  const inlineIntake = useMemo(
    () => generateIntakeCode(filters, meta, { multiline: false }),
    [filters, meta],
  );

  const handleCopyInline = async () => {
    const code = inlineIntake.hasPeriodPostFilter
      ? `${inlineIntake.searchCall}\n${inlineIntake.periodPostFilterCode}`
      : inlineIntake.searchCall;
    try {
      await navigator.clipboard.writeText(code);
      setInlineCopied(true);
      setTimeout(() => setInlineCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleCopyShareUrl = async () => {
    const shareUrl = meta
      ? new URL(buildCatalogUrl(meta.sourceName, filters), window.location.origin).href
      : window.location.href;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  // Drag & Drop handlers
  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDragging) setIsDragging(true);
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setIsDragging(false);
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void loadFileCatalog(file);
    }
  };

  const isLoadingCatalog =
    loadProgress.stage !== 'ready' && loadProgress.stage !== 'error' && loadProgress.stage !== 'idle';

  const percentFiles =
    meta && stats && meta.totalFiles > 0
      ? ((stats.matchingFiles / meta.totalFiles) * 100).toFixed(
          stats.matchingFiles === meta.totalFiles ? 0 : 2,
        )
      : '100';

  const threddsCatalogs = useMemo(
    () => serverCatalogs.filter((c) => c.source === 'thredds'),
    [serverCatalogs],
  );
  const localServerCatalogs = useMemo(
    () => serverCatalogs.filter((c) => c.source === 'local' || c.source === 'prebuilt'),
    [serverCatalogs],
  );

  // Cached catalogs not already represented in serverCatalogs
  const localOnlyCached = useMemo(
    () =>
      cachedCatalogs.filter(
        (c) => !serverCatalogs.some((s) => s.name.toLowerCase() === c.sourceName.toLowerCase()),
      ),
    [cachedCatalogs, serverCatalogs],
  );

  return (
    <div
      className="flex min-h-screen flex-col bg-slate-950 text-slate-100"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".gz,.csv"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void loadFileCatalog(f);
          e.target.value = '';
        }}
      />

      {/* Drag & Drop overlay */}
      {isDragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-sky-400 bg-sky-500/10 px-12 py-10 text-center">
            <Upload className="h-10 w-10 text-sky-400" />
            <p className="text-base font-semibold text-sky-100">
              Déposez votre catalogue (.csv.gz ou .csv)
            </p>
            <p className="text-xs text-sky-300/80">
              Il sera indexé localement par DuckDB-WASM et mis en cache une fois pour toutes.
            </p>
          </div>
        </div>
      )}

      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1680px] flex-wrap items-center justify-between gap-3 px-4 py-3">
          {/* Brand + Active Catalog Switcher */}
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 text-white shadow-lg shadow-sky-500/20">
              <Database className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-sm font-bold tracking-tight text-white">
                  Catalog Explorer
                </h1>
                <span className="hidden rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-300 sm:inline">
                  DuckDB-WASM
                </span>
              </div>
              {meta ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                  {/* Multi-Catalog Switcher */}
                  <div className="relative" ref={switcherRef}>
                    <button
                      type="button"
                      onClick={() => setSwitcherOpen((o) => !o)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-200 hover:border-sky-500/50 hover:text-white"
                      title="Changer de catalogue"
                    >
                      <span className="max-w-[200px] truncate">{meta.sourceName}</span>
                      <ChevronDown className="h-3 w-3 text-slate-400" />
                    </button>

                    {switcherOpen && (
                      <div className="absolute left-0 top-full z-40 mt-1.5 w-88 overflow-hidden rounded-xl border border-slate-700/90 bg-slate-900 shadow-2xl shadow-black/70">
                        <div className="max-h-96 overflow-y-auto p-1.5">
                          {threddsCatalogs.length > 0 && (
                            <div className="mb-1.5">
                              <div className="flex items-center justify-between px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-sky-400/90">
                                <span className="inline-flex items-center gap-1">
                                  <Cloud className="h-3 w-3" />
                                  THREDDS ({threddsCatalogs.length})
                                </span>
                                <button
                                  type="button"
                                  disabled={scanningCatalogs}
                                  onClick={() => void refreshCatalogLists()}
                                  title="Re-scanner le catalogue THREDDS"
                                  className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-40"
                                >
                                  <RefreshCw
                                    className={`h-3 w-3 ${scanningCatalogs ? 'animate-spin' : ''}`}
                                  />
                                </button>
                              </div>
                              {threddsCatalogs.map((srv) => {
                                const isCurrent =
                                  meta.sourceUrl === srv.url ||
                                  meta.sourceName.toLowerCase() === srv.name.toLowerCase();
                                const isCached = cachedCatalogs.some(
                                  (c) =>
                                    c.sourceUrl === srv.url ||
                                    c.sourceName.toLowerCase() === srv.name.toLowerCase(),
                                );
                                return (
                                  <button
                                    key={srv.url}
                                    type="button"
                                    onClick={() => {
                                      setSwitcherOpen(false);
                                      if (!isCurrent) void loadCatalogEntry(srv);
                                    }}
                                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs ${
                                      isCurrent
                                        ? 'bg-sky-500/15 text-sky-200'
                                        : 'text-slate-200 hover:bg-slate-800'
                                    }`}
                                  >
                                    <span className="truncate font-mono">{srv.name}</span>
                                    <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-slate-400">
                                      {isCached ? (
                                        <span className="rounded bg-emerald-500/15 px-1 py-0.5 text-emerald-300">
                                          en cache
                                        </span>
                                      ) : (
                                        <Download className="h-3 w-3 text-slate-500" />
                                      )}
                                      {srv.sizeBytes ? fmtSizeShort(srv.sizeBytes) : ''}
                                      {isCurrent && <Check className="h-3.5 w-3.5 text-sky-400" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {localServerCatalogs.length > 0 && (
                            <div className="mb-1">
                              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                                Catalogues serveur ({localServerCatalogs.length})
                              </div>
                              {localServerCatalogs.map((srv) => {
                                const isCurrent =
                                  meta.sourceName.toLowerCase() === srv.name.toLowerCase();
                                const isCached = cachedCatalogs.some(
                                  (c) => c.sourceName.toLowerCase() === srv.name.toLowerCase(),
                                );
                                return (
                                  <button
                                    key={srv.url}
                                    type="button"
                                    onClick={() => {
                                      setSwitcherOpen(false);
                                      if (!isCurrent) void loadCatalogEntry(srv);
                                    }}
                                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs ${
                                      isCurrent
                                        ? 'bg-sky-500/15 text-sky-200'
                                        : 'text-slate-200 hover:bg-slate-800'
                                    }`}
                                  >
                                    <span className="truncate font-mono">{srv.name}</span>
                                    <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-slate-400">
                                      {isCached && (
                                        <span className="rounded bg-emerald-500/15 px-1 py-0.5 text-emerald-300">
                                          cache
                                        </span>
                                      )}
                                      {srv.sizeBytes ? fmtSizeShort(srv.sizeBytes) : ''}
                                      {isCurrent && <Check className="h-3.5 w-3.5 text-sky-400" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {localOnlyCached.length > 0 && (
                            <div className="mb-1">
                              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                                Cache local ({localOnlyCached.length})
                              </div>
                              {localOnlyCached.map((entry) => {
                                const isCurrent = meta.cacheKey === entry.cacheKey;
                                return (
                                  <button
                                    key={entry.cacheKey}
                                    type="button"
                                    onClick={() => {
                                      setSwitcherOpen(false);
                                      if (!isCurrent) void loadCachedCatalog(entry.cacheKey);
                                    }}
                                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs ${
                                      isCurrent
                                        ? 'bg-sky-500/15 text-sky-200'
                                        : 'text-slate-200 hover:bg-slate-800'
                                    }`}
                                  >
                                    <span className="truncate font-mono">{entry.sourceName}</span>
                                    <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-slate-400">
                                      <span>{entry.totalFiles.toLocaleString('fr-FR')} l.</span>
                                      {isCurrent && <Check className="h-3.5 w-3.5 text-sky-400" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {threddsErrors.length > 0 && (
                            <div className="mx-1.5 my-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[10.5px] text-amber-200">
                              Scan THREDDS : {threddsErrors[0].message}
                            </div>
                          )}
                        </div>

                        <div className="border-t border-slate-800 bg-slate-950/70 p-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setSwitcherOpen(false);
                              fileInputRef.current?.click();
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-sky-300 hover:bg-slate-800"
                          >
                            <FolderOpen className="h-3.5 w-3.5" />
                            Ouvrir un autre .csv.gz / .csv…
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <span>·</span>
                  <span className="tabular-nums">
                    {meta.totalFiles.toLocaleString('fr-FR')} fichiers
                  </span>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => setCacheModalOpen(true)}
                    className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                    title="Gérer le cache persistant"
                  >
                    <Zap className="h-3 w-3" />
                    Cache {meta.cachedIn.toUpperCase()}
                    {bootMs !== null &&
                      ` (${bootMs < 1000 ? `${bootMs} ms` : `${(bootMs / 1000).toFixed(1)} s`})`}
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-slate-400">{loadProgress.message}</p>
              )}
            </div>
          </div>

          {/* Right Action Controls */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-white"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Ouvrir CSV.gz</span>
            </button>

            <button
              type="button"
              onClick={() => setCacheModalOpen(true)}
              className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-white"
              title="Gérer le cache local"
            >
              <HardDrive className="h-3.5 w-3.5 text-emerald-400" />
              <span className="hidden md:inline">Cache</span>
            </button>

            <button
              type="button"
              disabled={!meta}
              onClick={() => setValidateOpen(true)}
              className="flex items-center gap-2 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 shadow-lg shadow-sky-500/20 transition-all hover:bg-sky-400 disabled:opacity-40"
              title="Valider et générer la requête intake (Ctrl+Entrée)"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Valider la requête</span>
              {activeFilterCount > 0 && (
                <span className="rounded-full bg-slate-950/20 px-1.5 py-0.5 font-mono text-[10px] font-bold">
                  {activeFilterCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Sticky Live cat.search(...) Preview & Active Filter Chips Bar */}
        {meta && (
          <div className="border-t border-slate-800/70 bg-slate-900/70">
            <div className="mx-auto flex max-w-[1680px] flex-wrap items-center justify-between gap-2 px-4 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {activeFilterCount === 0 ? (
                  <span className="flex items-center gap-1.5 text-xs text-slate-400">
                    <Filter className="h-3.5 w-3.5 text-slate-500" />
                    Sélectionnez des facettes à gauche pour filtrer les{' '}
                    {meta.totalFiles.toLocaleString('fr-FR')} lignes en temps réel…
                  </span>
                ) : (
                  <>
                    {Object.entries(filters.facets).map(([col, vals]) => (
                      <span
                        key={col}
                        className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 py-0.5 pl-2.5 pr-1.5 font-mono text-[11px] text-sky-200"
                      >
                        <span className="text-sky-400">{col}=</span>
                        <span className="max-w-[200px] truncate">
                          {vals.length <= 2
                            ? vals.join(', ')
                            : `${vals.slice(0, 2).join(', ')} +${vals.length - 2}`}
                        </span>
                        <button
                          type="button"
                          onClick={() => clearFacetColumn(col)}
                          className="ml-0.5 rounded-full p-0.5 hover:bg-sky-500/20"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}

                    {filters.pathQuery.trim() && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 py-0.5 pl-2.5 pr-1.5 font-mono text-[11px] text-indigo-200">
                        <span className="text-indigo-400">
                          {filters.pathRegex ? 'path~=' : 'path:'}
                        </span>
                        <span className="max-w-[140px] truncate">{filters.pathQuery}</span>
                        <button
                          type="button"
                          onClick={() => setFilters((p) => ({ ...p, pathQuery: '' }))}
                          className="ml-0.5 rounded-full p-0.5 hover:bg-indigo-500/20"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}

                    {(filters.yearFrom.trim() || filters.yearTo.trim()) && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 py-0.5 pl-2.5 pr-1.5 font-mono text-[11px] text-amber-200">
                        <span>
                          période: {filters.yearFrom || '…'} → {filters.yearTo || '…'}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setFilters((p) => ({ ...p, yearFrom: '', yearTo: '' }))
                          }
                          className="ml-0.5 rounded-full p-0.5 hover:bg-amber-500/20"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}

                    {filters.requireAllOn.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 py-0.5 pl-2.5 pr-1.5 font-mono text-[11px] text-emerald-200">
                        <span>require_all_on=[{filters.requireAllOn.join(', ')}]</span>
                        <button
                          type="button"
                          onClick={() => setFilters((p) => ({ ...p, requireAllOn: [] }))}
                          className="ml-0.5 rounded-full p-0.5 hover:bg-emerald-500/20"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}

                    <button
                      type="button"
                      onClick={resetAllFilters}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-slate-400 hover:bg-slate-800 hover:text-rose-300"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Réinitialiser
                    </button>
                  </>
                )}
              </div>

              {/* Inline cat.search quick copy */}
              <div className="flex max-w-full items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/90 px-2.5 py-1">
                <Code2 className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                <code
                  onClick={() => setValidateOpen(true)}
                  title="Cliquer pour ouvrir la fenêtre de validation"
                  className="max-w-[260px] cursor-pointer truncate font-mono text-[11px] text-sky-200 hover:text-white lg:max-w-[420px]"
                >
                  {inlineIntake.searchCall}
                </code>
                <button
                  type="button"
                  onClick={handleCopyInline}
                  title="Copier cat.search(...)"
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                >
                  {inlineCopied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleCopyShareUrl}
                  title="Copier l'URL partageable (catalogue + filtres)"
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                >
                  {shareCopied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Link2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </header>

      {/* Main Content Area */}
      {!meta ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900/70 p-8 shadow-2xl">
            {loadError || loadProgress.stage === 'idle' ? (
              <div className="space-y-5">
                <div className="text-center">
                  <div
                    className={`mx-auto flex h-12 w-12 items-center justify-center rounded-2xl ${
                      loadError
                        ? 'bg-rose-500/15 text-rose-400'
                        : 'bg-sky-500/15 text-sky-400'
                    }`}
                  >
                    {loadError ? <X className="h-6 w-6" /> : <Database className="h-6 w-6" />}
                  </div>
                  <h2 className="mt-3 text-base font-semibold text-white">
                    {loadError
                      ? 'Catalogue demandé introuvable'
                      : 'Choisissez un catalogue à explorer'}
                  </h2>
                  {loadError && (
                    <p className="mt-1 text-xs leading-relaxed text-slate-400">{loadError}</p>
                  )}
                  {activeFilterCount > 0 && (
                    <p className="mt-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
                      {activeFilterCount} filtre{activeFilterCount > 1 ? 's' : ''} détecté
                      {activeFilterCount > 1 ? 's' : ''} dans l’URL — ils seront appliqués
                      automatiquement dès le chargement du catalogue.
                    </p>
                  )}
                </div>

                {/* Quick picker from discovered THREDDS, local server, or cached catalogs */}
                {threddsErrors.length > 0 && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
                    Impossible de scanner THREDDS : {threddsErrors[0].message}
                  </div>
                )}

                {(serverCatalogs.length > 0 || cachedCatalogs.length > 0) && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Catalogues disponibles ({serverCatalogs.length + localOnlyCached.length})
                      </p>
                      {threddsCatalogs.length > 0 && (
                        <span className="text-[10.5px] text-slate-500">
                          Cliquez pour télécharger & mettre en cache
                        </span>
                      )}
                    </div>
                    <div className="max-h-72 space-y-1.5 overflow-y-auto pr-0.5">
                      {serverCatalogs.map((srv) => {
                        const isCached = cachedCatalogs.some(
                          (c) =>
                            c.sourceUrl === srv.url ||
                            c.sourceName.toLowerCase() === srv.name.toLowerCase(),
                        );
                        return (
                          <button
                            key={srv.url}
                            type="button"
                            onClick={() => void loadCatalogEntry(srv)}
                            className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-left text-xs transition-colors hover:border-sky-500/50 hover:bg-slate-800/70"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              {srv.source === 'thredds' ? (
                                <Cloud className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                              ) : srv.source === 'prebuilt' ? (
                                <Zap className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                              ) : (
                                <Database className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                              )}
                              <span className="min-w-0">
                                <span className="block truncate font-mono font-medium text-slate-100">
                                  {srv.name}
                                </span>
                                {srv.totalFiles ? (
                                  <span className="block text-[10.5px] text-slate-500">
                                    {srv.totalFiles.toLocaleString('fr-FR')} lignes
                                    {srv.totalDatasets
                                      ? ` · ${srv.totalDatasets.toLocaleString('fr-FR')} datasets`
                                      : ''}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2 text-[11px] text-slate-400">
                              {isCached ? (
                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                                  En cache
                                </span>
                              ) : srv.source === 'thredds' ? (
                                <span className="inline-flex items-center gap-1 rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">
                                  <Download className="h-3 w-3" />
                                  THREDDS
                                </span>
                              ) : srv.source === 'prebuilt' ? (
                                <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">
                                  Index
                                </span>
                              ) : null}
                              <span>{srv.sizeBytes ? fmtSizeShort(srv.sizeBytes) : ''}</span>
                            </span>
                          </button>
                        );
                      })}
                      {localOnlyCached.map((entry) => (
                        <button
                          key={entry.cacheKey}
                          type="button"
                          onClick={() => void loadCachedCatalog(entry.cacheKey)}
                          className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-left text-xs hover:border-emerald-500/50 hover:bg-slate-800/70"
                        >
                          <span className="truncate font-mono font-medium text-slate-100">
                            {entry.sourceName}
                          </span>
                          <span className="shrink-0 text-[11px] text-emerald-400">
                            Cache ({entry.totalFiles.toLocaleString('fr-FR')} fichiers)
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
                  >
                    <Upload className="h-4 w-4" />
                    Choisir un fichier .csv.gz / .csv
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                <div className="flex items-center gap-3">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
                    <Loader2 className="h-6 w-6 animate-spin" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-white">{loadProgress.message}</h2>
                    {loadProgress.detail && (
                      <p className="mt-0.5 truncate font-mono text-xs text-slate-400">
                        {loadProgress.detail}
                      </p>
                    )}
                  </div>
                </div>

                <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-sky-500 to-indigo-400 transition-all duration-300"
                    style={{ width: `${Math.max(6, loadProgress.percent ?? 15)}%` }}
                  />
                </div>

                <div className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3.5 text-[11px] leading-relaxed text-slate-400">
                  <p className="font-medium text-slate-300">
                    Cache persistant « une fois pour toutes »
                  </p>
                  <p className="mt-1">
                    Au 1er chargement, DuckDB-WASM parcourt le{' '}
                    <code className="text-slate-200">.csv.gz</code> en streaming et génère un index
                    agrégé ultra-compact (~1–5 Mo) stocké dans votre navigateur (OPFS) avec le
                    fichier source. Tous les chargements suivants s’ouvrent en moins d’une seconde,
                    hors ligne.
                  </p>
                </div>
              </div>
            )}
          </div>
        </main>
      ) : (
        <div className="mx-auto flex w-full max-w-[1680px] flex-1 flex-col gap-5 px-4 py-5 lg:flex-row">
          {/* Left Sidebar: Dynamic Facets */}
          <aside className="w-full shrink-0 space-y-2.5 lg:sticky lg:top-[116px] lg:max-h-[calc(100vh-132px)] lg:w-[320px] lg:overflow-y-auto lg:pr-1">
            {isLoadingCatalog && (
              <div className="space-y-1.5 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2.5 text-xs text-sky-200">
                <div className="flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate font-medium">{loadProgress.message}</span>
                </div>
                {loadProgress.detail && (
                  <p className="truncate font-mono text-[10.5px] text-sky-300/80">
                    {loadProgress.detail}
                  </p>
                )}
                {typeof loadProgress.percent === 'number' && (
                  <div className="h-1 overflow-hidden rounded-full bg-slate-900/70">
                    <div
                      className="h-full rounded-full bg-sky-400 transition-all duration-300"
                      style={{ width: `${Math.max(5, loadProgress.percent)}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            {loadError && (
              <div className="flex items-start justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <span className="leading-snug">{loadError}</span>
                <button
                  type="button"
                  onClick={() => setLoadError(null)}
                  className="shrink-0 rounded p-0.5 text-rose-300 hover:bg-rose-500/20"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Facet Cards */}
            {meta.facetColumns.map((col) => (
              <FacetCard
                key={col}
                column={col}
                result={facets[col]}
                selectedValues={filters.facets[col] ?? []}
                searchTerm={facetSearchTerms[col] ?? ''}
                onSearchChange={handleFacetSearchChange}
                onToggleValue={toggleFacetValue}
                onSelectMany={selectManyFacetValues}
                onClearColumn={clearFacetColumn}
                defaultOpen={DEFAULT_OPEN_FACETS.has(col)}
              />
            ))}

            {/* Advanced Filters: Path, Period, require_all_on */}
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/50">
              <button
                type="button"
                onClick={() => setAdvancedOpen((o) => !o)}
                className="flex w-full items-center justify-between px-3 py-2.5 text-left"
              >
                <span className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
                  Filtres avancés (période, path, require_all_on)
                </span>
                <span className="text-[11px] text-slate-500">{advancedOpen ? '−' : '+'}</span>
              </button>

              {advancedOpen && (
                <div className="space-y-4 border-t border-slate-800/70 p-3 text-xs">
                  {/* Period Overlap */}
                  {(meta.periodStartColumn || meta.periodEndColumn) && (
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-slate-400">
                        Période couverte (années)
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={filters.yearFrom}
                          onChange={(e) => {
                            setPage(1);
                            setFilters((p) => ({ ...p, yearFrom: e.target.value }));
                          }}
                          placeholder="Début (ex: 1950)"
                          className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                        />
                        <input
                          type="text"
                          value={filters.yearTo}
                          onChange={(e) => {
                            setPage(1);
                            setFilters((p) => ({ ...p, yearTo: e.target.value }));
                          }}
                          placeholder="Fin (ex: 2014)"
                          className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}

                  {/* Path Search (only available when raw source CSV is present) */}
                  {meta.pathColumn && meta.hasRawSource !== false && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <label className="text-[11px] font-medium text-slate-400">
                          Filtre sur{' '}
                          <code className="font-mono text-slate-300">{meta.pathColumn}</code>
                        </label>
                        <label className="flex cursor-pointer items-center gap-1 text-[11px] text-slate-400">
                          <input
                            type="checkbox"
                            checked={filters.pathRegex}
                            onChange={(e) => {
                              setPage(1);
                              setFilters((p) => ({ ...p, pathRegex: e.target.checked }));
                            }}
                            className="rounded border-slate-600 bg-slate-950"
                          />
                          Regex
                        </label>
                      </div>
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                        <input
                          type="text"
                          value={filters.pathQuery}
                          onChange={(e) => {
                            setPage(1);
                            setFilters((p) => ({ ...p, pathQuery: e.target.value }));
                          }}
                          placeholder={filters.pathRegex ? 'ex: _20[0-9]{2}0101-' : 'ex: 20000601'}
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 py-1.5 pl-8 pr-2.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}

                  {/* require_all_on */}
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-slate-400">
                      <code className="font-mono text-emerald-300">require_all_on</code>{' '}
                      (intersection stricte)
                    </label>
                    <p className="mb-2 text-[10.5px] leading-snug text-slate-500">
                      Exige que chaque groupe sélectionné contienne toutes les valeurs cochées dans
                      les autres facettes.
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {meta.facetColumns.slice(0, 8).map((col) => {
                        const active = filters.requireAllOn.includes(col);
                        return (
                          <button
                            key={col}
                            type="button"
                            onClick={() => toggleRequireAllOn(col)}
                            className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                              active
                                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                                : 'border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                            }`}
                          >
                            {col}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </aside>

          {/* Right Workspace: KPIs + Results */}
          <main className="min-w-0 flex-1 space-y-4">
            {/* KPI Strip */}
            <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-3.5">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Fichiers correspondants</span>
                  <span className="font-mono text-sky-400">{percentFiles}%</span>
                </div>
                <div className="mt-1 font-mono text-xl font-bold tabular-nums text-white">
                  {stats ? stats.matchingFiles.toLocaleString('fr-FR') : '—'}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-3.5">
                <div className="text-[11px] text-slate-400">Datasets uniques</div>
                <div className="mt-1 font-mono text-xl font-bold tabular-nums text-sky-300">
                  {stats ? stats.matchingDatasets.toLocaleString('fr-FR') : '—'}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-3.5">
                <div className="text-[11px] text-slate-400">Couverture</div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-slate-200">
                  {stats?.uniqueSources !== undefined && (
                    <span>
                      <strong className="text-white">{stats.uniqueSources}</strong> modèles
                    </span>
                  )}
                  {stats?.uniqueExperiments !== undefined && (
                    <span>
                      <strong className="text-white">{stats.uniqueExperiments}</strong> exp.
                    </span>
                  )}
                  {stats?.uniqueVariables !== undefined && (
                    <span>
                      <strong className="text-white">{stats.uniqueVariables}</strong> var.
                    </span>
                  )}
                  {stats?.uniqueSources === undefined && (
                    <span>{meta.facetColumns.length} facettes actives</span>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-3.5">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Temps requête DuckDB</span>
                  <Zap className="h-3.5 w-3.5 text-emerald-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="font-mono text-xl font-bold tabular-nums text-emerald-300">
                    {stats ? `${stats.queryMs} ms` : '—'}
                  </span>
                  {stats && (
                    <span className="text-[10.5px] text-slate-500">
                      {stats.usedAggTable ? 'index RAM' : 'stream OPFS'}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {queryError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
                Erreur DuckDB : {queryError}
              </div>
            )}

            {/* View Switcher Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-900/70 p-1">
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('datasets');
                    setSortColumn(null);
                    setPage(1);
                  }}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    viewMode === 'datasets'
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5" />
                  Datasets agrégés
                </button>
                {meta.hasRawSource !== false && (
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('files');
                      setSortColumn(null);
                      setPage(1);
                    }}
                    className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      viewMode === 'files'
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    Fichiers ({stats ? stats.matchingFiles.toLocaleString('fr-FR') : '…'})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewMode('distribution')}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    viewMode === 'distribution'
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <BarChart3 className="h-3.5 w-3.5" />
                  Distribution
                </button>
              </div>

              {queryLoading && (
                <span className="flex items-center gap-1.5 text-xs text-sky-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Calcul DuckDB…
                </span>
              )}
            </div>

            {/* Active View Body */}
            {viewMode === 'distribution' ? (
              <DistributionView
                facets={facets}
                facetColumns={meta.facetColumns}
                onToggleValue={toggleFacetValue}
              />
            ) : (
              <ResultsTable
                table={table}
                viewMode={viewMode}
                facetColumns={meta.facetColumns}
                pathColumn={meta.pathColumn}
                sortColumn={sortColumn}
                sortDir={sortDir}
                loading={queryLoading}
                onSort={handleSort}
                onPageChange={setPage}
                onPageSizeChange={(sz) => {
                  setPageSize(sz);
                  setPage(1);
                }}
                onCellFilterClick={toggleFacetValue}
              />
            )}
          </main>
        </div>
      )}

      {/* Validate / Intake Codegen Modal */}
      <ValidateModal
        open={validateOpen}
        onClose={() => setValidateOpen(false)}
        filters={filters}
        meta={meta}
        catalogJsonPath={serverCatalogs.find((entry) =>
          entry.url === meta?.sourceUrl || entry.name === meta?.sourceName,
        )?.catalogJsonPath}
        stats={stats}
        onCopyShareUrl={handleCopyShareUrl}
        shareCopied={shareCopied}
      />

      {/* Cache Management Modal */}
      <CacheModal
        open={cacheModalOpen}
        onClose={() => setCacheModalOpen(false)}
        activeMeta={meta}
        onSelectCached={(key) => void loadCachedCatalog(key)}
        onRebuildActive={() => {
          if (!meta) return;
          const match = serverCatalogs.find(
            (s) =>
              s.url === meta.sourceUrl ||
              s.name.toLowerCase() === meta.sourceName.toLowerCase(),
          );
          if (match) {
            void loadCatalogEntry(match, true);
          } else if (meta.sourceUrl) {
            void loadUrlCatalog(meta.sourceUrl, meta.sourceName, true);
          }
        }}
      />
    </div>
  );
}
export default App;
