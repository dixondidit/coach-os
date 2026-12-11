export function retainMediaCommandKey(storageKey: string, fingerprint: string, action: string) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) || 'null') as { fingerprint?: string; commandKey?: string } | null;
    if (stored?.fingerprint === fingerprint && stored.commandKey) return stored.commandKey;
  } catch {
    // Replace malformed recovery state below.
  }
  const commandKey = `command:${action}:${crypto.randomUUID()}`;
  sessionStorage.setItem(storageKey, JSON.stringify({ fingerprint, commandKey }));
  return commandKey;
}

export function clearMediaCommandKey(storageKey: string) {
  sessionStorage.removeItem(storageKey);
}

export function clearMediaCommandKeyIfMatches(storageKey: string, commandKey: string) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) || 'null') as { commandKey?: string } | null;
    if (stored?.commandKey !== commandKey) return false;
    sessionStorage.removeItem(storageKey);
    return true;
  } catch {
    // Malformed state cannot identify the reconciled command safely.
    return false;
  }
}
export type ReconciledMediaCommand = { commandKey: string; outcome: 'succeeded' | 'failed' };
