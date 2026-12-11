// The Dependency audit gate: fails when a lockfile resolves a production
// dependency with a high or critical npm advisory, less the reviewed
// exceptions below. An exception covers one advisory until its recheck date,
// after which the gate fails on it again so someone looks at it afresh.
//
// Usage: node scripts/audit-production.mjs [DIR]   (DIR defaults to .)
// Reads `npm audit --omit=dev --json` for DIR's lockfile; needs no install.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Reviewed advisories the gate tolerates. Each needs the reason it cannot
 * reach us and a recheck date (YYYY-MM-DD); remove it once a fixed release
 * lands in both lockfiles.
 */
export const exceptions = [];

const gated = new Set(['high', 'critical']);

/**
 * Splits an `npm audit --json` report's high and critical advisories into
 * those still failing the gate and those excused by a current exception.
 * Packages that are only "high" because a dependency is collapse into that
 * dependency's advisory, so one bug is one entry.
 */
export function judge(report, exceptionList, today) {
  const advisories = new Map();
  for (const vulnerability of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via) {
      if (typeof via !== 'object' || !gated.has(via.severity)) continue;
      const id = via.url.split('/').pop();
      const entry = advisories.get(id) ?? { id, severity: via.severity, title: via.title, url: via.url, packages: new Set() };
      entry.packages.add(via.name);
      advisories.set(id, entry);
    }
  }
  const failing = [];
  const excused = [];
  for (const advisory of advisories.values()) {
    const exception = exceptionList.find((candidate) => candidate.id === advisory.id);
    if (!exception) failing.push(advisory);
    else if (exception.recheckBy < today) failing.push({ ...advisory, expired: exception.recheckBy });
    else excused.push({ ...advisory, exception });
  }
  const unused = exceptionList.filter((exception) => !advisories.has(exception.id));
  return { failing, excused, unused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? '.';
  const where = dir === '.' ? 'the main app' : dir;
  let output;
  try {
    output = execFileSync('npm', ['--prefix', dir, 'audit', '--omit=dev', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    // npm audit exits 1 whenever it finds anything; the JSON is still on stdout.
    if (!error.stdout) throw error;
    output = error.stdout;
  }
  const report = JSON.parse(output);
  if (report.error) throw new Error(`npm audit failed in ${dir}: ${report.error.summary ?? JSON.stringify(report.error)}`);
  const { failing, excused, unused } = judge(report, exceptions, new Date().toISOString().slice(0, 10));
  const describe = (advisory) => `${advisory.id} (${advisory.severity}) in ${[...advisory.packages].join(', ')}: ${advisory.title} ${advisory.url}`;
  for (const advisory of excused) console.log(`Excused until ${advisory.exception.recheckBy}: ${describe(advisory)}\n  ${advisory.exception.reason}`);
  for (const exception of unused) console.log(`Exception ${exception.id} no longer matches anything in ${where}; remove it once both trees are clear.`);
  for (const advisory of failing) console.error(`${advisory.expired ? `Exception expired ${advisory.expired}: ` : ''}${describe(advisory)}`);
  console.log(failing.length ? `${failing.length} high or critical production advisories in ${where}.` : `No unexcused high or critical production advisories in ${where}.`);
  process.exitCode = failing.length ? 1 : 0;
}
