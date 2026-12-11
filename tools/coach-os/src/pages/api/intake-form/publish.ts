export const prerender = false;

import 'dotenv/config';
import type { APIRoute } from 'astro';
import { sql } from 'drizzle-orm';
import { db } from '../../../db';
import { intakeFormConfigs } from '../../../db/schema';
import { productionD1 } from '../../../lib/productionD1';
import { DEFAULT_INTAKE_FORM_CONFIG, normalizeIntakeFormConfig } from '../../../../../../src/lib/intakeConfig';

async function ensureTable() {
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS intake_form_configs (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER DEFAULT (unixepoch())
    )
  `);
}

async function getLocalConfig() {
  await ensureTable();
  const row = await db.select().from(intakeFormConfigs).where(sql`id = 'default'`).get();
  if (!row?.data) return DEFAULT_INTAKE_FORM_CONFIG;
  return normalizeIntakeFormConfig(JSON.parse(row.data));
}

const CREATE_REMOTE_TABLE = `CREATE TABLE IF NOT EXISTS intake_form_configs (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch())
)`;

async function publishConfig(data: string) {
  await productionD1.execute([
    { sql: CREATE_REMOTE_TABLE },
    { sql: 'INSERT OR REPLACE INTO intake_form_configs (id, data, updated_at) VALUES (?, ?, unixepoch())', params: ['default', data] },
  ]);
}

export const POST: APIRoute = async () => {
  try {
    const config = await getLocalConfig();
    await publishConfig(JSON.stringify(config));
    return new Response(JSON.stringify({ success: true, version: config.version }), { status: 200 });
  } catch (error: any) {
    console.error('Intake form publish error:', error);
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
};
