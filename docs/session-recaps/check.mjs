// Runs the invented cases in prototype.html through the real recap code.
// From the repo root: node --import tsx docs/session-recaps/check.mjs
// No network, no model calls. The session store is a temporary folder.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { sessionPublicationPayloadSchema } from '../../src/lib/sessionPublication.ts';
import { latestCoachNote } from '../../src/lib/sessionPublicationRoute.ts';
import { readCloseout } from '../../tools/coach-os/src/lib/sessionCloseout.ts';
import { generateSessionRecapMetadata } from '../../tools/coach-os/src/lib/sessionRecapMetadata.ts';
import { emptySessionDraft } from '../../tools/coach-os/src/lib/sessionReview.ts';
import { SessionStore } from '../../tools/coach-os/src/lib/sessionStore.ts';

const html = readFileSync(new URL('./prototype.html', import.meta.url), 'utf8');
const block = (id) => html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`))[1];
const cases = JSON.parse(block('data'));
const logic = vm.createContext({});
vm.runInContext(block('logic'), logic);

const words = (texts) => texts.join(' ').replaceAll('**', '').split(/\s+/).filter((word) => /\w/.test(word)).length;

/** The real rest-day card query, answered with one published payload. */
const cardToday = async (payload) => (await latestCoachNote({
  prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ payload: JSON.stringify(payload), published_at: 1, unread: 0 }] }) }) }),
}, payload.clientEmail))?.text ?? '';

const dir = mkdtempSync(path.join(tmpdir(), 'recap-prototype-'));
const store = new SessionStore(dir);
const results = [];

/** A stored session with its private plan and dictation, linked to an agenda that holds the live note. */
function seed(item, recap) {
  const base = emptySessionDraft(item.date, 'Synthetic session');
  const draft = {
    ...base, recap: { ...recap, topics: [] }, notes: { ...base.notes, plan: item.plan }, dictation: { ...base.dictation, note: item.dictation },
    segments: item.segments.map((segment, index) => ({ id: `s${index}`, start: segment.start, end: segment.start + 5, speaker: segment.speaker, text: segment.text, reviewed: false })),
  };
  const session = store.create(item.email, { date: item.date, title: draft.title, draft }, randomUUID());
  const { agenda } = store.agendas.create(item.email, {
    agendaId: randomUUID(), scheduledDate: item.date, liveNote: item.liveNote,
    items: item.agenda.map((bullet, index) => ({ id: `b${index}`, text: bullet.text, tag: '', checked: bullet.checked })),
  });
  const linked = store.agendas.linkSession(item.email, agenda.agendaId, agenda.revision, session.id);
  store.agendas.update(item.email, agenda.agendaId, linked.revision, { status: 'closed' });
  return { session: store.get(item.email, session.id), draft };
}
const promises = (item, sessionId) => readCloseout({ sessions: store, triageDir: path.join(dir, sessionId), clientName: () => item.name }, item.email, { sessionId }, true).promises.length;

try {
  for (const item of cases) {
    const drafted = { Today: item.current, A: item.fields.draft };
    const { withheld, ...todayEdits } = item.currentReviewed;
    const edits = { Today: todayEdits, A: item.fields.reviewed ?? {} };
    for (const version of ['Today', 'A']) {
      const recap = { ...drafted[version], ...edits[version] };
      const row = { session: item.name, version, 'words drafted': words(Object.values(drafted[version])), 'words after review': words(Object.values(recap)), 'fields the coach edits': Object.keys(edits[version]).length };
      if (version === 'Today' && withheld) {
        results.push({ ...row, 'words after review': 'left unpublished' });
        continue;
      }
      const { session, draft } = seed(item, recap);
      if (!Object.values(recap).some(Boolean)) {
        // What stops an empty recap from finishing today: approval, and overview generation inside the job.
        assert.throws(() => store.approve(item.email, session.id, session.revision, 'recap'), /takeaways are required/);
        await assert.rejects(generateSessionRecapMetadata(recap, { apiKey: 'unused', send: () => assert.fail('no request expected') }), /no client-facing content/);
        results.push(row);
        continue;
      }
      assert.throws(() => store.preparePublication(item.email, session.id, session.revision), /Approve the current saved recap/);
      const approved = store.approve(item.email, session.id, session.revision, 'recap');
      const payload = sessionPublicationPayloadSchema.parse(store.preparePublication(item.email, session.id, approved.revision));
      // Exactly the recap is published. The live note, dictation, plan and transcript are stored beside it and stay behind.
      assert.deepEqual(payload, { publicationId: payload.publicationId, sessionId: session.id, clientEmail: item.email, revision: approved.revision, date: item.date,
        overview: recap.overview, topics: [], recap: { takeaways: recap.takeaways, feedback: recap.feedback, nextSteps: recap.nextSteps } });
      // The prototype's Today card matches the real one, in either order of owners.
      const swapped = { ...payload, recap: { ...payload.recap, nextSteps: recap.nextSteps.split('\n').reverse().join('\n') } };
      for (const sent of [payload, swapped]) assert.equal(logic.restDayCard(sent.recap.nextSteps, false), await cardToday(sent));
      const found = promises(item, session.id);
      assert.ok(found <= 1 || version === 'A');
      if (version === 'A') {
        // A's "From me:" label stops Closeout seeing that the recap and the plan hold one promise. Without it they merge.
        const plain = seed(item, { ...recap, nextSteps: recap.nextSteps.replaceAll('**From me:** ', '') });
        assert.equal(found, 2);
        assert.equal(promises(item, plain.session.id), 1);
      }
      results.push({ ...row, 'rest-day card': logic.restDayCard(recap.nextSteps, version === 'A'), 'promises in Closeout now': found });
      // Editing afterwards needs a new approval.
      const edited = store.save(item.email, session.id, approved.revision, { ...draft, recap: { ...draft.recap, overview: `${recap.overview} Edited.` } });
      assert.throws(() => store.preparePublication(item.email, session.id, edited.revision), /Approve the current saved recap/);
    }

    // B, as drafted and after the example review: every item in the recap is under its own type, and nothing else is there.
    const moments = structuredClone(item.moments);
    const sections = { Did: 'did', Cue: 'did', 'I saw': 'saw', 'Told me': 'told', Shown: 'shown', Planned: 'planned' };
    const lengths = [];
    for (const stage of ['drafted', 'reviewed']) {
      if (stage === 'reviewed') for (const moment of moments.items) moment.state = moments.review[moment.id] ?? moment.state;
      const recap = logic.momentsRecap(moments);
      for (const phrase of item.private) assert.ok(!JSON.stringify(recap).toLowerCase().includes(phrase.toLowerCase()), `${item.name} B ${stage}: "${phrase}" was sent`);
      for (const moment of moments.items) {
        if (moment.state !== 'in') assert.ok(!JSON.stringify(recap).includes(moment.text), `${item.name} B ${stage}: ${moment.id} was sent`);
        else if (moment.keep) assert.equal(recap.cue.text, moment.text);
        else assert.ok(recap[sections[moment.kind]].includes(moment.text), `${item.name} B ${stage}: ${moment.id} is missing`);
      }
      lengths.push(recap ? words([recap.note, recap.cue?.movement ?? '', recap.cue?.text ?? '', ...['did', 'saw', 'told', 'shown', 'planned', 'you', 'me'].flatMap((key) => recap[key])]) : 0);
    }
    results.push({ session: item.name, version: 'B', 'words drafted': lengths[0], 'words after review': lengths[1], 'items to confirm': moments.items.filter((moment) => item.moments.review[moment.id]).length });
  }
  // Older recaps have no labels, and a coach-only list should not become the client's reminder.
  assert.equal(logic.restDayCard('- Walk twice.\n- I will call.', true), 'Walk twice.');
  assert.equal(logic.restDayCard('- **From me:** A video tomorrow.', true), '');
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(results, null, 2));
console.log('All checks passed.');
