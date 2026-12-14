import { X, ExternalLink, Star, Film } from 'lucide-react';
import { ANATOMY_CAMERA_LABELS, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { PrescriptionMediaSnapshot } from '../../../../src/lib/prescriptionMedia';
import CoachDialog from './CoachDialog';
import CoachMediaPreview, { hasCoachMediaPreview } from './CoachMediaPreview';
import AttentionSignal from './AttentionSignal';

/**
 * T1 media-fix drawer (#64) — a summoned, lazy panel over the Build rail for
 * verifying an exercise's media at the point of building.
 *
 * Per the chosen scope it is verify-and-route: it shows the current Primary
 * Demo and supplemental media (or diagnoses the gap) and routes the mutations
 * — set/replace Primary Demo and upload — to the Workshop, where media
 * governance lives (ADR 0032: heavy media + governance are workshop-only, T1
 * degrades to info-only). No writes into the publication pipeline from here.
 */

type Props = {
    exerciseName: string;
    media?: PrescriptionMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec | null;
    fallbackUrl?: string | null;
    /** Workshop entry (the account-wide Asset Studio) where media is mutated. */
    workshopHref: string;
    onClose: () => void;
};

export default function MediaFixDrawer({ exerciseName, media, anatomyDemo, fallbackUrl, workshopHref, onClose }: Props) {
    const items = (media ?? []).slice().sort((a, b) => a.displayOrder - b.displayOrder);
    const primary = items.find((m) => m.isPrimary);
    const supplemental = items.filter((m) => !m.isPrimary);
    const hasDemo = hasCoachMediaPreview(media, fallbackUrl, anatomyDemo);

    return (
        <CoachDialog
            variant="drawer"
            onClose={onClose}
            aria-label={`Media for ${exerciseName}`}
            className="w-[400px] border-l border-coach-border bg-coach-card shadow-xl backdrop:bg-black/20"
        >
            <header className="flex shrink-0 items-center gap-2 border-b border-coach-border p-5">
                <Film size={16} className="text-coach-muted" />
                <div className="min-w-0">
                    <div className="text-[10px] font-black uppercase tracking-widest text-coach-faint">Media</div>
                    <h2 className="truncate text-sm font-bold text-coach-ink">{exerciseName}</h2>
                </div>
                <button type="button" onClick={onClose} aria-label="Close" className="ml-auto rounded-lg p-1.5 text-coach-faint transition-colors hover:bg-coach-surface hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Close">
                    <X size={16} />
                </button>
            </header>

            <div className="flex-1 space-y-5 overflow-y-auto p-5">
                {/* Primary Demo — verify */}
                <section>
                    <div className="mb-2 flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-coach-muted">
                        <Star size={11} /> Primary Demo
                    </div>
                    {hasDemo ? (
                        <div className="overflow-hidden rounded-lg border border-coach-border bg-black">
                            <div className="flex aspect-video w-full items-center justify-center">
                                <CoachMediaPreview exerciseName={exerciseName} media={media} anatomyDemo={anatomyDemo} fallbackUrl={fallbackUrl} />
                            </div>
                        </div>
                    ) : (
                        <div className="flex items-center gap-2 rounded-lg border border-dashed border-amber-200 bg-amber-50 p-4">
                            <AttentionSignal kind="media-gap" label="no demo" />
                            <span className="text-xs text-amber-700">This exercise has no demo yet.</span>
                        </div>
                    )}
                    {primary?.caption && <p className="mt-2 text-xs text-coach-muted">{primary.caption}</p>}
                </section>

                {/* 3D Anatomy — verify */}
                {anatomyDemo?.motionId && (
                    <section>
                        <div className="mb-2 text-[10px] font-black uppercase tracking-widest text-coach-muted">
                            3D Anatomy
                        </div>
                        <div className="rounded-md border border-coach-border bg-coach-surface px-3 py-2 text-xs text-coach-ink">
                            <p className="font-mono font-semibold">{anatomyDemo.motionId}</p>
                            <p className="mt-0.5 text-coach-muted">
                                {anatomyDemo.cameraPreset ? `${ANATOMY_CAMERA_LABELS[anatomyDemo.cameraPreset]} view` : 'Default framing'}
                                {anatomyDemo.defaultPhase ? ` · ${anatomyDemo.defaultPhase}` : ''}
                                {anatomyDemo.poster?.mediaAssetStableId ? ' · Poster attached' : ''}
                            </p>
                        </div>
                    </section>
                )}

                {/* Supplemental — verify */}
                <section>
                    <div className="mb-2 text-[10px] font-black uppercase tracking-widest text-coach-muted">
                        Supplemental {supplemental.length > 0 && `(${supplemental.length})`}
                    </div>
                    {supplemental.length === 0 ? (
                        <p className="text-xs text-coach-faint">No supplemental media.</p>
                    ) : (
                        <ul className="space-y-1.5">
                            {supplemental.map((m) => (
                                <li key={m.exerciseMediaStableId} className="flex items-center gap-2 rounded-md border border-coach-border bg-coach-surface px-3 py-2 text-xs">
                                    <span className="rounded-full bg-coach-border/70 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-coach-muted">{m.mediaType}</span>
                                    <span className="truncate text-coach-ink">{m.caption || 'Untitled clip'}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>

            {/* Route mutations to the Workshop */}
            <footer className="shrink-0 space-y-2 border-t border-coach-border p-5">
                <a
                    href={workshopHref}
                    className="flex items-center justify-center gap-1.5 rounded-lg bg-coach-accent px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                >
                    {hasDemo ? 'Set primary in Workshop' : 'Upload demo in Workshop'} <ExternalLink size={13} />
                </a>
                <p className="text-center text-[10px] leading-snug text-coach-faint">
                    Media governance lives in the Workshop. In-rail staging of primary-demo changes is a later step.
                </p>
            </footer>
        </CoachDialog>
    );
}
