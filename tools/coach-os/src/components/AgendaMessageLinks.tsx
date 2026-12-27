import { useEffect, useState } from 'react';
import { MessageVideoFrame } from '../../../../src/components/dashboard/MessageVideo';
import type { AgendaMessage } from '../lib/sessionAgendaStore';
import CoachDialog from './CoachDialog';
import type { OpenLedgerVideo } from './DayLedgerView';

/** An agenda bullet's way back to the client message it came from (issue #82), and its video, played over the Cockpit. */
export default function AgendaMessageLinks({ email, text, message, onOpenMessage }: { email: string; text: string; message: AgendaMessage; onOpenMessage?: OpenLedgerVideo }) {
  const [playing, setPlaying] = useState(false);
  const { conversationId, messageId } = message;
  return <span className="agenda-message">
    <a className="agenda-link" aria-label={`Open message: ${text}`} href={`?${new URLSearchParams({ view: 'messages', conversation: conversationId, message: messageId })}`} onClick={event => {
      if (!onOpenMessage || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onOpenMessage({ conversationId, messageId });
    }}>Open message</a>
    {message.video && <button type="button" className="agenda-link" aria-label={`Play video: ${text}`} onClick={() => setPlaying(true)}>Video</button>}
    {playing && <BulletVideo email={email} text={text} messageId={messageId} onClose={() => setPlaying(false)} />}
  </span>;
}

function BulletVideo({ email, text, messageId, onClose }: { email: string; text: string; messageId: string; onClose: () => void }) {
  const base = `/api/client-communication/videos/${encodeURIComponent(messageId)}`;
  const query = `?${new URLSearchParams({ email })}`;
  const [source, setSource] = useState<{ stream: string } | { archive: string } | { error: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${base}/playback${query}`, { signal: controller.signal }).then(async response => {
      const data = await response.json().catch(() => ({})) as { delivery?: { iframeUrl?: string }; error?: string };
      if (data.delivery?.iframeUrl) setSource({ stream: data.delivery.iframeUrl });
      // Past Stream's 90 days, Coach OS still has its archive copy.
      else setSource(response.status === 410 ? { archive: `${base}/archive${query}` } : { error: data.error || 'The video could not load.' });
    }).catch(() => { if (!controller.signal.aborted) setSource({ error: 'The video could not load.' }); });
    return () => controller.abort();
  }, [base, query]);
  return <CoachDialog aria-label={`Video: ${text}`} onClose={onClose}>
    <div className="grid gap-3 p-4">
      {!source ? <p role="status">Loading video…</p>
        : 'stream' in source ? <MessageVideoFrame src={source.stream} aspect={null} />
        : 'archive' in source ? <video controls autoPlay playsInline src={source.archive} className="max-h-[70vh] w-full" onError={() => setSource({ error: 'This video expired before it was archived.' })} />
        : <p role="alert">{source.error}</p>}
      <button type="button" className="ledger-button justify-self-end" onClick={onClose}>Close</button>
    </div>
  </CoachDialog>;
}
