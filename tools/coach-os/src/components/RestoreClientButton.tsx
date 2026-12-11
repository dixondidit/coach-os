import { useState } from 'react';
import type { Client } from '../lib/clientRecord';

/** Restore on Today's archived list: saves the client back as active through `/api/clients`, then reloads Today. */
export default function RestoreClientButton({ client }: { client: Client }) {
  const [phase, setPhase] = useState<'idle' | 'saving'>('idle');
  const [error, setError] = useState('');

  const restore = async () => {
    setPhase('saving');
    setError('');
    try {
      const response = await fetch('/api/clients', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...client, status: 'active' }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not restore client.');
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not restore client.');
      setPhase('idle');
    }
  };

  return (
    <>
      <button type="button" className="today-restore" onClick={restore} disabled={phase === 'saving'} aria-label={`Restore ${client.name}`}>
        {phase === 'saving' ? 'Restoring…' : 'Restore'}
      </button>
      {error && <span role="alert" className="today-restore-error">{error}</span>}
    </>
  );
}
