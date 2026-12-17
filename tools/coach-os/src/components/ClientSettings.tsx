import { useState } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, Mic, Settings, X } from 'lucide-react';
import type { Client } from '../lib/clientRecord';
import ClientEditDialog from './ClientEditDialog';
import ClientSettingToggle from './ClientSettingToggle';
import CoachDialog from './CoachDialog';
import HabitPrompts from './HabitPrompts';
import { RecordingSettings, useRecording } from './RecordingSettings';
import WorkoutReminders from './WorkoutReminders';

const sections = {
  profile: 'Profile',
  display: 'Workout display',
  reminders: 'Reminders',
  recording: 'Recording & recaps',
  resources: 'Resources',
  notes: 'Client notes',
} as const;
type Section = keyof typeof sections;
export type BuildPanel = 'resources' | 'notes';

type Props = {
  client?: Client;
  email: string;
  clientName: string;
  onSave: (client: Client) => void;
  onBuild: (target: BuildPanel) => void;
  onMessages: () => void;
};

export default function ClientSettings({ client, email, clientName, onSave, onBuild, onMessages }: Props) {
  const [panel, setPanel] = useState<'settings' | Section | null>(null);
  const { ready, pref, busy, refresh } = useRecording();
  const recording = ready && pref ? (pref.enabled ? 'on' : 'off') : busy ? '…' : 'unknown';
  const close = () => setPanel(null);
  const open = (next: 'settings' | Section) => {
    if (next === 'resources' || next === 'notes') {
      close();
      onBuild(next);
      return;
    }
    if (next === 'recording') refresh();
    setPanel(next);
  };
  const props = { email, clientName };

  return <>
    <button className="recording-link" data-state={recording} onClick={() => open('recording')} aria-haspopup="dialog">
      <Mic size={15} aria-hidden="true" /> Recording {recording}
    </button>
    <button className="settings-link" aria-label="Settings" onClick={() => open('settings')} aria-haspopup="dialog">
      <Settings size={16} aria-hidden="true" /><span>Settings</span>
    </button>
    {panel && <CoachDialog variant="drawer" onClose={close} aria-labelledby="client-settings-title">
      <div className="settings-head">
        {panel !== 'settings' && <button aria-label="All client settings" onClick={() => open('settings')}><ArrowLeft size={18} /></button>}
        <div>
          <h2 id="client-settings-title">{panel === 'settings' ? 'Client settings' : sections[panel]}</h2>
          <p>{clientName}</p>
        </div>
        <button className="ml-auto" aria-label="Close settings" onClick={close}><X size={18} /></button>
      </div>
      <div className="settings-body coach-dialog__body">
        {panel === 'settings' && (Object.keys(sections) as Section[]).map(key => (
          <button key={key} className="settings-row" onClick={() => open(key)}>
            {sections[key]}
            {key === 'recording' && <span>{recording}</span>}
            {key === 'resources' || key === 'notes' ? <ArrowUpRight size={16} /> : <ChevronRight size={16} />}
          </button>
        ))}
        {panel === 'profile' && <>
          <p>{email}</p>
          {client ? <Profile client={client} onSave={onSave} /> : <p>Sync the client profile to edit it here.</p>}
          <button className="settings-row" onClick={() => { close(); onMessages(); }}>Private coach summary in Messages <ArrowUpRight size={16} /></button>
        </>}
        {panel === 'display' && <>
          <ClientSettingToggle setting="roundsWrittenOut" {...props} />
          <ClientSettingToggle setting="autoRestTimer" {...props} />
        </>}
        {panel === 'reminders' && <>
          <WorkoutReminders {...props} />
          <HabitPrompts {...props} />
          <ClientSettingToggle setting="emailRepliesByDefault" {...props} />
        </>}
        {panel === 'recording' && <RecordingSettings clientName={clientName} />}
      </div>
    </CoachDialog>}
  </>;
}

function Profile({ client, onSave }: { client: Client; onSave: Props['onSave'] }) {
  const [editing, setEditing] = useState(false);
  return <>
    <p>{client.phone}</p>
    <p className="capitalize">{client.status}{client.joinedOn && ` since ${client.joinedOn}`}</p>
    <p>{client.summary}</p>
    <button className="ledger-button" onClick={() => setEditing(true)}>Edit profile</button>
    {editing && <ClientEditDialog profileOnly client={client} onClose={() => setEditing(false)}
      onDone={saved => { if (saved) onSave(saved); setEditing(false); }} />}
  </>;
}
