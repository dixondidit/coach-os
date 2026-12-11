import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';

export type InboxLogger = Pick<Console, 'info' | 'warn' | 'error'>;

export interface SessionInboxOptions {
  inboxPath: string;
  endpoint: string;
  token?: string;
  statePath?: string;
  stabilityMs?: number;
  pollMs?: number;
  jobPollMs?: number;
  maxAttempts?: number;
  maxFileBytes?: number;
  fetch?: typeof globalThis.fetch;
  wait?: (ms: number) => Promise<void>;
  logger?: InboxLogger;
  allowInsecureRemote?: boolean;
  privateHostSuffixes?: readonly string[];
}

interface Manifest {
  email: string;
  date: string;
  title: string;
  sessionFile: string;
  dictationFile?: string;
}

/** The size, mtime and inode a file had when its receipt was written. */
interface FileStamp { size: number; mtimeMs: number; ino: number }

/**
 * `refused`: Coach OS refused the upload because recording was Off for the client. The
 * file is not offered again, even after recording is turned On, until `requeue` clears it.
 * `identity`, `kind` and `file` let a later scan find the receipt for an unchanged file
 * without waiting for, reading and hashing it again; receipts written before them have none.
 */
type Receipt = ({
  idempotencyKey: string;
  sessionId: string;
  jobId?: string;
  status: 'accepted' | 'completed';
  completedAt?: string;
} | { idempotencyKey: string; status: 'refused'; folder: string; refusedAt: string })
  & { identity?: string; kind?: 'session' | 'dictation'; file?: FileStamp };

interface InboxState { version: 1; receipts: Record<string, Receipt> }

interface AssetSnapshot { path: string; name: string; size: number; mtimeMs: number; ino: number; bytes: Buffer; hash: string }

const defaultWait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const COMPLETE = new Set(['completed', 'complete', 'succeeded', 'success']);
const FAILED = new Set(['failed', 'error', 'conflict', 'cancelled', 'canceled']);

/** A terminal request failure; `refused` means recording was Off for the client. */
class TerminalRequestError extends Error {
  constructor(message: string, readonly refused: boolean) { super(message); }
}

function mimeType(name: string): string {
  const extension = name.toLowerCase().split('.').pop();
  return ({ m4a: 'audio/mp4', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', webm: 'video/webm', mov: 'video/quicktime', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac' } as Record<string, string>)[extension ?? ''] ?? 'application/octet-stream';
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required in session.json`);
  return value.trim();
}

function fileName(value: unknown, name: string): string {
  const text = requiredString(value, name);
  if (text !== basename(text) || text === '.' || text === '..') throw new Error(`${name} must be a file basename without directories`);
  return text;
}

function parseManifest(value: unknown): Manifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('session.json must contain an object');
  const input = value as Record<string, unknown>;
  const date = requiredString(input.date, 'date');
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date); const parsed = match ? new Date(`${date}T00:00:00Z`) : null;
  if (!match || !parsed || parsed.getUTCFullYear() !== Number(match[1]) || parsed.getUTCMonth() + 1 !== Number(match[2]) || parsed.getUTCDate() !== Number(match[3])) throw new Error('date must be a real calendar date using YYYY-MM-DD');
  const dictationFile = input.dictationFile == null ? undefined : fileName(input.dictationFile, 'dictationFile');
  const sessionFile = fileName(input.sessionFile, 'sessionFile');
  if (dictationFile === sessionFile) throw new Error('sessionFile and dictationFile must name different files');
  return { email: requiredString(input.email, 'email').toLowerCase(), date, title: requiredString(input.title, 'title'), sessionFile, dictationFile };
}

async function readState(path: string): Promise<InboxState> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as InboxState;
    if (parsed?.version !== 1 || !parsed.receipts || typeof parsed.receipts !== 'object' || Array.isArray(parsed.receipts)) throw new Error('receipt file has an unsupported or invalid schema');
    return parsed;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { version: 1, receipts: {} };
    throw new Error(`Could not read inbox state ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function saveState(path: string, state: InboxState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function stableAsset(folder: string, name: string, stabilityMs: number, maxBytes: number, wait: (ms: number) => Promise<void>): Promise<AssetSnapshot> {
  const path = join(folder, name);
  const beforeLink = await lstat(path);
  if (beforeLink.isSymbolicLink() || !beforeLink.isFile()) throw new Error(`${name} must be a regular file, not a symlink`);
  const first = await stat(path);
  await wait(stabilityMs);
  const second = await stat(path);
  if (first.size !== second.size || first.mtimeMs !== second.mtimeMs) throw new Error(`${name} is still being copied; it will be retried`);
  if (!second.size || second.size > maxBytes) throw new Error(`${name} must be between 1 and ${maxBytes} bytes`);
  const bytes = await readFile(path);
  const after = await stat(path);
  if (second.size !== after.size || second.mtimeMs !== after.mtimeMs || bytes.length !== after.size) throw new Error(`${name} changed while it was read; it will be retried`);
  return { path, name, size: after.size, mtimeMs: after.mtimeMs, ino: after.ino, bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The receipt this folder already holds for its `kind` file, found by the file's size,
 * mtime and inode alone, so an unchanged file is not waited on, read or hashed again.
 */
async function stampedReceipt(state: InboxState, identity: string, kind: 'session' | 'dictation', folder: string, name: string): Promise<{ key: string; receipt: Receipt } | null> {
  const now = await lstat(join(folder, name));
  if (now.isSymbolicLink() || !now.isFile()) return null;
  for (const [key, receipt] of Object.entries(state.receipts)) {
    const file = receipt.file;
    if (receipt.identity === identity && receipt.kind === kind && file && file.size === now.size && file.mtimeMs === now.mtimeMs && file.ino === now.ino) return { key, receipt };
  }
  return null;
}

function stamp(identity: string, kind: 'session' | 'dictation', asset: AssetSnapshot) {
  return { identity, kind, file: { size: asset.size, mtimeMs: asset.mtimeMs, ino: asset.ino } };
}

function isPrivateHostname(hostname: string, extraSuffixes?: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  const envSuffixes = typeof process !== 'undefined' && process.env.COACH_OS_PRIVATE_HOST_SUFFIXES
    ? process.env.COACH_OS_PRIVATE_HOST_SUFFIXES.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
    : [];
  for (const raw of [...(extraSuffixes ?? []), ...envSuffixes]) {
    const normalized = raw.startsWith('.') ? raw : `.${raw}`;
    if (host.endsWith(normalized) || host === normalized.slice(1)) return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    if (
      first === 10 || first === 127
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || (first === 169 && second === 254)
      || (first === 100 && second >= 64 && second <= 127)
    ) return true;
  }
  const bareV6 = host.replace(/^\[|\]$/g, '');
  if (/^(?:fc|fd|fe[89ab])/i.test(bareV6)) return true;
  return false;
}

function validateEndpoint(
  endpoint: string,
  token: string | undefined,
  allowInsecureRemote: boolean,
  privateHostSuffixes?: readonly string[],
): URL {
  const url = new URL(endpoint);
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  const privateHost = isPrivateHostname(url.hostname, privateHostSuffixes);
  if (!loopback && !token) throw new Error('COACH_OS_SESSION_INGEST_TOKEN is required for a remote endpoint');
  if (!loopback && url.protocol !== 'https:' && !(privateHost && allowInsecureRemote)) throw new Error('Remote session inbox endpoints must use HTTPS; private-host HTTP requires --allow-insecure-private-host');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Session inbox endpoint must use HTTP or HTTPS');
  return url;
}

function jobFrom(value: any, jobId?: string): any {
  if (value?.job) return value.job;
  if (Array.isArray(value?.jobs)) return jobId ? value.jobs.find((job: any) => job?.id === jobId) : value.jobs[0];
  return value;
}

export class SessionInbox {
  readonly statePath: string;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly logger: InboxLogger;
  private readonly endpoint: URL;
  private readonly stabilityMs: number;
  private readonly jobPollMs: number;
  private readonly maxAttempts: number;
  private readonly maxFileBytes: number;
  private readonly reportedErrors = new Map<string, string>();

  constructor(readonly options: SessionInboxOptions) {
    this.statePath = resolve(options.statePath ?? join(dirname(resolve(options.inboxPath)), '.session-data', 'inbox-state.json'));
    this.endpoint = validateEndpoint(options.endpoint, options.token, Boolean(options.allowInsecureRemote), options.privateHostSuffixes);
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.wait = options.wait ?? defaultWait;
    this.logger = options.logger ?? console;
    this.stabilityMs = options.stabilityMs ?? 5_000;
    this.jobPollMs = options.jobPollMs ?? 2_000;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.maxFileBytes = options.maxFileBytes ?? 128 * 1024 * 1024;
    if (this.stabilityMs < 0 || this.jobPollMs < 0 || this.maxAttempts < 1 || !Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new Error('Inbox timing, retry, or size options are invalid');
    const inbox = resolve(options.inboxPath);
    if (this.statePath === inbox || !relative(inbox, this.statePath).startsWith('..')) throw new Error('Inbox state must be stored outside the watched folder');
  }

  private headers(): HeadersInit {
    return { Origin: this.endpoint.origin, ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {}) };
  }

  private async request(url: URL, init?: RequestInit): Promise<any> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const response = await this.fetcher(url, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(120_000), headers: { ...this.headers(), ...(init?.headers ?? {}) } });
        const body = await response.json().catch(() => ({}));
        if (response.ok) return body;
        if (response.status < 500 && response.status !== 429) {
          const refused = response.status === 403 && (body?.code === 'recording_off' || /recording & recaps is off/i.test(String(body?.error ?? '')));
          throw new TerminalRequestError(`${response.status} ${body?.error ?? response.statusText}`, refused);
        }
        last = new Error(`${response.status} ${body?.error ?? response.statusText}`);
      } catch (error) { if (error instanceof TerminalRequestError) throw error; last = error; }
      if (attempt < this.maxAttempts) await this.wait(Math.min(30_000, 500 * (2 ** (attempt - 1))));
    }
    throw last instanceof Error ? last : new Error('Session inbox request failed');
  }

  private async upload(manifest: Manifest, asset: AssetSnapshot, kind: 'session' | 'dictation', idempotencyKey: string, sessionId?: string): Promise<{ job: any; sessionId: string }> {
    const form = new FormData();
    form.set('email', manifest.email); form.set('date', manifest.date); form.set('title', manifest.title);
    form.set('kind', kind); form.set('idempotencyKey', idempotencyKey);
    if (sessionId) form.set('id', sessionId);
    const type = mimeType(asset.name);
    if (type === 'application/octet-stream') throw new Error(`${asset.name} does not have a supported audio or video extension`);
    form.set('file', new File([Uint8Array.from(asset.bytes)], asset.name, { type }));
    const body = await this.request(this.endpoint, { method: 'POST', body: form });
    if (!body?.sessionId) throw new Error('Session ingest response did not include sessionId');
    return body;
  }

  /**
   * Upload, or record a `refused` receipt when Coach OS refuses because recording is Off.
   * Returns null when refused; the receipt is saved before returning.
   */
  private async uploadOrRefuse(state: InboxState, folder: string, identity: string, manifest: Manifest, asset: AssetSnapshot, kind: 'session' | 'dictation', key: string, sessionId?: string) {
    try { return await this.upload(manifest, asset, kind, key, sessionId); }
    catch (error) {
      if (!(error instanceof TerminalRequestError && error.refused)) throw error;
      state.receipts[key] = { idempotencyKey: key, status: 'refused', folder: basename(folder), refusedAt: new Date().toISOString(), ...stamp(identity, kind, asset) };
      await saveState(this.statePath, state);
      this.logger.warn(`${basename(folder)}: refused because recording is Off for ${manifest.email}. It will not be uploaded, even after recording is turned On, until you run sessions:watch -- --requeue "${basename(folder)}".`);
      return null;
    }
  }

  /** Clear the refused receipts of one inbox folder so the next scan uploads it. Returns how many were cleared. */
  async requeue(folderName: string): Promise<number> {
    const state = await readState(this.statePath);
    let cleared = 0;
    for (const [key, receipt] of Object.entries(state.receipts)) {
      if (receipt.status === 'refused' && receipt.folder === folderName) { delete state.receipts[key]; cleared += 1; }
    }
    if (cleared) await saveState(this.statePath, state);
    return cleared;
  }

  private async pollJob(email: string, sessionId: string, job: any): Promise<any | null> {
    const initialStatus = String(job?.state ?? job?.status ?? '').toLowerCase();
    if (COMPLETE.has(initialStatus)) return job;
    if (FAILED.has(initialStatus)) throw new Error(`Session job ${job?.id ?? ''} failed: ${job?.error ?? 'no reason reported'}`);
    if (!job?.id) throw new Error('Session ingest response did not include a job id or completed state');
    await this.wait(this.jobPollMs);
    const url = new URL(this.endpoint); url.searchParams.set('email', email); url.searchParams.set('id', sessionId);
    const current = jobFrom(await this.request(url), String(job.id));
    if (!current) throw new Error(`Session job ${job.id} was not found while polling`);
    const status = String(current.state ?? current.status ?? '').toLowerCase();
    if (COMPLETE.has(status)) return current;
    if (FAILED.has(status)) throw new Error(`Session job ${current.id ?? job.id} failed: ${current.error ?? 'no reason reported'}`);
    return null;
  }

  /**
   * The receipt for this folder's `kind` file and its idempotency key. An unchanged file is
   * found by its stamp; otherwise the file is waited on, read and hashed, and `asset` is set
   * when no receipt matches its content, ready to upload.
   */
  private async receiptFor(state: InboxState, folder: string, identity: string, kind: 'session' | 'dictation', name: string): Promise<{ key: string; receipt: Receipt } | { key: string; receipt: undefined; asset: AssetSnapshot }> {
    const known = await stampedReceipt(state, identity, kind, folder, name);
    if (known) return known;
    const asset = await stableAsset(folder, name, this.stabilityMs, this.maxFileBytes, this.wait);
    const key = createHash('sha256').update(`${identity}\0${kind}\0${asset.hash}`).digest('hex');
    const receipt = state.receipts[key];
    if (!receipt) return { key, receipt: undefined, asset };
    Object.assign(receipt, stamp(identity, kind, asset));
    await saveState(this.statePath, state);
    return { key, receipt };
  }

  /**
   * Upload one inbox folder's session recording, wait for it, then upload its dictation to
   * the same session. A session file whose content changes after it was uploaded is never
   * uploaded as a second session: one error is logged, its receipt is re-stamped with the
   * changed file, and the folder carries on with the first session.
   */
  async processFolder(folder: string): Promise<'processed' | 'skipped'> {
    const manifestPath = join(folder, 'session.json');
    const manifestLink = await lstat(manifestPath);
    if (manifestLink.isSymbolicLink() || !manifestLink.isFile()) throw new Error('session.json must be a regular file, not a symlink');
    const manifest = parseManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
    const identity = createHash('sha256').update(`${basename(folder)}\0${manifest.email}\0${manifest.date}\0${manifest.sessionFile}`).digest('hex');
    const state = await readState(this.statePath);
    let changed = false;

    const session = await this.receiptFor(state, folder, identity, 'session', manifest.sessionFile);
    const uploaded = session.receipt ? undefined : Object.values(state.receipts).filter((receipt): receipt is Extract<Receipt, { sessionId: string }> => receipt.identity === identity && receipt.kind === 'session' && receipt.status !== 'refused').pop();
    let sessionReceipt: Extract<Receipt, { sessionId: string }>;
    let initialSessionJob: any;
    if (session.receipt) {
      if (session.receipt.status === 'refused') return 'skipped';
      sessionReceipt = session.receipt;
    } else if (uploaded) {
      Object.assign(uploaded, stamp(identity, 'session', session.asset));
      await saveState(this.statePath, state);
      this.logger.error(`${basename(folder)}: ${manifest.sessionFile} changed after it was uploaded, so it was not uploaded again. Coach OS keeps the first upload and attaches the dictation to it; to replace it, delete that draft and put the full recording in a new folder.`);
      sessionReceipt = uploaded;
    } else {
      const sessionKey = session.key;
      const result = await this.uploadOrRefuse(state, folder, identity, manifest, session.asset, 'session', sessionKey);
      if (!result) return 'processed';
      initialSessionJob = result.job;
      sessionReceipt = { idempotencyKey: sessionKey, sessionId: result.sessionId, jobId: result.job?.id, status: 'accepted', ...stamp(identity, 'session', session.asset) };
      state.receipts[sessionKey] = sessionReceipt; changed = true;
      await saveState(this.statePath, state);
      this.logger.info(`Session recording queued for ${manifest.email} (${manifest.date}).`);
    }
    if (sessionReceipt.status !== 'completed') {
      const completed = await this.pollJob(manifest.email, sessionReceipt.sessionId, initialSessionJob ?? { id: sessionReceipt.jobId, state: 'queued' });
      if (!completed) return changed ? 'processed' : 'skipped';
      sessionReceipt.status = 'completed'; sessionReceipt.jobId = completed?.id; sessionReceipt.completedAt = new Date().toISOString();
      changed = true;
      await saveState(this.statePath, state);
      this.logger.info(`Session recording completed for ${manifest.email} (${manifest.date}).`);
    }

    if (manifest.dictationFile) {
      const dictation = await this.receiptFor(state, folder, identity, 'dictation', manifest.dictationFile);
      const { key } = dictation;
      if (!dictation.receipt) {
        const result = await this.uploadOrRefuse(state, folder, identity, manifest, dictation.asset, 'dictation', key, sessionReceipt.sessionId);
        if (!result) return 'processed';
        state.receipts[key] = { idempotencyKey: key, sessionId: result.sessionId, jobId: result.job?.id, status: 'accepted', ...stamp(identity, 'dictation', dictation.asset) };
        changed = true; await saveState(this.statePath, state);
        const completed = await this.pollJob(manifest.email, result.sessionId, result.job);
        if (!completed) return changed ? 'processed' : 'skipped';
        state.receipts[key].status = 'completed'; state.receipts[key].jobId = completed?.id; state.receipts[key].completedAt = new Date().toISOString();
        await saveState(this.statePath, state);
        this.logger.info(`Private dictation accepted for ${manifest.email} (${manifest.date}).`);
      } else if (dictation.receipt.status === 'refused') {
        return changed ? 'processed' : 'skipped';
      } else if (dictation.receipt.status !== 'completed') {
        const receipt = dictation.receipt;
        const completed = await this.pollJob(manifest.email, receipt.sessionId, { id: receipt.jobId, state: 'queued' });
        if (!completed) return changed ? 'processed' : 'skipped';
        receipt.status = 'completed'; receipt.jobId = completed?.id; receipt.completedAt = new Date().toISOString(); changed = true;
        await saveState(this.statePath, state);
      }
    }
    return changed ? 'processed' : 'skipped';
  }

  async scanOnce(): Promise<{ processed: number; skipped: number; failed: number }> {
    const { readdir } = await import('node:fs/promises');
    const counts = { processed: 0, skipped: 0, failed: 0 };
    let entries;
    try { entries = await readdir(resolve(this.options.inboxPath), { withFileTypes: true }); }
    catch (error: any) {
      if (error?.code === 'ENOENT') { this.logger.warn(`Session inbox is missing: ${resolve(this.options.inboxPath)}`); return counts; }
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try { counts[await this.processFolder(join(resolve(this.options.inboxPath), entry.name))] += 1; this.reportedErrors.delete(entry.name); }
      catch (error) {
        counts.failed += 1; const message = `${entry.name}: ${error instanceof Error ? error.message : String(error)}`;
        if (this.reportedErrors.get(entry.name) !== message) { this.logger.error(message); this.reportedErrors.set(entry.name, message); }
      }
    }
    return counts;
  }

  async watch(signal?: AbortSignal): Promise<void> {
    const interval = this.options.pollMs ?? 15_000;
    if (interval < 1) throw new Error('Watch poll interval must be positive');
    while (!signal?.aborted) { await this.scanOnce(); await this.wait(interval); }
  }
}
