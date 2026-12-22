import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import type { ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { browseExerciseMediaAssets, mergeExerciseMediaAssets, type ExerciseMediaSort, type ExerciseMediaTypeFilter } from '../lib/exerciseMediaCatalogue';
import type { CoachMediaCataloguePage } from '../lib/mediaCatalogueCache';
import MediaAssetPicker, { isAssociationReadyImage, isAssociationReadyMedia } from './MediaAssetPicker';
import MediaImageUpload from './MediaImageUpload';
import MediaStreamUpload from './MediaStreamUpload';
import MediaRemoteImport from './MediaRemoteImport';

export default function ExerciseMediaDrawer({ exerciseStableId, exerciseName, composition, onClose, onStage }: {
  exerciseStableId: string;
  exerciseName: string;
  composition: ExerciseMediaSnapshot[];
  onClose: () => void;
  onStage: (composition: ExerciseMediaSnapshot[]) => Promise<void>;
}) {
  const replacementKey = `coach-demo-replacement:${exerciseStableId}`;
  const [replacing, setReplacing] = useState(() => typeof window !== 'undefined' && sessionStorage.getItem(replacementKey) === '1');
  const replacementRef = useRef(replacing);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  function replacementMode(value: boolean) {
    replacementRef.current = value;
    if (value) sessionStorage.setItem(replacementKey, '1');
    else sessionStorage.removeItem(replacementKey);
    setReplacing(value);
    setStaged(false);
  }
  const [assets, setAssets] = useState<MediaCatalogueItem[]>([]);
  const [working, setWorking] = useState(() => normalizeComposition(composition));
  const workingRef = useRef(working);
  workingRef.current = working;
  const [online, setOnline] = useState(true);
  const [loading, setLoading] = useState(false);
  const [catalogueOpen, setCatalogueOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const savedComposition = useRef(JSON.stringify(normalizeComposition(composition)));
  const dialogRef = useRef<HTMLDivElement>(null);
  const replacementPanelRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (replacing) replacementPanelRef.current?.focus(); }, [replacing]);
  const [externalOpen, setExternalOpen] = useState(false);
  const [externalUrl, setExternalUrl] = useState('');
  const [staged, setStaged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<ExerciseMediaTypeFilter>('all');
  const [sort, setSort] = useState<ExerciseMediaSort>('newest');
  const [cataloguePage, setCataloguePage] = useState(0);
  const [catalogueTotal, setCatalogueTotal] = useState(0);
  const requestIdRef = useRef(0);
  const verifiedAssets = useRef<MediaCatalogueItem[]>([]);
  const thumbnailAssets = useMemo(() => assets.filter(isAssociationReadyImage), [assets]);
  const browsedAssets = useMemo(() => browseExerciseMediaAssets(assets, { search, type: typeFilter, sort }), [assets, search, typeFilter, sort]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  useEffect(() => {
    savedComposition.current = JSON.stringify(normalizeComposition(composition));
  }, [composition]);
  useEffect(() => {
    if (!catalogueOpen) return;
    requestIdRef.current += 1;
    const timeout = window.setTimeout(() => { void load({ page: 1 }); }, search ? 250 : 0);
    return () => window.clearTimeout(timeout);
  }, [catalogueOpen, search, typeFilter, sort]);

  async function close() {
    if (savingRef.current) return;
    if (JSON.stringify(prepareCompositionForStage(working)) !== savedComposition.current && !(await save(working))) return;
    onClose();
  }

  async function load({ page = 1, refresh = false, search: requestedSearch = search, preserved = verifiedAssets.current, showLoading = true }: {
    page?: number; refresh?: boolean; search?: string; preserved?: MediaCatalogueItem[]; showLoading?: boolean;
  } = {}) {
    const requestId = ++requestIdRef.current;
    if (showLoading) setLoading(true);
    try {
      let result = await fetchCataloguePage(page, refresh, requestedSearch);
      if (page === 1 && !refresh && !requestedSearch && result.source === 'empty') {
        result = await fetchCataloguePage(1, true, requestedSearch);
      }
      if (requestId !== requestIdRef.current) return null;
      const catalogue = page === 1 ? result.assets : mergeExerciseMediaAssets(assets, result.assets);
      const merged = mergeExerciseMediaAssets(catalogue, preserved);
      setAssets(merged);
      setCataloguePage(result.page);
      setCatalogueTotal(result.total);
      setOnline(result.online || navigator.onLine);
      return merged;
    } catch (cause) {
      if (requestId !== requestIdRef.current) return null;
      setError(cause instanceof Error ? cause.message : 'Media Catalogue is unavailable');
      setOnline(false);
      return null;
    } finally {
      if (showLoading && requestId === requestIdRef.current) setLoading(false);
    }
  }

  async function fetchCataloguePage(page: number, refresh: boolean, requestedSearch: string, requestedType = typeFilter) {
    const url = new URL('/api/media-catalogue', window.location.origin);
    url.searchParams.set('page', String(page));
    url.searchParams.set('pageSize', '24');
    if (requestedSearch) url.searchParams.set('q', requestedSearch);
    url.searchParams.set('type', requestedType);
    url.searchParams.set('sort', sort);
    url.searchParams.set('associationReady', '1');
    if (refresh) url.searchParams.set('refresh', '1');
    const response = await fetch(url);
    if (!response.ok) throw new Error('Media Catalogue is unavailable');
    return response.json() as Promise<CoachMediaCataloguePage>;
  }

  function withManaged(asset: MediaCatalogueItem) {
    if (!asset.associationUrl) throw new Error('This media is not ready to attach.');
    const current = workingRef.current;
    if (current.some((item) => item.mediaAssetStableId === asset.stableId)) return current;
    const attachment = {
      stableId: `exercise-media:${crypto.randomUUID()}`,
      mediaAssetStableId: asset.stableId,
      url: asset.associationUrl,
      mediaType: asset.mediaType,
      isPrimary: current.length === 0,
      displayOrder: current.length,
      caption: null,
      accessibilityDescription: null,
      thumbnail: null,
    };
    return normalizeComposition(replacing
      ? [attachment, ...current.slice(1)]
      : [...current, attachment]);
  }

  async function addManaged(asset: MediaCatalogueItem) {
    if (!mountedRef.current || replacing !== replacementRef.current) throw new Error('Reopen this upload to attach the finished media.');
    if (savingRef.current) throw new Error('Wait for the current media save to finish, then retry.');
    const next = withManaged(asset);
    setStaged(false);
    if (!(await save(next))) throw new Error('Media uploaded, but could not be saved to this exercise. Retry to attach it without uploading again.');
    workingRef.current = next;
    setWorking(next);
    if (replacing) { sessionStorage.removeItem(replacementKey); replacementRef.current = false; setReplacing(false); }
  }

  async function uploaded(asset: MediaCatalogueItem) {
    if (!isAssociationReadyMedia(asset)) throw new Error('Uploaded media is still processing.');
    verifiedAssets.current = mergeExerciseMediaAssets(verifiedAssets.current, [asset]);
    setAssets((current) => mergeExerciseMediaAssets(current, verifiedAssets.current));
    await addManaged(asset);
  }

  async function imported(asset: { stableId: string }) {
    const result = await fetchCataloguePage(1, true, asset.stableId, 'all');
    const importedAsset = result.assets.find((candidate) => candidate.stableId === asset.stableId);
    if (!importedAsset || !isAssociationReadyMedia(importedAsset)) throw new Error('Imported media is not Association-Ready yet');
    verifiedAssets.current = mergeExerciseMediaAssets(verifiedAssets.current, [importedAsset]);
    setAssets((current) => mergeExerciseMediaAssets(current, [importedAsset]));
    await addManaged(importedAsset);
  }

  function update(index: number, patch: Partial<ExerciseMediaSnapshot>) {
    setStaged(false);
    setWorking((items) => normalizeComposition(items.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item)));
  }

  function makePrimary(index: number) {
    setStaged(false);
    setWorking((items) => normalizeComposition([items[index], ...items.filter((_, itemIndex) => itemIndex !== index)]));
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (index < 1 || target < 1 || target >= working.length) return;
    const next = [...working];
    [next[index], next[target]] = [next[target], next[index]];
    setStaged(false);
    setWorking(normalizeComposition(next));
  }

  function remove(index: number) {
    setStaged(false);
    setWorking((items) => normalizeComposition(items.filter((_, itemIndex) => itemIndex !== index)));
  }

  async function save(items: ExerciseMediaSnapshot[]) {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = prepareCompositionForStage(items);
      await onStage(next);
      savedComposition.current = JSON.stringify(next);
      setStaged(true);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Media could not be saved. Your changes are still here; try again.');
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function trapFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); void close(); }
    if (event.key !== 'Tab') return;
    const nodes = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]') || []).filter((node) => node.getClientRects().length > 0);
    const first = nodes[0]; const last = nodes[nodes.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }

  return <div ref={dialogRef} tabIndex={-1} onKeyDown={trapFocus} role="dialog" aria-modal="true" aria-label={`Compose Exercise Media for ${exerciseName}`} className="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 p-4">
    <div className="ml-auto min-h-full w-full max-w-2xl rounded-xl bg-coach-card p-6 shadow-2xl">
      <div className="flex items-start justify-between gap-4">
        <div><h2 className="text-2xl font-extrabold">Exercise media</h2><p className="text-sm text-slate-600">{exerciseName || 'New exercise'}</p></div>
        <button type="button" aria-label="Close Exercise Media drawer" disabled={saving} onClick={() => void close()} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Done</button>
      </div>

      <section aria-label="Ordered Exercise Media" className="mt-5 space-y-3"><fieldset disabled={saving || replacing} className="min-w-0 space-y-3">
        <h3 className="text-lg font-extrabold">Demonstration</h3>
        {working.length === 0 && <p className="rounded border border-dashed border-coach-border p-4 text-sm text-coach-muted">Upload a video or image to demonstrate this exercise.</p>}
        {working.map((item, index) => {
          const asset = assets.find((candidate) => candidate.stableId === item.mediaAssetStableId);
          const label = asset?.title || asset?.filename || item.caption || (item.mediaType === 'external' ? 'Linked demonstration' : `${exerciseName || 'Exercise'} ${item.mediaType}`);
          return <article key={item.stableId} aria-label={`${index + 1}. ${label}`} className="rounded-xl border border-coach-border bg-coach-card p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><p className="text-xs font-bold uppercase tracking-wide text-coach-accent">{item.isPrimary ? 'Primary Demo' : `Supplemental Media ${index}`}</p><h4 className="font-bold">{label}</h4><p className="text-xs text-coach-muted">{item.mediaType}</p></div>
              <div className="flex flex-wrap gap-2">
                {item.isPrimary && <button type="button" onClick={() => replacementMode(true)} className="rounded border border-coach-accent px-2 py-1 text-xs font-bold text-coach-accent transition-colors hover:bg-coach-accent-soft">Replace demonstration</button>}
                {!item.isPrimary && <button type="button" onClick={() => makePrimary(index)} className="rounded border border-coach-border bg-coach-card px-2 py-1 text-xs font-bold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Make Primary Demo</button>}
                {!item.isPrimary && working.length > 2 && <><button type="button" aria-label={`Move ${label} up`} disabled={index <= 1} onClick={() => move(index, -1)} className="rounded border border-coach-border px-2 py-1 text-xs disabled:opacity-40">↑</button>
                <button type="button" aria-label={`Move ${label} down`} disabled={index === 0 || index >= working.length - 1} onClick={() => move(index, 1)} className="rounded border border-coach-border px-2 py-1 text-xs disabled:opacity-40">↓</button></>}
                <button type="button" onClick={() => remove(index)} className="rounded border border-red-200 px-2 py-1 text-xs font-bold text-red-700">Remove</button>
              </div>
            </div>
            <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-slate-600">Caption & preview options</summary><div className="mt-3 grid gap-3 md:grid-cols-2">
              <label className="text-sm font-semibold">Client caption (optional)<input aria-label={`Caption for ${label}`} value={item.caption ?? ''} onChange={(event) => update(index, { caption: event.target.value })} className="mt-1 w-full rounded border px-3 py-2" /></label>
              <label className="text-sm font-semibold">Visual description (optional)<textarea aria-label={`Accessibility Description for ${label}`} value={item.accessibilityDescription ?? ''} onChange={(event) => update(index, { accessibilityDescription: event.target.value })} className="mt-1 min-h-20 w-full rounded border px-3 py-2" /></label>
              {item.mediaType === 'video' && <label className="text-sm font-semibold">Poster time (seconds)<input aria-label={`Poster time for ${label}`} type="number" min={0} max={asset?.durationSeconds ?? undefined} step="0.1" value={item.thumbnail?.timeSeconds ?? ''} onChange={(event) => update(index, { thumbnail: event.target.value === '' ? null : { mediaAssetStableId: null, timeSeconds: Number(event.target.value) } })} className="mt-1 w-full rounded border px-3 py-2" /></label>}
              <label className="text-sm font-semibold">Thumbnail override<select aria-label={`Thumbnail override for ${label}`} value={item.thumbnail?.mediaAssetStableId || ''} onChange={(event) => update(index, { thumbnail: event.target.value ? { mediaAssetStableId: event.target.value, timeSeconds: null } : null })} className="mt-1 w-full rounded border px-3 py-2"><option value="">Default selection</option>{thumbnailAssets.map((candidate) => <option key={candidate.stableId} value={candidate.stableId}>{candidate.title || candidate.filename || candidate.providerAssetId}</option>)}</select></label>
            </div></details>
          </article>;
        })}
        </fieldset><button type="button" disabled={saving || replacing} onClick={() => void save(working)} className="rounded bg-coach-accent px-4 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">{saving ? 'Saving…' : 'Save media'}</button>
        {staged && <p role="status" className="rounded bg-emerald-50 p-3 font-semibold text-emerald-900">Media saved to this exercise.</p>}
        {error && <p role="alert" className="rounded bg-red-50 p-3 text-red-800">{error}</p>}
      </section>

      {replacing && <div ref={replacementPanelRef} tabIndex={-1} className="mt-5 rounded-lg border border-coach-accent bg-coach-card p-3">
        <div className="flex items-center justify-between gap-3"><h3 className="font-bold text-coach-ink">Replace primary demonstration</h3><button type="button" disabled={saving} onClick={() => replacementMode(false)} className="text-sm font-semibold text-coach-accent underline hover:text-coach-accent-hover">Cancel replacement</button></div>
        <p className="mt-1 text-sm text-coach-muted">Upload or choose the new demo below. Supplemental media stays in place. After publication, client workouts use the updated demo.</p>
      </div>}
      <div className="mt-6 flex flex-wrap items-start gap-3">
        <MediaImageUpload online={online} onComplete={uploaded} key={`image-${replacing}`} compact defaultTitle={exerciseName} uploadScope={replacing ? `${exerciseStableId}:replace` : exerciseStableId} />
        <MediaStreamUpload online={online} onComplete={uploaded} key={`video-${replacing}`} compact defaultTitle={exerciseName} uploadScope={replacing ? `${exerciseStableId}:replace` : exerciseStableId} />
        <details hidden={replacing}><summary className="cursor-pointer rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Link or import</summary><div className="mt-2 space-y-2"><MediaRemoteImport online={online} onComplete={imported} />
        <button type="button" onClick={() => setExternalOpen((value) => !value)} className="rounded border border-coach-border bg-coach-card px-4 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Add External Media Reference</button></div></details>
      </div>
      {externalOpen && !replacing && <form className="mt-4 flex gap-2 rounded border border-coach-border bg-coach-card p-4" onSubmit={(event) => { event.preventDefault(); const url = externalUrl.trim(); if (!url || working.some((item) => item.url === url)) return; setStaged(false); setWorking(normalizeComposition([...working, { stableId: `exercise-media:${crypto.randomUUID()}`, mediaAssetStableId: null, url, mediaType: 'external', isPrimary: working.length === 0, displayOrder: working.length, caption: null, accessibilityDescription: null, thumbnail: null }])); setExternalUrl(''); }}>
        <label className="flex-1 text-sm font-semibold">External Media URL<input aria-label="External Media URL" type="url" required value={externalUrl} onChange={(event) => setExternalUrl(event.target.value)} className="mt-1 w-full rounded border border-coach-border px-3 py-2" /></label>
        <button type="submit" className="self-end rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover">Add to presentation</button>
      </form>}
      <details className="mt-6 rounded-lg border border-coach-border bg-coach-card p-3" open={catalogueOpen} onToggle={(event) => setCatalogueOpen(event.currentTarget.open)}><summary className="cursor-pointer font-semibold">Choose existing media</summary><section className="mt-3" aria-label="Association-Ready Media Assets">

        <div className="mb-4 grid gap-3 rounded-xl border border-coach-border bg-coach-card p-4 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-end">
          <label className="text-sm font-semibold">Search assets
            <input aria-label="Search Association-Ready assets" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search title, filename, or provider ID" className="mt-1 w-full rounded border border-coach-border px-3 py-2" />
          </label>
          <div>
            <p className="mb-1 text-sm font-semibold">Media type</p>
            <div className="flex flex-wrap gap-2" aria-label="Association-Ready media type filter">
              {([['all', 'All'], ['image', 'Image'], ['video', 'Video']] as Array<[ExerciseMediaTypeFilter, string]>).map(([value, label]) => <button key={value} type="button" aria-pressed={typeFilter === value} onClick={() => setTypeFilter(value)} className={`rounded-full border px-3 py-2 text-sm font-semibold transition-colors ${typeFilter === value ? 'border-coach-accent bg-coach-accent text-white' : 'border-coach-border bg-coach-card text-coach-muted hover:bg-coach-accent-soft hover:text-coach-accent'}`}>{label}</button>)}
            </div>
          </div>
          <label className="text-sm font-semibold">Sort
            <select aria-label="Sort Association-Ready assets" value={sort} onChange={(event) => setSort(event.target.value as ExerciseMediaSort)} className="mt-1 w-full rounded border border-coach-border bg-coach-card px-3 py-2">
              <option value="newest">Newest</option>
              <option value="name-asc">Name A-Z</option>
              <option value="name-desc">Name Z-A</option>
            </select>
          </label>
        </div>
        {!loading && (assets.length > 0 || catalogueTotal > 0) && <p className="mb-3 text-sm text-coach-muted">Showing {browsedAssets.length} of {Math.max(catalogueTotal, browsedAssets.length)} Association-Ready Media Assets.</p>}
        {loading ? <p>Loading Media Catalogue…</p> : browsedAssets.length ? <MediaAssetPicker assets={browsedAssets} actions={(asset) => <button type="button" disabled={saving || working.some((item) => item.mediaAssetStableId === asset.stableId)} onClick={() => void addManaged(asset).catch((cause) => setError(cause.message))} className="mt-4 rounded bg-coach-accent px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-300">{working.some((item) => item.mediaAssetStableId === asset.stableId) ? 'Already added' : replacing ? 'Use as replacement' : 'Add to Exercise Media'}</button>} /> : assets.length ? <p className="rounded border border-dashed border-coach-border p-6 text-coach-muted">No Association-Ready Media Assets match the current search and media type.</p> : <p className="rounded border border-dashed border-coach-border p-6 text-coach-muted">No Association-Ready media found.</p>}
        <button type="button" disabled={loading} onClick={() => void load({ page: 1, refresh: true })} className="mt-4 mr-3 rounded border border-coach-border bg-coach-card px-4 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Refresh media</button>
        {!loading && cataloguePage * 24 < catalogueTotal && <button type="button" onClick={() => void load({ page: cataloguePage + 1 })} className="mt-4 rounded border border-coach-border bg-coach-card px-4 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Load more</button>}
      </section></details>
    </div>
  </div>;
}

function normalizeComposition(items: ExerciseMediaSnapshot[]) {
  return items.map((item, index) => ({ ...item, isPrimary: index === 0, displayOrder: index }));
}

function prepareCompositionForStage(items: ExerciseMediaSnapshot[]) {
  return normalizeComposition(items).map((item) => ({
    ...item,
    caption: item.caption?.trim() || null,
    accessibilityDescription: item.accessibilityDescription?.trim() || null,
  }));
}
