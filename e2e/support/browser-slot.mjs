import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// An opt-in file shared by all checkouts for this Linux account. Keep the
// descriptor open until exit. The kernel releases the lock even after SIGKILL.
export function acquireBrowserSlot(home = homedir()) {
  if (process.platform !== 'linux') return;
  let fd;
  try {
    fd = openSync(join(home, '.config', 'coach-os', 'serialize-e2e'), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  // flock receives a duplicate of our open file description as descriptor 3.
  const options = { stdio: ['ignore', 'ignore', 'inherit', fd] };
  try {
    const attempt = spawnSync('flock', ['-n', '-E', '42', '3'], options);
    if (attempt.error) throw attempt.error;
    if (attempt.status === 42) {
      console.log('[e2e] Waiting for the shared browser slot...');
      execFileSync('flock', ['3'], options);
    } else if (attempt.status !== 0) {
      throw new Error(`flock failed (${attempt.signal ?? attempt.status})`);
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Direct Playwright invocations (including the standalone session suite) load
// their config before starting servers. The fixture runner already owns a slot.
export function acquirePlaywrightSlot() {
  if (process.argv[2] !== 'test' || process.argv.includes('--list')) return;
  // The inherited descriptor stays locked even if the parent exits during startup.
  if (process.env.E2E_BROWSER_SLOT_HELD === '1') return;
  acquireBrowserSlot();
}
