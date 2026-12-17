import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { AudioMiddleware } from '@cloudflare/realtimekit-react';
import { startClientMicMix } from '../src/lib/liveMicMix';

const worklet = readFileSync(new URL('../src/lib/liveMicMix.worklet.js', import.meta.url), 'utf8');

test('the mic mix aligns the original with the filtered impulse across render blocks', () => {
  for (const [sampleRate, lag] of [[48000, 1919], [44100, 1763]]) {
    // Stand in for v1 with a half-amplitude impulse at its measured output delay.
    class Filter {
      offset = 0;
      process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
        const channel = outputs[0][0];
        if (this.offset <= lag && lag < this.offset + channel.length) channel[lag - this.offset] = 0.5;
        this.offset += channel.length;
        return true;
      }
    }
    let Processor = Filter;
    runInNewContext(`(() => { ${worklet}\nregisterProcessor('test', Filter); })()`, {
      sampleRate, Filter, registerProcessor: (_: string, wrapped: typeof Filter) => { Processor = wrapped; },
    });
    const processor = new Processor();
    const output = new Float32Array(4096);
    for (let offset = 0; offset < output.length; offset += 128) {
      const input = new Float32Array(128);
      if (offset === 0) input[0] = 1;
      processor.process([[input]], [[output.subarray(offset, offset + 128)]]);
    }
    const expected = new Float32Array(output.length);
    expected[lag] = 0.6; // 80% of the filtered impulse plus 20% of the original.
    assert.deepEqual(output, expected);
  }
});

function microphone(t: TestContext) {
  const listeners = new Set<() => void>();
  const added: AudioMiddleware[] = [];
  const removed: AudioMiddleware[] = [];
  const self = {
    audioEnabled: true,
    on: (_: string, listen: () => void) => listeners.add(listen),
    off: (_: string, listen: () => void) => listeners.delete(listen),
    async addAudioMiddleware(mix: AudioMiddleware) {
      added.push(mix);
      return { success: true, message: '' };
    },
    async removeAudioMiddleware(mix: AudioMiddleware) {
      removed.push(mix);
      return { success: true, message: '' };
    },
  };

  let disposed = 0;
  class Worklet {
    onprocessorerror?: () => void;
    port = {
      onmessage: (_: { data: { type: string } }) => {},
      postMessage: ({ type }: { type: string }) => {
        if (type === 'init') this.port.onmessage({ data: { type: 'ready' } });
        if (type === 'dispose') disposed++;
      },
      close() {},
    };
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: Worklet });
  t.after(() => { Reflect.deleteProperty(globalThis, 'AudioWorkletNode'); });
  return { self, added, removed, listeners, Worklet, disposed: () => disposed };
}

test('leaving during the model download cancels setup without touching the microphone', async (t) => {
  const mic = microphone(t);
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: RequestInit) => {
    if (signal) signals.push(signal);
    return new Response('fixture');
  });
  const stop = startClientMicMix(mic.self);
  stop?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(mic.added.length, 0);
  assert.equal(mic.removed.length, 0);
});

test('a muted client gets one filter on unmute and processor failure restores the normal mic', async (t) => {
  const mic = microphone(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('fixture'));
  const stop = startClientMicMix(mic.self);
  t.after(() => stop?.());
  mic.self.audioEnabled = false;
  await t.waitFor(() => assert.equal(mic.listeners.size, 1));
  assert.equal(mic.added.length, 0);
  mic.self.audioEnabled = true;
  mic.listeners.forEach(listener => listener());
  assert.equal(mic.listeners.size, 0);
  assert.equal(mic.added.length, 1);
  const context = { state: 'running', audioWorklet: { async addModule() {} } } as unknown as AudioContext;
  await mic.added[0](context);
  const replacement = await mic.added[0](context);
  assert.equal(mic.disposed(), 1);
  assert.ok(replacement instanceof mic.Worklet);
  replacement.onprocessorerror?.();
  assert.equal(mic.disposed(), 2);
  assert.deepEqual(mic.removed, mic.added);
  assert.equal(mic.self.audioEnabled, true);
});
