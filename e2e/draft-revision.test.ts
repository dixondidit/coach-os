import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #372: /api/draft refuses a save built on a draft revision that is no longer
// the stored one, so Build's Save Draft cannot wipe a day the Friday
// draft-workout job saved (and the job cannot wipe Build's). Synthetic
// database only; the real route runs against it.

const directory = mkdtempSync(join(tmpdir(), 'draft-revision-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
const { POST: saveDraft } = await import('../tools/coach-os/src/pages/api/draft');
const { db: localDb } = await import('../tools/coach-os/src/db');
test.after(() => { localDb.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'draft-revision@example.test';
const weekStart = '2026-11-16';
const workout = (date: string, title: string) => ({ date, title, nodes: [{ kind: 'group', rounds: 3, children: [{ kind: 'prescription', name: 'Goblet Squat', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' }] }] });
const placeholder = (date: string) => ({ date, title: '', nodes: [] });

async function post(body: Record<string, unknown>) {
  const response = await saveDraft({ request: new Request('https://coach.invalid/api/draft', { method: 'POST', body: JSON.stringify({ email, weekStart, coachNotes: null, ...body }) }) } as Parameters<typeof saveDraft>[0]);
  return { status: response.status, body: await response.json() as { success?: boolean; savedAt?: number | null; conflict?: boolean; error?: string } };
}
const stored = () => local.prepare('SELECT week_plan, coach_notes, saved_at FROM local_drafts WHERE client_email = ?').get(email) as { week_plan: string; coach_notes: string | null; saved_at: number } | undefined;
const titles = () => (JSON.parse(stored()!.week_plan) as Array<{ date: string; title: string }>).map((day) => `${day.date} ${day.title}`);
const reset = () => local.prepare('DELETE FROM local_drafts WHERE client_email = ?').run(email);

test('Save Draft built on a stale revision gets 409 and leaves the agent\'s day alone', async () => {
  reset();
  // Build opens the client while Coach's draft holds an empty week.
  const opened = await post({ weekPlan: [placeholder('2026-11-16'), placeholder('2026-11-18')], expectedSavedAt: null });
  assert.equal(opened.status, 200);
  const buildRevision = opened.body.savedAt!;
  // Friday 5 pm: the job reads that draft and fills Monday.
  const agent = await post({ weekPlan: [workout('2026-11-16', 'Agent Monday'), placeholder('2026-11-18')], expectedSavedAt: buildRevision });
  assert.equal(agent.status, 200);
  assert.ok(agent.body.savedAt! > buildRevision, 'every save moves the revision, even within one second');
  // Coach clicks Save Draft in the tab he opened before 5 pm.
  const stale = await post({ weekPlan: [placeholder('2026-11-16'), workout('2026-11-18', 'Coach Wednesday')], expectedSavedAt: buildRevision });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.conflict, true);
  assert.equal(stale.body.savedAt, agent.body.savedAt);
  assert.deepEqual(titles(), ['2026-11-16 Agent Monday', '2026-11-18 '], 'the agent\'s day survives');
  assert.equal(stored()!.saved_at, agent.body.savedAt);
  // After a reload Build holds the current revision and its save goes through.
  const reloaded = await post({ weekPlan: [workout('2026-11-16', 'Agent Monday'), workout('2026-11-18', 'Coach Wednesday')], expectedSavedAt: agent.body.savedAt });
  assert.equal(reloaded.status, 200);
  assert.deepEqual(titles(), ['2026-11-16 Agent Monday', '2026-11-18 Coach Wednesday']);
});

test('expecting no draft is refused once one exists; a draft that is gone is free to save', async () => {
  reset();
  const first = await post({ weekPlan: [workout('2026-11-16', 'Agent Monday')], expectedSavedAt: null });
  assert.equal(first.status, 200);
  const second = await post({ weekPlan: [workout('2026-11-17', 'Build Tuesday')], expectedSavedAt: null });
  assert.equal(second.status, 409, 'a sender that saw no draft must not replace one saved since');
  assert.deepEqual(titles(), ['2026-11-16 Agent Monday']);
  // Publication consumes the draft row; a later save from an editor that knew it has nothing to overwrite.
  reset();
  const after = await post({ weekPlan: [workout('2026-11-17', 'Build Tuesday')], expectedSavedAt: first.body.savedAt });
  assert.equal(after.status, 200);
  assert.deepEqual(titles(), ['2026-11-17 Build Tuesday']);
});

test('saves without a revision stay unconditional, and a malformed revision is a 400', async () => {
  reset();
  assert.equal((await post({ weekPlan: [workout('2026-11-16', 'A')] })).status, 200);
  const blind = await post({ weekPlan: [workout('2026-11-16', 'B')] });
  assert.equal(blind.status, 200);
  assert.deepEqual(titles(), ['2026-11-16 B']);
  for (const bad of ['123', -1, 1.5]) {
    const response = await post({ weekPlan: [workout('2026-11-16', 'C')], expectedSavedAt: bad });
    assert.equal(response.status, 400, String(bad));
  }
  assert.deepEqual(titles(), ['2026-11-16 B']);
});
