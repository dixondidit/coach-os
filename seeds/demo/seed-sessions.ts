import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const coachOsDir = process.cwd();
const sessionDataDir = process.env.COACH_OS_SESSION_DATA_DIR || path.join(coachOsDir, 'session-data');
const twoDaysAgo = process.env.DEMO_TWO_DAYS_AGO || new Date(Date.now() - 2 * 86400 * 1000).toISOString().slice(0, 10);
const tomorrow = process.env.DEMO_TOMORROW || new Date(Date.now() + 86400 * 1000).toISOString().slice(0, 10);
const nowSec = Number(process.env.DEMO_NOW_SEC || Math.floor(Date.now() / 1000));
const coachDisplayName = process.env.DEMO_COACH_NAME || 'Coach';
const pubPayloadOut = process.env.DEMO_PUB_PAYLOAD_OUT;

const { SessionStore } = await import(pathToFileURL(path.join(coachOsDir, 'src/lib/sessionStore.ts')).href);
const { emptySessionDraft } = await import(pathToFileURL(path.join(coachOsDir, 'src/lib/sessionReview.ts')).href);

const store = new SessionStore(sessionDataDir);
try {
  const base = emptySessionDraft(twoDaysAgo, 'Hinge & Bracing Check-in');
  const created = store.create(
    'alex.rivera@example.com',
    {
      date: twoDaysAgo,
      title: 'Hinge & Bracing Check-in',
      draft: {
        ...base,
        notes: { ...base.notes, plan: `${coachDisplayName} will send tempo pacing notes before Friday.` },
        recap: {
          ...base.recap,
          overview: 'Reviewed Romanian Deadlift hinge initiation and breathing under load.',
          topics: ['Hinge', 'Tempo'],
          takeaways: 'Bar path stays over midfoot when lats engage before lifting.',
          feedback: 'Energy and bracing control felt consistent across all sets.',
          nextSteps: 'Keep 3-second eccentric tempo this week and log working sets.',
        },
      },
    },
    'demo-session-recap-1',
  );
  const { revision } = store.approve('alex.rivera@example.com', created.id, created.revision, 'recap');
  const pubPayload = store.preparePublication('alex.rivera@example.com', created.id, revision);
  store.confirmPublication(pubPayload, {
    publicationId: pubPayload.publicationId,
    sessionId: created.id,
    clientEmail: 'alex.rivera@example.com',
    revision,
    publishedAt: nowSec * 1000,
  });
  store.agendas.create('alex.rivera@example.com', {
    agendaId: randomUUID(),
    scheduledDate: tomorrow,
    items: [
      { id: 'agenda-1', text: 'Check Goblet Squat bottom pause control', tag: 'check', checked: false },
      { id: 'agenda-2', text: 'Ask how recovery felt after easy loop', tag: 'talk', checked: false },
    ],
  });
  if (pubPayloadOut) {
    writeFileSync(pubPayloadOut, JSON.stringify(pubPayload), 'utf8');
  }
} finally {
  store.close();
}
