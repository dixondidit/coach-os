import { randomUUID } from 'node:crypto';
import { conditionalPlanPublicationSql, PlanPublicationConflict } from '../../../../src/lib/planPublication';
import {
  mediaPublicationHistorySql,
  publishPlanWithConservativeMediaHistory,
} from './planMediaPublication';

const STAGING_TABLE = 'client_plan_publish_staging';
// D1 caps each SQL statement at 100,000 bytes. Leave room for the UPDATE,
// identifiers, and SQL escaping rather than treating characters as bytes.
const MAX_ESCAPED_CHUNK_BYTES = 90_000;

type Awaitable<T> = T | Promise<T>;

type StagedPlanRow = {
  email: string;
  valid: number;
  characters: number;
};

export type WranglerPlanPublicationIo = {
  executeFile: (statements: string[]) => Awaitable<void>;
  query: <T>(statement: string) => Awaitable<T[]>;
  reportCleanupError?: (error: unknown) => void;
};

const sqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

function chunksForSql(value: string): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const codePoint of value) {
    const escaped = codePoint === "'" ? "''" : codePoint;
    const escapedBytes = Buffer.byteLength(escaped, 'utf-8');
    if (current.length > 0 && currentBytes + escapedBytes > MAX_ESCAPED_CHUNK_BYTES) {
      chunks.push(current.join(''));
      current = [];
      currentBytes = 0;
    }
    current.push(codePoint);
    currentBytes += escapedBytes;
  }
  if (current.length > 0) chunks.push(current.join(''));
  return chunks;
}

function stageStatements(publicationId: string, email: string, data: string): string[] {
  const publicationIdSql = sqlLiteral(publicationId);
  return [
    `CREATE TABLE IF NOT EXISTS ${STAGING_TABLE} (
      publication_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      data TEXT NOT NULL
    );`,
    `DELETE FROM ${STAGING_TABLE} WHERE publication_id = ${publicationIdSql};`,
    `INSERT INTO ${STAGING_TABLE} (publication_id, email, data)
     VALUES (${publicationIdSql}, ${sqlLiteral(email)}, '');`,
    ...chunksForSql(data).map((chunk) =>
      `UPDATE ${STAGING_TABLE} SET data = data || ${sqlLiteral(chunk)} WHERE publication_id = ${publicationIdSql};`
    ),
  ];
}

function validationStatement(publicationId: string): string {
  return `SELECT email, json_valid(data) AS valid, length(data) AS characters
          FROM ${STAGING_TABLE}
          WHERE publication_id = ${sqlLiteral(publicationId)}`;
}

function publicationStatement(publicationId: string, baselineId: string | null): string {
  return conditionalPlanPublicationSql(`SELECT email, data,
      ${baselineId === null ? 'NULL' : `(SELECT data FROM ${STAGING_TABLE} WHERE publication_id = ${sqlLiteral(baselineId)})`} AS expected_data
      FROM ${STAGING_TABLE} WHERE publication_id = ${sqlLiteral(publicationId)}
      ${baselineId === null ? '' : `AND EXISTS (SELECT 1 FROM ${STAGING_TABLE} WHERE publication_id = ${sqlLiteral(baselineId)})`}`);
}

/**
 * Publishes a plan through Wrangler, which has no transactions and caps each
 * statement at 100 KB: stage it in chunks, prove it reassembled intact, then
 * make the one conditional write the client sees. `productionD1` supplies the
 * Wrangler IO; tests supply a SQLite stand-in.
 */
export async function publishPlanWithWrangler(input: {
  email: string;
  data: string;
  expectedData: string | null;
  io: WranglerPlanPublicationIo;
  publicationId?: string;
}): Promise<void> {
  const { io } = input;
  const publicationId = input.publicationId || randomUUID();
  const baselineId = `${publicationId}:baseline`;

  try {
    await io.executeFile([
      ...stageStatements(publicationId, input.email, input.data),
      ...(input.expectedData === null ? [] : stageStatements(baselineId, input.email, input.expectedData)),
    ]);

    const [staged] = await io.query<StagedPlanRow>(validationStatement(publicationId));
    const expectedCharacters = [...input.data].length;
    if (
      !staged ||
      staged.email !== input.email ||
      Number(staged.valid) !== 1 ||
      Number(staged.characters) !== expectedCharacters
    ) {
      throw new Error(
        `Staged plan for ${input.email} did not assemble intact ` +
        `(${staged?.characters ?? 0} of ${expectedCharacters} characters, json_valid=${staged?.valid ?? 0}). ` +
        'Nothing was published.',
      );
    }

    if (input.expectedData !== null) {
      const [baseline] = await io.query<StagedPlanRow>(validationStatement(baselineId));
      if (!baseline || baseline.email !== input.email || Number(baseline.valid) !== 1 || Number(baseline.characters) !== [...input.expectedData].length) {
        throw new Error('Staged plan baseline did not assemble intact. Nothing was published.');
      }
    }

    await publishPlanWithConservativeMediaHistory({
      data: input.data,
      recordHistory: async (stableIds) => {
        const statement = mediaPublicationHistorySql(stableIds, sqlLiteral);
        if (statement) await io.executeFile([`${statement};`]);
      },
      publishPlan: async () => {
        const rows = await io.query<{ email: string }>(publicationStatement(publicationId, input.expectedData === null ? null : baselineId));
        if (rows.length !== 1) throw new PlanPublicationConflict();
      },
    });
  } finally {
    try {
      await io.executeFile([`DELETE FROM ${STAGING_TABLE} WHERE publication_id IN (${sqlLiteral(publicationId)}, ${sqlLiteral(baselineId)});`]);
    } catch (cleanupError) {
      io.reportCleanupError?.(cleanupError);
    }
  }
}
