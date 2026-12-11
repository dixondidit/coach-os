export const prerender = false;

import type { APIRoute } from 'astro';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { intakeFormConfigs } from '../../db/schema';
import { DEFAULT_INTAKE_FORM_CONFIG, normalizeIntakeFormConfig } from '../../../../../src/lib/intakeConfig';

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

export const GET: APIRoute = async () => {
  try {
    const config = await getLocalConfig();
    return new Response(JSON.stringify({ config }), { status: 200 });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
};

export const PUT: APIRoute = async ({ request }) => {
  try {
    await ensureTable();
    const { config } = await request.json();
    const normalized = normalizeIntakeFormConfig(config);
    const nextConfig = {
      ...normalized,
      version: Math.max(1, Number(normalized.version || 1)) + 1,
    };

    await db.insert(intakeFormConfigs)
      .values({
        id: 'default',
        data: JSON.stringify(nextConfig),
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .onConflictDoUpdate({
        target: intakeFormConfigs.id,
        set: {
          data: JSON.stringify(nextConfig),
          updatedAt: Math.floor(Date.now() / 1000),
        },
      });

    return new Response(JSON.stringify({ config: nextConfig }), { status: 200 });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
};
