import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { reportedPain, type VideoBrief } from '../../../../src/lib/videoBriefs';
import { workspaceHref, type QueueItem, type QueueKind } from '../lib/todayDashboard';
import AttentionSignal from './AttentionSignal';

type Thread = { id: string; title: string; video: string | null; unread: number };
type WaitingVideo = { messageId: string; conversationId: string; note: string; answered: boolean; brief: VideoBrief | null };
type Client = { email: string; name: string };
const actions: Record<QueueKind, string> = {
  'session-failed': 'Open failure', 'session-review': 'Review recap', 'follow-ups': 'Follow up',
  'plan-stale': 'Build plan', 'plan-ending': 'Extend plan', 'draft-unpublished': 'Open draft', 'reply-draft': 'Finish reply',
  'intake-new': 'Add client', 'feedback-unread': 'Read message', 'video-review': 'Review video',
};

// Share the read-only request between Waiting on you and each client's next action.
export default function TodayInbox({ clients, queue }: { clients: Client[]; queue: QueueItem[] }) {
  const [results, setResults] = useState<Record<string, Thread[] | null>>({});
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<QueueKind>();
  // Every waiting video, in the order to answer them (issue #85). Without it they stay in the clients' order.
  const [waiting, setWaiting] = useState<WaitingVideo[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/client-videos?filter=review', { signal: controller.signal })
      .then(async response => response.ok ? (await response.json()).videos : null)
      .then(videos => { if (Array.isArray(videos)) setWaiting(videos); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    for (const { email } of clients) {
      fetch(`/api/client-dashboard/${encodeURIComponent(email)}/activity?summary=inbox`, { signal: controller.signal })
        .then(async response => response.ok ? (await response.json()).threads : null)
        .catch(() => null)
        .then(threads => {
          if (!controller.signal.aborted) setResults(previous => ({ ...previous, [email]: Array.isArray(threads) ? threads : null }));
        });
    }
    return () => controller.abort();
  }, [clients]);

  // Each waiting video has its own place in the order, also when a conversation holds several. Then unread messages, then
  // conversations still to review whose videos all have an answer: only the coach takes those off the list.
  const byClient = clients.map(({ email, name }) => (results[email] ?? []).flatMap(thread => {
    const inThread = waiting.map((video, rank) => ({ video, rank })).filter(({ video }) => video.conversationId === thread.id);
    const videos = thread.video ? inThread.filter(({ video }) => !video.answered) : [];
    const answered = inThread.length > 0 && !videos.length;
    const row = (messageId: string | null, rank: number, first = true, words = '') => ({ rank, item: {
      kind: messageId ? 'video-review' : 'feedback-unread',
      who: name,
      what: thread.title + (first && thread.unread ? ` · ${thread.unread} unread` : ''),
      href: workspaceHref(email, 'messages') + '&conversation=' + encodeURIComponent(thread.id)
        + (messageId ? '&message=' + encodeURIComponent(messageId) : ''),
      words,
    } satisfies QueueItem & { words: string } });
    if (videos.length) return videos.map(({ video, rank }, index) => row(video.messageId, rank, index === 0, reportedPain(video).join(' ') || (videos.length > 1 && video.note !== thread.title ? video.note : '')));
    if (!thread.video || (answered && thread.unread)) return [row(null, waiting.length + 1)];
    return [row(thread.video, answered ? waiting.length + 2 : waiting.length)];
  }).sort((a, b) => a.rank - b.rank));
  const messages = byClient.flat().sort((a, b) => a.rank - b.rank).map(({ item }) => item);
  const badges = clients.map(({ email }, index) => {
    const first = byClient[index]?.[0]?.item;
    if (!first) return null;
    const slot = document.getElementById('next-' + index);
    const count = results[email]?.reduce((sum, t) => sum + t.unread, 0) ?? 0;
    return slot && createPortal(<a className="today-unread" href={first.href}>
      {first.kind === 'video-review' ? 'Review video' : `${count} unread ${count === 1 ? 'message' : 'messages'}`}
    </a>, slot, email);
  });
  const items: (QueueItem & { words?: string })[] = [...queue.filter(item => item.kind === 'session-failed'), ...messages, ...queue.filter(item => item.kind !== 'session-failed')];
  const pending = Object.keys(results).length < clients.length;
  const unavailable = Object.values(results).includes(null);
  const kinds = [...new Set(items.map(item => item.kind))];
  return <section className="today-inbox" aria-labelledby="today-queue-heading">
    {badges}
    <div className="flex flex-wrap items-center gap-2 px-4 py-2">
      <h2 id="today-queue-heading"><button type="button" aria-expanded={open} onClick={() => { setOpen(!open || !!filter); setFilter(undefined); }}>
        Waiting on you <span aria-hidden="true">· {items.length} {open ? '▴' : '▾'}</span>
      </button></h2>
      {kinds.map(kind => <button key={kind} type="button" aria-pressed={open && filter === kind}
        onClick={() => { setOpen(true); setFilter(filter === kind ? undefined : kind); }}>
        <AttentionSignal kind={kind} count={items.filter(item => item.kind === kind).length} />
      </button>)}
      {pending ? <small>Checking messages…</small> : unavailable ? <small>Some inboxes unavailable</small> : !items.length && <small>All caught up.</small>}
    </div>
    <ul className="today-queue" hidden={!open}>
      {items.filter(item => !filter || item.kind === filter).map((item, index) => <li key={item.href + index}>
        <a href={item.href}><strong>{item.who}</strong><span>{item.what}{item.words && <> · <q>{item.words}</q></>}</span><b>{actions[item.kind]} ↗</b></a>
      </li>)}
    </ul>
  </section>;
}
