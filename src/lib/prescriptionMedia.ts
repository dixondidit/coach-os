import { z } from 'zod';
import { primaryMediaHasSpokenInstruction, type AnatomyDemoSpec } from './anatomyDemo';
import { exerciseMediaTypeSchema, hasValidExerciseMediaIdentity, mediaAssetStableIdSchema, thumbnailSelectionSchema } from './exerciseMediaComposition';

export const prescriptionMediaSnapshotSchema = z.object({
  exerciseMediaStableId: z.string().trim().min(1),
  mediaAssetStableId: mediaAssetStableIdSchema,
  mediaType: exerciseMediaTypeSchema,
  url: z.string().url().optional(),
  isPrimary: z.boolean(),
  displayOrder: z.number().int().nonnegative(),
  caption: z.string().nullable(),
  accessibilityDescription: z.string().nullable(),
  thumbnail: thumbnailSelectionSchema.nullable(),
  containsSpokenInstruction: z.boolean().optional(),
}).strict().superRefine((media, context) => {
  if (media.mediaType === 'external' && !media.url) {
    context.addIssue({ code: 'custom', message: 'External Media snapshots require a URL' });
  }
  if (media.mediaType !== 'external' && !hasValidExerciseMediaIdentity(media)) {
    context.addIssue({ code: 'custom', message: 'Managed media snapshots require a Media Asset identity' });
  }
});

export type PrescriptionMediaSnapshot = z.infer<typeof prescriptionMediaSnapshotSchema>;

export function prescriptionMediaType(value: unknown): PrescriptionMediaSnapshot['mediaType'] {
  return value === 'animation' || value === 'video' || value === 'external' ? value : 'image';
}

/**
 * A published Prescription, as far as its media is concerned. Structural rather
 * than the `Prescription` from `programGroups` because that module imports this
 * one.
 */
type MediaBearingPrescription = {
  demo?: { gif?: string; video?: string; images?: string[] };
  exerciseMedia?: PrescriptionMediaSnapshot[];
  anatomyDemo?: AnatomyDemoSpec | null;
};

/**
 * Whether a URL is one an `<img>` can be pointed at. Extension-sniffing misses a
 * provider delivery URL, which carries no extension — that is #144, and this is
 * the single place it has to be fixed for every client renderer at once.
 */
export const isRenderableImageUrl = (url: string) => /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#].*)?$/i.test(url);

export function orderedPrescriptionMedia(prescription: MediaBearingPrescription): PrescriptionMediaSnapshot[] {
  return (prescription.exerciseMedia || []).slice().sort((left, right) => left.displayOrder - right.displayOrder);
}

/**
 * ADR 0034's second layer: the pre-identity `demo` field, readable only where
 * nothing was composed. It never competes with a snapshot.
 */
export function legacyPrescriptionDemo(prescription: MediaBearingPrescription): { images: string[]; video?: string } {
  if (prescription.exerciseMedia?.length) return { images: [] };
  const images = prescription.demo?.images?.length ? prescription.demo.images
    : prescription.demo?.gif ? [prescription.demo.gif] : [];
  return { images, video: prescription.demo?.video };
}

/**
 * The one still image a renderer can show for a Prescription without the client
 * touching anything — the session view's resting frame, and the only thing paper
 * can print.
 *
 * A `signed` still has to be fetched by identity (ADR 0009/0017); `fallbackUrl`
 * is ADR 0034's second rung, the snapshot's own External Media Reference, used
 * when signing fails or the asset was never adopted. There is no third rung: a
 * composed asset that can neither sign nor serve shows nothing.
 */
export type PrescriptionStill =
  | { source: 'signed'; endpoint: 'delivery' | 'thumbnail'; mediaAssetStableId: string; timeSeconds?: number; fallbackUrl?: string }
  | { source: 'url'; url: string };

export function prescriptionStill(prescription: MediaBearingPrescription): PrescriptionStill | null {
  const media = orderedPrescriptionMedia(prescription);
  const primary = media[Math.max(0, media.findIndex((item) => item.isPrimary))];
  const anatomyPosterId = prescription.anatomyDemo?.poster?.mediaAssetStableId ?? null;
  const spokenPrimaryLeads = !prescription.anatomyDemo?.playbackConfig?.anatomyFirst && primaryMediaHasSpokenInstruction(media);

  if (prescription.anatomyDemo && !spokenPrimaryLeads && anatomyPosterId) {
    return { source: 'signed', endpoint: 'delivery', mediaAssetStableId: anatomyPosterId };
  }

  const mediaStill = primaryMediaStill(prescription, primary);
  if (mediaStill) return mediaStill;
  if (anatomyPosterId) {
    return { source: 'signed', endpoint: 'delivery', mediaAssetStableId: anatomyPosterId };
  }
  return null;
}

function primaryMediaStill(
  prescription: MediaBearingPrescription,
  primary: PrescriptionMediaSnapshot | undefined,
): PrescriptionStill | null {
  if (!primary) {
    const legacy = legacyPrescriptionDemo(prescription).images[0];
    // A legacy `demo.video` is a bare link with no frame behind it.
    return legacy ? { source: 'url', url: legacy } : null;
  }

  const fallbackUrl = primary.url && /^https?:\/\//i.test(primary.url) ? primary.url : undefined;
  if (primary.mediaType === 'image' || primary.mediaType === 'animation') {
    if (primary.mediaAssetStableId) {
      return { source: 'signed', endpoint: 'delivery', mediaAssetStableId: primary.mediaAssetStableId, fallbackUrl };
    }
    return fallbackUrl ? { source: 'url', url: fallbackUrl } : null;
  }

  // Video and external media are not stills themselves, so what stands in is the
  // poster the session view would show — an overriding thumbnail asset, or a
  // frame pulled at the authored time. A managed video with neither rests on
  // its opening frame, as Coach OS shows it; the row is never blank for a video.
  const thumbnailAssetId = primary.thumbnail?.mediaAssetStableId;
  if (thumbnailAssetId) return { source: 'signed', endpoint: 'delivery', mediaAssetStableId: thumbnailAssetId };
  if (primary.mediaType === 'video' && primary.mediaAssetStableId) {
    return { source: 'signed', endpoint: 'thumbnail', mediaAssetStableId: primary.mediaAssetStableId, timeSeconds: primary.thumbnail?.timeSeconds ?? 0 };
  }
  if (primary.mediaType === 'external' && fallbackUrl && isRenderableImageUrl(fallbackUrl)) {
    return { source: 'url', url: fallbackUrl };
  }
  return null;
}

/** Identifies a still's signed request, so two Prescriptions sharing one Exercise fetch once. */
export function prescriptionStillKey(still: Extract<PrescriptionStill, { source: 'signed' }>): string {
  return `${still.endpoint}:${still.mediaAssetStableId}:${still.timeSeconds ?? 'asset'}`;
}
