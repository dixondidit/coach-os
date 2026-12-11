import { libraryServiceHeaders, LibraryApiError } from './libraryApi';
import { parseInstructionVocabularySnapshot, type InstructionVocabularySnapshot } from './instructionVocabulary';

export const instructionVocabularyProductionPath = '/api/admin/instruction-vocabulary';

export async function fetchInstructionVocabularySnapshot(
  libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL,
): Promise<InstructionVocabularySnapshot> {
  if (!libraryApiUrl) throw new LibraryApiError(503, 'Instruction Vocabulary API is not configured');
  let response: Response;
  try {
    response = await fetch(new URL(`${instructionVocabularyProductionPath}/snapshot`, libraryApiUrl), {
      headers: libraryServiceHeaders(),
      redirect: 'error',
    });
  } catch {
    throw new LibraryApiError(502, 'Instruction Vocabulary API request failed');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new LibraryApiError(response.status, payload.error || response.statusText || 'Instruction Vocabulary API request failed');
  }
  try {
    return parseInstructionVocabularySnapshot(await response.json());
  } catch (error) {
    throw new LibraryApiError(502, error instanceof Error ? error.message : 'Instruction Vocabulary API returned an invalid snapshot');
  }
}

export function instructionVocabularyServiceHeaders() {
  return { ...libraryServiceHeaders(), 'Content-Type': 'application/json' };
}
