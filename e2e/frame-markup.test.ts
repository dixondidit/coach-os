import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FRAME_SECONDS, commitShapes, compareGeometry, compareMarkSize, defaultCompareLayout, drawShapes, moveShapes, placeShapes, emptyHistory, frameAt, frameSecondsFrom, frameTimeLabel, isMark, jumpTime, lastFrame, loopDone, loopFrames, markupHotkey, markupScale, marksLoop, MAX_ZOOM, nextStill, NO_LOOP, NO_ZOOM, pinchZoom, redoShapes, setLoopEdge, stepTime, stillInBox, stillPoint, undoShapes, type Shape,
} from '../src/lib/frameMarkup';
import { STILL_CONFIRM_RETRY_MS, newStillUpload, restorableStillUpload, stillUploadExpired, type StillUpload } from '../src/lib/stillUploads';

// Issue #289: the rules behind Coach OS frame markup that need no browser.

const red = '#ff2d2d';
const line = (x: number): Shape => ({ tool: 'line', colour: red, from: { x: 0, y: 0 }, to: { x, y: 0 } });

test('undo and redo walk the history, Clear is one undoable step, and a new mark drops the redo branch', () => {
  let history = emptyHistory();
  history = commitShapes(history, [line(10)]);
  history = commitShapes(history, [...history.shapes, line(20)]);
  history = commitShapes(history, []);
  assert.deepEqual(history.shapes, []);
  history = undoShapes(history);
  assert.deepEqual(history.shapes, [line(10), line(20)]);
  history = undoShapes(history);
  assert.deepEqual(history.shapes, [line(10)]);
  history = redoShapes(history);
  assert.deepEqual(history.shapes, [line(10), line(20)]);
  history = commitShapes(undoShapes(history), [line(10), line(30)]);
  assert.deepEqual(history.future, []);
  assert.equal(redoShapes(history), history);
  assert.equal(undoShapes(emptyHistory()).shapes.length, 0);
});

test('stepping lands mid-frame, never before the start or past the last frame', () => {
  const frame = 1 / 30;
  assert.equal(stepTime(0, 1, frame, 2), 1.5 * frame);
  assert.equal(stepTime(1.5 * frame, 1, frame, 2), 2.5 * frame);
  assert.equal(stepTime(2.5 * frame, -1, frame, 2), 1.5 * frame);
  assert.equal(stepTime(1.5 * frame, -1, frame, 2), 0);
  assert.equal(stepTime(0, -1, frame, 2), 0);
  // A paused time that is not mid-frame still moves exactly one frame.
  assert.ok(Math.abs(stepTime(0.5, 1, frame, 2) - 16.5 * frame) < 1e-9);
  assert.ok(stepTime(1.99, 1, frame, 2) <= 2 - frame / 2);
  assert.equal(DEFAULT_FRAME_SECONDS, 1 / 30);
  // Played out, the video still shows its last frame: one step back is the frame before it.
  assert.ok(Math.abs(stepTime(2, -1, frame, 2) - 58.5 * frame) < 1e-9);
  // Sound a little longer than the picture adds no frame; a last frame cut short is still reached.
  assert.deepEqual([2, 2.01, 1.99].map(duration => frameAt(stepTime(1.9, 60, frame, duration), frame)), [59, 59, 59]);
  assert.ok(lastFrame(frame, 1.99).time < 1.99);
});

test('a jump is a whole number of frames, at least one, and stops at both ends', () => {
  const frame = 1 / 30;
  const near = (value: number, expected: number) => assert.ok(Math.abs(value - expected) < 1e-9, `${value} is not ${expected}`);
  near(jumpTime(30.5 * frame, 0.5, frame, 9), 45.5 * frame);
  near(jumpTime(75.5 * frame, -2, frame, 9), 15.5 * frame);
  near(jumpTime(1, 0.5, 1, 9), 2.5);
  assert.equal(jumpTime(0.4, -0.5, frame, 2), 0);
  near(jumpTime(0.4, 2, frame, 2), 59.5 * frame);
});

test('the loop turns on once both ends are set, and an end on the wrong side of the new one is dropped', () => {
  const frame = 1 / 30;
  const started = setLoopEdge(NO_LOOP, 'start', 0.5, frame);
  assert.deepEqual(started, { start: 0.5, end: null, on: false });
  const both = setLoopEdge(started, 'end', 1, frame);
  assert.deepEqual(both, { start: 0.5, end: 1, on: true });
  assert.deepEqual(setLoopEdge(both, 'start', 1.5, frame), { start: 1.5, end: null, on: false });
  assert.deepEqual(setLoopEdge(both, 'end', 0.5, frame), { start: null, end: 0.5, on: false });
});

test('a video opens with its movement marks as the loop, off, and a mark past the end is no edge', () => {
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 8500 }, 10), { start: 6.2, end: 8.5, on: false });
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 10_000 }, 9.9996), { start: 6.2, end: 10, on: false });
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 12_000 }, 10), { start: 6.2, end: null, on: false });
  assert.deepEqual(marksLoop({ startMs: 12_000, endMs: 13_000 }, 10), NO_LOOP);
  assert.deepEqual(marksLoop({ startMs: null, endMs: null }, 10), NO_LOOP);
  assert.deepEqual(marksLoop(null, 10), NO_LOOP);
});

test('the loop goes back once its last frame has had its time on screen, wherever the clock reads', () => {
  const frame = 1 / 30;
  const showing = (index: number, forMs: number) => ({ mediaTime: Math.round(index * frame * 1000) / 1000, forMs });
  // At 0.1× a frame stays up for 333 ms.
  assert.equal(loopDone(19.5 * frame, showing(19, 5000), 20, frame, 0.1), false);
  assert.equal(loopDone(19.5 * frame, showing(20, 200), 20, frame, 0.1), false);
  assert.equal(loopDone(19.5 * frame, showing(20, 260), 20, frame, 0.1), true);
  assert.equal(loopDone(19.5 * frame, showing(21, 0), 20, frame, 0.1), true);
  // Nor does a clock ahead of the picture skip the last frame.
  assert.equal(loopDone(20.99 * frame, showing(19, 40), 20, frame, 1), false);
  // Until a frame is reported, the clock decides.
  assert.equal(loopDone(20.1 * frame, null, 20, frame, 2), false);
  assert.equal(loopDone(20.99 * frame, null, 20, frame, 0.1), true);
});

test('a loop with an end left open runs to the first or last frame of the video', () => {
  const frame = 1 / 30;
  assert.deepEqual(loopFrames({ start: 0.5, end: 15.5 * frame + 0.5, on: true }, frame, 2), { first: 15, last: 30 });
  assert.deepEqual(loopFrames({ ...NO_LOOP, on: true }, frame, 2), { first: 0, last: 59 });
  assert.deepEqual(loopFrames({ ...NO_LOOP, end: 2, on: true }, frame, 1.99), { first: 0, last: 59 });
});

test('shortcuts ignore Cmd, Ctrl and Alt, take Shift only where it is part of the key, and work with Caps Lock', () => {
  for (const key of ['k', ' ', 'ArrowLeft', '?', '1', 'i']) assert.equal(markupHotkey(key, false, true), null, key);
  for (const key of ['K', ' ', 'J', 'P', 'G', 'V', 'ArrowUp']) assert.equal(markupHotkey(key, true, false), null, key);
  assert.deepEqual(markupHotkey('K', false, false), { kind: 'play' });
  assert.deepEqual(markupHotkey('ArrowRight', true, false), { kind: 'jump', seconds: 0.5 });
  assert.deepEqual(markupHotkey('O', true, false), { kind: 'loopGo', edge: 'end' });
  assert.deepEqual(markupHotkey('O', false, false), { kind: 'loopSet', edge: 'end' });
  assert.deepEqual(markupHotkey('9', false, false), { kind: 'tool', index: 8 });
  assert.equal(markupHotkey('0', false, false), null);
});

test('↑ and ↓ walk the stills and stop at either end', () => {
  assert.equal(nextStill([], 'video', 1), null);
  assert.equal(nextStill([100, 200], 'video', 1), 100);
  assert.equal(nextStill([100, 200], 100, 1), 200);
  assert.equal(nextStill([100, 200], 200, 1), 200);
  assert.equal(nextStill([100, 200], 100, -1), 100);
});

test('the frame length is the mean presented-frame gap, snapped to a standard rate, ignoring dropped frames and seeks', () => {
  assert.equal(frameSecondsFrom([]), null);
  // WebM rounds 30 fps to the millisecond: gaps of 33 and 34 ms.
  const webm = [0, 33, 67, 100, 133, 167, 200].map((ms, index) => ({ mediaTime: ms / 1000, presentedFrames: index + 1 }));
  assert.equal(frameSecondsFrom(webm), 1 / 30);
  assert.equal(frameSecondsFrom([0, 17, 33, 50].map((ms, index) => ({ mediaTime: ms / 1000, presentedFrames: index + 1 }))), 1 / 60);
  assert.equal(frameSecondsFrom([0, 1001 / 30000, 2002 / 30000].map((mediaTime, index) => ({ mediaTime, presentedFrames: index + 1 }))), 1 / 29.97);
  // A dropped frame (two presented at once) and a seek back are not gaps.
  assert.equal(frameSecondsFrom([
    { mediaTime: 0, presentedFrames: 1 },
    { mediaTime: 0.1, presentedFrames: 4 },
    { mediaTime: 0.04, presentedFrames: 5 },
  ]), null);
  // An odd rate is kept as measured.
  assert.equal(frameSecondsFrom([{ mediaTime: 0, presentedFrames: 1 }, { mediaTime: 0.1, presentedFrames: 2 }]), 0.1);
});

test('frame times read as m:ss.hh', () => {
  assert.equal(frameTimeLabel(0), '0:00.00');
  assert.equal(frameTimeLabel(1.23), '0:01.23');
  assert.equal(frameTimeLabel(61.5), '1:01.50');
  assert.equal(frameTimeLabel(Number.NaN), '0:00.00');
});

test('marks scale with the still, and a stray click or empty label is not a mark', () => {
  const size = { width: 1080, height: 1920 };
  assert.deepEqual(markupScale(size), { stroke: 7, outline: 4, font: 77 });
  assert.equal(markupScale({ width: 64, height: 48 }).stroke, 2);
  assert.equal(isMark(line(5), size), false);
  assert.equal(isMark(line(50), size), true);
  assert.equal(isMark({ tool: 'text', colour: red, at: { x: 1, y: 1 }, text: '  ' }, size), false);
  assert.equal(isMark({ tool: 'pen', colour: red, points: [{ x: 1, y: 1 }] }, size), true);
});

test('each shape is drawn as a dark outline under its colour; an arrow has a head and text is outlined', () => {
  const calls: string[] = [];
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => key in target ? target[key] : (...args: unknown[]) => { calls.push(`${key}(${args.map(value => typeof value === 'number' ? Math.round(value) : value).join(',')})`); },
    set: (target, key: string, value) => { target[key] = value; if (key === 'strokeStyle' || key === 'fillStyle') calls.push(`${key}=${value}`); return true; },
  });
  drawShapes(context as never, [
    { tool: 'arrow', colour: red, from: { x: 0, y: 0 }, to: { x: 100, y: 0 } },
    { tool: 'text', colour: '#ffffff', at: { x: 10, y: 20 }, text: 'Knee' },
  ], { width: 300, height: 300 });
  const arrowStrokes = calls.filter(call => call === 'stroke()');
  assert.equal(arrowStrokes.length, 2);
  assert.deepEqual(calls.filter(call => call.startsWith('strokeStyle') || call.startsWith('fillStyle')), ['strokeStyle=rgba(0, 0, 0, 0.7)', `strokeStyle=${red}`, 'strokeStyle=rgba(0, 0, 0, 0.7)', 'fillStyle=#ffffff']);
  // Two moveTo/lineTo pairs for the head after the shaft, on each pass.
  assert.equal(calls.filter(call => call.startsWith('moveTo(100,0)')).length, 4);
  assert.ok(calls.includes('strokeText(Knee,10,20)'));
  assert.ok(calls.includes('fillText(Knee,10,20)'));
});

// Issue #293: two pictures in one compare still.

test('a compare still lines two panels up at the smaller common size, side by side or stacked, with a gap', () => {
  const phone = { width: 1080, height: 1920 };
  const demo = { width: 720, height: 960 };
  const side = compareGeometry([phone, demo], 'side');
  // Side by side at the demo's 960 px height: the phone frame shrinks by half, the demo keeps its pixels.
  assert.deepEqual(side.placements, [
    { x: 0, y: 0, width: 540, height: 960, scale: 0.5 },
    { x: 548, y: 0, width: 720, height: 960, scale: 1 },
  ]);
  assert.deepEqual([side.width, side.height], [1268, 960]);
  const stacked = compareGeometry([phone, demo], 'stacked');
  assert.deepEqual(stacked.placements[0], { x: 0, y: 0, width: 720, height: 1280, scale: 720 / 1080 });
  assert.deepEqual(stacked.placements[1], { x: 0, y: 1286, width: 720, height: 960, scale: 1 });
  assert.deepEqual([stacked.width, stacked.height], [720, 2246]);
  // Two frames of the same video are never resized.
  assert.deepEqual(compareGeometry([phone, phone], 'side').placements.map(placement => placement.scale), [1, 1]);
});

test('portrait footage compares side by side and landscape footage stacks', () => {
  assert.equal(defaultCompareLayout([{ width: 1080, height: 1920 }, { width: 1080, height: 1920 }]), 'side');
  assert.equal(defaultCompareLayout([{ width: 1920, height: 1080 }, { width: 1920, height: 1080 }]), 'stacked');
});

test('marks carry into their panel and follow it when the layout changes', () => {
  const size = { width: 100, height: 200 };
  const circle: Shape = { tool: 'ellipse', colour: red, from: { x: 10, y: 20 }, to: { x: 30, y: 40 } };
  const label: Shape = { tool: 'text', colour: red, at: { x: 50, y: 100 }, text: 'Knee' };
  const side = compareGeometry([size, size], 'side');
  const placed = [...placeShapes([circle], side.placements[0]), ...placeShapes([label], side.placements[1])];
  assert.deepEqual(placed[0], circle);
  assert.deepEqual(placed[1], { ...label, at: { x: 152, y: 100 } });
  const stacked = compareGeometry([size, size], 'stacked');
  const moved = moveShapes(placed, side.placements, stacked.placements);
  assert.deepEqual(moved[0], circle);
  assert.deepEqual(moved[1], { ...label, at: { x: 50, y: 302 } });
  // And back again, exactly.
  assert.deepEqual(moveShapes(moved, stacked.placements, side.placements), placed);
  // A freehand line that starts in the gap goes with the nearer panel.
  const pen: Shape = { tool: 'pen', colour: red, points: [{ x: 101, y: 10 }, { x: 140, y: 10 }] };
  assert.deepEqual(moveShapes([pen], side.placements, stacked.placements)[0], { ...pen, points: [{ x: 101, y: 10 }, { x: 140, y: 10 }] });
  // Shrunk panels shrink their marks.
  const half = compareGeometry([{ width: 200, height: 400 }, size], 'side');
  assert.deepEqual(placeShapes([circle], half.placements[0])[0], { ...circle, from: { x: 5, y: 10 }, to: { x: 15, y: 20 } });
});

test('marks on a compare still keep the size they had on the picture alone', () => {
  const phone = { width: 1080, height: 1920 };
  for (const layout of ['side', 'stacked'] as const) assert.deepEqual(markupScale(compareMarkSize([phone, phone], layout)), markupScale(phone));
  // Beside a demo of another shape, the frame's marks keep their size while the frame keeps its pixels.
  const landscapeDemo = { width: 1920, height: 1080 };
  assert.deepEqual(markupScale(compareMarkSize([phone, landscapeDemo], 'stacked')), markupScale(phone));
  // Beside a smaller demo the frame shrinks, and its marks shrink with it.
  const small = compareGeometry([phone, { width: 720, height: 960 }], 'side').placements[0];
  assert.deepEqual(compareMarkSize([phone, { width: 720, height: 960 }], 'side'), small);
  assert.ok(markupScale(small).font < markupScale(phone).font);
});

// Issue #294: the phone layout letterboxes the still in the space it has, and two fingers zoom it.

test('a point on screen lands on the same still pixel whether the still fills its box or is letterboxed in it', () => {
  const still = { width: 270, height: 480 };
  // The Mac: the box is the still's shape, a rounded pixel aside, so the still fills it.
  const mac = { left: 100, top: 50, width: 135, height: 240.4 };
  assert.equal(stillInBox(mac, still).fills, true);
  assert.deepEqual(stillPoint({ x: 100 + 67.5, y: 50 + 120.2 }, mac, still), { x: 135, y: 240 });
  // A phone: a 374×300 box, so the portrait still is 168.75 wide and centred.
  const phone = { left: 8, top: 60, width: 374, height: 300 };
  const fit = stillInBox(phone, still);
  assert.equal(fit.fills, false);
  assert.equal(fit.scaleX, 0.625);
  assert.equal(fit.left, 8 + (374 - 168.75) / 2);
  assert.equal(fit.top, 60);
  assert.deepEqual(stillPoint({ x: fit.left, y: 60 }, phone, still), { x: 0, y: 0 });
  assert.deepEqual(stillPoint({ x: fit.left + 168.75, y: 360 }, phone, still), { x: 270, y: 480 });
  assert.deepEqual(stillPoint({ x: 8 + 187, y: 60 + 150 }, phone, still), { x: 135, y: 240 });
  // A zoomed box is the same box, bigger: the same finger position lands on the same pixel.
  const zoomed = { left: 8 - 374, top: 60 - 300, width: 374 * 3, height: 300 * 3 };
  assert.deepEqual(stillPoint({ x: zoomed.left + 3 * (fit.left - 8 + 100 * 0.625), y: zoomed.top + 3 * 200 * 0.625 }, zoomed, still), { x: 100, y: 200 });
});

test('pinching zooms about the fingers, stays between 1× and the maximum, and never pans the picture off its box', () => {
  const box = { width: 300, height: 400 };
  // Fingers spread from 100 apart to 200 apart around (150, 200): 2×, the middle held still.
  const doubled = pinchZoom(NO_ZOOM, [{ x: 100, y: 200 }, { x: 200, y: 200 }], [{ x: 50, y: 200 }, { x: 250, y: 200 }], box);
  assert.deepEqual(doubled, { scale: 2, x: -150, y: -200 });
  // Moving both fingers pans; the picture point under them follows.
  const panned = pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 20, y: 180 }, { x: 220, y: 180 }], box);
  assert.deepEqual(panned, { scale: 2, x: -180, y: -220 });
  // Panned past the edge, the picture stops at it.
  const edge = pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 400, y: 600 }, { x: 600, y: 600 }], box);
  assert.deepEqual(edge, { scale: 2, x: 0, y: 0 });
  // Pinched in below 1×, it is back to the whole still.
  assert.deepEqual(pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 140, y: 200 }, { x: 160, y: 200 }], box), NO_ZOOM);
  assert.equal(pinchZoom(NO_ZOOM, [{ x: 140, y: 200 }, { x: 160, y: 200 }], [{ x: 0, y: 200 }, { x: 300, y: 200 }], box).scale, MAX_ZOOM);
});

test('after a reload each surface offers only its own client\'s oldest unfinished still upload (#604)', () => {
  const file = new File(['x'], 'still.jpg', { type: 'image/jpeg' });
  const upload = (messageId: string, scope: string, savedAt: number, files = [file]): StillUpload => newStillUpload({ messageId, scope, conversationId: null, files, uploads: [{ position: 0, url: 'https://upload/0' }], landed: [] }, savedAt);
  const messagesA = '/api/client-communication?email=a%40example.com';
  const messagesB = '/api/client-communication?email=b%40example.com';
  const liveA = 'live-session:a@example.com';
  const stored = [upload('live-a', liveA, 3), upload('messages-b', messagesB, 1), upload('messages-a-new', messagesA, 5), upload('messages-a-old', messagesA, 2), upload('empty', messagesA, 0, [])];
  assert.equal(restorableStillUpload(stored, messagesA, 10)?.messageId, 'messages-a-old', 'Messages takes its own client\'s oldest first');
  assert.equal(restorableStillUpload(stored, messagesB, 10)?.messageId, 'messages-b');
  assert.equal(restorableStillUpload(stored, liveA, 10)?.messageId, 'live-a', 'the live tray never takes a Messages upload, or the reverse');
  assert.equal(restorableStillUpload(stored, 'live-session:b@example.com', 10), null, 'another client gets nothing');
});

test('a stored still upload expires with the server\'s 30 minute upload window and is never offered after (#604)', () => {
  const file = new File(['x'], 'still.jpg', { type: 'image/jpeg' });
  const job = { messageId: 'm1', scope: 's', conversationId: null, files: [file], landed: [] };
  const stored = newStillUpload({ ...job, uploads: [{ position: 0, url: 'https://upload/0' }] }, 1_000);
  assert.equal(stored.expiresAt, 1_000 + 30 * 60 * 1000, 'a full window when the server gave no time');
  assert.equal(stillUploadExpired(stored, stored.expiresAt - 1), false);
  assert.equal(stillUploadExpired(stored, stored.expiresAt), true);
  assert.equal(restorableStillUpload([stored], 's', stored.expiresAt - 1)?.messageId, 'm1');
  assert.equal(restorableStillUpload([stored], 's', stored.expiresAt), null);
  // A retried start returns the first start's URLs with less time left: the earliest of the server's times wins.
  const served = newStillUpload({ ...job, uploads: [{ position: 0, url: 'https://upload/0', expiresAt: 9_000 }, { position: 1, url: 'https://upload/1', expiresAt: 5_000 }] }, 1_000);
  assert.equal(served.expiresAt, 5_000);
  // Every image landed: only the confirmation is owed, which the server takes after the window, so the job is kept a day longer.
  const landed = { ...served, landed: [0, 1] };
  assert.equal(stillUploadExpired(landed, 5_000), false);
  assert.equal(stillUploadExpired(landed, 5_000 + STILL_CONFIRM_RETRY_MS - 1), false);
  assert.equal(stillUploadExpired(landed, 5_000 + STILL_CONFIRM_RETRY_MS), true);
});
