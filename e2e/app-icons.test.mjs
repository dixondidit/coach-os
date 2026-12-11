// Every icon a page or the manifest points at must exist in the app's public
// folder, and manifest PNGs must be the size they declare. Run with
// `node --test e2e/app-icons.test.mjs`.
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildWebManifest } from '../src/lib/webManifest.ts';

const apps = [
  { name: 'Client Web App', pages: 'src/**/*.astro', publicDir: 'public' },
  { name: 'Coach OS', pages: 'tools/coach-os/src/**/*.astro', publicDir: 'tools/coach-os/public' },
];

const iconLinks = (html) =>
  [...html.matchAll(/<link\b[^>]*>/g)]
    .map(([tag]) => ({ rel: tag.match(/\brel=["']([^"']+)["']/)?.[1], href: tag.match(/\bhref=["']([^"']+)["']/)?.[1] }))
    .filter(({ rel }) => rel === 'icon' || rel === 'apple-touch-icon')
    .map(({ href }) => href);

const pngSize = (file) => {
  const data = readFileSync(file);
  return `${data.readUInt32BE(16)}x${data.readUInt32BE(20)}`;
};

for (const app of apps) {
  test(`${app.name} icon links resolve to files`, () => {
    const hrefs = globSync(app.pages).flatMap((page) => iconLinks(readFileSync(page, 'utf8')));
    assert.ok(hrefs.length > 0, `no icon links found in ${app.pages}`);
    for (const href of new Set(hrefs)) {
      assert.ok(existsSync(join(app.publicDir, href)), `${app.name} links ${href}, missing from ${app.publicDir}`);
    }
  });
}

test('manifest icons exist at their declared sizes and follow tenant branding', () => {
  const manifest = buildWebManifest({
    displayName: 'Coach OS',
    shortName: 'Coach OS',
    coachName: 'Coach',
  });
  assert.ok(manifest.icons.length > 0);
  for (const { src, sizes } of manifest.icons) {
    const file = join('public', src);
    assert.ok(existsSync(file), `manifest lists ${src}, missing from public`);
    assert.equal(pngSize(file), sizes, `${src} is not ${sizes}`);
  }

  const custom = buildWebManifest({
    displayName: 'Acme Coaching',
    shortName: 'Acme',
    coachName: 'Coach Alex',
  });
  assert.equal(custom.name, 'Acme Coaching');
  assert.equal(custom.short_name, 'Acme');
  assert.equal(custom.shortcuts[1].name, 'Messages with Coach Alex');
});
