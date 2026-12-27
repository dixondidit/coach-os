import { useState } from 'react';
import { addDaysToKey, dateFromKey } from '../lib/dateKeys';
import type { TriageSummary } from '../lib/followUpTriage';
import type { TriageView, TriageViewItem } from '../lib/followUpTriageRoute';

/**
 * The /follow-ups triage page (issue #431, mock A): one card per follow-up the
 * nightly job queued, its prepared work in full, and one-tap decisions. Each
 * tap posts to /api/follow-ups and swaps in the item the server returns.
 */
export default function FollowUpTriage({ initial }: { initial: TriageView }) {
  const [items, setItems] = useState(initial.items);
  const [summary, setSummary] = useState(initial.summary);
  const { today } = initial;
  const update = (item: TriageViewItem, next: TriageSummary) => {
    setItems((current) => current.map((entry) => (entry.key === item.key ? item : entry)));
    setSummary(next);
  };

  const open = items.filter((item) => item.state === 'open');
  const snoozed = items.filter((item) => item.state === 'snoozed');
  const weekly = items.filter((item) => item.state === 'weekly');
  const closed = items.filter((item) => item.state === 'closed' && item.closedOn && item.closedOn >= addDaysToKey(today, -7));
  const waiting = summary.open + summary.snoozed;

  return (
    <div className="triage-page">
      <div className="triage-column">
        <header className="triage-top">
          <h1>Follow-ups</h1>
          <span className="triage-cap">{waiting} of {summary.cap} open</span>
        </header>
        <div className="triage-meter" aria-hidden="true">
          {Array.from({ length: summary.cap }, (_, index) => <i key={index} data-on={index < waiting || undefined} />)}
        </div>
        <p className="triage-sub">{formatDay(today)} · {summary.snoozed} snoozed · weekly list {summary.weekly}{summary.byHand > 0 && ` · ${summary.byHand} added by hand, not counted`}</p>

        {open.length === 0 && <p className="triage-empty">Nothing to triage.</p>}
        {open.map((item) => <TriageCard key={item.key} item={item} today={today} onUpdate={update} />)}

        <TriageGroup title="Snoozed" items={snoozed} today={today} onUpdate={update} />
        <TriageGroup title="Weekly list" items={weekly} today={today} onUpdate={update} />
        {closed.length > 0 && (
          <details className="triage-group">
            <summary>Decided this week ({closed.length})</summary>
            <ul className="triage-closed">
              {closed.map((item) => <li key={item.key}><strong>{item.client}</strong> {item.title} <span>{outcomeText(item)}</span></li>)}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}

function TriageGroup({ title, items, today, onUpdate }: { title: string; items: TriageViewItem[]; today: string; onUpdate: (item: TriageViewItem, summary: TriageSummary) => void }) {
  if (items.length === 0) return null;
  return (
    <details className="triage-group">
      <summary>{title} ({items.length})</summary>
      {items.map((item) => <TriageCard key={item.key} item={item} today={today} onUpdate={onUpdate} />)}
    </details>
  );
}

type Post = { action: 'send' | 'note'; text: string } | { action: 'done' | 'drop' } | { action: 'snooze'; until: string };

function TriageCard({ item, today, onUpdate }: { item: TriageViewItem; today: string; onUpdate: (item: TriageViewItem, summary: TriageSummary) => void }) {
  const prepared = item.prepared;
  const [draft, setDraft] = useState(prepared.type === 'message' || prepared.type === 'note' ? (item.sending?.text ?? prepared.text) : '');
  const [editing, setEditing] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
  const [pickedDate, setPickedDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (item.state === 'closed') {
    return <article className="triage-card" data-closed><p className="triage-done"><strong>{item.client}</strong> · {item.title} · {outcomeText(item)}</p></article>;
  }

  const post = async (body: Post) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/follow-ups', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ key: item.key, ...body }) });
      const payload = await response.json().catch(() => null) as { item?: TriageViewItem; summary?: TriageSummary; error?: string } | null;
      if (!response.ok || !payload?.item || !payload.summary) throw new Error(payload?.error ?? `HTTP ${response.status}`);
      onUpdate(payload.item, payload.summary);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  const tag = item.state === 'snoozed' && item.snoozedUntil ? `snoozed to ${formatDay(item.snoozedUntil)}`
    : item.kind === 'quiet' ? 'quiet' : `${item.kind} · ${formatShort(item.deadline, today)}`;
  const editable = prepared.type === 'message' || prepared.type === 'note';
  const empty = draft.trim().length === 0;

  return (
    <article className="triage-card" id={`task-${item.key}`} aria-label={`${item.client}: ${item.title}`}>
      <div className="triage-row"><span className="triage-who">{item.client}</span><span className="triage-tag" data-kind={item.kind}>{tag}</span></div>
      <p className="triage-title">{item.title}</p>
      <p className="triage-src">{item.link ? <a href={item.link}>{item.source}</a> : item.source}</p>
      {item.hint && <p className="triage-hint">Looks done: {item.hint}</p>}

      {editable && (
        <div className="triage-draft">
          <span className="triage-lbl">{prepared.type === 'message' ? `Message to ${item.client}` : `Client file note · ${prepared.section}`}</span>
          {editing
            ? <textarea aria-label="Edit the draft" value={draft} rows={Math.min(10, Math.max(3, Math.ceil(draft.length / 40)))} onChange={(event) => setDraft(event.target.value)} />
            : <p>{draft}</p>}
        </div>
      )}
      {prepared.type === 'link' && <p className="triage-src">{prepared.text}</p>}

      {item.state !== 'snoozed' && <p className="triage-dflt">If untouched by {formatDay(item.deadline)}: {item.silence.toLowerCase()}</p>}
      {item.state === 'snoozed' && <p className="triage-dflt">{item.silence}</p>}

      <div className="triage-btns">
        {prepared.type === 'message' && <button type="button" className="triage-b" data-primary disabled={busy || empty} onClick={() => post({ action: 'send', text: draft })}>Send</button>}
        {prepared.type === 'note' && <button type="button" className="triage-b" data-primary disabled={busy || empty} onClick={() => post({ action: 'note', text: draft })}>Queue note</button>}
        {prepared.type === 'link' && <a className="triage-b" data-primary href={prepared.href}>Open</a>}
        {editable && <button type="button" className="triage-b" aria-pressed={editing} disabled={busy} onClick={() => setEditing(!editing)}>{editing ? 'Preview' : 'Edit'}</button>}
        <button type="button" className="triage-b" aria-expanded={snoozing} disabled={busy} onClick={() => setSnoozing(!snoozing)}>Snooze</button>
        {prepared.type !== 'note' && <button type="button" className="triage-b" disabled={busy} onClick={() => post({ action: 'done' })}>Done</button>}
        <button type="button" className="triage-b" data-quiet disabled={busy} onClick={() => post({ action: 'drop' })}>Drop</button>
      </div>
      {snoozing && (
        <div className="triage-snooze">
          {item.snooze.map((choice) => (
            <button key={choice.label} type="button" className="triage-b" disabled={busy} onClick={() => post({ action: 'snooze', until: choice.until })}>
              {choice.label} · {formatDay(choice.until)}
            </button>
          ))}
          <span className="triage-pick">
            <input type="date" aria-label="Snooze until" min={addDaysToKey(today, 1)} max={addDaysToKey(today, 90)} value={pickedDate} onChange={(event) => setPickedDate(event.target.value)} />
            <button type="button" className="triage-b" aria-label="Snooze to the picked date" disabled={busy || !pickedDate} onClick={() => post({ action: 'snooze', until: pickedDate })}>Snooze</button>
          </span>
        </div>
      )}
      {error && <p className="triage-error" role="alert">{error}</p>}
    </article>
  );
}

function outcomeText(item: TriageViewItem): string {
  switch (item.outcome) {
    case 'sent': return 'sent';
    case 'noted': return item.note?.appliedOn ? 'in the client file' : 'note queued for the client file';
    case 'done': return 'done';
    case 'dropped': return 'dropped';
    case 'lapsed': return 'dropped on silence';
    default: return '';
  }
}

const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short' });

/** "Tue 18 Nov". */
function formatDay(key: string): string {
  return DAY.format(dateFromKey(key)).replace(',', '');
}

/** "today", "tomorrow", "Tue" this week, else "18 Nov". */
function formatShort(key: string, today: string): string {
  if (key === today) return 'due today';
  if (key === addDaysToKey(today, 1)) return 'due tomorrow';
  if (key < addDaysToKey(today, 7)) return `due ${WEEKDAY.format(dateFromKey(key))}`;
  return `due ${formatDay(key)}`;
}
