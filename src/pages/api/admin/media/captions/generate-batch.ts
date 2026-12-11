export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { generateMediaCaptionTrack } from '../../../../../lib/mediaCaptionWorkflow';
import { MediaWorkflowError } from '../../../../../lib/mediaImageWorkflow';
import { authorizeMediaManagement, mediaManagementActorIdentity, streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';

const batchSchema = z.object({
  language: z.literal('en'),
  confirmedCostAndAccuracy: z.literal(true),
  items: z.array(z.object({
    stableId: z.string().trim().min(1).max(200),
    commandKey: z.string().trim().min(1).max(200),
  }).strict()).min(1).max(100),
}).strict().superRefine((value, context) => {
  if (new Set(value.items.map((item) => item.stableId)).size !== value.items.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Each reviewed Media Asset may appear only once' });
  }
  if (new Set(value.items.map((item) => item.commandKey)).size !== value.items.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Each Media Asset requires an independent command key' });
  }
});

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = batchSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'A reviewed batch and cost and accuracy confirmation are required' }, { status: 400 });
  const adapter = streamManagementAdapter();
  const actorIdentity = mediaManagementActorIdentity(locals);
  const outcomes = await Promise.all(input.data.items.map(async (item) => {
    try {
      const result = await generateMediaCaptionTrack({
        db: env.DB,
        adapter,
        actorIdentity,
        stableId: item.stableId,
        commandKey: item.commandKey,
        language: input.data.language,
        confirmedCostAndAccuracy: input.data.confirmedCostAndAccuracy,
      });
      return { stableId: item.stableId, status: 'succeeded' as const, track: result.track, recordedOutcome: result.recordedOutcome };
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'Caption generation failed';
      const status = cause instanceof MediaWorkflowError && cause.status === 503 ? 'indeterminate' as const : 'failed' as const;
      return {
        stableId: item.stableId,
        status,
        error,
        recordedOutcome: cause instanceof MediaWorkflowError ? cause.recordedOutcome : false,
      };
    }
  }));
  const hasFailure = outcomes.some((outcome) => outcome.status !== 'succeeded');
  const allReplayed = outcomes.every((outcome) => outcome.recordedOutcome);
  return Response.json({ outcomes }, { status: hasFailure ? 207 : allReplayed ? 200 : 202 });
};
