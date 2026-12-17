import { createContext } from 'react';

/**
 * The date of the workout an Exercise row is shown in, or null outside a
 * workout (the client's Exercise Library). A row inside a workout offers
 * "Send a form check", which needs the date to find its conversation.
 */
export const WorkoutDateContext = createContext<string | null>(null);

// Scope resumable video uploads to the same client as the full conversation.
export const WorkoutOwnerContext = createContext<string | undefined>(undefined);

/**
 * The messages page, ready for a video: opened on one exercise's conversation,
 * or on the workout's conversation when the row predates occurrence ids (#524 L12).
 */
export function formCheckPath(workoutDate: string, occurrenceId: string | undefined, currentHref?: string) {
  const params = new URLSearchParams({ workoutDate, ...(occurrenceId ? { occurrenceId } : {}), formCheck: '1' });
  // Local development reads the client from the page's `impersonate` query.
  const impersonate = currentHref ? new URL(currentHref).searchParams.get('impersonate') : null;
  if (impersonate) params.set('impersonate', impersonate);
  return `/dashboard/messages?${params}`;
}
