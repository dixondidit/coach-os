import { useEffect, useState } from 'react';
import AttentionSignal from './AttentionSignal';
import { countUnread } from '../lib/todayDashboard';

/**
 * Unread client messages live in production, not in coach.db, so the Today
 * page asks for them after it has rendered. Silent on any failure: a missing
 * badge is never an outage, and the page must not wait on the network.
 */
export default function UnreadSignal({ email }: { email: string }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/client-communication?email=${encodeURIComponent(email)}&filter=unread`, { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => { if (!controller.signal.aborted) setCount(countUnread(payload)); })
      .catch(() => {});
    return () => controller.abort();
  }, [email]);
  if (count === 0) return null;
  return <AttentionSignal kind="feedback-unread" count={count} />;
}
