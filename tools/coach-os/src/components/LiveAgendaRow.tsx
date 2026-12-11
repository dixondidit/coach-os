import { useState } from 'react';
import { AGENDA_LINE_MAX_LENGTH, agendaShown, type AgendaLine } from '../../../../src/lib/liveAgendaLine';

/**
 * The Agenda row of the live pane's "On the client's screen" (#611): the
 * call's list of lines, the current one marked and the next one dim, with
 * on or off, back and next, a click to make a line current, a drop button on
 * each, and a box that adds a typed line after the current one. It echoes
 * what the client sees. The pane owns the list and sending; O and the arrow
 * keys reach it through the pane's hotkeys.
 */
export default function LiveAgendaRow({ agenda, unsent, onToggle, onStep, onSelect, onDrop, onAdd }: {
  agenda: AgendaLine;
  /** The last change did not reach the client. */
  unsent: boolean;
  onToggle: () => void;
  onStep: (delta: 1 | -1) => void;
  onSelect: (index: number) => void;
  onDrop: (index: number) => void;
  onAdd: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const { items, index, on } = agenda;
  const shown = agendaShown(agenda);

  return (
    <div className="live-agenda" role="group" aria-label="Agenda">
      <div className="live-signal-row">
        <span className="live-signal-label">Agenda</span>
        <button type="button" className="ledger-button" data-small aria-pressed={on} aria-label="Agenda on the client's screen" onClick={onToggle}>{on ? 'On' : 'Off'}</button>
        <button type="button" className="ledger-button" data-small aria-label="Previous line" disabled={index <= 0} onClick={() => onStep(-1)}>‹</button>
        <button type="button" className="ledger-button" data-small aria-label="Next line" disabled={index >= items.length - 1} onClick={() => onStep(1)}>›</button>
        <span className="live-agenda-echo" aria-label="Agenda line on the client's screen">
          {on && shown.now ? <>{shown.now}{shown.next && <small> then {shown.next}</small>}</> : 'Not shown'}
        </span>
      </div>
      {items.length > 0 && (
        <ol className="live-agenda-list" aria-label="Agenda lines">
          {items.map((item, at) => (
            <li key={`${at}:${item}`} aria-current={at === index ? 'step' : undefined} data-next={at === index + 1 || undefined}>
              <button type="button" className="live-agenda-item" onClick={() => onSelect(at)}>{item}</button>
              <button type="button" className="ledger-button live-agenda-drop" data-small aria-label={`Drop ${item}`} onClick={() => onDrop(at)}>×</button>
            </li>
          ))}
        </ol>
      )}
      <form className="live-signal-row" onSubmit={(event) => { event.preventDefault(); if (!text.trim()) return; onAdd(text); setText(''); }}>
        <input
          className="live-agenda-input"
          value={text}
          onChange={(event) => setText(event.target.value)}
          // Esc leaves the box, so the hotkeys work again.
          onKeyDown={(event) => { if (event.key === 'Escape') event.currentTarget.blur(); }}
          placeholder={items.length ? 'Add a line after the current one' : 'Add a line'}
          aria-label="Add an agenda line"
          maxLength={AGENDA_LINE_MAX_LENGTH}
        />
        <button type="submit" className="ledger-button" data-small disabled={!text.trim()}>Add</button>
      </form>
      <p className="live-hint">O on or off · ← → step</p>
      {unsent && <p className="live-error" role="alert">The agenda did not reach the client</p>}
    </div>
  );
}
