import { ChevronUp, Play } from 'lucide-react';
import { useState } from 'react';
import type { LibraryVideo } from '../../lib/clientExerciseLibrary';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';
import { MessageVideoFrame, videoDuration } from './MessageVideo';

type Props = {
  exerciseName: string;
  videos: LibraryVideo[];
  onExpired: (messageId: string) => void;
};

type Player = { messageId: string; url?: string; error?: string };

const dateFormat: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };

export default function ExerciseVideos({ exerciseName, videos, onExpired }: Props) {
  const { apiFetch } = useDashboardRuntime();
  const [player, setPlayer] = useState<Player | null>(null);

  async function play(messageId: string) {
    setPlayer({ messageId });
    const url = new URL(`/api/communication/videos/${encodeURIComponent(messageId)}/playback`, window.location.origin);
    const impersonate = new URL(window.location.href).searchParams.get('impersonate');
    if (impersonate) url.searchParams.set('impersonate', impersonate);
    try {
      const response = await apiFetch(url, { signal: AbortSignal.timeout(35_000) });
      if (response.status === 410) {
        onExpired(messageId);
        return;
      }
      const data = await response.json() as { delivery?: { iframeUrl?: string } };
      const src = data.delivery?.iframeUrl;
      if (!response.ok || !src) throw new Error();
      setPlayer(current => current?.messageId === messageId ? { messageId, url: src } : current);
    } catch (failure) {
      const error = isSignedOut(failure) ? failure.message : 'Video unavailable. Tap to try again.';
      setPlayer(current => current?.messageId === messageId ? { messageId, error } : current);
    }
  }

  return (
    <section aria-label={`My videos for ${exerciseName}`} className="border-t border-dash-line-soft bg-dash-ground px-4 py-3">
      <p className="mb-2 text-xs text-dash-muted">Available for up to 90 days after you send them.</p>
      <ol className="divide-y divide-dash-line-soft rounded-lg border border-dash-line bg-white">
        {videos.map(video => {
          const active = player?.messageId === video.messageId ? player : null;
          const loading = active && !active.url && !active.error;
          const date = new Date(video.createdAt);
          const submitted = date.toLocaleString(undefined, { ...dateFormat, hour: 'numeric', minute: '2-digit' });
          const workout = video.workoutDate && new Date(`${video.workoutDate}T00:00:00`).toLocaleDateString(undefined, dateFormat);
          const detail = [workout && `Workout ${workout}`, video.setLabel].filter(Boolean).join(' · ');
          return (
            <li key={video.messageId}>
              <button type="button" disabled={!!loading} aria-expanded={!!active?.url}
                onClick={() => active?.url ? setPlayer(null) : void play(video.messageId)}
                className="flex min-h-11 w-full items-center gap-3 px-3 py-3 text-left text-sm hover:bg-dash-ground">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-dash-accent-tint text-dash-accent">
                  {active?.url ? <ChevronUp size={16} aria-hidden="true" /> : <Play size={14} fill="currentColor" aria-hidden="true" />}
                </span>
                <span className="flex-1">
                  <span className="sr-only">{active?.url ? 'Close video' : 'Play video'} submitted </span>
                  <time className="block font-semibold" dateTime={date.toISOString()}>{submitted}</time>
                  {detail && <span className="block text-xs text-dash-muted">{detail}</span>}
                </span>
                <span className="text-xs tabular-nums text-dash-muted">
                  {loading ? 'Loading…' : video.durationSeconds !== null && videoDuration(video.durationSeconds)}
                </span>
              </button>
              {active?.error && <p role="alert" className="px-3 pb-3 text-sm">{active.error}</p>}
              {active?.url && <MessageVideoFrame src={active.url} aspect={video.aspect} title={`${exerciseName} submitted ${submitted}`} />}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
