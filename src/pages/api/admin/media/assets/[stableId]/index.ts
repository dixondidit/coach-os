export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';
import { mediaAdoptionReadiness } from '../../../../../../lib/mediaAdoptionProviders';
import { editManagedMediaInformation } from '../../../../../../lib/mediaAssetManagement';
import { localMediaAssetReferenceSchema, permanentlyDeleteManagedMediaAsset } from '../../../../../../lib/mediaLifecycle';
import { AGENT_NOTES_MAX_LENGTH, AGENT_NOTES_ORIGINS, MEDIA_RECORDED_WITH, MEDIA_ROLES } from '../../../../../../lib/mediaModel';

const editSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  sourceNote: z.string().trim().max(2000).nullable().optional(),
  containsSpokenInstruction: z.boolean().optional(),
  accessPolicy: z.enum(['private', 'public']),
  lifecycleStatus: z.enum(['active', 'retired']),
  // Asset-level facts for agents (issue #211). Omitted keeps the current value.
  mediaRole: z.enum(MEDIA_ROLES).nullable().optional(),
  recordedWith: z.enum(MEDIA_RECORDED_WITH).nullable().optional(),
  agentNotes: z.string().trim().max(AGENT_NOTES_MAX_LENGTH).nullable().optional(),
  agentNotesOrigin: z.enum(AGENT_NOTES_ORIGINS).nullable().optional(),
  expectedCatalogueVersion: z.number().int().positive(),
}).strict();

export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = editSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset information' }, { status: 400 });
  try {
    return Response.json(await editManagedMediaInformation({
      db: env.DB,
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      accessPolicyAdapter: (provider) => provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter(),
      ...mediaAdoptionReadiness(),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};

const deleteSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  confirmedStableId: z.string().trim().min(1),
  acknowledgedExternalConsumers: z.literal(true),
  // Required (true) only when the inspection reports historical publication; see ADR 0037.
  acknowledgedHistoricalPublication: z.boolean().optional(),
  localReferences: z.array(localMediaAssetReferenceSchema).max(300).default([]),
}).strict();

export const DELETE: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid permanent Media Asset deletion confirmation' }, { status: 400 });
  try {
    return Response.json(await permanentlyDeleteManagedMediaAsset({
      db: env.DB,
      stableId: decodeURIComponent(params.stableId || ''),
      actorIdentity: mediaManagementActorIdentity(locals),
      providerAdapter: (provider) => provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter(),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
