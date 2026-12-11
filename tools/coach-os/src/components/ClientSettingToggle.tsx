import { useEffect, useState } from 'react';

type State = { phase: 'loading' | 'ready' | 'saving' | 'failed'; on: boolean; message: string };

/** The on/off client settings saved through the Worker's communication route, by response field. */
const SETTINGS = {
  // Issue #337: every reply composer for this client opens with Also notify by email ticked.
  emailRepliesByDefault: {
    action: 'email-replies-default',
    label: 'Always notify by email',
    help: (clientName: string) => `Every reply to ${clientName} starts with Also notify by email ticked. You can still untick it on one reply.`,
  },
  // Issue #419: their dashboard, and the preview here, draws each superset and circuit one round at a time.
  roundsWrittenOut: {
    action: 'rounds-written-out',
    label: 'Write workouts out round by round',
    help: (clientName: string) => `${clientName}'s supersets and circuits show every round in full, one line per set. Print and Build are unchanged.`,
  },
  // Issue #485: tapping "Round N done" (or finishing a sided round) starts the rest countdown automatically.
  autoRestTimer: {
    action: 'auto-rest-timer',
    label: 'Auto-start rest timer',
    help: (clientName: string) => `Tapping "Round N done" starts the rest countdown automatically when another round remains. ${clientName} can always tap any rest chip to start it manually.`,
  },
} as const;

export type ClientSetting = keyof typeof SETTINGS;

/**
 * One client setting as a tick box on the Edit Client dialog. Saved straight
 * to production on each change, apart from the client form's Save, because it
 * lives on the client's registry row rather than their profile.
 */
export default function ClientSettingToggle({ email, clientName, setting }: { email: string; clientName: string; setting: ClientSetting }) {
  const [state, setState] = useState<State>({ phase: 'loading', on: false, message: '' });
  const endpoint = `/api/client-communication?email=${encodeURIComponent(email)}`;
  const { action, label, help } = SETTINGS[setting];

  useEffect(() => {
    let current = true;
    setState({ phase: 'loading', on: false, message: '' });
    void fetch(`${endpoint}&view=settings`)
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'The setting could not be loaded.');
        if (current) setState({ phase: 'ready', on: payload[setting] === true, message: '' });
      })
      .catch((failure) => { if (current) setState({ phase: 'failed', on: false, message: (failure as Error).message }); });
    return () => { current = false; };
  }, [endpoint, setting]);

  async function change(on: boolean) {
    const previous = state.on;
    setState({ phase: 'saving', on, message: '' });
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, on }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The setting could not be saved.');
      setState({ phase: 'ready', on: payload[setting] === true, message: 'Saved.' });
    } catch (failure) {
      setState({ phase: 'ready', on: previous, message: `Not saved. ${(failure as Error).message}` });
    }
  }

  return (
    <div className="rounded-lg border border-gray-200 p-4">
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-1"
          checked={state.on}
          disabled={state.phase !== 'ready'}
          onChange={(event) => void change(event.target.checked)}
        />
        <span>
          <span className="block text-sm font-bold text-gray-900">{label}</span>
          <span className="block text-xs text-gray-500">{help(clientName)} Saves as soon as you change it.</span>
        </span>
      </label>
      {state.phase === 'loading' && <p role="status" className="mt-2 text-xs text-gray-400">Loading…</p>}
      {state.phase === 'failed' && <p role="alert" className="mt-2 text-xs font-bold text-red-700">{state.message}</p>}
      {state.phase === 'ready' && state.message && <p role="status" className="mt-2 text-xs text-gray-500">{state.message}</p>}
    </div>
  );
}
