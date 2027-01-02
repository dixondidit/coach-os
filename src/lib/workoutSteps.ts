import { occurrenceKeyOf } from './completionMarks';
import { formatNumber, isBodyweightLoad, parseDurationSeconds, parseWeightLb } from './loggedSets';
import {
    countPrescriptions,
    governedRoundDetails,
    isGroup,
    listNames,
    orderedSides,
    type Group,
    type Prescription,
    type ProgramDay,
    type ProgramNode,
    type RoundDetail,
} from './programGroups';

/**
 * A workout read one exercise at a time (the client's step-through player).
 *
 * The Ledger draws a day as a tree: sections, rounds, sides. Mid-set, a client
 * wants one thing on screen, so this flattens the tree to one step per
 * exercise, in the order it is done, and says in plain words what the tree
 * says with structure: how many sets, what it is done in rounds with, which
 * side first, how long to rest. Words only; nothing here is saved.
 */
export type WorkoutStep = {
    /** The exercise's occurrence key: its Completion Marks and the client's place hang off it. */
    key: string;
    prescription: Prescription;
    /** Index of the top-level node, the section, this exercise sits in. */
    section: number;
    sectionTitle: string;
    /** "3 sets of 10 reps at 53 lb", or "10 reps at 53 lb" inside rounds. Empty when nothing is authored. */
    headline: string;
    /** One line per set when they differ: "8 reps at 135 lb, effort 7 out of 10". */
    sets: Array<{ label: string; words: string }>;
    /** "3 rounds", "Effort 7.5 out of 10", "Rest 90s between rounds". */
    facts: string[];
    /** "In rounds with Single-Arm Dumbbell Row", for a superset or circuit. */
    together: string | null;
    /** "Left side first, then right", inside a side-ordered group. */
    sides: string | null;
    /** Coach notes on the groups above this exercise, outermost first. */
    groupNotes: Array<{ title: string; html?: string; text?: string }>;
    /** What one repeat is called when logging: sets alone, rounds with others. */
    repeatLabel: 'Set' | 'Round';
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const COUNT = /^\d+(?:\s*[-–]\s*\d+)?$/;
const PER_SIDE = /^(.*?)\s*(?:\/|per\s+|each\s+)\s*(side|leg|arm)$/i;
const SECONDS = /^(\d+)\s*(?:s|sec|secs|second|seconds)$/i;
const MINUTES = /^(\d+)\s*(?:m|min|mins|minute|minutes)$/i;
const CLOCK = /^(\d{1,2})?:(\d{2})$/;

const secondsWords = (seconds: number): string => {
    if (seconds < 60) return plural(seconds, 'second');
    if (seconds % 60 === 0) return plural(seconds / 60, 'minute');
    return `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
};

function sayAmount(value: string): string | null {
    if (COUNT.test(value)) return value === '1' ? '1 rep' : `${value} reps`;
    const seconds = SECONDS.exec(value);
    if (seconds) return secondsWords(Number(seconds[1]));
    const minutes = MINUTES.exec(value);
    if (minutes) return secondsWords(Number(minutes[1]) * 60);
    const clock = CLOCK.exec(value);
    if (clock) return secondsWords(Number(clock[1] ?? 0) * 60 + Number(clock[2]));
    return null;
}

/** A count or a time the way it is said; anything else stays the coach's own words. */
function amountWords(text: string): string {
    const value = text.trim();
    const sided = PER_SIDE.exec(value);
    const inner = sided ? sayAmount(sided[1].trim()) : null;
    if (sided && inner) return `${inner} each ${sided[2].toLowerCase()}`;
    return sayAmount(value) ?? value;
}

function loadWords(load: string): string {
    const value = load.trim();
    if (!value || /^(-|—|n\/a)$/i.test(value)) return '';
    if (isBodyweightLoad(value)) return ', bodyweight';
    const pounds = parseWeightLb(value);
    if (pounds !== null) return ` at ${formatNumber(pounds)} lb`;
    return /^\d/.test(value) ? ` at ${value}` : `, ${value}`;
}

/** One set in words: "10 reps at 53 lb", "8 reps each side, red band", "30 seconds". */
export function plannedWords(detail: RoundDetail | undefined): string {
    if (!detail) return '';
    const reps = amountWords(detail.reps ?? '');
    const holdSeconds = parseDurationSeconds(detail.duration);
    const hold = holdSeconds !== null ? secondsWords(holdSeconds) : (detail.duration ?? '').trim();
    const work = reps && hold ? `${reps} with a ${hold} hold` : reps || hold;
    const load = loadWords(detail.load ?? '');
    return work ? `${work}${load}` : load.replace(/^(, | at )/, '');
}

/** RPE without the abbreviation: "Effort 7.5 out of 10". Words the coach wrote stay as written. */
export function effortWords(rpe: string | undefined): string {
    const value = (rpe ?? '').trim();
    if (!value) return '';
    return /^\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?$/.test(value) ? `Effort ${value} out of 10` : `Effort: ${value}`;
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

const names = (node: ProgramNode): Prescription[] => (isGroup(node) ? node.children.flatMap(names) : [node]);

function stepOf(prescription: Prescription, path: number[], above: Group[]): WorkoutStep {
    const repeating = above.filter((group) => group.rounds > 1);
    // The nearest repeat around this exercise alone is its sets; the nearest one it shares is its rounds.
    const own = repeating.length && countPrescriptions(repeating[repeating.length - 1]) === 1 ? repeating[repeating.length - 1] : null;
    const shared = [...repeating].reverse().find((group) => countPrescriptions(group) > 1) ?? null;
    const sided = [...above].reverse().find((group) => group.sideOrder) ?? null;
    const parent = above[above.length - 1];
    const repeatLabel = parent && countPrescriptions(parent) > 1 ? 'Round' : 'Set';

    const facts: string[] = [];
    const sets: WorkoutStep['sets'] = [];
    const rows = prescription.uniform ? [prescription.perRound[0]] : governedRoundDetails(prescription, parent?.rounds ?? 1);
    let headline: string;
    if (rows.length === 1) {
        const words = plannedWords(rows[0]);
        headline = own ? `${own.rounds} sets${words ? ` of ${words}` : ''}${shared ? ' each round' : ''}` : words;
        if (shared) facts.push(`${shared.rounds} rounds`);
        const effort = effortWords(rows[0]?.rpe);
        if (effort) facts.push(effort);
    } else {
        headline = `${plural(rows.length, repeatLabel.toLowerCase())}, each one different`;
        rows.forEach((detail, index) => {
            const effort = effortWords(detail?.rpe);
            sets.push({
                label: `${repeatLabel} ${index + 1}`,
                words: [plannedWords(detail), effort && lowerFirst(effort)].filter(Boolean).join(', ') || 'nothing set',
            });
        });
        if (shared && shared !== parent) facts.push(`${shared.rounds} rounds`);
    }
    // Rest belongs to the group that carries it: between this exercise's sets, between shared rounds, or once.
    for (const group of [...above].reverse()) {
        const rest = group.rest?.trim();
        if (rest) facts.push(group === own ? `Rest ${rest} between sets` : group.rounds > 1 ? `Rest ${rest} between rounds` : `Rest ${rest}`);
    }

    const mates = shared
        ? [...new Set(names(shared).filter((other) => other !== prescription).map((other) => other.name))]
        : [];
    const [first, second] = sided ? orderedSides(sided) : [];
    return {
        key: occurrenceKeyOf(prescription, path),
        prescription,
        section: path[0],
        sectionTitle: above[0]?.title ?? '',
        headline,
        sets,
        facts,
        together: mates.length ? `In rounds with ${listNames(mates)}` : null,
        sides: first && second ? `${first} side first, then ${second.toLowerCase()}` : null,
        groupNotes: above
            .filter((group) => group.notesHtml || group.notes?.trim())
            .map((group) => ({ title: group.title ?? '', html: group.notesHtml, text: group.notes })),
        repeatLabel,
    };
}

/** Every exercise of the day, once, in reading order. */
export function workoutSteps(day: Pick<ProgramDay, 'nodes'>): WorkoutStep[] {
    const steps: WorkoutStep[] = [];
    const walk = (node: ProgramNode, path: number[], above: Group[]): void => {
        if (!isGroup(node)) {
            steps.push(stepOf(node, path, above));
            return;
        }
        node.children.forEach((child, index) => walk(child, [...path, index], [...above, node]));
    };
    (day.nodes ?? []).forEach((node, index) => walk(node, [index], []));
    return steps;
}

/** The client's place in a day's step-through, kept on the device. */
export type WorkoutPlace = {
    date: string;
    /** The step's key, or `'finished'` past the last one. */
    at: string;
    /** The player was on screen, so a reload opens it again. */
    open: boolean;
};

export const FINISHED = 'finished';

export function parseWorkoutPlace(raw: string | null): WorkoutPlace | null {
    if (!raw) return null;
    try {
        const value = JSON.parse(raw) as Partial<WorkoutPlace> | null;
        return value && typeof value.date === 'string' && typeof value.at === 'string'
            ? { date: value.date, at: value.at, open: value.open === true }
            : null;
    } catch {
        return null;
    }
}

/**
 * Where a saved place lands on the day as it is now: the step's index,
 * `steps.length` for the finished screen, or null when the place is for
 * another day or an exercise the coach has since taken off this one.
 */
export function placeIndex(place: WorkoutPlace | null, date: string, steps: Array<Pick<WorkoutStep, 'key'>>): number | null {
    if (!place || place.date !== date || steps.length === 0) return null;
    if (place.at === FINISHED) return steps.length;
    const index = steps.findIndex((step) => step.key === place.at);
    return index < 0 ? null : index;
}
