import type { AnatomyDemoSpec } from '../../../../../src/lib/anatomyDemo';
import type { PrescriptionMediaSnapshot } from '../../../../../src/lib/prescriptionMedia';
import type { RailGovernedTerm } from '../../lib/railExerciseFilters';
import { localDateKey } from '../../lib/dateKeys';

/** A Library exercise as Build's Rail reads it. */
export type Exercise = {
    id: number;
    stableId: string | null;
    name: string;
    aliases: string[];
    tagTerms: RailGovernedTerm[];
    modalityTerms: RailGovernedTerm[];
    default_demo_url: string | null;
    isActive?: boolean;
    exerciseMedia?: PrescriptionMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec | null;
    /** Staged in the workshop, not yet published — a draft exercise (#67 §7). */
    isDraft?: boolean;
};

/** One prescribed set from the client's history mirror. */
export type HistoryRecord = {
    id: number;
    date: string;
    exercise_id: number | null;
    sets: string | null;
    reps: string | null;
    load: string | null;
    notes: string | null;
    prescription_occurrence_id?: string | null;
    instruction_markers_json?: string | null;
};

export type Resource = {
    id: number;
    clientEmail: string;
    title: string;
    type: string; // 'video', 'link', 'article', 'equipment'
    url: string;
    description: string | null;
    createdAt: number | null;
};

export type FeedbackRecord = {
    id: number;
    clientEmail: string;
    message: string;
    workoutDate: string | null;
    exerciseName: string | null;
    createdAt: number | null;
};

export type ActivityRecord = {
    id: number;
    clientEmail: string;
    path: string;
    createdAt: number | null;
};

/** The one status line under Build's week header. */
export type BuildMessage = { text: string; type: 'success' | 'error' };

// Build's week is a YYYY-MM-DD Monday key with UTC day arithmetic (dateKeys.ts).
// Only "today" reads the browser's clock, through localDateKey, so an evening
// or a daylight-saving change cannot shift the week by a day (#351).
export const todayKey = () => localDateKey(new Date());
