import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  DEFAULT_FRAME_SECONDS, MARKUP_COLOURS, markupHotkey, MARKUP_RATES, markupScale, MARKUP_MAX_FRAMES, MARKUP_SHORTCUT_GROUPS, MARKUP_TOOLS, angleDifference, anglePointGap, commitShapes, compareCaution, compareGeometry, defaultCompareLayout, drawStill, emptyHistory, frameAt, frameSecondsFrom, frameTimeLabel, isMark, jumpTime, lastFrame, loopDone, loopFrames, loopRange, marksLoop, markSize, nextRate, nextStill, NO_LOOP, NO_ZOOM, OVERLAY_TAG_LENGTH, OVERLAY_TINTS, overlayPanels, PATH_MAX_POINTS, pinchZoom, placePath, placeShapes, redoShapes, setLoopEdge, stepTime, stillAngles, stillInBox, stillPoint, TOP_STILL, tracePoints, undoShapes,
  type CompareLayout, type MarkupHistory, type MarkupLoop, type MarkupTool, type OverlayPanel, type PathPoint, type Point, type Shape, type TopStill, type Zoom,
} from '../../lib/frameMarkup';
import { carryShapes, drawHandles, handleAt, isAdjusted, isMoved, isSeen, markAt, markHandles, moveMark, moveTop, placedByHand, reshapeMark, resizeTop, snapLine, squareCorner, topHandles, type CompareStill } from '../../lib/markupAdjust';
import { markTime, playbackStart, type VideoMarkChange, type VideoMarks } from '../../lib/videoMarks';
import { SUGGESTION_STEP_MS, type VideoSuggestion } from '../../lib/videoSuggestions';
import { keepStill, keptStill, type DraftSend, type ReplyDraft, type ReplyDraftFrame, type ReplyDrafts } from '../../lib/replyDrafts';
import { COACH_IMAGE_MAX_SIZE_BYTES } from '../../lib/coachReplyLimits';
import type { AnatomyDemoSpec } from '../../lib/anatomyDemo';
import AnatomyRigPlayer, { type AnatomyRigPlayerHandle } from '../anatomy/AnatomyRigPlayer';
import PathTracer, { type PathChoice } from './PathTracer';
import ReplyDraftStatus from './ReplyDraftStatus';
import SuggestedStills from './SuggestedStills';
import VoiceOverRecorder, { type VoiceOverState, type VoiceOverTake } from './VoiceOverRecorder';

/** A flattened still on its way to the reply, with the moment of the client's video it shows. */
export type MarkupStill = { file: File; width: number; height: number; sourceTimeMs: number };

/**
 * A frame grabbed from a live call (#582), offered in place of a message video.
 * `timeMs` is its moment in the call; `thumb` belongs to the caller.
 */
export type GrabbedStill = { timeMs: number; width: number; height: number; image: Blob; thumb: string };

/** A library demo still the coach can put beside a frame (issue #293). The markup view releases `thumb` when it closes. */
export type LibraryStill = { id: string; name: string; thumb?: string; anatomyDemo?: AnatomyDemoSpec; load: () => Promise<Blob> };

/**
 * A still in the reply. A compare still (issue #293) holds two panels and is
 * keyed by its earliest grabbed frame; `image` is the panels put together, so
 * drawing, drafts and sending treat it like any other still.
 */
type Panel = { timeMs: number | null; label: string; width: number; height: number; image: Blob } & OverlayPanel;
type Frame = { timeMs: number; width: number; height: number; image: Blob; thumb: string; history: MarkupHistory; compare?: { layout: CompareLayout; panels: Panel[] } };
type TextEntry = { at: Point; value: string };
/** A mark being moved, or reshaped by one of its handles, from where the pointer went down. It stays put until the pointer has moved past `slack`, so a click only selects. */
type Adjustment = { index: number; mark: Shape; handle: { index: number; at: Point } | null; from: Point; reach: number; slack: number; moved: boolean };
/** An overlay's top still being moved, or resized by a corner, as it is now. */
type TopPlace = Pick<TopStill, 'x' | 'y' | 'scale'>;
type TopHold = { corner: number | null; from: Point; start: CompareStill; place: TopPlace; slack: number; moved: boolean };
/** How near the pointer has to be to take hold of a mark, and how far it moves before the mark does, in screen pixels. */
const HOLD = { touch: { reach: 22, slack: 6 }, mouse: { reach: 10, slack: 3 } };
/** How far inside the picture an overlay's corner handles stay, in screen pixels. */
const TOP_INSET = 8;
const COMPARE_LAYOUTS: { layout: CompareLayout; label: string }[] = [{ layout: 'side', label: 'Side by side' }, { layout: 'stacked', label: 'Stacked' }, { layout: 'overlay', label: 'Overlay' }];

/** The grabbed frame as a lossless PNG, exactly as the video showed it. */
function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The frame could not be captured.')), type, quality));
}

/** One canvas off the page, to measure labels and to tint an overlay's top still on. A new one for every redraw would soon use up a phone's canvas memory. */
let offPage: CanvasRenderingContext2D | null = null;
const scratch = () => offPage ??= document.createElement('canvas').getContext('2d')!;

/** An overlay's two pictures, the second over the first (issue #86). A tint keeps a picture's light and dark, and takes over its colour. */
function drawOverlay(context: CanvasRenderingContext2D, pictures: readonly [ImageBitmap, ImageBitmap], panels: readonly Panel[]) {
  const { width, height, placements } = compareGeometry(panels, 'overlay');
  const draw = (target: CanvasRenderingContext2D, index: 0 | 1) => {
    const place = placements[index];
    target.save();
    if (place.flip) { target.translate(place.x * 2 + place.width, 0); target.scale(-1, 1); }
    target.drawImage(pictures[index], place.x, place.y, place.width, place.height);
    target.restore();
  };
  const tint = (target: CanvasRenderingContext2D, index: 0 | 1) => {
    const place = placements[index];
    target.globalCompositeOperation = 'color';
    target.fillStyle = OVERLAY_TINTS[index];
    target.fillRect(place.x, place.y, place.width, place.height);
    target.globalCompositeOperation = 'source-over';
  };
  context.save();
  draw(context, 0);
  if (panels[0].tint) tint(context, 0);
  context.globalAlpha = (panels[1].top ?? TOP_STILL).opacity;
  if (panels[1].tint) {
    // On its own canvas first, so its tint does not reach the picture below.
    const layer = scratch();
    if (layer.canvas.width < width) layer.canvas.width = width;
    if (layer.canvas.height < height) layer.canvas.height = height;
    layer.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
    draw(layer, 1);
    tint(layer, 1);
    // A demo with a clear background keeps it.
    layer.globalCompositeOperation = 'destination-in';
    draw(layer, 1);
    layer.globalCompositeOperation = 'source-over';
    context.drawImage(layer.canvas, 0, 0, width, height, 0, 0, width, height);
  } else draw(context, 1);
  context.restore();
}

/** What a still's marks are drawn over. `top` is an overlay's second picture. */
function drawPicture(context: CanvasRenderingContext2D, frame: Frame, bitmap: ImageBitmap, top?: ImageBitmap) {
  if (top && frame.compare) drawOverlay(context, [bitmap, top], frame.compare.panels);
  else context.drawImage(bitmap, 0, 0, frame.width, frame.height);
}

function overlayThumb(pictures: readonly [ImageBitmap, ImageBitmap], panels: readonly Panel[]) {
  const share = Math.min(1, 320 / Math.max(panels[0].width, panels[0].height));
  const small = panels.map(panel => ({ ...panel, width: Math.max(1, Math.round(panel.width * share)), height: Math.max(1, Math.round(panel.height * share)), ...(panel.top ? { top: { ...panel.top, x: panel.top.x * share, y: panel.top.y * share } } : {}) }));
  const canvas = Object.assign(document.createElement('canvas'), { width: small[0].width, height: small[0].height });
  drawOverlay(canvas.getContext('2d')!, pictures, small);
  return canvas.toDataURL('image/jpeg', 0.8);
}

/** One still with its marks drawn in, as the JPEG the client receives. */
async function flatten(frame: Frame, bitmap: ImageBitmap, top?: ImageBitmap) {
  const canvas = Object.assign(document.createElement('canvas'), { width: frame.width, height: frame.height });
  const context = canvas.getContext('2d')!;
  drawPicture(context, frame, bitmap, top);
  drawStill(context, frame.history.shapes, frame);
  let blob = await canvasBlob(canvas, 'image/jpeg', 0.9);
  if (blob.size > COACH_IMAGE_MAX_SIZE_BYTES) blob = await canvasBlob(canvas, 'image/jpeg', 0.7);
  return new File([blob], `markup-${frame.timeMs}ms.jpg`, { type: 'image/jpeg' });
}

/** The panels put together as one picture, on a dark ground that shows as the gap between them. An overlay's stay two, so the top one can still be adjusted. */
async function composeCompare(panels: readonly Panel[], layout: CompareLayout) {
  const geometry = compareGeometry(panels, layout);
  if (layout === 'overlay') {
    const [bitmap, top] = await Promise.all(panels.map(panel => createImageBitmap(panel.image)));
    return { geometry, image: panels[0].image, thumb: overlayThumb([bitmap, top], panels), bitmap, top };
  }
  const canvas = Object.assign(document.createElement('canvas'), { width: geometry.width, height: geometry.height });
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#111';
  context.fillRect(0, 0, canvas.width, canvas.height);
  for (const [index, panel] of panels.entries()) {
    const bitmap = await createImageBitmap(panel.image);
    const place = geometry.placements[index];
    context.drawImage(bitmap, place.x, place.y, place.width, place.height);
    bitmap.close();
  }
  const image = await canvasBlob(canvas, 'image/png');
  return { geometry, image, thumb: URL.createObjectURL(image), bitmap: await createImageBitmap(canvas) };
}

function hint(tool: MarkupTool, placed: number) {
  switch (tool) {
    case 'text': return 'Click where the label goes, type, then press Enter.';
    case 'select': return 'Drag a mark to move it, or its handles to reshape it. Delete removes it.';
    case 'angle': return ['Click the first point, such as the hip. Drag a point to refine it.', 'Click the joint to measure, such as the knee.', 'Click the last point, such as the ankle.'][placed];
    case 'line': case 'arrow': return 'Drag on the still to draw. Hold Shift to keep it level, upright or at 45°.';
    case 'spotlight': return 'Drag on the still to dim everything outside a circle.';
    default: return 'Drag on the still to draw.';
  }
}

const typing = (target: EventTarget | null) => target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLInputElement && target.type !== 'range' && target.type !== 'checkbox');

/** The ? overlay (issue #80), over the markup. Esc and Close close it; the markup's own handler closes it on ?. */
function ShortcutList({ video, onClose }: { video: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Closed before it leaves the page, so focus goes back to where it was.
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="comm-markup-shortcuts" aria-labelledby="comm-markup-shortcuts-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <h2 id="comm-markup-shortcuts-title">Mark up shortcuts</h2>
      <button type="button" onClick={onClose}>Close</button>
    </header>
    <div>{MARKUP_SHORTCUT_GROUPS.filter(group => video || !group.video).map(group => <section key={group.heading}>
      <h3>{group.heading}</h3>
      <dl>{group.shortcuts.map(entry => <div key={entry.label}>
        <dt>{entry.keys.map(key => <kbd key={key}>{key}</kbd>)}</dt>
        <dd>{entry.label}</dd>
      </div>)}</dl>
    </section>)}</div>
    <p className="comm-muted">Shortcuts pause while you type or hold Cmd, Ctrl or Alt.</p>
  </dialog>;
}

/** Which still came from which suggested time, by draft, for when the coach closes this and resumes. Apart from the draft, so it lasts as long as the page. */
const grabbedForDraft = new Map<string, Record<number, number>>();

/**
 * Coach OS frame markup (issue #289, map #286). The coach opens a client's video
 * from its message, slows it down, steps it frame by frame, grabs up to four
 * frames, draws on them, and sends them as one reply. The video is the
 * same-origin archive copy (#288): Stream's player is cross-origin, so its
 * frames cannot be read. Marks stay vectors until Send flattens each still at
 * the video's own resolution. Everything unsent is saved in Coach OS as it is
 * made (issue #79), so it can be finished in another browser; sending or
 * discarding deletes it. Record voice-over
 * (issue #291) records the player with live drawings and the coach's voice, and
 * sends it as a reply video instead. On a phone (issue #294) the still fills
 * the space the layout leaves, two fingers zoom it, and the tools sit under it.
 * Jumps, a loop and shortcuts (issue #80) move between the ends of a rep. A
 * video with a movement start (issue #78) opens about a second before it, and
 * its marks are the loop until the coach sets another. Trace path (issue #87)
 * follows one point through the video, and draws its way on a still. Stills an agent suggests
 * (issue #84) sit in their own strip until the coach grabs or dismisses them;
 * once the mark-up is sent, those on screen are done with.
 */
export default function FrameMarkup({ drafts, draft, title, clientName, notifyByDefault = false, loadSource, grabbed, openWith, loadLibraryStills, marks: givenMarks, onMark, onLateMarkFailure, suggestions = [], onDismissSuggestions, onSend, onSendVoiceOver, onClose }: {
  drafts: ReplyDrafts;
  /** The unsent reply this edits: its stills, text and email choice. */
  draft: ReplyDraft;
  title: string;
  clientName: string;
  /** The client's Always notify by email setting (issue #337); a draft can carry its own choice. */
  notifyByDefault?: boolean;
  /** The client's video to grab frames from. Without it, the stills come from `grabbed`. */
  loadSource?: (onProgress: (percent: number | null) => void) => Promise<string>;
  /** Frames grabbed from a live call (#582), offered where the video would be. */
  grabbed?: GrabbedStill[];
  /** The grabbed frame to open on, added to the stills when it is not there yet. */
  openWith?: number;
  /** The demo stills of the Exercise this video is about, to compare a frame with (issue #293). */
  loadLibraryStills?: () => Promise<LibraryStill[]>;
  /** Where the movement starts and ends in the client's video (issue #78). */
  marks?: VideoMarks | null;
  /** Saves the coach's own movement start or end, and resolves with the marks as stored. */
  onMark?: (change: VideoMarkChange) => Promise<VideoMarks | null>;
  /** A save failed once this had closed, where it can no longer say so itself. */
  onLateMarkFailure?: (reason: string) => void;
  /** Stills an agent suggests, waiting for the coach (issue #84). */
  suggestions?: VideoSuggestion[];
  onDismissSuggestions?: (ids: string[]) => Promise<void>;
  /** Resolves once the reply is stored and `draft` deleted; the uploads carry on in the composer. */
  onSend: (stills: MarkupStill[], body: string, notify: boolean, draft: DraftSend) => Promise<void>;
  /** Resolves once the reply is stored; the video uploads in the composer. Only with `loadSource`. `rest` says stills stay behind in `draft`. */
  onSendVoiceOver?: (take: VoiceOverTake, body: string, notify: boolean, draft: DraftSend, rest: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textInput = useRef<HTMLInputElement>(null);
  const bitmaps = useRef(new Map<number, ImageBitmap>());
  // The second picture of each overlay. Its first is in `bitmaps`.
  const tops = useRef(new Map<number, ImageBitmap>());
  // The mark being drawn, placed or adjusted, as it looks now.
  const drawing = useRef<Shape | null>(null);
  const adjusting = useRef<Adjustment | null>(null);
  const holdingTop = useRef<TopHold | null>(null);
  const lastPoint = useRef<Point | null>(null);
  // The pointer that is down on the still. An angle being placed also follows the mouse between clicks.
  const pressed = useRef<number | null>(null);
  const samples = useRef<{ mediaTime: number; presentedFrames: number }[]>([]);
  const finished = useRef(false);
  // One compare still is put together at a time, so a double click cannot build two.
  const composing = useRef<false | 'compare' | 'layout'>(false);
  const grabbing = useRef(false);
  const scrub = useRef<HTMLInputElement>(null);
  // Whether the focus was moved with Tab. (:focus-visible also matches a clicked button once any key is pressed.)
  const tabbed = useRef(false);
  // Where the video goes once the seek under way lands. Each seek finishes, so a drag or a held key shows frames as it moves.
  const wanted = useRef<number | null>(null);
  // Whether the coach left the video playing. Chrome also reports `ended` for a paused video moved to its last frame, which must not start a loop.
  const running = useRef(false);
  // Whether letting go of the scrub bar plays the video on.
  const resumes = useRef(false);
  // Whether the video last started by itself, after a drag or at the end of a loop, rather than by the coach.
  const playedOn = useRef(false);
  // The frame on screen while the video plays, and when it appeared.
  const onScreen = useRef<{ mediaTime: number; at: number } | null>(null);
  // Fingers on the still (issue #294): two pinch-zoom it; a label placed by a finger waits for the finger to lift.
  const zoomBox = useRef<HTMLDivElement>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<{ ids: [number, number]; from: [Point, Point]; zoom: Zoom } | null>(null);
  const pendingText = useRef<{ id: number; at: Point } | null>(null);

  const [source, setSource] = useState<{ state: 'loading' | 'ready' | 'failed'; url?: string; progress: number | null; error?: string }>({ state: loadSource ? 'loading' : 'ready', progress: null });
  // False while the draft's stills are being opened, and once that failed: nothing is saved over a draft that is not on screen.
  const [loaded, setLoaded] = useState(false);
  const [loadFailure, setLoadFailure] = useState('');
  const [frames, setFrames] = useState<Frame[]>([]);
  const [bitmapsReady, setBitmapsReady] = useState(0);
  const [view, setView] = useState<'video' | number>('video');
  const [tool, setTool] = useState<MarkupTool>('arrow');
  const [colour, setColour] = useState<string>(MARKUP_COLOURS[0].value);
  const [textEntry, setTextEntryState] = useState<TextEntry | null>(null);
  // The open label, read synchronously: a blur and a click can both try to commit it.
  const textRef = useRef<TextEntry | null>(null);
  const setTextEntry = (entry: TextEntry | null) => { textRef.current = entry; setTextEntryState(entry); };
  // The points of an angle placed so far, read synchronously for the same reason.
  const placedRef = useRef<Point[]>([]);
  const [placed, setPlacedState] = useState<Point[]>([]);
  const setPlaced = (points: Point[]) => { placedRef.current = points; setPlacedState(points); };
  // The mark last drawn or picked. Select shows its handles, and the angle tool those of an angle.
  const [selection, setSelection] = useState<{ timeMs: number; index: number } | null>(null);
  // Whether dragging moves an overlay's top still rather than draws.
  const [movingTop, setMovingTop] = useState(false);
  const [layoutNote, setLayoutNote] = useState<{ timeMs: number; text: string } | null>(null);
  const framesRef = useRef<Frame[]>([]);
  const { version, content } = draft.view();
  const body = content.body;
  const notify = content.notify ?? notifyByDefault;
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<number>(1);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [seeking, setSeeking] = useState(false);
  const [frameSeconds, setFrameSeconds] = useState<number | null>(null);
  const [loop, setLoop] = useState<MarkupLoop>(NO_LOOP);
  // What the coach set here, which the thread behind may not hold when the video is on an earlier page.
  const [ownMarks, setOwnMarks] = useState<VideoMarks | null>(null);
  const marks = ownMarks ?? givenMarks;
  const [markSaving, setMarkSaving] = useState(false);
  // The loop follows the marks until the coach sets an edge of their own.
  const ownLoop = useRef(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [dismissing, setDismissing] = useState<{ busy: boolean; failure: string }>({ busy: false, failure: '' });
  // The suggestions carry the video's frame length. It still holds once they are dismissed.
  const suggestedFrame = useRef<number | null>(null);
  suggestedFrame.current = suggestions[0]?.frameSeconds ?? suggestedFrame.current;
  // The suggested time the coach went to and has yet to grab from, and the still grabbed there or a few steps away.
  const wentTo = useRef<number | null>(null);
  const [grabbedFor, setGrabbedFor] = useState<Record<number, number>>(() => grabbedForDraft.get(draft.key) ?? {});
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [posingStill, setPosingStill] = useState<(LibraryStill & { anatomyDemo: AnatomyDemoSpec }) | null>(null);
  const [posingCapturing, setPosingCapturing] = useState(false);
  const anatomyPlayerRef = useRef<AnatomyRigPlayerHandle>(null);
  const [library, setLibrary] = useState<{ state: 'idle' | 'loading' | 'ready' | 'failed'; stills: LibraryStill[] }>({ state: 'idle', stills: [] });
  const [voiceOver, setVoiceOver] = useState<VoiceOverState | null>(null);
  // The clicks of a path being traced, read synchronously by the next one; null when none is. It is about the video, so it outlasts a look at a still and a draft replaced from elsewhere.
  const traceRef = useRef<PathPoint[] | null>(null);
  const [trace, setTraceState] = useState<PathPoint[] | null>(null);
  const setTrace = (clicks: PathPoint[] | null) => { traceRef.current = clicks; setTraceState(clicks); };
  const [stride, setStride] = useState<number>(3);
  const [measuring, setMeasuring] = useState(false);
  const [zoom, setZoom] = useState<Zoom>(NO_ZOOM);
  // The phone layout folds the reply text away until it is wanted.
  const [replyOpen, setReplyOpen] = useState(false);
  const active = view === 'video' ? null : frames.find(frame => frame.timeMs === view) ?? null;
  const picked = selection && active?.timeMs === selection.timeMs ? active.history.shapes[selection.index] : undefined;
  const selected = picked && !placed.length && (tool === 'select' || (tool === 'angle' && picked.tool === 'angle')) ? selection!.index : null;
  const overlaid = active?.compare?.layout === 'overlay' ? active as Frame & CompareStill & { compare: { panels: Panel[] } } : null;
  const topOf = ({ compare }: CompareStill) => compare.panels[1].top ?? TOP_STILL;
  const topStill = overlaid ? topOf(overlaid) : TOP_STILL;
  const adjustingTop = Boolean(overlaid) && movingTop;
  framesRef.current = frames;

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    let current = true;
    void loadSource?.(progress => { if (current) setSource({ state: 'loading', progress }); }).then(
      url => { if (current) setSource({ state: 'ready', url, progress: null }); },
      failure => { if (current) setSource({ state: 'failed', progress: null, error: (failure as Error).message }); },
    );
    return () => { current = false; };
  }, []);
  /** Opens the draft's stills. A compare still is put together again from its two pictures. */
  async function openFrame(kept: ReplyDraftFrame): Promise<{ frame: Frame; bitmap: ImageBitmap; top?: ImageBitmap }> {
    const { timeMs, width, height, shapes } = kept;
    const { image, compare, overlay } = keptStill(kept);
    const still = { timeMs, width, height, history: emptyHistory(shapes) };
    const pair = overlay ? { layout: 'overlay' as const, panels: overlay } : compare;
    if (pair) {
      const panels = await Promise.all(pair.panels.map(async panel => ({ ...panel, image: await drafts.picture(draft.key, panel.image) })));
      const { image, thumb, bitmap, top } = await composeCompare(panels, pair.layout);
      return { frame: { ...still, image, thumb, compare: { layout: pair.layout, panels } }, bitmap, top };
    }
    const picture = await drafts.picture(draft.key, image!);
    return { frame: { ...still, image: picture, thumb: URL.createObjectURL(picture) }, bitmap: await createImageBitmap(picture) };
  }
  // Whether Coach OS has been asked what it holds. A draft that could not be read can still be worked on; a save then finds any other one.
  const asked = drafts.loaded || drafts.error !== null;
  const [reopen, setReopen] = useState(0);
  const openedBefore = useRef(false);
  useEffect(() => {
    draft.inHand = () => pressed.current !== null;
    return () => { draft.inHand = null; };
  }, [draft]);
  // As it opens, and again when the draft is replaced from elsewhere: another browser's copy, taken up here in place.
  useEffect(() => {
    if (!asked) return;
    let current = true;
    setLoaded(false); setLoadFailure('');
    void Promise.all(draft.content.frames.map(openFrame)).then(opened => {
      if (!current) { opened.forEach(({ frame, bitmap, top }) => { URL.revokeObjectURL(frame.thumb); bitmap.close(); top?.close(); }); return; }
      framesRef.current.forEach(frame => URL.revokeObjectURL(frame.thumb));
      bitmaps.current.forEach(bitmap => bitmap.close());
      bitmaps.current = new Map(opened.map(({ frame, bitmap }) => [frame.timeMs, bitmap]));
      tops.current.forEach(top => top.close());
      tops.current = new Map(opened.flatMap(({ frame, top }) => top ? [[frame.timeMs, top] as const] : []));
      const stills = opened.map(({ frame }) => frame);
      setTextEntry(null); setSelection(null); setComparing(false); setMovingTop(false); setLayoutNote(null); letGo();
      setFrames(stills);
      // It opens on its first still. Replaced later, it stays on the video when that is what is shown.
      const first = !openedBefore.current;
      openedBefore.current = true;
      setView(shown => stills.some(frame => frame.timeMs === shown) || (!first && shown === 'video') ? shown : stills[0]?.timeMs ?? 'video');
      setBitmapsReady(count => count + 1);
      setLoaded(true);
    }, failure => { if (current) setLoadFailure((failure as Error).message || 'The stills in this draft could not open.'); });
    return () => { current = false; };
  }, [draft, asked, version, reopen]);
  const libraryRef = useRef<LibraryStill[]>([]);
  libraryRef.current = library.stills;
  useEffect(() => () => {
    framesRef.current.forEach(frame => URL.revokeObjectURL(frame.thumb));
    libraryRef.current.forEach(still => { if (still.thumb) URL.revokeObjectURL(still.thumb); });
  }, []);

  // Keep the draft in step with every change. A label still being typed is saved as placed.
  useEffect(() => {
    if (!loaded || finished.current) return;
    const pending: Shape | null = textEntry?.value.trim() ? { tool: 'text', colour, at: textEntry.at, text: textEntry.value.trim() } : null;
    draft.change({ frames: frames.map(({ timeMs, width, height, image, history, compare }): ReplyDraftFrame => {
      const panels = compare?.panels.map(panel => ({ ...panel, image: drafts.keepPicture(panel.image) }));
      const shapes = pending && timeMs === view ? [...history.shapes, pending] : history.shapes;
      return { timeMs, width, height, shapes, ...keepStill(shapes, {
        image: compare ? null : drafts.keepPicture(image),
        ...(compare?.layout === 'overlay' ? { compare: null, overlay: panels } : { compare: compare ? { layout: compare.layout, panels: panels! } : null }),
      }) };
    }) });
  }, [loaded, frames, textEntry]);

  /** A voice-over being recorded, or recorded and not sent, is lost on close, and so is a path not yet on a still; ask first. */
  function close(force = false) {
    if (!force && traceRef.current?.length && !window.confirm('Close the mark-up? The path being traced will be lost.')) return;
    if (!force && voiceOver && voiceOver.phase !== 'setup' && !window.confirm('Close the mark-up? The voice-over will be lost.')) return;
    if (!force) flushSync(settle);
    finished.current = true;
    pause();
    if (dialog.current?.open) dialog.current.close();
    void draft.flush();
    onClose();
  }

  // The player.
  useEffect(() => {
    const element = video.current;
    if (!element || !playing || !('requestVideoFrameCallback' in element)) return;
    let handle = 0;
    const onFrame = (now: number, meta: VideoFrameCallbackMetadata) => {
      if (!element.seeking) onScreen.current = { mediaTime: meta.mediaTime, at: now };
      samples.current.push({ mediaTime: meta.mediaTime, presentedFrames: meta.presentedFrames });
      if (samples.current.length > 90) samples.current.shift();
      const measured = frameSecondsFrom(samples.current);
      if (measured) setFrameSeconds(measured);
      setTime(position());
      handle = element.requestVideoFrameCallback(onFrame);
    };
    handle = element.requestVideoFrameCallback(onFrame);
    return () => element.cancelVideoFrameCallback(handle);
  }, [playing]);
  const frame = frameSeconds ?? suggestedFrame.current ?? DEFAULT_FRAME_SECONDS;
  /** Where the video is, or is on its way to. */
  function position() { return wanted.current ?? video.current?.currentTime ?? 0; }
  /** The frame the coach sees. While the video plays, and once it pauses, the clock can read a frame behind it. */
  function seen() { return wanted.current === null && onScreen.current ? onScreen.current.mediaTime + frame / 4 : position(); }
  function seekTo(target: number) {
    const element = video.current;
    if (!element || !element.duration) return;
    setTime(target);
    onScreen.current = null;
    if (element.seeking) { wanted.current = target; return; }
    wanted.current = null;
    element.currentTime = target;
  }
  function seeked(element: HTMLVideoElement) {
    // A seek asked for since this one landed is under way, and reports itself.
    if (element.seeking) return;
    if (wanted.current !== null) { seekTo(wanted.current); return; }
    setSeeking(false);
    setTime(element.currentTime);
  }
  const looping = loopFrames(loop, frame, duration);
  const toLoopStart = () => seekTo(loopRange(loop, duration).start);
  /** With the loop on, playing from outside it, or from its last frame, starts at its start. */
  function play(byItself = false) {
    playedOn.current = byItself;
    // Playing during a drag of the scrub bar leaves nothing for letting go to resume.
    resumes.current = false;
    const at = frameAt(seen(), frame);
    if (loop.on && (at < looping.first || at >= looping.last)) toLoopStart();
    void video.current?.play().catch(() => undefined);
  }
  function pause() {
    running.current = false;
    resumes.current = false;
    video.current?.pause();
  }
  function togglePlay() {
    if (video.current?.paused) play(); else pause();
  }
  function step(direction: -1 | 1) {
    pause();
    seekTo(stepTime(seen(), direction, frame, duration));
  }
  /** A jump leaves the video playing if it was. Out of a loop that is playing, it lands on the loop's start. */
  function jump(seconds: number) {
    const target = jumpTime(seen(), seconds, frame, duration);
    const at = frameAt(target, frame);
    if (loop.on && playing && (at < looping.first || at > looping.last)) toLoopStart(); else seekTo(target);
  }
  function changeRate(next: number) {
    setRate(next);
    if (video.current) video.current.playbackRate = next;
  }
  function markLoop(edge: 'start' | 'end') {
    if (!duration) return;
    const at = Math.min(seen(), lastFrame(frame, duration).time);
    ownLoop.current = true;
    setLoop(previous => setLoopEdge(previous, edge, at, frame));
  }
  function goToLoop(edge: 'start' | 'end') {
    pause();
    seekTo(Math.min(loopRange(loop, duration)[edge], lastFrame(frame, duration).time));
  }
  useEffect(() => {
    if (duration && !ownLoop.current) setLoop(previous => ({ ...marksLoop(marks, duration), on: previous.on }));
  }, [marks?.startMs, marks?.endMs, duration]);
  /** Set or correct where the movement starts or ends, at the frame shown. */
  async function markMovement(edge: 'startMs' | 'endMs') {
    if (!onMark || !duration || markSaving) return;
    const at = Math.round(Math.min(seen(), lastFrame(frame, duration).time) * 1000);
    setMarkSaving(true); setError('');
    try { setOwnMarks(await onMark({ [edge]: at })); }
    catch (failure) {
      const reason = (failure as Error).message || 'The marks could not be saved.';
      if (finished.current) onLateMarkFailure?.(reason); else setError(reason);
    }
    finally { setMarkSaving(false); }
  }
  /** The video holds still while the scrub bar is dragged, then plays on from there, unless something else pauses it first. */
  function holdWhileScrubbing({ pointerId }: React.PointerEvent) {
    const element = video.current;
    if (!element || element.paused) return;
    pause();
    resumes.current = true;
    const release = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      if (resumes.current) resume.current();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
  }
  const resume = useRef(() => {});
  // Dropped at the end of the video, it stays there: playing on would start again from the beginning.
  resume.current = () => { if (loop.on || position() < duration - frame) play(true); };
  useEffect(() => {
    if (!playing || !loop.on || measuring) return;
    let handle = 0;
    const check = () => {
      const shown = onScreen.current;
      // Turned on while the video plays before the loop, it goes to the start too. Without a reported frame, the clock can lag by one.
      const before = shown ? Math.round(shown.mediaTime / frame) < looping.first : frameAt(position(), frame) < looping.first - 1;
      if (video.current && !video.current.seeking && (before
        || loopDone(position(), shown && { mediaTime: shown.mediaTime, forMs: performance.now() - shown.at }, looping.last, frame, rate))) toLoopStart();
      handle = requestAnimationFrame(check);
    };
    handle = requestAnimationFrame(check);
    return () => cancelAnimationFrame(handle);
  }, [playing, loop, frame, rate, duration, measuring]);

  /** A suggestion is the middle of its frame already, so the video goes exactly there. */
  function goToSuggestion(timeMs: number) {
    show('video');
    pause();
    seekTo(timeMs / 1000);
    wentTo.current = timeMs;
  }
  function addedFromSuggestion(timeMs: number) {
    const suggested = wentTo.current;
    wentTo.current = null;
    if (suggested === null || Math.abs(timeMs - suggested) > SUGGESTION_STEP_MS) return;
    const next = { ...grabbedFor, [suggested]: timeMs };
    grabbedForDraft.set(draft.key, next);
    setGrabbedFor(next);
  }
  async function dismissSuggestions(ids: string[]) {
    setDismissing({ busy: true, failure: '' });
    try { await onDismissSuggestions?.(ids); setDismissing({ busy: false, failure: '' }); }
    catch (failure) { setDismissing({ busy: false, failure: (failure as Error).message || 'The suggestions could not be dismissed.' }); }
  }

  /** Follow one point through the video. */
  function startTrace() {
    show('video');
    pause();
    setError('');
    setTrace([]);
    void measureFrame();
  }
  /** Points are a number of frames apart, and a browser learns how long a frame is only by playing some. */
  async function measureFrame() {
    const element = video.current;
    if (!element || measuring || frameSeconds || suggestedFrame.current || !('requestVideoFrameCallback' in element)) return;
    const from = position(), suggestion = wentTo.current;
    setMeasuring(true);
    wanted.current = null;
    // Near the end there is too little left to play.
    if (element.duration - from < 0.5) element.currentTime = Math.max(0, element.duration - 0.5);
    // Slowly, so a screen shows every frame of 120 fps footage.
    element.playbackRate = 0.5;
    void element.play().catch(() => undefined);
    for (const end = performance.now() + 1500; traceRef.current && samples.current.length < 10 && !element.paused && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 30));
    element.playbackRate = rate;
    if (finished.current) return;
    pause();
    const measured = frameSecondsFrom(samples.current);
    // Back to where it was, unless the coach went to a suggestion meanwhile. The middle of a 30 fps frame is where two of 60 fps meet, so to the middle of a real one.
    if (wentTo.current === suggestion) seekTo(measured ? stepTime(from + measured / 100, 0, measured, element.duration) : from);
    setMeasuring(false);
  }
  function stopTrace() {
    if (traceRef.current?.length && !window.confirm('Stop tracing? The points will be lost.')) return;
    setTrace(null);
  }
  /** The coach clicked the point on the frame shown, and the video moves on to the next. */
  function tracePoint(at: Point) {
    const clicks = traceRef.current;
    if (!clicks || !duration || sending || grabbing.current) return;
    // The middle of the frame, which rounding cannot put in the one before.
    const time = stepTime(seen(), 0, frame, duration);
    const next = [...clicks, { x: Math.round(at.x * 10) / 10, y: Math.round(at.y * 10) / 10, timeMs: Math.round(time * 1000) }];
    if (tracePoints(next, frame).length > PATH_MAX_POINTS) { setError(`A path has up to ${PATH_MAX_POINTS} points. Put this one on a still.`); return; }
    setTrace(next);
    goToFrame(stepTime(time, stride, frame, duration));
  }
  /** Chrome takes a video sent again to the last frame it already shows for one that ended, and moves its clock on. */
  function goToFrame(target: number) { if (frameAt(target, frame) !== frameAt(seen(), frame)) seekTo(target); }
  /** Takes back the last click, on the frame it was made on. */
  function undoTrace() {
    const last = traceRef.current?.at(-1);
    if (!last || grabbing.current) return;
    pause();
    setTrace(traceRef.current!.slice(0, -1));
    goToFrame(last.timeMs / 1000);
  }
  const holds = (item: Frame, timeMs: number) => item.compare ? item.compare.panels.some(panel => panel.timeMs === timeMs) : item.timeMs === timeMs;
  /** Puts the traced path on the still that shows the frame at `chosen`, or on the frame shown, grabbed if it is no still yet. */
  async function placeTrace(chosen?: number) {
    const element = video.current;
    if (!element || !loaded || sending || composing.current || grabbing.current) return;
    setError('');
    const timeMs = chosen ?? await grab();
    const still = framesRef.current.find(item => timeMs !== null && holds(item, timeMs));
    // Undo and more clicks wait for a grab, so these are the points the coach had when they chose.
    const points = tracePoints(traceRef.current ?? [], frame);
    if (timeMs === null || !still || outdated() || points.length < 2) return;
    const panel = still.compare?.panels.findIndex(item => item.timeMs === timeMs) as 0 | 1 | undefined;
    const place = still.compare ? compareGeometry(still.compare.panels, still.compare.layout).placements[panel!] : { x: 0, y: 0, width: still.width, height: still.height };
    const shape: Shape = { tool: 'path', colour, points: placePath(points, { width: element.videoWidth, height: element.videoHeight }, place), ...(panel === undefined ? {} : { panel }) };
    setFrames(previous => previous.map(item => item.timeMs === still.timeMs ? { ...item, history: commitShapes(item.history, [...item.history.shapes, shape]) } : item));
    setTrace(null);
    show(still.timeMs);
    // Its points and its vertical line are there to adjust.
    chooseTool('select');
    setSelection({ timeMs: still.timeMs, index: still.history.shapes.length });
  }
  // Leaving the page loses it.
  const tracing = Boolean(trace?.length);
  useEffect(() => {
    if (!tracing) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [tracing]);

  /** Draw the frame on screen into a still at the video's own resolution. Resolves with the time of its frame, or null when there is no such still. */
  async function grab(): Promise<number | null> {
    const element = video.current;
    if (!element || !loaded || element.seeking || !element.videoWidth || grabbing.current) return null;
    pause();
    setError('');
    const timeMs = Math.round(element.currentTime * 1000);
    const existing = frames.find(frame => frame.timeMs === timeMs || frame.compare?.panels.some(panel => panel.timeMs === timeMs));
    if (!existing && frames.length >= MARKUP_MAX_FRAMES) { setError(`A reply carries up to ${MARKUP_MAX_FRAMES} stills. Remove one to grab another.`); return null; }
    // Before the picture is made, when the coach may already be on the way to another suggestion.
    addedFromSuggestion(timeMs);
    if (existing) { setView(existing.timeMs); return timeMs; }
    const capture = Object.assign(document.createElement('canvas'), { width: element.videoWidth, height: element.videoHeight });
    capture.getContext('2d')!.drawImage(element, 0, 0, capture.width, capture.height);
    grabbing.current = true;
    try {
      const image = await canvasBlob(capture, 'image/png');
      const bitmap = await createImageBitmap(capture);
      if (outdated()) { bitmap.close(); return null; }
      bitmaps.current.set(timeMs, bitmap);
      const frame: Frame = { timeMs, width: capture.width, height: capture.height, image, thumb: URL.createObjectURL(image), history: emptyHistory() };
      flushSync(() => {
        setFrames(previous => [...previous, frame].sort((a, b) => a.timeMs - b.timeMs));
        // Unless the coach went on to another suggestion meanwhile.
        if (wentTo.current === null) setView(timeMs);
      });
      return timeMs;
    } catch (failure) { setError((failure as Error).message); return null; }
    finally { grabbing.current = false; }
  }

  /** Add a frame grabbed from the live call (#582), or show it when it is already a still. */
  async function addGrabbed(still: GrabbedStill) {
    setError('');
    const existing = framesRef.current.find(frame => frame.timeMs === still.timeMs || frame.compare?.panels.some(panel => panel.timeMs === still.timeMs));
    if (existing) { setView(existing.timeMs); return; }
    if (framesRef.current.length >= MARKUP_MAX_FRAMES) { setError(`A reply carries up to ${MARKUP_MAX_FRAMES} stills. Remove one to add another.`); return; }
    try {
      bitmaps.current.set(still.timeMs, await createImageBitmap(still.image));
      const frame: Frame = { timeMs: still.timeMs, width: still.width, height: still.height, image: still.image, thumb: URL.createObjectURL(still.image), history: emptyHistory() };
      setFrames(previous => previous.some(item => item.timeMs === frame.timeMs) ? previous : [...previous, frame].sort((a, b) => a.timeMs - b.timeMs));
      setBitmapsReady(count => count + 1);
      setView(still.timeMs);
    } catch (failure) { setError((failure as Error).message || 'The frame could not be opened.'); }
  }
  // Opened from a grabbed frame: it joins the stills once any saved draft is back.
  const joined = useRef(false);
  useEffect(() => {
    const still = grabbed?.find(item => item.timeMs === openWith);
    if (!loaded || !still || joined.current) return;
    joined.current = true;
    void addGrabbed(still);
  }, [loaded]);

  // The drawing view.
  function redraw() {
    const element = canvas.current;
    const bitmap = active ? bitmaps.current.get(active.timeMs) : null;
    if (!element || !active || !bitmap) return;
    const context = element.getContext('2d')!;
    context.clearRect(0, 0, element.width, element.height);
    const place = holdingTop.current?.place;
    const still = overlaid && place ? withTop(overlaid, { ...topStill, ...place }) : active;
    drawPicture(context, still, bitmap, tops.current.get(active.timeMs));
    const shapes = overlaid && place ? carryShapes(context, active.history.shapes, overlaid, still as CompareStill) : active.history.shapes;
    const mark = drawing.current;
    const adjusted = adjusting.current?.index;
    drawStill(context, !mark ? shapes : adjusted === undefined ? [...shapes, mark] : shapes.map((shape, index) => index === adjusted ? mark : shape), still);
    const held = adjusted === undefined ? selected === null ? null : shapes[selected] : mark;
    // A path has a handle on every point, so they are small enough to see it between them.
    if (held) drawHandles(context, markHandles(context, held, active), (held.tool === 'path' ? 4 : 6) / screenScale());
    if (adjustingTop) drawHandles(context, topHandles(still as CompareStill, TOP_INSET / screenScale()), 6 / screenScale());
  }
  useEffect(redraw, [active, bitmapsReady, selected, placed, zoom, adjustingTop]);
  /** Screen pixels to one of the still's, zoom included. */
  function screenScale() { return stillInBox(canvas.current!.getBoundingClientRect(), canvas.current!).scaleX || 1; }
  // Another still, or the same one at a new size, starts unzoomed.
  useEffect(() => { setZoom(NO_ZOOM); pinch.current = null; pendingText.current = null; touches.current.clear(); }, [view, active?.width, active?.height]);
  function updateActive(change: (history: MarkupHistory) => MarkupHistory) {
    if (!active) return;
    setFrames(previous => previous.map(frame => frame.timeMs === active.timeMs ? { ...frame, history: change(frame.history) } : frame));
  }
  function addMark(shape: Shape) {
    if (!active) return;
    setSelection({ timeMs: active.timeMs, index: active.history.shapes.length });
    updateActive(history => commitShapes(history, [...history.shapes, shape]));
  }
  /** Stop what the pointer is doing. The points of an angle already placed stay. */
  function dropGesture() {
    adjusting.current = null;
    holdingTop.current = null;
    pressed.current = null;
    drawing.current = placedRef.current.length ? { tool: 'angle', colour, points: placedRef.current } : null;
  }
  function letGo() {
    setPlaced([]);
    dropGesture();
    setSelection(null);
  }
  function undo() {
    if (placedRef.current.length) { setPlaced(placedRef.current.slice(0, -1)); dropGesture(); return; }
    letGo();
    updateActive(undoShapes);
  }
  function redo() { letGo(); updateActive(redoShapes); }
  function deleteSelected() {
    if (selected === null) return;
    letGo();
    updateActive(history => commitShapes(history, history.shapes.filter((_shape, index) => index !== selected)));
  }
  /** The colour of the next mark, and with Select that of the one selected. */
  function pickColour(value: string) {
    setColour(value);
    if (tool === 'select' && selected !== null) changeMark(selected, { colour: value });
  }
  function changeMark(index: number, change: { colour: string } | { drift: boolean }) {
    // One in hand would come back as it was.
    settle();
    dropGesture();
    updateActive(history => commitShapes(history, history.shapes.map((shape, at) => at === index ? { ...shape, ...change } as Shape : shape)));
  }
  function inPicture(point: Point): Point {
    const { width, height } = canvas.current!;
    return { x: Math.min(width, Math.max(0, point.x)), y: Math.min(height, Math.max(0, point.y)) };
  }
  /** Take hold of the mark under the pointer, or of a handle of the selected one. False leaves the pointer to draw. */
  function takeHold(at: Point, touch: boolean) {
    if (!active) return false;
    const { shapes } = active.history;
    const context = canvas.current!.getContext('2d')!;
    const { reach, slack } = HOLD[touch ? 'touch' : 'mouse'];
    const scale = screenScale();
    const hold = (index: number, handle: Adjustment['handle']) => {
      adjusting.current = { index, mark: shapes[index], handle, from: at, reach: reach / scale, slack: slack / scale, moved: false };
      drawing.current = shapes[index];
    };
    if (selected !== null) {
      const handle = handleAt(context, shapes[selected], at, reach / scale, active);
      if (handle >= 0) { hold(selected, { index: handle, at: markHandles(context, shapes[selected], active)[handle] }); return true; }
    }
    if (tool !== 'select') return false;
    const index = markAt(context, shapes, at, reach / scale, active);
    setSelection(index === null ? null : { timeMs: active.timeMs, index });
    if (index !== null) hold(index, null);
    return true;
  }
  /** Bring the mark being drawn, placed or adjusted to the pointer. Shift keeps a line vertical, horizontal or at 45°. */
  function follow(at: Point, shift: boolean) {
    const shape = drawing.current;
    if (!shape || !active) return;
    lastPoint.current = at;
    const adjustment = adjusting.current;
    if (adjustment) {
      const { mark, handle, from, reach } = adjustment;
      if (!adjustment.moved && Math.hypot(at.x - from.x, at.y - from.y) < adjustment.slack) return;
      adjustment.moved = true;
      if (handle) {
        const to = { x: handle.at.x + at.x - from.x, y: handle.at.y + at.y - from.y };
        // A label can grow past the edge.
        drawing.current = reshapeMark(canvas.current!.getContext('2d')!, mark, handle.index, mark.tool === 'text' ? to : inPicture(to), active, shift);
      } else {
        // The mark is within reach of the pointer, so keeping the pointer that far inside the edges keeps some of the mark in the picture.
        const { width, height } = canvas.current!;
        const travel = (to: number, start: number, length: number) => Math.max(Math.min(reach, start), Math.min(Math.max(length - reach, start), to)) - start;
        drawing.current = moveMark(mark, travel(at.x, from.x, width), travel(at.y, from.y, height));
      }
    } else if (shape.tool === 'angle') shape.points = [...placedRef.current, inPicture(at)];
    else if (shape.tool === 'spotlight') shape.to = squareCorner(shape.from, at, active);
    else if ('to' in shape) shape.to = shift && (shape.tool === 'line' || shape.tool === 'arrow') ? snapLine(shape.from, at, active) : at;
    redraw();
  }
  const withTop = <Still extends CompareStill>(still: Still, top: TopStill): Still => ({ ...still, compare: { ...still.compare, panels: still.compare.panels.map((panel, index) => index ? { ...panel, top } : panel) } });
  /** A compare still in another layout, or with its top still elsewhere. Its marks, and those undo and redo bring back, stay on their own pictures. */
  function rearrange(before: Frame & CompareStill, after: Frame & CompareStill): Frame {
    const carry = (shapes: Shape[]) => carryShapes(scratch(), shapes, before, after);
    const { shapes, past, future } = before.history;
    return { ...after, history: { shapes: carry(shapes), past: past.map(carry), future: future.map(carry) } };
  }
  /** A new name shows only on the still itself, so the small picture stays as it is. */
  function changeOverlay(change: (frame: Frame & CompareStill) => Frame, renamed = false) {
    if (!overlaid) return;
    const { timeMs } = overlaid;
    const pictures = [bitmaps.current.get(timeMs)!, tops.current.get(timeMs)!] as const;
    setFrames(previous => previous.map(item => {
      if (item.timeMs !== timeMs || item.compare?.layout !== 'overlay') return item;
      const changed = change(item as Frame & CompareStill);
      return renamed ? changed : { ...changed, thumb: overlayThumb(pictures, changed.compare!.panels) };
    }));
  }
  const placeTop = (change: (top: TopStill) => TopStill) => changeOverlay(frame => rearrange(frame, withTop(frame, change(topOf(frame)))));
  const setPanel = (index: number, patch: OverlayPanel) => changeOverlay(frame => ({ ...frame, compare: { ...frame.compare!, panels: frame.compare!.panels.map((panel, at) => at === index ? { ...panel, ...patch } : panel) } }), !('tint' in patch));
  function toggleMovingTop() {
    settle();
    letGo();
    setMovingTop(moving => !moving);
  }
  const flipTop = () => { settle(); letGo(); placeTop(top => ({ ...top, flip: !top.flip })); };
  function takeTop(at: Point, touch: boolean) {
    if (!overlaid) return;
    const { reach, slack } = HOLD[touch ? 'touch' : 'mouse'];
    const scale = screenScale();
    const distances = topHandles(overlaid, TOP_INSET / scale).map(corner => Math.hypot(corner.x - at.x, corner.y - at.y));
    const nearest = distances.indexOf(Math.min(...distances));
    holdingTop.current = { corner: distances[nearest] <= reach / scale ? nearest : null, from: at, start: overlaid, place: { x: topStill.x, y: topStill.y, scale: topStill.scale }, slack: slack / scale, moved: false };
  }
  function dragTop(hold: TopHold, at: Point) {
    const x = at.x - hold.from.x, y = at.y - hold.from.y;
    if (!hold.moved && Math.hypot(x, y) < hold.slack) return;
    hold.moved = true;
    const { x: left, y: down, scale } = hold.corner === null ? moveTop(topOf(hold.start), x, y, hold.start) : resizeTop(hold.start, hold.corner, x, y);
    hold.place = { x: left, y: down, scale };
    redraw();
  }
  /** The pointer lifted on one of an angle's three points. A second click on the same spot adds none. */
  function placePoint(point: Point) {
    if (!active) return;
    const before = placedRef.current.at(-1);
    const points = before && Math.hypot(point.x - before.x, point.y - before.y) < anglePointGap(markSize(active)) ? placedRef.current : [...placedRef.current, point];
    setPlaced(points.length === 3 ? [] : points);
    dropGesture();
    if (points.length === 3) addMark({ tool: 'angle', colour, points });
  }
  function pointAt(event: React.PointerEvent<HTMLCanvasElement> | PointerEvent): Point {
    const element = canvas.current!;
    return stillPoint({ x: event.clientX, y: event.clientY }, element.getBoundingClientRect(), element);
  }
  /** A finger's place from the still's unzoomed corner, which is where pinch-zoom measures from. */
  function fromCorner(event: React.PointerEvent<HTMLCanvasElement>): Point {
    const corner = zoomBox.current!.parentElement!.getBoundingClientRect();
    return { x: event.clientX - corner.left, y: event.clientY - corner.top };
  }
  function pointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!active || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    if (event.pointerType === 'touch') {
      touches.current.set(event.pointerId, fromCorner(event));
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
      if (touches.current.size === 2) {
        // A second finger turns the touch into a pinch: the mark the first finger started is dropped.
        const [first, second] = [...touches.current.entries()];
        dropGesture();
        pendingText.current = null;
        pinch.current = { ids: [first[0], second[0]], from: [first[1], second[1]], zoom };
        redraw();
        return;
      }
      if (pinch.current || touches.current.size > 2) return;
    }
    // The picture is about to change under the pointer.
    if (composing.current === 'layout') return;
    // Another pointer has a mark in hand.
    if (pressed.current !== null && pressed.current !== event.pointerId) return;
    const at = pointAt(event);
    if (tool === 'text' && !adjustingTop) {
      // iOS opens the keyboard only for a focus made as the finger lifts, so a finger places the label then.
      if (event.pointerType !== 'mouse') { pendingText.current = { id: event.pointerId, at }; return; }
      commitText(); setTextEntry({ at, value: '' }); return;
    }
    // A synthetic or already-released pointer cannot be captured; drawing still follows it over the canvas.
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    pressed.current = event.pointerId;
    lastPoint.current = at;
    if (adjustingTop) { takeTop(at, event.pointerType === 'touch'); return; }
    if (!placedRef.current.length && takeHold(at, event.pointerType === 'touch')) { redraw(); return; }
    if (tool === 'select' || tool === 'text') return;
    drawing.current = tool === 'pen' ? { tool, colour, points: [at] } : tool === 'angle' ? { tool, colour, points: [...placedRef.current, inPicture(at)] } : { tool, colour, from: at, to: at };
    redraw();
  }
  function pointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === 'touch' && touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, fromCorner(event));
      const gesture = pinch.current;
      if (gesture) {
        const [a, b] = gesture.ids.map(id => touches.current.get(id));
        if (a && b && zoomBox.current) setZoom(pinchZoom(gesture.zoom, gesture.from, [a, b], { width: zoomBox.current.offsetWidth, height: zoomBox.current.offsetHeight }));
        return;
      }
    }
    // A mark follows only the pointer that holds it.
    if (pressed.current !== null && pressed.current !== event.pointerId) return;
    if (holdingTop.current) { dragTop(holdingTop.current, pointAt(event)); return; }
    const shape = drawing.current;
    if (!shape) return;
    if (shape.tool === 'pen' && !adjusting.current) {
      const events = 'getCoalescedEvents' in event.nativeEvent ? event.nativeEvent.getCoalescedEvents() : [];
      for (const item of events.length ? events : [event.nativeEvent]) shape.points.push(pointAt(item));
      redraw();
    } else follow(pointAt(event), event.shiftKey);
  }
  function pointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    // Not as it goes down: on a phone the picture takes the room this leaves, and would grow under the finger.
    setLayoutNote(null);
    if (event.pointerType === 'touch') {
      touches.current.delete(event.pointerId);
      // Fingers left over from a pinch draw nothing until they have all lifted.
      if (pinch.current) { if (!touches.current.size) pinch.current = null; return; }
    }
    const label = pendingText.current;
    if (label?.id === event.pointerId) {
      pendingText.current = null;
      if (event.type !== 'pointerup') return;
      commitText();
      // Rendered now, so the label's autofocus happens inside this lift.
      flushSync(() => setTextEntry({ at: label.at, value: '' }));
      return;
    }
    if (pressed.current !== event.pointerId) return;
    const shape = drawing.current;
    const adjustment = adjusting.current;
    const top = holdingTop.current;
    const kept = event.type === 'pointerup' && keepAdjusted();
    dropGesture();
    if (kept) return;
    if (top) { if (top.moved && event.type === 'pointerup') placeTop(now => ({ ...now, ...top.place })); else redraw(); return; }
    if (!shape || !active) return;
    if (event.type === 'pointerup') {
      if (adjustment) {
        // A click on a point of the last angle starts another from the same joint.
        if (!adjustment.moved && adjustment.handle && tool === 'angle') { placePoint(adjustment.handle.at); return; }
      } else if (shape.tool === 'angle') { placePoint(shape.points.at(-1)!); return; }
      else if (isMark(shape, markSize(active))) { addMark(shape); return; }
    }
    redraw();
  }
  /** Leaves the mark being adjusted where it is now. False when it is where it was. */
  function keepAdjusted() {
    const shape = drawing.current;
    const adjustment = adjusting.current;
    if (!shape || !active || !adjustment?.moved || !(adjustment.handle ? isAdjusted : isMoved)(adjustment.mark, shape, active)) return false;
    updateActive(history => commitShapes(history, history.shapes.map((item, index) => index === adjustment.index ? placedByHand(scratch(), shape, active) : item)));
    return true;
  }
  function commitText() {
    const entry = textRef.current;
    if (!entry) return;
    const text = entry.value.trim();
    setTextEntry(null);
    if (text) addMark({ tool: 'text', colour, at: entry.at, text });
  }
  /** Keeps what the coach can see but has not finished: a label still being typed, and a mark or a top still not yet let go of. */
  function settle() {
    commitText();
    if (keepAdjusted()) dropGesture();
    const held = holdingTop.current;
    if (held?.moved) placeTop(top => ({ ...top, ...held.place }));
    holdingTop.current = null;
  }
  // For work that outlives a render: each goes on the still it was started on.
  const settleOpen = useRef(settle);
  settleOpen.current = settle;
  function removeFrame(timeMs: number) {
    bitmaps.current.get(timeMs)?.close();
    bitmaps.current.delete(timeMs);
    tops.current.get(timeMs)?.close();
    tops.current.delete(timeMs);
    setFrames(previous => previous.filter(frame => { if (frame.timeMs === timeMs) URL.revokeObjectURL(frame.thumb); return frame.timeMs !== timeMs; }));
    setTextEntry(null);
    setComparing(false);
    setMovingTop(false);
    setLayoutNote(null);
    letGo();
    setView('video');
  }

  /** Show what this still can be compared with; the library is asked once, when first wanted. */
  function openCompare() {
    commitText();
    setComparing(open => {
      if (open) setPosingStill(null);
      return !open;
    });
    if (!loadLibraryStills || library.state === 'loading' || library.state === 'ready') return;
    setLibrary({ state: 'loading', stills: [] });
    loadLibraryStills().then(stills => setLibrary({ state: 'ready', stills }), () => setLibrary({ state: 'failed', stills: [] }));
  }

  async function captureAnatomyCompare() {
    if (!posingStill || !anatomyPlayerRef.current || posingCapturing) return;
    setPosingCapturing(true);
    setError('');
    try {
      const snapshot = await anatomyPlayerRef.current.captureSnapshot({
        mimeType: 'image/png',
        width: 960,
        height: 720,
        backgroundColor: '#f5f6f8',
      });
      const captured = posingStill;
      setPosingStill(null);
      await compareWith({ still: { ...captured, load: async () => snapshot } });
    } catch (failure) {
      setError((failure as Error).message || 'Could not capture 3D pose.');
    } finally {
      setPosingCapturing(false);
    }
  }
  /** Whether the draft was replaced from elsewhere, or this closed, since the coach's click. What was being made then is not for what is here now. */
  const outdated = () => finished.current || draft.view().version !== version;
  /**
   * Put the still on screen and a second picture together as one compare
   * still (issue #293). A second grabbed still joins it, so the reply carries
   * the pair once; each keeps its marks. Grabbed frames go in time order, a
   * library still last.
   */
  async function compareWith(other: { frame: Frame } | { still: LibraryStill }, first = active) {
    if (!first || first.compare || !loaded || sending || composing.current) return;
    composing.current = 'compare';
    settle();
    letGo();
    setError('');
    try {
      const otherFrame = 'frame' in other ? other.frame : null;
      const own = [first, ...(otherFrame ? [otherFrame] : [])].sort((a, b) => a.timeMs - b.timeMs);
      const panels: Panel[] = own.map(frame => ({ timeMs: frame.timeMs, label: frameLabel(frame), width: frame.width, height: frame.height, image: frame.image }));
      if ('still' in other) {
        let image = await other.still.load();
        const bitmap = await createImageBitmap(image);
        // An animated demo becomes its first frame, kept as a PNG like a grabbed frame.
        if (image.type !== 'image/jpeg' && image.type !== 'image/png') {
          const copy = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
          copy.getContext('2d')!.drawImage(bitmap, 0, 0);
          image = await canvasBlob(copy, 'image/png');
        }
        panels.push({ timeMs: null, label: `${other.still.name} demo`, width: bitmap.width, height: bitmap.height, image });
        bitmap.close();
      }
      const layout = defaultCompareLayout(panels);
      const { geometry, image, thumb, bitmap } = await composeCompare(panels, layout);
      const now = (frame: Frame) => framesRef.current.find(item => item.timeMs === frame.timeMs && !item.compare);
      if (outdated() || !own.every(now)) { bitmap.close(); URL.revokeObjectURL(thumb); return; }
      // The marks as they are now: a demo can take a while to load, and Coach may have kept drawing.
      flushSync(() => settleOpen.current());
      letGo();
      const shapes = own.flatMap((frame, index) => placeShapes(now(frame)!.history.shapes, geometry.placements[index]).map(shape => ({ ...shape, panel: index as 0 | 1 })));
      const compare: Frame = { timeMs: own[0].timeMs, width: geometry.width, height: geometry.height, image, thumb, history: emptyHistory(shapes), compare: { layout, panels } };
      for (const frame of own) { bitmaps.current.get(frame.timeMs)?.close(); bitmaps.current.delete(frame.timeMs); }
      bitmaps.current.set(compare.timeMs, bitmap);
      const joined = new Set(own.map(frame => frame.timeMs));
      setFrames(previous => [...previous.filter(frame => { if (joined.has(frame.timeMs)) URL.revokeObjectURL(frame.thumb); return !joined.has(frame.timeMs); }), compare].sort((a, b) => a.timeMs - b.timeMs));
      setComparing(false);
      setPosingStill(null);
      setMovingTop(false);
      setView(compare.timeMs);
      setBitmapsReady(count => count + 1);
    } catch (failure) { setError((failure as Error).message || 'The compare still could not be made.'); }
    finally { composing.current = false; }
  }
  /** Side by side, stacked or an overlay; the marks move with their panels. */
  async function changeLayout(layout: CompareLayout) {
    const frame = active;
    if (!frame?.compare || frame.compare.layout === layout || !loaded || sending || composing.current) return;
    composing.current = 'layout';
    settle();
    letGo();
    setLayoutNote(null);
    try {
      const wasOverlay = frame.compare.layout === 'overlay';
      const prepared = (panels: Panel[]) => layout === 'overlay' ? overlayPanels(panels) : panels;
      const { geometry: { width, height }, image, thumb, bitmap, top } = await composeCompare(prepared(frame.compare.panels), layout);
      const now = () => framesRef.current.find(item => item.timeMs === frame.timeMs && item.compare);
      if (outdated() || !now()) {
        bitmap.close(); top?.close(); URL.revokeObjectURL(thumb);
        return;
      }
      // A label being typed and a mark in hand are still where the old layout had them.
      flushSync(() => settleOpen.current());
      letGo();
      setMovingTop(false);
      bitmaps.current.get(frame.timeMs)?.close();
      bitmaps.current.set(frame.timeMs, bitmap);
      tops.current.get(frame.timeMs)?.close();
      if (top) tops.current.set(frame.timeMs, top); else tops.current.delete(frame.timeMs);
      setFrames(previous => previous.map(item => {
        if (item.timeMs !== frame.timeMs || !item.compare) return item;
        URL.revokeObjectURL(item.thumb);
        return rearrange(item as Frame & CompareStill, { ...item, width, height, image, thumb, compare: { layout, panels: prepared(item.compare.panels) } });
      }));
      if (now()!.history.shapes.length && (wasOverlay || layout === 'overlay')) setLayoutNote({ timeMs: frame.timeMs, text: layout === 'overlay'
        ? 'Each mark stays on its own still. Marks you draw now go on the bottom one.'
        : 'Each mark is back on its own still. Marks drawn on the overlay are on the first one.' });
      setBitmapsReady(count => count + 1);
    } catch (failure) { setError((failure as Error).message || 'The layout could not change.'); }
    finally { composing.current = false; }
  }

  /** The voice-over last tried, and the identity it went under. */
  const tried = useRef<{ take: VoiceOverTake; messageId: string } | null>(null);
  /** Sends from the saved draft, `first` naming the identity of an earlier try. `deliver` resolves once the reply is stored and the draft deleted, or with `rest` when stills stay behind in it. */
  async function sendDraft(deliver: (sent: DraftSend) => Promise<'rest' | void>, fallback: string, first?: string) {
    setSending(true); setError('');
    try {
      let sent = await draft.beginSend();
      if (first) sent = await draft.sendAs(sent, first);
      let left: 'rest' | void;
      try { left = await deliver(sent); } catch (failure) { await draft.failSend(sent, failure); throw failure; }
      finished.current = true;
      if (left) await draft.finishPart(sent); else { draft.finishSend(sent); grabbedForDraft.delete(draft.key); }
      close(true);
    } catch (failure) {
      if ([409, 410].includes((failure as { status?: number }).status ?? 0)) tried.current = null;
      setError((failure as Error).message || fallback);
    } finally { setSending(false); }
  }
  async function send() {
    if (!frames.length || sending || composing.current) return;
    if (traceRef.current?.length) { show('video'); setError('The path you are tracing is not on a still yet. Put it on one or stop tracing, then send.'); return; }
    // The draft is saved with what is still in hand before it is sent.
    flushSync(settle);
    dropGesture();
    await sendDraft(async sent => {
      const stills = await Promise.all(framesRef.current.map(async frame => ({ file: await flatten(frame, bitmaps.current.get(frame.timeMs)!, tops.current.get(frame.timeMs)), width: frame.width, height: frame.height, sourceTimeMs: frame.timeMs })));
      await onSend(stills, sent.content.body.trim(), sent.content.notify ?? notifyByDefault, sent);
      // The reply is stored either way. Any left behind show on the message, to dismiss there.
      if (suggestions.length) void onDismissSuggestions?.(suggestions.map(({ id }) => id)).catch(() => undefined);
    }, 'The stills could not be sent. Try again.');
  }
  async function discard() {
    if (!window.confirm(voiceOver?.take ? 'Discard this mark-up? The voice-over, stills and drawings will be lost.' : 'Discard this mark-up? The stills and drawings will be lost.')) return;
    setSending(true); setError('');
    const failure = await draft.discard();
    setSending(false);
    if (failure) setError(failure); else { grabbedForDraft.delete(draft.key); close(true); }
  }

  function startVoiceOver() {
    commitText();
    letGo();
    setView('video');
    setError('');
    setVoiceOver({ phase: 'setup', take: null });
  }
  function leaveVoiceOver() {
    if (voiceOver?.take && !window.confirm('Leave the voice-over? This recording will be lost.')) return;
    setVoiceOver(null);
  }
  /** Send the voice-over as a reply video with the reply text. Stills still waiting keep their draft, without the text that went. */
  async function sendVoiceOver() {
    const take = voiceOver?.take;
    if (!take || sending || !onSendVoiceOver) return;
    // A take keeps the identity it was first tried with, until Coach OS refuses it.
    const first = tried.current?.take === take ? tried.current.messageId : undefined;
    await sendDraft(async sent => {
      tried.current = { take, messageId: sent.messageId };
      await onSendVoiceOver(take, sent.content.body.trim(), sent.content.notify ?? notifyByDefault, sent, frames.length > 0);
      if (frames.length) return 'rest';
    }, 'The voice-over could not be sent. Try again.', first);
  }

  function show(next: 'video' | number) {
    settle();
    setComparing(false);
    // A stroke still being drawn belongs to the still it was started on.
    if (next !== view) { letGo(); setMovingTop(false); setLayoutNote(null); }
    // Out of sight, the video waits where it was left.
    if (next !== 'video') pause();
    setView(next);
  }
  function chooseTool(next: MarkupTool) {
    commitText();
    setPlaced([]);
    if (drawing.current?.tool === 'angle' || holdingTop.current) dropGesture();
    setMovingTop(false);
    setTool(next);
  }

  /** What a shortcut does here, or null when it has nothing to act on and the key is left alone. */
  function hotkeyAction(event: KeyboardEvent): { run: () => void; repeats?: boolean } | null {
    const hotkey = markupHotkey(event.key, event.shiftKey, event.metaKey || event.ctrlKey || event.altKey);
    if (!hotkey) return null;
    if (hotkey.kind === 'help') return { run: () => setHelpOpen(true) };
    if (trace && !active) {
      if (hotkey.kind === 'delete') return trace.length ? { run: undoTrace } : null;
      if (hotkey.kind === 'grab' || hotkey.kind === 'trace') return null;
    }
    // A recorded voice-over is being previewed: the client's video is out of sight.
    if (voiceOver?.take) return null;
    if (!voiceOver) {
      if (hotkey.kind === 'video') return { run: () => show('video') };
      const still = hotkey.kind === 'still' ? nextStill(frames.map(item => item.timeMs), view, hotkey.direction) : null;
      if (still !== null) return { run: () => show(still) };
    }
    if (active) {
      if (hotkey.kind === 'moveTop') return overlaid && { run: toggleMovingTop };
      if (hotkey.kind === 'flipTop') return overlaid && { run: flipTop };
      if (hotkey.kind === 'delete') return selected === null ? null : { run: deleteSelected };
      const item = hotkey.kind === 'tool' ? MARKUP_TOOLS[hotkey.index] : null;
      return item ? { run: () => chooseTool(item.tool) } : null;
    }
    if (!source.url || measuring) return null;
    switch (hotkey.kind) {
      case 'play': return { run: togglePlay };
      case 'step': return { run: () => step(hotkey.direction), repeats: true };
      case 'jump': return { run: () => jump(hotkey.seconds), repeats: true };
      case 'rate': return { run: () => changeRate(nextRate(rate, hotkey.direction)) };
      case 'loopSet': return { run: () => markLoop(hotkey.edge) };
      case 'loopGo': return { run: () => goToLoop(hotkey.edge) };
      case 'loop': return { run: () => setLoop(previous => ({ ...previous, on: !previous.on })) };
      case 'grab': return voiceOver ? null : { run: () => void grab() };
      case 'trace': return voiceOver || !loaded || !duration || sending ? null : { run: startTrace };
      default: return null;
    }
  }
  function keyDown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Tab') tabbed.current = true;
    if (helpOpen) {
      if (markupHotkey(event.key, event.shiftKey, event.metaKey || event.ctrlKey || event.altKey)?.kind !== 'help') return;
      event.preventDefault();
      if (!event.repeat) setHelpOpen(false);
      return;
    }
    if (event.key === 'Shift' && lastPoint.current) follow(lastPoint.current, true);
    const { target } = event;
    if (typing(target)) return;
    // Esc lets go of a mark before it closes the mark-up.
    if (event.key === 'Escape' && active && (drawing.current || placed.length || selected !== null || adjustingTop)) { event.preventDefault(); letGo(); setMovingTop(false); return; }
    if (event.key === 'Escape' && trace && !active) { event.preventDefault(); stopTrace(); return; }
    const mod = event.metaKey || event.ctrlKey;
    if (trace && !active && mod && !event.shiftKey && event.key.toLowerCase() === 'z') { event.preventDefault(); undoTrace(); return; }
    if (active && !voiceOver?.take) {
      if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); return; }
      if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); return; }
    }
    // Space ticks a checkbox, and arrows move a slider other than the scrub bar, such as a 3D demo's.
    if (target instanceof HTMLInputElement && (target.type === 'checkbox' ? event.key === ' ' : target !== scrub.current && event.key.startsWith('Arrow'))) return;
    // Space presses a button reached with Tab. Otherwise it plays, and its key-up must not click a button left focused by the mouse.
    if (event.key === ' ' && target instanceof HTMLButtonElement && tabbed.current) return;
    const action = hotkeyAction(event);
    if (!action) return;
    event.preventDefault();
    if (event.repeat && !action.repeats) return;
    if (event.key === ' ' && target instanceof HTMLButtonElement) target.blur();
    action.run();
  }
  // On the window, not the dialog: a button that disables itself (Redo at the end of history) drops focus to the body.
  function keyUp(event: KeyboardEvent) {
    if (event.key === 'Shift' && lastPoint.current) follow(lastPoint.current, false);
  }
  const keyHandler = useRef({ keyDown, keyUp });
  keyHandler.current = { keyDown, keyUp };
  useEffect(() => {
    const down = (event: KeyboardEvent) => keyHandler.current.keyDown(event);
    const up = (event: KeyboardEvent) => keyHandler.current.keyUp(event);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  }, []);

  function frameLabel(frame: Frame) {
    return frame.compare ? `Compare: ${frame.compare.panels.map(panel => panel.label).join(' and ')}` : `Still at ${frameTimeLabel(frame.timeMs / 1000)}`;
  }
  // The scrub bar: the loop, and every frame of the video held in a still.
  const looped = loopRange(loop, duration);
  const movement = marksLoop(marks, duration);
  const share = (seconds: number) => duration ? Math.min(100, seconds / duration * 100) : 0;
  const stillTimes = frames.flatMap(item => item.compare ? item.compare.panels.flatMap(panel => panel.timeMs ?? []) : item.timeMs);
  // Where the still sits in its box, unzoomed: a label is placed inside the zoomed box, so it zooms with it.
  // Zoomed, the box on screen is scaled, so its layout size is read instead.
  const element = canvas.current;
  const shown = element && active ? (zoomBox.current?.style.transform ? { width: element.offsetWidth, height: element.offsetHeight } : element.getBoundingClientRect()) : null;
  const fit = active && shown ? stillInBox({ left: 0, top: 0, width: shown.width, height: shown.height }, active) : null;
  const scale = fit?.scaleX ?? 1;
  const angles = active ? stillAngles(active.history.shapes, active) : [];
  const difference = angleDifference(angles);
  const caution = active?.compare && angles.every(list => list.length) ? compareCaution(active.compare.panels, Boolean(grabbed), Boolean(overlaid)) : null;
  // Moving the top still can take its marks out of the picture. They are kept, and the coach is told.
  const unseen = overlaid ? overlaid.history.shapes.filter(shape => !isSeen(scratch(), shape, overlaid)).length : 0;
  // The path being traced, and the stills it can go on: each of the client's frames, whether a still or half of a compare still.
  const traced = trace && tracePoints(trace, frame);
  const pathChoices = trace ? frames.flatMap((item): PathChoice | PathChoice[] => item.compare
    ? item.compare.panels.flatMap(panel => panel.timeMs === null ? [] : { timeMs: panel.timeMs, label: `Compare still, ${frameTimeLabel(panel.timeMs / 1000)}`, thumb: item.thumb })
    : { timeMs: item.timeMs, label: frameLabel(item), thumb: item.thumb }) : [];
  const shownFrame = frameAt(time, frame), { index: finalFrame } = lastFrame(frame, duration);
  const atLast = Boolean(traced?.some(point => frameAt(point.timeMs / 1000, frame) >= finalFrame)) && shownFrame >= finalFrame;
  // The path the vertical line is for: the selected one, or the only one.
  const paths = active?.history.shapes.flatMap((shape, index) => shape.tool === 'path' ? [{ index, drift: Boolean(shape.drift) }] : []) ?? [];
  const steered = paths.find(({ index }) => index === selected) ?? (paths.length === 1 ? paths[0] : null);
  const shownColour = tool === 'select' && selected !== null ? picked!.colour : colour;
  return <dialog
    ref={dialog}
    className="comm-markup"
    onPointerDownCapture={() => { tabbed.current = false; }}
    aria-label={`Mark up ${clientName}'s video`}
    // React passes on the shortcut list's own cancel, which is not for this dialog.
    onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); if (textEntry) setTextEntry(null); else close(); }}
  >
    <header className="comm-markup-header">
      <h2>Mark up · {title}</h2>
      <span className="comm-markup-group">
        <button type="button" className="comm-markup-help" aria-label="Keyboard shortcuts" aria-keyshortcuts="?" aria-haspopup="dialog" title="Keyboard shortcuts (?)" onClick={() => setHelpOpen(true)}><kbd>?</kbd><span className="comm-markup-word"> Shortcuts</span></button>
        <button type="button" onClick={() => close()}>Close</button>
      </span>
    </header>
    {helpOpen && <ShortcutList video={Boolean(loadSource)} onClose={() => setHelpOpen(false)} />}
    <div className="comm-markup-body">
      <div className="comm-markup-stage">
        <div className={`comm-markup-player${voiceOver ? ' comm-markup-voiceover' : trace ? ' comm-markup-tracing' : ''}`} hidden={view !== 'video'}>
          {source.state === 'loading' && <p role="status">Preparing the video…{source.progress === null ? '' : ` ${source.progress}%`}</p>}
          {source.state === 'failed' && <p role="alert">{source.error || 'The video could not load.'}</p>}
          {source.url && <video
            ref={video}
            src={source.url}
            playsInline
            muted
            preload="auto"
            aria-label="Client video"
            onLoadedMetadata={event => {
              const element = event.currentTarget;
              setDuration(element.duration);
              element.playbackRate = rate;
              const from = playbackStart(marks, element.duration) / 1000;
              if (from) seekTo(from);
            }}
            onTimeUpdate={() => setTime(position())}
            onPlay={() => { running.current = true; setPlaying(true); }}
            onPause={event => { if (!event.currentTarget.ended) running.current = false; setPlaying(false); }}
            onSeeking={() => { setSeeking(true); samples.current = []; onScreen.current = null; }}
            onSeeked={event => seeked(event.currentTarget)}
            onEnded={() => { if (loop.on && running.current && !measuring) { toLoopStart(); play(true); } else running.current = false; }}
            onClick={togglePlay}
          />}
          {voiceOver && <VoiceOverRecorder video={video.current} disabled={sending} keysOff={helpOpen} playedOn={playedOn} onChange={setVoiceOver} onExit={leaveVoiceOver} />}
          {traced && <PathTracer video={video.current} points={traced} undoable={trace!.length > 0} atLast={atLast} colour={colour} stride={stride} busy={seeking || measuring} locked={!loaded || sending} choices={pathChoices} onPoint={tracePoint} onUndo={undoTrace} onStride={setStride} onPlace={timeMs => void placeTrace(timeMs)} onStop={stopTrace} />}
          {source.url && !voiceOver?.take && <div className="comm-markup-controls" inert={measuring}>
            <div className="comm-markup-scrub">
              <div className="comm-markup-track" aria-hidden="true">
                {(loop.on || loop.start !== null || loop.end !== null) && <span className="comm-markup-loop" data-on={loop.on || undefined} style={{ left: `${share(looped.start)}%`, right: `${100 - share(looped.end)}%` }} />}
                {movement.start !== null && <span className="comm-markup-mark" data-edge="start" style={{ left: `${share(movement.start)}%` }} />}
                {movement.end !== null && <span className="comm-markup-mark" data-edge="end" style={{ left: `${share(movement.end)}%` }} />}
                {stillTimes.map(timeMs => <span key={timeMs} className="comm-markup-tick" style={{ left: `${share(timeMs / 1000)}%` }} />)}
              </div>
              <input ref={scrub} type="range" aria-label="Scrub" aria-valuetext={frameTimeLabel(time)} min={0} max={duration || 0} step="any" value={Math.min(time, duration || 0)} onPointerDown={holdWhileScrubbing} onChange={event => seekTo(Number(event.target.value))} />
            </div>
            <output aria-label="Current time">{frameTimeLabel(time)} / {frameTimeLabel(duration)}</output>
            <span className="comm-markup-group" role="group" aria-label="Move">
              <button type="button" aria-label="Back 2 seconds" aria-keyshortcuts="J" title="Back 2 seconds (J)" onClick={() => jump(-2)}>−2s</button>
              <button type="button" aria-label="Back half a second" aria-keyshortcuts="Shift+ArrowLeft" title="Back half a second (⇧←)" onClick={() => jump(-0.5)}>−½s</button>
              <button type="button" aria-label="Previous frame" aria-keyshortcuts="ArrowLeft" title="Previous frame (←)" onClick={() => step(-1)}>←<span className="comm-markup-word"> Frame</span></button>
              <button type="button" className="comm-markup-play" aria-keyshortcuts="Space K" title={`${playing ? 'Pause' : 'Play'} (Space or K)`} onClick={togglePlay}>{playing ? 'Pause' : 'Play'}</button>
              <button type="button" aria-label="Next frame" aria-keyshortcuts="ArrowRight" title="Next frame (→)" onClick={() => step(1)}><span className="comm-markup-word">Frame </span>→</button>
              <button type="button" aria-label="Forward half a second" aria-keyshortcuts="Shift+ArrowRight" title="Forward half a second (⇧→)" onClick={() => jump(0.5)}>+½s</button>
              <button type="button" aria-label="Forward 2 seconds" aria-keyshortcuts="L" title="Forward 2 seconds (L)" onClick={() => jump(2)}>+2s</button>
            </span>
            {!trace && <><span className="comm-markup-group" role="group" aria-label="Playback speed" title="Slower or faster ([ or ])">{MARKUP_RATES.map(value => <button key={value} type="button" aria-pressed={rate === value} onClick={() => changeRate(value)}>{value}×</button>)}</span>
            <span className="comm-markup-group" role="group" aria-label="Loop">
              <button type="button" aria-label="Go to loop start" aria-keyshortcuts="Shift+I" title="Go to loop start (⇧I)" onClick={() => goToLoop('start')}>⇤</button>
              <button type="button" aria-label="Set loop start" aria-keyshortcuts="I" title="Set loop start (I)" onClick={() => markLoop('start')}>Set start</button>
              <button type="button" aria-pressed={loop.on} aria-keyshortcuts="P" title="Loop on or off (P)" onClick={() => setLoop(previous => ({ ...previous, on: !previous.on }))}>Loop</button>
              <button type="button" aria-label="Set loop end" aria-keyshortcuts="O" title="Set loop end (O)" onClick={() => markLoop('end')}>Set end</button>
              <button type="button" aria-label="Go to loop end" aria-keyshortcuts="Shift+O" title="Go to loop end (⇧O)" onClick={() => goToLoop('end')}>⇥</button>
            </span></>}
            {onMark && !voiceOver && !trace && <span className="comm-markup-group comm-markup-movement" role="group" aria-label="Movement">
              <span className="comm-muted">Movement{marks?.startMs != null && ` ${markTime(marks.startMs)}${marks.endMs === null ? '' : ` to ${markTime(marks.endMs)}`}`}</span>
              <button type="button" disabled={!duration || markSaving || seeking} onClick={() => void markMovement('startMs')}>Set start here</button>
              <button type="button" disabled={!duration || markSaving || seeking || marks?.startMs == null} onClick={() => void markMovement('endMs')}>Set end here</button>
            </span>}
            {!voiceOver && !trace && <button type="button" className="comm-primary comm-markup-grab" aria-keyshortcuts="G" title="Grab frame (G)" disabled={!loaded || seeking || source.state !== 'ready'} onClick={() => void grab()}>Grab frame</button>}
            {!voiceOver && !trace && <button type="button" className="comm-markup-trace" aria-keyshortcuts="T" title="Follow one point through the video (T)" disabled={!loaded || source.state !== 'ready' || !duration || sending} onClick={startTrace}>Trace path</button>}
            {!voiceOver && !trace && <button type="button" className="comm-markup-record" disabled={source.state !== 'ready' || !duration} onClick={startVoiceOver}>Record voice-over</button>}
          </div>}
          {grabbed && <div className="comm-markup-grabbed" role="group" aria-label="Grabbed frames">
            {grabbed.length === 0 && <p className="comm-muted">No frames grabbed yet.</p>}
            {grabbed.map(still => {
              const added = frames.some(frame => frame.timeMs === still.timeMs || frame.compare?.panels.some(panel => panel.timeMs === still.timeMs));
              return <button key={still.timeMs} type="button" aria-pressed={added} onClick={() => void addGrabbed(still)}>
                <img src={still.thumb} alt="" /><span>{frameTimeLabel(still.timeMs / 1000)}{added ? ' · added' : ''}</span>
              </button>;
            })}
            <p className="comm-muted">Pick a grabbed frame to mark it up. Up to {MARKUP_MAX_FRAMES} stills.</p>
          </div>}
          {source.url && !voiceOver && !trace && <p className="comm-muted comm-markup-keys">← / → one frame{frameSeconds ? ` (${Math.round(1 / frameSeconds)} fps)` : ''} · Space plays or pauses · ? shows every shortcut · Up to {MARKUP_MAX_FRAMES} stills</p>}
        </div>
        {active && <div className={`comm-markup-editor${adjustingTop ? ' comm-markup-adjusting' : ''}`}>
          <div className="comm-markup-tools">
            <span className="comm-markup-group" role="group" aria-label="Drawing tool">{MARKUP_TOOLS.map((item, index) => <button key={item.tool} type="button" aria-pressed={tool === item.tool} aria-keyshortcuts={String(index + 1)} title={`${item.label} (${index + 1})`} onClick={() => chooseTool(item.tool)}>{item.label}</button>)}</span>
            <span className="comm-markup-group" role="group" aria-label="Colour">{MARKUP_COLOURS.map(item => <button key={item.value} type="button" className="comm-markup-colour" aria-pressed={shownColour === item.value} aria-label={item.name} title={item.name} onClick={() => pickColour(item.value)}><span style={{ background: item.value }} /></button>)}</span>
            <span className="comm-markup-group">
              <button type="button" disabled={!active.history.past.length && !placed.length} onClick={undo} title="Undo (⌘Z)">Undo</button>
              <button type="button" disabled={!active.history.future.length} onClick={redo} title="Redo (⇧⌘Z)">Redo</button>
              <button type="button" aria-keyshortcuts="Delete Backspace" disabled={selected === null} onClick={deleteSelected} title="Delete the selected mark (⌫)">Delete</button>
              <button type="button" disabled={!active.history.shapes.length} onClick={() => { letGo(); updateActive(history => commitShapes(history, [])); }}>Clear</button>
            </span>
            {paths.length > 0 && <span className="comm-markup-group"><button type="button" aria-pressed={Boolean(steered?.drift)} disabled={!steered} title={steered ? 'A vertical line through the start of the path, to show drift' : 'Select a path first'} onClick={() => changeMark(steered!.index, { drift: !steered!.drift })}>Vertical line</button></span>}
            {active.compare
              ? <span className="comm-markup-group" role="group" aria-label="Layout">{COMPARE_LAYOUTS.map(item => <button key={item.layout} type="button" aria-pressed={active.compare!.layout === item.layout} onClick={() => void changeLayout(item.layout)}>{item.label}</button>)}</span>
              : <span className="comm-markup-group"><button type="button" aria-expanded={comparing} onClick={openCompare}>Compare with…</button></span>}
          </div>
          {comparing && !active.compare && <div className="comm-markup-compare" role="group" aria-label="Compare with">
            {frames.filter(frame => !frame.compare && frame.timeMs !== active.timeMs).map(frame => <button key={frame.timeMs} type="button" onClick={() => void compareWith({ frame })}>
              <img src={frame.thumb} alt="" /><span>{frameLabel(frame)}</span>
            </button>)}
            {library.stills.map(still => (
              <button
                key={still.id}
                type="button"
                onClick={() => {
                  if (still.anatomyDemo && !still.thumb) {
                    setPosingStill({ ...still, anatomyDemo: still.anatomyDemo });
                    return;
                  }
                  void compareWith({ still });
                }}
              >
                {still.thumb && <img src={still.thumb} alt="" />}<span>{still.anatomyDemo && !still.thumb ? still.name : `${still.name} demo`}</span>
              </button>
            ))}
            {posingStill && (
              <div className="mt-2 w-full rounded-lg border border-slate-300 bg-white p-3">
                <p className="mb-2 text-xs font-semibold text-slate-700">Pose 3D anatomy ({posingStill.name}), then capture</p>
                <AnatomyRigPlayer ref={anatomyPlayerRef} anatomyDemo={posingStill.anatomyDemo} compact title={posingStill.name} />
                <div className="mt-2 flex gap-2">
                  <button type="button" disabled={posingCapturing} onClick={() => void captureAnatomyCompare()}>
                    {posingCapturing ? 'Capturing…' : 'Use 3D snapshot'}
                  </button>
                  <button type="button" disabled={posingCapturing} onClick={() => setPosingStill(null)}>Cancel</button>
                </div>
              </div>
            )}
            {library.state === 'loading' && <p role="status" className="comm-muted">Finding library stills…</p>}
            {library.state === 'failed' && <p className="comm-muted">The library stills could not load.</p>}
            <p className="comm-muted">Grab another frame{loadLibraryStills ? ', or pick a library demo still,' : ''} to put beside this one.</p>
          </div>}
          {overlaid && <div className="comm-markup-overlay" role="group" aria-label="Overlay">
            <label>Opacity <input type="range" aria-label="Opacity of the top still" min={0} max={100} value={Math.round(topStill.opacity * 100)} onChange={event => { const opacity = Number(event.target.value) / 100; changeOverlay(frame => withTop(frame, { ...topOf(frame), opacity })); }} /></label>
            <span className="comm-markup-group">
              <button type="button" aria-pressed={adjustingTop} aria-keyshortcuts="M" title="Move or resize the top still (M)" onClick={toggleMovingTop}>Adjust</button>
              <button type="button" aria-pressed={topStill.flip} aria-keyshortcuts="F" title="Flip the top still (F)" onClick={flipTop}>Flip</button>
              <button type="button" title="Put the top still back where it was" disabled={!topStill.x && !topStill.y && topStill.scale === 1 && !topStill.flip} onClick={() => { settle(); letGo(); placeTop(({ opacity }) => ({ ...TOP_STILL, opacity })); }}>Reset</button>
            </span>
            {overlaid.compare.panels.map((panel, index) => {
              const which = index ? 'top' : 'bottom';
              return <span key={which} className="comm-markup-group comm-markup-name">
                <button type="button" className="comm-markup-colour" aria-pressed={Boolean(panel.tint)} aria-label={`Tint the ${which} still`} title={`Tint the ${which} still`} onClick={() => setPanel(index, { tint: !panel.tint })}><span style={{ background: OVERLAY_TINTS[index] }} /></button>
                <input type="text" aria-label={`Name of the ${which} still`} placeholder="No name" maxLength={OVERLAY_TAG_LENGTH} value={panel.tag ?? ''} onChange={event => setPanel(index, { tag: event.target.value })} />
              </span>;
            })}
          </div>}
          <div className={`comm-markup-canvas${zoom.scale > 1 ? ' comm-markup-zoomed' : ''}`}>
            <div ref={zoomBox} className="comm-markup-zoom" style={zoom.scale > 1 ? { transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` } : undefined}>
              <canvas
                ref={canvas}
                width={active.width}
                height={active.height}
                aria-label={`${frameLabel(active)}. Draw on it.`}
                style={adjustingTop ? { cursor: 'move' } : tool === 'select' ? { cursor: 'default' } : undefined}
                onPointerDown={pointerDown}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerUp}
                // Keeps focus in a label just placed; the canvas itself takes no focus.
                onMouseDown={event => event.preventDefault()}
              />
              {textEntry && <input
                ref={textInput}
                key={`${textEntry.at.x},${textEntry.at.y}`}
                autoFocus
                className="comm-markup-text"
                aria-label="Label text"
                value={textEntry.value}
                // The phone layout raises the smallest size to 16px, below which iOS zooms the page into a focused field.
                style={{ left: (fit?.left ?? 0) + textEntry.at.x * scale, top: (fit?.top ?? 0) + textEntry.at.y * scale, color: colour, fontSize: `max(var(--markup-label-min, 12px), ${markupScale(markSize(active)).font * scale}px)` }}
                onChange={event => setTextEntry({ ...textEntry, value: event.target.value })}
                onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); commitText(); }
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setTextEntry(null); }
                }}
                onBlur={commitText}
              />}
            </div>
            {zoom.scale > 1 && <button type="button" className="comm-markup-fit" onClick={() => setZoom(NO_ZOOM)}>Fit</button>}
          </div>
          {(layoutNote?.timeMs === active.timeMs || unseen > 0) && <p className="comm-markup-angles" role="status">
            {layoutNote?.timeMs === active.timeMs && layoutNote.text}{unseen > 0 && <strong> {unseen === 1 ? '1 mark is' : `${unseen} marks are`} outside the picture and will not be seen. Move or reset the top still to bring {unseen === 1 ? 'it' : 'them'} back.</strong>}
          </p>}
          {angles.flat().length > 0 && <p className="comm-markup-angles" role="status">
            {angles.flat().length > 1 ? 'Angles' : 'Angle'} in the {active.compare ? 'pictures' : 'picture'}: {angles.map(list => list.map(value => `${value}°`).join(', ')).filter(Boolean).join(' and ')}.
            {difference !== null && ` Difference: ${difference}°.`}
            {active.compare && difference === null && (overlaid ? ' For the difference, each still needs one angle. One drawn here is the bottom still’s, so measure the top one side by side.' : ' For the difference, keep one angle in each picture.')}
            {caution ? <strong> {caution}</strong> : <span className="comm-markup-hint"> It depends on where the camera was.</span>}
          </p>}
          {paths.length > 0 && <p className="comm-markup-angles comm-markup-hint">A path is only right if the camera stayed still.</p>}
          <p className="comm-muted">{frameLabel(active)}<span className="comm-markup-hint"> · {adjustingTop ? 'Drag the top still to move it, or a corner to resize it.' : hint(tool, placed.length)}</span> <button type="button" onClick={() => removeFrame(active.timeMs)}>Remove this still</button></p>
        </div>}
      </div>
      <aside className={`comm-markup-side${replyOpen ? ' comm-markup-reply-open' : ''}`}>
        <ol className="comm-markup-frames" aria-label="Stills">
          <li><button type="button" aria-pressed={view === 'video'} onClick={() => show('video')}>{grabbed ? 'Grabbed' : 'Video'}</button></li>
          {frames.map(frame => <li key={frame.timeMs}><button type="button" disabled={Boolean(voiceOver)} aria-pressed={view === frame.timeMs} aria-label={frameLabel(frame)} onClick={() => show(frame.timeMs)}>
            <img src={frame.thumb} alt="" className={frame.compare ? 'comm-markup-pair' : undefined} /><span>{frame.compare ? 'Compare · ' : ''}{frameTimeLabel(frame.timeMs / 1000)}{frame.history.shapes.length ? ' ✎' : ''}</span>
          </button></li>)}
        </ol>
        <p className="comm-muted">{frames.length} of {MARKUP_MAX_FRAMES} stills</p>
        {suggestions.length > 0 && !voiceOver && <SuggestedStills suggestions={suggestions} duration={source.url ? duration : 0} shownMs={active || seeking ? null : Math.round(time * 1000)}
          stillsMs={{ free: frames.flatMap(item => item.compare ? [] : item.timeMs), compared: frames.flatMap(item => item.compare?.panels.flatMap(panel => panel.timeMs ?? []) ?? []) }}
          grabbedFor={grabbedFor} busy={dismissing.busy || sending} failure={dismissing.failure} onGo={goToSuggestion} onDismiss={ids => void dismissSuggestions(ids)}
          onCompare={(firstMs, secondMs) => {
            const [first, second] = [firstMs, secondMs].map(timeMs => frames.find(item => item.timeMs === timeMs && !item.compare));
            if (!first || !second) return;
            pause();
            void compareWith({ frame: second }, first);
          }} />}
        <label>Reply (optional)<textarea rows={4} maxLength={4000} value={body} disabled={!loaded || sending} onChange={event => draft.change({ body: event.target.value })} placeholder="What to look for…" /></label>
        <label className="comm-email"><input type="checkbox" checked={notify} disabled={!loaded || sending} onChange={event => draft.change({ notify: event.target.checked })} /> Also notify by email</label>
        {error && <p role="alert" className="comm-error">{error}</p>}
        {loadFailure && <p role="alert" className="comm-error">{loadFailure} <button type="button" onClick={() => setReopen(count => count + 1)}>Try again</button></p>}
        <ReplyDraftStatus draft={draft} />
        <button type="button" className="comm-markup-reply-toggle" aria-expanded={replyOpen} onClick={() => setReplyOpen(open => !open)}>{body.trim() ? 'Edit reply' : 'Add reply'}</button>
        {voiceOver
          ? <button type="button" className="comm-primary" disabled={!voiceOver.take || sending || !loaded} onClick={() => void sendVoiceOver()}>{sending ? 'Sending…' : 'Send voice-over'}</button>
          : <button type="button" className="comm-primary" disabled={!frames.length || sending || !loaded} onClick={() => void send()}>{sending ? 'Sending…' : frames.length > 1 ? `Send ${frames.length} stills` : 'Send still'}</button>}
        <button type="button" className="comm-markup-discard" disabled={sending} onClick={() => void discard()}>Discard mark-up</button>
        <p className="comm-muted comm-markup-note">{voiceOver ? 'A voice-over goes as its own reply video; stills wait here for their own reply.' : 'Unsent stills stay in Coach OS until you send or discard them.'}</p>
      </aside>
    </div>
  </dialog>;
}
