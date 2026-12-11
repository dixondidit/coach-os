import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import ClientInstallGuide from '../src/components/dashboard/ClientInstallGuide';
import ClientResources from '../src/components/dashboard/ClientResources';
import { normalizeCoachBranding } from '../src/lib/coachBranding';
import { INSTALL_DASHBOARD_GUIDE } from '../src/lib/dashboardGuides';
import { DashboardRuntimeProvider } from '../src/lib/dashboardRuntime';
import { SAMPLE_DASHBOARD_GUIDES } from './support/sample-guides';
import { findAll, hasClass, parseMarkup, textOf } from './support/rendered-markup';

const SITE_GUIDES = [INSTALL_DASHBOARD_GUIDE, ...SAMPLE_DASHBOARD_GUIDES];
const COACH_BRANDING = normalizeCoachBranding({ coachName: 'Coach Alex' });

// ClientExerciseLibrary renders ExerciseRow, which imports a CSS module.
const { default: ClientExerciseLibrary } = await import('../src/components/dashboard/ClientExerciseLibrary');

const FORBIDDEN_LEGACY_CLASSES = /\b(?:blue-600|blue-700|slate-\d+|text-teal-700)\b/;

test('ClientResources separates Movement guides, coach-curated compact rows, and App & notifications without eager YouTube iframes', () => {
  const html = renderToStaticMarkup(createElement(DashboardRuntimeProvider, {
    value: { guides: SITE_GUIDES, branding: COACH_BRANDING },
    children: createElement(ClientResources, {
      resources: [
        { id: 1, title: 'Hip CARs demo', type: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', description: 'Short breakdown.' },
        { id: 2, title: 'Sleep hygiene guide', type: 'article', url: 'https://example.invalid/sleep', description: 'Evening habits.' },
        { id: 3, title: 'Mini band set', type: 'equipment', url: 'https://example.invalid/bands', description: 'Light and medium tension.' },
      ],
    }),
  }));

  assert.doesNotMatch(html, FORBIDDEN_LEGACY_CLASSES);
  const tree = parseMarkup(html);
  assert.equal(textOf(findAll(tree, (el) => el.tag === 'h1')[0]), 'Resources');
  assert.equal(findAll(tree, (el) => el.tag === 'iframe').length, 0, 'YouTube iframes must not mount eagerly on initial load');

  // Top-level sections in order: Movement guides, Watch, Read, Equipment, App & notifications.
  assert.deepEqual(
    findAll(tree, (el) => el.tag === 'h2').map((el) => textOf(el)),
    ['Movement guides', 'Watch', 'Read', 'Equipment', 'App & notifications'],
  );

  // Movement guides contains anchorable guides only, not Install the app.
  const movementSection = findAll(tree, (el) => el.tag === 'section' && el.attrs['aria-labelledby'] === 'resources-movement-guides')[0];
  assert.ok(movementSection);
  assert.deepEqual(
    findAll(movementSection, (el) => el.tag === 'a').map((el) => el.attrs.href),
    ['/dashboard/guides/cars', '/dashboard/guides/pails-rails', '/dashboard/guides/squat', '/dashboard/guides/hip-hinge'],
  );

  // App & notifications holds both PushNotificationsCard and Install the app.
  const appSection = findAll(tree, (el) => el.tag === 'section' && el.attrs['aria-labelledby'] === 'resources-app-notifications')[0];
  assert.ok(appSection);
  assert.match(textOf(appSection), /Get notified when Coach Alex writes/);
  const installLinks = findAll(appSection, (el) => el.tag === 'a' && el.attrs.href === '/dashboard/guides/install');
  assert.equal(installLinks.length, 1);
  assert.match(textOf(installLinks[0]), /Install the app/);

  // Equipment uses a dumbbell icon (lucide-dumbbell), never lucide-search.
  const equipmentSection = findAll(tree, (el) => el.tag === 'section' && el.attrs['aria-labelledby'] === 'client-resources-equipment')[0];
  assert.ok(equipmentSection);
  assert.ok(findAll(equipmentSection, (el) => el.tag === 'svg' && hasClass(el, 'lucide-dumbbell')).length > 0);
  assert.equal(findAll(equipmentSection, (el) => el.tag === 'svg' && hasClass(el, 'lucide-search')).length, 0);

  // Every anchor has accessible text (no icon-only links) and ExternalLink icons are aria-hidden.
  const anchors = findAll(tree, (el) => el.tag === 'a');
  assert.equal(anchors.length, 8);
  for (const anchor of anchors) {
    assert.ok(textOf(anchor).length > 0, `Link has no accessible text: ${anchor.attrs.href}`);
  }
  const externalIcons = findAll(tree, (el) => el.tag === 'svg' && hasClass(el, 'lucide-external-link'));
  assert.equal(externalIcons.length, 3);
  for (const icon of externalIcons) {
    assert.equal(icon.attrs['aria-hidden'], 'true');
  }
});

test('ClientResources rewrites guide links and omits PushNotificationsCard inside Coach OS preview', () => {
  const html = renderToStaticMarkup(createElement(DashboardRuntimeProvider, {
    value: { apiBase: '/api/client-dashboard/alex%40example.test', dashboardBase: '/client-dashboard/alex%40example.test', readOnly: true, guides: SITE_GUIDES, branding: COACH_BRANDING },
    children: createElement(ClientResources, { resources: [] }),
  }));

  const tree = parseMarkup(html);
  const hrefs = findAll(tree, (el) => el.tag === 'a').map((el) => el.attrs.href);
  assert.ok(hrefs.includes('/client-dashboard/alex%40example.test/guides/cars'));
  assert.ok(hrefs.includes('/client-dashboard/alex%40example.test/guides/install'));
  assert.doesNotMatch(textOf(tree), /Get notified when Coach Alex writes/);
  assert.doesNotMatch(textOf(tree), /No resources added yet/);
});

test('ClientResources omits movement guides and uses neutral Coach copy by default', () => {
  const html = renderToStaticMarkup(createElement(ClientResources, { resources: [] }));
  const tree = parseMarkup(html);
  const headings = findAll(tree, (el) => el.tag === 'h2').map((el) => textOf(el));
  assert.deepEqual(headings, ['App & notifications']);
  assert.match(textOf(tree), /Get notified when Coach writes/);
});

test('ClientExerciseLibrary uses Ledger chrome, 16px search, conditional 44px segmented filter, and polite live count', () => {
  const html = renderToStaticMarkup(createElement(ClientExerciseLibrary, {
    exercises: [
      { id: 1, stableId: 'ex-1', name: 'Goblet Squat', tags: null, modality: 'Strength', default_demo_url: null },
      { id: 2, stableId: 'ex-2', name: 'Dead Bug', tags: null, modality: 'Core', default_demo_url: null },
    ],
    assignedIds: [1],
  }));

  assert.doesNotMatch(html, FORBIDDEN_LEGACY_CLASSES);
  const tree = parseMarkup(html);
  assert.equal(textOf(findAll(tree, (el) => el.tag === 'h1')[0]), 'Library');
  const group = findAll(tree, (el) => el.attrs.role === 'group' && el.attrs['aria-label'] === 'Filter exercises')[0];
  assert.ok(group);
  const buttons = findAll(group, (el) => el.tag === 'button');
  assert.deepEqual(buttons.map((button) => textOf(button)), ['All', 'Coach picks', 'History']);
  for (const button of buttons) {
    assert.ok(hasClass(button, 'min-h-11'));
  }
  assert.equal(buttons[0].attrs['aria-pressed'], 'true');
  assert.ok(hasClass(buttons[0], 'bg-white'));

  const search = findAll(tree, (el) => el.tag === 'input' && el.attrs.type === 'search')[0];
  assert.ok(search);
  assert.ok(hasClass(search, 'text-base'));

  const liveCount = findAll(tree, (el) => el.attrs['aria-live'] === 'polite')[0];
  assert.ok(liveCount);
  assert.equal(textOf(liveCount), '2 exercises');

  // When a client only has History exercises (no Coach picks), the filter switch stays hidden.
  const singleBucket = parseMarkup(renderToStaticMarkup(createElement(ClientExerciseLibrary, {
    exercises: [
      { id: 1, stableId: 'ex-1', name: 'Goblet Squat', tags: null, modality: 'Strength', default_demo_url: 'https://example.invalid/squat.jpg' },
      { id: 2, stableId: 'ex-2', name: 'Dead Bug', tags: null, modality: 'Core', default_demo_url: null },
    ],
    assignedIds: [],
  })));
  assert.equal(findAll(singleBucket, (el) => el.attrs.role === 'group' && el.attrs['aria-label'] === 'Filter exercises').length, 0);
  // Media rows expose a full-row details toggle; bare rows stay non-interactive.
  const mediaToggle = findAll(singleBucket, (el) => el.tag === 'button' && el.attrs['aria-label'] === 'Show details for Goblet Squat')[0];
  assert.ok(mediaToggle);
  assert.ok(hasClass(mediaToggle, 'after:inset-0'));
  assert.equal(findAll(singleBucket, (el) => el.tag === 'button' && el.attrs['aria-label'] === 'Show details for Dead Bug').length, 0);
});

test('ClientInstallGuide renders on Ledger tokens with no legacy blue/slate/teal classes', () => {
  const html = renderToStaticMarkup(createElement(ClientInstallGuide));

  assert.doesNotMatch(html, FORBIDDEN_LEGACY_CLASSES);
  const tree = parseMarkup(html);
  assert.equal(textOf(findAll(tree, (el) => el.tag === 'h1')[0]), 'Install the app');
  assert.ok(findAll(tree, (el) => hasClass(el, 'border-dash-line')).length > 0);
});
