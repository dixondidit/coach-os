import {
  createMotionRegistry,
  fetchMotionManifest,
  type MotionRegistry,
} from 'anatomy-rig-viewer/registry';
import { anatomyRigManifestUrl, normalizeAnatomyRigAssetBaseUrl } from './anatomyDemo';

const registryCache = new Map<string, Promise<MotionRegistry>>();

/**
 * Fetch and cache the slim motion manifest + registry for a configured
 * `ANATOMY_RIG_ASSET_BASE_URL` (Three-free). Failed fetches are evicted so
 * transient network hiccups can recover on retry.
 */
export function loadAnatomyRegistry(assetBaseUrl: string): Promise<MotionRegistry> {
  const normalized = normalizeAnatomyRigAssetBaseUrl(assetBaseUrl);
  const manifestUrl = anatomyRigManifestUrl(normalized);
  if (!manifestUrl) {
    return Promise.reject(new Error('Anatomy rig asset base URL is not configured'));
  }
  const cached = registryCache.get(normalized);
  if (cached) return cached;

  const pending = fetchMotionManifest(manifestUrl)
    .then((manifest) => createMotionRegistry(manifest))
    .catch((error) => {
      registryCache.delete(normalized);
      throw error;
    });
  registryCache.set(normalized, pending);
  return pending;
}

export function clearAnatomyManifestCache(): void {
  registryCache.clear();
}
