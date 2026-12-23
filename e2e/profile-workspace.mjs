// Manual diagnostic for the built Studio. No latency assertions or CI thresholds.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { email, seed, today } from './support/workspace-fixture.mjs';

const Database = createRequire(new URL('../tools/coach-os/package.json', import.meta.url))('better-sqlite3');
const runs = Number(process.argv[2] ?? 9);
assert(Number.isInteger(runs) && runs > 0, 'Pass a positive number of samples');
const round = n => Math.round(n * 10) / 10;
const print = data => console.log(JSON.stringify(data, (_, value) => typeof value === 'number' ? round(value) : value));
const now = () => performance.now();
const dir = mkdtempSync(join(tmpdir(), 'workspace-profile-'));
Object.assign(process.env, {
  COACH_OS_DB_PATH: join(dir, 'coach.db'), COACH_OS_SESSION_DATA_DIR: join(dir, 'sessions'),
  COACH_OS_CLIENT_FILES_DIR: join(dir, 'clients'), COACH_OS_FOLLOW_UPS_DIR: join(dir, 'follow-ups'),
  COACH_OS_DEFAULTS_ENV: 'none', COACH_DEFAULT_TIME_ZONE: 'UTC', DOTENV_CONFIG_PATH: join(dir, '.env'),
  COACH_OS_SERVICE_ID: 'fixture', COACH_OS_SERVICE_SECRET: 'fixture', ASTRO_NODE_AUTOSTART: 'disabled',
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

// Join browser Resource Timing to the corresponding handler even when requests overlap.
// Instrument only this Node process, leaving the built application untouched.
const context = new AsyncLocalStorage();
const traces = new Map();
const failures = [];
let serial = 0;
function trace(handler) {
  return (req, res) => {
    if (!req.url.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data: blob:");
      return handler(req, res);
    }
    const id = String(++serial);
    const start = now();
    const request = { start, db: 0, remote: [] };
    traces.set(id, request);
    res.setHeader('Server-Timing', `profile;desc="${id}"`);
    res.on('finish', () => { request.server = now() - start; });
    context.run(request, () => handler(req, res));
  };
}

function instrument(workerOrigin) {
  // Include statement preparation and native row materialization, exclude ORM/JSON work.
  const probe = new Database(':memory:');
  const statement = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();
  for (const [prototype, methods] of [[Database.prototype, ['prepare', 'exec']], [statement, ['all', 'get', 'run']]]) {
    for (const method of methods) {
      const original = prototype[method];
      prototype[method] = function (...args) {
        const request = context.getStore();
        if (!request) return original.apply(this, args);
        const start = now();
        try { return original.apply(this, args); }
        finally { request.db += now() - start; }
      };
    }
  }
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input.url ?? input);
    if (url.origin !== workerOrigin) {
      failures.push('Blocked a non-fixture service request');
      throw new Error(failures.at(-1));
    }
    const request = context.getStore();
    const start = now();
    const response = await fetch(input, options);
    request.remote.push({ path: url.searchParams.get('resource') ?? url.pathname.split('/').at(-1),
      start: start - request.start, ms: now() - start });
    return response;
  };
}

// Whole-machine utilization includes Chromium. Keep the Node process and system headroom separate.
function monitor() {
  const cpu = process.cpuUsage();
  const start = now();
  const times = () => cpus().reduce(({ idle, total }, { times }) => ({
    idle: idle + times.idle, total: total + Object.values(times).reduce((a, b) => a + b),
  }), { idle: 0, total: 0 });
  const initial = times();
  let rss = 0, available = Infinity, peakBusy = 0, previous = initial;
  function sample() {
    const current = times();
    if (current.total > previous.total) peakBusy = Math.max(peakBusy, 1 - (current.idle - previous.idle) / (current.total - previous.total));
    previous = current;
    rss = Math.max(rss, process.memoryUsage.rss());
    const free = process.platform === 'linux'
      ? Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) * 1024 : freemem();
    available = Math.min(available, free);
  }
  const timer = setInterval(sample, 250).unref();
  return () => {
    clearInterval(timer);
    const end = times(), used = process.cpuUsage(cpu);
    return { systemBusyPct: 100 * (1 - (end.idle - initial.idle) / (end.total - initial.total)),
      peakBusyPct: 100 * peakBusy, nodeCores: (used.user + used.system) / (1000 * (now() - start)),
      peakNodeMiB: rss / 2 ** 20, minAvailableMiB: available / 2 ** 20 };
  };
}

// Run in Chromium. Start on the input event, before React. Check a populated, visible
// control in the selected panel and allow a frame to paint it. Hidden tabs stay mounted.
function observe(date) {
  const find = selector => document.querySelector(selector);
  const ready = {
    Cockpit: () => find('.client-cockpit .cockpit-fresh [data-tone="live"]')
      && find('.cockpit-dayhead h2')?.textContent.includes(`Sample strength ${date}`)
      && find('.client-cockpit .ledger-name'),
    Build: () => {
      const title = find('input[placeholder="Workout Title..."]');
      return title?.value === `Sample strength ${date}` && !title.readOnly && title;
    },
    Sessions: () => [...document.querySelectorAll('input')].find(input => input.value === 'Sample review 0' && !input.readOnly),
    Messages: () => find('button[data-thread-id="thread-0"]'),
    Progress: () => find('.client-progress .progress-cell-logged') && find('.client-progress .progress-point'),
  };
  window.usable = tab => {
    const item = ready[tab]();
    return !!(find(`.workspace-modes [aria-label="${tab}"][aria-pressed=true]`) && item && !item.disabled
      && item.checkVisibility({ visibilityProperty: true }) && item.getBoundingClientRect().width > 0);
  };
  window.clicks = [];
  document.addEventListener('click', event => {
    const button = event.target.closest('.workspace-modes button');
    if (!button) return;
    const click = { tab: button.ariaLabel, start: event.timeStamp };
    window.clicks.push(click);
    function check() {
      if (click !== window.clicks.at(-1)) return;
      if (!window.usable(click.tab)) return requestAnimationFrame(check);
      requestAnimationFrame(() => {
        if (window.usable(click.tab)) click.ms = performance.now() - click.start;
        else check();
      });
    }
    requestAnimationFrame(check);
  }, true);
}

async function metrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value * 1000]));
}

async function visit(browser, origin, initial, actions) {
  const results = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const pending = new Set();
  page.on('pageerror', error => failures.push(error.message));
  page.on('request', request => pending.add(request));
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => pending.delete(request));
  page.on('response', response => {
    if (response.status() >= 400) failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  // Let background refreshes finish between ordinary switches, never between burst clicks.
  async function settle() {
    for (let i = 0; i < 100; i++) {
      await sleep(80);
      if (!pending.size) return;
    }
    throw new Error('Workspace did not settle');
  }
  await page.addInitScript(observe, today);
  const query = initial === 'Progress' ? '&view=progress' : '';
  await page.goto(`${origin}/builder/${encodeURIComponent(email)}?date=${today}${query}`);
  await page.waitForFunction(tab => window.usable(tab), initial);
  await settle();
  for (const { mode, tabs } of actions) {
    const tab = tabs.at(-1);
    // Resolve positions before the burst so locator waits cannot serialize it behind rendering.
    const points = await page.evaluate(tabs => {
      window.clicks = [];
      performance.clearResourceTimings();
      return tabs.map(tab => {
        const rect = document.querySelector(`.workspace-modes [aria-label="${tab}"]`).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
    }, tabs);
    traces.clear();
    const before = await metrics(cdp);
    await Promise.all(points.map(async ({ x, y }, i) => {
      if (i) await sleep(i * 60);
      await page.mouse.click(x, y);
    }));
    await page.waitForFunction(tab => window.clicks.at(-1)?.tab === tab && window.clicks.at(-1).ms, tab);
    const after = await metrics(cdp);
    await settle();
    const result = await page.evaluate(tab => {
      if (!window.usable(tab)) throw new Error(`${tab} lost content after settling`);
      const { start, ms } = window.clicks.at(-1);
      const resources = performance.getEntriesByType('resource').filter(e => /\/api\/|\.js$/.test(e.name)).map(e => ({
        path: new URL(e.name).pathname.split('/').at(-1), start: e.startTime - start, ms: e.duration,
        status: e.responseStatus, bytes: e.decodedBodySize, encodedBytes: e.encodedBodySize, id: e.serverTiming.find(t => t.name === 'profile')?.description,
      }));
      return { ms, clicks: window.clicks.map(c => ({ tab: c.tab, start: c.start - start })), resources };
    }, tab);
    assert.deepEqual(result.clicks.map(c => c.tab), tabs);
    assert.deepEqual(failures, []);
    for (const resource of result.resources) {
      if (resource.path.endsWith('.js')) continue;
      if (resource.status === 0 && !resource.id) { resource.aborted = true; continue; }
      const trace = traces.get(resource.id);
      assert(trace, `Missing server timing for ${resource.path}`);
      const { server, db, remote } = trace;
      Object.assign(resource, { server, db, remote });
      delete resource.id;
    }
    const delta = name => after[name] - before[name];
    const row = { mode, tab, ...result, script: delta('ScriptDuration'), layout: delta('LayoutDuration') + delta('RecalcStyleDuration') };
    results.push(row);
  }
  await page.close();
  return results;
}

async function lap(browser, origin) {
  const results = [];
  const run = async (initial, actions) => results.push(...await visit(browser, origin, initial, actions));
  const single = (mode, tab) => ({ mode, tabs: [tab] });
  // Use a separate entry through Progress so the first Cockpit measurement is also a click.
  await run('Progress', [single('first', 'Cockpit')]);
  await run('Cockpit', [
    ...['Build', 'Sessions', 'Messages', 'Progress'].map(tab => single('first', tab)),
    ...['Cockpit', 'Build', 'Sessions', 'Messages', 'Progress'].map(tab => single('repeat', tab)),
  ]);
  for (const tabs of [
    ['Build', 'Messages', 'Cockpit'], ['Messages', 'Sessions', 'Build'], ['Build', 'Messages', 'Sessions'],
    ['Build', 'Sessions', 'Messages'], ['Build', 'Messages', 'Progress'],
  ]) await run(tabs.at(-1) === 'Cockpit' ? 'Progress' : 'Cockpit', [{ mode: 'rapid', tabs }]);
  return results;
}

let browser, worker, studio, delay = 0;
try {
  const reply = seed(process.env.COACH_OS_DB_PATH, process.env.COACH_OS_SESSION_DATA_DIR);
  worker = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'GET');
      const body = reply(new URL(req.url, 'http://127.0.0.1'));
      if (delay) await sleep(delay);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    } catch (error) {
      failures.push(error.message);
      res.writeHead(500).end();
    }
  });
  process.env.COACH_OS_LIBRARY_API_URL = await listen(worker);
  instrument(process.env.COACH_OS_LIBRARY_API_URL);
  const { handler } = await import('../tools/coach-os/dist/server/entry.mjs');
  studio = createServer(trace(handler));
  const origin = await listen(studio);
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  print({ node: process.version, chromium: browser.version(), os: process.platform, arch: process.arch,
    cpus: cpus().length, ramMiB: totalmem() / 2 ** 20, today, runs, warmup: 1 });
  for (delay of [0, 200]) {
    await lap(browser, origin);
    const pressure = monitor();
    const samples = [];
    for (let run = 1; run <= runs; run++) {
      for (const sample of await lap(browser, origin)) {
        print({ delay, run, ...sample });
        samples.push(sample);
      }
    }
    print({ delay, ...pressure() });
    for (const [key, rows] of Object.entries(Object.groupBy(samples, row => row.mode + ' ' + row.tab))) {
      const times = rows.map(row => row.ms).sort((a, b) => a - b);
      const median = (times[Math.floor(runs / 2)] + times[Math.floor((runs - 1) / 2)]) / 2;
      print({ delay, summary: key, median, min: times[0], max: times.at(-1) });
    }
  }
} finally {
  await browser?.close();
  studio?.close();
  worker?.close();
  rmSync(dir, { recursive: true, force: true });
}
