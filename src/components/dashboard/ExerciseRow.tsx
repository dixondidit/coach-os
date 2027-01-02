import SheetDialog from './SheetDialog';
import { LogContext } from './workoutContext';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { lazy, Suspense, useId, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  anatomyPosterUrl,
  anatomyRigAssetBaseUrlFromDocument,
  resolveExerciseVisualTabs,
  type AnatomyDemoSpec,
  type ExerciseVisualTab,
} from '../../lib/anatomyDemo';
import AnatomyRigPlayer from '../anatomy/AnatomyRigPlayer';
import {
  isRenderableImageUrl,
  legacyPrescriptionDemo,
  orderedPrescriptionMedia,
  prescriptionStill,
  prescriptionStillKey,
  type PrescriptionMediaSnapshot,
  type PrescriptionStill,
} from '../../lib/prescriptionMedia';
import { signClientMedia, stillRequest, type ClientMediaRequest, type SignedDelivery } from '../../lib/clientMediaSigning';
import { markKey, type MarkSide, type Slot } from '../../lib/completionMarks';
import { governedRoundDetails, type RoundDetail } from '../../lib/programGroups';
import type { GuideLinkedPrescription } from '../../lib/exerciseGuideDelivery';
import InstructionMarkers from '../InstructionMarkers';
import { BookOpen, Check, ChevronDown, Pencil, Play, Video } from 'lucide-react';
import { WorkoutDateContext, WorkoutOwnerContext, formCheckPath } from './workoutDateContext';
import { formatLastTimeShort, formatLoggedSet, formatPlannedSet, isEmptyValues } from '../../lib/loggedSets';
import LogSheet, { slotLabel, type RowLog } from './LogSheet';

export type { RowLog } from './LogSheet';

type DeliveryState = 'idle' | 'loading' | 'ready' | 'unavailable';

const isDirectVideo = (url: string) => /\.(?:mp4|mov|webm|m4v|ogv)(?:[?#].*)?$/i.test(url);

type Props = {
  /** A delivered Prescription; `guides` are its Exercise's current Guide Links (ADR 0041). */
  prescription: GuideLinkedPrescription;
  /** Draw the row as its own bordered card — for a list that is not already a ledger. */
  framed?: boolean;
  /** Stretch the details toggle across the Library row. */
  rowToggle?: boolean;
  /** The Library's separate submission list. Opening either panel stops the other player. */
  myVideos?: { count: number; panel: ReactNode };
  /**
   * What one row of a ramp is called. Inside a superset or circuit the rows
   * are the block's rounds; in a straight-set block a client calls them sets.
   */
  roundLabel?: 'Set' | 'Round';
  /** The round the client is on, from the section tracker — lights that row of a ramp. */
  currentRound?: number;
  /** Current round for LogSheet's single-round scope when distinct from ramp highlighting (e.g. sided blocks). */
  logRound?: number;
  /** Active side inside a side-ordered block, when applicable. */
  currentSide?: MarkSide;
  /**
   * The round count of the group governing this prescription. A ramp draws
   * exactly this many rows — never a saved row beyond it, and a dash for a
   * round with no saved detail (P2-10). Omitted, the saved rows are drawn.
   */
  rounds?: number;
  /**
   * The row's tick inside a workout — this exercise, in the round and side the
   * client is on (ADR 0045). Omitted outside a workout, where nothing is ticked.
   * `disabled` while the day's saved marks could not be read.
   */
  check?: { checked: boolean; onToggle: () => void; disabled?: boolean };
  /**
   * The row's Logged Sets inside a workout (ADR 0046): a Log button and last
   * time's top set beside it, and a Plan / Did table once anything is logged.
   */
  log?: RowLog;
};

/**
 * One prescription on the Ledger — a row, not a card.
 *
 * The name is the dominant text; the prescription sits to its right in mono,
 * reps first and load, RPE or hold as a muted second line, so a client reads
 * "what" then "how much" in one glance. The row never says how many rounds it
 * runs for — the section header owns that. A ramp opens out into a per-round
 * table under the name so every round is readable without touching anything.
 *
 * The row's end carries the Prescription's resting still — a frame of its
 * Primary Demo — so the client recognises the move without touching anything.
 * Tapping the still opens the row: a video arrives already playing, since the
 * tap is the activation (ADR 0039); an image opens full size; coach notes open
 * with either. A Prescription with notes but no still keeps a quiet chevron.
 * The open panel also offers the Exercise's Guides, "Go deeper: Squat
 * mechanics", between the notes and the media; a Guide alone opens a row.
 *
 * Inside a workout a row can carry its Logged Sets (ADR 0046). A small Log
 * button under the name opens the log sheet, with last time's heaviest set
 * beside it (mock 2C); once the day has logged values, a Plan / Did table set
 * by set takes the place of the prescription (mock 3B), so the plan is still
 * read in full next to what was done.
 */
export default function ExerciseRow({ prescription, framed = false, rowToggle = false, myVideos, roundLabel = 'Set', currentRound, logRound, currentSide, rounds, check, log }: Props) {
  const { apiUrl } = useDashboardRuntime();
  const [panel, setPanel] = useState<'details' | 'videos' | null>(null);
  const isExpanded = panel === 'details';
  const formCheck = useFormCheck(prescription.occurrenceId);
  const media = useMemo(() => rowMedia(prescription), [prescription]);
  const { still, hasExpandableContent } = media;
  const uniform = prescription.perRound[0] || { reps: '', load: '', rpe: '', duration: '' };
  const rampRows: Array<RoundDetail | undefined> = rounds === undefined ? prescription.perRound : governedRoundDetails(prescription, rounds);
  // RPE reaches the client only where it was authored (#132), in a round it is shown for.
  const hasRpe = prescription.uniform ? Boolean(uniform.rpe) : rampRows.some((detail) => Boolean(detail?.rpe));
  const hasDuration = prescription.uniform ? Boolean(uniform.duration) : rampRows.some((detail) => Boolean(detail?.duration));
  const [logging, setLogging] = useState(false);
  const logButton = useRef<HTMLButtonElement>(null);
  const logged = Boolean(log?.values.some((values) => values !== null));
  const lastHint = log ? formatLastTimeShort(log.lastTime) : null;
  const closeLog = () => { setLogging(false); logButton.current?.focus(); };

  const activeIndex = log?.slots.findIndex((slot) => slot.round === (logRound ?? currentRound ?? 1) && slot.side === (currentSide ?? '')) ?? -1;
  const activeLogged = activeIndex < 0 ? logged : Boolean(log?.values[activeIndex]);
  const next = useContext(LogContext)?.nextSlot;
  const isNext = next && log && next.occurrence === log.slots[0]?.occurrence && next.side === (currentSide ?? '');
  const hasSecondaryStrip = Boolean(log?.canLog || formCheck || lastHint);
  const showTable = Boolean((log && logged) || !prescription.uniform);
  const interactiveRow = rowToggle && (hasExpandableContent || myVideos);
  const spacing = hasSecondaryStrip || showTable ? 'pt-2.5 pb-1.5' : rowToggle && !interactiveRow ? 'py-3.5' : 'py-2.5';
  const highlighted = isExpanded || (panel === 'videos' && myVideos);

  return (
    <div data-exercise-occurrence={prescription.occurrenceId || prescription.name} className={framed ? 'overflow-hidden rounded-xl border border-dash-line bg-white' : 'bg-white'}>
      <div className={`flex items-center gap-3 pr-2.5 ${check ? 'pl-2' : 'pl-4'} ${spacing} ${interactiveRow ? `relative transition-colors ${highlighted ? 'bg-dash-accent-tint/25' : 'hover:bg-dash-ground/60'}` : ''}`}>
        {check && (
          <button
            type="button"
            aria-pressed={check.checked}
            aria-label={`${prescription.name} done`}
            onClick={check.onToggle}
            disabled={check.disabled}
            className="group -mx-1 -my-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span aria-hidden="true" className={`flex h-[22px] w-[22px] items-center justify-center rounded-full transition-colors ${check.checked ? 'bg-dash-ink text-white' : 'border-[1.5px] border-dash-control-edge bg-white group-hover:border-dash-ink'}`}>
              {check.checked && <Check size={12} strokeWidth={3.5} />}
            </span>
          </button>
        )}
        <div className="min-w-0 flex-1">
          {isNext && <p className="mb-1 text-xs font-semibold text-dash-accent">{next.rounds > 1 ? `Next in round ${next.round}` : 'Up next'}</p>}
          <h3 className={`text-base font-semibold leading-snug ${check?.checked ? 'text-dash-faint' : 'text-dash-ink'}`}>{prescription.name}</h3>
          {myVideos && (
            <button
              type="button"
              aria-label={`My videos for ${prescription.name} (${myVideos.count})`}
              aria-expanded={panel === 'videos'}
              onClick={() => setPanel(panel === 'videos' ? null : 'videos')}
              className={`-mb-1.5 inline-flex min-h-11 items-center gap-1.5 text-[13px] font-semibold text-dash-accent hover:underline ${hasExpandableContent ? 'relative z-10' : 'after:absolute after:inset-0'}`}
            >
              <Video size={16} aria-hidden="true" /> My videos
              <span className="rounded-full bg-dash-accent-tint px-2 text-xs tabular-nums">{myVideos.count}</span>
              <ChevronDown size={14} className={panel === 'videos' ? 'rotate-180' : ''} aria-hidden="true" />
            </button>
          )}
          <InstructionMarkers
            markers={prescription.markers}
            density="full"
            ariaLabel="Exercise instructions"
            className="mt-1.5"
          />
        </div>
        {prescription.uniform && !logged && <UniformPrescription detail={uniform} muted={check?.checked} />}
        {hasExpandableContent
          ? (
            <RowStill
              key={media.stillKey}
              still={still}
              posterMotionId={media.posterMotionId}
              name={prescription.name}
              playable={media.playable}
              hasAnatomy={media.hasAnatomy}
              anatomyLeads={media.anatomyLeads}
              isExpanded={isExpanded}
              onToggle={() => setPanel(isExpanded ? null : 'details')}
              apiUrl={apiUrl}
              stretchRow={rowToggle}
              labelDemo={Boolean(myVideos)}
            />
          )
          : <span className="w-[52px] shrink-0 sm:w-48" aria-hidden="true" />}
      </div>
      {check && prescription.notes && !isExpanded && (
        <p className="line-clamp-2 break-words pl-[42px] pr-4 text-[13px] text-dash-muted">{prescription.notes}</p>
      )}
      {hasSecondaryStrip && (
        <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 pb-2 pr-2.5 ${check ? 'pl-[42px]' : 'pl-4'}`}>
          {log?.canLog && (
            <LogIconButton
              ref={logButton}
              label={`Log ${prescription.name}`}
              logged={logged}
              editing={activeLogged}
              onClick={() => setLogging(true)}
            />
          )}
          {lastHint && <span className="order-last font-mono text-xs tabular-nums text-dash-muted">{lastHint}</span>}
          {formCheck && <FormCheckLink formCheck={formCheck} exerciseName={prescription.name} />}
        </div>
      )}
      {log?.canLog && log.slots[0] && <LogConfirmation slot={log.slots[0]} />}
      {showTable && (
        <div className={`pb-2.5 pr-3 ${check ? 'pl-[42px]' : 'pl-4'}`}>
          {log && logged ? (
            <PlanDidTable name={prescription.name} log={log} roundLabel={roundLabel} currentRound={currentRound} />
          ) : (
            <table className="w-full max-w-xs border-separate border-spacing-0 font-mono text-sm tabular-nums">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.1em] text-dash-faint">
                  <th className="pb-1 text-left font-bold">{roundLabel}</th>
                  <th className="pb-1 text-left font-bold">Reps</th>
                  <th className="pb-1 text-left font-bold">Load</th>
                  {hasRpe && <th className="pb-1 text-left font-bold">RPE</th>}
                  {hasDuration && <th className="pb-1 text-left font-bold">Hold</th>}
                </tr>
              </thead>
              <tbody>
                {rampRows.map((detail, index) => {
                  // The tracked round lights up; the ones before it fade as done.
                  const state = currentRound === undefined ? 'plain' : index + 1 === currentRound ? 'current' : index + 1 < currentRound ? 'done' : 'plain';
                  const base = state === 'current' ? 'border-t border-dash-accent-tint bg-dash-accent-tint py-1 pr-3' : 'border-t border-dash-line-soft py-1 pr-3';
                  const tone = state === 'current' ? 'font-semibold text-dash-accent' : state === 'done' ? 'text-dash-faint' : 'text-dash-muted';
                  const lead = state === 'current' ? `${base} ${tone} rounded-l-md pl-1.5` : `${base} font-semibold text-dash-faint`;
                  const reps = state === 'plain' ? `${base} font-semibold text-dash-ink` : `${base} ${tone}`;
                  return (
                    <tr key={index} data-round-state={state}>
                      <td className={lead}>{index + 1}</td>
                      <td className={reps}>{detail ? detail.reps : '—'}</td>
                      <td className={`${base} ${tone}`}>{detail?.load || '—'}</td>
                      {hasRpe && <td className={`${base} ${tone}`}>{detail?.rpe || '—'}</td>}
                      {hasDuration && <td className={`${base} ${tone}`}>{detail?.duration || '—'}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
      {isExpanded && hasExpandableContent && <RowDetails prescription={prescription} media={media} />}
      {panel === 'videos' && myVideos?.panel}
      {logging && log && <LogSheet exerciseName={prescription.name} log={log} roundLabel={roundLabel} currentRound={logRound ?? currentRound} currentSide={currentSide} onClose={closeLog} />}
    </div>
  );
}

/** Only the most recent edit can be undone. In written-out rounds show it on the exact set. */
export function LogConfirmation({ slot, exact = false }: { slot: Slot; exact?: boolean }) {
  const day = useContext(LogContext);
  const save = day?.lastSave;
  if (!save || save.entry.occurrence !== slot.occurrence || (exact && markKey(save.entry) !== markKey(slot))) return null;
  const { entry, count, undo } = save;
  const verb = day?.savePending ? 'entered' : 'saved';
  const summary = count > 1 ? `${count} sets updated`
    : `Set ${entry.round}${entry.side ? ' ' + entry.side : ''} ${isEmptyValues(entry) ? 'cleared' : verb + ' · ' + formatLoggedSet(entry)}`;
  return (
    <div className="flex items-center justify-between gap-2 bg-dash-accent-tint/60 pl-[42px] pr-3 text-[13px]">
      <span role="status" className="font-semibold text-dash-ink">{summary}</span>
      <button type="button" onClick={undo} className="min-h-11 min-w-11 font-bold text-dash-accent">Undo</button>
    </div>
  );
}

export function LogIconButton({ ref, label, logged, editing = logged, onClick }: {
  ref?: RefObject<HTMLButtonElement | null>;
  label: string;
  logged: boolean;
  editing?: boolean;
  onClick: () => void;
}) {
  return (
    <button ref={ref} type="button" aria-label={label} aria-haspopup="dialog"
      data-logged={logged ? 'true' : 'false'} onClick={onClick}
      className="inline-flex min-h-11 min-w-11 shrink-0 items-center gap-1.5 text-[13px] font-semibold text-dash-accent hover:underline">
      <Pencil size={14} strokeWidth={2.25} aria-hidden="true" />
      {editing ? 'Edit set' : 'Log set'}
    </button>
  );
}

const FormCheckConversation = lazy(() => import('./CommunicationPanel'));

/** Keep the workout mounted. Modified clicks still open the full Messages page. */
export function FormCheckLink({ formCheck, exerciseName }: { formCheck: FormCheck; exerciseName: string }) {
  const owner = useContext(WorkoutOwnerContext);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<'busy' | 'draft' | 'idle'>('idle');
  const opener = useRef<HTMLAnchorElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const canDismiss = () => status !== 'busy' && (status !== 'draft' || window.confirm('Discard this unsent message?'));
  return <>
    <a
      href={formCheck.href}
      ref={opener}
      onClick={event => {
        if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        setOpen(true);
      }}
      aria-label={formCheck.workoutLevel ? `Workout form check, from ${exerciseName}` : `Form check for ${exerciseName}`}
      title={formCheck.workoutLevel ? 'Workout form check' : 'Send form check'}
      className="inline-flex min-h-11 shrink-0 items-center gap-1.5 text-[13px] font-semibold text-dash-muted hover:text-dash-accent"
    >
      <Video size={15} strokeWidth={2} aria-hidden="true" />
      Form check
    </a>
    {open && <SheetDialog open dialogRef={dialog} labelledBy={title} initialFocus="container" returnFocusTo={opener}
      canDismiss={canDismiss} onClose={() => { setOpen(false); setStatus('idle'); }}>
      <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-white pb-2">
        <div>
          <h2 id={title} className="font-bold text-dash-ink">Form check</h2>
          <p className="text-sm text-dash-muted">{exerciseName}</p>
        </div>
        <button type="button" disabled={status === 'busy'} className="min-h-11 min-w-11 font-semibold text-dash-accent disabled:opacity-50"
          onClick={() => { if (canDismiss()) dialog.current?.close(); }}>Done</button>
      </div>
      <Suspense fallback={<p role="status">Opening conversation…</p>}>
        <FormCheckConversation endpoint="/api/communication" clientName="You" owner={owner} formCheckHref={formCheck.href} onFormState={setStatus} />
      </Suspense>
    </SheetDialog>}
  </>;
}

/**
 * What a row's end and its open panel draw from: the resting still, whether
 * the Primary Demo plays, and whether the row opens at all. A bare row keeps
 * no still or chevron (ADR 0039); its direct Form check link lives in the row
 * action strip instead (#486).
 * Memoise it per prescription: the still's identity keys its signing.
 */
export function rowMedia(prescription: GuideLinkedPrescription) {
  const orderedMedia = orderedPrescriptionMedia(prescription);
  const legacy = legacyPrescriptionDemo(prescription);
  const guides = prescription.guides ?? [];
  const anatomyDemo = prescription.anatomyDemo ?? null;
  const visual = resolveExerciseVisualTabs({
    anatomyDemo,
    media: orderedMedia,
  });
  const hasAnatomy = Boolean(anatomyDemo?.motionId);
  const hasMedia = hasAnatomy || orderedMedia.length > 0 || legacy.images.length > 0 || Boolean(legacy.video);
  const playable = visual.tabs[0]?.kind === 'media' && visual.tabs[0].media.mediaType === 'video';
  const still = prescriptionStill(prescription);
  // A poster the coach captured is already the still; otherwise the row asks for the motion's own.
  const posterMotionId = visual.anatomyLeads && !anatomyDemo?.poster ? anatomyDemo?.motionId ?? null : null;
  return {
    orderedMedia,
    legacy,
    guides,
    anatomyDemo,
    visualTabs: visual.tabs,
    anatomyLeads: visual.anatomyLeads,
    hasAnatomy,
    still,
    posterMotionId,
    // Names what the row rests on, so a different picture remounts its button.
    stillKey: `${posterMotionId ?? ''}|${still ? stillIdentity(still) : ''}`,
    playable,
    hasMedia,
    hasExpandableContent: hasMedia || Boolean(prescription.notes) || guides.length > 0,
  };
}

/** A row's open panel: coach notes, Guides, and media. */
export function RowDetails({ prescription, media }: { prescription: GuideLinkedPrescription; media: ReturnType<typeof rowMedia> }) {
  const { dashboardUrl } = useDashboardRuntime();
  const { guides } = media;
  return (
    <div className="space-y-4 border-t border-dash-line-soft bg-dash-ground p-4">
      {prescription.notes && <div className="rounded-lg border border-dash-line bg-white p-3"><h4 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-dash-muted">Coach notes</h4><div className="whitespace-pre-wrap text-sm leading-relaxed text-dash-ink">{prescription.notes}</div></div>}
      {guides.length > 0 && (
        <ul aria-label="Guides" className="space-y-1.5">
          {guides.map((guide) => (
            <li key={guide.slug}>
              <a href={dashboardUrl(guide.path)} className="inline-flex items-center gap-2 text-sm font-semibold text-dash-accent hover:underline">
                <BookOpen size={15} aria-hidden="true" />
                {`Go deeper: ${guide.title}`}
              </a>
            </li>
          ))}
        </ul>
      )}
      <ExerciseDemo name={prescription.name} media={media} />
    </div>
  );
}

/**
 * A Prescription's demo by itself: the 3D movement, the coach's media, or a
 * demo from before managed media. `fill` sizes it to the box it is given, for
 * the step-through player; otherwise it keeps the open row's own heights.
 */
export function ExerciseDemo({ name, media, fill = false }: { name: string; media: ReturnType<typeof rowMedia>; fill?: boolean }) {
  const { apiUrl } = useDashboardRuntime();
  const { orderedMedia, legacy, anatomyDemo, visualTabs, hasAnatomy } = media;
  return hasAnatomy && anatomyDemo
    ? <AnatomyCoexistenceMedia exerciseName={name} anatomyDemo={anatomyDemo} tabs={visualTabs} legacy={legacy} apiUrl={apiUrl} fill={fill} />
    : orderedMedia.length > 0
      ? <OrderedExerciseMedia exerciseName={name} media={orderedMedia} apiUrl={apiUrl} fill={fill} />
      : <LegacyExerciseMedia exerciseName={name} images={legacy.images} video={legacy.video} />;
}

export type FormCheck = { href: string; workoutLevel: boolean };

/**
 * Inside a workout a client can film a set and send it to the coach (#278); not
 * from a preview. A row without an occurrence id gets the workout-level form
 * check (#524 L12).
 */
export function useFormCheck(occurrenceId: string | undefined): FormCheck | null {
  const { dashboardUrl, readOnly } = useDashboardRuntime();
  const workoutDate = useContext(WorkoutDateContext);
  return workoutDate && !readOnly
    ? { href: dashboardUrl(formCheckPath(workoutDate, occurrenceId, typeof window === 'undefined' ? undefined : window.location.href)), workoutLevel: !occurrenceId }
    : null;
}

/**
 * Plan beside Did, one line per set (and per side), once anything on the row
 * is logged (mock 3B). The plan keeps the coach's words; Did is the client's
 * numbers, in ink. The tracked round lights up as it does on a ramp.
 */
function PlanDidTable({ name, log, roundLabel, currentRound }: { name: string; log: RowLog; roundLabel: string; currentRound?: number }) {
  return (
    <table aria-label={`${name} plan and logged`} className="mt-2 w-full max-w-xs border-separate border-spacing-0 font-mono text-sm tabular-nums">
      <thead>
        <tr className="text-[10px] font-bold uppercase tracking-[0.1em] text-dash-faint">
          <th className="pb-1 text-left font-bold">{roundLabel}</th>
          <th className="pb-1 text-left font-bold">Plan</th>
          <th className="pb-1 text-left font-bold">Did</th>
        </tr>
      </thead>
      <tbody>
        {log.slots.map((slot, index) => {
          const state = currentRound === undefined ? 'plain' : slot.round === currentRound ? 'current' : slot.round < currentRound ? 'done' : 'plain';
          const base = state === 'current' ? 'border-t border-dash-accent-tint bg-dash-accent-tint py-1 pr-3' : 'border-t border-dash-line-soft py-1 pr-3';
          const lead = state === 'current' ? `${base} rounded-l-md pl-1.5 font-semibold text-dash-accent` : `${base} font-semibold text-dash-faint`;
          const plan = state === 'done' ? 'text-dash-faint' : 'text-dash-muted';
          const values = log.values[index];
          return (
            <tr key={index} data-round-state={state}>
              <td className={`${lead} whitespace-nowrap`}>{slotLabel(slot)}</td>
              <td className={`${base} ${plan}`}>{formatPlannedSet(log.details[index])}</td>
              <td className={`${base} font-bold text-dash-ink`}>{values ? formatLoggedSet(values) : '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * A uniform prescription, right-aligned: the count or time-denominated hold on
 * top, load/RPE/hold muted beneath it. Bare rep counts omit the word "reps"
 * because holds carry their own time unit. Nothing authored draws nothing.
 */
function UniformPrescription({ detail, muted = false }: { detail: RoundDetail; muted?: boolean }) {
  const load = detail.load && detail.load !== '-' ? detail.load : '';
  const primary = detail.reps || detail.duration || '';
  const secondary = [
    load,
    detail.rpe && `RPE ${detail.rpe}`,
    detail.reps && detail.duration ? `${detail.duration} hold` : '',
  ].filter(Boolean);
  if (!primary && secondary.length === 0) return null;
  return (
    <div className={`max-w-[46%] shrink-0 text-right font-mono text-[15px] font-semibold leading-tight tabular-nums ${muted ? 'text-dash-faint' : 'text-dash-ink'}`}>
      {primary && <div>{primary}</div>}
      {secondary.length > 0 && (
        <div className="mt-0.5 text-xs font-medium text-dash-muted">
          {secondary.map((item, index) => <span key={index}>{index > 0 && ' · '}{item}</span>)}
        </div>
      )}
    </div>
  );
}

function stillIdentity(still: PrescriptionStill) {
  return still.source === 'url' ? `url:${still.url}` : prescriptionStillKey(still);
}

/**
 * The button at the row's end: the Prescription's resting still when it has
 * one, with a play badge over a video, or the quiet chevron a row with only
 * notes or a bare link has always had. The badge keeps to a corner: the whole
 * still is the tap target, so the glyph only has to say "video", and the
 * subject of the frame, always centred by the portrait crop, stays in view.
 * From a tablet up the still is a 192×144 box holding the whole frame, large
 * enough to recall the move from: demos are both portrait and landscape, and
 * no one crop shows the body in both.
 * Where 3D leads, the row rests on the motion's published poster, whole at every
 * width, and falls back to the still when that motion has none.
 * A still signs only once the row is near the viewport, so a long Library
 * signs what is looked at rather than all of it; the link it gets is shared
 * with the open panel and the print sheet.
 */
export function RowStill({ still, posterMotionId = null, name, playable, hasAnatomy = false, anatomyLeads = false, isExpanded, onToggle, apiUrl, stretchRow = false, labelDemo = false }: {
  still: PrescriptionStill | null;
  posterMotionId?: string | null;
  name: string;
  playable: boolean;
  hasAnatomy?: boolean;
  anatomyLeads?: boolean;
  isExpanded: boolean;
  onToggle: () => void;
  apiUrl: (input: string | URL) => string;
  stretchRow?: boolean;
  labelDemo?: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const near = useNearViewport(ref);
  const [src, setSrc] = useState<string | null>(still?.source === 'url' ? still.url : null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [showPoster, setShowPoster] = useState(Boolean(posterMotionId));
  const [posterSrc, setPosterSrc] = useState<string | null>(null);
  // One name per exercise; aria-expanded carries open or closed.
  const label = `Show ${labelDemo ? 'demo' : 'details'} for ${name}`;
  const stretchClass = stretchRow ? "after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-dash-accent" : '';

  useEffect(() => {
    if (!near || !showPoster || !posterMotionId) return;
    const url = anatomyPosterUrl(anatomyRigAssetBaseUrlFromDocument(), posterMotionId);
    if (url) setPosterSrc(url);
    else setShowPoster(false);
  }, [near, posterMotionId, showPoster]);

  useEffect(() => {
    if (!near || showPoster || !still || still.source !== 'signed') return;
    let cancelled = false;
    // When no signed link can be produced the snapshot's own reference is the
    // second rung (ADR 0034), as it is in the open panel; a private one that
    // cannot be fetched unsigned fails into the placeholder, never a broken image.
    const fallback = still.fallbackUrl ?? null;
    signClientMedia(stillRequest(still), { apiUrl }).then(
      (delivery) => { if (!cancelled) setSrc(delivery.url || fallback); },
      () => { if (!cancelled) setSrc(fallback); },
    );
    return () => { cancelled = true; };
  }, [near, showPoster, still]);

  if (!still && !showPoster) {
    return (
      <span className="flex min-w-[52px] shrink-0 justify-center sm:min-w-48">
        <button type="button" onClick={onToggle} className={`group -my-1.5 flex h-11 min-w-11 items-center justify-center rounded-full ${stretchClass}`} aria-label={label} aria-expanded={isExpanded}>
          {labelDemo && <span className="text-[13px] font-semibold text-dash-accent">Demo</span>}
          <span className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${isExpanded ? 'bg-dash-ink text-white' : 'text-dash-faint group-hover:bg-dash-ground group-hover:text-dash-ink'}`}>
            {isExpanded
              ? <ChevronDown size={18} className="rotate-180" aria-hidden="true" />
              : hasAnatomy
                ? <span className="rounded bg-dash-ink px-1.5 py-0.5 font-mono text-[10px] font-extrabold tracking-wide text-white">3D</span>
                : playable ? <Play size={16} fill="currentColor" aria-hidden="true" /> : <ChevronDown size={18} aria-hidden="true" />}
          </span>
        </button>
      </span>
    );
  }

  const shownSrc = showPoster ? posterSrc : src;
  const showing = shownSrc && loadedSrc === shownSrc;
  return (
    <button ref={ref} type="button" onClick={onToggle} aria-label={label} aria-expanded={isExpanded} className={`${stretchRow ? 'static' : 'relative overflow-hidden'} h-16 w-[52px] shrink-0 sm:h-36 sm:w-48 rounded-lg bg-dash-ground transition-colors hover:bg-dash-line-soft ${stretchClass}`}>
      <span className="relative block h-full w-full overflow-hidden rounded-lg">
        {shownSrc && (
          <img
            key={shownSrc}
            src={shownSrc}
            alt=""
            // Readable by the service worker, which keeps it with the clip for offline use.
            crossOrigin={showPoster ? 'anonymous' : undefined}
            onLoad={() => setLoadedSrc(shownSrc)}
            onError={showPoster ? () => setShowPoster(false) : undefined}
            className={`absolute inset-0 h-full w-full ${showPoster ? 'bg-[#172036] object-contain' : 'object-cover sm:object-contain'} ${showing ? '' : 'opacity-0'}`}
          />
        )}
        {/* The figure says 3D by itself, and the badge would cover its head on a phone. */}
        {hasAnatomy && !isExpanded && !(showPoster && showing) && (
          <span aria-hidden="true" className="absolute left-1 top-1 rounded bg-black/85 px-1 py-0.5 font-mono text-[8px] font-black leading-none text-white">
            3D
          </span>
        )}
        <span aria-hidden="true" className={`absolute inset-0 ${isExpanded ? 'bg-black/20' : ''}`}>
          {isExpanded
            ? <CornerBadge><ChevronDown size={11} className="rotate-180" /></CornerBadge>
            : playable && !anatomyLeads
              ? showing
                ? <CornerBadge><Play size={9} fill="currentColor" /></CornerBadge>
                : <span className="flex h-full w-full items-center justify-center text-dash-faint"><Play size={11} fill="currentColor" /></span>
              : !showing && !hasAnatomy && <span className="flex h-full items-center justify-center text-dash-faint"><ChevronDown size={18} /></span>}
        </span>
      </span>
    </button>
  );
}

/** The small disc in the still's bottom-right corner that carries its glyph. */
function CornerBadge({ children }: { children: ReactNode }) {
  return <span className="absolute bottom-1 right-1 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-black/60 text-white">{children}</span>;
}

/** True once the element has come within a screen of the viewport, and stays true. */
function useNearViewport(ref: RefObject<Element | null>) {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setNear(true);
        observer.disconnect();
      }
    }, { rootMargin: '300px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return near;
}

function AnatomyCoexistenceMedia({
  exerciseName,
  anatomyDemo,
  tabs,
  legacy,
  apiUrl,
  fill = false,
}: {
  exerciseName: string;
  anatomyDemo: AnatomyDemoSpec;
  tabs: ExerciseVisualTab<PrescriptionMediaSnapshot>[];
  legacy: { images: string[]; video?: string };
  apiUrl: (input: string | URL) => string;
  fill?: boolean;
}) {
  const hasLegacy = legacy.images.length > 0 || Boolean(legacy.video);
  const hasMediaTabs = tabs.some((tab) => tab.kind === 'media');
  const [selectedKey, setSelectedKey] = useState<string>(tabs[0]?.key ?? 'anatomy');
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const tabSignature = tabs.map((tab) => tab.key).join('|');
  const posterAssetId = anatomyDemo.poster?.mediaAssetStableId ?? null;

  useEffect(() => {
    setSelectedKey(tabs[0]?.key ?? 'anatomy');
  }, [exerciseName, tabSignature]);

  useEffect(() => {
    if (!posterAssetId) {
      setPosterUrl(null);
      return;
    }
    let active = true;
    void signClientMedia({ kind: 'delivery', mediaAssetStableId: posterAssetId, variant: 'still' }, { apiUrl })
      .then((delivery) => {
        if (active) setPosterUrl(delivery.url || null);
      })
      .catch(() => {
        if (active) setPosterUrl(null);
      });
    return () => { active = false; };
  }, [apiUrl, posterAssetId]);

  const activeTab = selectedKey === 'legacy'
    ? null
    : tabs.find((tab) => tab.key === selectedKey) ?? tabs[0];

  const showTabBar = tabs.length > 1 || (!hasMediaTabs && hasLegacy);

  return (
    <section aria-label={`Exercise visual demos for ${exerciseName}`} className={fill ? 'flex h-full flex-col [&>:last-child]:min-h-0 [&>:last-child]:flex-1' : undefined}>
      {showTabBar && (
        <div role="tablist" aria-label={`Demo views for ${exerciseName}`} className="mb-3 flex shrink-0 gap-2 overflow-x-auto">
          {tabs.map((tab) => {
            const active = activeTab?.key === tab.key;
            const caption = tab.kind === 'media' && tab.media.caption ? ` · ${tab.media.caption}` : '';
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelectedKey(tab.key)}
                className={`min-h-11 shrink-0 rounded px-3 py-2 text-xs font-bold ${
                  active ? 'bg-dash-accent text-white' : 'border border-dash-line bg-white text-dash-ink'
                }`}
              >
                {tab.label}{caption}
              </button>
            );
          })}
          {!hasMediaTabs && hasLegacy && (
            <button
              type="button"
              role="tab"
              aria-selected={selectedKey === 'legacy'}
              onClick={() => setSelectedKey('legacy')}
              className={`min-h-11 shrink-0 rounded px-3 py-2 text-xs font-bold ${
                selectedKey === 'legacy' ? 'bg-dash-accent text-white' : 'border border-dash-line bg-white text-dash-ink'
              }`}
            >
              Demo
            </button>
          )}
        </div>
      )}
      {selectedKey === 'legacy' && hasLegacy ? (
        <LegacyExerciseMedia exerciseName={exerciseName} images={legacy.images} video={legacy.video} />
      ) : activeTab?.kind === 'media' ? (
        <OrderedExerciseMedia
          exerciseName={exerciseName}
          media={[activeTab.media]}
          apiUrl={apiUrl}
          hideTabBar
          fill={fill}
        />
      ) : (
        <AnatomyRigPlayer
          workout
          fill={fill}
          anatomyDemo={anatomyDemo}
          posterUrl={posterUrl}
          title={exerciseName}
        />
      )}
    </section>
  );
}

function OrderedExerciseMedia({ exerciseName, media, apiUrl, hideTabBar = false, fill = false }: { exerciseName: string; media: PrescriptionMediaSnapshot[]; apiUrl: (input: string | URL) => string; hideTabBar?: boolean; fill?: boolean }) {
  const initialIndex = Math.max(0, media.findIndex((item) => item.isPrimary));
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  const [deliveries, setDeliveries] = useState<Record<string, SignedDelivery>>({});
  const [states, setStates] = useState<Record<string, DeliveryState>>({});
  const selected = media[selectedIndex] || media[0];
  const selectedKey = selected.exerciseMediaStableId;
  const selectedLabel = accessibleLabel(exerciseName, selected);
  // A published snapshot names what the Media Asset is and carries the provider
  // URL beside it. Until that asset is adopted no signed link can be produced,
  // so the URL is what renders — the identity is dormant, not broken.
  const fallbackUrl = selected.url && /^https?:\/\//i.test(selected.url) ? selected.url : undefined;
  // The provider URL is the fallback for when no signed link can be produced —
  // unmanaged media, or a signing attempt that failed. Reaching for it while
  // signing is still in flight would fetch a private asset unsigned, which is a
  // request that can only 401 and flash a broken image at the client.
  const thumbnailAssetId = selected.thumbnail?.mediaAssetStableId;
  // The poster is the same still the row rests on, so it is already signed.
  const poster: ClientMediaRequest | null = thumbnailAssetId
    ? { kind: 'delivery', mediaAssetStableId: thumbnailAssetId, variant: 'still' }
    : selected.mediaType === 'video' && selected.mediaAssetStableId
      ? { kind: 'thumbnail', mediaAssetStableId: selected.mediaAssetStableId, timeSeconds: selected.thumbnail?.timeSeconds ?? 0 }
      : null;
  const posterKey = poster ? `poster:${selectedKey}` : null;
  const isManagedVideo = selected.mediaType === 'video' && Boolean(selected.mediaAssetStableId);

  useEffect(() => {
    setSelectedIndex(initialIndex);
  }, [initialIndex, media]);

  useEffect(() => {
    if ((selected.mediaType === 'image' || selected.mediaType === 'animation') && selected.mediaAssetStableId) {
      void loadSigned({ kind: 'delivery', mediaAssetStableId: selected.mediaAssetStableId }, selectedKey);
    } else if (poster && posterKey) {
      void loadSigned(poster, posterKey);
    }
  }, [selectedKey, selected.mediaType, selected.mediaAssetStableId, posterKey]);

  // The panel is open because the client tapped the row, and for a video that
  // tap is the activation: the player is authorised at once and opens playing
  // (ADR 0039). Nothing is signed for a video the client has not asked for.
  const selectedState = states[selectedKey] || 'idle';
  useEffect(() => {
    if (isManagedVideo && selectedState === 'idle') void activatePlayback();
  }, [selectedKey, isManagedVideo, selectedState]);

  function activatePlayback() {
    return loadSigned({ kind: 'playback', mediaAssetStableId: selected.mediaAssetStableId!, posterTimeSeconds: selected.thumbnail?.timeSeconds, autoplay: true }, selectedKey);
  }

  async function loadSigned(request: ClientMediaRequest, key: string) {
    if (states[key] === 'loading' || states[key] === 'ready') return;
    setStates((current) => ({ ...current, [key]: 'loading' }));
    try {
      const delivery = await signClientMedia(request, { apiUrl });
      setDeliveries((current) => ({ ...current, [key]: delivery }));
      setStates((current) => ({ ...current, [key]: 'ready' }));
    } catch {
      setStates((current) => ({ ...current, [key]: 'unavailable' }));
    }
  }

  const delivery = deliveries[selectedKey];
  const state = selectedState;
  const imageSrc = delivery?.url
    || (!selected.mediaAssetStableId || state === 'unavailable' ? fallbackUrl : undefined);
  const thumbnail = posterKey ? deliveries[posterKey]?.url : undefined;
  const thumbnailState = posterKey ? states[posterKey] || 'idle' : 'idle';

  return (
    <section aria-label={`Exercise media for ${exerciseName}`} className={fill ? 'flex h-full flex-col' : undefined}>
      {!hideTabBar && media.length > 1 && (
        <div className="mb-3 flex shrink-0 gap-2 overflow-x-auto" aria-label="Ordered media">
          {media.map((item, index) => {
            const label = accessibleLabel(exerciseName, item);
            return <button type="button" key={item.exerciseMediaStableId} aria-label={`Show media ${index + 1}: ${label}`} aria-current={index === selectedIndex ? 'true' : undefined} onClick={() => setSelectedIndex(index)} className={`min-h-11 shrink-0 rounded px-3 py-2 text-xs font-bold ${index === selectedIndex ? 'bg-dash-accent text-white' : 'border border-dash-line bg-white text-dash-ink'}`}>{index === 0 ? 'Primary' : `View ${index + 1}`}{item.caption ? ` · ${item.caption}` : ''}</button>;
          })}
        </div>
      )}
      <div className={`relative flex min-h-[240px] w-full items-center justify-center overflow-hidden rounded-lg bg-black ${fill ? 'flex-1 [&>img]:absolute [&>img]:inset-0 [&>img]:max-h-full' : ''}`}>
        {(selected.mediaType === 'image' || selected.mediaType === 'animation') && (
          imageSrc
            ? <img src={imageSrc} alt={selectedLabel} className="h-full max-h-[70vh] w-full object-contain" />
            : state === 'loading' || state === 'idle' ? <p className="p-4 text-sm text-white">Loading private media…</p>
              : <Unavailable onRetry={() => void loadSigned({ kind: 'delivery', mediaAssetStableId: selected.mediaAssetStableId! }, selectedKey)} />
        )}
        {selected.mediaType === 'video' && (
          state === 'ready' && delivery?.iframeUrl
            ? <div className="aspect-video w-full"><iframe width="100%" height="100%" src={delivery.iframeUrl} title={selectedLabel} style={{ border: 0 }} allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen /></div>
            : state === 'unavailable' ? (
              fallbackUrl
                ? <a href={fallbackUrl} target="_blank" rel="noreferrer" className="rounded bg-white px-4 py-2 font-bold text-dash-accent">Watch {selected.caption || exerciseName}</a>
                : <Unavailable onRetry={() => setStates((current) => ({ ...current, [selectedKey]: 'idle' }))} />
            )
              : <div className="relative flex min-h-[240px] w-full items-center justify-center p-5 text-sm font-bold text-white">{thumbnail && <img src={thumbnail} alt="" className="absolute inset-0 h-full w-full object-contain opacity-60" />}<span className="relative rounded bg-black/70 px-4 py-2">{isManagedVideo ? 'Authorizing private video…' : `Play ${selected.caption || exerciseName}`}</span></div>
        )}
        {selected.mediaType === 'external' && (
          thumbnailState === 'loading' ? <p className="p-4 text-sm text-white">Loading preview…</p>
            : thumbnail ? <div className="relative h-full min-h-[240px] w-full"><img src={thumbnail} alt={selectedLabel} className="absolute inset-0 h-full w-full object-contain" /><a href={selected.url} target="_blank" rel="noreferrer" className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/75 px-4 py-2 font-bold text-white">Open external media</a></div>
              : selected.url && isRenderableImageUrl(selected.url) ? <img src={selected.url} alt={selectedLabel} className="h-full max-h-[70vh] w-full object-contain" />
                : <a href={selected.url} target="_blank" rel="noreferrer" className="rounded bg-white px-4 py-2 font-bold text-dash-accent">Open external media</a>
        )}
      </div>
      {selected.caption && <p className="mt-2 text-sm text-dash-muted">{selected.caption}</p>}
    </section>
  );
}

function accessibleLabel(exerciseName: string, media: PrescriptionMediaSnapshot) {
  return media.accessibilityDescription || `${exerciseName}${media.caption ? ` — ${media.caption}` : ''}`;
}

function Unavailable({ onRetry }: { onRetry: () => void }) {
  return <div className="p-4 text-center text-white"><p>Media temporarily unavailable</p><button type="button" onClick={onRetry} className="mt-2 rounded border border-white px-3 py-1 text-sm">Retry</button></div>;
}

function LegacyExerciseMedia({ exerciseName, images, video }: { exerciseName: string; images: string[]; video?: string }) {
  const [imageIndex, setImageIndex] = useState(0);
  const [showVideo, setShowVideo] = useState(images.length === 0);
  if (!images.length && !video) return null;
  return <section aria-label={`Exercise media for ${exerciseName}`}>
    {images.length > 0 && video && <div className="mb-3 flex justify-center gap-2"><button type="button" onClick={() => setShowVideo(false)} className="rounded border bg-white px-3 py-1 text-xs font-bold">Demo</button><button type="button" onClick={() => setShowVideo(true)} className="rounded border bg-white px-3 py-1 text-xs font-bold">Video</button></div>}
    <div className="relative flex min-h-[200px] items-center justify-center overflow-hidden rounded-lg bg-black">
      {!showVideo && images.length ? <><img src={images[imageIndex]} alt={`${exerciseName} demo ${imageIndex + 1}`} className="h-full max-h-[70vh] w-full object-contain" />{images.length > 1 && <><button type="button" aria-label="Previous image" onClick={() => setImageIndex((imageIndex - 1 + images.length) % images.length)} className="absolute left-2 rounded-full bg-black/50 p-2 text-white">←</button><button type="button" aria-label="Next image" onClick={() => setImageIndex((imageIndex + 1) % images.length)} className="absolute right-2 rounded-full bg-black/50 p-2 text-white">→</button></>}</>
        : video && isDirectVideo(video) ? <video controls playsInline className="max-h-[70vh] w-full"><source src={video} /></video>
          : video ? <a href={video} target="_blank" rel="noreferrer" className="text-white underline">Watch External Video</a>
            : null}
    </div>
  </section>;
}
