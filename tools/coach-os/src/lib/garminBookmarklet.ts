import {
  extractGarminActivityId,
  formatDuration,
  formatMilesInput,
  normalizeRunSourceUrl,
  RUN_LIMITS,
} from '../../../../src/lib/clientRuns';

/**
 * Garmin Connect bookmarklet codec for Coach OS (#570, ADR 0054).
 *
 * Clicking the bookmarklet while viewing a `connect.garmin.com` activity page
 * fetches `/gc-api/activity-service/activity/<id>` using the browser's signed-in
 * Garmin session + CSRF meta token, then opens Coach OS's `/runs/import#<params>`
 * in a new tab. Using the URL fragment (`#`) keeps run data out of HTTP logs and
 * avoids cross-origin writes to Coach OS's pinned-Origin `/api/client-runs`.
 */

export type GarminBookmarkletDraft = {
  runDate: string;
  miles: string;
  duration: string;
  avgHr: string;
  maxHr: string;
  avgCadence: string;
  title: string;
  sourceUrl: string;
  externalId: string | null;
  /** Non-fatal notes when an optional or primary Garmin field was absent/ignored. */
  warnings: string[];
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Validates and strips trailing slashes/paths from the Coach OS origin. */
export function normalizeCoachOsOrigin(rawOrigin: string): string {
  const parsed = new URL(rawOrigin);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Coach OS origin must be http(s): ${rawOrigin}`);
  }
  return parsed.origin;
}

/**
 * Builds the `javascript:...` bookmarklet URI targeting `<coachOsOrigin>/runs/import#<params>`.
 * Deliberately keeps pure ASCII with no literal `#` or `%` so browsers never truncate or
 * mis-decode the URI when dragged to a bookmarks bar or copied into a bookmark manager.
 */
export function buildGarminBookmarkletHref(coachOsOrigin: string): string {
  const origin = normalizeCoachOsOrigin(coachOsOrigin);
  const originLiteral = JSON.stringify(origin);

  const lines = [
    '(async()=>{',
    "const m=location.hostname.endsWith('garmin.com')&&/(?:modern\\/|app\\/)?activity\\/(\\d{5,20})/.exec(location.pathname);",
    "if(!m){alert('Open a Garmin Connect activity page first.');return;}",
    'const id=m[1];',
    "const w=window.open('about:blank','_blank');",
    "try{if(w&&w.document){w.document.title='Coach OS';w.document.body.innerText='Loading run from Garmin...';}}catch{}",
    'try{',
    "const csrf=document.querySelector('meta[name=\"csrf-token\"]')?.getAttribute('content')||'';",
    "const h={'DI-Backend':'connectapi.garmin.com',Accept:'application/json'};",
    "if(csrf)h['connect-csrf-token']=csrf;",
    "const r=await fetch('/gc-api/activity-service/activity/'+id,{credentials:'include',headers:h});",
    "if(!r.ok)throw new Error('Garmin returned HTTP '+r.status+'. Make sure you are signed in to Garmin Connect.');",
    'const d=await r.json();',
    "const s=(d&&typeof d.summaryDTO==='object'&&d.summaryDTO)?d.summaryDTO:d;",
    'const p=new URLSearchParams();',
    "const dt=String(s.startTimeLocal||d.startTimeLocal||s.startTimeGMT||'').slice(0,10);",
    "if(/^\\d{4}-\\d{2}-\\d{2}$/.test(dt))p.set('d',dt);",
    "if(typeof s.distance==='number'&&s.distance>0)p.set('m',String(Math.round(s.distance*100)/100));",
    "const sec=(typeof s.movingDuration==='number'&&s.movingDuration>0)?Math.round(s.movingDuration):(typeof s.duration==='number'&&s.duration>0?Math.round(s.duration):0);",
    "if(sec>0)p.set('s',String(sec));",
    'const hr=s.averageHR??s.averageHeartRateInBeatsPerMinute;',
    "if(typeof hr==='number'&&hr>0)p.set('hr',String(Math.round(hr)));",
    'const mhr=s.maxHR??s.maxHeartRateInBeatsPerMinute;',
    "if(typeof mhr==='number'&&mhr>0)p.set('mhr',String(Math.round(mhr)));",
    'const cad=s.averageRunCadence??s.averageRunningCadenceInStepsPerMinute??s.averageRunCadenceInStepsPerMinute;',
    "if(typeof cad==='number'&&cad>0)p.set('cad',String(Math.round(cad)));",
    "if(typeof d.activityName==='string'&&d.activityName.trim())p.set('t',d.activityName.trim());",
    "p.set('u','https://connect.garmin.com/modern/activity/'+id);",
    `const url=${originLiteral}+'/runs/import'+String.fromCharCode(35)+p.toString();`,
    'if(w&&!w.closed){w.opener=null;w.location.href=url;}else{location.href=url;}',
    '}catch(e){',
    'try{if(w&&!w.closed)w.close();}catch{}',
    "alert('Could not pull Garmin run: '+(e&&e.message?e.message:e));",
    '}',
    '})();',
  ];

  return `javascript:${lines.join('')}`;
}

function parseBoundedInt(raw: string | null, min: number, max: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

/**
 * Parses the `#...` fragment produced by `buildGarminBookmarkletHref` into pre-filled
 * form strings for `/runs/import`. Returns null when the hash is empty or contains no
 * recognized run fields.
 */
export function parseGarminBookmarkletHash(rawHash: string): GarminBookmarkletDraft | null {
  const cleaned = rawHash.replace(/^#/, '').trim();
  if (!cleaned) return null;

  const params = new URLSearchParams(cleaned);
  const recognizedKeys = ['d', 'm', 's', 'hr', 'mhr', 'cad', 't', 'u'];
  if (!recognizedKeys.some((key) => params.has(key))) return null;

  const warnings: string[] = [];

  const rawDate = params.get('d')?.trim() ?? '';
  const runDate = DATE_PATTERN.test(rawDate) ? rawDate : '';
  if (rawDate && !runDate) warnings.push('Date from Garmin was invalid; please pick the date.');

  const rawMeters = params.get('m')?.trim() ?? '';
  let miles = '';
  if (rawMeters) {
    const meters = Number(rawMeters);
    if (Number.isFinite(meters) && meters > 0 && meters <= RUN_LIMITS.maxDistanceMeters) {
      miles = formatMilesInput(meters);
    } else {
      warnings.push('Distance from Garmin was out of range; please enter miles.');
    }
  } else {
    warnings.push('Garmin did not report a distance for this activity; enter miles manually.');
  }

  const rawSeconds = params.get('s')?.trim() ?? '';
  let duration = '';
  if (rawSeconds) {
    const seconds = Number(rawSeconds);
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= RUN_LIMITS.maxDurationSeconds) {
      duration = formatDuration(Math.round(seconds));
    } else {
      warnings.push('Duration from Garmin was out of range; please enter duration.');
    }
  } else {
    warnings.push('Garmin did not report a duration for this activity; enter duration manually.');
  }

  const avgHrNum = parseBoundedInt(params.get('hr'), RUN_LIMITS.minHr, RUN_LIMITS.maxHr);
  const maxHrNum = parseBoundedInt(params.get('mhr'), RUN_LIMITS.minHr, RUN_LIMITS.maxHr);
  const safeMaxHr = avgHrNum !== null && maxHrNum !== null && maxHrNum < avgHrNum ? null : maxHrNum;
  const cadenceNum = parseBoundedInt(params.get('cad'), RUN_LIMITS.minCadence, RUN_LIMITS.maxCadence);

  const rawTitle = params.get('t')?.trim() ?? '';
  const title = rawTitle.slice(0, RUN_LIMITS.maxTitleLength);

  const rawUrl = params.get('u')?.trim() ?? '';
  const normalizedUrl = rawUrl ? normalizeRunSourceUrl(rawUrl) : null;
  if (rawUrl && !normalizedUrl) {
    warnings.push('Garmin URL was ignored because it was not a valid https:// link.');
  }
  const sourceUrl = normalizedUrl ?? '';
  const externalId = extractGarminActivityId(sourceUrl);

  return {
    runDate,
    miles,
    duration,
    avgHr: avgHrNum !== null ? String(avgHrNum) : '',
    maxHr: safeMaxHr !== null ? String(safeMaxHr) : '',
    avgCadence: cadenceNum !== null ? String(cadenceNum) : '',
    title,
    sourceUrl,
    externalId,
    warnings,
  };
}
