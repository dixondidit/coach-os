import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * SHA-256 digests of private identifiers, accounts, domains, emails, paths,
 * and media stems (lowercase UTF-8). Stored strictly as one-way hashes so this
 * scanner stays clean of plaintext private values in the public OSS repo.
 */
const PRIVATE_VALUE_HASHES = new Map([
  ['5175d6b139a9272a887994026867a42eb7d85d12abdd0b0a50e22b15ae516462', 'private-cf-account-id'],
  ['1c5fd01b5ee6313651464ec3b3eabd942a4c3afc99a572b3a560bfab3f61b476', 'private-d1-database-id'],
  ['548b222d86c1d5148b685adc7b7025795339b46dce716160afd1df3ecf4afd40', 'private-access-aud'],
  ['9ceefe129335b20d5de9a40b7f2efbbb3f6416a921c09a4a15b0d9d6a1934a4b', 'private-library-access-aud'],
  ['203518e65b14a93bec7b0bdcdb13cdbbbd76b71c1e4993f6f5291f6e553c0b13', 'private-tailscale-fqdn'],
  ['7ad05a2f0f42826ab41bfe31acca504e50002932a193ce10f836a37319423e3a', 'private-tailnet-domain'],
  ['b27f321a6180775bcfbf390f3b08126dc1706eadef486bf3005395714c0c4812', 'private-tailnet-name'],
  ['0b539019103f8c1e60b2c0fd629a69597c1edfd4bb5b4224081b34aeb5eeac3d', 'private-site-domain'],
  ['b86b5e3d7a644a66d86e02594ed78bf5d3a538eaa0aba81764566a8a94df2e34', 'private-site-www-domain'],
  ['f18362d3af5bebcfacfd6f203ef0ef72d747de261d421240d0126105b1a863e5', 'private-access-domain'],
  ['f166e43e2c6a395df7c90fa2f77e705d982a6b8838946afcb062ff8e9b1f5573', 'private-brand-slug'],
  ['f84652cf2e329482c9e15146072be9f756a03e331ee89d1f6d1610ad4c843ebd', 'private-d1-name'],
  ['8c98862720db9c182be2139089ab61f5d1d40f3f17c33f11690ccd5da69115e6', 'private-coach-email'],
  ['78f4b1e6347d24d6ef90216d1a18ba077fd54cdd0477c01bf99929a2f4c5c1f4', 'private-coach-handle'],
  ['0cc467987dee2d9155743928a1a040bba36bc0c48128188738baacca83325442', 'private-support-email'],
  ['3d1e3805a858ea6341eecb4f65d1721a60083d5dab8c543d2a1a2808526b6379', 'private-from-email'],
  ['bc5534e9c0cbad11eab63cfba3d84e96c09dff6832c8a1917d3a7e8a01f61884', 'private-owner-name'],
  ['c69f1a71d7a300393df6007110653c00c67bb8a1de82fc8a4665ce64804b61cf', 'private-ops-root'],
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.astro', '.wrangler', '.e2e-state', '.demo-state', '.turbo']);
const FORBIDDEN_EXTENSIONS = new Set([
  '.glb', '.gltf',
  '.sqlite', '.sqlite-wal', '.sqlite-shm', '.db',
  '.pyc', '.pyo',
  '.mp4', '.mov', '.m4a', '.wav', '.mp3',
]);
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.woff', '.woff2', '.pdf']);
const FORBIDDEN_PATH_PREFIXES = [
  'src/private/',
  'tools/figure/',
  '.old-plans/',
  'docs/media/',
  'output/',
  'public/img/',
  '.agents/',
  '.claude/',
];
const MAX_PLAN_FIXTURE_BYTES = 65_536;

const ALLOWED_IMAGE_ACCOUNTS = new Set([
  'hash',
  'account-hash',
  'signed',
  '**',
  'acct',
  'e2e-account',
  'e2e-account-hash',
  'example',
  'example-account',
  'demo-account',
  'demo-account-hash',
  'another-account',
  'synthetic',
  'account-key',
  'account',
  'raw-managed',
  'your-account-hash',
  'a',
  'h',
]);

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function walkFiles(dir, rootDir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

function isBinaryBuffer(buf, rel) {
  if (BINARY_EXTENSIONS.has(path.extname(rel).toLowerCase())) return true;
  const probe = buf.subarray(0, Math.min(buf.length, 8192));
  return probe.includes(0);
}

function isAllowedEmailDomain(domain) {
  const clean = domain.replace(/\.md$/i, '').toLowerCase();
  return (
    clean === 'localhost'
    || clean === 'imagedelivery.net'
    || clean === 'noreply.github.com'
    || clean === 'users.noreply.github.com'
    || clean === 'gnu.org'
    || /^example\.(?:com|org|net|test|co\.uk)$/.test(clean)
    || /\.(?:example|invalid|test)$/.test(clean)
    || /(?:^|\.)example\.[a-z]{2,}$/.test(clean)
  );
}

const PUBLIC_REPO_PATTERN = new RegExp('(?:https?://github\\.com/)?dixondidit/coach-os(?:\\.git)?(?=$|[^a-z0-9._-])', 'gi');

function extractCandidateTokens(line) {
  // Public OSS repository references are explicitly permitted.
  const masked = line.replace(PUBLIC_REPO_PATTERN, '__PUBLIC_REPO__');
  const variants = [masked, masked.replace(/([a-z0-9])([A-Z])/g, '$1 $2')];
  const tokens = new Set();
  const patterns = [
    /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,24}/gi,
    /(?<![a-z0-9-])[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+/gi,
    /\/[a-z0-9._-]+\/[a-z0-9._-]+/gi,
    /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi,
    /(?<![0-9a-f])[0-9a-f]{32,64}(?![0-9a-f])/gi,
    /(?<![a-z0-9])[a-z0-9]+(?:[-_][a-z0-9]+)+/gi,
    /(?<![a-z0-9])[a-z0-9]{4,}/gi,
  ];
  for (const variant of variants) {
    for (const pattern of patterns) {
      for (const match of variant.matchAll(pattern)) {
        tokens.add(match[0].toLowerCase());
      }
    }
  }
  return { masked, tokens };
}

function scanTextLine(rel, lineNumber, line, denylistTerms, findings) {
  const { masked, tokens } = extractCandidateTokens(line);

  for (const token of tokens) {
    const label = PRIVATE_VALUE_HASHES.get(sha256(token));
    if (label) {
      findings.push({
        file: rel,
        line: lineNumber,
        rule: 'hashed-private-identifier',
        detail: `Matched ${label}`,
      });
    }
  }

  for (const match of masked.matchAll(/(?<![a-z0-9-])([a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net)\b/gi)) {
    const host = match[1].toLowerCase();
    if (!/(?:^|\.)example\.ts\.net$/.test(host)) {
      findings.push({
        file: rel,
        line: lineNumber,
        rule: 'tailscale-host',
        detail: `Non-example Tailscale host "${host}"`,
      });
    }
  }

  for (const match of masked.matchAll(/(?<![a-z0-9._%+-])([a-z0-9._%+-]{1,64}@([a-z0-9.-]{1,253}\.[a-z]{2,24}))\b/gi)) {
    const email = match[1];
    const domain = match[2];
    if (!isAllowedEmailDomain(domain)) {
      findings.push({
        file: rel,
        line: lineNumber,
        rule: 'non-example-email',
        detail: `Non-example email address "${email}"`,
      });
    }
  }

  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'private-key', detail: 'Private key material detected' });
  }
  if (/\bre_[A-Za-z0-9_]{20,}\b/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'resend-api-key', detail: 'Potential Resend API token detected' });
  }
  if (/\bsk-(?:live|test|proj|svcacct)?[A-Za-z0-9_-]{20,}\b/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'api-secret-key', detail: 'Potential secret key detected' });
  }
  if (/\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'github-token', detail: 'Potential GitHub token detected' });
  }
  if (/\b0x4AAAAA[A-Za-z0-9_-]{12,}\b/.test(masked) && !/dummy|dry_run|placeholder|example/i.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'live-turnstile-key', detail: 'Live Turnstile site key detected' });
  }
  for (const match of masked.matchAll(/https:\/\/imagedelivery\.net\/([^/\s'"`)]+)\//gi)) {
    const accountSegment = match[1];
    if (!ALLOWED_IMAGE_ACCOUNTS.has(accountSegment) && !accountSegment.includes('${')) {
      findings.push({
        file: rel,
        line: lineNumber,
        rule: 'cloudflare-images-account',
        detail: `Non-synthetic Cloudflare Images account segment "${accountSegment}"`,
      });
    }
  }
  if (/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'cgnat-ip', detail: 'CGNAT / Tailscale IPv4 address detected' });
  }
  if (/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'rfc1918-ip', detail: 'Private RFC1918 IPv4 address detected' });
  }
  if (/\/(?:Users|home)\/[A-Za-z0-9._-]+\//.test(masked) || /\/opt\/[A-Za-z0-9._-]+\//.test(masked)) {
    findings.push({ file: rel, line: lineNumber, rule: 'developer-home-path', detail: 'Local developer or VM host path detected' });
  }

  if (denylistTerms.length > 0) {
    const lowerMasked = masked.toLowerCase();
    for (const term of denylistTerms) {
      if (lowerMasked.includes(term.toLowerCase())) {
        findings.push({
          file: rel,
          line: lineNumber,
          rule: 'denylist-match',
          detail: 'Matched private export denylist entry',
        });
      }
    }
  }
}

function loadDenylist(denylistPath) {
  if (!denylistPath) return [];
  const raw = readFileSync(denylistPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/**
 * Scan a directory for private identifiers, banned paths/extensions, or secret patterns.
 * @param {{ root?: string; denylistPath?: string | null; gitBin?: string }} [options]
 */
export function scanOssHygiene({ root = DEFAULT_ROOT, denylistPath = null, gitBin = 'git' } = {}) {
  const rootDir = path.resolve(root);
  const denylistTerms = loadDenylist(denylistPath);
  const findings = [];
  const walked = walkFiles(rootDir, rootDir);
  const filesByRel = new Map(walked.map((entry) => [entry.rel, entry]));

  // Also inspect git-tracked files even when they sit inside skipped runtime directories
  // (e.g. `.demo-state/`, `.wrangler/`, or `dist/`). Fail closed if Git cannot enumerate
  // a `.git` checkout so skipped-directory coverage is never bypassed silently.
  if (existsSync(path.join(rootDir, '.git'))) {
    const tracked = spawnSync(gitBin, ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' });
    if (tracked.error || tracked.status !== 0) {
      findings.push({
        file: '.git',
        line: 0,
        rule: 'git-tracked-scan-failed',
        detail: `Failed to list tracked files with git: ${tracked.error?.message || tracked.stderr?.trim() || `exit ${tracked.status}`}`,
      });
    } else if (tracked.stdout) {
      for (const rel of tracked.stdout.split('\0').filter(Boolean)) {
        const full = path.join(rootDir, rel);
        if (!filesByRel.has(rel) && existsSync(full) && statSync(full).isFile()) {
          filesByRel.set(rel, { full, rel });
        }
      }
    }
  }
  const files = [...filesByRel.values()].sort((a, b) => a.rel.localeCompare(b.rel));

  for (const { full, rel } of files) {
    const ext = path.extname(rel).toLowerCase();
    const base = path.basename(rel);

    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      findings.push({ file: rel, line: 0, rule: 'forbidden-extension', detail: `Forbidden binary/db extension ${ext}` });
    }

    if (
      (base === '.dev.vars'
        || (base.startsWith('.dev.vars.') && base !== '.dev.vars.example')
        || base === '.env'
        || (base.startsWith('.env.') && !base.endsWith('.example')))
      && !rel.endsWith('.defaults.env')
    ) {
      findings.push({ file: rel, line: 0, rule: 'secret-env-file', detail: `Unescaped env file ${rel}` });
    }

    if (/(?:^|\/)\.?session-data(?:\/|$)/.test(rel)) {
      findings.push({ file: rel, line: 0, rule: 'forbidden-session-data', detail: `Session data directory must never be committed: ${rel}` });
    }

    if (FORBIDDEN_PATH_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      findings.push({ file: rel, line: 0, rule: 'forbidden-private-path', detail: `Private path excluded from OSS repo: ${rel}` });
    }

    if (rel === 'e2e/fixtures/published-plans.json') {
      const bytes = statSync(full).size;
      if (bytes > MAX_PLAN_FIXTURE_BYTES) {
        findings.push({
          file: rel,
          line: 0,
          rule: 'oversized-plan-fixture',
          detail: `${rel} is ${bytes} bytes (max ${MAX_PLAN_FIXTURE_BYTES})`,
        });
      }
    }

    const buf = readFileSync(full);
    if (isBinaryBuffer(buf, rel)) continue;

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      scanTextLine(rel, index + 1, lines[index], denylistTerms, findings);
    }
  }

  return {
    ok: findings.length === 0,
    scannedFiles: files.length,
    findings,
  };
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, denylistPath: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') options.root = path.resolve(argv[++i] ?? '');
    else if (arg === '--denylist') options.denylistPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--json') options.json = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.root)) {
    console.error(`OSS hygiene scan target does not exist: ${options.root}`);
    process.exit(2);
  }
  const result = scanOssHygiene(options);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`OSS hygiene passed across ${result.scannedFiles} files.`);
  } else {
    console.error(`OSS hygiene check failed with ${result.findings.length} finding(s):`);
    for (const finding of result.findings) {
      const loc = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
      console.error(`  [${finding.rule}] ${loc} — ${finding.detail}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
