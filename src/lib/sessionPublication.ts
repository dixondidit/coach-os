import { z } from 'zod';

const trimmed = (max: number) => z.string().min(1).max(max).refine((value) => value === value.trim(), 'Must not have surrounding whitespace');
const trimmedAllowEmpty = (max: number) => z.string().max(max).refine((value) => value === value.trim(), 'Must not have surrounding whitespace');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}, 'Invalid calendar date');

export const sessionPublicationPayloadSchema = z.object({
  publicationId: z.string().uuid(),
  sessionId: trimmed(128),
  clientEmail: z.string().email().max(320).refine(
    (value) => value === value.trim().toLowerCase(),
    'Client email must be normalized',
  ),
  revision: z.number().int().positive().max(2_147_483_647),
  date: isoDate,
  overview: trimmed(500),
  topics: z.array(trimmed(60)).max(12),
  recap: z.object({
    takeaways: trimmed(30_000),
    feedback: trimmedAllowEmpty(30_000),
    nextSteps: trimmedAllowEmpty(30_000),
  }).strict(),
}).strict();

export type SessionPublicationPayload = z.infer<typeof sessionPublicationPayloadSchema>;

export function parseSessionPublicationPayload(value: unknown): SessionPublicationPayload {
  return sessionPublicationPayloadSchema.parse(value);
}

export const sessionPublicationReceiptSchema = z.object({
  publicationId: z.string().uuid(),
  sessionId: z.string(),
  clientEmail: z.string().email(),
  revision: z.number().int().positive(),
  publishedAt: z.number().int().nonnegative(),
}).strict();

export type SessionPublicationReceipt = z.infer<typeof sessionPublicationReceiptSchema>;

export type PublishedSessionRecap = Omit<SessionPublicationPayload, 'clientEmail'> & { publishedAt: number; unread?: boolean; hasWorkout?: boolean };
