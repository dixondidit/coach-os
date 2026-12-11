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

export default function MediaAssetPicker({ assets, selectedStableId, onSelect, actions, previews = {}, usageWarnings }: {
  assets: MediaCatalogueItem[];
  selectedStableId?: string | null;
  onSelect?: (asset: MediaCatalogueItem) => void;
  actions?: (asset: MediaCatalogueItem) => React.ReactNode;
  previews?: Record<string, { url: string; expiresAt: number }>;
  usageWarnings?: { sizeBytes: number; durationSeconds: number };
}) {
  return <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
    {assets.map((asset) => {
      const name = asset.title || asset.filename || asset.providerAssetId;
      const ready = isAssociationReadyMedia(asset);
      return <article key={asset.stableId} aria-label={`${name} Media Asset`} className={`rounded-xl border bg-coach-card p-5 shadow-sm ${selectedStableId === asset.stableId ? 'border-coach-accent ring-2 ring-coach-accent-soft' : 'border-coach-border'}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-wide text-coach-accent">{asset.provider === 'cloudflare-images' ? 'Cloudflare Images' : 'Cloudflare Stream'}</p>
            <h3 className="truncate text-lg font-bold text-coach-ink">{name}</h3>
            <p className="truncate text-xs text-coach-muted">{asset.filename || asset.providerAssetId}</p>
          </div>
          <span className="rounded bg-coach-surface px-2 py-1 text-xs font-semibold text-coach-ink">{label(asset.managementStatus)}</span>
        </div>
        <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">Provider facts · read-only</p>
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
          <Fact label="Attachment usage" value={`Used by ${asset.attachedExerciseNames.length} Exercise${asset.attachedExerciseNames.length === 1 ? '' : 's'}`} />
        </dl>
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
