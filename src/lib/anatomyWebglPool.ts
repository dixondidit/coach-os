/**
 * Page-wide LRU WebGL context pool for embedded 3D anatomy viewers (#632).
 * Enforces 1 active context on compact/coarse mobile viewports and up to 2 on
 * desktop viewports so multiple expanded rows never exhaust browser WebGL slots.
 */

type PoolEntry = {
  id: string;
  evict: () => void;
};

const activeEntries = new Map<string, PoolEntry>();
let maxActiveOverride: number | null = null;

export function getMaxActiveAnatomyContexts(): number {
  if (maxActiveOverride !== null) return maxActiveOverride;
  if (typeof window === 'undefined') return 2;
  const coarsePointer = typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
  const narrowViewport = typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth < 640;
  return coarsePointer || narrowViewport ? 1 : 2;
}

/** Test helper to exercise specific LRU cap values deterministically. */
export function setMaxActiveAnatomyContexts(cap: number | null): void {
  if (cap !== null && (!Number.isInteger(cap) || cap < 1)) {
    throw new RangeError('WebGL context cap must be a positive integer or null');
  }
  maxActiveOverride = cap;
  trimToCapacity();
}

function trimToCapacity(): void {
  const cap = getMaxActiveAnatomyContexts();
  while (activeEntries.size > cap) {
    const oldestKey = activeEntries.keys().next().value;
    if (!oldestKey) break;
    const evicted = activeEntries.get(oldestKey);
    activeEntries.delete(oldestKey);
    try {
      evicted?.evict();
    } catch {
      // Ignore cleanup failures from already-disposed viewers.
    }
  }
}

/**
 * Reserve an active WebGL context slot, evicting the least-recently-used viewer
 * first when the cap would be exceeded. Returns a release function.
 */
export function acquireAnatomyContext(id: string, evict: () => void): () => void {
  if (activeEntries.has(id)) {
    activeEntries.delete(id);
  }
  activeEntries.set(id, { id, evict });
  trimToCapacity();
  return () => releaseAnatomyContext(id);
}

/** Mark an active context as most-recently-used. */
export function touchAnatomyContext(id: string): void {
  const entry = activeEntries.get(id);
  if (!entry) return;
  activeEntries.delete(id);
  activeEntries.set(id, entry);
}

/** Release a context slot on unmount or failure without triggering eviction. */
export function releaseAnatomyContext(id: string): void {
  activeEntries.delete(id);
}

/** Current active context ids ordered from least- to most-recently-used. */
export function activeAnatomyContextIds(): string[] {
  return [...activeEntries.keys()];
}

export function resetAnatomyWebglPool(): void {
  activeEntries.clear();
  maxActiveOverride = null;
}

/** Probe whether this browser can create a WebGL rendering context. */
export function supportsWebGL(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    if (typeof canvas.getContext !== 'function') return false;
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) return false;
    try {
      const loseContext = (gl as WebGLRenderingContext).getExtension?.('WEBGL_lose_context');
      loseContext?.loseContext?.();
    } catch {
      // Optional extension cleanup.
    }
    return true;
  } catch {
    return false;
  }
}
