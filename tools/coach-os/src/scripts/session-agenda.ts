/**
 * client:agenda — reads and writes a client's Session Agendas on Coach OS
 * (issue #462), for prep and workshop workflows. `push`
 * writes exactly the bullets it is given, so run it only after coach approval.
 *
 *   list --email E                          every active agenda, then recently closed ones
 *   read-outcomes --email E [--days N]      what is approved for coming sessions, and for past
 *                                           ones (28 days by default) the ticked items, the
 *                                           unticked ones and the live note
 *   push --email E --date YYYY-MM-DD [--agenda-id ID] [--dry-run] < approved.json
 *
 * `push` reads `{"items": [...]}` on stdin. An item is a string, or
 * `{"text": "...", "tag": "check"}`; give `"id"` to edit a stored bullet in
 * place. It updates the client's active agenda on that date if there is one
 * (ticks and the live note are kept), else creates one. `--agenda-id` edits
 * that agenda, and moves it to `--date`. `--dry-run` prints the request and
 * writes nothing.
 *
 * Point `--url U`, `COACH_OS_SESSION_AGENDA_URL`, or `COACH_OS_PUBLIC_ORIGIN`
 * at your Coach OS server (for example `http://localhost:4322` in local dev).
 */
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { coachDay } from '../lib/dateKeys';

applyCoachDefaults();
import { AgendaError, agendaConnection, agendaOutcomes, filePendingAgendaIds, listAgendas, pushAgenda, type ApprovedItem } from '../lib/sessionAgendaClient';
import { mirrorHasActiveClient } from '../lib/sessionClientRegistry';

const USAGE = 'Usage: client:agenda list --email E | read-outcomes --email E [--days N] | push --email E --date YYYY-MM-DD [--agenda-id ID] [--dry-run] < approved.json   (add --url U for a local dev server)\n';

/** Flags that take a value, and the switches that take none. Anything else, or the wrong shape, is refused before any request. */
const VALUE_FLAGS = ['email', 'date', 'agenda-id', 'days', 'url'];
const SWITCHES = ['dry-run'];

function readFlags(argv: string[]): { values: Record<string, string>; switches: Set<string> } {
  const values: Record<string, string> = {};
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name !== null && SWITCHES.includes(name)) { switches.add(name); continue; }
    if (name === null || !VALUE_FLAGS.includes(name)) throw new AgendaError(`unexpected argument "${argv[i]}"`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new AgendaError(`--${name} needs a value`);
    values[name] = value;
    i += 1;
  }
  return { values, switches };
}

function print(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  const { values, switches } = readFlags(rest);
  const text = (name: string): string | undefined => values[name];
  const required = (name: string) => {
    const value = text(name);
    if (value === undefined) throw new AgendaError(`--${name} is required`);
    return value;
  };
  const cwd = process.cwd();
  const deps = { fetch, connection: agendaConnection(process.env, undefined, text('url')) };

  switch (command) {
    case 'list':
      print({ agendas: await listAgendas(deps, required('email')) });
      return;
    case 'read-outcomes': {
      const days = text('days') === undefined ? undefined : Number(text('days'));
      if (days !== undefined && !(Number.isInteger(days) && days > 0)) throw new AgendaError('--days must be a whole number of days');
      print(agendaOutcomes(await listAgendas(deps, required('email')), coachDay(), days));
      return;
    }
    case 'push': {
      const email = required('email').trim().toLowerCase();
      const date = required('date');
      // An agenda under a mistyped email would be stored and never seen.
      const mirrorPath = process.env.COACH_OS_DB_PATH ?? join(cwd, 'coach.db');
      if (!existsSync(mirrorPath)) throw new AgendaError(`${mirrorPath} is missing; run sync:pull first`);
      if (!mirrorHasActiveClient(mirrorPath, email)) throw new AgendaError(`${email} is not an active client`);
      const input = JSON.parse(readFileSync(0, 'utf8')) as ApprovedItem[] | { items?: ApprovedItem[] };
      const items = Array.isArray(input) ? input : input.items ?? [];
      const sessionDataDir = process.env.COACH_OS_SESSION_DATA_DIR ?? join(cwd, '.session-data');
      const pending = filePendingAgendaIds(join(sessionDataDir, 'session-agendas', 'pending.json'));
      print(await pushAgenda({ ...deps, pending }, { email, date, items, agendaId: text('agenda-id'), dryRun: switches.has('dry-run') }));
      return;
    }
    default:
      process.stdout.write(USAGE);
      if (command !== 'help') process.exitCode = 2;
  }
}

main().catch((error) => {
  process.stderr.write(`client:agenda: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
