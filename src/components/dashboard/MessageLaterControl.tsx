import { useEffect, useRef } from 'react';
import { laterLabel, type MessageLater } from '../../lib/messageLater';

/**
 * The Later menu on a client's message in Coach OS (issue #82), and what the
 * message waits for once one of its two choices is made, with Undo. A day that
 * went by is named beside the menu until the conversation is dealt with.
 */
export default function MessageLaterControl({ later, addressed, disabled, onPick, onUndo }: {
  later?: MessageLater;
  addressed: boolean;
  disabled: boolean;
  onPick: (kind: MessageLater['kind']) => void;
  onUndo: () => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const waiting = later?.state === 'waiting';
  useEffect(() => {
    const close = (event: PointerEvent) => { if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false; };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  function pick(kind: MessageLater['kind']) {
    menu.current!.open = false;
    // The dialog gives focus back to where it was: the menu's own button, since the choice is hidden again.
    menu.current!.querySelector('summary')!.focus();
    onPick(kind);
  }
  return <div className="comm-later">
    {later && (later.state !== 'missed' || !addressed) && <span className="comm-later-state" data-state={later.state}>{laterLabel(later)}</span>}
    {waiting ? <button type="button" disabled={disabled} aria-label={`Undo: ${laterLabel(later)}`} onClick={onUndo}>Undo</button>
      : <details ref={menu} onKeyDown={event => {
        if (event.key !== 'Escape' || !menu.current?.open) return;
        event.stopPropagation();
        menu.current.open = false;
        menu.current.querySelector('summary')!.focus();
      }}>
        <summary>Later</summary>
        <div className="comm-later-menu">
          <button type="button" disabled={disabled} onClick={() => pick('reply')}>Reply later</button>
          <button type="button" disabled={disabled} onClick={() => pick('discuss')}>Discuss next session</button>
        </div>
      </details>}
  </div>;
}
