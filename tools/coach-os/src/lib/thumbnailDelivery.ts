export type ThumbnailRequest = { stableId: string; timeSeconds: number | null };
export type ThumbnailDelivery = { url: string; expiresAt: number };

type CachedThumbnail = ThumbnailDelivery & { cachedAt: number };
type Deferred = {
  resolve: (entry: CachedThumbnail) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
};
type PendingThumbnail = { request: ThumbnailRequest; deferred: Deferred[] };
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

type CreateThumbnailDeliveryOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  schedule?: (run: () => void) => void;
  storage?: StorageLike | null;
};

export const THUMBNAIL_BATCH_LIMIT = 24;
export const THUMBNAIL_CONCURRENCY_LIMIT = 2;
export const THUMBNAIL_CACHE_LIMIT = 100;
export const THUMBNAIL_CACHE_TTL_SECONDS = 5 * 60;
export const THUMBNAIL_EXPIRY_SKEW_SECONDS = 30;

const STORAGE_KEY = 'coach-os.thumbnail-delivery.v1'; // gitleaks:allow

export function createThumbnailDelivery(options: CreateThumbnailDeliveryOptions = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now() / 1000);
  const storage = options.storage === undefined ? browserSessionStorage() : options.storage;
  const cache = readCache(storage, now());
  const queued = new Map<string, PendingThumbnail>();
  const inFlight = new Map<string, PendingThumbnail>();
  let scheduled = false;
  let activeBatches = 0;

  const schedule = options.schedule ?? ((run: () => void) => {
    window.setTimeout(run, 16);
  });

  function request(stableId: string, timeSeconds: number | null, signal?: AbortSignal): Promise<CachedThumbnail> {
    const request = validRequest({ stableId, timeSeconds });
    if (!request || signal?.aborted) return Promise.reject(new Error('Thumbnail unavailable'));
    const key = thumbnailDeliveryKey(request.stableId, request.timeSeconds);
    const cached = cachedThumbnail(cache, key, now());
    if (cached) return Promise.resolve(cached);

    return new Promise<CachedThumbnail>((resolve, reject) => {
      const deferred: Deferred = { resolve, reject, signal };
      const existing = queued.get(key) ?? inFlight.get(key);
      if (existing) {
        existing.deferred.push(deferred);
      } else {
        queued.set(key, { request, deferred: [deferred] });
      }
      if (signal) {
        deferred.abort = () => {
          removeDeferred(key, deferred);
          reject(new Error('Thumbnail delivery cancelled'));
        };
        signal.addEventListener('abort', deferred.abort, { once: true });
      }
      scheduleFlush();
    });
  }

  function invalidate(stableId: string, timeSeconds: number | null) {
    const request = validRequest({ stableId, timeSeconds });
    if (!request) return;
    cache.delete(thumbnailDeliveryKey(request.stableId, request.timeSeconds));
    persistCache(storage, cache, now());
  }

  function scheduleFlush() {
    if (scheduled || activeBatches >= THUMBNAIL_CONCURRENCY_LIMIT || queued.size === 0) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      void flush();
    });
  }

  async function flush() {
    while (activeBatches < THUMBNAIL_CONCURRENCY_LIMIT && queued.size > 0) {
      const batch = Array.from(queued.entries()).slice(0, THUMBNAIL_BATCH_LIMIT);
      for (const [key, pending] of batch) {
        queued.delete(key);
        inFlight.set(key, pending);
      }
      activeBatches += 1;
      void deliverBatch(batch).finally(() => {
        for (const [key] of batch) inFlight.delete(key);
        activeBatches -= 1;
        scheduleFlush();
      });
    }
  }

  async function deliverBatch(batch: Array<[string, PendingThumbnail]>) {
    let payload: unknown;
    try {
      const response = await fetcher('/api/media-assets/previews', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requests: batch.map(([, pending]) => pending.request) }),
      });
      payload = await response.json();
      if (!response.ok) throw new Error('Thumbnail unavailable');
    } catch {
      for (const [, pending] of batch) rejectPending(pending, new Error('Thumbnail unavailable'));
      return;
    }

    const results = isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
    const resultsByKey = new Map<string, unknown>();
    for (const result of results) {
      const request = isRecord(result) ? validRequest({ stableId: result.stableId, timeSeconds: result.timeSeconds }) : null;
      if (request) resultsByKey.set(thumbnailDeliveryKey(request.stableId, request.timeSeconds), result);
    }

    const cachedAt = now();
    let changedCache = false;
    for (const [key, pendingThumbnail] of batch) {
      const result = resultsByKey.get(key);
      const preview = isRecord(result) ? validPreview(result.preview, cachedAt) : null;
      if (!preview) {
        rejectPending(pendingThumbnail, new Error('Thumbnail unavailable'));
        continue;
      }
      cache.set(key, { ...preview, cachedAt });
      trimCache(cache);
      changedCache = true;
      resolvePending(pendingThumbnail, { ...preview, cachedAt });
    }
    if (changedCache) persistCache(storage, cache, cachedAt);
  }

  function removeDeferred(key: string, deferred: Deferred) {
    // The module-global queue survives a React remount. Removing an abandoned
    // queued consumer prevents rapid navigation from accumulating stale batches.
    // In-flight fetches are intentionally allowed to finish and warm the cache.
    for (const pending of [queued.get(key), inFlight.get(key)]) {
      if (!pending) continue;
      const index = pending.deferred.indexOf(deferred);
      if (index >= 0) pending.deferred.splice(index, 1);
      if (pending === queued.get(key) && pending.deferred.length === 0) queued.delete(key);
    }
    detachAbort(deferred);
  }

  return { request, invalidate, flush, cacheSize: () => cache.size };
}

export function thumbnailDeliveryKey(stableId: string, timeSeconds: number | null) {
  return JSON.stringify([stableId, timeSeconds]);
}

function cachedThumbnail(cache: Map<string, CachedThumbnail>, key: string, now: number) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now + THUMBNAIL_EXPIRY_SKEW_SECONDS) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function validRequest(value: { stableId: unknown; timeSeconds: unknown }): ThumbnailRequest | null {
  if (typeof value.stableId !== 'string' || !value.stableId) return null;
  if (value.timeSeconds !== null && (typeof value.timeSeconds !== 'number' || !Number.isFinite(value.timeSeconds) || value.timeSeconds < 0)) return null;
  return { stableId: value.stableId, timeSeconds: value.timeSeconds };
}

function validPreview(value: unknown, now: number): ThumbnailDelivery | null {
  if (!isRecord(value) || typeof value.url !== 'string' || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || value.expiresAt <= now + THUMBNAIL_EXPIRY_SKEW_SECONDS) return null;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { url: value.url, expiresAt: Math.min(value.expiresAt, now + THUMBNAIL_CACHE_TTL_SECONDS) };
}

function readCache(storage: StorageLike | null, now: number) {
  const cache = new Map<string, CachedThumbnail>();
  if (!storage) return cache;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return cache;
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return cache;
    for (const value of parsed.entries) {
      if (!Array.isArray(value) || typeof value[0] !== 'string' || !isRecord(value[1])) continue;
      const keyRequest = parseThumbnailDeliveryKey(value[0]);
      if (!keyRequest) continue;
      const cached = validCachedThumbnail(value[1], now);
      if (cached) cache.set(value[0], cached);
    }
    trimCache(cache);
  } catch {
    return new Map();
  }
  return cache;
}

function persistCache(storage: StorageLike | null, cache: Map<string, CachedThumbnail>, now: number) {
  if (!storage) return;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now + THUMBNAIL_EXPIRY_SKEW_SECONDS) cache.delete(key);
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ entries: Array.from(cache.entries()) }));
  } catch {
    // sessionStorage can be disabled or full; the in-memory cache remains useful.
  }
}

function validCachedThumbnail(value: Record<string, unknown>, now: number): CachedThumbnail | null {
  if (typeof value.cachedAt !== 'number' || !Number.isFinite(value.cachedAt) || value.cachedAt > now) return null;
  const preview = validPreview(value, now);
  if (!preview) return null;
  const expiresAt = Math.min(preview.expiresAt, value.cachedAt + THUMBNAIL_CACHE_TTL_SECONDS);
  if (expiresAt <= now + THUMBNAIL_EXPIRY_SKEW_SECONDS) return null;
  return { ...preview, expiresAt, cachedAt: value.cachedAt };
}

function trimCache(cache: Map<string, CachedThumbnail>) {
  while (cache.size > THUMBNAIL_CACHE_LIMIT) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) return;
    cache.delete(oldest);
  }
}

function browserSessionStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function rejectPending(pending: PendingThumbnail, error: Error) {
  for (const deferred of pending.deferred.splice(0)) {
    detachAbort(deferred);
    deferred.reject(error);
  }
}

function resolvePending(pending: PendingThumbnail, entry: CachedThumbnail) {
  for (const deferred of pending.deferred.splice(0)) {
    detachAbort(deferred);
    deferred.resolve(entry);
  }
}

function detachAbort(deferred: Deferred) {
  if (deferred.signal && deferred.abort) deferred.signal.removeEventListener('abort', deferred.abort);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseThumbnailDeliveryKey(key: string) {
  try {
    const value = JSON.parse(key);
    return Array.isArray(value) && value.length === 2
      ? validRequest({ stableId: value[0], timeSeconds: value[1] })
      : null;
  } catch {
    return null;
  }
}

export const thumbnailDelivery = createThumbnailDelivery();
