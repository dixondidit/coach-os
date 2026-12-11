import { useEffect, useState } from 'react';
import AttentionSignal from './AttentionSignal';
import { describeAtRiskVideos, type AtRiskVideo } from '../lib/todayDashboard';

/**
 * Client message videos live in Cloudflare Stream, which deletes each one 90
 * days after upload. The hourly archive job copies them to the VM first; any
 * video still uncopied with under 14 days left is listed here (issue #278).
 * Like UnreadSignal it loads after render and stays silent on failure, but it
 * logs the failure: an empty panel must not be mistaken for "all archived".
 */
export default function ClientVideoArchiveSignal({ names }: { names: Record<string, string> }) {
  const [videos, setVideos] = useState<AtRiskVideo[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/client-videos', { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) throw new Error(`answered ${response.status}`);
        return response.json();
      })
      .then((payload) => { if (!controller.signal.aborted) setVideos(describeAtRiskVideos(payload, names, Date.now())); })
      .catch((error) => { if (!controller.signal.aborted) console.warn('Client video archive check failed', error); });
    return () => controller.abort();
  }, [names]);
  if (videos.length === 0) return null;
  return (
    <section className="today-panel" aria-labelledby="today-videos-heading">
      <div className="today-panel-head">
        <h2 id="today-videos-heading">Client videos</h2>
      </div>
      <ul className="today-queue">
        {videos.map((video) => (
          <li key={video.messageId}>
            <a href={video.href}>
              <AttentionSignal kind="video-unarchived" />
              <span className="today-queue-text"><strong>{video.who}</strong>{video.what}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
