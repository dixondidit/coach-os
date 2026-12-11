import test from 'node:test';
import assert from 'node:assert/strict';
import { publicOriginAllowedDomains } from '../tools/coach-os/astro.config.mjs';

// When Coach OS sits behind an HTTPS reverse proxy forwarding X-Forwarded-Host,
// Astro 7 only trusts hosts explicitly listed in security.allowedDomains.

test('the configured public origin is allowed without wildcard overlay fallbacks', () => {
  assert.deepEqual(publicOriginAllowedDomains('https://coachos.example.com'), [
    { hostname: 'coachos.example.com', protocol: 'https' },
  ]);
});

test('a missing or malformed public origin defaults to empty allowedDomains', () => {
  assert.deepEqual(publicOriginAllowedDomains(undefined), []);
  assert.deepEqual(publicOriginAllowedDomains('not a url'), []);
});

test('optional COACH_OS_ALLOWED_HOSTS entries are deduplicated alongside publicOrigin', () => {
  assert.deepEqual(
    publicOriginAllowedDomains('https://coachos.example.com', 'https://coachos.example.com, alt.example.org, http://coach.internal:8080'),
    [
      { hostname: 'coachos.example.com', protocol: 'https' },
      { hostname: 'alt.example.org', protocol: 'https' },
      { hostname: 'coach.internal', protocol: 'http' },
    ],
  );
});

test('a public origin on another domain keeps its own protocol', () => {
  assert.deepEqual(publicOriginAllowedDomains('http://coach.internal:8080')[0], { hostname: 'coach.internal', protocol: 'http' });
});
