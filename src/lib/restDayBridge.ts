import { sectionSlots, type CompletionMark } from './completionMarks';
import { countPrescriptions, prescriptionLeaves, type ProgramDay } from './programGroups';
import { getReadableDate, parseDateKey } from '../utils/date';

const MS_PER_DAY = 86_400_000;
const CATCH_UP_WINDOW_DAYS = 6;

function toUtcDayNumber(dateKey: string): number | null {
    const parsed = parseDateKey(dateKey);
    if (!parsed) return null;
    return Math.round(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()) / MS_PER_DAY);
}

function getWeekdayName(dateKey: string): string {
    const parsed = parseDateKey(dateKey);
    if (!parsed) return '';
    return new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(parsed);
}

/** First-match lookup per valid YYYY-MM-DD date key, matching WeeklyManager's `planByDate`. */
function uniqueValidDays(plan: readonly ProgramDay[]): Array<{ day: ProgramDay; dayNumber: number }> {
    const seen = new Set<string>();
    const result: Array<{ day: ProgramDay; dayNumber: number }> = [];
    for (const day of plan) {
        if (!day || typeof day.date !== 'string' || seen.has(day.date)) continue;
        const dayNumber = toUtcDayNumber(day.date);
        if (dayNumber === null) continue;
        seen.add(day.date);
        result.push({ day, dayNumber });
    }
    return result;
}

export type NextScheduledWorkout = {
    date: string;
    title: string;
    sectionCount: number;
    exerciseNames: string[];
    exerciseCount: number;
    /** Calendar days after `afterDate` (>= 1). */
    daysAway: number;
    /** Full English weekday name, e.g. `"Tuesday"`. */
    weekday: string;
    /** Readable date string, e.g. `"Tuesday, Dec 1"`. */
    readableDate: string;
    /** Relative day label (e.g. `"Tomorrow"`, `"In 3 days"`, `"Today"`), or `readableDate` when further away. */
    relativeLabel: string;
};

/**
 * Earliest scheduled session strictly after `afterDate` (`date > afterDate`).
 * Relative day labels are computed against `referenceDate` (defaulting to `afterDate`),
 * so browsing a past or future rest day can pass today's date key to avoid
 * labelling a day next week as `"Tomorrow"`.
 */
export function nextScheduledWorkout(
    plan: readonly ProgramDay[],
    afterDate: string,
    referenceDate: string = afterDate,
): NextScheduledWorkout | null {
    const afterDay = toUtcDayNumber(afterDate);
    if (afterDay === null) return null;
    const referenceDay = toUtcDayNumber(referenceDate) ?? afterDay;

    let earliest: { day: ProgramDay; dayNumber: number } | null = null;
    for (const entry of uniqueValidDays(plan)) {
        if (entry.dayNumber <= afterDay) continue;
        if (!earliest || entry.dayNumber < earliest.dayNumber) {
            earliest = entry;
        }
    }
    if (!earliest) return null;

    const { day, dayNumber } = earliest;
    const nodes = day.nodes ?? [];
    const daysAway = dayNumber - afterDay;
    const diffFromReference = dayNumber - referenceDay;
    const readableDate = getReadableDate(day.date);
    const relativeLabel = diffFromReference === 0
        ? 'Today'
        : diffFromReference === 1
            ? 'Tomorrow'
            : diffFromReference >= 2 && diffFromReference <= 6
                ? `In ${diffFromReference} days`
                : readableDate;

    return {
        date: day.date,
        title: day.title,
        sectionCount: nodes.length,
        exerciseNames: prescriptionLeaves(day).slice(0, 2).map(({ prescription }) => prescription.name),
        exerciseCount: nodes.reduce((total, node) => total + countPrescriptions(node), 0),
        daysAway,
        weekday: getWeekdayName(day.date),
        readableDate,
        relativeLabel,
    };
}

export type RecentUnfinishedWorkout = {
    date: string;
    title: string;
    sectionsDone: number;
    sectionsTotal: number;
    exerciseCount: number;
    /** Calendar days before `beforeDate` (1..6). */
    daysAgo: number;
    /** Whether at least one slot on this day has been ticked. */
    started: boolean;
    nextExercise: string;
    /** Full English weekday name, e.g. `"Monday"`. */
    weekday: string;
    /** Readable date string, e.g. `"Monday, Nov 30"`. */
    readableDate: string;
    /** Short day label for `"Unfinished from <dayLabel>"` (e.g. `"yesterday"`, `"Monday"`, or readable date if older). */
    dayLabel: string;
};

/**
 * Most recent session within the preceding 6 days (`beforeDate - 6d <= date < beforeDate`)
 * that has at least one unticked Completion Mark slot.
 */
export function recentUnfinishedWorkout(
    plan: readonly ProgramDay[],
    beforeDate: string,
    isChecked: (date: string, mark: CompletionMark) => boolean,
    referenceDate: string = beforeDate,
): RecentUnfinishedWorkout | null {
    const beforeDay = toUtcDayNumber(beforeDate);
    if (beforeDay === null) return null;
    const referenceDay = toUtcDayNumber(referenceDate) ?? beforeDay;

    const candidates = uniqueValidDays(plan)
        .filter(({ dayNumber }) => {
            const diff = beforeDay - dayNumber;
            return diff >= 1 && diff <= CATCH_UP_WINDOW_DAYS;
        })
        .sort((a, b) => b.dayNumber - a.dayNumber);

    for (const { day, dayNumber } of candidates) {
        const nodes = day.nodes ?? [];
        const slotsBySection = nodes.map((node, index) => sectionSlots(node, index));
        const trackableSections = slotsBySection.filter((slots) => slots.length > 0);
        const totalSlots = trackableSections.reduce((sum, slots) => sum + slots.length, 0);
        if (totalSlots === 0) continue;

        let tickedSlots = 0;
        let nextExercise = '';
        let sectionsDone = 0;
        for (const slots of trackableSections) {
            let sectionTicked = 0;
            for (const slot of slots) {
                if (isChecked(day.date, slot)) sectionTicked += 1;
                else if (!nextExercise) {
                    const round = slot.rounds > 1 ? `Round ${slot.round} of ${slot.rounds} · ` : '';
                    nextExercise = `${round}${slot.name}${slot.side ? ' (' + slot.side + ')' : ''}`;
                }
            }
            tickedSlots += sectionTicked;
            if (sectionTicked === slots.length) sectionsDone += 1;
        }
        if (tickedSlots >= totalSlots) continue;

        const weekday = getWeekdayName(day.date);
        const readableDate = getReadableDate(day.date);
        const diffFromReference = referenceDay - dayNumber;
        const dayLabel = diffFromReference === 1
            ? 'yesterday'
            : diffFromReference >= 2 && diffFromReference <= 6
                ? weekday
                : readableDate;

        return {
            date: day.date,
            title: day.title,
            sectionsDone,
            sectionsTotal: trackableSections.length,
            exerciseCount: nodes.reduce((total, node) => total + countPrescriptions(node), 0),
            daysAgo: beforeDay - dayNumber,
            started: tickedSlots > 0,
            nextExercise,
            weekday,
            readableDate,
            dayLabel,
        };
    }

    return null;
}
