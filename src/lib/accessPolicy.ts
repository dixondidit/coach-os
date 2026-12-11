export const STREAM_WEBHOOK_PATH = '/api/media/stream/webhook';
export const REALTIME_WEBHOOK_PATH = '/api/realtime/webhook';

export function requiresCloudflareAccess(pathname: string) {
  if (pathname === STREAM_WEBHOOK_PATH || pathname === REALTIME_WEBHOOK_PATH) return false;
  return pathname.startsWith('/dashboard')
    || pathname.startsWith('/api/feedback')
    || pathname === '/api/communication'
    || pathname.startsWith('/api/communication')
    || pathname === '/api/session-recaps'
    || pathname.startsWith('/api/admin')
    || pathname.startsWith('/api/push/')
    || pathname.startsWith('/api/media/');
}
