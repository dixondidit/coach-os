import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCoachDefaults } from '../lib/coachDefaults';

applyCoachDefaults();

type ChildSpec = { name: string; command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv };

export async function superviseSessionProcesses(specs: ChildSpec[]): Promise<number> {
  const children = new Set<ChildProcess>();
  let stopping = false;
  let resolveExit!: (code: number) => void;
  let resultCode = 0;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });

  const stop = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (stopping) return;
    stopping = true;
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onSigint = () => stop('SIGINT');
  const onSigterm = () => stop('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  const finish = (code: number) => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    resolveExit(code);
  };

  for (const spec of specs) {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      // Give each service its own process group. Terminal signals reach this
      // supervisor only, which lets the worker finish an in-flight FFmpeg or
      // provider operation after we signal the worker process itself.
      detached: process.platform !== 'win32',
      env: { ...process.env, ...spec.env },
      stdio: 'inherit',
    });
    children.add(child);
    child.once('error', (error) => {
      children.delete(child);
      console.error(`[sessions:${spec.name}] failed to start:`, error);
      resultCode = 1;
      stop();
      if (children.size === 0) finish(resultCode);
    });
    child.once('exit', (code, signal) => {
      children.delete(child);
      if (!stopping) {
        console.error(`[sessions:${spec.name}] exited unexpectedly (${signal || code || 0}); stopping the other process.`);
        resultCode = code && code !== 0 ? code : 1;
        stop();
      }
      if (code && code !== 0) resultCode = code;
      if (children.size === 0) finish(resultCode);
    });
  }
  return exited;
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const packageDir = resolve(dirname(scriptPath), '../..');
  const configuredDataDir = process.env.COACH_OS_SESSION_DATA_DIR || join(packageDir, '.session-data');
  const dataDir = isAbsolute(configuredDataDir) ? configuredDataDir : resolve(packageDir, configuredDataDir);
  const sharedEnv = { COACH_OS_SESSION_DATA_DIR: dataDir };
  const port = process.env.COACH_OS_SESSION_PORT || '4322';
  const code = await superviseSessionProcesses([
    {
      name: 'web',
      command: process.execPath,
      args: [join(packageDir, 'node_modules/astro/bin/astro.mjs'), 'dev', '--port', port, '--host', '127.0.0.1'],
      cwd: packageDir,
      // Astro otherwise detaches dev servers when it detects an agent parent,
      // which would make the supervisor mistake a successful detach for exit.
      env: { ...sharedEnv, ASTRO_DEV_BACKGROUND: '1' },
    },
    {
      name: 'worker',
      command: process.execPath,
      args: ['--import', 'tsx', join(packageDir, 'src/scripts/process-session-jobs.ts')],
      cwd: packageDir,
      env: sharedEnv,
    },
  ]);
  process.exitCode = code;
}
