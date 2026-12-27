import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A small menu on a message in Coach OS. A choice, Escape, a click elsewhere or
 * tabbing out closes it. `close` puts focus back on the menu's own button. The
 * element itself holds whether it is open: its toggle event comes late, so a
 * copy in state can disagree with it when keys follow each other quickly.
 */
export default function MessageMenu({ label, className = '', children }: {
  label: string;
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (menu.current && !menu.current.contains(event.target as Node)) menu.current.open = false; };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  function close() {
    if (!menu.current) return;
    menu.current.open = false;
    menu.current.querySelector('summary')?.focus();
  }
  return <details ref={menu} className={`comm-menu ${className}`.trim()} onToggle={event => setOpen(event.currentTarget.open)}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.stopPropagation();
      close();
    }}>
    <summary>{label}</summary>
    <div className="comm-menu-list">{children(close)}</div>
  </details>;
}
