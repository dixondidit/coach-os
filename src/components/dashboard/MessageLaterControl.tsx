import { useEffect, useRef, useState } from 'react';
import { laterLabel, type MessageLater } from '../../lib/messageLater';

/**
 * The Later menu on a client's message in Coach OS (issue #82), and what the
 * message waits for once one of its two choices is made, with Undo. A day that
 * went by is named beside the menu until the conversation is dealt with.
 */
export default function MessageLaterControl({ later, disabled, onPick, onUndo }: {
  later?: MessageLater;
  disabled: boolean;
  onPick: (kind: MessageLater['kind']) => void;
  onUndo: () => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  /** The menu and Undo replace each other, so focus waits on the group that holds them. The dialog gives it back there. */
  function choose(act: () => void) {
    setOpen(false);
    group.current?.focus();
    act();
  }
  return <div ref={group} className="comm-later" role="group" aria-label={later ? laterLabel(later) : 'Later'} tabIndex={-1}>
    {later && <span className="comm-later-state" data-state={later.state}>{laterLabel(later)}</span>}
    {later?.state === 'waiting' ? <button type="button" disabled={disabled} aria-label={`Undo: ${laterLabel(later)}`} onClick={() => choose(onUndo)}>Undo</button>
      : <details ref={menu} open={open} onToggle={event => setOpen(event.currentTarget.open)}
        onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !open) return;
          event.stopPropagation();
          setOpen(false);
          menu.current?.querySelector('summary')?.focus();
        }}>
        <summary>Later</summary>
        <div className="comm-later-menu">
          <button type="button" disabled={disabled} onClick={() => choose(() => onPick('reply'))}>Reply later</button>
          <button type="button" disabled={disabled} onClick={() => choose(() => onPick('discuss'))}>Discuss next session</button>
        </div>
      </details>}
  </div>;
}
