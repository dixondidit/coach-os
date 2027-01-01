// Runs the invented cases in prototype.html through the real recap code.
// From the repo root: node --import tsx docs/session-recaps/check.mjs
// No network, no model calls. The session store is a temporary folder.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { sessionPublicationPayloadSchema } from '../../src/lib/sessionPublication.ts';
import { latestCoachNote } from '../../src/lib/sessionPublicationRoute.ts';
import { readCloseout } from '../../tools/coach-os/src/lib/sessionCloseout.ts';
import { supportingSegment } from '../../tools/coach-os/src/lib/sessionPromises.ts';
import { generateSessionRecapMetadata } from '../../tools/coach-os/src/lib/sessionRecapMetadata.ts';
import { emptySessionDraft } from '../../tools/coach-os/src/lib/sessionReview.ts';
import { SessionStore } from '../../tools/coach-os/src/lib/sessionStore.ts';

const html = readFileSync(new URL('./prototype.html', import.meta.url), 'utf8');
const block = (id) => html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`))[1];
const cases = JSON.parse(block('data'));
const logic = vm.createContext({});
vm.runInContext(block('logic'), logic);

const bullets = (text) => text.split('\n').filter((line) => line.trim()).map((line) => line.replace(/^[-*] /, ''));
const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;
/** A coach promise with nothing in front of it to say whose it is. */
const unlabelled = (line) => /^(I'll|I will)\b/.test(line);

/** The card query, answered with one published payload. */
const cardFor = (payload) => latestCoachNote({
  prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ payload: JSON.stringify(payload), published_at: 1, unread: 0 }] }) }) }),
}, payload.clientEmail);

const dir = mkdtempSync(path.join(tmpdir(), 'recap-prototype-'));
const store = new SessionStore(dir);
const closeoutFor = (item, sessionId) => readCloseout({ sessions: store, triageDir: path.join(dir, sessionId), clientName: () => item.name }, item.email, { sessionId }, true);
const results = [];
try {
  for (const item of cases) {
    const segments = item.segments.map((segment, index) => ({ id: `s${index}`, start: segment.start, end: segment.start + 5, speaker: segment.speaker, text: segment.text, reviewed: false }));
    const fields = item.fields.reviewed ?? item.fields.draft;
    for (const [version, body] of [['Today', item.current], ['A', fields]]) {
      const base = emptySessionDraft(item.date, 'Synthetic session');
      const draft = {
        ...base, segments, recap: { ...body, topics: [] }, notes: { ...base.notes, plan: item.plan },
        dictation: { ...base.dictation, note: item.dictation },
      };
      const created = store.create(item.email, { date: item.date, title: draft.title, draft }, `${item.id}-${version}`);
      const row = { case: item.name, recap: version };
      if (!Object.values(body).some(Boolean)) {
        // The sparse case: what has to change before an empty draft can finish today.
        assert.throws(() => store.approve(item.email, created.id, created.revision, 'recap'), /takeaways are required/);
        await assert.rejects(generateSessionRecapMetadata(body, { apiKey: 'unused', send: () => assert.fail('no request expected') }), /no client-facing content/);
        results.push({ ...row, words: 0, 'rest-day card': '(none)' });
        continue;
      }
      assert.throws(() => store.preparePublication(item.email, created.id, created.revision), /Approve the current saved recap/);
      const approved = store.approve(item.email, created.id, created.revision, 'recap');
      const payload = sessionPublicationPayloadSchema.parse(store.preparePublication(item.email, created.id, approved.revision));
      const sent = JSON.stringify(payload).toLowerCase();
      for (const phrase of [item.dictation, item.liveNote].filter(Boolean)) assert.ok(!sent.includes(phrase.toLowerCase()), `${item.name} ${version}: a private note was sent`);
      const leaked = item.private.filter((phrase) => sent.includes(phrase.toLowerCase()));
      if (version === 'A') assert.deepEqual(leaked, []);
      const steps = bullets(body.nextSteps);
      const lines = [body.takeaways, body.feedback, body.nextSteps].flatMap(bullets);
      const closeout = closeoutFor(item, created.id);
      // A's “From me:” label stops Closeout seeing that the recap and the plan hold one promise. Without it they merge.
      const plain = store.create(item.email, { date: item.date, title: draft.title, draft: { ...draft, recap: { ...draft.recap, nextSteps: body.nextSteps.replaceAll('**From me:** ', '') } } }, `${item.id}-${version}-plain`);
      const merged = closeoutFor(item, plain.id);
      assert.ok(merged.promises.length <= 1);
      assert.equal(closeout.promises.length, merged.promises.length + (version === 'A' ? 1 : 0));
      const card = await cardFor(payload);
      if (version === 'A') assert.ok(card.text.startsWith('For you:'));
      results.push({
        ...row,
        words: wordCount([body.overview, ...lines].join(' ').replaceAll('**', '')),
        'coach actions with no owner label': steps.filter(unlabelled).length,
        'rest-day card': card.text,
        'personal talk sent': leaked.join(', ') || 'no',
        'promises in Closeout': closeout.promises.length,
        'promises in Closeout with the label ignored': merged.promises.length,
        'lines matched to transcript': `${lines.filter((line) => supportingSegment(line, segments)).length} of ${lines.length}`,
      });
      // Editing the wording afterwards must need a new approval.
      const edited = store.save(item.email, created.id, approved.revision, { ...draft, recap: { ...draft.recap, overview: `${body.overview} Edited.` } });
      assert.throws(() => store.preparePublication(item.email, created.id, edited.revision), /Approve the current saved recap/);
    }

    // B: nothing unreviewed or private reaches the client, before or after the example review.
    for (const reviewed of [false, true]) {
      const moments = structuredClone(item.moments);
      if (reviewed) for (const moment of moments.items) moment.state = moments.review[moment.id] ?? moment.state;
      const recap = logic.momentsRecap(moments);
      const sent = JSON.stringify(recap);
      for (const moment of moments.items) if (moment.state !== 'in') assert.ok(!sent.includes(moment.text), `${item.name} B: ${moment.id} was sent`);
      for (const phrase of item.private) assert.ok(!sent.toLowerCase().includes(phrase.toLowerCase()), `${item.name} B: ${phrase}`);
      if (!reviewed) continue;
      const lines = recap ? [recap.note, recap.cue?.movement, recap.cue?.text, ...recap.did, ...recap.saw, ...recap.told, ...recap.shown, ...recap.planned, ...recap.you, ...recap.me].filter(Boolean) : [];
      results.push({ case: item.name, recap: 'B', words: wordCount(lines.join(' ')), 'rest-day card': recap?.you[0] ?? '(none)', 'personal talk sent': 'no' });
    }
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(results, null, 2));
console.log('All checks passed.');
