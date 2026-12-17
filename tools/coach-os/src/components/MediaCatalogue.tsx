import { useEffect, useState, type FormEvent } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { deriveMediaCaptionIssues } from '../../../../src/lib/mediaModel';
import type { CoachMediaCataloguePage, MediaCatalogueView } from '../lib/mediaCatalogueCache';
import { MEDIA_CATALOGUE_VIEWS } from '../lib/mediaCatalogueView';
import MediaImageUpload from './MediaImageUpload';
import MediaStreamUpload from './MediaStreamUpload';
import MediaRemoteImport from './MediaRemoteImport';
import MediaAssetPicker from './MediaAssetPicker';
import MediaCaptionManager from './MediaCaptionManager';
import MediaInformationManager from './MediaInformationManager';
import MediaAdoptionReview from './MediaAdoptionReview';
import MediaLifecycleManager from './MediaLifecycleManager';
import MediaReconciliationControl from './MediaReconciliationControl';
import CoachDialog from './CoachDialog';
import CoachMediaPreview from './CoachMediaPreview';
import { useMediaCaptionBatchWorkflow } from './MediaCaptionBatchWorkflow';
import { useMediaWalkthrough } from './MediaWalkthrough';

/** One label per catalogue view; a view without a label is a compile error, so every view gets a chip. */
const MEDIA_CATALOGUE_VIEW_LABELS: Record<MediaCatalogueView, string> = {
  'all': 'All assets',
  'needs-review': 'Needs review',
  'metadata-review': 'Metadata review',
  'possible-duplicate': 'Possible duplicates',
  'failed': 'Failed',
  'unattached': 'Unattached',
  'retired': 'Retired',
  'superseded': 'Superseded',
};

interface Props {
  initialPage: CoachMediaCataloguePage;
}

export default function MediaCatalogue({ initialPage }: Props) {
  const [catalogue, setCatalogue] = useState(initialPage);
  const [search, setSearch] = useState(initialPage.search);
  const [loading, setLoading] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(true);
  const [editingAsset, setEditingAsset] = useState<MediaCatalogueItem | null>(null);
  const [previewingAsset, setPreviewingAsset] = useState<MediaCatalogueItem | null>(null);
  const [captionAsset, setCaptionAsset] = useState<MediaCatalogueItem | null>(null);
  const [captionBatchResetKey, setCaptionBatchResetKey] = useState(0);
  const [sizeWarningMb, setSizeWarningMb] = useState(100);
  const [durationWarningMinutes, setDurationWarningMinutes] = useState(5);
  const [lifecycleAction, setLifecycleAction] = useState<{ asset: MediaCatalogueItem; mode: 'retire' | 'replace' | 'delete' } | null>(null);
  const [detailRefreshError, setDetailRefreshError] = useState<string | null>(null);

  useEffect(() => {
    const offline = () => {
      setBrowserOnline(false);
      setCatalogue((current) => ({ ...current, source: current.assets.length ? 'cache' : 'empty', online: false, error: 'Showing cached data while this browser is offline.' }));
    };
    const online = () => setBrowserOnline(true);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    const storedWarnings = window.localStorage.getItem('coach-os:media-usage-warnings');
    if (storedWarnings) {
      try {
        const parsed = JSON.parse(storedWarnings) as { sizeMb?: number; durationMinutes?: number };
        if (typeof parsed.sizeMb === 'number' && parsed.sizeMb >= 0) setSizeWarningMb(parsed.sizeMb);
        if (typeof parsed.durationMinutes === 'number' && parsed.durationMinutes >= 0) setDurationWarningMinutes(parsed.durationMinutes);
      } catch {}
    }
    if (!navigator.onLine) offline();
    else void loadCatalogue({ refresh: true, page: 1, search: initialPage.search });
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, []);

  async function loadCatalogue({ refresh = false, page = catalogue.page, search: requestedSearch = search, view = catalogue.view }: { refresh?: boolean; page?: number; search?: string; view?: MediaCatalogueView } = {}) {
    setLoading(true);
    const url = new URL('/api/media-catalogue', window.location.origin);
    if (requestedSearch) url.searchParams.set('q', requestedSearch);
    url.searchParams.set('page', String(page));
    url.searchParams.set('pageSize', String(catalogue.pageSize));
    if (refresh) url.searchParams.set('refresh', '1');
    if (view !== 'all') url.searchParams.set('view', view);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Coach OS catalogue request failed (HTTP ${response.status})`);
      const next = await response.json() as CoachMediaCataloguePage;
      setCatalogue(next);
      setCaptionBatchResetKey((current) => current + 1);
      setBrowserOnline(next.online || navigator.onLine);
      const browserUrl = new URL(window.location.href);
      requestedSearch ? browserUrl.searchParams.set('q', requestedSearch) : browserUrl.searchParams.delete('q');
      page > 1 ? browserUrl.searchParams.set('page', String(page)) : browserUrl.searchParams.delete('page');
      view !== 'all' ? browserUrl.searchParams.set('view', view) : browserUrl.searchParams.delete('view');
      window.history.replaceState(null, '', browserUrl);
      return next;
    } catch (error) {
      setBrowserOnline(false);
      // The request that failed here is to Coach OS's own API route, not to
      // production — blaming the production catalogue sends the next person
      // to Cloudflare for a local failure (#110's lesson, again).
      const reason = error instanceof Error && error.message ? error.message : 'Coach OS catalogue request failed';
      setCatalogue((current) => ({ ...current, source: current.assets.length ? 'cache' : 'empty', online: false, error: `Showing cached data — ${reason}.` }));
      return null;
    } finally {
      setLoading(false);
    }
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    void loadCatalogue({ page: 1, search });
  }

  function saveUsageWarnings() {
    window.localStorage.setItem('coach-os:media-usage-warnings', JSON.stringify({ sizeMb: sizeWarningMb, durationMinutes: durationWarningMinutes }));
  }

  async function beginEditing(asset: MediaCatalogueItem) {
    if (!mutationsOnline) return;
    setDetailRefreshError(null);
    const response = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}/reconciliations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandKey: `command:coach-os-asset-reconciliation:${crypto.randomUUID()}` }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: string };
      setDetailRefreshError(payload.error || 'Could not refresh provider facts for this Media Asset.');
      return;
    }
    const refreshed = await loadCatalogue({ refresh: true, page: catalogue.page });
    if (!refreshed) return;
    setEditingAsset(refreshed.assets.find((candidate) => candidate.stableId === asset.stableId) || asset);
  }

  function updateCaptionState(stableId: string, state: Pick<MediaCatalogueItem, 'containsSpokenInstruction' | 'captionTracks' | 'mediaIssues'>) {
    setCatalogue((current) => ({ ...current, assets: current.assets.map((asset) => asset.stableId === stableId ? { ...asset, ...state } : asset) }));
    setCaptionAsset((current) => current?.stableId === stableId ? { ...current, ...state } : current);
  }

  const cached = catalogue.source !== 'live' || !catalogue.online || !browserOnline;
  const mutationsOnline = browserOnline && catalogue.online;
  const captionBatch = useMediaCaptionBatchWorkflow({
    assets: catalogue.assets,
    online: mutationsOnline,
    resetKey: captionBatchResetKey,
    onCaptionTrack: (stableId, track) => setCatalogue((current) => ({
      ...current,
      assets: current.assets.map((asset) => asset.stableId === stableId
        ? withCaptionQuality({ ...asset, captionTracks: [...asset.captionTracks.filter((candidate) => candidate.language !== track.language), track] })
        : asset),
    })),
  });
  const walkthrough = useMediaWalkthrough({
    assets: catalogue.assets,
    online: mutationsOnline,
    onAssetChange: (updated) => setCatalogue((current) => ({ ...current, assets: current.assets.map((asset) => asset.stableId === updated.stableId ? updated : asset) })),
    onOpenInformation: (asset) => void beginEditing(asset),
  });

  return (
    <section className="media-workspace mx-auto max-w-7xl px-4 py-6 text-coach-ink">
      <div className="mb-6 flex flex-col gap-4 rounded-xl border border-coach-border bg-coach-card p-5 shadow-sm sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-bold text-coach-ink">Media Catalogue</h1>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
            <span className={`rounded-full px-3 py-1 font-semibold ${cached ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>
              {cached ? 'Cached catalogue · may be stale' : 'Live catalogue'}
            </span>
            <span className="text-coach-muted">{catalogue.cachedAt ? `Last refreshed ${formatDate(catalogue.cachedAt)}` : 'Not refreshed yet'}</span>
          </div>
          {/* The reason, not a guess at it. This printed "the production catalogue
              is unavailable" for every cached load — including a plain page
              render, where the reason is only that nothing has refreshed yet.
              A local condition reported as a provider outage sends the next
              person to Cloudflare to debug a string. */}
          {cached && catalogue.error && <p className="mt-2 text-sm text-amber-800">{catalogue.error}</p>}
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <MediaAdoptionReview online={mutationsOnline} onChanged={async () => { await loadCatalogue({ refresh: true, page: 1 }); }} />
          <MediaImageUpload online={mutationsOnline} onComplete={async (asset) => { const title = asset.title || ''; setSearch(title); await loadCatalogue({ refresh: true, page: 1, search: title }); }} />
          <MediaStreamUpload online={mutationsOnline} onComplete={async (asset) => { const title = asset.title || ''; setSearch(title); await loadCatalogue({ refresh: true, page: 1, search: title }); }} />
          <MediaRemoteImport online={mutationsOnline} onComplete={async (asset) => { const title = asset.title || ''; setSearch(title); await loadCatalogue({ refresh: true, page: 1, search: title }); }} />
          <button type="button" disabled={!browserOnline || loading} onClick={() => void loadCatalogue({ refresh: true, page: catalogue.page })} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:cursor-not-allowed disabled:bg-slate-400">
            {loading ? 'Refreshing…' : 'Refresh catalogue'}
          </button>
          {captionBatch.trigger}
          {walkthrough.trigger}
          {walkthrough.pageControl}
        </div>
      </div>

      <div className="mb-5">
        <MediaReconciliationControl
          summary={catalogue.reconciliation}
          online={mutationsOnline}
          onChanged={async () => { await loadCatalogue({ refresh: true, page: catalogue.page }); }}
        />
        {detailRefreshError && <p role="alert" className="mt-2 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">{detailRefreshError}</p>}
      </div>

      <form onSubmit={submitSearch} className="mb-5 flex flex-col gap-2 sm:flex-row">
        <label className="sr-only" htmlFor="media-search">Search Media Catalogue</label>
        <input id="media-search" value={search} onChange={(event) => setSearch(event.target.value)} className="min-w-0 flex-1 rounded-lg border border-coach-border bg-coach-card px-4 py-2 text-coach-ink" placeholder="Search filename, provider, type, or state" />
        <button type="submit" disabled={loading} className="rounded-lg bg-coach-accent px-5 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Search</button>
      </form>

      <div className="mb-5 flex flex-wrap gap-2" aria-label="Media Catalogue cleanup views">
        {MEDIA_CATALOGUE_VIEWS.map((view) => { const label = MEDIA_CATALOGUE_VIEW_LABELS[view]; return <button key={view} type="button" aria-pressed={catalogue.view === view} disabled={loading} onClick={() => void loadCatalogue({ page: 1, view })} className={`rounded-full border px-3 py-1.5 text-sm font-semibold transition-colors ${catalogue.view === view ? 'border-coach-accent bg-coach-accent text-white' : 'border-coach-border bg-coach-card text-coach-muted hover:bg-coach-accent-soft hover:text-coach-accent'}`}>{label}</button>; })}
      </div>

      <details className="mb-5 rounded-lg border border-coach-border bg-coach-card p-4">
        <summary className="cursor-pointer font-semibold text-coach-ink">Usage warning settings</summary>
        <div className="mt-4 flex flex-wrap items-end gap-4">
          <label className="text-sm font-medium text-coach-ink">Size warning threshold in MB
            <input type="number" min="0" step="any" value={sizeWarningMb} onChange={(event) => setSizeWarningMb(Number(event.target.value))} className="mt-1 block w-40 rounded border border-coach-border px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-coach-ink">Duration warning threshold in minutes
            <input type="number" min="0" step="any" value={durationWarningMinutes} onChange={(event) => setDurationWarningMinutes(Number(event.target.value))} className="mt-1 block w-40 rounded border border-coach-border px-3 py-2" />
          </label>
          <button type="button" onClick={saveUsageWarnings} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover">Save usage warnings</button>
          <p className="basis-full text-xs text-coach-muted">Warnings are advisory only and never block, retire, or delete Media Assets.</p>
        </div>
      </details>

      {catalogue.assets.length ? (
        <MediaAssetPicker onPreview={browserOnline ? setPreviewingAsset : undefined} assets={catalogue.assets} usageWarnings={{ sizeBytes: sizeWarningMb * 1024 * 1024, durationSeconds: durationWarningMinutes * 60 }} actions={(asset) => asset.managementStatus === 'managed' ? <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={!mutationsOnline} onClick={() => void beginEditing(asset)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Manage information</button>
          {asset.mediaType !== 'video' && <button type="button" disabled={!browserOnline} onClick={() => setPreviewingAsset(asset)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Preview image</button>}
          {asset.provider === 'cloudflare-stream' && asset.mediaType === 'video' && <button type="button" disabled={!browserOnline} onClick={() => setPreviewingAsset(asset)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Preview video</button>}
          {asset.provider === 'cloudflare-stream' && asset.mediaType === 'video' && <button type="button" disabled={!mutationsOnline} onClick={() => setCaptionAsset(asset)} className="rounded border border-coach-accent px-3 py-2 text-sm font-semibold text-coach-accent transition-colors hover:bg-coach-accent-soft disabled:opacity-40">Manage Caption Tracks</button>}
          {captionBatch.reviewControl(asset)}
          {walkthrough.reviewControl(asset)}
          <details className="w-full">
            <summary className="cursor-pointer text-xs text-coach-muted">Manage asset</summary>
            <div className="mt-2 flex flex-wrap gap-2">
              {asset.lifecycleStatus === 'active' && <button type="button" disabled={!mutationsOnline} onClick={() => setLifecycleAction({ asset, mode: 'retire' })} className="rounded border border-amber-300 px-3 py-2 text-sm font-semibold text-amber-900 disabled:opacity-40">Retire</button>}
              <button type="button" disabled={!mutationsOnline} onClick={() => setLifecycleAction({ asset, mode: 'replace' })} className="rounded border border-coach-accent px-3 py-2 text-sm font-semibold text-coach-accent transition-colors hover:bg-coach-accent-soft disabled:opacity-40">Replace binary</button>
              <button type="button" disabled={!mutationsOnline} onClick={() => setLifecycleAction({ asset, mode: 'delete' })} className="rounded border border-red-300 px-3 py-2 text-sm font-semibold text-red-800 disabled:opacity-40">Permanently delete</button>
            </div>
          </details>
        </div> : null} />
      ) : (
        <div className="rounded-xl border border-dashed border-coach-border bg-coach-card p-10 text-center text-coach-muted">
          {catalogue.cachedAt ? 'No Media Assets match this search.' : 'No cached Media Catalogue is available yet.'}
        </div>
      )}

      <nav aria-label="Media Catalogue pages" className="mt-6 flex items-center justify-between rounded-xl border border-coach-border bg-coach-card p-4 shadow-sm">
        <button type="button" disabled={catalogue.page <= 1 || loading} onClick={() => void loadCatalogue({ page: catalogue.page - 1 })} className="rounded border border-coach-border bg-coach-card px-3 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Previous page</button>
        <span className="text-sm text-coach-muted">Page {catalogue.page} of {catalogue.totalPages} · {catalogue.total} assets</span>
        <button type="button" disabled={catalogue.page >= catalogue.totalPages || loading} onClick={() => void loadCatalogue({ page: catalogue.page + 1 })} className="rounded border border-coach-border bg-coach-card px-3 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Next page</button>
      </nav>

      {/* Before Manage information so that dialog, opened from the review list, sits on top. */}
      {walkthrough.overlays}
      {editingAsset && <MediaInformationManager
        asset={editingAsset}
        online={mutationsOnline}
        onAssetChange={(updated, close) => {
          setCatalogue((current) => ({ ...current, assets: current.assets.map((asset) => asset.stableId === updated.stableId ? updated : asset) }));
          if (close) setEditingAsset(null);
        }}
        onClose={() => setEditingAsset(null)}
      />}
      {captionAsset && <MediaCaptionManager asset={captionAsset} online={mutationsOnline} onStateChange={(state) => updateCaptionState(captionAsset.stableId, state)} onCommandsReconciled={(commands) => captionBatch.reconcileCommands(captionAsset.stableId, commands)} onClose={() => setCaptionAsset(null)} />}
      {previewingAsset && <CoachDialog
        onClose={() => setPreviewingAsset(null)}
        aria-label={`Preview ${previewingAsset.title || previewingAsset.filename || previewingAsset.providerAssetId}`}
        className="max-w-4xl rounded-2xl bg-slate-950 text-white backdrop:bg-slate-950/70"
      >
        <section className="p-4">
          <div className="mb-3 flex items-center justify-between text-white">
            <h2 className="font-bold">{previewingAsset.title || previewingAsset.filename || previewingAsset.providerAssetId}</h2>
            <button type="button" aria-label="Close media preview" onClick={() => setPreviewingAsset(null)} className="rounded border border-white/40 px-3 py-1 text-sm font-semibold">Close</button>
          </div>
          <div className={`flex items-center justify-center overflow-hidden rounded-xl bg-black ${previewingAsset.mediaType === 'video' ? 'aspect-video' : 'aspect-[4/3]'}`}>
            <CoachMediaPreview exerciseName={previewingAsset.title || previewingAsset.filename || previewingAsset.providerAssetId} media={[{
              mediaAssetStableId: previewingAsset.stableId,
              mediaType: previewingAsset.mediaType,
              isPrimary: true,
              displayOrder: 0,
              thumbnail: null,
            }]} />
          </div>
        </section>
      </CoachDialog>}
      {lifecycleAction && <MediaLifecycleManager asset={lifecycleAction.asset} mode={lifecycleAction.mode} online={mutationsOnline} onClose={() => setLifecycleAction(null)} onChanged={async () => {
        const nextSearch = lifecycleAction.mode === 'delete' ? search : lifecycleAction.asset.title || search;
        setSearch(nextSearch);
        await loadCatalogue({ refresh: true, page: 1, search: nextSearch });
      }} />}
      {captionBatch.overlays}
    </section>
  );
}

function withCaptionQuality(asset: MediaCatalogueItem): MediaCatalogueItem {
  return {
    ...asset,
    mediaIssues: deriveMediaCaptionIssues(asset.containsSpokenInstruction, asset.captionTracks),
  };
}

function formatDate(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(timestamp));
}
