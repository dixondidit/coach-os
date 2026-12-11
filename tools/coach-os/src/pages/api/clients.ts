export const prerender = false;

import type { APIRoute } from 'astro';
import { asc, eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { clients } from '../../db/schema';
import { productionD1 } from '../../lib/productionD1';

const VALID_STATUSES = new Set(['active', 'paused', 'archived']);

type ClientInput = {
  email?: string;
  name?: string;
  phone?: string | null;
  joinedOn?: string | null;
  status?: string;
  displayOrder?: number;
  summary?: string | null;
};

async function ensureTable() {
  await db.run(sql`
    CREATE TABLE IF NOT EXISTS clients (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      joined_on TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      display_order INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      created_at INTEGER DEFAULT (unixepoch()),
      updated_at INTEGER DEFAULT (unixepoch())
    )
  `);
}

function normalizeInput(input: ClientInput, requireEmail = true) {
  const email = String(input.email || '').trim().toLowerCase();
  const name = String(input.name || '').trim();
  const status = VALID_STATUSES.has(String(input.status)) ? String(input.status) : 'active';
  const displayOrder = Number.isFinite(Number(input.displayOrder)) ? Number(input.displayOrder) : 0;

  if (requireEmail && (!email || !email.includes('@'))) throw new Error('A valid email is required.');
  if (!name) throw new Error('Client name is required.');

  return {
    email,
    name,
    phone: String(input.phone || '').trim() || null,
    joinedOn: String(input.joinedOn || '').trim() || null,
    status,
    displayOrder,
    summary: String(input.summary || '').trim() || null,
  };
}

export const GET: APIRoute = async () => {
  try {
    await ensureTable();
    const rows = await db.select().from(clients)
      .orderBy(asc(clients.displayOrder), asc(clients.name));
    return new Response(JSON.stringify({ clients: rows }), { status: 200 });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    await ensureTable();
    const input = normalizeInput(await request.json());
    const plan = JSON.stringify({
      name: input.name,
      email: input.email,
      joined: input.joinedOn || new Date().toISOString().slice(0, 10),
      coachNotes: '',
      trainingPlan: [],
    });

    // Commands, not execute's file import: D1 serves no queries during an
    // import, and these are small enough to pass as arguments.
    await productionD1.query(
      `INSERT INTO clients
        (email, name, phone, joined_on, status, display_order, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())`,
      [input.email, input.name, input.phone, input.joinedOn, input.status, input.displayOrder, input.summary]
    );
    await productionD1.query(
      `INSERT OR IGNORE INTO client_plans (email, data, updated_at)
       VALUES (?, ?, unixepoch())`,
      [input.email, plan]
    );

    const inserted = await db.insert(clients).values(input).returning();
    return new Response(JSON.stringify({ client: inserted[0] }), { status: 201 });
  } catch (error: any) {
    const status = /UNIQUE|constraint|already exists/i.test(error.message) ? 409 : 400;
    return new Response(JSON.stringify({ error: error.message }), { status });
  }
};

export const PUT: APIRoute = async ({ request }) => {
  try {
    await ensureTable();
    const body = await request.json() as ClientInput;
    const input = normalizeInput(body);

    await productionD1.query(
      `UPDATE clients SET
        name = ?, phone = ?, joined_on = ?, status = ?, display_order = ?, summary = ?, updated_at = unixepoch()
       WHERE email = ?`,
      [input.name, input.phone, input.joinedOn, input.status, input.displayOrder, input.summary, input.email]
    );
    await productionD1.query(
      `UPDATE client_plans SET
        data = json_set(data, '$.name', ?, '$.joined', COALESCE(?, json_extract(data, '$.joined'))),
        updated_at = unixepoch()
       WHERE email = ?`,
      [input.name, input.joinedOn, input.email]
    );

    const updated = await db.update(clients)
      .set({
        name: input.name,
        phone: input.phone,
        joinedOn: input.joinedOn,
        status: input.status,
        displayOrder: input.displayOrder,
        summary: input.summary,
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(eq(clients.email, input.email))
      .returning();

    if (!updated[0]) {
      return new Response(JSON.stringify({ error: 'Client not found locally. Run sync:pull and retry.' }), { status: 404 });
    }

    return new Response(JSON.stringify({ client: updated[0] }), { status: 200 });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 400 });
  }
};

export const DELETE: APIRoute = async ({ request }) => {
  try {
    await ensureTable();
    const { email } = await request.json();
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail) throw new Error('Client email is required.');

    await productionD1.query(
      `UPDATE clients SET status = 'archived', updated_at = unixepoch() WHERE email = ?`,
      [normalizedEmail]
    );
    await db.update(clients)
      .set({ status: 'archived', updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(clients.email, normalizedEmail));

    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 400 });
  }
};
