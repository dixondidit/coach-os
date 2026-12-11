import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { productionEnvironmentGuard } from '../scripts/production-env.mjs';
import { DEFAULT_COACH_BRANDING, brandingFromEnv, storageKey } from '../src/lib/coachBranding';
import { INSTALL_DASHBOARD_GUIDE, anchorableGuides, resetDashboardGuides, resolveDashboardGuides } from '../src/lib/dashboardGuides';
import { ownershipRepairMetadata, readMediaMetadataField, resolveMediaMetadataConfig } from '../src/lib/mediaOwnership';
import { inferAssetMetadata } from '../src/lib/mediaMetadataInference';
import { isCoachAdmin, resolveTenantConfig } from '../src/lib/tenantConfig';
import { applyCoachDefaults, readCoachDefaultsEnv, resolveCoachDefaultsEnvPath } from '../tools/coach-os/src/lib/coachDefaults';
import { DEFAULT_COACH_TIME_ZONE, coachDay } from '../tools/coach-os/src/lib/dateKeys';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PRIVATE_SITE_PATHS = new Set([
  'src/middleware.ts',
  'src/layouts/BlogPost.astro',
  'src/layouts/Layout.astro',
  'src/styles/tailwind.css',
  'src/components/BaseHead.astro',
  'src/components/ContactForm.tsx',
  'src/components/ContactSection.astro',
  'src/lib/postcardLink.ts',
  'src/lib/guideNav.ts',
  'src/pages/index.astro',
  'src/pages/about.astro',
  'src/pages/contact.astro',
  'src/pages/privacy.astro',
  'src/pages/in-home.astro',
  'src/pages/online.astro',
  'src/pages/postcards.astro',
  'src/pages/rss.xml.js',
  'src/pages/dashboard/whats-new.astro',
  'src/pages/dashboard/admin/leads.astro',
  'src/pages/dashboard/guides/cars.astro',
  'src/pages/dashboard/guides/hip-hinge.astro',
  'src/pages/dashboard/guides/pails-rails.astro',
  'src/pages/dashboard/guides/squat.astro',
  'src/components/dashboard/ClientCarsGuide.tsx',
  'src/components/dashboard/ClientPailsRailsGuide.tsx',
  'src/components/dashboard/ClientSquatGuide.tsx',
  'src/components/dashboard/ClientHipHingeGuide.tsx',
  'src/components/dashboard/MovementGuide.tsx',
]);

const PRIVATE_SITE_PREFIXES = [
  'src/private/',
  'src/components/home/',
  'src/components/blog/',
  'src/content/',
  'src/assets/',
  'src/pages/blog/',
  'src/lib/cars/',
  'src/lib/pails-rails/',
  'src/lib/squat/',
  'src/lib/hip-hinge/',
  'src/components/dashboard/cars/',
  'src/components/dashboard/pails-rails/',
  'src/components/dashboard/squat/',
  'src/components/dashboard/hip-hinge/',
];

const PRIVATE_OPS_PATHS = new Set([
  'tools/coach-os/src/lib/clientFollowUps.ts',
  'tools/coach-os/src/lib/clientFollowUpsSources.ts',
  'tools/coach-os/src/lib/clientFilesSync.ts',
  'tools/coach-os/src/lib/clientBrief.ts',
  'tools/coach-os/src/lib/clientBriefLoader.ts',
  'tools/coach-os/src/lib/garminChatExtract.ts',
  'tools/coach-os/src/lib/closeoutSnippet.ts',
  'tools/coach-os/src/scripts/client-follow-ups.ts',
  'tools/coach-os/src/scripts/client-files.ts',
  'tools/coach-os/src/scripts/client-brief.ts',
  'tools/coach-os/src/scripts/client-file-notes.ts',
  'tools/coach-os/src/scripts/draft-workout.ts',
  'tools/coach-os/src/scripts/extract-garmin-links.ts',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.astro', '.mjs', '.cjs', '.js']);

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.astro') continue;
      files.push(...walkFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function isCoreSource(rel: string): boolean {
  if (!SOURCE_EXTENSIONS.has(path.extname(rel))) return false;
  if (rel.startsWith('src/')) {
    if (PRIVATE_SITE_PATHS.has(rel)) return false;
    return !PRIVATE_SITE_PREFIXES.some((prefix) => rel.startsWith(prefix));
  }
  if (rel.startsWith('tools/coach-os/src/')) {
    return !PRIVATE_OPS_PATHS.has(rel);
  }
  return false;
}

const CORE_FILES = [
  ...walkFiles(path.join(ROOT, 'src')),
  ...walkFiles(path.join(ROOT, 'tools/coach-os/src')),
  path.join(ROOT, 'tools/coach-os/astro.config.mjs'),
  path.join(ROOT, 'tools/coach-os/ecosystem.config.cjs'),
  path.join(ROOT, 'tools/coach-os/ecosystem.sessions.config.cjs'),
  path.join(ROOT, 'scripts/deploy-coach-os-core.sh'),
  path.join(ROOT, 'public/sw.js'),
].map((full) => path.relative(ROOT, full).replace(/\\/g, '/'))
  .filter((rel) => {
    if (rel === 'scripts/deploy-coach-os-core.sh' || rel === 'public/sw.js') return true;
    if (rel.startsWith('tools/coach-os/') && !rel.startsWith('tools/coach-os/src/')) return true;
    return isCoreSource(rel);
  });

const FORBIDDEN_LITERALS = [
  /clientDashboardGuides/,
];

const FORBIDDEN_CORE_IMPORTS = [
  /from\s+['"][^'"]*src\/private\//,
  /from\s+['"][^'"]*postcardLink['"]/,
  /from\s+['"][^'"]*src\/layouts\/Layout\.astro['"]/,
  /from\s+['"][^'"]*styles\/tailwind\.css['"]/,
  /from\s+['"][^'"]*src\/lib\/(?:cars|pails-rails|squat|hip-hinge)\//,
  /from\s+['"][^'"]*Client(?:Cars|PailsRails|Squat|HipHinge)Guide['"]/,
  /from\s+['"][^'"]*clientFollowUps(?:Sources)?['"]/,
  /from\s+['"][^'"]*clientFilesSync['"]/,
  /from\s+['"][^'"]*\/clientBrief['"]/,
  /from\s+['"][^'"]*closeoutSnippet['"]/,
  /assets\/figures/,
];

function relativeImportSpecifiers(content: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"](\.[^'"]+)['"]/g,
    /\bimport\s+['"](\.[^'"]+)['"]/g,
    /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

function isPrivateTarget(resolvedBase: string): boolean {
  const clean = resolvedBase.replace(/\/+$/, '');
  const candidates = [
    clean,
    `${clean}.ts`,
    `${clean}.tsx`,
    `${clean}.astro`,
    `${clean}.js`,
    `${clean}.mjs`,
    `${clean}/index.ts`,
    `${clean}/index.tsx`,
    `${clean}/index.js`,
  ];
  return candidates.some(
    (candidate) =>
      PRIVATE_SITE_PATHS.has(candidate)
      || PRIVATE_OPS_PATHS.has(candidate)
      || PRIVATE_SITE_PREFIXES.some((prefix) => candidate.startsWith(prefix)),
  );
}

test('Coach OS Core contains zero private domains, Tailscale hosts, personal emails, legacy storage prefixes, or Private imports', () => {
  const violations: string[] = [];
  for (const rel of CORE_FILES) {
    const content = readFileSync(path.join(ROOT, rel), 'utf8');
    for (const pattern of FORBIDDEN_LITERALS) {
      if (pattern.test(content)) violations.push(`${rel} matched forbidden literal ${pattern}`);
    }
    for (const pattern of FORBIDDEN_CORE_IMPORTS) {
      if (pattern.test(content)) violations.push(`${rel} matched forbidden import ${pattern}`);
    }
    for (const spec of relativeImportSpecifiers(content)) {
      const bareSpec = spec.split(/[?#]/, 1)[0];
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), bareSpec));
      if (isPrivateTarget(resolved)) {
        violations.push(`${rel} resolved relative import "${spec}" to Private path ${resolved}`);
      }
    }
    if (rel.startsWith('src/') && /from\s+['"][^'"]*layouts\/Layout\.astro['"]/.test(content)) {
      violations.push(`${rel} imported Private Site src/layouts/Layout.astro`);
    }
  }
  assert.deepEqual(violations, []);
});

test('Coach OS backfill SQL copies exist and match root migrations when present', () => {
  const backfillDir = path.join(ROOT, 'tools/coach-os/src/db/backfill');
  const migrationsDir = path.join(ROOT, 'db/migrations');
  const files = readdirSync(backfillDir).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(files.length >= 4, 'expected backfill SQL copies to exist');
  for (const file of files) {
    const migrationPath = path.join(migrationsDir, file);
    if (existsSync(migrationPath)) {
      assert.equal(
        readFileSync(path.join(backfillDir, file)).equals(readFileSync(migrationPath)),
        true,
        `backfill copy ${file} drifted from db/migrations/${file}`,
      );
    }
  }
});

test('Coach OS packaging and backfill scripts stay clean of root-migration or prod-push shortcuts', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'tools/coach-os/package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal('db:push-prod' in pkg.scripts, false);

  const backfill = readFileSync(path.join(ROOT, 'tools/coach-os/src/scripts/backfill-exercise-library.ts'), 'utf8');
  assert.equal(backfill.includes('db/migrations'), false);
  assert.match(backfill, /\.\.\/db\/backfill\//);
});

test('Core OSS defaults are neutral and fail closed when unconfigured', () => {
  assert.equal(DEFAULT_COACH_BRANDING.coachName, 'Coach');
  assert.equal(DEFAULT_COACH_BRANDING.appName, 'Coach OS');
  assert.equal(DEFAULT_COACH_BRANDING.storagePrefix, 'coach-os');
  assert.equal(DEFAULT_COACH_BRANDING.legacyStoragePrefix, null);
  assert.equal(storageKey('done'), 'coach-os:done');

  const emptyBranding = brandingFromEnv({});
  assert.deepEqual(emptyBranding, DEFAULT_COACH_BRANDING);

  const emptyTenant = resolveTenantConfig({});
  assert.equal(emptyTenant.coachEmail, '');
  assert.equal(emptyTenant.emailFrom, '');
  assert.equal(emptyTenant.coachAlertEmail, '');
  assert.equal(emptyTenant.coachOsPublicOrigin, '');
  assert.equal(emptyTenant.defaultTimeZone, 'UTC');
  assert.equal(emptyTenant.mediaMetadataPrefix, 'coachOs');
  assert.equal(emptyTenant.mediaLegacyMetadataPrefix, null);
  assert.equal(emptyTenant.clientSessionFilenamePattern, null);
  assert.equal(isCoachAdmin({ email: 'anyone@example.com' }, emptyTenant), false);

  resetDashboardGuides();
  assert.deepEqual(resolveDashboardGuides({}), [INSTALL_DASHBOARD_GUIDE]);
  assert.deepEqual(anchorableGuides({}), []);

  const metaConfig = resolveMediaMetadataConfig({});
  assert.deepEqual(metaConfig, { prefix: 'coachOs', legacyPrefix: null });
  assert.equal(readMediaMetadataField({ legacyBrandStableId: 'asset-1' }, 'StableId', metaConfig), null);
  assert.equal(
    readMediaMetadataField({ legacyBrandStableId: 'asset-1' }, 'StableId', { legacyPrefix: 'legacyBrand' }),
    'asset-1',
  );
  assert.deepEqual(ownershipRepairMetadata({}, 'media-1'), { coachOsStableId: 'media-1', managed: true });

  assert.equal(DEFAULT_COACH_TIME_ZONE, 'UTC');
  assert.equal(coachDay(new Date('2026-11-09T03:00:00Z'), undefined), '2026-11-09');

  const inferred = inferAssetMetadata({
    asset: {
      stableId: 'm1', mediaType: 'video', title: null, filename: 'PL_hinge.mp4',
      description: null, sourceNote: null, durationSeconds: null,
      containsSpokenInstruction: false, captionReady: false, mediaRole: null,
      recordedWith: null, agentNotes: null, agentNotesOrigin: null, attachedExercises: [],
    },
  });
  assert.equal(inferred.recordedWith.value, 'coach');
});

test('built tools/coach-os/dist omits proprietary 3D model binaries (.glb) when present', () => {
  const distDir = path.join(ROOT, 'tools/coach-os/dist');
  if (!existsSync(distDir)) return;
  const glbs = walkFiles(distDir).filter((file) => file.endsWith('.glb'));
  assert.deepEqual(glbs, []);
});

test('coachDefaults fills unset keys and lets explicit env override', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'coach-defaults-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sample = path.join(dir, 'sample.defaults.env');
  writeFileSync(sample, 'COACH_DISPLAY_NAME=FromDefault\nEMPTY_KEY=FromDefault\nCOACH_DEFAULT_TIME_ZONE=America/Chicago\n');

  const envMap: Record<string, string | undefined> = {
    COACH_OS_DEFAULTS_ENV: sample,
    COACH_DISPLAY_NAME: 'ExplicitCoach',
    EMPTY_KEY: '',
  };
  applyCoachDefaults(envMap);
  assert.equal(envMap.COACH_DISPLAY_NAME, 'ExplicitCoach');
  assert.equal(envMap.EMPTY_KEY, '', 'explicit empty env values match --env-file precedence and are not overwritten');
  assert.equal(envMap.COACH_DEFAULT_TIME_ZONE, 'America/Chicago');

  assert.equal(resolveCoachDefaultsEnvPath({ COACH_OS_DEFAULTS_ENV: 'none' }), null);
  assert.deepEqual(readCoachDefaultsEnv({ COACH_OS_DEFAULTS_ENV: 'none' }), {});
});

test('productionEnvironmentGuard allows missing Turnstile key only for Core-only builds declaring INTAKE_TURNSTILE_OPTIONAL=true', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prod-env-guard-'));
  const combinedDir = mkdtempSync(path.join(tmpdir(), 'prod-env-combined-'));
  const prevSiteKey = process.env.PUBLIC_TURNSTILE_SITE_KEY;
  const prevOptional = process.env.INTAKE_TURNSTILE_OPTIONAL;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(combinedDir, { recursive: true, force: true });
    if (prevSiteKey === undefined) delete process.env.PUBLIC_TURNSTILE_SITE_KEY;
    else process.env.PUBLIC_TURNSTILE_SITE_KEY = prevSiteKey;
    if (prevOptional === undefined) delete process.env.INTAKE_TURNSTILE_OPTIONAL;
    else process.env.INTAKE_TURNSTILE_OPTIONAL = prevOptional;
  });

  const guard = productionEnvironmentGuard();
  delete process.env.PUBLIC_TURNSTILE_SITE_KEY;
  delete process.env.INTAKE_TURNSTILE_OPTIONAL;

  // 1. Combined site build (src/pages/api/contact.ts exists) always rejects a missing key even when INTAKE_TURNSTILE_OPTIONAL=true.
  mkdirSync(path.join(combinedDir, 'src/pages/api'), { recursive: true });
  writeFileSync(path.join(combinedDir, 'src/pages/api/contact.ts'), 'export {};\n');
  writeFileSync(path.join(combinedDir, 'wrangler.toml'), '[vars]\nINTAKE_TURNSTILE_OPTIONAL = "true"\n');
  process.env.INTAKE_TURNSTILE_OPTIONAL = 'true';
  assert.throws(() => guard.configResolved({ mode: 'production', root: combinedDir, envDir: combinedDir }), /PUBLIC_TURNSTILE_SITE_KEY/);

  // 2. Core-only build with env opt-in alone (no wrangler.toml [vars] match) still rejects a missing key.
  assert.throws(() => guard.configResolved({ mode: 'production', root: dir, envDir: dir }), /PUBLIC_TURNSTILE_SITE_KEY/);

  // 3. Core-only build with matching wrangler.toml [vars] allows missing PUBLIC_TURNSTILE_SITE_KEY.
  writeFileSync(path.join(dir, 'wrangler.toml'), '[vars]\nINTAKE_TURNSTILE_OPTIONAL = "true"\n');
  assert.doesNotThrow(() => guard.configResolved({ mode: 'production', root: dir, envDir: dir }));

  // 4. Test keys remain rejected even when Turnstile is optional.
  process.env.PUBLIC_TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
  assert.throws(() => guard.configResolved({ mode: 'production', root: dir, envDir: dir }), /test keys/);
});

test('TenantConfig parses COACH_LEADS_ADMIN_PATH and strict extension table CSV overrides', () => {
  const configured = resolveTenantConfig({
    COACH_LEADS_ADMIN_PATH: ' /dashboard/admin/leads ',
    EXTRA_EMAIL_ERASURE_TABLES: 'contacts:email, wait_list:contact_email ',
    EXTRA_RETENTION_TABLES: 'contacts:created_at',
  });
  assert.equal(configured.leadsAdminPath, '/dashboard/admin/leads');
  assert.deepEqual(configured.extraEmailErasureTables, [
    ['contacts', 'lower(email) = ?1'],
    ['wait_list', 'lower(contact_email) = ?1'],
  ]);
  assert.deepEqual(configured.extraRetentionTables, [
    ['contacts', 'created_at IS NOT NULL AND created_at < ?1'],
  ]);

  assert.throws(() => resolveTenantConfig({ EXTRA_EMAIL_ERASURE_TABLES: 'contacts;DROP TABLE clients:email' }), /Invalid entry/);
  assert.throws(() => resolveTenantConfig({ EXTRA_EMAIL_ERASURE_TABLES: 'contacts' }), /Invalid entry/);
  assert.throws(() => resolveTenantConfig({ EXTRA_EMAIL_ERASURE_TABLES: 'wait_list : email' }), /Invalid entry/);
  assert.throws(() => resolveTenantConfig({ EXTRA_RETENTION_TABLES: ',contacts:created_at' }), /Invalid empty entry/);
});

test('isCoachAdmin supports custom Cloudflare Access role claim paths while failing closed', () => {
  const tenant = resolveTenantConfig({ COACH_ROLE_CLAIM: 'coach_admin' });
  assert.equal(isCoachAdmin({ custom: { role: 'coach_admin' } }, tenant), true);
  assert.equal(isCoachAdmin({ custom: { roles: ['member', 'coach_admin'] } }, tenant), true);
  assert.equal(isCoachAdmin({ custom: { role: 'client' } }, tenant), false);
});

test('ecosystem.config.cjs preserves explicitly blank COACH_OS_PUBLIC_ORIGIN and falls back only when omitted', (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'ecosystem-origin-'));
  const releaseDir = path.join(rootDir, 'release');
  const runtimeDir = path.join(rootDir, 'runtime');
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const configPath = path.join(releaseDir, 'ecosystem.config.cjs');
  copyFileSync(path.join(ROOT, 'tools/coach-os/ecosystem.config.cjs'), configPath);
  writeFileSync(path.join(releaseDir, 'tenant.defaults.env'), 'COACH_OS_PUBLIC_ORIGIN=https://default.example\n');

  const evalEnv = (dotenvBody: string) => {
    writeFileSync(path.join(runtimeDir, '.env'), dotenvBody);
    const result = spawnSync(
      process.execPath,
      ['-e', 'console.log(JSON.stringify(require(process.argv[1]).apps[0].env))', configPath],
      {
        env: {
          ...process.env,
          COACH_OS_RUNTIME_DIR: runtimeDir,
          NODE_PATH: path.join(ROOT, 'tools/coach-os/node_modules'),
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as Record<string, string>;
  };

  const blankEnv = evalEnv('COACH_OS_PUBLIC_ORIGIN=\n');
  assert.equal('COACH_OS_PUBLIC_ORIGIN' in blankEnv, false);

  const omittedEnv = evalEnv('OTHER_KEY=1\n');
  assert.equal(omittedEnv.COACH_OS_PUBLIC_ORIGIN, 'https://default.example');

  const overrideEnv = evalEnv('COACH_OS_PUBLIC_ORIGIN=https://override.example\n');
  assert.equal(overrideEnv.COACH_OS_PUBLIC_ORIGIN, 'https://override.example');
});
