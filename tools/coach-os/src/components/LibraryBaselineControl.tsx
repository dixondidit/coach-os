import { useEffect, useState } from 'react';

interface Props {
  baselineVersion?: string;
}

export default function LibraryBaselineControl({ baselineVersion }: Props) {
  const [isReady, setIsReady] = useState(false);
  const [isPulling, setIsPulling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setIsReady(true);
  }, []);

  const pullBaseline = async () => {
    setIsPulling(true);
    setError(null);

    try {
      const response = await fetch('/api/library-baseline', { method: 'POST' });
      const payload = await response.json() as { error?: string };

      if (!response.ok) {
        setError(payload.error || 'Library API request failed');
        return;
      }

      window.location.reload();
    } catch {
      setError('Library baseline pull failed');
    } finally {
      setIsPulling(false);
    }
  };

  return (
    <section className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-coach-border bg-coach-accent-soft px-4 py-3">
      <div>
        {baselineVersion ? <p className="text-sm font-semibold text-coach-ink">Library Baseline {baselineVersion}</p> : <p className="text-sm text-coach-ink">No Library Baseline pulled yet.</p>}
        {error && <p role="alert" className="mt-1 text-sm text-red-700">Library baseline pull failed: {error}</p>}
      </div>
      <button
        type="button"
        onClick={pullBaseline}
        disabled={!isReady || isPulling}
        className="rounded-md bg-coach-accent px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:cursor-wait disabled:opacity-70"
      >
        {!isReady ? 'Loading Library Baseline…' : isPulling ? 'Pulling Library Baseline…' : 'Pull latest Library Baseline'}
      </button>
    </section>
  );
}
