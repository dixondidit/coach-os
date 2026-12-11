import type { APIRequestContext } from '@playwright/test';
import { serviceIdentity } from './service-identity';

/** Fixture setup still exercises the same required precondition as Coach OS. */
export async function savePlanFixture(request: APIRequestContext, endpoint: string, options: {
  headers: Record<string, string>;
  data: { email: string; data: string };
}) {
  const currentUrl = new URL('/api/admin/client-plan', endpoint);
  currentUrl.searchParams.set('email', options.data.email);
  const current = await request.get(currentUrl.href, { headers: options.headers });
  if (!current.ok()) throw new Error(`Plan fixture baseline failed: ${current.status()} ${await current.text()}`);
  const { data: expectedData } = await current.json() as { data: string | null };
  return request.put(endpoint, { ...options, data: { ...options.data, expectedData } });
}

/**
 * A registered client with an empty plan. Client routes refuse unregistered
 * emails outright (#379), so a test that means to prove a per-item denial
 * (another client's media or video) registers its outsider first.
 */
export async function registerClientFixture(request: APIRequestContext, email: string) {
  const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify({ name: 'Other Client', email, joined: '2026-01-01', trainingPlan: [] }) },
  });
  if (!response.ok()) throw new Error(`Client fixture failed: ${response.status()} ${await response.text()}`);
}
