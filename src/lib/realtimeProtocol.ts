/**
 * Live sessions (#580): the shapes Coach OS, the Worker and the client
 * dashboard share. Two halves:
 *
 * - The HTTP contract for the live-session routes (`LiveSessionSummary`,
 *   `LiveSessionStartResponse`, `LiveSessionActiveResponse`,
 *   `LiveSessionJoinResponse`).
 * - The in-call envelope sent with RealtimeKit's
 *   `meeting.participants.broadcastMessage(type, payload)`: telestration
 *   (#582), the rep count and countdown timer (#600), the demo or image in
 *   the client's picture (#601), and the agenda line (#611). Senders build
 *   with `telestrationMessage`, `signalBoardMessage`, `shownMediaMessage` or
 *   `agendaLineMessage` and send
 *   `callPayload(message)`; receivers pass the
 *   `broadcastedMessage` event to `parseCallMessage` and ignore null.
 *   RealtimeKit payloads are flat (string, number, boolean), so telestration
 *   shapes travel as one compact JSON string.
 */

import { isCameraPreset, isMotionSlug, type CameraPreset } from 'anatomy-rig-viewer/registry';
import { MARKUP_COLOURS, type Point, type Shape } from './frameMarkup';
import { AGENDA_LINE_MAX_LENGTH, cleanAgendaText, type AgendaShown } from './liveAgendaLine';

export type LiveSessionStatus = 'active' | 'ended';
export type LiveSessionTranscriptStatus = 'pending' | 'ready' | 'unavailable';

export type LiveSessionSummary = {
  id: string;
  clientEmail: string;
  status: LiveSessionStatus;
  transcribeOnEnd: boolean;
  /** Unix seconds. */
  startedAt: number;
  endedAt: number | null;
};

/** `GET /api/admin/live-sessions?transcriptStatus=ready` item (Coach OS worker). */
export type LiveSessionTranscriptItem = LiveSessionSummary & {
  meetingId: string;
  realtimeSessionId: string | null;
  transcriptStatus: LiveSessionTranscriptStatus | null;
};

export type LiveSessionTranscriptListResponse = {
  sessions: LiveSessionTranscriptItem[];
};

export type LiveTranscriptionEngine = 'workers-ai' | 'openai-stereo';

/** `POST /api/admin/live-sessions` (Coach OS service identity) and Coach OS proxy `/api/live-sessions`. */
export type LiveSessionStartResponse = {
  session: LiveSessionSummary;
  token: string;
  /** Present on Coach OS's `/api/live-sessions` proxy response; drives local dual-channel capture. */
  recording?: {
    enabled: boolean;
    revision: number;
    engine: LiveTranscriptionEngine;
  };
};

/** `GET /api/communication/live-sessions/active` (signed-in client). */
export type LiveSessionActiveResponse = {
  session: { id: string; startedAt: number } | null;
  /** False while the Worker has no RealtimeKit secrets: hide every join prompt. */
  configured: boolean;
};

/** `POST /api/communication/live-sessions/{id}/join` (signed-in client). */
export type LiveSessionJoinResponse = { token: string };

/**
 * Fresh `initMeeting` options for a 1:1 live session (coach or client).
 * Disables simulcast per Cloudflare RealtimeKit 1:1 guidance to avoid
 * multi-layer encoding load and prevent `@cloudflare/realtimekit@2.2.0`'s
 * ResizeObserver layer switcher from downgrading narrow tiles to `"q"` and
 * capping re-upgrades at `"h"` (`switchConsumersToLayer` never returns to `"f"`).
 * Leaves `defaults.mediaConfiguration` unset so server-side presets stay the
 * source of truth for video resolution and audio settings (passing
 * `mediaConfiguration` without `audio` drops preset audio flags on the send
 * transport).
 */
export function liveSessionClientOptions(authToken: string) {
  return {
    authToken,
    defaults: { audio: true, video: true },
    overrides: {
      simulcastConfig: {
        disable: true,
      },
    },
  };
}

/** `POST /api/admin/live-sessions/{id}/images` (#601): a private Cloudflare Images direct upload reserved for an image shown on the call. */
export type LiveSessionImageReservation = { imageId: string; uploadUrl: string };

/** `GET /api/admin/live-sessions/{id}/images/{imageId}` (#601): the uploaded image's signed link, good for four hours. */
export type LiveSessionImageDelivery = { url: string; expiresAt: number };

// The client's receipt echoes the selection timestamp, including on a
// rejoin, so an earlier load cannot confirm a later show of the same clip.
export const ANATOMY_PLAYBACK_TYPE = 'anatomy-playback';
export type AnatomyPlayback = 'started' | 'failed';

/**
 * What the coach shows in the client's picture in place of his video (#601): a
 * library demo or an ad hoc image, as a signed link the coach's side obtained,
 * with the Exercise's name (empty for an ad hoc image), or nothing (`null`,
 * `off` on the wire). Every message carries the whole state, so a late or
 * reloaded client catches up from the next one. The link is the grant and
 * expires on its own; a receiver takes only https links on Cloudflare Images
 * (`imagedelivery.net`) for an image and Cloudflare Stream
 * (`*.cloudflarestream.com`) for a video.
 */
export const SHOWN_MEDIA_TYPE = 'shown-media';
export const SHOWN_MEDIA_NAME_MAX_LENGTH = 120;
export const SHOWN_ANATOMY_PHASE_MAX_LENGTH = 120;
/** A signed Stream player link runs to one or two thousand characters. */
export const SHOWN_MEDIA_URL_MAX_LENGTH = 4096;
export type ShownMedia =
  | { kind: 'image' | 'video'; url: string; name: string }
  | { kind: 'anatomy'; motionId: string; cameraPreset?: CameraPreset | null; defaultPhase?: string | null; name: string; presented?: true }
  | null;

/**
 * Live telestration: the coach's marks over the client's video, in the
 * video frame's own coordinates scaled to 0..1, so they land on the same spot
 * whatever size or shape each screen shows the frame at. Every message carries
 * the whole set, so a late or reloaded client catches up from the next one and
 * Clear is an empty set.
 */
export const TELESTRATION_TYPE = 'telestration';
export type LiveShape = Exclude<Shape, { tool: 'text' | 'angle' | 'spotlight' | 'path' }>;
export type LiveTool = LiveShape['tool'];
/** Older marks drop off past this many. */
export const TELESTRATION_MAX_SHAPES = 12;
/** A freehand stroke is thinned to this many points before it is sent. */
export const TELESTRATION_MAX_PEN_POINTS = 48;
/** Coordinates travel as whole numbers out of this, a tenth of a millimetre on a phone. */
const GRID = 10000;
const TOOL_CODES: Record<LiveTool, string> = { pen: 'p', line: 'l', arrow: 'a', ellipse: 'e' };
const CODE_TOOLS = Object.fromEntries(Object.entries(TOOL_CODES).map(([tool, code]) => [code, tool])) as Record<string, LiveTool>;
/** Bounds a received set: 12 strokes of 48 points each, written out, is well under this. */
const TELESTRATION_MAX_ENCODED_LENGTH = 16_000;

export type Telestration = { shapes: LiveShape[]; sentAt: string };

/**
 * The signal board (#600): the rep count and countdown timer large on the
 * client's screen. Every message carries the whole board, so a late or
 * reloaded client catches up from the next one. A timer travels as the time
 * left when it was sent, never a clock time: the client ends it at "received
 * + remainingMs" on its own clock, so the two devices' clocks need not agree.
 * Nothing is sent per second. A count of 0 shows no count. Once the coach's
 * timer has run out, boards say `ended` rather than no timer, so a client
 * whose own copy is still running (it started later, by the time the start
 * took to arrive) finishes and chimes; no timer at all means the coach
 * stopped it. Each timer carries an id (`timerId` on the wire, 0 when off),
 * and `ended` only lets the client's timer finish when the ids match.
 */
export const SIGNAL_BOARD_TYPE = 'signal-board';
export const SIGNAL_COUNT_MAX = 999;
export const SIGNAL_TIMER_MAX_MS = 60 * 60 * 1000;
export type SignalTimer = { state: 'running' | 'paused'; remainingMs: number; id: number } | { state: 'ended'; id: number } | null;
export type SignalBoard = { count: number; timer: SignalTimer; sentAt: string };

/**
 * The agenda line (#611): whether the client's board shows it, and only the
 * current and next lines of the coach's list, never the rest. Whole state like
 * the board, `{ on, now, next, sentAt }` on the wire; each line is cut to
 * `AGENDA_LINE_MAX_LENGTH`. A received one that is malformed in any way
 * reads as off.
 */
export const AGENDA_LINE_TYPE = 'agenda-line';
const AGENDA_OFF: AgendaShown = { on: false, now: '', next: '' };

export type CallMessage =
  | { type: typeof TELESTRATION_TYPE; payload: Telestration }
  | { type: typeof SIGNAL_BOARD_TYPE; payload: SignalBoard }
  | { type: typeof ANATOMY_PLAYBACK_TYPE; payload: { sentAt: string; status: AnatomyPlayback } }
  | { type: typeof SHOWN_MEDIA_TYPE; payload: { media: ShownMedia; sentAt: string } }
  | { type: typeof AGENDA_LINE_TYPE; payload: AgendaShown & { sentAt: string } };

export type CallMessageOf<T extends CallMessage['type']> = Extract<CallMessage, { type: T }>;

/** The flat payload `broadcastMessage` sends for a message. */
export function callPayload(message: CallMessage): Record<string, string | number | boolean> {
  switch (message.type) {
    case TELESTRATION_TYPE: return { shapes: encodeShapes(message.payload.shapes), sentAt: message.payload.sentAt };
    case SIGNAL_BOARD_TYPE: {
      const { count, timer, sentAt } = message.payload;
      return { count, timer: timer?.state ?? 'off', remainingMs: timer && timer.state !== 'ended' ? timer.remainingMs : 0, timerId: timer?.id ?? 0, sentAt };
    }
    case ANATOMY_PLAYBACK_TYPE: return message.payload;
    case SHOWN_MEDIA_TYPE: {
      const { media, sentAt } = message.payload;
      if (!media) return { kind: 'off', url: '', name: '', sentAt };
      if (media.kind === 'anatomy') {
        return {
          // A client that predates presentations should keep showing the
          // coach's video instead of covering it with an independent player.
          kind: media.presented ? 'presentation' : 'anatomy',
          url: '',
          motionId: media.motionId,
          cameraPreset: media.cameraPreset ?? '',
          defaultPhase: media.defaultPhase ?? '',
          name: media.name,
          sentAt,
        };
      }
      return { kind: media.kind, url: media.url, name: media.name, sentAt };
    }
    case AGENDA_LINE_TYPE: {
      const { on, now, next, sentAt } = message.payload;
      return { on, now, next, sentAt };
    }
  }
}

const clampWhole = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(Number.isFinite(value) ? value : 0)));
const isWholeUpTo = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
const isTimerId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** Builds the broadcast for the whole signal board, clamping the count and time left into range. */
export function signalBoardMessage(board: { count: number; timer: SignalTimer }, now: Date = new Date()): CallMessageOf<typeof SIGNAL_BOARD_TYPE> {
  const timer = board.timer && board.timer.state !== 'ended' ? { ...board.timer, remainingMs: clampWhole(board.timer.remainingMs, SIGNAL_TIMER_MAX_MS) } : board.timer;
  return { type: SIGNAL_BOARD_TYPE, payload: { count: clampWhole(board.count, SIGNAL_COUNT_MAX), timer, sentAt: now.toISOString() } };
}

/**
 * The link the client's screen shows for this kind, as the parsed URL's own
 * absolute `href`, or null: https on Cloudflare Images for an image, on
 * Cloudflare Stream for a video, and not too long. Senders and receivers carry
 * this href, never the string they were given, so a loose form such as
 * `https:imagedelivery.net/x` cannot resolve against the page's own origin.
 */
export function showableUrl(kind: 'image' | 'video', url: string): string | null {
  if (url.length > SHOWN_MEDIA_URL_MAX_LENGTH) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
  const host = kind === 'image' ? parsed.hostname === 'imagedelivery.net' : parsed.hostname.endsWith('.cloudflarestream.com');
  return host && parsed.href.length <= SHOWN_MEDIA_URL_MAX_LENGTH ? parsed.href : null;
}

/** Builds the broadcast for what the client's picture shows, or null for a link the client would refuse. A long name is cut to fit. */
export function shownMediaMessage(media: ShownMedia, now: Date = new Date()): CallMessageOf<typeof SHOWN_MEDIA_TYPE> | null {
  let shown: ShownMedia = null;
  if (media) {
    const name = media.name.trim().replace(/\s+/g, ' ').slice(0, SHOWN_MEDIA_NAME_MAX_LENGTH);
    if (media.kind === 'anatomy') {
      const motionId = media.motionId.trim();
      if (!isMotionSlug(motionId)) return null;
      const cameraPreset = media.cameraPreset && isCameraPreset(media.cameraPreset) ? media.cameraPreset : null;
      const defaultPhase = typeof media.defaultPhase === 'string' && media.defaultPhase.trim()
        ? media.defaultPhase.trim().slice(0, SHOWN_ANATOMY_PHASE_MAX_LENGTH)
        : null;
      shown = { kind: 'anatomy', motionId, cameraPreset, defaultPhase, name, ...(media.presented && { presented: true }) };
    } else {
      const url = showableUrl(media.kind, media.url);
      if (!url) return null;
      shown = { kind: media.kind, url, name };
    }
  }
  return { type: SHOWN_MEDIA_TYPE, payload: { media: shown, sentAt: now.toISOString() } };
}

/** Builds the broadcast for what the client's agenda line shows, each line cleaned and cut to fit. */
export function agendaLineMessage(shown: AgendaShown, now: Date = new Date()): CallMessageOf<typeof AGENDA_LINE_TYPE> {
  return { type: AGENDA_LINE_TYPE, payload: { on: shown.on, now: cleanAgendaText(shown.now), next: cleanAgendaText(shown.next), sentAt: now.toISOString() } };
}

/** Builds the broadcast for the coach's current marks. An empty list clears the client's screen. */
export function telestrationMessage(shapes: readonly LiveShape[], now: Date = new Date()): CallMessageOf<typeof TELESTRATION_TYPE> {
  return { type: TELESTRATION_TYPE, payload: { shapes: shapes.slice(-TELESTRATION_MAX_SHAPES).map(boundedShape), sentAt: now.toISOString() } };
}

const clampUnit = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
const onGrid = (value: number) => Math.round(clampUnit(value) * GRID);
const fromGrid = (value: number) => value / GRID;

/** Every `step`th point, always keeping the last, so a long stroke keeps its shape at a fixed size. */
export function thinPoints(points: readonly Point[], max = TELESTRATION_MAX_PEN_POINTS): Point[] {
  if (points.length <= max) return [...points];
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => points[Math.round(index * step)]);
}

/** A shape inside the frame, on the grid, with a known colour and a thinned stroke. */
function boundedShape(shape: LiveShape): LiveShape {
  const colour = MARKUP_COLOURS.some((item) => item.value === shape.colour) ? shape.colour : MARKUP_COLOURS[0].value;
  const point = (p: Point) => ({ x: fromGrid(onGrid(p.x)), y: fromGrid(onGrid(p.y)) });
  if (shape.tool === 'pen') return { tool: 'pen', colour, points: thinPoints(shape.points).map(point) };
  return { tool: shape.tool, colour, from: point(shape.from), to: point(shape.to) };
}

/** `[[code, colour index, x, y, x, y, …], …]` with coordinates out of GRID. */
function encodeShapes(shapes: readonly LiveShape[]): string {
  return JSON.stringify(shapes.map((shape) => {
    const points = shape.tool === 'pen' ? shape.points : [shape.from, shape.to];
    const colour = Math.max(0, MARKUP_COLOURS.findIndex((item) => item.value === shape.colour));
    return [TOOL_CODES[shape.tool], colour, ...points.flatMap((p) => [onGrid(p.x), onGrid(p.y)])];
  }));
}

/** The shapes in a received set, or null when anything in it is out of bounds. */
export function decodeShapes(text: string): LiveShape[] | null {
  if (text.length > TELESTRATION_MAX_ENCODED_LENGTH) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(raw) || raw.length > TELESTRATION_MAX_SHAPES) return null;
  const shapes: LiveShape[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 4) return null;
    const [code, colourIndex, ...coords] = item as unknown[];
    const tool = typeof code === 'string' && Object.hasOwn(CODE_TOOLS, code) ? CODE_TOOLS[code] : undefined;
    const colour = typeof colourIndex === 'number' ? MARKUP_COLOURS[colourIndex]?.value : undefined;
    if (!tool || !colour || coords.length % 2) return null;
    if (!coords.every((value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= GRID)) return null;
    const points: Point[] = [];
    for (let index = 0; index < coords.length; index += 2) points.push({ x: fromGrid(coords[index] as number), y: fromGrid(coords[index + 1] as number) });
    if (tool === 'pen') {
      if (points.length > TELESTRATION_MAX_PEN_POINTS) return null;
      shapes.push({ tool, colour, points });
    } else {
      if (points.length !== 2) return null;
      shapes.push({ tool, colour, from: points[0], to: points[1] });
    }
  }
  return shapes;
}

/** Narrows a `broadcastedMessage` event to a known message; anything else is null. */
export function parseCallMessage(event: unknown): CallMessage | null {
  if (!event || typeof event !== 'object') return null;
  const { type, payload } = event as { type?: unknown; payload?: unknown };
  if (type === AGENDA_LINE_TYPE) {
    const { on, now, next, sentAt } = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    if (typeof on !== 'boolean' || typeof now !== 'string' || typeof next !== 'string' || typeof sentAt !== 'string') {
      return { type: AGENDA_LINE_TYPE, payload: { ...AGENDA_OFF, sentAt: '' } };
    }
    // Cut before cleaning, so a huge string is never scanned whole.
    const line = (text: string) => cleanAgendaText(text.slice(0, AGENDA_LINE_MAX_LENGTH * 4));
    return { type: AGENDA_LINE_TYPE, payload: { on, now: line(now), next: line(next), sentAt } };
  }
  if (!payload || typeof payload !== 'object') return null;
  const fields = payload as Record<string, unknown>;
  const sentAt = fields.sentAt;
  if (typeof sentAt !== 'string') return null;
  if (type === ANATOMY_PLAYBACK_TYPE) {
    const { status } = fields;
    if (status !== 'started' && status !== 'failed') return null;
    return { type, payload: { sentAt, status } };
  }
  if (type === TELESTRATION_TYPE) {
    if (typeof fields.shapes !== 'string') return null;
    const shapes = decodeShapes(fields.shapes);
    return shapes ? { type: TELESTRATION_TYPE, payload: { shapes, sentAt } } : null;
  }
  if (type === SIGNAL_BOARD_TYPE) {
    const { count, timer, remainingMs, timerId: id } = fields;
    if (!isWholeUpTo(count, SIGNAL_COUNT_MAX) || !isWholeUpTo(remainingMs, SIGNAL_TIMER_MAX_MS)) return null;
    if (timer === 'off') return { type: SIGNAL_BOARD_TYPE, payload: { count, timer: null, sentAt } };
    if (!isTimerId(id)) return null;
    if (timer === 'ended') return { type: SIGNAL_BOARD_TYPE, payload: { count, timer: { state: 'ended', id }, sentAt } };
    if (timer !== 'running' && timer !== 'paused') return null;
    return { type: SIGNAL_BOARD_TYPE, payload: { count, timer: { state: timer, remainingMs, id }, sentAt } };
  }
  if (type === SHOWN_MEDIA_TYPE) {
    const { kind, url, name } = fields;
    if (typeof name !== 'string' || name.length > SHOWN_MEDIA_NAME_MAX_LENGTH) return null;
    if (kind === 'off') {
      if (typeof url !== 'string') return null;
      return { type: SHOWN_MEDIA_TYPE, payload: { media: null, sentAt } };
    }
    if (kind === 'anatomy' || kind === 'presentation') {
      const { motionId, cameraPreset, defaultPhase } = fields;
      if (typeof motionId !== 'string' || !isMotionSlug(motionId)) return null;
      const resolvedCamera = typeof cameraPreset === 'string' && isCameraPreset(cameraPreset) ? cameraPreset : null;
      if (cameraPreset !== undefined && cameraPreset !== '' && cameraPreset !== null && !resolvedCamera) return null;
      const resolvedPhase = typeof defaultPhase === 'string' && defaultPhase.trim()
        ? defaultPhase.trim().slice(0, SHOWN_ANATOMY_PHASE_MAX_LENGTH)
        : null;
      return {
        type: SHOWN_MEDIA_TYPE,
        payload: {
          media: { kind: 'anatomy', motionId, cameraPreset: resolvedCamera, defaultPhase: resolvedPhase, name, ...(kind === 'presentation' && { presented: true }) },
          sentAt,
        },
      };
    }
    if (typeof url !== 'string') return null;
    const href = (kind === 'image' || kind === 'video') && showableUrl(kind, url);
    if (!href) return null;
    return { type: SHOWN_MEDIA_TYPE, payload: { media: { kind, url: href, name }, sentAt } };
  }
  return null;
}
