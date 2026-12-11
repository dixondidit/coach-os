import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  cleanTitle,
  inferAssetMetadata,
  matchExercise,
  normalizeExerciseName,
  transcriptFromVtt,
  type InferenceAssetFacts,
  type InferenceExercise,
  type InferenceInput,
} from '../src/lib/mediaMetadataInference';

function exercise(name: string, over: Partial<InferenceExercise> = {}): InferenceExercise {
  return {
    stableId: `ex-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    canonicalName: name,
    isActive: true,
    isPrimary: false,
    tags: [],
    aliases: [],
    ...over,
  };
}

function asset(over: Partial<InferenceAssetFacts> = {}): InferenceAssetFacts {
  return {
    stableId: 'media-1',
    mediaType: 'image',
    title: null,
    filename: null,
    description: null,
    sourceNote: null,
    durationSeconds: null,
    containsSpokenInstruction: false,
    captionReady: false,
    mediaRole: null,
    recordedWith: null,
    agentNotes: null,
    agentNotesOrigin: null,
    attachedExercises: [],
    ...over,
  };
}

function infer(over: Partial<InferenceAssetFacts> = {}, extra: Omit<InferenceInput, 'asset'> = {}) {
  return inferAssetMetadata({ asset: asset(over), ...extra });
}

const HIP_HINGE = exercise('Hip Hinge');

const LIBRARY: InferenceExercise[] = [
  exercise('Hamstring Curls'),
  exercise('Kneeling Hamstring Curls'),
  exercise('Bench Press'),
  exercise('Romanian Deadlift', { aliases: ['RDL'] }),
  exercise('Standing Flexion Stretch with Dowel'),
  exercise('Lying Leg Curl'),
  exercise('Seated Leg Curl'),
  exercise('Bridge with March'),
  exercise('Old Retired Move', { isActive: false }),
];

test('the module imports only mediaModel and no Node, DOM or Astro APIs', () => {
  const source = readFileSync(new URL('../src/lib/mediaMetadataInference.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^import[^;]*from\s+'([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['./mediaModel']);
  assert.doesNotMatch(source, /\b(?:document|window|process|Buffer)\./);
  assert.doesNotMatch(source, /from\s+'(?:node:|astro)/);
});

// ---------------------------------------------------------------------------
// cleanTitle

test('cleanTitle strips extensions and the glued mp4 artefact without pluralising', () => {
  assert.equal(cleanTitle('Bicep-ISO-Flexionmp4.gif'), 'Bicep ISO Flexion');
  assert.equal(cleanTitle('Shoudler-CARs-PL_01.mp4'), 'Shoudler CARs Pl');
  assert.equal(cleanTitle('clip.MOV'), 'Clip');
  assert.equal(cleanTitle('still.webp'), 'Still');
});

test('cleanTitle removes junk tokens', () => {
  assert.equal(cleanTitle('Bridge-marches_captioned_000.gif'), 'Bridge Marches');
  assert.equal(cleanTitle('01_Standing-Flexion-Stretch-with-Dowel.mp4'), 'Standing Flexion Stretch with Dowel');
  assert.equal(cleanTitle('Squat-Copy-Final-VO-Vert.mov'), 'Squat');
  assert.equal(cleanTitle('Hip-Hinge-(instruct).mp4'), 'Hip Hinge');
  assert.equal(cleanTitle('Hip Hinge instruct'), 'Hip Hinge');
  assert.equal(cleanTitle('lunge_001_captioneds.gif'), 'Lunge');
});

test('cleanTitle drops "fixed" only when it sits next to "audio"', () => {
  assert.equal(cleanTitle('squat_fixed_audio.mp4'), 'Squat');
  assert.equal(cleanTitle('squat_audio_fixed.mp4'), 'Squat');
  assert.equal(cleanTitle('Fixed Plank'), 'Fixed Plank');
});

test('cleanTitle preserves the coach\'s acronyms in canonical casing', () => {
  assert.equal(cleanTitle('trx-overhead-pushup.gif'), 'TRX Overhead Pushup');
  assert.equal(cleanTitle('bench-TSpine-PAILs-RAILs.gif'), 'Bench T-Spine PAILs-RAILs');
  assert.equal(cleanTitle('bench-T-Spine-pails-rails.gif'), 'Bench T-Spine PAILs-RAILs');
  assert.equal(cleanTitle('db_rdl_to_row'), 'DB RDL to Row');
  assert.equal(cleanTitle('hip CARS'), 'Hip CARs');
  assert.equal(cleanTitle('IR/ER shoulder rotation'), 'IR/ER Shoulder Rotation');
  assert.equal(cleanTitle('kb swing'), 'KB Swing');
});

test('cleanTitle keeps small words lower-case except first, and keeps &', () => {
  assert.equal(cleanTitle('the-big-lift'), 'The Big Lift');
  assert.equal(cleanTitle('Push-&-Pull'), 'Push & Pull');
  assert.equal(cleanTitle('step ON the box'), 'Step on the Box');
  assert.equal(cleanTitle('PUSH UP vs PULL UP'), 'Push Up vs Pull Up');
});

test('cleanTitle drops stray end punctuation but keeps balanced brackets', () => {
  assert.equal(cleanTitle('Squat-'), 'Squat');
  assert.equal(cleanTitle('_Squat_'), 'Squat');
  assert.equal(cleanTitle('Squat ('), 'Squat');
  assert.equal(cleanTitle('Squat (Barbell)'), 'Squat (Barbell)');
  assert.equal(cleanTitle('Squat (Barbell) 01'), 'Squat (Barbell)');
  assert.equal(cleanTitle('squat   to    stand'), 'Squat to Stand');
});

test('cleanTitle returns the trimmed input when nothing is left', () => {
  assert.equal(cleanTitle('  01.gif '), '01.gif');
  assert.equal(cleanTitle(''), '');
});

// ---------------------------------------------------------------------------
// title

test('title: one active Exercise supplies its Canonical Name with high confidence', () => {
  const result = infer({ title: 'old title', attachedExercises: [HIP_HINGE] });
  assert.equal(result.title.value, 'Hip Hinge');
  assert.equal(result.title.confidence, 'high');
  assert.equal(result.title.changed, true);
  assert.equal(infer({ title: '  Hip Hinge ', attachedExercises: [HIP_HINGE] }).title.changed, false);
});

test('title: an archived Exercise next to one active Exercise does not count', () => {
  const result = infer({ attachedExercises: [HIP_HINGE, exercise('Gone', { isActive: false })] });
  assert.equal(result.title.value, 'Hip Hinge');
  assert.equal(result.exercise.status, 'linked');
});

test('title: several Exercises keep the cleaned current value at low confidence', () => {
  const result = infer({ title: 'hip-hinge-captioned', attachedExercises: [HIP_HINGE, exercise('Good Morning')] });
  assert.equal(result.title.value, 'Hip Hinge');
  assert.equal(result.title.confidence, 'low');
  assert.ok(result.flags.includes('Attached to 2 Exercises; title kept from current value'));
  assert.ok(result.flags.includes('Title kept from filename'));
});

test('title: no Exercise falls back to the filename stem at medium confidence', () => {
  const result = infer({ title: null, filename: 'Bicep-ISO-Flexionmp4.gif' });
  assert.equal(result.title.value, 'Bicep ISO Flexion');
  assert.equal(result.title.confidence, 'medium');
  assert.equal(result.title.changed, true);
  assert.ok(result.flags.includes('No Exercise attached'));
  assert.ok(result.flags.includes('Title kept from filename'));
});

test('title: a generic extension on a filename is stripped before cleaning', () => {
  assert.equal(infer({ filename: 'uploads/asset-one.jpg' }).title.value, 'Asset One');
});

test('title: only archived Exercises attached is flagged distinctly', () => {
  const result = infer({ title: 'Squat', attachedExercises: [exercise('Gone', { isActive: false })] });
  assert.equal(result.title.confidence, 'medium');
  assert.ok(result.flags.includes('No active Exercise attached'));
});

test('title: nothing to derive from yields null at low confidence', () => {
  const result = infer({});
  assert.equal(result.title.value, null);
  assert.equal(result.title.confidence, 'low');
  assert.equal(result.title.changed, false);
});

// ---------------------------------------------------------------------------
// mediaRole

test('role: a captioned gif is instruction', () => {
  const result = infer({ mediaType: 'animation', filename: 'Bridge-marches_captioned_000.gif' });
  assert.equal(result.mediaRole.value, 'instruction');
  assert.equal(result.mediaRole.confidence, 'high');
  assert.equal(result.mediaRole.changed, true);
});

test('role: an (instruct) title or an Instructional tag is instruction', () => {
  assert.equal(infer({ mediaType: 'video', durationSeconds: 5, title: 'Hinge (instruct)' }).mediaRole.value, 'instruction');
  const tagged = infer({ mediaType: 'video', durationSeconds: 5, attachedExercises: [exercise('Hip Hinge', { tags: ['instructional'] })] });
  assert.equal(tagged.mediaRole.value, 'instruction');
  assert.equal(tagged.mediaRole.confidence, 'high');
});

test('role: filename or title naming a recap or intro is a session recap', () => {
  const recap = infer({ mediaType: 'video', durationSeconds: 40, filename: 'week-3-recap.mp4' });
  assert.equal(recap.mediaRole.value, 'session-recap');
  assert.equal(recap.mediaRole.confidence, 'high');
  assert.equal(infer({ mediaType: 'video', durationSeconds: 40, title: 'Intro to hinging' }).mediaRole.value, 'session-recap');
});

test('role: video over 60 seconds with captions or speech is high-confidence instruction', () => {
  const captioned = infer({ mediaType: 'video', durationSeconds: 110, captionReady: true, containsSpokenInstruction: true });
  assert.equal(captioned.mediaRole.value, 'instruction');
  assert.equal(captioned.mediaRole.confidence, 'high');
  assert.equal(infer({ mediaType: 'video', durationSeconds: 61, containsSpokenInstruction: true }).mediaRole.confidence, 'high');
});

test('role: a short silent video is a high-confidence demonstration', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 8 });
  assert.equal(result.mediaRole.value, 'demonstration');
  assert.equal(result.mediaRole.confidence, 'high');
});

test('role: 20 to 60 second video splits on speech at medium confidence', () => {
  const spoken = infer({ mediaType: 'video', durationSeconds: 33, filename: 'PL_shoulder.mp4', containsSpokenInstruction: true });
  assert.equal(spoken.mediaRole.value, 'instruction');
  assert.equal(spoken.mediaRole.confidence, 'medium');
  const silent = infer({ mediaType: 'video', durationSeconds: 33 });
  assert.equal(silent.mediaRole.value, 'demonstration');
  assert.equal(silent.mediaRole.confidence, 'medium');
  assert.equal(infer({ mediaType: 'video', durationSeconds: 20, captionReady: true }).mediaRole.value, 'instruction');
  assert.equal(infer({ mediaType: 'video', durationSeconds: 60 }).mediaRole.confidence, 'medium');
});

test('role: gaps in the duration table resolve conservatively and are flagged', () => {
  const longSilent = infer({ mediaType: 'video', durationSeconds: 90 });
  assert.equal(longSilent.mediaRole.value, 'demonstration');
  assert.equal(longSilent.mediaRole.confidence, 'low');
  assert.ok(longSilent.flags.includes('Long silent video; confirm role'));
  const shortSpoken = infer({ mediaType: 'video', durationSeconds: 12, containsSpokenInstruction: true });
  assert.equal(shortSpoken.mediaRole.value, 'instruction');
  assert.equal(shortSpoken.mediaRole.confidence, 'medium');
});

test('role: a video with unknown duration gets no role and a flag', () => {
  const result = infer({ mediaType: 'video', durationSeconds: null });
  assert.equal(result.mediaRole.value, null);
  assert.equal(result.mediaRole.confidence, 'low');
  assert.equal(result.mediaRole.changed, false);
  assert.ok(result.flags.includes('Video duration unknown; role not inferred'));
});

test('role: an image or animation with no markers is a demonstration', () => {
  assert.equal(infer({ mediaType: 'image', filename: 'hip_hinge.webp' }).mediaRole.value, 'demonstration');
  const animation = infer({ mediaType: 'animation', filename: 'hip-hinge.gif' });
  assert.equal(animation.mediaRole.value, 'demonstration');
  assert.equal(animation.mediaRole.confidence, 'high');
});

test('role: dictation beats facts and beats a value that is already set', () => {
  const override = infer({ mediaType: 'video', durationSeconds: 8, mediaRole: 'demonstration' }, { dictation: 'This is a recap of the week' });
  assert.equal(override.mediaRole.value, 'session-recap');
  assert.equal(override.mediaRole.changed, true);
  assert.equal(infer({ mediaType: 'image' }, { dictation: 'Coach explaining the hinge' }).mediaRole.value, 'instruction');
  assert.equal(infer({ mediaType: 'video', durationSeconds: 8 }, { dictation: 'a quick demo loop' }).mediaRole.value, 'demonstration');
  assert.equal(infer({ mediaType: 'image' }, { dictation: 'an anatomy diagram' }).mediaRole.value, 'reference');
  assert.equal(infer({ mediaType: 'image', filename: 'x_captioned.gif' }, { dictation: 'wrap-up for the block' }).mediaRole.value, 'session-recap');
});

test('role: dictation rules fire in order, instruction first', () => {
  assert.equal(infer({ mediaType: 'image' }, { dictation: 'a recap where I explain the hinge' }).mediaRole.value, 'instruction');
});

test('role: an existing role is kept when dictation does not say otherwise', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 110, captionReady: true, mediaRole: 'reference' });
  assert.equal(result.mediaRole.value, 'reference');
  assert.equal(result.mediaRole.confidence, 'high');
  assert.equal(result.mediaRole.changed, false);
  assert.match(result.mediaRole.reason, /already set/);
  const unrelated = infer({ mediaType: 'video', durationSeconds: 110, captionReady: true, mediaRole: 'reference' }, { dictation: 'filmed in the garage' });
  assert.equal(unrelated.mediaRole.value, 'reference');
  assert.equal(unrelated.mediaRole.changed, false);
});

// ---------------------------------------------------------------------------
// recordedWith

test('recordedWith: configurable clientSessionFilenamePattern identifies client session filenames, and defaults to none', () => {
  assert.equal(infer({ mediaType: 'video', filename: 'PL_shoulder-cars.mp4' }).recordedWith.value, 'coach');
  const result = infer({ mediaType: 'video', filename: 'PL_shoulder-cars.mp4' }, { clientSessionFilenamePattern: '^pl[_-]' });
  assert.equal(result.recordedWith.value, 'client-session');
  assert.equal(result.recordedWith.confidence, 'high');
  assert.equal(infer({ filename: 'pl-hinge.mp4' }, { clientSessionFilenamePattern: '^pl[_-]' }).recordedWith.value, 'client-session');
  assert.equal(infer({ filename: 'Shoudler-CARs-PL_01.mp4' }, { clientSessionFilenamePattern: '^pl[_-]' }).recordedWith.value, 'coach');
});

test('recordedWith: a session in the source note or a named person in the description is a client session', () => {
  assert.equal(infer({ sourceNote: '260720 session' }).recordedWith.value, 'client-session');
  assert.equal(infer({ description: 'Hinge cues for Pat' }).recordedWith.value, 'client-session');
  assert.equal(infer({ description: 'Good for beginners' }).recordedWith.value, 'coach');
});

test('recordedWith: "From <client\'s> programme" is coach at medium confidence with a flag', () => {
  const result = infer({ sourceNote: 'From Bob\'s 2026 H2 morning exercises' });
  assert.equal(result.recordedWith.value, 'coach');
  assert.equal(result.recordedWith.confidence, 'medium');
  assert.ok(result.flags.includes('Source note names a client\'s programme; confirm coach-recorded vs client-session'));
});

test('recordedWith: a lower-case underscore webp still is low-confidence stock', () => {
  const result = infer({ mediaType: 'image', filename: 'hip_hinge_01.webp' });
  assert.equal(result.recordedWith.value, 'stock');
  assert.equal(result.recordedWith.confidence, 'low');
  assert.ok(result.flags.includes('Lower-case webp still; confirm stock vs coach vs ai-generated'));
  assert.equal(infer({ mediaType: 'image', filename: 'Hip-Hinge.webp' }).recordedWith.value, 'coach');
  assert.equal(infer({ mediaType: 'animation', filename: 'hip_hinge.webp' }).recordedWith.value, 'coach');
});

test('recordedWith: otherwise the default is coach at high confidence (the ticket rule)', () => {
  const result = infer({ mediaType: 'video', filename: 'Hip-Hinge.mp4' });
  assert.equal(result.recordedWith.value, 'coach');
  assert.equal(result.recordedWith.confidence, 'high');
  assert.equal(result.recordedWith.reason, 'Default: coach-recorded (no client, stock or AI signal).');
  assert.deepEqual(result.flags.filter((flag) => /coach/i.test(flag)), []);
});

test('recordedWith: dictation naming a person is a client session', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 30 }, { dictation: 'this is Pat doing a hip hinge…' });
  assert.equal(result.recordedWith.value, 'client-session');
  assert.equal(result.recordedWith.confidence, 'high');
  assert.equal(infer({}, { dictation: 'Recorded with Pat last Tuesday' }).recordedWith.value, 'client-session');
  assert.equal(infer({}, { dictation: 'that was my client' }).recordedWith.value, 'client-session');
  assert.equal(infer({}, { dictation: 'a session with the new intake' }).recordedWith.value, 'client-session');
});

test('recordedWith: equipment and AI tool names after "with" are not mistaken for clients', () => {
  assert.equal(infer({}, { dictation: 'I filmed this with Dumbbells' }).recordedWith.value, 'coach');
  assert.equal(infer({}, { dictation: 'generated with Midjourney' }).recordedWith.value, 'ai-generated');
});

test('recordedWith: dictation for stock, ai-generated and coach', () => {
  assert.equal(infer({}, { dictation: 'downloaded from a stock site' }).recordedWith.value, 'stock');
  assert.equal(infer({}, { dictation: 'it is licensed footage' }).recordedWith.value, 'stock');
  assert.equal(infer({}, { dictation: 'AI made this one' }).recordedWith.value, 'ai-generated');
  assert.equal(infer({}, { dictation: 'sora clip' }).recordedWith.value, 'ai-generated');
  assert.equal(infer({}, { dictation: 'that is me doing the hinge' }).recordedWith.value, 'coach');
  assert.equal(infer({}, { dictation: 'I recorded this at home' }).recordedWith.value, 'coach');
});

test('recordedWith: an existing value is kept unless dictation names a different one', () => {
  const kept = infer({ recordedWith: 'stock', filename: 'PL_hinge.mp4' });
  assert.equal(kept.recordedWith.value, 'stock');
  assert.equal(kept.recordedWith.confidence, 'high');
  assert.equal(kept.recordedWith.changed, false);
  assert.equal(infer({ recordedWith: 'stock' }, { dictation: 'nothing relevant here' }).recordedWith.value, 'stock');
  const changed = infer({ recordedWith: 'stock' }, { dictation: 'that is me' });
  assert.equal(changed.recordedWith.value, 'coach');
  assert.equal(changed.recordedWith.changed, true);
});

// ---------------------------------------------------------------------------
// agentNotes

test('agentNotes: reviewed notes are never overwritten', () => {
  const result = infer(
    { agentNotes: 'Hand-written by the coach.', agentNotesOrigin: 'reviewed', mediaType: 'video', durationSeconds: 33 },
    { dictation: 'cue the hips', transcript: 'hips back' },
  );
  assert.equal(result.agentNotes.value, 'Hand-written by the coach.');
  assert.equal(result.agentNotes.confidence, 'high');
  assert.equal(result.agentNotes.changed, false);
  assert.ok(!result.flags.includes('Notes drafted, origin generated'));
});

test('agentNotes: a dictation and transcript draft has the documented shape', () => {
  const result = infer(
    { mediaType: 'video', durationSeconds: 33, containsSpokenInstruction: true, attachedExercises: [HIP_HINGE] },
    { dictation: '  Cue the hip crease.  ', transcript: 'Hello   there.\nPush back.' },
  );
  assert.equal(
    result.agentNotes.value,
    [
      '**Exercise:** Hip Hinge',
      '**Role:** instruction · **Recorded:** coach · 0:33',
      '',
      '**Coach says:** Cue the hip crease.',
      '',
      '**Transcript (auto, en):** Hello there. Push back.',
      '',
      '_Drafted by inference; review before relying on angles or timestamps._',
    ].join('\n'),
  );
  assert.equal(result.agentNotes.confidence, 'medium');
  assert.equal(result.agentNotes.changed, true);
  assert.ok(result.flags.includes('Notes drafted, origin generated'));
  assert.equal(result.needsReview, true);
});

test('agentNotes: a transcript-only draft is low confidence and omits the dictation section', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 110, captionReady: true, containsSpokenInstruction: true }, { transcript: 'Welcome to the hinge.' });
  assert.equal(result.agentNotes.confidence, 'low');
  assert.ok(result.agentNotes.value!.startsWith('**Exercise:** unlinked\n**Role:** instruction · **Recorded:** coach · 1:50\n\n**Transcript (auto, en):** Welcome to the hinge.'));
  assert.ok(!result.agentNotes.value!.includes('Coach says'));
});

test('agentNotes: the transcript is truncated to 4000 characters with an ellipsis', () => {
  const long = 'word '.repeat(2000);
  const value = infer({ mediaType: 'video', durationSeconds: 90, captionReady: true }, { transcript: long }).agentNotes.value!;
  const line = value.split('\n').find((candidate) => candidate.startsWith('**Transcript'))!;
  const body = line.slice('**Transcript (auto, en):** '.length);
  assert.ok(body.endsWith(' …'));
  assert.ok(body.length <= 4002);
  assert.ok(body.length > 3990);
  const short = infer({ mediaType: 'video', durationSeconds: 90, captionReady: true }, { transcript: 'brief' }).agentNotes.value!;
  assert.ok(!short.includes('…'));
});

test('agentNotes: a silent gif has nothing to draft, with no flag', () => {
  const result = infer({ mediaType: 'animation', filename: 'hinge.gif', attachedExercises: [HIP_HINGE], recordedWith: 'coach' });
  assert.equal(result.agentNotes.value, null);
  assert.equal(result.agentNotes.confidence, 'high');
  assert.equal(result.agentNotes.changed, false);
  assert.match(result.agentNotes.reason, /Nothing to draft/);
  assert.deepEqual(result.flags, []);
});

test('agentNotes: a spoken video without dictation or transcript is low confidence and flagged', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 45, containsSpokenInstruction: true });
  assert.equal(result.agentNotes.value, null);
  assert.equal(result.agentNotes.confidence, 'low');
  assert.ok(result.flags.includes('Spoken video without a transcript'));
});

test('agentNotes: existing generated notes survive a run with nothing new to draft', () => {
  const result = infer({ agentNotes: 'Earlier draft', agentNotesOrigin: 'generated', mediaType: 'video', durationSeconds: 45, containsSpokenInstruction: true });
  assert.equal(result.agentNotes.value, 'Earlier draft');
  assert.equal(result.agentNotes.changed, false);
  assert.ok(!result.flags.includes('Spoken video without a transcript'));
  assert.equal(result.needsReview, true);
});

test('agentNotes: re-running on its own draft reports no change', () => {
  const input: InferenceInput = { asset: asset({ mediaType: 'video', durationSeconds: 33, attachedExercises: [HIP_HINGE] }), dictation: 'Cue the hips' };
  const first = inferAssetMetadata(input);
  assert.equal(first.agentNotes.changed, true);
  const second = inferAssetMetadata({ ...input, asset: { ...input.asset, agentNotes: first.agentNotes.value, agentNotesOrigin: 'generated' } });
  assert.equal(second.agentNotes.value, first.agentNotes.value);
  assert.equal(second.agentNotes.changed, false);
});

test('agentNotes: an unlinked Exercise line uses the matched Exercise when dictation names one', () => {
  const result = infer({ mediaType: 'video', durationSeconds: 30 }, { dictation: 'kneeling hamstring curls', libraryExercises: LIBRARY });
  assert.ok(result.agentNotes.value!.startsWith('**Exercise:** Kneeling Hamstring Curls\n'));
});

// ---------------------------------------------------------------------------
// matchExercise

test('normalizeExerciseName lower-cases, strips punctuation and folds trailing s', () => {
  assert.equal(normalizeExerciseName('  Hamstring   Curls! '), 'hamstring curl');
  assert.equal(normalizeExerciseName('Push-Up (Wide)'), 'push up wide');
  assert.equal(normalizeExerciseName("Farmer's Carry"), 'farmer carry');
  assert.equal(normalizeExerciseName('abs'), 'abs');
  assert.equal(normalizeExerciseName(''), '');
});

test('matchExercise: an exact name in a sentence is matched', () => {
  const result = matchExercise('this is the bench press from Tuesday', LIBRARY);
  assert.equal(result.status, 'matched');
  assert.equal(result.candidates[0].canonicalName, 'Bench Press');
  assert.ok(result.candidates[0].score >= 1);
  assert.match(result.reason, /Bench Press/);
});

test('matchExercise: an alias hit is matched and says so', () => {
  const result = matchExercise('rdl with a barbell', LIBRARY);
  assert.equal(result.status, 'matched');
  assert.equal(result.candidates[0].canonicalName, 'Romanian Deadlift');
  assert.match(result.reason, /alias "RDL"/);
});

test('matchExercise: a fully covered specific name beats the generic name inside it', () => {
  const result = matchExercise('kneeling hamstring curls', LIBRARY);
  assert.equal(result.status, 'matched');
  assert.equal(result.candidates[0].canonicalName, 'Kneeling Hamstring Curls');
  assert.equal(result.candidates[1].canonicalName, 'Hamstring Curls');
});

test('matchExercise: the specific name still wins when word order breaks the substring bonus', () => {
  const result = matchExercise('hamstring curls but kneeling', LIBRARY);
  assert.equal(result.status, 'matched');
  assert.equal(result.candidates[0].canonicalName, 'Kneeling Hamstring Curls');
});

test('matchExercise: the generic name alone matches the generic Exercise with a clear margin', () => {
  const result = matchExercise('hamstring curl', LIBRARY);
  assert.equal(result.status, 'matched');
  assert.equal(result.candidates[0].canonicalName, 'Hamstring Curls');
  assert.equal(result.candidates[1].canonicalName, 'Kneeling Hamstring Curls');
  assert.ok(result.candidates[0].score - result.candidates[1].score >= 0.2);
});

test('matchExercise: two equally plausible Exercises are ambiguous', () => {
  const result = matchExercise('leg curl', LIBRARY);
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.slice(0, 2).map((candidate) => candidate.canonicalName).sort(), ['Lying Leg Curl', 'Seated Leg Curl']);
  assert.match(result.reason, /or/);
});

test('matchExercise: a single weak match is ambiguous, never matched', () => {
  const result = matchExercise('leg curl', [exercise('Lying Leg Curl')]);
  assert.equal(result.status, 'ambiguous');
  assert.match(result.reason, /partial/);
});

test('matchExercise: nothing plausible is unmatched', () => {
  const result = matchExercise('a completely different thing', LIBRARY);
  assert.equal(result.status, 'unmatched');
  assert.deepEqual(result.candidates, []);
});

test('matchExercise: connective words do not carry a match', () => {
  const result = matchExercise('this is a clip with Pat doing a bridge', LIBRARY);
  assert.equal(result.status, 'unmatched');
  assert.equal(result.candidates[0].canonicalName, 'Bridge with March');
  assert.ok(result.candidates[0].score < 0.6);
});

test('matchExercise: archived Exercises are ignored and empty input is not attempted', () => {
  assert.equal(matchExercise('old retired move', LIBRARY).status, 'unmatched');
  assert.equal(matchExercise('   ', LIBRARY).status, 'not-attempted');
  assert.equal(matchExercise('bench press', []).status, 'unmatched');
});

test('matchExercise: returns at most five candidates, best first, and never "linked"', () => {
  const crowded = Array.from({ length: 8 }, (_, index) => exercise(`Hip Thing ${index} Raise`));
  const result = matchExercise('hip thing raise', crowded);
  assert.ok(result.candidates.length <= 5);
  for (let i = 1; i < result.candidates.length; i += 1) assert.ok(result.candidates[i - 1].score >= result.candidates[i].score);
  for (const dictation of ['bench press', 'leg curl', 'zzz', 'kneeling hamstring curls']) assert.notEqual(matchExercise(dictation, LIBRARY).status, 'linked');
});

test('exercise: linked wins over dictation, and matching needs dictation plus a library', () => {
  const linked = infer({ attachedExercises: [HIP_HINGE] }, { dictation: 'bench press', libraryExercises: LIBRARY });
  assert.equal(linked.exercise.status, 'linked');
  assert.equal(linked.exercise.candidates[0].stableId, HIP_HINGE.stableId);

  assert.equal(infer({}, { libraryExercises: LIBRARY }).exercise.status, 'not-attempted');
  assert.equal(infer({}, { dictation: 'bench press' }).exercise.status, 'not-attempted');
  assert.equal(infer({}, { dictation: 'bench press', libraryExercises: LIBRARY }).exercise.status, 'matched');
  assert.equal(infer({ attachedExercises: [HIP_HINGE, exercise('Good Morning')] }, { dictation: 'bench press', libraryExercises: LIBRARY }).exercise.status, 'matched');
});

test('exercise: ambiguous and unmatched results add flags', () => {
  const ambiguous = infer({}, { dictation: 'leg curl', libraryExercises: LIBRARY });
  assert.ok(ambiguous.flags.some((flag) => flag.startsWith('Exercise match is ambiguous:')));
  const unmatched = infer({}, { dictation: 'a completely different thing', libraryExercises: LIBRARY });
  assert.ok(unmatched.flags.includes('No Exercise match; propose a new draft Exercise'));
});

// ---------------------------------------------------------------------------
// transcriptFromVtt

test('transcriptFromVtt strips header, identifiers, timings, NOTE blocks, tags and repeated lines', () => {
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    'Language: en',
    '',
    'NOTE this is a comment',
    'that spans two lines',
    '',
    '1',
    '00:00:00.000 --> 00:00:02.000',
    'Welcome to the <c>hip</c> hinge.',
    '',
    '2',
    '00:00:02.000 --> 00:00:04.000',
    'Welcome to the hip hinge.',
    'Push your hips back.',
    '',
    '00:00:04.000 --> 00:00:06.000 align:start',
    '<v Coach>Push your hips back.</v>',
    'Keep a long spine &amp; breathe.',
    '',
  ].join('\n');
  assert.equal(transcriptFromVtt(vtt), 'Welcome to the hip hinge. Push your hips back. Keep a long spine & breathe.');
});

test('transcriptFromVtt copes with CRLF, a missing header blank line, STYLE blocks and empty input', () => {
  const crlf = 'WEBVTT\r\n\r\n00:00:00.000 --> 00:00:01.000\r\nHello\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nWorld\r\n';
  assert.equal(transcriptFromVtt(crlf), 'Hello World');
  assert.equal(transcriptFromVtt('WEBVTT\n00:00:00.000 --> 00:00:01.000\nStraight in'), 'Straight in');
  assert.equal(transcriptFromVtt('WEBVTT\n\nSTYLE\n::cue { color: red }\n\n00:00:00.000 --> 00:00:01.000\nStyled'), 'Styled');
  assert.equal(transcriptFromVtt('WEBVTT\n\n'), '');
  assert.equal(transcriptFromVtt(''), '');
});

// ---------------------------------------------------------------------------
// needsReview

test('needsReview is false only when every field is high, nothing is flagged and notes are not pending review', () => {
  const settled = infer({
    mediaType: 'animation',
    filename: 'hinge.gif',
    attachedExercises: [HIP_HINGE],
    mediaRole: 'demonstration',
    recordedWith: 'coach',
  });
  assert.equal(settled.title.confidence, 'high');
  assert.equal(settled.mediaRole.confidence, 'high');
  assert.equal(settled.recordedWith.confidence, 'high');
  assert.equal(settled.agentNotes.confidence, 'high');
  assert.deepEqual(settled.flags, []);
  assert.equal(settled.needsReview, false);
});

test('needsReview is true when any single field falls below high', () => {
  const base = { mediaType: 'animation' as const, filename: 'hinge.gif', attachedExercises: [HIP_HINGE], mediaRole: 'demonstration' as const, recordedWith: 'coach' as const };
  assert.equal(infer({ ...base, recordedWith: null, sourceNote: "From Bob's 2026 H2 morning exercises" }).needsReview, true); // programme source note is medium
  assert.equal(infer({ ...base, attachedExercises: [] }).needsReview, true); // title medium
  assert.equal(infer({ ...base, mediaType: 'video', mediaRole: null, durationSeconds: 33 }).needsReview, true); // role medium
});

test('needsReview is true while notes are generated and false once they are reviewed', () => {
  const base = { mediaType: 'animation' as const, filename: 'hinge.gif', attachedExercises: [HIP_HINGE], mediaRole: 'demonstration' as const, recordedWith: 'coach' as const };
  const generated = infer({ ...base, agentNotes: 'Draft', agentNotesOrigin: 'generated' });
  assert.deepEqual(generated.flags, []);
  assert.equal(generated.agentNotes.confidence, 'high');
  assert.equal(generated.needsReview, true);
  const reviewed = infer({ ...base, agentNotes: 'Done', agentNotesOrigin: 'reviewed' });
  assert.equal(reviewed.needsReview, false);
});

test('needsReview collects flags from every field once each', () => {
  const result = infer(
    { mediaType: 'video', durationSeconds: null, filename: 'PL_hinge.mp4', containsSpokenInstruction: true },
    { dictation: 'leg curl', libraryExercises: LIBRARY },
  );
  assert.equal(result.needsReview, true);
  assert.equal(new Set(result.flags).size, result.flags.length);
  assert.ok(result.flags.includes('No Exercise attached'));
  assert.ok(result.flags.includes('Video duration unknown; role not inferred'));
  assert.ok(result.flags.includes('Notes drafted, origin generated'));
  assert.ok(result.flags.some((flag) => flag.startsWith('Exercise match is ambiguous:')));
});

test('the result carries the asset stableId', () => {
  assert.equal(infer({ stableId: 'media-42' }).stableId, 'media-42');
});
