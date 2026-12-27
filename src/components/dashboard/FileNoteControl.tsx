import { useState } from 'react';
import type { FileNoteView } from '../../lib/clientFileNotes';

type Props = {
  /** The reply's text, the note's default. */
  body: string;
  fileNote?: FileNoteView;
  disabled: boolean;
  /** Queues the note, or edits it while it is still queued; rejects with the reason it was not saved. */
  onSave: (note: string) => Promise<void>;
};

/**
 * "Save to client file" on a sent coach reply in Coach OS (issue #295). One
 * tap queues the reply's text for the next client brief, which proposes it as
 * a client-file addition; the coach can trim the note while it waits. A reply with
 * no text opens the editor instead.
 */
export default function FileNoteControl({ body, fileNote, disabled, onSave }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const open = (text: string) => { setDraft(text); setEditing(true); };
  async function save(note: string) {
    setSaving(true);
    try { await onSave(note.trim()); setEditing(false); }
    catch { /* The panel shows why; the editor stays open with the draft. */ }
    finally { setSaving(false); }
  }
  const busy = disabled || saving;
  if (editing) {
    return <div className="comm-file-note">
      <label>Note for the client file<textarea maxLength={4000} rows={3} value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} /></label>
      <button type="button" disabled={busy || !draft.trim()} onClick={() => void save(draft)}>Save note</button>{' '}
      <button type="button" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
    </div>;
  }
  if (!fileNote) {
    return <div className="comm-file-note">
      <button type="button" className="comm-quiet" disabled={busy} onClick={() => body.trim() ? void save(body) : open('')}>Save to client file</button>
    </div>;
  }
  if (fileNote.state === 'queued') {
    return <div className="comm-file-note" role="note">
      <span className="comm-file-note-state">Saved for the client file · the next brief proposes it</span>{' '}
      <button type="button" disabled={busy} onClick={() => open(fileNote.note)}>Edit note</button>
      {fileNote.note !== body.trim() && <p className="comm-muted comm-preserve">Note: {fileNote.note}</p>}
    </div>;
  }
  return <div className="comm-file-note" role="note">
    <span className="comm-file-note-state">{fileNote.state === 'approved' ? 'Added to the client file' : 'Declined for the client file'}</span>
  </div>;
}
