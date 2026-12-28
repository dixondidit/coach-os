/**
 * client:videos: lets an agent go through client videos, mark where the
 * movement starts, suggest stills and write a review brief for the coach,
 * without marking any message read (issues #78, #84 and #85). Every command
 * prints JSON. Times are in seconds from the beginning of the video.
 *
 *   list [--email E]                      videos in conversations not yet addressed, in the order to answer them
 *   archive --email E --message ID        archive the video if needed and print its local path
 *           [--save-to DIR]               off the Coach OS host: copy it into DIR
 *   mark --email E --message ID --start S [--end S]
 *   clear --email E --message ID          remove an agent's marks
 *   sheet --email E --message ID --out DIR    a contact sheet across the movement, each frame with its time
 *         [--count N] [--start S] [--end S]
 *   frames --email E --message ID --out DIR --at S [--at S ...]   full-size frames
 *   suggest --email E --message ID        up to 8 stills for the coach's Mark up; replaces an agent's last ones
 *           --still "S REASON" ... --pair "S,S REASON" ...
 *   withdraw --email E --message ID       take back an agent's suggestions
 *   facts --email E --message ID          what a review brief is written from
 *   brief --email E --message ID          the coach's private brief; replaces the last one
 *         --stream-uid UID                the footage it was written from, as facts gives it
 *         --question T | --no-question    what the client asked, in one line
 *         [--pain QUOTE ...]              copied from what the client wrote with this video
 *         [--exercise NAME | --workout DATE --occurrence ID [--set N [--side left|right]]]   when none is attached
 *         [--rep S ...]                   when each rep starts
 *         [--check "S PLACE" ...]         up to 3 places to look, never findings
 *
 * `archive`, `mark`, `clear`, `suggest`, `withdraw` and `brief` take `--dry-run`, which
 * writes nothing. The coach's own marks are never overwritten or cleared, and
 * what the coach dismissed is not suggested again. `sheet`, `frames`,
 * `suggest` and a `brief` with times archive the video first when needed, and
 * take `--save-to` as `archive` does. They need FFmpeg.
 *
 * `facts` and `brief` are refused until the coach turns briefs on with
 * COACH_OS_REVIEW_BRIEFS=true.
 *
 * Frames and text shown to a hosted model leave this machine. README.md says
 * what each command prints, and how to find the start locally instead.
 *
 * Point `--url U`, `COACH_OS_SESSION_AGENDA_URL` or `COACH_OS_PUBLIC_ORIGIN`
 * at the Coach OS server, as for `client:agenda`.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { clientVideosDir } from '../lib/clientVideoArchive';
import { archiveVideo, briefSource, contactSheet, fullFrames, listVideos, markVideo, suggestStills, withdrawStills, writeBrief, type StillIdea } from '../lib/clientVideosClient';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { agendaConnection } from '../lib/sessionAgendaClient';

applyCoachDefaults();

const USAGE = `Usage: client:videos list [--email E]
       client:videos archive --email E --message ID [--save-to DIR] [--dry-run]
       client:videos mark --email E --message ID --start SECONDS [--end SECONDS] [--dry-run]
       client:videos clear --email E --message ID [--dry-run]
       client:videos sheet --email E --message ID --out DIR [--count N] [--start SECONDS] [--end SECONDS] [--save-to DIR]
       client:videos frames --email E --message ID --out DIR --at SECONDS [--at SECONDS ...] [--save-to DIR]
       client:videos suggest --email E --message ID [--still "SECONDS REASON" ...] [--pair "SECONDS,SECONDS REASON" ...] [--save-to DIR] [--dry-run]
       client:videos withdraw --email E --message ID [--dry-run]
       client:videos facts --email E --message ID
       client:videos brief --email E --message ID --stream-uid UID (--question TEXT | --no-question) [--pain QUOTE ...]
                     [--exercise NAME | --workout DATE --occurrence ID [--set N [--side left|right]]]
                     [--rep SECONDS ...] [--check "SECONDS PLACE" ...] [--save-to DIR] [--dry-run]
       (add --url U for a local dev server)
Frames and text shown to a hosted model leave this machine.
`;

const FLAGS = {
  list: ['email', 'url'],
  archive: ['email', 'message', 'save-to', 'dry-run', 'url'],
  mark: ['email', 'message', 'start', 'end', 'dry-run', 'url'],
  clear: ['email', 'message', 'dry-run', 'url'],
  sheet: ['email', 'message', 'out', 'count', 'start', 'end', 'save-to', 'url'],
  frames: ['email', 'message', 'out', 'at', 'save-to', 'url'],
  suggest: ['email', 'message', 'still', 'pair', 'save-to', 'dry-run', 'url'],
  withdraw: ['email', 'message', 'dry-run', 'url'],
  facts: ['email', 'message', 'url'],
  brief: ['email', 'message', 'stream-uid', 'question', 'no-question', 'pain', 'exercise', 'workout', 'occurrence', 'set', 'side', 'rep', 'check', 'save-to', 'dry-run', 'url'],
};

function seconds(value: string, flag: string): number {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error(`--${flag} must be a number of seconds, like 12.4`);
  return Number(value);
}
const milliseconds = (value: string, flag: string) => Math.round(seconds(value, flag) * 1000);

/** `12.4 bottom of rep 3`, or `2.1,14.8 bottom of the first and last rep` for a pair. */
function idea(value: string, flag: 'still' | 'pair'): StillIdea {
  const [, times, reason] = /^\s*(\S+)\s+(\S[\s\S]*)$/.exec(value) ?? [];
  const given = times?.split(',').map(time => seconds(time, flag)) ?? [];
  if (given.length !== (flag === 'pair' ? 2 : 1)) throw new Error(flag === 'pair' ? '--pair is two times and a reason, like "2.1,14.8 bottom of the first and last rep"' : '--still is a time and a reason, like "12.4 bottom of rep 3"');
  return { times: given as StillIdea['times'], reason: reason.trim() };
}

/** `12.4 left knee at the bottom of rep 3`. */
function check(value: string) {
  const [, time, place] = /^\s*(\S+)\s+(\S[\s\S]*)$/.exec(value) ?? [];
  if (!place) throw new Error('--check is a time and a place to look, like "12.4 left knee at the bottom of rep 3"');
  return { seconds: seconds(time, 'check'), place: place.trim() };
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(FLAGS, command)) {
    process.stdout.write(USAGE);
    if (command !== 'help') process.exitCode = 2;
    return;
  }
  const string = { type: 'string' } as const;
  const { values } = parseArgs({ args: rest, options: {
    email: string, message: string, start: string, end: string, 'save-to': string, url: string, out: string, count: string,
    at: { ...string, multiple: true }, still: { ...string, multiple: true }, pair: { ...string, multiple: true },
    'stream-uid': string, question: string, 'no-question': { type: 'boolean' }, pain: { ...string, multiple: true }, exercise: string, workout: string, occurrence: string, set: string, side: string,
    rep: { ...string, multiple: true }, check: { ...string, multiple: true }, 'dry-run': { type: 'boolean' },
  } });
  const unused = Object.keys(values).find(name => !FLAGS[command as keyof typeof FLAGS].includes(name));
  if (unused) throw new Error(`${command} does not take --${unused}`);
  const required = (name: 'email' | 'message' | 'start' | 'out' | 'stream-uid') => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const deps = { fetch, connection: agendaConnection(process.env, undefined, values.url), videosDir: clientVideosDir() };
  const dryRun = values['dry-run'];
  const ref = () => ({ email: required('email').trim().toLowerCase(), messageId: required('message') });
  let result: unknown;
  if (command === 'list') result = await listVideos(deps, values.email);
  else if (command === 'archive') result = await archiveVideo(deps, ref(), { saveTo: values['save-to'], dryRun });
  else if (command === 'clear') result = await markVideo(deps, ref(), null, dryRun);
  else if (command === 'withdraw') result = await withdrawStills(deps, ref(), dryRun);
  else if (command === 'facts') result = await briefSource(deps, ref());
  else if (command === 'brief') {
    if (Boolean(values['no-question']) === (values.question !== undefined)) throw new Error('Give either --question or --no-question');
    if (values.exercise !== undefined && values.workout !== undefined) throw new Error('Give either --exercise or --workout');
    if (Boolean(values.workout) !== Boolean(values.occurrence) || (values.set !== undefined && !values.workout) || (values.side !== undefined && values.set === undefined)) throw new Error('--workout goes with --occurrence, then --set, then --side');
    if (values.side !== undefined && values.side !== 'left' && values.side !== 'right') throw new Error('--side is left or right');
    const round = values.set === undefined ? null : Number(values.set);
    if (round !== null && !(Number.isInteger(round) && round >= 1)) throw new Error('--set is a whole number from 1');
    result = await writeBrief(deps, ref(), required('stream-uid'), {
      question: values.question ?? null,
      pain: values.pain ?? [],
      exercise: values.exercise !== undefined ? { mode: 'exercise', name: values.exercise }
        : values.workout ? { mode: 'set', workoutDate: values.workout, occurrenceId: values.occurrence!, round, side: values.side ?? null } : null,
      reps: (values.rep ?? []).map(time => seconds(time, 'rep')),
      checks: (values.check ?? []).map(check),
    }, { saveTo: values['save-to'], dryRun });
  } else if (command === 'sheet') {
    const count = values.count === undefined ? undefined : Number(values.count);
    if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 60)) throw new Error('--count is a whole number from 1 to 60');
    const at = (flag: 'start' | 'end') => values[flag] === undefined ? undefined : seconds(values[flag], flag);
    result = await contactSheet(deps, ref(), { out: required('out'), count, start: at('start'), end: at('end'), saveTo: values['save-to'] });
  } else if (command === 'frames') {
    if (!values.at) throw new Error('--at is required');
    result = await fullFrames(deps, ref(), values.at.map(time => seconds(time, 'at')), { out: required('out'), saveTo: values['save-to'] });
  } else if (command === 'suggest') {
    const ideas = [...(values.still ?? []).map(value => idea(value, 'still')), ...(values.pair ?? []).map(value => idea(value, 'pair'))];
    if (!ideas.length) throw new Error('Give at least one --still or --pair');
    result = await suggestStills(deps, ref(), ideas, { saveTo: values['save-to'], dryRun });
  } else result = await markVideo(deps, ref(), {
    startMs: milliseconds(required('start'), 'start'),
    endMs: values.end === undefined ? null : milliseconds(values.end, 'end'),
  }, dryRun);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`client:videos: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
