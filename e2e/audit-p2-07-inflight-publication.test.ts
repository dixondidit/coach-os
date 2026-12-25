// P2 follow-up: a Build publication that succeeds after the coach kept working
// must settle only what the request carried. PlanBuilder captures the request
// at the click and applies `settlePublication` when the response arrives.
import assert from 'node:assert/strict';
import test from 'node:test';
import { settlePublication, type PublicationCapture } from '../tools/coach-os/src/lib/planBuilderPublication';

type Session = { date: string; title: string };
const session = (date: string, title = date): Session => ({ date, title });

function clickPublish(staged: Record<string, Session>, week: Session[], savedRevision = 3, draftSaves = 1): PublicationCapture<Session> {
  return { staged, published: [...Object.values(staged), ...week], savedRevision, draftSaves };
}

test('with no work during the request, every submitted staged session settles and the published content becomes the baseline', () => {
  const staged = { '2026-10-21': session('2026-10-21') };
  const capture = clickPublish(staged, [session('2026-10-14')]);
  const settled = settlePublication(capture, { staged, savedRevision: 3, draftSaves: 1 });
  assert.deepEqual(settled.staged, {});
  assert.deepEqual(Object.keys(settled.published).sort(), ['2026-10-14', '2026-10-21']);
  assert.equal(settled.adoptBaseline, true);
});

test('a staged session added or replaced while the request was pending stays staged', () => {
  const submitted = session('2026-10-21', 'Submitted');
  const capture = clickPublish({ '2026-10-21': submitted, '2026-10-22': session('2026-10-22') }, []);
  const replaced = session('2026-10-21', 'Pasted while publishing');
  const added = session('2026-10-28', 'Copied while publishing');
  const settled = settlePublication(capture, {
    staged: { '2026-10-21': replaced, '2026-10-22': capture.staged['2026-10-22'], '2026-10-28': added },
    savedRevision: 3,
    draftSaves: 1,
  });
  assert.deepEqual(settled.staged, { '2026-10-21': replaced, '2026-10-28': added });
  // The published overlay still records what the request carried; staged work wins when the week reopens.
  assert.equal(settled.published['2026-10-21'].title, 'Submitted');
});

test('a draft saved while the request was pending remains the saved state and keeps its staged sessions', () => {
  const staged = { '2026-10-21': session('2026-10-21') };
  const capture = clickPublish(staged, [session('2026-10-14')]);
  const settled = settlePublication(capture, { staged, savedRevision: 4, draftSaves: 2 });
  assert.deepEqual(settled.staged, staged);
  assert.equal(settled.adoptBaseline, false);
});

test('a week change that re-baselined the editor settles submitted staging without overriding that baseline', () => {
  const staged = { '2026-10-21': session('2026-10-21') };
  const capture = clickPublish(staged, [session('2026-10-14')]);
  const settled = settlePublication(capture, { staged, savedRevision: 4, draftSaves: 1 });
  assert.deepEqual(settled.staged, {});
  assert.equal(settled.adoptBaseline, false);
});

test('a published week staged by leaving it while the request was pending settles, and later edits to it do not', () => {
  const capture = clickPublish({}, [session('2026-10-14', 'Submitted'), session('2026-10-15', 'Submitted')]);
  const settled = settlePublication(capture, {
    staged: { '2026-10-14': session('2026-10-14', 'Submitted'), '2026-10-15': session('2026-10-15', 'Edited while pending') },
    savedRevision: 3,
    draftSaves: 1,
  });
  assert.deepEqual(settled.staged, { '2026-10-15': session('2026-10-15', 'Edited while pending') });
});
