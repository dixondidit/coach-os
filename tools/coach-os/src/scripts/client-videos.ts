/**
 * client:videos: lets an agent go through client videos and mark where the
 * movement starts, without marking any message read (issue #78). Every command
 * prints JSON. Times are in seconds from the beginning of the video.
 *
 *   list [--email E]                      videos in conversations not yet addressed, newest first
 *   archive --email E --message ID        archive the video if needed and print its local path
 *           [--save-to DIR]               off the Coach OS host: copy it into DIR
 *   mark --email E --message ID --start S [--end S]
 *   clear --email E --message ID          remove an agent's marks
 *
 * `archive`, `mark` and `clear` take `--dry-run`, which writes nothing. The
 * coach's own marks are never overwritten or cleared.
 *
 * Frames shown to a hosted model leave this machine. README.md shows how to
 * find the start locally instead.
 *
 * Point `--url U`, `COACH_OS_SESSION_AGENDA_URL` or `COACH_OS_PUBLIC_ORIGIN`
 * at the Coach OS server, as for `client:agenda`.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { clientVideosDir } from '../lib/clientVideoArchive';
import { archiveVideo, listVideos, markVideo } from '../lib/clientVideosClient';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { agendaConnection } from '../lib/sessionAgendaClient';

applyCoachDefaults();

const USAGE = `Usage: client:videos list [--email E]
       client:videos archive --email E --message ID [--save-to DIR] [--dry-run]
       client:videos mark --email E --message ID --start SECONDS [--end SECONDS] [--dry-run]
       client:videos clear --email E --message ID [--dry-run]
       (add --url U for a local dev server)
Frames shown to a hosted model leave this machine.
`;

const FLAGS = {
  list: ['email', 'url'],
  archive: ['email', 'message', 'save-to', 'dry-run', 'url'],
  mark: ['email', 'message', 'start', 'end', 'dry-run', 'url'],
  clear: ['email', 'message', 'dry-run', 'url'],
};

function milliseconds(value: string, flag: string): number {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error(`--${flag} must be a number of seconds, like 12.4`);
  return Math.round(Number(value) * 1000);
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
    email: string, message: string, start: string, end: string, 'save-to': string, url: string, 'dry-run': { type: 'boolean' },
  } });
  const unused = Object.keys(values).find(name => !FLAGS[command as keyof typeof FLAGS].includes(name));
  if (unused) throw new Error(`${command} does not take --${unused}`);
  const required = (name: 'email' | 'message' | 'start') => {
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
  else result = await markVideo(deps, ref(), {
    startMs: milliseconds(required('start'), 'start'),
    endMs: values.end === undefined ? null : milliseconds(values.end, 'end'),
  }, dryRun);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`client:videos: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
