import type { LiveTranscriptionEngine } from '../../../../src/lib/realtimeProtocol';

/**
 * Selects the default automated transcription engine for opted-in live sessions (#581).
 *
 * - `workers-ai` (default, Option A): Cloudflare Workers AI `transcribe_on_end: true`
 *   delivers speaker-attributed `transcript.csv` via `/api/realtime/webhook` and
 *   the Worker proxy while Coach OS archives dual-channel local audio at $0 CF export cost.
 * - `openai-stereo` (Option B): skips `transcribe_on_end` and splits the archived
 *   stereo `.webm` (Left = Coach, Right = Client) via FFmpeg `channelsplit`,
 *   transcribing each channel separately with OpenAI without diarization drift.
 */
export function liveTranscriptionEngine(env: NodeJS.ProcessEnv = process.env): LiveTranscriptionEngine {
  const configured = env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE?.trim().toLowerCase();
  return configured === 'openai-stereo' ? 'openai-stereo' : 'workers-ai';
}
