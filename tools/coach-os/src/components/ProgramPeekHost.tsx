import { useEffect, useState, type ComponentType } from 'react';
import type { ProgramPeekProps } from './ProgramPeek';

/**
 * Today's seam into Program Peek (issue #461). Every workout dot on the board
 * is a plain link to that client's Cockpit on that date, carrying
 * `data-peek-email`, `data-peek-name` and `data-peek-date`. This island turns
 * a plain click on one into the Peek drawer, and loads the drawer's code only
 * then, so Today ships none of it up front. A modified click, or a failed
 * load, follows the link instead.
 */
export default function ProgramPeekHost() {
  const [target, setTarget] = useState<Pick<ProgramPeekProps, 'email' | 'name' | 'date'> | null>(null);
  const [Peek, setPeek] = useState<ComponentType<ProgramPeekProps> | null>(null);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[data-peek-date]') : null;
      const { peekEmail: email, peekName: name, peekDate: date } = link?.dataset ?? {};
      if (!link || !email || !date) return;
      event.preventDefault();
      setTarget({ email, name: name || email, date });
      import('./ProgramPeek')
        .then((module) => setPeek(() => module.default))
        .catch(() => window.location.assign(link.href));
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  if (!target || !Peek) return null;
  return <Peek key={`${target.email}:${target.date}`} {...target} onClose={() => setTarget(null)} />;
}
