import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DashboardRuntimeProvider, SignedOutError, isAccessRedirect, isSignedOut, rewriteDashboardUrl, useDashboardRuntime } from '../src/lib/dashboardRuntime';
import { DashboardTabs } from '../src/components/dashboard/DashboardChrome';
import { clientDashboardTabs } from '../src/lib/dashboardTabs';

const origin = 'https://coach.example.test';

test('rewrites only matching same-origin API and dashboard paths, preserving queries and fragments', () => {
  assert.equal(rewriteDashboardUrl('/api/media/playback/id?time=4#player', '/api', '/api/client-dashboard/a%40b.test', origin), '/api/client-dashboard/a%40b.test/media/playback/id?time=4#player');
  assert.equal(rewriteDashboardUrl('/dashboard/sessions?session=x%2Fy', '/dashboard', '/client-dashboard/a%40b.test', origin), '/client-dashboard/a%40b.test/sessions?session=x%2Fy');
  assert.equal(rewriteDashboardUrl('/api', '/api', '/local-api', origin), '/local-api');
  assert.equal(rewriteDashboardUrl('/apiary/items', '/api', '/local-api', origin), '/apiary/items');
});

test('does not rewrite foreign-origin absolute URLs', () => {
  const foreign = 'https://media.example.test/api/media/playback/id?sig=a%2Fb';
  assert.equal(rewriteDashboardUrl(foreign, '/api', '/api/client-dashboard/a%40b.test', origin), foreign);
});

test('SSR consumer keeps normal URLs without overrides and defaults readOnly to false', () => {
  function Consumer() {
    const runtime = useDashboardRuntime();
    return createElement('output', null, JSON.stringify({ api: runtime.apiUrl('/api/media?id=1'), dashboard: runtime.dashboardUrl('/dashboard/sessions'), readOnly: runtime.readOnly }));
  }
  assert.equal(renderToStaticMarkup(createElement(Consumer)), '<output>{&quot;api&quot;:&quot;/api/media?id=1&quot;,&quot;dashboard&quot;:&quot;/dashboard/sessions&quot;,&quot;readOnly&quot;:false}</output>');
});

test('SSR provider rewrites dashboard routes to the supplied client-local bases', () => {
  function Consumer() {
    const runtime = useDashboardRuntime();
    return createElement('output', null, JSON.stringify({ api: runtime.apiUrl('/api/media/playback/id?timeSeconds=8'), dashboard: runtime.dashboardUrl('/dashboard/sessions?session=s1'), readOnly: runtime.readOnly }));
  }
  const markup = renderToStaticMarkup(createElement(DashboardRuntimeProvider, {
    value: { apiBase: '/api/client-dashboard/alex%40example.test', dashboardBase: '/client-dashboard/alex%40example.test', readOnly: true },
    children: createElement(Consumer),
  }));
  assert.equal(markup, '<output>{&quot;api&quot;:&quot;/api/client-dashboard/alex%40example.test/media/playback/id?timeSeconds=8&quot;,&quot;dashboard&quot;:&quot;/client-dashboard/alex%40example.test/sessions?session=s1&quot;,&quot;readOnly&quot;:true}</output>');
});

test('an Access login redirect is recognised whether opaque or followed, and JSON answers are not', () => {
  assert.equal(isAccessRedirect({ type: 'opaqueredirect', redirected: false, url: '' }), true);
  assert.equal(isAccessRedirect({ type: 'basic', redirected: true, url: 'https://coaching.cloudflareaccess.com/cdn-cgi/access/login/coaching.example?kid=abc' }), true);
  assert.equal(isAccessRedirect({ type: 'basic', redirected: false, url: 'https://coaching.example/api/communication' }), false);
  // A legitimate same-origin redirect is not a sign-out.
  assert.equal(isAccessRedirect({ type: 'basic', redirected: true, url: 'https://coaching.example/api/communication?page=2' }), false);
});

test('a signed-out failure is told apart from other errors', () => {
  const failure = new SignedOutError();
  assert.equal(isSignedOut(failure), true);
  assert.match(failure.message, /sign in again/i);
  assert.equal(isSignedOut(new TypeError('Failed to fetch')), false);
  assert.equal(isSignedOut('nope'), false);
});

test('DashboardTabs omits badges when absent or non-positive, and renders cobalt count + sr-only label on both bars (#488)', () => {
  const withoutBadges = renderToStaticMarkup(createElement(DashboardTabs, {
    tabs: clientDashboardTabs,
    currentPath: '/dashboard',
  }));
  assert.equal(withoutBadges.includes('unread'), false);
  assert.equal(withoutBadges.includes('bg-dash-accent'), false);

  const zeroBadges = renderToStaticMarkup(createElement(DashboardTabs, {
    tabs: clientDashboardTabs,
    currentPath: '/dashboard',
    badges: { '/dashboard/messages': 0, '/dashboard/sessions': -2 },
  }));
  assert.equal(zeroBadges.includes('unread'), false);
  assert.equal(zeroBadges.includes('bg-dash-accent'), false);

  const withUnread = renderToStaticMarkup(createElement(DashboardTabs, {
    tabs: clientDashboardTabs,
    currentPath: '/dashboard',
    badges: { '/dashboard/messages': 2 },
  }));
  assert.equal((withUnread.match(/bg-dash-accent/g) ?? []).length, 2, 'renders cobalt pill on desktop top tab and mobile bottom tab');
  assert.equal((withUnread.match(/<span [^>]*class="sr-only"> \(2 unread\)<\/span>/g) ?? []).length, 2);
  assert.equal((withUnread.match(/aria-hidden="true"[^>]*bg-dash-accent[^>]*>2<\/span>/g) ?? []).length, 2);

  const capped = renderToStaticMarkup(createElement(DashboardTabs, {
    tabs: clientDashboardTabs,
    currentPath: '/dashboard/messages',
    badges: { '/dashboard/messages': 125 },
  }));
  assert.equal((capped.match(/>99\+<\/span>/g) ?? []).length, 2, 'caps visual badge at 99+ on both bars');
  assert.equal((capped.match(/<span [^>]*class="sr-only"> \(125 unread\)<\/span>/g) ?? []).length, 2, 'announces exact count to assistive technology');

  const topOnly = renderToStaticMarkup(createElement(DashboardTabs, {
    tabs: clientDashboardTabs,
    currentPath: '/dashboard/guides/cars',
    placement: 'top',
    badges: { '/dashboard/messages': 3 },
  }));
  assert.equal((topOnly.match(/<span [^>]*class="sr-only"> \(3 unread\)<\/span>/g) ?? []).length, 1);
});
