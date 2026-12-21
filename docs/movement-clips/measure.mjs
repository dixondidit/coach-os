// Run from the repository root with node --import tsx docs/movement-clips/measure.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { parseRealtimeTranscriptCsv } from '../../tools/coach-os/src/lib/liveSessionTranscript.ts';

const url = new URL('trial.html', import.meta.url).href;
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const coach = await browser.newPage();
const tablet = await browser.newPage({ viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true });
const errors = [];
for (const page of [coach, tablet]) {
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  page.on('request', request => assert.ok(request.url() === url || request.url().startsWith('blob:')));
}

// Use a scripted participant and Chromium's synthetic devices for the coach.
await tablet.addInitScript(() => {
  window.requests = 0;
  navigator.mediaDevices.getUserMedia = async options => {
    if (options.audio) throw new Error('Unexpected microphone request');
    window.requests++;
    const source = document.createElement('canvas');
    source.width = 960;
    source.height = 540;
    const context = source.getContext('2d');
    function draw() {
      const t = Date.now() - window.zero;
      const pulse = at => t > at && t < at + 1800 ? Math.sin((t - at) * Math.PI / 1800) : 0;
      const bend = 140 * pulse(1000);
      const gesture = 130 * pulse(4200);
      const foot = 22 * pulse(9000);
      const reach = 260 * pulse(12200);
      context.fillStyle = '#dce7e1';
      context.fillRect(0, 0, 960, 540);
      function line(color, width, x, y, endX, endY) {
        context.strokeStyle = color;
        context.lineWidth = width;
        context.lineCap = 'round';
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(endX, endY);
        context.stroke();
      }
      // Conversational gestures include a shift in the chair.
      context.save();
      context.translate(130 * pulse(4200), 0);
      // The lower edge cuts off the feet. Only a small ankle shift is visible.
      for (const side of [-1, 1]) {
        line('#29384b', 47, 480, 320 + bend, 480 + side * (66 + foot), 545);
        line('#85553c', 34, 480 + side * 48, 186 + bend, 480 + side * (90 + gesture + reach / 3), 324 + bend - reach);
      }
      line('#14655c', 126, 480, 188 + bend, 480, 292 + bend);
      line('#85553c', 87, 480, 94 + bend, 480, 97 + bend);
      context.restore();
      if ([1700, 13000].some(at => t >= at && t < at + 500)) {
        context.fillStyle = '#ff0000';
        context.fillRect(0, 0, 64, 64);
      }
    }
    draw();
    setInterval(draw, 40);
    return source.captureStream(25);
  };
});

async function pair(mode, deny = false) {
  await Promise.all([coach.goto(url), tablet.goto(url)]);
  assert.equal(await coach.inputValue('#mode'), 'notes');
  await coach.selectOption('#mode', mode);
  await coach.click('#invite');
  await coach.waitForSelector('#copy:enabled');
  await tablet.fill('#offer', await coach.inputValue('#out'));
  await tablet.click('#join');
  await tablet.waitForSelector('#copy:enabled');
  await coach.fill('#answer', await tablet.inputValue('#out'));
  await coach.click('#connect');
  await tablet.waitForSelector('#allow:visible');
  assert.equal(await tablet.evaluate(() => requests), 0);
  assert.equal(await coach.evaluate(() => ring.length), 0);
  if (deny) {
    await tones(250);
    await tablet.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('No camera'));
    });
  }
  await tablet.click('#allow');
  if (deny) return;
  await coach.waitForFunction(() => video.videoWidth > 0);
  assert.equal(await coach.evaluate(() => video.videoWidth / video.videoHeight), 16 / 9);
  assert.equal(await tablet.evaluate(() => requests), 1);
  for (const page of [tablet, coach]) {
    assert.ok(await page.isVisible('#erase'));
    const status = { notes: /Clips off/, mark: /Quick marks on/, auto: /Auto clips on/ };
    assert.match(await page.innerText('#state'), status[mode]);
    assert.equal(await page.isVisible('#capture'), page === coach && mode === 'mark');
  }
}

// Inject the actual stereo recorder and recovery code only into the throwaway test profile.
const bundle = await build({
  stdin: {
    contents: `
      export { createDualChannelRecorder } from './liveSessionRecorder';
      export { recoverPendingLiveRecordings } from './liveSessionAudioUpload';
    `,
    resolveDir: 'tools/coach-os/src/lib',
  },
  bundle: true, write: false, globalName: 'audioTest',
});
await coach.addInitScript({ content: bundle.outputFiles[0].text + '\nwindow.audioTest = audioTest;' });

async function tones(timesliceMs) {
  return coach.evaluate(async timesliceMs => {
    const ctx = new AudioContext();
    const recorder = audioTest.createDualChannelRecorder({
      liveSessionId: 'synthetic', clientEmail: 'exercise@example.invalid', date: '2026-01-01',
      title: 'Synthetic', recordingRevision: 1, timesliceMs,
    });
    function source(hz) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const destination = ctx.createMediaStreamDestination();
      osc.frequency.value = hz;
      osc.connect(gain).connect(destination);
      osc.start();
      return { track: destination.stream.getAudioTracks()[0], level: gain.gain };
    }
    const left = source(880);
    left.level.value = 0;
    recorder.setCoachTrack(left.track);
    recorder.setClientTrack(source(440).track);
    await recorder.start();
    const zero = Date.now() + 400;
    for (const seconds of [2.1, 13.4]) {
      left.level.setValueAtTime(.7, ctx.currentTime + seconds);
      left.level.setValueAtTime(0, ctx.currentTime + seconds + .4);
    }
    window.stereo = recorder;
    return zero;
  }, timesliceMs);
}

async function recover() {
  await coach.reload();
  return coach.evaluate(async () => {
    let result;
    const recovery = await audioTest.recoverPendingLiveRecordings({
      email: 'exercise@example.invalid', staleRecordingMs: 0,
      fetchFn: async (path, options) => {
        if (!options.method) return Response.json({ recording: { enabled: true, revision: 1 } });
        const form = options.body;
        const ctx = new AudioContext();
        const audio = await ctx.decodeAudioData(await form.get('file').arrayBuffer());
        const left = audio.getChannelData(0);
        const right = audio.getChannelData(1);
        const pulses = [];
        for (let i = 0; i < left.length; i++) {
          if (Math.abs(left[i]) < .28) continue;
          pulses.push(Math.round(i * 1000 / audio.sampleRate));
          i += audio.sampleRate;
        }
        result = {
          origin: Number(form.get('recordingStartedAtMs')), pulses, seconds: audio.duration,
          rightActive: right.slice(-audio.sampleRate / 4).some(sample => Math.abs(sample) > .3),
        };
        await ctx.close();
        return Response.json({ sessionId: 'synthetic' });
      },
    });
    if (recovery.uploaded.length !== 1 || !result.rightActive) throw new Error('Stereo recovery failed');
    return result;
  });
}

const waitUntil = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms - Date.now())));
const words = ['Bent both knees', 'Reached overhead'];
async function run(mode) {
  await pair(mode);
  const zero = mode === 'mark' ? await tones() : Date.now() + 400;
  await tablet.evaluate(value => window.zero = value, zero);
  // A moving coach demo on the receiving screen must not become evidence.
  await coach.evaluate(value => {
    const demo = document.createElement('canvas');
    demo.width = demo.height = 200;
    demo.style.cssText = 'position:absolute;top:150px;background:white';
    const ctx = demo.getContext('2d');
    ctx.lineWidth = 16;
    ctx.lineCap = 'round';
    setTimeout(() => {
      document.body.append(demo);
      function demonstrate() {
        const t = (Date.now() - value - 7000) / 1400;
        if (t > 1) return demo.remove();
        ctx.clearRect(0, 0, 200, 200);
        ctx.beginPath();
        ctx.arc(100, 45, 15, 0, 2 * Math.PI);
        ctx.moveTo(100, 75);
        ctx.lineTo(100, 185);
        for (const x of [25, 175]) {
          ctx.moveTo(100, 90);
          ctx.lineTo(x, 150 - 115 * Math.sin(Math.PI * t));
        }
        ctx.stroke();
        requestAnimationFrame(demonstrate);
      }
      demonstrate();
    }, value + 7000 - Date.now());
  }, zero);

  let attention = 0;
  for (const [i, at] of [2300, 13600].entries()) {
    await waitUntil(zero + at);
    const before = Date.now();
    if (mode === 'notes') {
      await coach.click('#text');
      await coach.keyboard.type(words[i], { delay: 65 });
      await coach.keyboard.press('Enter');
    } else if (mode === 'mark') {
      await (i ? tablet : coach).keyboard.press('m');
    }
    if (mode !== 'auto') attention += Date.now() - before;
  }
  await waitUntil(zero + 15500);
  await coach.click('#finish');
  await tablet.waitForFunction(() => phase === 'review' && camera.readyState === 'ended');
  if (mode === 'mark') await coach.evaluate(async () => { await stereo.stopAndFinalize(); });
  const moments = await coach.evaluate(async zero => {
    const probe = document.createElement('canvas').getContext('2d');
    return Promise.all(items.map(async item => {
      let flash;
      let bytes = new TextEncoder().encode(item.text).length;
      for (const frame of item.frames) {
        bytes += atob(frame.jpeg.split(',')[1]).length;
        const image = new Image();
        image.src = frame.jpeg;
        await image.decode();
        probe.drawImage(image, 0, 0);
        const [r, g] = probe.getImageData(8, 8, 1, 1).data;
        if (r > 200 && g < 60) flash ??= frame.at;
      }
      return { at: item.at - zero, frames: item.frames.length, bytes, flash };
    }));
  }, zero);
  assert.equal(await coach.locator('#accepted li').count(), 0);
  const reviewStart = Date.now();
  for (const button of await coach.locator('.play:visible').all()) {
    await button.click();
    await button.evaluate(el => new Promise(resolve => {
      const id = setInterval(() => { if (!el.disabled) { clearInterval(id); resolve(); } }, 25);
    }));
  }
  const replay = Date.now() - reviewStart;
  const targets = [[1000, 2800], [9000, 10800], [12200, 14000]];
  const hits = new Set();
  for (const m of moments) {
    // Allow for typing latency when the coach explicitly described a movement.
    const target = targets.findIndex(([a, b]) => m.at >= a && m.at <= b + (mode === 'notes' ? 1200 : 0));
    if (target >= 0) hits.add(target);
  }
  console.log('Missed', targets.length - hits.size, 'false positives', moments.length - hits.size);
  // Script the same decisions in each method. Do not infer what was practiced
  // from a trigger in the prototype. The test knows the fixture's ground truth.
  let rowIndex = 0;
  for (const { at } of moments) {
    const row = coach.locator('article').nth(rowIndex);
    if (at >= 4000 && at < 8500) {
      await row.locator('.discard').click();
      continue;
    }
    if (mode !== 'notes') {
      await row.locator('input').click();
      const observation = at < 4000 ? words[0] : at < 11500 ? 'Ankle shifted' : words[1];
      await coach.keyboard.type(observation, { delay: 65 });
    }
    await row.locator('.primary').click();
    rowIndex++;
  }
  const review = Date.now() - reviewStart;
  console.log(mode, { attention, replay, review, moments, bytes: moments.reduce((sum, m) => sum + m.bytes, 0) });
  assert.ok(moments.every(m => m.at < 7000 || m.at > 8500), 'demo must not create observations');
  if (mode === 'notes') assert.ok(moments.length === 2 && moments.every(m => !m.frames));
  if (mode === 'auto') assert.ok(moments.length, 'motion detector did not fire');
  const first = coach.locator('article').first();
  const accepted = coach.locator('#accepted li');
  assert.equal(await accepted.count(), hits.size);
  await first.locator('input').fill('Observed a partial bend');
  assert.equal(await accepted.count(), hits.size - 1);
  await first.locator('.primary').click();
  assert.equal(await accepted.last().innerText(), 'Observed a partial bend');
  await first.locator('.discard').click();
  assert.equal(await accepted.count(), hits.size - 1);
  await tablet.keyboard.press('Escape');
  await coach.waitForFunction(() => phase === 'closed' && !items.length && !ring.length && !$('items').childElementCount);
  if (mode === 'mark') {
    const { origin, pulses, seconds } = await recover();
    const csv = ['start_time,text', (zero + 1700) / 1000 + ',First', (zero + 13000) + ',Last'].join('\n');
    const turns = parseRealtimeTranscriptCsv(csv, { recordingStartedAtMs: origin });
    assert.equal(turns.length, 2);
    assert.equal(pulses.length, 2);
    assert.equal(moments.length, 2);
    for (const [i, turn] of turns.entries()) {
      const transcript = Math.round(turn.start * 1000);
      const frame = moments[i].flash - origin;
      console.log(turn.text, { transcript, frame, audio: pulses[i], seconds });
      assert.ok(Math.abs(frame - pulses[i]) < 400 && Math.abs(transcript - pulses[i]) < 200);
    }
  }
}

async function interrupt(failure) {
  // Every reconnect goes through a new invitation and an explicit decision.
  await pair('mark', failure === 'denied');
  if (failure !== 'denied') {
    await coach.waitForFunction(() => ring.length > 2);
    await coach.keyboard.press('m');
    await coach.waitForFunction(() => items.length === 1);
    await tones(250);
    if (failure === 'stopped') await tablet.evaluate(() => camera.stop());
    if (failure === 'disconnect') await tablet.evaluate(() => channel.close());
    if (failure === 'expiry') await coach.evaluate(() => start -= duration);
    if (failure === 'sampling') await coach.evaluate(() => {
      canvas.toDataURL = () => { throw new Error('Encoder failure'); };
    });
    if (failure === 'revoke') await tablet.click('#erase');
  }
  for (const page of [coach, tablet]) {
    await page.waitForFunction(() => phase === 'closed' && !items.length && !ring.length &&
      !video.srcObject && (!camera || camera.readyState === 'ended'));
  }
  // Let more audio flush, then reload without finalizing the recorder.
  await coach.waitForTimeout(3900);
  const result = await recover();
  assert.ok(result.seconds > 2.5 && result.pulses.length === 1);
  console.log(failure, 'cleared video, recovered stereo seconds', result.seconds);
}

async function checkCaptures() {
  await pair('mark');
  await tablet.evaluate(() => window.zero = Date.now());
  await coach.keyboard.press('c');
  await tablet.waitForFunction(() => $('state').textContent.includes('Client set'));
  assert.ok(await coach.isDisabled('#source'));
  await coach.waitForTimeout(3300);
  await coach.keyboard.press('m');
  await coach.waitForTimeout(1800);
  await coach.click('#capture');
  await coach.waitForFunction(() => !capture && items.length === 2 && video.srcObject.active);
  assert.ok(await coach.evaluate(() => {
    const mark = items.find(item => !item.kind);
    return mark.at - mark.frames[0].at > 2400 && mark.frames.at(-1).at - mark.at <= 250;
  }));

  await coach.selectOption('#source', 'demo');
  assert.ok(await coach.isDisabled('#capture'));
  await coach.check('#permit');
  await coach.click('#capture');
  await tablet.waitForFunction(() => $('state').textContent.includes('Coach demo'));
  await coach.evaluate(() => window.coachTracks = $('demo').srcObject.getTracks());
  await coach.waitForTimeout(4100);
  await coach.click('#finish');
  await coach.waitForFunction(() => phase === 'review' && coachTracks.every(t => t.readyState === 'ended'));
  assert.ok(!await coach.isChecked('#permit'));
  assert.equal(await coach.locator('article').count(), 3);
  assert.deepEqual(await coach.evaluate(() => items.map(i => i.kind ?? 'mark')), ['set', 'mark', 'demo']);

  // Inspect decoded playback, including the actual sound, independently of labels.
  for (const player of await coach.locator('article video:visible').all()) {
    const result = await player.evaluate(async el => {
      await el.play();
      await new Promise(resolve => el.requestVideoFrameCallback(resolve));
      const tracks = el.captureStream().getTracks().map(t => t.kind).sort();
      el.pause();
      const item = items.find(i => i.player === el);
      if (item.kind === 'demo') {
        const ctx = new AudioContext();
        const audio = await ctx.decodeAudioData(await item.blob.arrayBuffer());
        await ctx.close();
        if (!audio.getChannelData(0).some(value => Math.abs(value) > .01)) throw new Error('Silent coach demo');
      }
      return { kind: item.kind, tracks, seconds: el.duration, bytes: item.blob.size };
    });
    assert.deepEqual(result.tracks, result.kind === 'set' ? ['video'] : ['audio', 'video']);
    assert.ok(Number.isFinite(result.seconds) && result.seconds > 3);
    console.log('Private replay', result);
  }
  const demo = coach.locator('article').last();
  await demo.locator('input').fill('Explained the setup');
  await demo.locator('.primary').click();
  assert.match(await coach.innerText('#accepted'), /^Coach demo/);
  await demo.locator('.discard').click();
  assert.equal(await coach.innerText('#accepted'), '');
  await tablet.keyboard.press('Escape');
  await coach.waitForFunction(() => phase === 'closed' && !items.length && !$('items').childElementCount);
}

async function checkRevocation() {
  await pair('mark');
  await coach.selectOption('#source', 'demo');
  await coach.check('#permit');
  await coach.keyboard.press('c');
  await coach.waitForFunction(() => recordingKind === 'demo');
  await coach.evaluate(() => window.coachTracks = $('demo').srcObject.getTracks());
  await tablet.click('#erase');
  await coach.waitForFunction(() => phase === 'closed' && !capture && !items.length &&
    coachTracks.every(t => t.readyState === 'ended'));

  // In practice mode, cancel while the browser is asking for permission.
  await coach.reload();
  await coach.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      window.grant = () => {
        const stream = document.createElement('canvas').captureStream();
        window.lateTrack = stream.getVideoTracks()[0];
        resolve(stream);
      };
    });
  });
  await coach.click('#practice');
  await coach.waitForFunction(() => ring.length > 1 && !window.grant);
  await coach.selectOption('#source', 'demo');
  await coach.check('#permit');
  await coach.click('#capture');
  await coach.keyboard.press('Escape');
  await coach.evaluate(() => grant());
  assert.ok(await coach.evaluate(() => lateTrack.readyState === 'ended' && !capture && !items.length));
}

try {
  console.log('Chromium', browser.version());
  await checkCaptures();
  await checkRevocation();
  for (const mode of ['mark', 'auto', 'notes']) await run(mode);
  for (const failure of ['denied', 'sampling', 'stopped', 'disconnect', 'expiry', 'revoke']) {
    await interrupt(failure);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
