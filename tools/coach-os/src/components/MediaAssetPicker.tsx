import { useEffect, useRef, useState } from 'react';
import { thumbnailDelivery } from '../lib/thumbnailDelivery';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';

export function isAssociationReadyImage(asset: MediaCatalogueItem) {
  return asset.provider === 'cloudflare-images'
    && (asset.mediaType === 'image' || asset.mediaType === 'animation')
    && asset.managementStatus === 'managed'
    && asset.lifecycleStatus === 'active'
    && asset.processingState === 'ready'
    && asset.accessState === 'signed'
    && asset.mediaErrors.length === 0
    && Boolean(asset.associationUrl);
}

export function isAssociationReadyMedia(asset: MediaCatalogueItem) {
  return isAssociationReadyImage(asset)
    || (asset.provider === 'cloudflare-stream'
      && asset.mediaType === 'video'
      && asset.managementStatus === 'managed'
      && asset.lifecycleStatus === 'active'
      && asset.processingState === 'ready'
      && asset.accessState === 'signed'
      && asset.mediaErrors.length === 0
      && Boolean(asset.associationUrl));
}

export default function MediaAssetPicker({ assets, selectedStableId, onSelect, actions, previews = {}, usageWarnings, onPreview }: {
  assets: MediaCatalogueItem[];
  selectedStableId?: string | null;
  onSelect?: (asset: MediaCatalogueItem) => void;
  onPreview?: (asset: MediaCatalogueItem) => void;
  actions?: (asset: MediaCatalogueItem) => React.ReactNode;
  previews?: Record<string, { url: string; expiresAt: number }>;
  usageWarnings?: { sizeBytes: number; durationSeconds: number };
}) {
  return <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
    {assets.map((asset) => {
      const name = asset.title || asset.filename || asset.providerAssetId;
      const ready = isAssociationReadyMedia(asset);
      return <article key={asset.stableId} aria-label={`${name} Media Asset`} className={`rounded-xl border bg-coach-card p-4 ${selectedStableId === asset.stableId ? 'border-coach-accent ring-2 ring-coach-accent-soft' : 'border-coach-border'}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate text-lg font-bold text-coach-ink">{name}</h3>
            <p className="text-xs text-coach-muted">{label(asset.mediaType)}{asset.durationSeconds !== null && ` · ${asset.durationSeconds} sec`}</p>
          </div>
          <span className="rounded bg-coach-surface px-2 py-1 text-xs font-semibold text-coach-ink">{label(asset.managementStatus)}</span>
        </div>
        {onPreview && ready && <MediaStill key={asset.stableId} asset={asset} onPreview={onPreview} />}
        <p className="mt-3 text-sm">Used by {asset.attachedExerciseNames.length} Exercise{asset.attachedExerciseNames.length === 1 ? '' : 's'}</p>
        {asset.attachedExerciseNames.length > 0 && <p className="text-xs text-coach-muted">{asset.attachedExerciseNames.join(' · ')}</p>}
        {asset.cleanupStates.length > 0 && <div className="mt-4 flex flex-wrap gap-2">{asset.cleanupStates.map((state) => <span key={state} className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-semibold text-slate-700">{cleanupLabel(state)}</span>)}</div>}
        {usageWarnings && <div className="mt-3 flex flex-wrap gap-2">
          {asset.sizeBytes !== null && asset.sizeBytes > usageWarnings.sizeBytes && <span className="rounded bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900">Size usage warning</span>}
          {asset.durationSeconds !== null && asset.durationSeconds > usageWarnings.durationSeconds && <span className="rounded bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900">Duration usage warning</span>}
        </div>}
        {asset.mediaIssues.length > 0 && <div className="mt-4 flex flex-wrap gap-2">{asset.mediaIssues.map((issue) => <span key={issue.id} className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-900">{issue.label}</span>)}</div>}
        {asset.reconciliationDifferences.length > 0 && <div className="mt-4 flex flex-wrap gap-2">{asset.reconciliationDifferences.map((difference) => <span key={difference.id} className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-900">{difference.label}</span>)}</div>}
        {asset.mediaErrors.length > 0 && <div className="mt-4 flex flex-wrap gap-2">{asset.mediaErrors.map((error) => <span key={error.id} className="rounded border border-red-300 bg-red-50 px-2 py-1 text-xs font-semibold text-red-800">{error.label}</span>)}</div>}
        {asset.captionTracks.length > 0 && <p className="mt-3 text-xs text-slate-600">{asset.captionTracks.length} Asset Caption Track{asset.captionTracks.length === 1 ? '' : 's'}</p>}
        {onSelect && <button type="button" disabled={!ready} onClick={() => onSelect(asset)} className="mt-4 rounded bg-coach-accent px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-300">{selectedStableId === asset.stableId ? 'Selected Primary Demo' : ready ? 'Use as Primary Demo' : 'Not Association-Ready'}</button>}
        {actions?.(asset)}
        <details className="mt-3 text-xs text-coach-muted">
          <summary className="cursor-pointer">Provider details</summary>
          <p className="mt-2">Provider facts · read-only</p>
          <p>{asset.provider === 'cloudflare-images' ? 'Cloudflare Images' : 'Cloudflare Stream'} · {asset.filename}</p>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
            <Fact label="Type" value={label(asset.mediaType)} />
            <Fact label="Dimensions" value={asset.dimensions.width && asset.dimensions.height ? `${asset.dimensions.width} × ${asset.dimensions.height}` : '—'} />
            <Fact label="Duration" value={asset.durationSeconds === null ? '—' : `${asset.durationSeconds} sec`} />
            <Fact label="Size" value={formatBytes(asset.sizeBytes)} />
            <Fact label="Processing" value={label(asset.processingState)} />
            <Fact label="Access" value={label(asset.accessState)} />
            <Fact label="Provider ID" value={asset.providerAssetId} />
            <Fact label="Uploaded" value={formatProviderDate(asset.createdAt)} />
            <Fact label="Provider modified" value={formatProviderDate(asset.modifiedAt)} />
            <Fact label="Provider checked" value={asset.providerReconciledAt ? formatProviderDate(new Date(asset.providerReconciledAt * 1000).toISOString()) : 'Never'} />
          </dl>
        </details>
        {previews[asset.stableId] && <img src={previews[asset.stableId].url} alt={`Private preview for ${name}`} className="mt-4 max-h-64 w-full rounded object-contain" />}
      </article>;
    })}
  </div>;
}

function cleanupLabel(value: MediaCatalogueItem['cleanupStates'][number]) {
  if (value === 'possible-duplicate') return 'Possible Media Duplicate';
  if (value === 'unattached') return 'Unattached';
  if (value === 'superseded') return 'Superseded';
  return label(value);
}

function Fact({ label: term, value }: { label: string; value: string }) {
  return <div className="min-w-0"><dt className="text-xs text-slate-500">{term}</dt><dd className="break-words font-medium text-slate-800">{value}</dd></div>;
}

function formatProviderDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function label(value: string) {
  return value.split('-').map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(' ');
}

function formatBytes(bytes: number | null) {
  if (bytes === null) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

// Request a signed still only when a catalogue item approaches the viewport.
function MediaStill({ asset, onPreview }: { asset: MediaCatalogueItem; onPreview: (asset: MediaCatalogueItem) => void }) {
  const target = useRef<HTMLButtonElement>(null);
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!target.current || !('IntersectionObserver' in window)) return;
    const cancel = new AbortController();
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      thumbnailDelivery.request(asset.stableId, asset.mediaType === 'video' ? 0 : null, cancel.signal)
        .then(still => { if (!cancel.signal.aborted) setUrl(still.url); })
        .catch(() => {});
    }, { rootMargin: '150px' });
    observer.observe(target.current);
    return () => { cancel.abort(); observer.disconnect(); };
  }, [asset.stableId, asset.mediaType]);
  return <button type="button" ref={target} onClick={() => onPreview(asset)}
    className="mt-2 flex aspect-video w-full items-center justify-center overflow-hidden rounded bg-gray-50 text-sm text-coach-accent"
    aria-label={`Open preview for ${asset.title || asset.filename || asset.providerAssetId}`}>
    {url ? <img src={url} alt="" onError={() => setUrl('')} className="h-full w-full object-contain" /> : 'Open preview'}
  </button>;
}
