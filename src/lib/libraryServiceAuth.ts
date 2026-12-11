export type AccessIdentity = { sub?: unknown; common_name?: unknown; email?: unknown };

export function isLibraryServiceIdentity(identity: AccessIdentity | undefined, legacyMockSub?: string) {
  if (!identity) return false;
  if (legacyMockSub && identity.sub === legacyMockSub) return true;
  return identity.sub === ''
    && typeof identity.common_name === 'string'
    && identity.common_name.endsWith('.access');
}
