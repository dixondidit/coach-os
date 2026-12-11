/**
 * The excerpts of a client's living file that the Client Cockpit shows: the
 * current block, open threads, any explicit guardrails and the body. The file
 * stays on the Coach OS machine; only these selected lines go to the browser,
 * never the whole file. See docs/coach-os/client-files.md for the format.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { clientFileName, openThreads, resolveClientFilesDir } from './clientFilesPaths';
import { sectionLines } from './clientFilesSchema';

export type ClientFileContext =
  | { available: false; reason: string }
  | {
      available: true;
      /** ISO time the file was last written. */
      lastEditedAt: string;
      /** Filled lines of `## Current block`; null when the section is missing or still the blank template. */
      currentBlock: string[] | null;
      /** Bullet texts under `## Open threads`, placeholders dropped. */
      openThreads: string[];
      /** Lines of an explicit `## Guardrails` section; null when the file has none. */
      guardrails: string[] | null;
      /** Lines of `## Body`, as written (citations kept); null when missing or empty. */
      body: string[] | null;
    };

/** A template line nobody has filled in: `- Focus:` with nothing after the colon, or the literal runs placeholder. */
function isBlankTemplateLine(line: string): boolean {
  return /^\s*[-*]\s*[^:]+:\s*$/.test(line) || /^\s*[-*]\s*Runs:\s*YYYY-MM-DD\s*→\s*YYYY-MM-DD\s*$/.test(line);
}

function orNull(lines: string[]): string[] | null {
  return lines.length ? lines : null;
}

/** Pure: the excerpts of one client file. */
export function clientFileContext(email: string, markdown: string, lastEditedAt: string): ClientFileContext {
  return {
    available: true,
    lastEditedAt,
    currentBlock: orNull(sectionLines(markdown, 'Current block').filter((line) => !isBlankTemplateLine(line))),
    openThreads: openThreads(email, markdown).map((line) => line.text),
    guardrails: orNull(sectionLines(markdown, 'Guardrails')),
    body: orNull(sectionLines(markdown, 'Body')),
  };
}

/**
 * Reads `<clientFilesDir>/<email>.md`. A missing or unreadable file is
 * `{ available: false }`, never a throw; so is an address `clientFileName`
 * refuses, which keeps a path separator in one from reaching the filesystem.
 */
export function loadClientFileContext(email: string, options: { clientFilesDir?: string } = {}): ClientFileContext {
  try {
    const path = join(options.clientFilesDir ?? resolveClientFilesDir(process.env, process.cwd()), clientFileName(email));
    const markdown = readFileSync(path, 'utf8');
    return clientFileContext(email, markdown, statSync(path).mtime.toISOString());
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { available: false, reason: missing ? 'no client file' : 'client file unreadable' };
  }
}
