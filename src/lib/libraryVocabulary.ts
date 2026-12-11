import { z } from 'zod';
export type { GovernedTerm, VocabularyDecision } from './libraryVocabularyModel';

export const governedTermSchema = z.object({
  stableId: z.string().trim().min(1),
  type: z.enum(['tag', 'modality']),
  name: z.string().trim().min(1),
  governanceStatus: z.enum(['provisional', 'canonical', 'archived', 'merged']),
}).strict();

const decisionTermSchema = governedTermSchema.pick({ stableId: true, type: true, name: true, governanceStatus: true });
export const vocabularyDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), term: governedTermSchema }).strict(),
  z.object({ action: z.literal('keep'), term: decisionTermSchema }).strict(),
  z.object({ action: z.literal('rename'), term: decisionTermSchema, name: z.string().trim().min(1) }).strict(),
  z.object({ action: z.literal('merge'), term: decisionTermSchema, targetStableId: z.string().trim().min(1) }).strict(),
  z.object({ action: z.literal('reclassify'), term: decisionTermSchema, targetType: z.enum(['tag', 'modality']) }).strict(),
  z.object({ action: z.literal('archive'), term: decisionTermSchema }).strict(),
]);

export function isVocabularyDecisionJson(value: string) {
  try { return vocabularyDecisionSchema.safeParse(JSON.parse(value)).success; } catch { return false; }
}

export function isStableIdArrayJson(value: string) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string' && item.length > 0);
  } catch { return false; }
}
