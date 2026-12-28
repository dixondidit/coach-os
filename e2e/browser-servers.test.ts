import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webServersFor } from '../playwright.config';

const reuse = 'e2e/workout-reuse.smoke.spec.ts';
const performance = 'e2e/exercise-library-performance.smoke.spec.ts';
const messages = 'e2e/client-communication.smoke.spec.ts';
const contract = 'e2e/media-contract.smoke.spec.ts';

function ports(...args: string[]) {
  return webServersFor(args).map(server => new URL(server.url).port).sort();
}

test('focused runs keep the proxy and its upstream and start only the needed media profiles', () => {
  assert.deepEqual(ports(reuse, performance), ['4321', '4322', '4324']);
  assert.deepEqual(ports(messages, '-g', 'inbox'), ['4321', '4322', '4323', '4324']);
  assert.deepEqual(ports(contract), ['4321', '4322', '4324', '4325']);
  assert.deepEqual(ports(reuse, messages), ports(messages));
});

test('mixed, unfiltered and ambiguous selections keep all required profiles', () => {
  for (const args of [[], [messages, contract], [reuse, 'media.*'], ['--grep', reuse], ['--last-failed']]) {
    assert.deepEqual(ports(...args), ['4321', '4322', '4323', '4324', '4325'], args.join(' '));
  }
});
