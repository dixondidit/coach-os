import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildGarminBookmarkletHref,
  normalizeCoachOsOrigin,
  parseGarminBookmarkletHash,
} from '../tools/coach-os/src/lib/garminBookmarklet';

test('normalizeCoachOsOrigin accepts http(s) origins and strips paths', () => {
  assert.equal(normalizeCoachOsOrigin('https://coachos.example.ts.net/runs/import?x=1'), 'https://coachos.example.ts.net');
  assert.equal(normalizeCoachOsOrigin('http://127.0.0.1:4322/'), 'http://127.0.0.1:4322');
  assert.throws(() => normalizeCoachOsOrigin('javascript:alert(1)'));
});

test('buildGarminBookmarkletHref produces valid ASCII JS without # or % literals', () => {
  const href = buildGarminBookmarkletHref('https://coachos.example.ts.net');
  assert.ok(href.startsWith('javascript:'));
  const code = href.slice('javascript:'.length);
  assert.equal(code.includes('#'), false, 'must not contain # which truncates javascript: URIs');
  assert.equal(code.includes('%'), false, 'must not contain % which can double-decode');
  assert.match(code, /https:\/\/coachos\.example\.ts\.net/);
  // Must parse cleanly as JavaScript.
  assert.doesNotThrow(() => new Function(code));
});

test('bookmarklet executes on a Garmin Connect activity page and hands fields over URL fragment', async () => {
  const href = buildGarminBookmarkletHref('https://coachos.example.ts.net');
  const code = href.slice('javascript:'.length);

  const alerts: string[] = [];
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const openedPopup = {
    closed: false,
    opener: {} as unknown,
    document: { title: '', body: { innerText: '' } },
    location: { href: 'about:blank' },
    close() { this.closed = true; },
  };

  const sandbox = {
    location: {
      hostname: 'connect.garmin.com',
      pathname: '/modern/activity/19988776655',
      href: 'https://connect.garmin.com/modern/activity/19988776655',
    },
    document: {
      querySelector(selector: string) {
        if (selector === 'meta[name="csrf-token"]') {
          return { getAttribute: (name: string) => (name === 'content' ? 'tok-xyz-123' : null) };
        }
        return null;
      },
    },
    window: {
      open() { return openedPopup; },
    },
    alert(message: string) { alerts.push(message); },
    fetch: async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          activityName: 'Bozeman Trail — Tempo 🏃',
          summaryDTO: {
            startTimeLocal: '2026-12-09 07:32:10',
            distance: 8046.72,
            movingDuration: 2520.4,
            duration: 2600,
            averageHR: 158.6,
            maxHR: 176.2,
            averageRunCadence: 177.4,
          },
        }),
      };
    },
    URLSearchParams,
  };

  const promise = vm.runInNewContext(code, sandbox);
  await promise;

  assert.deepEqual(alerts, []);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0]!.url, '/gc-api/activity-service/activity/19988776655');
  assert.equal((fetchCalls[0]!.init.headers as Record<string, string>)['connect-csrf-token'], 'tok-xyz-123');
  assert.equal((fetchCalls[0]!.init.headers as Record<string, string>)['DI-Backend'], 'connectapi.garmin.com');
  assert.equal(openedPopup.opener, null);
  assert.ok(openedPopup.location.href.startsWith('https://coachos.example.ts.net/runs/import#'));

  const parsedUrl = new URL(openedPopup.location.href);
  const draft = parseGarminBookmarkletHash(parsedUrl.hash);
  assert.ok(draft);
  assert.deepEqual(draft, {
    runDate: '2026-12-09',
    miles: '5',
    duration: '42:00',
    avgHr: '159',
    maxHr: '176',
    avgCadence: '177',
    title: 'Bozeman Trail — Tempo 🏃',
    sourceUrl: 'https://connect.garmin.com/modern/activity/19988776655',
    externalId: '19988776655',
    warnings: [],
  });
});

test('bookmarklet alerts cleanly on non-Garmin pages and closes popup on HTTP errors', async () => {
  const code = buildGarminBookmarkletHref('https://coachos.example.ts.net').slice('javascript:'.length);

  const wrongSiteAlerts: string[] = [];
  await vm.runInNewContext(code, {
    location: { hostname: 'example.com', pathname: '/modern/activity/19988776655' },
    alert: (msg: string) => wrongSiteAlerts.push(msg),
  });
  assert.equal(wrongSiteAlerts.length, 1);
  assert.match(wrongSiteAlerts[0]!, /Open a Garmin Connect activity page first/);

  const errorAlerts: string[] = [];
  let popupClosed = false;
  await vm.runInNewContext(code, {
    location: { hostname: 'connect.garmin.com', pathname: '/app/activity/19988776655' },
    document: { querySelector: () => null },
    window: {
      open: () => ({
        get closed() { return popupClosed; },
        document: { title: '', body: { innerText: '' } },
        location: { href: 'about:blank' },
        close() { popupClosed = true; },
      }),
    },
    alert: (msg: string) => errorAlerts.push(msg),
    fetch: async () => ({ ok: false, status: 403 }),
    URLSearchParams,
  });
  assert.equal(popupClosed, true);
  assert.equal(errorAlerts.length, 1);
  assert.match(errorAlerts[0]!, /HTTP 403/);
});

test('parseGarminBookmarkletHash handles empty, partial, and out-of-range inputs safely', () => {
  assert.equal(parseGarminBookmarkletHash(''), null);
  assert.equal(parseGarminBookmarkletHash('#unrelated=1'), null);

  const partial = parseGarminBookmarkletHash('#d=2026-12-10&s=1800&hr=160&mhr=140&u=http://insecure.example.com/1');
  assert.ok(partial);
  assert.equal(partial.runDate, '2026-12-10');
  assert.equal(partial.miles, '');
  assert.equal(partial.duration, '30:00');
  assert.equal(partial.avgHr, '160');
  assert.equal(partial.maxHr, '', 'maxHr below avgHr is dropped');
  assert.equal(partial.sourceUrl, '', 'non-https URL is rejected');
  assert.equal(partial.externalId, null);
  assert.equal(partial.warnings.length, 2);
});
