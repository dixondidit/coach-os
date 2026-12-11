import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanOssHygiene } from '../scripts/check-oss-hygiene.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempTree(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-hygiene-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('check-oss-hygiene itself contains zero private values and passes clean trees with dixondidit/coach-os allowed', (t) => {
  const dir = makeTempTree(t);
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  copyFileSync(path.join(ROOT, 'scripts/check-oss-hygiene.mjs'), path.join(dir, 'scripts/check-oss-hygiene.mjs'));
  writeFileSync(
    path.join(dir, 'README.md'),
    '# Coach OS\nRepository: https://github.com/dixondidit/coach-os\nDemo email: coach@example.com\nFake ts.net: https://coachos.example.ts.net\n',
  );

  const result = scanOssHygiene({ root: dir });
  assert.equal(result.ok, true, JSON.stringify(result.findings, null, 2));
});

test('check-oss-hygiene catches hashed private IDs, session data, RFC1918 IPs, VM/home paths, env variants, media/pyc files, and token edge cases', (t) => {
  const dir = makeTempTree(t);
  const leakToken = ['di', 'xon'].join('');
  const privateEmail = ['alex', ['gm', 'ail.com'].join('')].join('@');
  const privateTsNet = ['my-server', 'my-tailnet', 'ts', 'net'].join('.');
  const fakeResend = ['re', 'AbcDefGhijKlmnOpqrstUv12'].join('_');
  const fakeAttachedResend = `https://github.com/dixondidit/coach-os#${fakeResend}`;
  const fakeImgAccount = 'abc123RealAccountHash99';

  mkdirSync(path.join(dir, 'src/private'), { recursive: true });
  mkdirSync(path.join(dir, 'public/img'), { recursive: true });
  mkdirSync(path.join(dir, '.session-data'), { recursive: true });
  mkdirSync(path.join(dir, 'tools/coach-os/session-data'), { recursive: true });
  writeFileSync(path.join(dir, 'src/private/secret.ts'), 'export const x = 1;\n');
  writeFileSync(path.join(dir, 'public/img/photo.jpg'), Buffer.from('jpg'));
  writeFileSync(path.join(dir, 'model.glb'), Buffer.from('glTF'));
  writeFileSync(path.join(dir, 'clip.mp4'), Buffer.from('ftyp'));
  writeFileSync(path.join(dir, 'cache.pyc'), Buffer.from('pyc'));
  writeFileSync(path.join(dir, '.dev.vars'), 'SECRET=1\n');
  writeFileSync(path.join(dir, '.dev.vars.production'), 'SECRET=2\n');
  writeFileSync(path.join(dir, '.session-data/session.json'), '{}');
  writeFileSync(path.join(dir, 'tools/coach-os/session-data/session.json'), '{}');
  writeFileSync(
    path.join(dir, 'leak.ts'),
    [
      `export const owner = "${leakToken}";`,
      `export const email = "${privateEmail}";`,
      `export const ts = "https://${privateTsNet}";`,
      `export const mailKey = "${fakeResend}";`,
      `export const attached = "${fakeAttachedResend}";`,
      `export const img = "https://imagedelivery.net/${fakeImgAccount}/asset-1/public";`,
      `export const cgnat = "${['100', '100', '12', '34'].join('.')}";`,
      `export const lan = "${['192', '168', '1', '10'].join('.')}";`,
      `export const internal = "${['10', '0', '0', '5'].join('.')}";`,
      `export const macPath = "${['', 'Users', 'coachdev', 'repo'].join('/')}";`,
      `export const linuxPath = "${['', 'home', 'coachuser', 'app'].join('/')}";`,
      `export const vmPath = "${['', 'opt', 'coachservice', 'current'].join('/')}";`,
    ].join('\n'),
  );
  mkdirSync(path.join(dir, 'e2e/fixtures'), { recursive: true });
  writeFileSync(path.join(dir, 'e2e/fixtures/published-plans.json'), JSON.stringify({ pad: 'x'.repeat(70_000) }));

  const denylistPath = path.join(dir, 'denylist.txt');
  const customPrivateTerm = 'super-confidential-tenant-marker';
  writeFileSync(denylistPath, `${customPrivateTerm}\n`);
  writeFileSync(path.join(dir, 'extra.txt'), `mentions ${customPrivateTerm} here\n`);

  const result = scanOssHygiene({ root: dir, denylistPath });
  assert.equal(result.ok, false);
  const rules = new Set(result.findings.map((finding) => finding.rule));
  assert.ok(rules.has('forbidden-private-path'));
  assert.ok(rules.has('forbidden-session-data'));
  assert.ok(rules.has('forbidden-extension'));
  assert.ok(rules.has('secret-env-file'));
  assert.ok(rules.has('hashed-private-identifier'));
  assert.ok(rules.has('non-example-email'));
  assert.ok(rules.has('tailscale-host'));
  assert.ok(rules.has('resend-api-key'));
  assert.ok(rules.has('cloudflare-images-account'));
  assert.ok(rules.has('cgnat-ip'));
  assert.ok(rules.has('rfc1918-ip'));
  assert.ok(rules.has('developer-home-path'));
  assert.ok(rules.has('oversized-plan-fixture'));
  assert.ok(rules.has('denylist-match'));

  // Verify public/img/ and session-data findings cover both forms, and attached secret wasn't masked.
  const resendLines = result.findings.filter((f) => f.file === 'leak.ts' && f.rule === 'resend-api-key');
  assert.equal(resendLines.length, 2, 'must catch both standalone token and dixondidit/coach-os#<secret>');
  const envFiles = result.findings.filter((f) => f.rule === 'secret-env-file').map((f) => f.file);
  assert.ok(envFiles.includes('.dev.vars.production'));
});

test('exported .gitleaks.toml uses pure Go RE2 regexes without lookaround or backreference syntax', () => {
  const candidate = existsSync(path.join(ROOT, 'ops/oss-export/.gitleaks.toml'))
    ? path.join(ROOT, 'ops/oss-export/.gitleaks.toml')
    : path.join(ROOT, '.gitleaks.toml');
  const raw = readFileSync(candidate, 'utf8');

  // Parse [[rules]] blocks directly so assertions cannot be fooled by allowlist strings.
  const rulesById = new Map<string, string>();
  for (const block of raw.split(/^\[\[/m)) {
    if (!block.startsWith('rules]]')) continue;
    const idMatch = /^\s*id\s*=\s*"([^"]+)"/m.exec(block);
    const regexMatch = /^\s*regex\s*=\s*'''([\s\S]*?)'''/m.exec(block);
    if (idMatch?.[1] && regexMatch?.[1]) {
      rulesById.set(idMatch[1], regexMatch[1]);
    }
  }
  assert.ok(rulesById.get('cloudflare-media-account-id')?.includes('CF_MEDIA_ACCOUNT_ID'), 'Missing cloudflare-media-account-id rule');
  assert.ok(rulesById.get('tailscale-non-example-host')?.includes('\\.ts\\.net'), 'Missing tailscale-non-example-host rule');
  assert.ok(rulesById.get('resend-api-key')?.includes('re_'), 'Missing resend-api-key rule');
  assert.ok(rulesById.get('turnstile-live-site-key')?.includes('0x4AAAAA'), 'Missing turnstile-live-site-key rule');

  const quotedPatterns = [...raw.matchAll(/'''([\s\S]*?)'''/g)].map((m) => m[1]);
  assert.ok(quotedPatterns.length >= 14, `Expected both rule and allowlist patterns, got ${quotedPatterns.length}`);
  assert.equal(quotedPatterns.some((p) => p.includes('tags = [')), false, 'Regex extractor captured TOML body instead of patterns');
  for (const pattern of quotedPatterns) {
    assert.equal(/\(\?[=!<]|\\[1-9]/.test(pattern), false, `Go RE2 rejects PCRE construct in pattern: ${pattern}`);
  }
});

test('check-oss-hygiene scans git-tracked files even inside skipped runtime directories', (t) => {
  const dir = makeTempTree(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(path.join(dir, '.demo-state'), { recursive: true });
  writeFileSync(path.join(dir, '.demo-state/leaked.sqlite'), Buffer.from('SQLite format 3\0'));
  execFileSync('git', ['add', '-f', '.demo-state/leaked.sqlite'], { cwd: dir, stdio: 'ignore' });

  const result = scanOssHygiene({ root: dir });
  assert.equal(result.ok, false);
  assert.ok(
    result.findings.some((finding) => finding.file === '.demo-state/leaked.sqlite' && finding.rule === 'forbidden-extension'),
    JSON.stringify(result.findings, null, 2),
  );

  const failedGit = scanOssHygiene({ root: dir, gitBin: '/nonexistent/git-bin-xyz' });
  assert.equal(failedGit.ok, false);
  assert.ok(
    failedGit.findings.some((finding) => finding.rule === 'git-tracked-scan-failed'),
    JSON.stringify(failedGit.findings, null, 2),
  );
});
