import assert from 'node:assert/strict';
import test from 'node:test';
import { clientLibraryExercises, type ClientLibraryRow } from '../src/lib/clientExerciseLibrary.ts';
import type { PrescriptionMediaSnapshot } from '../src/lib/prescriptionMedia.ts';
import type { Prescription, ProgramDay } from '../src/lib/programGroups.ts';

function prescription(name: string, extra: Partial<Prescription> = {}): Prescription {
  return { kind: 'prescription', name, perRound: [], uniform: true, notes: '', ...extra };
}

function day(date: string, ...prescriptions: Prescription[]): ProgramDay {
  return { date, title: date, nodes: [{ kind: 'group', rounds: 3, title: 'Main', children: prescriptions }] };
}

function row(id: number, stableId: string, name: string, isActive = 1): ClientLibraryRow {
  return { id, stableId, name, tags: '[]', modality: null, default_demo_url: null, isActive, normalizedAliases: [] };
}

const media = (url: string) => [{ url }] as unknown as PrescriptionMediaSnapshot[];

test('a retired exercise prescribed on 28 days is one historical card showing its newest snapshot', () => {
  const plan: ProgramDay[] = [];
  for (let n = 1; n <= 28; n += 1) {
    const date = `2026-09-${String(n).padStart(2, '0')}`;
    plan.push(day(date, prescription(`Old Lunge ${date}`, { exerciseStableId: 'exercise:old-lunge', demo: { images: [`https://example.test/${date}.jpg`] }, exerciseMedia: media(`media-${date}`) })));
  }
  // Plans are not guaranteed to be in date order: the newest day sits in the middle.
  plan.splice(10, 0, day('2026-10-05', prescription('Old Lunge (newest)', { exerciseStableId: 'exercise:old-lunge', demo: { images: ['https://example.test/newest.jpg'] }, exerciseMedia: media('media-newest') })));

  const cards = clientLibraryExercises(plan, [], [row(7, 'exercise:old-lunge', 'Old Lunge', 0)]);

  assert.equal(cards.length, 1);
  assert.deepEqual(
    { stableId: cards[0].stableId, name: cards[0].name, demo: cards[0].default_demo_url, media: cards[0].exerciseMedia, historical: cards[0].isHistoricalSnapshot },
    { stableId: 'exercise:old-lunge', name: 'Old Lunge (newest)', demo: 'https://example.test/newest.jpg', media: media('media-newest'), historical: true },
  );
});

test('name-only prescriptions with no Library Exercise collapse by normalized name', () => {
  const plan = [
    day('2026-09-01', prescription('Wall Sit', { demo: { images: ['https://example.test/first.jpg'] } })),
    day('2026-09-08', prescription('  wall sit ', { demo: { images: ['https://example.test/second.jpg'] } })),
    day('2026-09-15', prescription('WALL SIT', { demo: { images: ['https://example.test/third.jpg'] } }), prescription('Dead Bug')),
  ];

  const cards = clientLibraryExercises(plan, [], []);

  assert.deepEqual(cards.map((card) => [card.name, card.default_demo_url]).sort(), [
    ['Dead Bug', null],
    ['WALL SIT', 'https://example.test/third.jpg'],
  ]);
});

test('the later day in the plan wins when two prescriptions share a date', () => {
  const plan = [
    day('2026-09-01', prescription('Wall Sit', { demo: { images: ['https://example.test/earlier.jpg'] } })),
    day('2026-09-01', prescription('Wall Sit', { demo: { images: ['https://example.test/later.jpg'] } })),
  ];

  const cards = clientLibraryExercises(plan, [], []);

  assert.equal(cards.length, 1);
  assert.equal(cards[0].default_demo_url, 'https://example.test/later.jpg');
});

test('stableId and name keys stay separate, and active exercises appear once with no historical card', () => {
  const plan = [
    day('2026-09-01', prescription('Goblet Squat', { exerciseStableId: 'exercise:goblet' }), prescription('Retired Row', { exerciseStableId: 'exercise:gone' }), prescription('Retired Row')),
    day('2026-09-08', prescription('Goblet Squat', { exerciseStableId: 'exercise:goblet' }), prescription('Retired Row', { exerciseStableId: 'exercise:gone' }), prescription('Retired Row')),
  ];

  const cards = clientLibraryExercises(plan, [3], [row(1, 'exercise:goblet', 'Goblet Squat'), row(3, 'exercise:assigned', 'Band Pull-Apart')]);

  assert.deepEqual(cards.map((card) => [card.stableId.replace(/^historical:\d+$/, 'historical:*'), card.name, Boolean(card.isHistoricalSnapshot)]), [
    ['exercise:goblet', 'Goblet Squat', false],
    ['exercise:assigned', 'Band Pull-Apart', false],
    ['exercise:gone', 'Retired Row', true],
    ['historical:*', 'Retired Row', true],
  ]);
});
