import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { acquireBrowserSlot } from './support/browser-slot.mjs';

test('worktrees share one browser slot and a killed owner frees it', {
  skip: process.platform !== 'linux', timeout: 10_000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'browser-slot-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, '.config', 'coach-os');
  mkdirSync(config, { recursive: true });
  const lock = join(config, 'serialize-e2e');
  writeFileSync(lock, '');

  function start(worktree) {
    const cwd = join(home, worktree);
    mkdirSync(cwd);
    const module = new URL('./support/browser-slot.mjs', import.meta.url);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { acquireBrowserSlot } from ${JSON.stringify(module.href)};
      acquireBrowserSlot();
      console.log('running');
      process.stdin.resume();
    `], { cwd, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { child, next: async () => (await lines.next()).value };
  }

  const first = start('first');
  assert.equal(await first.next(), 'running');
  const second = start('second');
  assert.match(await second.next(), /Waiting/);
  assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 1);
  first.child.kill('SIGKILL');
  assert.equal(await second.next(), 'running');
  const exited = once(second.child, 'exit');
  second.child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 0);
});

test('an account without the opt-in does not need flock', t => {
  const home = mkdtempSync(join(tmpdir(), 'browser-slot-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(acquireBrowserSlot(home), undefined);
});
