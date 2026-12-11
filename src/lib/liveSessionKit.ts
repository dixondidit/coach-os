import { CF_MEDIA_ACCOUNT_ID, CF_REALTIME_API_BASE_URL, CF_REALTIME_API_TOKEN, CF_REALTIME_APP_ID, CF_REALTIME_CLIENT_PRESET, CF_REALTIME_HOST_PRESET } from 'astro:env/server';
import { realtimeKitFromEnv } from './realtimeKit';

/** The Worker's RealtimeKit client for the live-session routes (#580), or null while its secrets are unset. */
export const liveSessionKit = () => realtimeKitFromEnv({
  accountId: CF_MEDIA_ACCOUNT_ID,
  appId: CF_REALTIME_APP_ID,
  apiToken: CF_REALTIME_API_TOKEN,
  hostPreset: CF_REALTIME_HOST_PRESET,
  clientPreset: CF_REALTIME_CLIENT_PRESET,
  apiBaseUrl: CF_REALTIME_API_BASE_URL,
});
