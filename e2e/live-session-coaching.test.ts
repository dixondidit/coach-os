import assert from 'node:assert/strict';
import test from 'node:test';
import { MARKUP_COLOURS } from '../src/lib/frameMarkup';
import { frameRect, isLiveMark, toElement, toFrame } from '../src/lib/liveTelestration';
import {
  ANATOMY_PLAYBACK_TYPE,
  callPayload,
  decodeShapes,
  showableUrl,
  parseCallMessage,
  shownMediaMessage,
  SHOWN_MEDIA_NAME_MAX_LENGTH,
  SHOWN_MEDIA_URL_MAX_LENGTH,
  TELESTRATION_MAX_PEN_POINTS,
  TELESTRATION_MAX_SHAPES,
  telestrationMessage,
  thinPoints,
  type CallMessage,
  type LiveShape,
} from '../src/lib/realtimeProtocol';
import { demoPlayerUrl } from '../src/components/dashboard/LiveShownMedia';
import { demoMedia, demoNames, type LedgerNode } from '../tools/coach-os/src/lib/dayLedger';
import { addToTray, LIVE_TRAY_MAX, trayIsLive, startLiveStills, uploadLiveStills, type LiveFrame } from '../tools/coach-os/src/lib/liveStills';
import { EMPTY_DRAFT } from '../src/lib/replyDrafts';
import { callImageProblem, drawSurface, searchShowable, showableExercises, signedDemoUrl, uploadCallImage, withAnatomyMotions } from '../tools/coach-os/src/lib/liveShow';
import {
  anchorInClip,
  aspectFromDimensions,
  aspectFromVideoTrack,
  dropdownPlacement,
  readRemoteVideoAspect,
  stageOrientation,
  validStageAspect,
} from '../tools/coach-os/src/lib/liveStageLayout';

const now = new Date('2026-12-06T12:00:00Z');
const [red, yellow] = MARKUP_COLOURS.map((item) => item.value);
/** What the other end's `broadcastedMessage` event carries for a sent message. */
const overTheWire = (message: CallMessage) => JSON.parse(JSON.stringify({ type: message.type, payload: callPayload(message), timestamp: 1 }));

const IMAGE_URL = 'https://imagedelivery.net/hash/image-1/public?exp=1&sig=abc';
const VIDEO_URL = `https://customer-x.cloudflarestream.com/${'t'.repeat(1500)}/iframe?autoplay=false`;

test('playback receipts echo the selection and reject unknown states', () => {
  const sentAt = now.toISOString();
  for (const status of ['started', 'failed'] as const) {
    const message = { type: ANATOMY_PLAYBACK_TYPE, payload: { status, sentAt } } as const;
    assert.deepEqual(parseCallMessage(overTheWire(message)), message);
  }
  assert.equal(parseCallMessage({ type: ANATOMY_PLAYBACK_TYPE, payload: { sentAt, status: 'sent' } }), null);
});

test('shown media round-trips as a flat payload for an image, a video and nothing', () => {
  for (const media of [{ kind: 'image' as const, url: IMAGE_URL, name: 'Goblet squat' }, { kind: 'video' as const, url: VIDEO_URL, name: '' }, null]) {
    const message = shownMediaMessage(media, now)!;
    assert.deepEqual(message.payload, { media, sentAt: now.toISOString() });
    const payload = callPayload(message);
    assert.ok(Object.values(payload).every((value) => typeof value === 'string'), 'RealtimeKit payloads are flat');
    assert.deepEqual(parseCallMessage(overTheWire(message)), message);
  }
  assert.deepEqual(callPayload(shownMediaMessage(null, now)!), { kind: 'off', url: '', name: '', sentAt: now.toISOString() });
  // The builder tidies and cuts a long name; the parser refuses one.
  assert.equal(shownMediaMessage({ kind: 'image', url: IMAGE_URL, name: `  Goblet   ${'x'.repeat(500)}` })!.payload.media!.name.length, SHOWN_MEDIA_NAME_MAX_LENGTH);
});

test('shown media takes only https links on Cloudflare Images or Stream, of bounded length', () => {
  assert.equal(showableUrl('image', IMAGE_URL), IMAGE_URL);
  assert.equal(showableUrl('video', VIDEO_URL), VIDEO_URL);
  assert.equal(showableUrl('image', VIDEO_URL), null, 'a video host is not an image');
  assert.equal(showableUrl('video', IMAGE_URL), null, 'an image host is not a video');
  // Loose forms come out absolute, never as the string that would resolve against the page.
  for (const loose of ['https:imagedelivery.net/a/b/public', 'https:/imagedelivery.net/a/b/public', 'https:\\\\imagedelivery.net/a/b/public']) {
    assert.equal(showableUrl('image', loose), 'https://imagedelivery.net/a/b/public', loose);
    const message = shownMediaMessage({ kind: 'image', url: loose, name: '' }, now)!;
    assert.deepEqual(message.payload.media, { kind: 'image', url: 'https://imagedelivery.net/a/b/public', name: '' });
    assert.deepEqual(parseCallMessage({ type: 'shown-media', payload: { kind: 'image', url: loose, name: '', sentAt: 'now' } })?.payload, { media: { kind: 'image', url: 'https://imagedelivery.net/a/b/public', name: '' }, sentAt: 'now' });
  }
  assert.equal(showableUrl('image', 'https://imagedelivery.net./a/b'), null, 'trailing dot');
  assert.equal(showableUrl('video', 'https://x.cloudflarestream.com./tok/iframe'), null, 'trailing dot');
  for (const url of ['http://imagedelivery.net/a/b/c', 'https://imagedelivery.net.evil.example/a', 'https://evil.example/imagedelivery.net', 'https://user@imagedelivery.net/a', 'https://imagedelivery.net:8443/a', 'javascript:alert(1)', 'not a url', '']) {
    assert.equal(showableUrl('image', url), null, url);
  }
  for (const url of ['https://cloudflarestream.com.evil.example/x', 'https://evilcloudflarestream.com/x', 'http://customer-x.cloudflarestream.com/x']) {
    assert.equal(showableUrl('video', url), null, url);
  }
  assert.equal(showableUrl('image', `https://imagedelivery.net/${'a'.repeat(SHOWN_MEDIA_URL_MAX_LENGTH)}`), null, 'too long');
  assert.equal(shownMediaMessage({ kind: 'image', url: 'https://evil.example/a.png', name: 'Row' }), null);

  const valid = callPayload(shownMediaMessage({ kind: 'image', url: IMAGE_URL, name: 'Row' }, now)!);
  const sent = (payload: Record<string, unknown>) => parseCallMessage({ type: 'shown-media', payload });
  assert.ok(sent(valid));
  assert.equal(sent({ ...valid, url: 'https://evil.example/a.png' }), null);
  assert.equal(sent({ ...valid, url: IMAGE_URL.replace('https', 'http') }), null);
  assert.equal(sent({ ...valid, kind: 'video' }), null, 'an image link sent as a video');
  assert.equal(sent({ ...valid, kind: 'external' }), null);
  assert.equal(sent({ ...valid, name: 'x'.repeat(SHOWN_MEDIA_NAME_MAX_LENGTH + 1) }), null);
  assert.equal(sent({ ...valid, url: `${IMAGE_URL}&pad=${'a'.repeat(SHOWN_MEDIA_URL_MAX_LENGTH)}` }), null);
  assert.equal(sent({ ...valid, name: 3 }), null);
  const { sentAt: _sentAt, ...noTime } = valid;
  assert.equal(sent(noTime), null);
  // #582's message is gone: a client on this version ignores it.
  assert.equal(parseCallMessage({ type: 'exercise-demo', payload: { name: 'Row', notes: '', mediaId: 'media-asset:1', mediaKind: 'image', sentAt: 'now' } }), null);
});

test('telestration marks round-trip on a 1/10000 grid', () => {
  const shapes: LiveShape[] = [
    { tool: 'arrow', colour: red, from: { x: 0.25, y: 0.5 }, to: { x: 0.123456, y: 0.987654 } },
    { tool: 'ellipse', colour: yellow, from: { x: 0, y: 0 }, to: { x: 1, y: 1 } },
    { tool: 'pen', colour: red, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.3 }] },
  ];
  const message = telestrationMessage(shapes, now);
  assert.deepEqual(message.payload.shapes[0], { tool: 'arrow', colour: red, from: { x: 0.25, y: 0.5 }, to: { x: 0.1235, y: 0.9877 } });
  assert.equal(typeof callPayload(message).shapes, 'string');
  assert.deepEqual(parseCallMessage(overTheWire(message)), message);

  const cleared = telestrationMessage([], now);
  assert.deepEqual(parseCallMessage(overTheWire(cleared))?.payload, { shapes: [], sentAt: now.toISOString() });
});

test('telestration clamps to the frame, keeps known colours, the newest marks and short strokes', () => {
  const outside = telestrationMessage([{ tool: 'line', colour: '#123456', from: { x: -0.5, y: 2 }, to: { x: Number.NaN, y: 0.5 } }], now);
  assert.deepEqual(outside.payload.shapes[0], { tool: 'line', colour: red, from: { x: 0, y: 1 }, to: { x: 0, y: 0.5 } });

  const many = Array.from({ length: 20 }, (_, index): LiveShape => ({ tool: 'line', colour: red, from: { x: index / 100, y: 0 }, to: { x: 1, y: 1 } }));
  const kept = telestrationMessage(many, now).payload.shapes;
  assert.equal(kept.length, TELESTRATION_MAX_SHAPES);
  assert.equal((kept[0] as Exclude<LiveShape, { tool: 'pen' }>).from.x, 0.08);

  const scribble = Array.from({ length: 500 }, (_, index) => ({ x: index / 499, y: 0.5 }));
  const stroke = telestrationMessage([{ tool: 'pen', colour: red, points: scribble }], now).payload.shapes[0] as Extract<LiveShape, { tool: 'pen' }>;
  assert.equal(stroke.points.length, TELESTRATION_MAX_PEN_POINTS);
  assert.deepEqual(stroke.points[0], { x: 0, y: 0.5 });
  assert.deepEqual(stroke.points.at(-1), { x: 1, y: 0.5 });
  assert.deepEqual(thinPoints(scribble.slice(0, 3)), scribble.slice(0, 3));

  // Twelve full strokes stay well inside what a receiver accepts.
  const full = telestrationMessage(Array.from({ length: TELESTRATION_MAX_SHAPES }, () => ({ tool: 'pen' as const, colour: red, points: scribble })), now);
  assert.equal(decodeShapes(String(callPayload(full).shapes))?.length, TELESTRATION_MAX_SHAPES);
});

test('a received telestration set out of bounds is ignored whole', () => {
  const sent = (shapes: unknown) => parseCallMessage({ type: 'telestration', payload: { shapes: typeof shapes === 'string' ? shapes : JSON.stringify(shapes), sentAt: 'now' } });
  assert.ok(sent([['a', 0, 0, 0, 10000, 10000]]));
  assert.equal(sent([['a', 0, 0, 0, 10001, 10000]]), null, 'past the frame edge');
  assert.equal(sent([['a', 0, -1, 0, 1, 1]]), null, 'negative');
  assert.equal(sent([['a', 0, 0.5, 0, 1, 1]]), null, 'off the grid');
  assert.equal(sent([['a', 3, 0, 0, 1, 1]]), null, 'unknown colour');
  assert.equal(sent([['t', 0, 0, 0, 1, 1]]), null, 'unknown tool');
  assert.equal(sent([['l', 0, 0, 0, 1, 1, 2, 2]]), null, 'a line has two ends');
  assert.equal(sent([['p', 0, 0, 0, 1]]), null, 'half a point');
  assert.equal(sent([['p', 0, ...Array.from({ length: (TELESTRATION_MAX_PEN_POINTS + 1) * 2 }, () => 5)]]), null, 'too many points');
  assert.equal(sent(Array.from({ length: TELESTRATION_MAX_SHAPES + 1 }, () => ['l', 0, 0, 0, 1, 1])), null, 'too many marks');
  assert.equal(sent('['.repeat(20_000)), null, 'too long');
  assert.equal(sent('not json'), null);
  assert.equal(sent({ shapes: [] }), null, 'not a list');
  assert.equal(parseCallMessage({ type: 'telestration', payload: { shapes: [], sentAt: 'now' } }), null, 'not a string');
});

test('the frame sits letterboxed with contain and overflowing with cover', () => {
  // A portrait phone camera (720×1280) in the Cockpit's landscape tile (800×600).
  assert.deepEqual(frameRect({ width: 800, height: 600 }, { width: 720, height: 1280 }, 'contain'), { left: 231.25, top: 0, width: 337.5, height: 600 });
  assert.deepEqual(frameRect({ width: 800, height: 600 }, { width: 720, height: 1280 }, 'cover'), { left: 0, top: -411.1111111111111, width: 800, height: 1422.2222222222222 });
  assert.equal(frameRect({ width: 800, height: 600 }, { width: 0, height: 0 }, 'contain'), null, 'no frame yet');
  assert.equal(frameRect({ width: 0, height: 600 }, { width: 720, height: 1280 }, 'contain'), null, 'not laid out');
});

test('a mark drawn in the Cockpit lands on the same frame pixel on the phone, in either orientation', () => {
  const frame = { width: 720, height: 1280 };
  const coach = frameRect({ width: 800, height: 600 }, frame, 'contain')!;
  // The coach clicks the client's knee, 40% across and 70% down the picture.
  const click = { x: coach.left + 0.4 * coach.width, y: coach.top + 0.7 * coach.height };
  const sent = toFrame(click, coach);
  assert.deepEqual(sent, { x: 0.4, y: 0.7 });
  for (const phone of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    const rect = frameRect(phone, frame, 'contain')!;
    const shown = toElement(sent, rect);
    // The phone's screen point maps back to the same pixel of the 720×1280 frame.
    assert.deepEqual({ x: Math.round((shown.x - rect.left) / rect.width * frame.width), y: Math.round((shown.y - rect.top) / rect.height * frame.height) }, { x: 288, y: 896 });
  }
  // The same when the coach shows the video cropped (cover).
  const cropped = frameRect({ width: 800, height: 600 }, frame, 'cover')!;
  const sameKnee = toElement({ x: 0.4, y: 0.7 }, cropped);
  assert.deepEqual(toFrame(sameKnee, cropped), { x: 0.4, y: 0.7 });
});

test('a click in the letterbox clamps to the frame edge, and a tap is not a mark', () => {
  const rect = frameRect({ width: 800, height: 600 }, { width: 720, height: 1280 }, 'contain')!;
  assert.deepEqual(toFrame({ x: 10, y: -20 }, rect), { x: 0, y: 0 });
  assert.deepEqual(toFrame({ x: 790, y: 700 }, rect), { x: 1, y: 1 });
  assert.equal(isLiveMark({ tool: 'arrow', colour: red, from: { x: 0.5, y: 0.5 }, to: { x: 0.505, y: 0.5 } }, rect), false);
  assert.equal(isLiveMark({ tool: 'arrow', colour: red, from: { x: 0.5, y: 0.5 }, to: { x: 0.6, y: 0.5 } }, rect), true);
  assert.equal(isLiveMark({ tool: 'pen', colour: red, points: [{ x: 0.5, y: 0.5 }] }, rect), true);
});

test('Show on call and the Show search use the primary managed demo, never an external link', () => {
  const snapshot = (over: Record<string, unknown>) => ({ exerciseMediaStableId: 'em', mediaAssetStableId: 'media-asset:a', mediaType: 'image', isPrimary: false, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null, ...over });
  assert.deepEqual(demoMedia({ exerciseMedia: [snapshot({ mediaAssetStableId: 'media-asset:still' }), snapshot({ mediaAssetStableId: 'media-asset:clip', mediaType: 'video', isPrimary: true, displayOrder: 1 })] as never }), { id: 'media-asset:clip', kind: 'video' });
  assert.deepEqual(demoMedia({ exerciseMedia: [snapshot({ mediaType: 'animation' })] as never }), { id: 'media-asset:a', kind: 'image' });
  assert.equal(demoMedia({ exerciseMedia: [snapshot({ mediaType: 'external', url: 'https://youtube.com/x' })] as never }), null);
  assert.equal(demoMedia({}), null);

  const exercise = (name: string, demo: boolean) => ({ kind: 'exercise', name, demo: demo ? { id: 'media-asset:x', kind: 'image' } : null }) as LedgerNode;
  const nodes = [exercise('Squat', true), { kind: 'group', children: [exercise('Row', true), exercise('Plank', false), exercise('Squat', true)] } as unknown as LedgerNode];
  assert.deepEqual(demoNames(nodes), ['Squat', 'Row']);
});

test('the demo player loops muted with no controls, so it never talks over the call', () => {
  const url = new URL(demoPlayerUrl('https://customer-x.cloudflarestream.com/token123/iframe?autoplay=true'));
  assert.equal(url.pathname, '/token123/iframe');
  assert.equal(url.searchParams.get('loop'), 'true');
  assert.equal(url.searchParams.get('muted'), 'true');
  assert.equal(url.searchParams.get('autoplay'), 'true');
  assert.equal(url.searchParams.get('controls'), 'false');
});

test('the Show search lists active Exercises with a managed demo, by name or alias, name matches first', () => {
  const entry = (canonicalName: string, over: Record<string, unknown> = {}) => ({ stableId: canonicalName, canonicalName, isActive: true, tags: [], aliases: [], media: [], demo: { id: `media-asset:${canonicalName}`, kind: 'image' as const }, ...over });
  const list = showableExercises({ version: 'v1', exercises: [
    entry('Goblet squat', { demo: { id: 'media-asset:g', kind: 'video' } }),
    entry('Split squat'),
    entry('Bodyweight row', { aliases: ['Inverted row', 'squat-free pull'] }),
    entry('Squat jump'),
    entry('Box squat', { demo: null }),
    entry('Back squat', { isActive: false }),
  ] });
  assert.deepEqual(list.map((item) => item.name), ['Goblet squat', 'Split squat', 'Bodyweight row', 'Squat jump']);
  assert.deepEqual(searchShowable(list, ' SQUAT ').map((item) => item.name), ['Squat jump', 'Bodyweight row', 'Goblet squat', 'Split squat']);
  assert.deepEqual(searchShowable(list, 'inverted').map((item) => item.name), ['Bodyweight row']);
  assert.deepEqual(searchShowable(list, '  '), []);
  assert.equal(searchShowable(list, 'squat', 2).length, 2);
});

test('Show keeps linked framing, same-name video and 3D choices, and exact motion IDs above partial matches', () => {
  const linked = { kind: 'anatomy', motionId: 'hip-ir', cameraPreset: 'front', defaultPhase: 'Hold' } as const;
  const list = withAnatomyMotions([
    { name: 'Hip drill', aliases: ['Hip rotation'], demo: linked },
    { name: 'Side bridge', aliases: [], demo: { kind: 'video', id: 'clip' } },
  ], [
    { id: 'hip-ir', name: 'Seated Hip IR', recommended_views: ['side_right'] },
    { id: 'side-bridge', name: 'Side Bridge', recommended_views: ['front'] },
    { id: 'kneeling-side-bridge', name: 'Side Bridge', recommended_views: ['top'] },
  ]);
  for (const query of ['hip-ir', 'seated hip', 'hip rotation']) {
    assert.deepEqual(searchShowable(list, query).map((entry) => entry.demo), [linked]);
  }
  assert.deepEqual(searchShowable(list, 'side bridge').map((entry) => entry.demo.kind), ['video', 'anatomy', 'anatomy']);
  assert.deepEqual(searchShowable(list, 'kneeling side-bridge', 1)[0].demo,
    { kind: 'anatomy', motionId: 'kneeling-side-bridge', cameraPreset: 'top' });
});

test('a library demo is signed through the media proxies, and any failure reads as not published', async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    asked.push(input);
    if (input.endsWith('/playback')) return Response.json({ playback: { iframeUrl: 'https://customer-x.cloudflarestream.com/tok/iframe' } });
    if (input.includes('staged')) return Response.json({ error: 'Managed Media Asset not found' }, { status: 404 });
    return Response.json({ preview: { url: 'https://imagedelivery.net/h/i/public?sig=1' } });
  });
  assert.equal(await signedDemoUrl({ id: 'media-asset:clip', kind: 'video' }), 'https://customer-x.cloudflarestream.com/tok/iframe');
  assert.equal(await signedDemoUrl({ id: 'media-asset:still', kind: 'image' }), 'https://imagedelivery.net/h/i/public?sig=1');
  await assert.rejects(signedDemoUrl({ id: 'media-asset:staged', kind: 'image' }), /may not be published yet/);
  assert.deepEqual(asked, ['/api/media-assets/media-asset%3Aclip/playback', '/api/media-assets/media-asset%3Astill/preview', '/api/media-assets/media-asset%3Astaged/preview']);
});

test('an image for the call is reserved, uploaded, then signed, asking again once while Cloudflare finishes', async (t) => {
  const asked: string[] = [];
  let unfinished = 1;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${input}`);
    if (init?.method === 'POST') return Response.json({ imageId: 'img-1', uploadUrl: 'https://upload.imagedelivery.net/x' }, { status: 201 });
    if (unfinished-- > 0) return Response.json({ error: 'The image has not finished uploading' }, { status: 409 });
    return Response.json({ url: 'https://imagedelivery.net/h/img-1/public?sig=2', expiresAt: 1 });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const uploads: string[] = [];
  const file = new File([new Uint8Array(4)], 'board.png', { type: 'image/png' });
  const shown = uploadCallImage('live-session-1', file, async ({ url }) => { uploads.push(url); });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  assert.equal(await shown, 'https://imagedelivery.net/h/img-1/public?sig=2');
  assert.deepEqual(uploads, ['https://upload.imagedelivery.net/x']);
  assert.deepEqual(asked, ['POST /api/live-sessions/live-session-1/images', 'GET /api/live-sessions/live-session-1/images/img-1', 'GET /api/live-sessions/live-session-1/images/img-1']);

  assert.equal(callImageProblem(file), null);
  assert.match(callImageProblem(new File([new Uint8Array(1)], 'a.svg', { type: 'image/svg+xml' }))!, /not an image this app can send/);
  assert.match(callImageProblem(new File([new Uint8Array(11 * 1024 * 1024)], 'big.png', { type: 'image/png' }))!, /up to 10 MB/);
});

test('the frame tray keeps the newest frames', () => {
  const frame = (timeMs: number): LiveFrame => ({ timeMs, width: 1280, height: 720, image: new Blob(), thumb: `blob:test-${timeMs}` });
  let tray: LiveFrame[] = [];
  for (let index = 0; index < LIVE_TRAY_MAX + 3; index += 1) tray = addToTray(tray, frame(index));
  assert.equal(tray.length, LIVE_TRAY_MAX);
  assert.equal(tray[0].timeMs, 3);
  assert.equal(tray.at(-1)!.timeMs, LIVE_TRAY_MAX + 2);
});

test('a retry after a failed upload skips the stills that already landed', async (t) => {
  const posted: string[] = [];
  const uploaded: string[] = [];
  let failSecond = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    posted.push(url);
    // The Worker lists every image as outstanding until /uploaded checks them.
    return Response.json(url.includes('/uploaded') ? { message: {} } : { message: {}, uploads: [{ position: 0, url: 'https://upload/0' }, { position: 1, url: 'https://upload/1' }] });
  });
  class FakeXhr {
    status = 0; url = ''; upload = {}; timeout = 0;
    onload?: () => void; onerror?: () => void;
    open(_method: string, url: string) { this.url = url; }
    send() {
      queueMicrotask(() => {
        if (this.url.endsWith('/1') && failSecond) { failSecond = false; this.onerror?.(); return; }
        uploaded.push(this.url); this.status = 200; this.onload?.();
      });
    }
  }
  const original = globalThis.XMLHttpRequest;
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
  t.after(() => { (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = original; });

  const still = (name: string) => ({ file: new File(['x'], name, { type: 'image/jpeg' }), width: 1280, height: 720, sourceTimeMs: 0 });
  const stills = [still('a.jpg'), still('b.jpg')];
  const job = await startLiveStills('client@example.com', stills, 'Knees out', false, { messageId: 'm1', revision: 1, content: EMPTY_DRAFT });
  await assert.rejects(uploadLiveStills(job));
  await uploadLiveStills(job);
  assert.deepEqual(uploaded, ['https://upload/0', 'https://upload/1'], 'each one-time URL is used once');
  assert.equal(posted.filter((url) => url.includes('/uploaded')).length, 1);
  assert.equal(posted.filter((url) => !url.includes('/uploaded')).length, 1, 'the reply is stored once');
});

test('marks land on the client video with nothing shown, on a shown image only once the coach draws on it, never on a demo video, and nowhere until a change reaches the client', () => {
  const image = { kind: 'image' as const, url: 'https://imagedelivery.net/h/i/public', name: '' };
  const video = { kind: 'video' as const, url: 'https://customer-x.cloudflarestream.com/t/iframe', name: 'Split squat' };
  assert.equal(drawSurface(null, false, true), 'video');
  assert.equal(drawSurface(null, true, true), 'video', 'a stale flag after a Hide still draws on the video');
  assert.equal(drawSurface(image, false, true), null);
  assert.equal(drawSurface(image, true, true), 'image');
  assert.equal(drawSurface(video, false, true), null);
  assert.equal(drawSurface(video, true, true), null);
  assert.equal(drawSurface(null, false, false), null, 'a Hide that has not arrived: the client may still see the still');
  assert.equal(drawSurface(image, true, false), null, 'a show that has not arrived: the client still sees the old picture');
});

test("only the running call's frames can be shown on it; an earlier call's stay for mark up", () => {
  assert.equal(trayIsLive('live-2', 'live-2'), true);
  assert.equal(trayIsLive('live-1', 'live-2'), false);
  assert.equal(trayIsLive(null, 'live-2'), false);
  assert.equal(trayIsLive(null, null), false);
});

test('live stage aspect ratio helpers preserve valid dimensions, handle track swaps, report orientation, and place dropdowns in view', () => {
  assert.equal(validStageAspect(undefined), null);
  assert.equal(validStageAspect(0), null);
  assert.equal(validStageAspect(-1), null);
  assert.equal(validStageAspect(Number.NaN), null);
  assert.equal(validStageAspect(0.5), 0.5);
  assert.equal(validStageAspect(2.4), 2.4);

  assert.equal(aspectFromDimensions(1280, 720), 16 / 9);
  assert.equal(aspectFromDimensions(720, 1280), 9 / 16);
  assert.equal(aspectFromDimensions(720, 1440), 0.5);
  assert.equal(aspectFromDimensions(2560, 1080), 2560 / 1080);
  assert.equal(aspectFromDimensions(0, 720), null);
  assert.equal(aspectFromDimensions(1280, Number.POSITIVE_INFINITY), null);

  assert.equal(aspectFromVideoTrack({ getSettings: () => ({ width: 1920, height: 1080 }) }), 16 / 9);
  assert.equal(aspectFromVideoTrack({ getSettings: () => ({ aspectRatio: 4 / 3 }) }), 4 / 3);
  assert.equal(aspectFromVideoTrack({ getSettings: () => { throw new Error('unavailable'); } }), null);
  assert.equal(aspectFromVideoTrack(null), null);

  const portraitTrack = { getSettings: () => ({ width: 720, height: 1280 }) };
  const landscapeVideo = { videoWidth: 1280, videoHeight: 720 };
  assert.equal(readRemoteVideoAspect(landscapeVideo, portraitTrack), 16 / 9, 'decoded video wins by default');
  assert.equal(readRemoteVideoAspect(landscapeVideo, portraitTrack, { preferTrack: true }), 9 / 16, 'new track wins before first frame decodes');

  const streamOnlyVideo = { videoWidth: 0, videoHeight: 0, srcObject: { getVideoTracks: () => [portraitTrack] } };
  assert.equal(readRemoteVideoAspect(streamOnlyVideo, null), 9 / 16, 'falls back to srcObject video track');
  assert.equal(readRemoteVideoAspect({ videoWidth: 0, videoHeight: 0 }, null), null);

  assert.equal(stageOrientation(16 / 9), 'landscape');
  assert.equal(stageOrientation(1), 'landscape');
  assert.equal(stageOrientation(9 / 16), 'portrait');

  assert.deepEqual(
    dropdownPlacement({ left: 100, top: 80, bottom: 112, width: 260 }, { width: 1440, height: 600 }),
    { placement: 'below', left: 100, width: 260, top: 118, maxHeight: 288 },
  );
  assert.deepEqual(
    dropdownPlacement({ left: 20, top: 270, bottom: 302, width: 320 }, { width: 560, height: 340 }),
    { placement: 'above', left: 20, width: 320, bottom: 76, maxHeight: 256 },
  );
  assert.deepEqual(
    dropdownPlacement({ left: 450, top: 60, bottom: 92, width: 240 }, { width: 560, height: 170 }),
    { placement: 'below', left: 312, width: 240, top: 98, maxHeight: 64 },
  );
  assert.deepEqual(
    dropdownPlacement({ left: 10, top: 200, bottom: 232, width: 200 }, { width: 560, height: 450 }),
    { placement: 'below', left: 10, width: 200, top: 238, maxHeight: 204 },
  );
  assert.deepEqual(
    dropdownPlacement({ left: 10, top: 300, bottom: 332, width: 200 }, { width: 560, height: 450 }),
    { placement: 'above', left: 10, width: 200, bottom: 156, maxHeight: 286 },
  );

  const clip = { left: 0, right: 1000, top: 100, bottom: 400 };
  assert.equal(anchorInClip({ left: 600, right: 900, top: 200, bottom: 232, width: 300, height: 32 }, clip), true);
  assert.equal(anchorInClip({ left: 600, right: 900, top: 60, bottom: 92, width: 300, height: 32 }, clip), false, 'scrolled above clip');
  assert.equal(anchorInClip({ left: 600, right: 900, top: 410, bottom: 442, width: 300, height: 32 }, clip), false, 'scrolled below clip');
  assert.equal(anchorInClip({ left: 600, right: 600, top: 200, bottom: 232, width: 0, height: 32 }, clip), false, 'zero-size row');
});
