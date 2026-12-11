/**
 * Cloudflare RealtimeKit REST client for live sessions (#580). Only the Worker
 * calls it: the app id and API token are Worker secrets and never reach a
 * browser or the Coach OS VM. Build one with `realtimeKitFromEnv`, which
 * returns null while the secrets are unset so routes can answer 503 instead of
 * throwing.
 */

export type RealtimeKitConfig = {
  accountId: string;
  appId: string;
  apiToken: string;
  hostPreset: string;
  clientPreset: string;
  /** Test-provider override for `https://api.cloudflare.com`; unset in production. */
  apiBaseUrl?: string;
};

export type RealtimeKitEnv = {
  accountId?: string;
  appId?: string;
  apiToken?: string;
  hostPreset?: string;
  clientPreset?: string;
  apiBaseUrl?: string;
};

export class RealtimeKitError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'RealtimeKitError';
  }
}

export type RealtimeKit = ReturnType<typeof createRealtimeKit>;

export function realtimeKitFromEnv(env: RealtimeKitEnv, fetchFn: typeof fetch = fetch): RealtimeKit | null {
  const accountId = env.accountId?.trim();
  const appId = env.appId?.trim();
  const apiToken = env.apiToken?.trim();
  if (!accountId || !appId || !apiToken) return null;
  return createRealtimeKit({
    accountId,
    appId,
    apiToken,
    hostPreset: env.hostPreset?.trim() || 'group_call_host',
    clientPreset: env.clientPreset?.trim() || 'group_call_participant',
    apiBaseUrl: env.apiBaseUrl?.trim() || undefined,
  }, fetchFn);
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

export type RealtimeTranscriptFetchResult =
  | { status: 'ok'; csv: string }
  | { status: 'no_such_key' }
  | { status: 'not_found' };

const MAX_TRANSCRIPT_CSV_BYTES = 20 * 1024 * 1024;
const ALLOWED_TRANSCRIPT_HOST_SUFFIXES = [
  '.r2.cloudflarestorage.com',
  '.r2.dev',
  '.cloudflarestorage.com',
  '.dyte.io',
] as const;

function isAllowedDownloadUrl(rawUrl: string, apiBaseUrl?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (apiBaseUrl) {
    try {
      if (parsed.origin === new URL(apiBaseUrl).origin) return true;
    } catch { /* ignore invalid override */ }
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'api.cloudflare.com' || host === 'api.realtime.cloudflare.com') return true;
  return ALLOWED_TRANSCRIPT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    throw new RealtimeKitError('Transcript file exceeds maximum allowed size', 502);
  }
  if (!response.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new RealtimeKitError('Transcript file exceeds maximum allowed size', 502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export function createRealtimeKit(config: RealtimeKitConfig, fetchFn: typeof fetch = fetch) {
  const base = `${(config.apiBaseUrl ?? 'https://api.cloudflare.com').replace(/\/$/, '')}/client/v4/accounts/${encodeURIComponent(config.accountId)}/realtime/kit/${encodeURIComponent(config.appId)}`;

  async function request(path: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetchFn(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = await response.json().catch(() => null) as { success?: boolean; data?: unknown; error?: { message?: unknown }; errors?: Array<{ message?: unknown }> } | null;
    if (!response.ok || parsed?.success === false) {
      // Cloudflare's message, never the request: the token stays out of logs and responses.
      const message = text(parsed?.errors?.[0]?.message) ?? text(parsed?.error?.message) ?? `RealtimeKit answered HTTP ${response.status}`;
      throw new RealtimeKitError(message, response.status);
    }
    return (parsed?.data && typeof parsed.data === 'object' ? parsed.data : {}) as Record<string, unknown>;
  }

  // `expiresAt` (Unix seconds) caps the token; RealtimeKit's default is far longer than a session.
  async function addParticipant(meetingId: string, role: 'coach' | 'client', name: string, participantId: string, expiresAt: number) {
    const data = await request(`/meetings/${encodeURIComponent(meetingId)}/participants`, 'POST', {
      name,
      preset_name: role === 'coach' ? config.hostPreset : config.clientPreset,
      custom_participant_id: participantId,
      token: { expires_on: new Date(expiresAt * 1000).toISOString() },
    });
    const token = text(data.token);
    if (!token) throw new RealtimeKitError('RealtimeKit returned no participant token', 502);
    return token;
  }

  return {
    /** Creates a meeting that never records on start; transcription follows the client's consent. */
    async createMeeting(title: string, transcribeOnEnd: boolean): Promise<string> {
      const data = await request('/meetings', 'POST', {
        title,
        record_on_start: false,
        transcribe_on_end: transcribeOnEnd,
        ...(transcribeOnEnd ? { ai_config: { transcription: { language: 'en' } } } : {}),
      });
      const id = text(data.id);
      if (!id) throw new RealtimeKitError('RealtimeKit returned no meeting id', 502);
      return id;
    },
    addCoach: (meetingId: string, name: string, expiresAt: number) => addParticipant(meetingId, 'coach', name, 'coach', expiresAt),
    addClient: (meetingId: string, name: string, participantId: string, expiresAt: number) => addParticipant(meetingId, 'client', name, participantId, expiresAt),
    /** Ends any running call and blocks new joins with old tokens. */
    async deactivateMeeting(meetingId: string): Promise<void> {
      await request(`/meetings/${encodeURIComponent(meetingId)}`, 'PATCH', { status: 'INACTIVE' });
    },
    /** Turns off post-meeting Cloudflare transcription on a live meeting when consent is revoked mid-call. */
    async disableTranscription(meetingId: string): Promise<void> {
      await request(`/meetings/${encodeURIComponent(meetingId)}`, 'PATCH', { transcribe_on_end: false });
    },
    /**
     * Fetches a completed session's `transcript.csv` via RealtimeKit's presigned
     * R2 URL. Distinguishes R2's transient `404 NoSuchKey` (when the presigned
     * URL is issued before the object finishes uploading, per #575 spike) from
     * a missing transcript.
     */
    async fetchTranscriptCsv(realtimeSessionId: string): Promise<RealtimeTranscriptFetchResult> {
      let data: Record<string, unknown>;
      try {
        data = await request(`/sessions/${encodeURIComponent(realtimeSessionId)}/transcript?format=CSV`, 'GET');
      } catch (error) {
        if (error instanceof RealtimeKitError && error.status === 404) return { status: 'not_found' };
        throw error;
      }
      const downloadUrl = text(data.transcript_download_url) ?? text(data.download_url) ?? text(data.url);
      if (!downloadUrl) return { status: 'not_found' };
      if (!isAllowedDownloadUrl(downloadUrl, config.apiBaseUrl)) {
        throw new RealtimeKitError('RealtimeKit returned an invalid transcript download URL', 502);
      }
      // Cloudflare Workers rejects `redirect: 'error'` without the `fetch_redirect_error` compat flag;
      // use `manual` and refuse any 3xx/opaque redirect explicitly.
      const fileResponse = await fetchFn(downloadUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(30_000),
        redirect: 'manual',
      });
      if (fileResponse.type === 'opaqueredirect' || (fileResponse.status >= 300 && fileResponse.status < 400)) {
        await fileResponse.body?.cancel().catch(() => {});
        throw new RealtimeKitError(`Transcript storage unexpectedly redirected (HTTP ${fileResponse.status})`, 502);
      }
      const bytes = await readBoundedResponseBytes(fileResponse, MAX_TRANSCRIPT_CSV_BYTES);
      const body = new TextDecoder().decode(bytes);
      if (fileResponse.status === 404) {
        if (/\bNoSuchKey\b/i.test(body)) return { status: 'no_such_key' };
        return { status: 'not_found' };
      }
      if (!fileResponse.ok) {
        throw new RealtimeKitError(`Transcript storage answered HTTP ${fileResponse.status}`, fileResponse.status);
      }
      return { status: 'ok', csv: body };
    },
  };
}
