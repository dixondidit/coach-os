import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { reportedPain, type VideoBrief } from '../../../../src/lib/videoBriefs';
import { workspaceHref, type QueueItem, type QueueKind } from '../lib/todayDashboard';
import AttentionSignal from './AttentionSignal';

type Thread = { id: string; title: string; video: string | null; unread: number };
type WaitingVideo = { messageId: string; conversationId: string; note: string; brief: VideoBrief | null };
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

  const byClient = clients.map(({ email, name }) => (results[email] ?? []).map(thread => {
    const rank = thread.video ? waiting.findIndex(video => video.conversationId === thread.id) : -1;
    const video = waiting[rank]?.messageId ?? thread.video;
    const item: QueueItem & { pain?: string } = {
      kind: thread.video ? 'video-review' : 'feedback-unread',
      who: name,
      what: thread.title + (thread.unread ? ` · ${thread.unread} unread` : ''),
      href: workspaceHref(email, 'messages') + '&conversation=' + encodeURIComponent(thread.id)
        + (video ? '&message=' + encodeURIComponent(video) : ''),
      pain: rank < 0 ? undefined : waiting.filter(other => other.conversationId === thread.id).flatMap(reportedPain).join(' '),
    };
    return { item, rank: rank < 0 ? Infinity : rank };
  }));
  const ranked = byClient.flat();
  const videos = ranked.filter(({ item }) => item.kind === 'video-review').sort((a, b) => a.rank === b.rank ? 0 : a.rank - b.rank);
  const messages = [...videos, ...ranked.filter(({ item }) => item.kind !== 'video-review')].map(({ item }) => item);
  const badges = clients.map(({ email }, index) => {
    const first = byClient[index]?.[0]?.item;
    if (!first) return null;
    const slot = document.getElementById('next-' + index);
    const count = results[email]?.reduce((sum, t) => sum + t.unread, 0) ?? 0;
    return slot && createPortal(<a className="today-unread" href={first.href}>
      {first.kind === 'video-review' ? 'Review video' : `${count} unread ${count === 1 ? 'message' : 'messages'}`}
    </a>, slot, email);
  });
  const items: (QueueItem & { pain?: string })[] = [...queue.filter(item => item.kind === 'session-failed'), ...messages, ...queue.filter(item => item.kind !== 'session-failed')];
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
        <a href={item.href}><strong>{item.who}</strong><span>{item.what}{item.pain && <> · <q>{item.pain}</q></>}</span><b>{actions[item.kind]} ↗</b></a>
      </li>)}
    </ul>
  </section>;
}
