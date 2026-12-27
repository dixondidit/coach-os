import { useRef } from 'react';
import { laterLabel, type MessageLater } from '../../lib/messageLater';
import MessageMenu from './MessageMenu';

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
  /** The menu and Undo replace each other, so focus waits on the group that holds them. The dialog gives it back there. */
  function choose(act: () => void) {
    group.current?.focus();
    act();
  }
  return <div ref={group} className="comm-later" role="group" aria-label={later ? laterLabel(later) : 'Later'} tabIndex={-1}>
    {later && <span className="comm-later-state" data-state={later.state}>{laterLabel(later)}</span>}
    {later?.state === 'waiting' ? <button type="button" className="comm-quiet" disabled={disabled} aria-label={`Undo: ${laterLabel(later)}`} onClick={() => choose(onUndo)}>Undo</button>
      : <MessageMenu label="Later">{close => <>
        <button type="button" disabled={disabled} onClick={() => { close(); choose(() => onPick('reply')); }}>Reply later</button>
        <button type="button" disabled={disabled} onClick={() => { close(); choose(() => onPick('discuss')); }}>Discuss next session</button>
      </>}</MessageMenu>}
  </div>;
}
