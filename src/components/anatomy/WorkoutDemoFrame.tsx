import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Maximize, Minimize } from 'lucide-react';

/** Move the same mounted player into a viewport-sized dialog, including on
 * phones without element fullscreen. Changing portal targets would remount it. */
export default function WorkoutDemoFrame({ title, fill = false, children }: {
  title: string;
  /** The inline slot takes its parent's height, so the player can size its stage to it. */
  fill?: boolean;
  children: (expanded: boolean, expandButton: ReactNode) => ReactNode;
}) {
  const [host] = useState(() => document.createElement('div'));
  const [expanded, setExpanded] = useState(false);
  const inline = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const slot = inline.current!;
    const modal = dialog.current!;
    if (expanded) {
      modal.append(host);
      modal.showModal();
    } else {
      slot.append(host);
      if (slot.style.height) {
        slot.style.height = '';
        opener.current?.focus({ preventScroll: true });
      }
    }
  }, [expanded, host]);

  const expandButton = (
    <button ref={opener} type="button" title="View fullscreen" aria-label="View fullscreen" aria-haspopup="dialog"
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-dash-muted hover:bg-dash-ground"
      onClick={() => {
        // Reserve the row's space before resizing the player.
        const slot = inline.current!;
        slot.style.height = `${slot.offsetHeight}px`;
        setExpanded(true);
      }}>
      <Maximize size={18} aria-hidden />
    </button>
  );
  return (
    <>
      <div ref={inline} className={fill ? 'h-full [&>div]:h-full' : undefined} />
      <dialog ref={dialog} aria-label={title} onClose={() => setExpanded(false)}
        className="anatomy-fullscreen fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-hidden border-0 bg-[#182337] p-0 text-white open:flex open:flex-col [&>div]:min-h-0 [&>div]:flex-1"
        style={{ padding: 'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)' }}>
        <header className="flex shrink-0 items-center justify-between gap-3 pl-4 pr-1">
          <h3 className="truncate text-sm font-semibold">{title}</h3>
          <button type="button" title="Exit fullscreen" aria-label="Exit fullscreen"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg hover:bg-white/10"
            onClick={() => dialog.current?.close()}>
            <Minimize size={20} aria-hidden />
          </button>
        </header>
      </dialog>
      {createPortal(children(expanded, expanded ? null : expandButton), host)}
    </>
  );
}
