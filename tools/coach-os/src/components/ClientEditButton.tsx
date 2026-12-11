import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Pencil, Plus } from 'lucide-react';
import ClientEditDialog from './ClientEditDialog';
import type { Client } from '../lib/clientRecord';
import { ADD_CLIENT_HASH } from '../lib/todayDashboard';

/**
 * Today's one seam into client editing (ADR 0032): a pencil beside a client's
 * name opens the Edit Client dialog, and with no client it is the Add client
 * button, which also opens on `#add-client`. Saving or archiving reloads Today
 * so the board, the queue and the archived list redraw from the mirror. The
 * dialog renders into <body> so Today's board styles do not reach it.
 */
export default function ClientEditButton({ client }: { client: Client | null }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (client) return;
    const openOnHash = () => { if (window.location.hash === ADD_CLIENT_HASH) setOpen(true); };
    openOnHash();
    window.addEventListener('hashchange', openOnHash);
    return () => window.removeEventListener('hashchange', openOnHash);
  }, [client]);

  const close = () => {
    setOpen(false);
    if (window.location.hash === ADD_CLIENT_HASH) history.replaceState(null, '', window.location.pathname + window.location.search);
  };
  const reload = () => {
    close();
    window.location.reload();
  };

  return (
    <>
      {client ? (
        <button type="button" className="today-client-edit" onClick={() => setOpen(true)} title="Edit client" aria-label={`Edit ${client.name}`}>
          <Pencil size={14} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" className="today-add-client" onClick={() => setOpen(true)}>
          <Plus size={14} aria-hidden="true" />
          Add client
        </button>
      )}
      {open && createPortal(<ClientEditDialog client={client} onClose={close} onDone={reload} />, document.body)}
    </>
  );
}
