import type { CSSProperties } from 'react';
import { Activity, ArrowLeftRight, Flame, OctagonX } from 'lucide-react';
import {
  INSTRUCTION_MARKER_COLORS,
  renderableInstructionMarkers,
  type InstructionMarkerSnapshot,
  type RenderableInstructionMarker,
} from '../lib/instructionMarkers';
import styles from './InstructionMarkers.module.css';

export type InstructionMarkerDensity = 'full' | 'compact';

type Props = {
  /** Stored plan/history data. Runtime input may predate or violate today's schema. */
  markers?: unknown;
  density?: InstructionMarkerDensity;
  /** Compact projections may cap visible identities and name the remainder. */
  maxVisible?: number;
  ariaLabel?: string;
  className?: string;
};

type MarkerStyle = CSSProperties & {
  '--instruction-marker-foreground': string;
  '--instruction-marker-background': string;
  '--instruction-marker-border': string;
};

const FALLBACK_COLORS = {
  foreground: '#374151',
  background: '#F9FAFB',
  border: '#9CA3AF',
};

/**
 * The one screen identity for immutable Instruction Marker snapshots.
 *
 * It deliberately accepts unknown stored data: a malformed historical snapshot
 * with a usable label remains readable, while valid snapshots render without a
 * live vocabulary lookup (including stable identities the catalogue no longer
 * knows about).
 */
export default function InstructionMarkers({
  markers,
  density = 'full',
  maxVisible,
  ariaLabel = 'Instruction markers',
  className,
}: Props) {
  const renderable = renderableInstructionMarkers(markers);
  if (renderable.length === 0) return null;
  const visible = maxVisible === undefined ? renderable : renderable.slice(0, Math.max(0, maxVisible));
  const remainder = renderable.slice(visible.length);

  return (
    <ul className={[styles.list, className].filter(Boolean).join(' ')} aria-label={ariaLabel}>
      {visible.map((marker, index) => (
        <li key={`${markerStableId(marker) ?? 'stored-marker'}:${index}`}>
          <Marker marker={marker} density={density} />
        </li>
      ))}
      {remainder.length > 0 && (
        <li>
          <span
            className={`${styles.marker} ${styles.compact} ${styles.overflow}`}
            aria-label={`${remainder.length} more: ${remainder.map(markerLabel).join(', ')}`}
          >
            +{remainder.length}
          </span>
        </li>
      )}
    </ul>
  );
}

function Marker({ marker, density }: { marker: RenderableInstructionMarker; density: InstructionMarkerDensity }) {
  const valid = marker.kind === 'snapshot';
  const label = valid ? marker.snapshot.label : marker.label;
  const colors = valid ? INSTRUCTION_MARKER_COLORS[marker.snapshot.color] : FALLBACK_COLORS;
  const style: MarkerStyle = {
    '--instruction-marker-foreground': colors.foreground,
    '--instruction-marker-background': colors.background,
    '--instruction-marker-border': colors.border,
  };

  // Invalid compact presentation must not erase the instruction. Its full label
  // becomes the visible identity even when the requested surface is compact.
  const effectiveDensity = valid ? density : 'full';

  return (
    <span
      className={`${styles.marker} ${styles[effectiveDensity]}`}
      style={style}
      data-instruction-marker={valid ? marker.snapshot.stableId : marker.stableId}
      data-density={effectiveDensity}
    >
      {valid && (
        <span className={styles.identity} aria-hidden="true">
          <CompactIdentity snapshot={marker.snapshot} />
        </span>
      )}
      {effectiveDensity === 'full'
        ? <span className={styles.label}>{label}</span>
        : <span className="sr-only">{label}</span>}
    </span>
  );
}

function CompactIdentity({ snapshot }: { snapshot: InstructionMarkerSnapshot }) {
  if (snapshot.compactIdentity.kind === 'text') {
    return <span className={styles.identityText}>{snapshot.compactIdentity.value}</span>;
  }

  switch (snapshot.compactIdentity.value) {
    case 'ArrowLeftRight': return <ArrowLeftRight size={14} strokeWidth={2.25} />;
    case 'Flame': return <Flame size={14} strokeWidth={2.25} />;
    case 'Activity': return <Activity size={14} strokeWidth={2.25} />;
    case 'OctagonX': return <OctagonX size={14} strokeWidth={2.25} />;
  }
}

function markerStableId(marker: RenderableInstructionMarker): string | undefined {
  return marker.kind === 'snapshot' ? marker.snapshot.stableId : marker.stableId;
}

function markerLabel(marker: RenderableInstructionMarker): string {
  return marker.kind === 'snapshot' ? marker.snapshot.label : marker.label;
}
