import { REMOTE_FINGERPRINT_MAX_BYTES } from '../../../../src/lib/mediaRemoteImport';

export async function fingerprintMediaFile(file: File) {
  if (file.size > REMOTE_FINGERPRINT_MAX_BYTES) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return `sha256:${[...digest].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}
