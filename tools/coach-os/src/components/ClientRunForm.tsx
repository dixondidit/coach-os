import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  formatDuration,
  formatMilesInput,
  formatPacePerMile,
  formatRunCompact,
  milesToMeters,
  normalizeRunSourceUrl,
  parseDurationInput,
  type ClientRun,
} from '../../../../src/lib/clientRuns';

/**
 * Logged Runs UI for Coach OS (#570, ADR 0054):
 * - `DayRunsCard`: compact read-first list of runs on one day (Program Peek & Cockpit).
 * - `RunFormDialog`: fast structured dialog to log, edit, or delete a run through `/api/client-runs`.
 */

export function DayRunsCard({
  runs,
  onEdit,
}: {
  runs: ClientRun[];
  onEdit?: (run: ClientRun) => void;
}) {
  if (!runs.length) return null;
  return (
    <section className="runs-block" aria-label={runs.length === 1 ? 'Logged run' : 'Logged runs'}>
      <p className="runs-eyebrow">{runs.length === 1 ? 'Logged run' : `Logged runs (${runs.length})`}</p>
      <ul className="runs-list">
        {runs.map((run) => (
          <li key={run.id} className="run-item">
            <div className="run-item-head">
              <div className="run-item-summary">
                {run.title && <strong className="run-item-title">{run.title}</strong>}
                <span className="run-item-metrics">{formatRunCompact(run)}</span>
              </div>
              <div className="run-item-actions">
                {run.sourceUrl && (
                  <a className="run-link" href={run.sourceUrl} target="_blank" rel="noopener noreferrer">
                    Garmin ↗
                  </a>
                )}
                {onEdit && (
                  <button type="button" className="ledger-button" data-small onClick={() => onEdit(run)}>
                    Edit
                  </button>
                )}
              </div>
            </div>
            {run.clientNote && <p className="run-item-note">{run.clientNote}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export type RunFormDialogProps = {
  email: string;
  /** Existing run when editing; null when logging a new run. */
  run: ClientRun | null;
  /** Default date when logging a new run (YYYY-MM-DD). */
  defaultDate: string;
  onClose: () => void;
  onSaved: (run: ClientRun) => void;
  onDeleted?: (id: string) => void;
};

export function RunFormDialog({ email, run, defaultDate, onClose, onSaved, onDeleted }: RunFormDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [runDate, setRunDate] = useState(run?.runDate ?? defaultDate);
  const [miles, setMiles] = useState(run ? formatMilesInput(run.distanceMeters) : '');
  const [duration, setDuration] = useState(run ? formatDuration(run.durationSeconds) : '');
  const [avgHr, setAvgHr] = useState(run?.avgHr != null ? String(run.avgHr) : '');
  const [maxHr, setMaxHr] = useState(run?.maxHr != null ? String(run.maxHr) : '');
  const [avgCadence, setAvgCadence] = useState(run?.avgCadence != null ? String(run.avgCadence) : '');
  const [title, setTitle] = useState(run?.title ?? '');
  const [sourceUrl, setSourceUrl] = useState(run?.sourceUrl ?? '');
  const [clientNote, setClientNote] = useState(run?.clientNote ?? '');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  const parsedMiles = Number(miles);
  const parsedDuration = parseDurationInput(duration);
  const livePace = Number.isFinite(parsedMiles) && parsedMiles > 0 && parsedDuration !== null
    ? formatPacePerMile(milesToMeters(parsedMiles), parsedDuration)
    : null;

  const parseOptionalInt = (raw: string, label: string, min: number, max: number): { ok: true; value: number | null } | { ok: false; error: string } => {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    if (!/^\d+$/.test(trimmed)) return { ok: false, error: `${label} must be a whole number.` };
    const num = Number(trimmed);
    if (num < min || num > max) return { ok: false, error: `${label} must be between ${min} and ${max}.` };
    return { ok: true, value: num };
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(runDate)) {
      setError('Pick a valid date.');
      return;
    }
    if (!Number.isFinite(parsedMiles) || parsedMiles <= 0) {
      setError('Enter a distance in miles greater than 0.');
      return;
    }
    if (parsedDuration === null) {
      setError('Enter duration as mm:ss, h:mm:ss, or minutes (e.g. 38:15 or 42).');
      return;
    }
    const avgHrParsed = parseOptionalInt(avgHr, 'Average heart rate', 20, 260);
    if (!avgHrParsed.ok) { setError(avgHrParsed.error); return; }
    const maxHrParsed = parseOptionalInt(maxHr, 'Max heart rate', 20, 260);
    if (!maxHrParsed.ok) { setError(maxHrParsed.error); return; }
    if (avgHrParsed.value !== null && maxHrParsed.value !== null && maxHrParsed.value < avgHrParsed.value) {
      setError('Max heart rate must be at least average heart rate.');
      return;
    }
    const cadenceParsed = parseOptionalInt(avgCadence, 'Cadence', 40, 300);
    if (!cadenceParsed.ok) { setError(cadenceParsed.error); return; }

    const trimmedUrl = sourceUrl.trim();
    const normalizedUrl = trimmedUrl ? normalizeRunSourceUrl(trimmedUrl) : null;
    if (trimmedUrl && !normalizedUrl) {
      setError('Garmin share link must be a valid https:// URL.');
      return;
    }

    const payload = {
      ...(run ? { id: run.id } : {}),
      runDate,
      distanceMeters: milesToMeters(parsedMiles),
      durationSeconds: parsedDuration,
      avgHr: avgHrParsed.value,
      maxHr: maxHrParsed.value,
      avgCadence: cadenceParsed.value,
      title: title.trim() || null,
      clientNote: clientNote.trim() || null,
      source: run?.source ?? 'manual',
      sourceUrl: normalizedUrl,
    };

    setSaving(true);
    try {
      const response = await fetch(`/api/client-runs?email=${encodeURIComponent(email)}`, {
        method: run ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await response.json().catch(() => null)) as { run?: ClientRun; error?: string } | null;
      if (!response.ok || !body?.run) {
        throw new Error(body?.error || `Could not save run (${response.status}).`);
      }
      onSaved(body.run);
      dialog.current?.close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save run.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!run) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch(`/api/client-runs?email=${encodeURIComponent(email)}&id=${encodeURIComponent(run.id)}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
      const body = (await response.json().catch(() => null)) as { deleted?: boolean; error?: string } | null;
      if (!response.ok || !body?.deleted) {
        throw new Error(body?.error || `Could not delete run (${response.status}).`);
      }
      onDeleted?.(run.id);
      dialog.current?.close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete run.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="run-dialog"
      aria-labelledby="run-dialog-heading"
      onClose={onClose}
      onClick={(event) => { if (event.target === dialog.current) dialog.current?.close(); }}
    >
      <form className="run-form" onSubmit={handleSubmit} noValidate>
        <header className="run-dialog-head">
          <h2 id="run-dialog-heading">{run ? 'Edit logged run' : 'Log run'}</h2>
          <button type="button" className="peek-close" aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="run-dialog-body">
          {error && <p className="run-form-error" role="alert">{error}</p>}

          <div className="run-form-grid">
            <label className="run-field">
              <span>Date</span>
              <input type="date" value={runDate} onChange={(e) => setRunDate(e.target.value)} required />
            </label>
            <label className="run-field">
              <span>Distance (mi)</span>
              <input type="text" inputMode="decimal" placeholder="4.25" value={miles} onChange={(e) => setMiles(e.target.value)} required />
            </label>
            <label className="run-field">
              <span>Duration {livePace ? <small className="run-pace-preview">· {livePace}</small> : null}</span>
              <input type="text" placeholder="38:15 or 1:05:20" value={duration} onChange={(e) => setDuration(e.target.value)} required />
            </label>
          </div>

          <div className="run-form-grid">
            <label className="run-field">
              <span>Avg HR (bpm)</span>
              <input type="text" inputMode="numeric" placeholder="optional" value={avgHr} onChange={(e) => setAvgHr(e.target.value)} />
            </label>
            <label className="run-field">
              <span>Max HR (bpm)</span>
              <input type="text" inputMode="numeric" placeholder="optional" value={maxHr} onChange={(e) => setMaxHr(e.target.value)} />
            </label>
            <label className="run-field">
              <span>Cadence (spm)</span>
              <input type="text" inputMode="numeric" placeholder="optional" value={avgCadence} onChange={(e) => setAvgCadence(e.target.value)} />
            </label>
          </div>

          <label className="run-field">
            <span>Title <small>(optional)</small></span>
            <input type="text" placeholder="Easy run, Long run, Tempo…" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} />
          </label>

          <label className="run-field">
            <span>Garmin share link <small>(optional)</small></span>
            <input type="url" placeholder="https://connect.garmin.com/modern/activity/…" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} maxLength={500} />
          </label>

          <label className="run-field">
            <span>Client note <small>(optional)</small></span>
            <textarea rows={3} placeholder="How the run felt, effort, soreness…" value={clientNote} onChange={(e) => setClientNote(e.target.value)} maxLength={2000} />
          </label>
        </div>

        <footer className="run-dialog-foot">
          {run ? (
            confirmDelete ? (
              <div className="run-delete-confirm">
                <span>Delete this run?</span>
                <button type="button" className="ledger-button" data-small data-danger disabled={deleting} onClick={handleDelete}>
                  {deleting ? 'Deleting…' : 'Confirm'}
                </button>
                <button type="button" className="ledger-button" data-small disabled={deleting} onClick={() => setConfirmDelete(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" className="ledger-button" data-small data-danger disabled={saving} onClick={() => setConfirmDelete(true)}>
                Delete
              </button>
            )
          ) : (
            <a className="run-link" href="/runs/import">
              Garmin bookmarklet →
            </a>
          )}
          <div className="run-dialog-submit">
            <button type="button" className="ledger-button" disabled={saving || deleting} onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="ledger-button" data-primary disabled={saving || deleting}>
              {saving ? 'Saving…' : run ? 'Save changes' : 'Save run'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
