/**
 * client:drafts: lets an agent write a reply for the coach to finish and send
 * (issue #79). No command sends anything or marks a message read. Every command
 * prints JSON.
 *
 *   list --email E                              the client's unsent replies
 *   write --email E --conversation ID|--video ID --text T
 *         [--notify yes|no] [--replaces SAVE_ID]  start a draft, or replace an agent's that `list` shows
 *         with --video, also or instead of --text:
 *         [--still S ...] [--pair S,S ...]        up to 4 stills, each at a time in seconds. A pair is one still, side by side or stacked
 *         [--save-to DIR]                         off the Coach OS host: where the video is copied to grab them
 *   clear --email E --conversation ID|--video ID   remove an agent's draft
 *
 * `write` and `clear` take `--dry-run`, which writes nothing. A draft the coach
 * has written in is never changed or removed. Stills need FFmpeg, and archive
 * the video first when needed. Find the times with `client:videos sheet`.
 *
 * Point `--url U`, `COACH_OS_SESSION_AGENDA_URL` or `COACH_OS_PUBLIC_ORIGIN`
 * at the Coach OS server, as for `client:agenda`.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { clearDraft, listDrafts, writeDraft, type DraftRef } from '../lib/clientDraftsClient';
import { clientVideosDir } from '../lib/clientVideoArchive';
import { grabStills, type StillTimes } from '../lib/clientVideosClient';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { agendaConnection } from '../lib/sessionAgendaClient';

applyCoachDefaults();

const USAGE = `Usage: client:drafts list --email E
       client:drafts write --email E (--conversation ID | --video MESSAGE_ID) --text T [--notify yes|no] [--replaces SAVE_ID] [--dry-run]
                     with --video: [--still SECONDS ...] [--pair SECONDS,SECONDS ...] [--save-to DIR], and --text is optional
       client:drafts clear --email E (--conversation ID | --video MESSAGE_ID) [--dry-run]
       (add --url U for a local dev server)
The coach sends. No command here can.
`;

const FLAGS = {
  list: ['email', 'url'],
  write: ['email', 'conversation', 'video', 'text', 'notify', 'replaces', 'still', 'pair', 'save-to', 'dry-run', 'url'],
  clear: ['email', 'conversation', 'video', 'dry-run', 'url'],
};

/** `12.4`, or `2.1,14.8` for a pair. */
function times(value: string, flag: 'still' | 'pair'): StillTimes {
  const given = value.split(',').map(time => time.trim());
  if (given.length !== (flag === 'pair' ? 2 : 1) || !given.every(time => /^\d+(\.\d+)?$/.test(time))) throw new Error(flag === 'pair' ? '--pair is two times in seconds, like 2.1,14.8' : '--still is a time in seconds, like 12.4');
  return given.map(Number) as StillTimes;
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
    email: string, conversation: string, video: string, text: string, notify: string, replaces: string, url: string, 'save-to': string,
    still: { ...string, multiple: true }, pair: { ...string, multiple: true }, 'dry-run': { type: 'boolean' },
  } });
  const unused = Object.keys(values).find(name => !FLAGS[command as keyof typeof FLAGS].includes(name));
  if (unused) throw new Error(`${command} does not take --${unused}`);
  const email = values.email?.trim().toLowerCase();
  if (!email) throw new Error('--email is required');
  const deps = { fetch, connection: agendaConnection(process.env, undefined, values.url) };
  const dryRun = values['dry-run'];
  const ref = (): DraftRef => {
    if (Boolean(values.conversation) === Boolean(values.video)) throw new Error('Give either --conversation or --video');
    return values.conversation ? { email, conversationId: values.conversation } : { email, videoMessageId: values.video!.toLowerCase() };
  };
  let result: unknown;
  if (command === 'list') result = await listDrafts(deps, email);
  else if (command === 'clear') result = await clearDraft(deps, ref(), dryRun);
  else {
    const wanted = [...(values.still ?? []).map(value => times(value, 'still')), ...(values.pair ?? []).map(value => times(value, 'pair'))];
    if (!values.text?.trim() && !wanted.length) throw new Error('--text is required');
    if ((wanted.length || values['save-to']) && !values.video) throw new Error('Stills go with --video');
    if (values.notify !== undefined && !['yes', 'no'].includes(values.notify)) throw new Error('--notify is yes or no');
    const target = ref();
    const stills = wanted.length && 'videoMessageId' in target
      ? await grabStills({ ...deps, videosDir: clientVideosDir() }, { email, messageId: target.videoMessageId }, wanted, { saveTo: values['save-to'], dryRun }) : undefined;
    result = await writeDraft(deps, target, { text: values.text, ...(values.notify ? { notify: values.notify === 'yes' } : {}), stills },
      { dryRun, replaces: values.replaces });
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`client:drafts: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
