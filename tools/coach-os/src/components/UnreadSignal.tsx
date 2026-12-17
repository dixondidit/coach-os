import { useEffect, useState } from 'react';
import { workspaceHref } from '../lib/todayDashboard';

/**
 * Unread client messages live in production, not in coach.db, so the Today
 * page asks for them after it has rendered. Silent on any failure: a missing
 * badge is never an outage, and the page must not wait on the network.
 */
export default function UnreadSignal({ email }: { email: string }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/client-dashboard/${encodeURIComponent(email)}/activity?summary=1`, { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => { if (!controller.signal.aborted) setCount(Number.isSafeInteger(payload?.unread) ? payload.unread : 0); })
      .catch(() => {});
    return () => controller.abort();
  }, [email]);
  if (count === 0) return null;
  return <a className="today-unread" href={workspaceHref(email, 'messages')}>
    {count} unread {count === 1 ? 'message' : 'messages'}
  </a>;
}
