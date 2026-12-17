import { SessionValidationError } from './sessionReview';

export type SessionRecordingPreference = {
  enabled: boolean;
  revision: number;
  updatedAt: number | null;
};

export type RecordingChange = SessionRecordingPreference & { source: 'settings' | 'live' };

/** Error `code` on a refused upload while recording is Off; the Session Inbox stops retrying on it. */
export const RECORDING_OFF_CODE = 'recording_off';

export class SessionRecordingDisabledError extends SessionValidationError {
  status = 403;

  constructor() {
    super('Session recording & recaps is off for this client. Enable it after the client agrees to recording and transcription.');
    this.name = 'SessionRecordingDisabledError';
  }
}
