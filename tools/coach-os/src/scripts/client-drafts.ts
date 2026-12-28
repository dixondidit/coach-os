/**
 * client:drafts: lets an agent write a reply for the coach to finish and send
 * (issue #79). No command sends anything or marks a message read. Every command
 * prints JSON.
 *
 *   list --email E                              the client's unsent replies
 *   write --email E --conversation ID|--video ID --text T
 *         [--notify yes|no] [--replaces SAVE_ID]  start a draft, or replace an agent's that `list` shows
 *   clear --email E --conversation ID|--video ID   remove an agent's draft
 *
 * `write` and `clear` take `--dry-run`, which writes nothing. A draft the coach
 * has written in is never changed or removed.
 *
 * Point `--url U`, `COACH_OS_SESSION_AGENDA_URL` or `COACH_OS_PUBLIC_ORIGIN`
 * at the Coach OS server, as for `client:agenda`.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { clearDraft, listDrafts, writeDraft, type DraftRef } from '../lib/clientDraftsClient';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { agendaConnection } from '../lib/sessionAgendaClient';

applyCoachDefaults();

const USAGE = `Usage: client:drafts list --email E
       client:drafts write --email E (--conversation ID | --video MESSAGE_ID) --text T [--notify yes|no] [--replaces SAVE_ID] [--dry-run]
       client:drafts clear --email E (--conversation ID | --video MESSAGE_ID) [--dry-run]
       (add --url U for a local dev server)
The coach sends. No command here can.
`;

const FLAGS = {
  list: ['email', 'url'],
  write: ['email', 'conversation', 'video', 'text', 'notify', 'replaces', 'dry-run', 'url'],
  clear: ['email', 'conversation', 'video', 'dry-run', 'url'],
};

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(FLAGS, command)) {
    process.stdout.write(USAGE);
    if (command !== 'help') process.exitCode = 2;
    return;
  }
  const string = { type: 'string' } as const;
  const { values } = parseArgs({ args: rest, options: {
    email: string, conversation: string, video: string, text: string, notify: string, replaces: string, url: string, 'dry-run': { type: 'boolean' },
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
    if (!values.text?.trim()) throw new Error('--text is required');
    if (values.notify !== undefined && !['yes', 'no'].includes(values.notify)) throw new Error('--notify is yes or no');
    result = await writeDraft(deps, ref(), { text: values.text, ...(values.notify ? { notify: values.notify === 'yes' } : {}) },
      { dryRun, replaces: values.replaces });
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`client:drafts: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
