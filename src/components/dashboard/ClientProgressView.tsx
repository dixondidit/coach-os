import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Pencil } from 'lucide-react';
import type { ExerciseProgress, TrendMetric } from '../../lib/clientProgress';
import type { MarkSide } from '../../lib/completionMarks';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';
import { formatHold, formatNumber } from '../../lib/loggedSets';
import { formatDuration, formatMiles, formatPacePerMile, formatRunHeartRate, formatTotalMiles, type ClientRun } from '../../lib/clientRuns';
import { isAtCap, plotSeries, valueY } from '../../lib/progressChart';
import {
    exerciseBestLabel,
    formatDaySets,
    leadMetric,
    leadSeries,
    type ClientProgressSummary,
    type ExerciseIndexEntry,
    type Moment,
    type MomentExercise,
    type WeekBar,
} from '../../lib/clientProgressSummary';
import SignedOutNotice from './SignedOutNotice';

type ProgressViewTab = 'highlights' | 'exercises';
type ExerciseSort = 'recent' | 'alpha';

/**
 * The client's Progress tab (issue #466): compact weekly activity + totals,
 * then a segmented switch between Highlights (default) and Exercises (sortable
 * by Recent or A–Z, filterable when long). Tapping an exercise opens its trend
 * line (once it has three logged days) and a clean 2-column Day / Sets table.
 *
 * It only ever counts up. A quiet week is a short bar, a day without numbers
 * is a gap in a line, and nothing is set against the plan. Rendered by
 * `/dashboard/progress` and by Coach OS's Dashboard Preview from the same
 * server-built summary; opening one exercise fetches its days from
 * `/api/feedback/progress-exercise` (#524 L9). It writes nothing.
 */
export default function ClientProgressView({ summary }: { summary: ClientProgressSummary }) {
    const [openKey, setOpenKey] = useState<string | null>(null);
    // The button that opened the exercise, so focus returns to exactly it.
    const [opener, setOpener] = useState<string | null>(null);
    // Preserved across opening an exercise and coming back.
    const [view, setView] = useState<ProgressViewTab>('highlights');
    const [sort, setSort] = useState<ExerciseSort>('recent');
    const [query, setQuery] = useState('');
    const [allMoments, setAllMoments] = useState(false);
    const [allRuns, setAllRuns] = useState(false);
    const details = useExerciseDetails();
    const runs = summary.runs ?? [];
    useEffect(() => {
        const key = new URLSearchParams(window.location.search).get('exercise');
        if (key && summary.exercises.some(exercise => exercise.key === key)) {
            setView('exercises');
            setOpenKey(key);
            setOpener('list-' + key);
            void details.ensure(key);
        }
    }, []);
    const open = summary.exercises.find((exercise) => exercise.key === openKey);
    const show: OpenExercise = (key, from) => { setOpenKey(key); setOpener(from); window.scrollTo({ top: 0 }); void details.ensure(key); };
    useEffect(() => {
        if (openKey || !opener) return;
        document.querySelector<HTMLElement>(`[data-opener="${CSS.escape(opener)}"]`)?.focus();
    }, [openKey, opener]);

    if (open) {
        return (
            <TodayContext.Provider value={summary.today}>
                <ExerciseView entry={open} state={details.states[open.key]} onRetry={() => void details.ensure(open.key)} onBack={() => {
                    setOpenKey(null);
                    const url = new URL(window.location.href);
                    if (url.searchParams.has('exercise')) {
                        url.searchParams.delete('exercise');
                        window.history.replaceState(window.history.state, '', url);
                    }
                }} />
            </TodayContext.Provider>
        );
    }

    const hasExercises = summary.exercises.length > 0;
    return (
        <TodayContext.Provider value={summary.today}>
            <div className="mx-auto max-w-3xl px-4 py-5">
                <h1 className="text-xl font-extrabold tracking-tight text-dash-ink sm:text-2xl">Your progress</h1>
                {summary.since ? (
                    <>
                        <SummaryWeekCard
                            workouts={summary.workouts}
                            sets={summary.sets}
                            since={summary.since}
                            today={summary.today}
                            weeks={summary.weeks}
                        />

                        {hasExercises ? (
                            <>
                                <div role="group" aria-label="Progress view" className="mt-4 grid grid-cols-2 gap-1 rounded-[10px] bg-dash-line-soft p-1">
                                    <button
                                        type="button"
                                        aria-pressed={view === 'highlights'}
                                        onClick={() => setView('highlights')}
                                        className={`flex min-h-11 items-center justify-center rounded-[7px] text-sm ${view === 'highlights' ? 'bg-white font-bold text-dash-ink shadow-xs' : 'font-semibold text-dash-muted hover:text-dash-ink'}`}
                                    >
                                        Highlights
                                    </button>
                                    <button
                                        type="button"
                                        aria-pressed={view === 'exercises'}
                                        onClick={() => setView('exercises')}
                                        className={`flex min-h-11 items-center justify-center rounded-[7px] text-sm ${view === 'exercises' ? 'bg-white font-bold text-dash-ink shadow-xs' : 'font-semibold text-dash-muted hover:text-dash-ink'}`}
                                    >
                                        Exercises ({summary.exercises.length})
                                    </button>
                                </div>

                                {view === 'highlights' ? (
                                    <section aria-label="Highlights" className="mt-4">
                                        <Moments moments={summary.moments} onOpen={show} all={allMoments} onShowAll={() => setAllMoments(true)} />
                                    </section>
                                ) : (
                                    <ExerciseList
                                        exercises={summary.exercises}
                                        sort={sort}
                                        onSort={setSort}
                                        query={query}
                                        onQuery={setQuery}
                                        onOpen={show}
                                    />
                                )}
                            </>
                        ) : (
                            <>
                                <section aria-label="Highlights" className="mt-5">
                                    <h2 className="mb-2 text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">Highlights</h2>
                                    <Moments moments={summary.moments} onOpen={show} all={allMoments} onShowAll={() => setAllMoments(true)} />
                                </section>
                                <LogPrompt />
                            </>
                        )}
                        {runs.length > 0 && <RunsList runs={runs} all={allRuns} onShowAll={() => setAllRuns(true)} />}
                    </>
                ) : runs.length > 0 ? (
                    <RunsList runs={runs} all={allRuns} onShowAll={() => setAllRuns(true)} />
                ) : (
                    <ol className="mt-4 border-l-2 border-dash-line pl-4">
                        <li className="relative pb-2 pl-2">
                            <span aria-hidden="true" className="absolute -left-[23px] top-1 h-2.5 w-2.5 rounded-full border-2 border-dashed border-dash-ink bg-white" />
                            <p className="text-[11px] font-bold uppercase tracking-[0.06em] text-dash-muted">Next</p>
                            <p className="text-[14px] text-dash-ink">Your first workout goes here. Tick off a set and it starts.</p>
                        </li>
                    </ol>
                )}
            </div>
        </TodayContext.Provider>
    );
}

/** Where one exercise's days are: on their way, here, or failed (signed out when the Access session ended). */
type DetailState = { status: 'loading' } | { status: 'loaded'; exercise: ExerciseProgress } | { status: 'failed'; signedOut: boolean };

/**
 * Exercise days fetched by key, each once: `ensure(key)` fetches a key not
 * loaded or loading, and retries one that failed. Loaded days stay for the
 * life of the page, so going back and opening it again draws at once.
 */
function useExerciseDetails() {
    const { apiFetch, apiBase } = useDashboardRuntime();
    const [states, setStates] = useState<Record<string, DetailState>>({});
    const inFlight = useRef(new Set<string>());
    const loaded = useRef(new Set<string>());
    const ensure = async (key: string) => {
        if (inFlight.current.has(key) || loaded.current.has(key)) return;
        inFlight.current.add(key);
        setStates((current) => ({ ...current, [key]: { status: 'loading' } }));
        let next: DetailState;
        try {
            const params = new URLSearchParams({ exercise: key });
            // Local development reads the client from the page's `impersonate` query.
            const impersonate = apiBase ? null : new URL(window.location.href).searchParams.get('impersonate');
            if (impersonate) params.set('impersonate', impersonate);
            const response = await apiFetch(`/api/feedback/progress-exercise?${params}`);
            if (!response.ok) throw new Error(`Progress exercise answered ${response.status}`);
            const { exercise } = await response.json() as { exercise: ExerciseProgress };
            loaded.current.add(key);
            next = { status: 'loaded', exercise };
        } catch (failure) {
            next = { status: 'failed', signedOut: isSignedOut(failure) };
        } finally {
            inFlight.current.delete(key);
        }
        setStates((current) => ({ ...current, [key]: next }));
    };
    return { states, ensure };
}

/** Opens an exercise's view; `opener` names the button that did it (`data-opener`). */
type OpenExercise = (key: string, opener: string) => void;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const MONTH_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Nov 4", the same on the server and in the browser; "Nov 4, 2025" when it is not `today`'s year. */
const formatDay = (date: string, today: string) =>
    MONTH_DAY.format(new Date(`${date}T00:00:00Z`)) + (date.slice(0, 4) === today.slice(0, 4) ? '' : `, ${date.slice(0, 4)}`);
const TodayContext = createContext('');
const useMonthDay = () => {
    const today = useContext(TodayContext);
    return (date: string) => formatDay(date, today || date);
};

const ordinal = (count: number) => {
    const tens = count % 100;
    const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[count % 10] ?? 'th';
    return `${count}${suffix}`;
};

/** Compact totals + weekly bars in one card. An empty week is an empty column, never a mark. */
function SummaryWeekCard({ workouts, sets, since, today, weeks }: {
    workouts: number;
    sets: number;
    since: string;
    today: string;
    weeks: WeekBar[];
}) {
    const monthDay = useMonthDay();
    return (
        <figure className="mt-3 rounded-xl border border-dash-line bg-white px-3.5 pb-2.5 pt-3">
            <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-dash-line-soft pb-2">
                <p className="text-[13px] text-dash-muted">
                    <strong className="font-extrabold tabular-nums text-dash-ink">{workouts}</strong> {workouts === 1 ? 'day logged' : 'days logged'}
                    {' · '}
                    <strong className="font-extrabold tabular-nums text-dash-ink">{sets}</strong> {sets === 1 ? 'set' : 'sets'}
                </p>
                <p className="text-xs text-dash-faint">since {formatDay(since, today)}</p>
            </div>
            {weeks.length > 1 && <ol aria-label="Days logged each week" className="flex h-[92px] items-end gap-1.5 pt-1">
                {weeks.map((week, index) => {
                    const isCurrent = index === weeks.length - 1;
                    return (
                        <li key={week.weekStart} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
                            <span className="sr-only">Week of {monthDay(week.weekStart)}: {week.workouts ? plural(week.workouts, 'day') + ' logged' : 'nothing recorded'}</span>
                            {week.workouts > 0 && <span aria-hidden="true" className="text-[11px] font-bold tabular-nums">{week.workouts}</span>}
                            <span
                                aria-hidden="true"
                                className={`w-full max-w-7 rounded-t ${isCurrent ? 'bg-dash-accent' : 'bg-dash-ink'}`}
                                style={{ height: `${(Math.min(week.workouts, 7) / 7) * 52}px` }}
                            />
                            {/* Past six weeks every other date is labelled, newest included, so eight fit at phone width. */}
                            <span aria-hidden="true" className="whitespace-nowrap text-[10px] text-dash-faint">
                                {weeks.length <= 6 || (weeks.length - 1 - index) % 2 === 0 ? formatDay(week.weekStart, week.weekStart) : '\u00a0'}
                            </span>
                        </li>
                    );
                })}
            </ol>}
            {weeks.length > 1 && <figcaption className="sr-only">Days logged each week</figcaption>}
        </figure>
    );
}

const MOMENTS_SHOWN = 20;

function Moments({ moments, onOpen, all, onShowAll }: { moments: Moment[]; onOpen: OpenExercise; all: boolean; onShowAll: () => void }) {
    const monthDay = useMonthDay();
    const shown = all ? moments : moments.slice(0, MOMENTS_SHOWN);
    return (
        <>
            <ol className="ml-1.5 border-l-2 border-dash-line pl-4">
                {shown.map((moment, index) => (
                    <li key={`${moment.date}-${moment.kind}-${index}`} className="relative pb-3 pl-2 last:pb-1">
                        <span aria-hidden="true" className={`absolute -left-[23px] top-1 h-2.5 w-2.5 rounded-full border-2 ${moment.kind === 'best' ? 'border-dash-accent bg-dash-accent' : moment.kind === 'first-numbers' ? 'border-dash-ink bg-white' : 'border-dash-ink bg-dash-ink'}`} />
                        <p className="text-[11px] font-bold uppercase tracking-[0.06em] text-dash-muted">{monthDay(moment.date)}</p>
                        <p className="text-[14px] text-dash-ink"><MomentWords moment={moment} onOpen={onOpen} place={`moment-${index}`} /></p>
                    </li>
                ))}
            </ol>
            {moments.length > shown.length && (
                <button type="button" onClick={onShowAll} className="ml-6 min-h-11 text-[13px] font-semibold text-dash-accent">Show {moments.length - shown.length} earlier</button>
            )}
        </>
    );
}

function ExerciseName({ exercise, onOpen, opener }: { exercise: MomentExercise; onOpen: OpenExercise; opener: string }) {
    return <button type="button" data-opener={opener} onClick={() => onOpen(exercise.key, opener)} className="font-bold text-dash-ink underline decoration-dash-control underline-offset-2 hover:decoration-dash-accent">{exercise.name}</button>;
}

const metricValue = (metric: TrendMetric, value: number) =>
    metric === 'weightLb' ? `${formatNumber(value)} lb` : metric === 'reps' ? plural(value, 'rep') : metric === 'holdSeconds' ? formatHold(value) : metric === 'rpm' ? `${value} rpm` : `level ${value}`;

const sideWords = (sides: MarkSide[]) => (sides.length === 2 ? ' each side' : sides[0] === 'left' ? ' on the left' : sides[0] === 'right' ? ' on the right' : '');

function MomentWords({ moment, onOpen, place }: { moment: Moment; onOpen: OpenExercise; place: string }) {
    if (moment.kind === 'first-workout') return <>First day logged</>;
    if (moment.kind === 'workout-count') return <>{ordinal(moment.count)} day logged</>;
    if (moment.kind === 'first-numbers') {
        if (moment.exercises.length > 2) {
            return moment.firstEver
                ? <>First numbers logged · {moment.exercises.length} exercises</>
                : <>First numbers · {moment.exercises.length} exercises</>;
        }
        const names = moment.exercises.map((exercise, index) => (
            <span key={exercise.key}>{index > 0 && ' and '}<ExerciseName exercise={exercise} onOpen={onOpen} opener={`${place}-${index}`} /></span>
        ));
        return moment.firstEver ? <>First numbers: {names}</> : <>First numbers for {names}</>;
    }
    // Reps at the Log sheet's cap are a slipped stepper; the weight stands alone then.
    const reps = moment.metric === 'weightLb' && moment.set.reps !== null && !isAtCap('reps', moment.set.reps) ? ` × ${moment.set.reps}` : '';
    return (
        <>
            <ExerciseName exercise={moment.exercise} onOpen={onOpen} opener={place} /> {metricValue(moment.metric, moment.value)}{reps}{sideWords(moment.sides)}{' '}
            <span className="whitespace-nowrap rounded-full bg-dash-accent-tint px-2 py-px text-[12px] font-bold text-dash-accent">+{moment.metric === 'level' ? moment.gain : metricValue(moment.metric, moment.gain)}</span>
        </>
    );
}

function LogPrompt() {
    return (
        <div className="mt-5 rounded-xl bg-dash-accent-tint px-4 py-3 text-[13px] text-dash-ink">
            <p className="text-[14px] font-bold">Want to see your lifts add up?</p>
            <p className="mt-1 leading-relaxed">
                Next workout, tap{' '}
                <span aria-label="the log icon" className="mx-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full border-[1.5px] border-dash-control-edge bg-white align-[-4px] text-dash-ink">
                    <Pencil size={10} strokeWidth={2.25} aria-hidden="true" />
                </span>{' '}
                on an exercise to log weight and reps. After three days, its line starts here.
            </p>
        </div>
    );
}

/** Sort the exercise index either most-recently-logged first or alphabetically. */
export function sortExercises(exercises: readonly ExerciseIndexEntry[], sort: ExerciseSort): ExerciseIndexEntry[] {
    return [...exercises].sort((a, b) => {
        if (sort === 'recent') {
            const byDate = (b.lastLoggedDate ?? '').localeCompare(a.lastLoggedDate ?? '');
            if (byDate !== 0) return byDate;
        }
        return a.name.localeCompare(b.name, 'en');
    });
}

function ExerciseList({ exercises, sort, onSort, query, onQuery, onOpen }: {
    exercises: ExerciseIndexEntry[];
    sort: ExerciseSort;
    onSort: (sort: ExerciseSort) => void;
    query: string;
    onQuery: (query: string) => void;
    onOpen: OpenExercise;
}) {
    const monthDay = useMonthDay();
    const showFilter = exercises.length >= 10;
    const trimmed = query.trim().toLowerCase();
    const visible = useMemo(() => {
        const sorted = sortExercises(exercises, sort);
        return trimmed ? sorted.filter((exercise) => exercise.name.toLowerCase().includes(trimmed)) : sorted;
    }, [exercises, sort, trimmed]);

    return (
        <section aria-label="Exercises you've logged" className="mt-3.5">
            {(showFilter || exercises.length > 1) && (
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    {showFilter ? (
                        <input
                            type="search"
                            value={query}
                            onChange={(event) => onQuery(event.target.value)}
                            aria-label="Filter exercises"
                            placeholder="Filter exercises…"
                            className="h-11 min-w-0 flex-1 rounded-lg border border-dash-line bg-white px-3 text-sm text-dash-ink placeholder:text-dash-faint focus:border-dash-accent focus:outline-none"
                        />
                    ) : <span />}
                    <div role="group" aria-label="Sort exercises" className="inline-flex shrink-0 rounded-lg border border-dash-line bg-white p-0.5">
                        {([['recent', 'Recent'], ['alpha', 'A–Z']] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                aria-pressed={sort === value}
                                onClick={() => onSort(value)}
                                className={`min-h-11 rounded-md px-3 text-xs font-bold ${sort === value ? 'bg-dash-ink text-white' : 'text-dash-muted hover:text-dash-ink'}`}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {visible.length === 0 ? (
                <p className="rounded-xl border border-dashed border-dash-control px-4 py-8 text-center text-sm text-dash-muted">No matching exercises.</p>
            ) : (
                <ul className="divide-y divide-dash-line-soft rounded-xl border border-dash-line bg-white">
                    {visible.map((exercise) => (
                        <li key={exercise.key}>
                            <button
                                type="button"
                                data-opener={`list-${exercise.key}`}
                                onClick={() => onOpen(exercise.key, `list-${exercise.key}`)}
                                className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-dash-ground"
                            >
                                <span className="min-w-0">
                                    <span className="block truncate text-[14px] font-semibold text-dash-ink">{exercise.name}</span>
                                    <span className="block text-[11px] font-medium text-dash-muted">
                                        {plural(exercise.loggedDays, 'day')}
                                        {exercise.lastLoggedDate ? ` · ${monthDay(exercise.lastLoggedDate)}` : ''}
                                    </span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                    {exercise.bestLabel && <span className="whitespace-nowrap font-mono text-xs font-bold tabular-nums text-dash-ink">{exercise.bestLabel}</span>}
                                    <ChevronRight size={15} className="text-dash-faint" aria-hidden="true" />
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

const RUNS_SHOWN = 10;

function RunsList({ runs, all, onShowAll }: { runs: ClientRun[]; all: boolean; onShowAll: () => void }) {
    const monthDay = useMonthDay();
    const shown = all ? runs : runs.slice(0, RUNS_SHOWN);
    return (
        <section aria-labelledby="progress-runs" className="mt-6">
            <div className="mb-2 flex items-baseline justify-between gap-2">
                <h2 id="progress-runs" className="text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">Runs</h2>
                <p className="text-[12px] text-dash-muted">{plural(runs.length, 'run')} · {formatTotalMiles(runs)}</p>
            </div>
            <ul className="divide-y divide-dash-line-soft rounded-xl border border-dash-line bg-white">
                {shown.map((run) => {
                    const pace = formatPacePerMile(run.distanceMeters, run.durationSeconds);
                    const hr = formatRunHeartRate(run.avgHr, run.maxHr);
                    return (
                        <li key={run.id} className="px-4 py-3">
                            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                                <span className="text-[13px] font-semibold text-dash-ink">
                                    {monthDay(run.runDate)}{run.title ? ` · ${run.title}` : ''}
                                </span>
                                <span className="font-mono text-[13px] font-bold tabular-nums text-dash-ink">
                                    {formatMiles(run.distanceMeters)} · {formatDuration(run.durationSeconds)}{pace ? ` · ${pace}` : ''}
                                </span>
                            </div>
                            {(hr || run.avgCadence !== null || run.sourceUrl) && (
                                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] tabular-nums text-dash-muted">
                                    {[hr, run.avgCadence !== null ? `${run.avgCadence} spm` : null].filter(Boolean).join(' · ')}
                                    {run.sourceUrl && (
                                        <a href={run.sourceUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-dash-accent underline underline-offset-2 hover:text-dash-accent-deep">
                                            Garmin ↗
                                        </a>
                                    )}
                                </p>
                            )}
                            {run.clientNote && <p className="mt-1 text-[13px] text-dash-ink">{run.clientNote}</p>}
                        </li>
                    );
                })}
            </ul>
            {runs.length > shown.length && (
                <button type="button" onClick={onShowAll} className="mt-1 min-h-11 text-[13px] font-semibold text-dash-accent">
                    Show {runs.length - shown.length} earlier
                </button>
            )}
        </section>
    );
}

/** Points a line needs before it is drawn. */
export const LINE_AFTER = 3;

const SIDE_LABEL: Record<MarkSide, string> = { '': '', left: 'Left', right: 'Right' };

/** The exercise's own page: its name and logged days at once, its line and table once its days arrive. */
function ExerciseView({ entry, state, onRetry, onBack }: { entry: ExerciseIndexEntry; state: DetailState | undefined; onRetry: () => void; onBack: () => void }) {
    const heading = useRef<HTMLHeadingElement>(null);
    useEffect(() => heading.current?.focus(), []);
    return (
        <div className="mx-auto max-w-3xl px-4 py-5">
            <button type="button" onClick={onBack} className="-ml-1 min-h-11 px-1 text-[14px] font-semibold text-dash-accent"><span aria-hidden="true">‹ </span>Progress</button>
            <h1 ref={heading} tabIndex={-1} className="mt-1 text-xl font-extrabold tracking-tight text-dash-ink outline-none">{entry.name}</h1>
            {state?.status === 'loaded' ? <ExerciseDays exercise={state.exercise} /> : (
                <>
                    <p className="mt-1 text-[13px] text-dash-muted">{plural(entry.loggedDays, 'day')}{entry.bestLabel ? ` · best ${entry.bestLabel}` : ''}</p>
                    <div className="mt-4"><DaysLoading failed={state?.status === 'failed'} signedOut={state?.status === 'failed' && state.signedOut} onRetry={() => { heading.current?.focus(); onRetry(); }} /></div>
                </>
            )}
        </div>
    );
}

function DaysLoading({ failed, signedOut, onRetry }: { failed: boolean; signedOut: boolean; onRetry: () => void }) {
    if (failed && signedOut) return <SignedOutNotice message="Your sign-in has expired, so this exercise couldn't load." />;
    return failed ? (
        <div role="alert" className="rounded-xl border border-dashed border-dash-control px-6 py-12 text-center">
            <p className="text-sm text-dash-muted">This exercise couldn't load. Check your connection and try again.</p>
            <button type="button" onClick={onRetry} className="mt-3 min-h-11 rounded-full border-[1.5px] border-dash-control-edge bg-white px-4 text-xs font-bold text-dash-ink transition-colors hover:border-dash-ink">
                Try again
            </button>
        </div>
    ) : (
        <p role="status" className="rounded-xl border border-dashed border-dash-control px-6 py-12 text-center text-sm text-dash-muted">Loading this exercise…</p>
    );
}

/** What was logged for one exercise: its line once it has three days, and a clean 2-column Day / Sets table newest first. */
function ExerciseDays({ exercise }: { exercise: ExerciseProgress }) {
    const { dashboardUrl, dashboardBase } = useDashboardRuntime();
    function workoutLink(date: string) {
        const query = new URLSearchParams({ date, history: exercise.key });
        const impersonate = !dashboardBase && new URL(window.location.href).searchParams.get('impersonate');
        if (impersonate) query.set('impersonate', impersonate);
        return dashboardUrl(`/dashboard?${query}`);
    }
    const monthDay = useMonthDay();
    const logged = exercise.sessions.filter((session) => session.sets.length > 0).reverse();
    const lead = leadMetric(exercise);
    const plot = plotSeries(leadSeries(exercise));
    const best = exerciseBestLabel(exercise);
    const drawn = plot.series.some((one) => one.points.filter((point) => point.value !== null && !point.pinned).length >= LINE_AFTER);
    const sided = exercise.sides.some((side) => side !== '');
    const setsHeading = exercise.metrics.includes('weightLb')
        ? (exercise.metrics.includes('reps') ? 'Sets (lb × reps)' : 'Sets (lb)')
        : 'Sets';

    return (
        <>
            <p className="mt-1 text-[13px] text-dash-muted">
                {plural(exercise.loggedDays, 'day')}
                {best ? ` · best ${best}` : ''}
                {drawn || exercise.loggedDays >= LINE_AFTER ? '' : ` · Line starts at ${LINE_AFTER}`}
            </p>
            {drawn && lead && <TrendChart plot={plot} metric={lead} />}
            <table className="mt-4 w-full overflow-hidden rounded-xl border border-dash-line bg-white text-[13px]">
                <thead>
                    <tr className="text-left text-[11px] text-dash-muted">
                        <th scope="col" className="px-3.5 py-2.5 font-semibold">Day</th>
                        <th scope="col" className="px-3.5 py-2.5 font-semibold">{setsHeading}</th>
                    </tr>
                </thead>
                <tbody>
                    {logged.map((session) => (
                        <tr key={`${session.date}-${session.side}`} className="border-t border-dash-line-soft align-top">
                            <th scope="row" className="whitespace-nowrap px-3.5 py-2.5 text-left font-normal text-dash-muted">
                                {session.hasWorkout ? (
                                    <a href={workoutLink(session.date)} className="inline-flex min-h-11 items-center gap-1 font-semibold text-dash-accent underline underline-offset-4">
                                        {monthDay(session.date)}<span className="sr-only"> workout</span><ChevronRight size={14} aria-hidden="true" />
                                    </a>
                                ) : monthDay(session.date)}{sided && session.side ? ` · ${SIDE_LABEL[session.side]}` : ''}
                            </th>
                            <td className="px-3.5 py-2.5 font-mono font-bold tabular-nums text-dash-ink">{formatDaySets(session.sets)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </>
    );
}

const CHART = { width: 320, height: 140, left: 34, right: 48, top: 10, bottom: 22 };
const CHART_UNIT: Record<TrendMetric, string> = { weightLb: 'lb', reps: 'reps', holdSeconds: 'seconds', level: 'level', rpm: 'rpm' };

/** One metric, one axis; left and right are separate lines. A day done without the number is an open ring, never joined across. */
function TrendChart({ plot, metric }: { plot: ReturnType<typeof plotSeries>; metric: TrendMetric }) {
    const monthDay = useMonthDay();
    const dates = plot.series.flatMap((one) => one.points.map((point) => Date.parse(`${point.date}T00:00:00Z`)));
    const first = Math.min(...dates);
    const span = Math.max(...dates) - first || 1;
    const innerWidth = CHART.width - CHART.left - CHART.right;
    const innerHeight = CHART.height - CHART.top - CHART.bottom;
    const x = (date: string) => CHART.left + ((Date.parse(`${date}T00:00:00Z`) - first) / span) * innerWidth;
    const y = (value: number) => valueY(plot.axis, value, CHART.top, innerHeight);
    const firstDate = new Date(first).toISOString().slice(0, 10);
    const lastDate = new Date(first + span).toISOString().slice(0, 10);
    const gaps = plot.series.some((one) => one.points.some((point) => point.value === null));
    // End labels sit beside each line's last point, nudged apart when they would overlap and kept inside the plot.
    const labelY = plot.series.map((one) => {
        const last = [...one.points].reverse().find((point) => point.value !== null && !point.pinned);
        return last ? y(last.value!) + 3 : null;
    });
    const low = CHART.top + 8;
    const high = CHART.height - CHART.bottom;
    // A series with nothing to label takes no slot.
    const order = labelY.flatMap((at, index) => (at === null ? [] : [index])).sort((a, b) => labelY[a]! - labelY[b]!);
    // Top down at least 10 apart, then bottom up inside the plot, then never above its top.
    order.forEach((index, at) => { labelY[index] = Math.max(labelY[index]!, low, at ? labelY[order[at - 1]]! + 10 : low); });
    [...order].reverse().forEach((index, at, reversed) => { labelY[index] = Math.min(labelY[index]!, at ? labelY[reversed[at - 1]]! - 10 : high); });
    order.forEach((index) => { labelY[index] = Math.max(labelY[index]!, low); });
    return (
        <figure className="mt-4 rounded-xl border border-dash-line bg-white px-3 py-2">
            <svg viewBox={`0 0 ${CHART.width} ${CHART.height}`} className="block w-full" role="img" aria-label={`${CHART_UNIT[metric]} over time`}>
                {plot.axis.ticks.map((tick) => (
                    <g key={tick}>
                        <line x1={CHART.left} x2={CHART.width - CHART.right} y1={y(tick)} y2={y(tick)} className="stroke-dash-line-soft" />
                        <text x={CHART.left - 6} y={y(tick) + 3} textAnchor="end" className="fill-dash-faint text-[9px]">{formatNumber(tick)}</text>
                    </g>
                ))}
                <text x={CHART.left} y={CHART.height - 6} className="fill-dash-faint text-[9px]">{monthDay(firstDate)}</text>
                <text x={CHART.width - CHART.right} y={CHART.height - 6} textAnchor="end" className="fill-dash-faint text-[9px]">{monthDay(lastDate)}</text>
                {plot.series.map((one, index) => {
                    const stroke = index === 0 ? 'stroke-dash-ink' : 'stroke-dash-accent';
                    const fill = index === 0 ? 'fill-dash-ink' : 'fill-dash-accent';
                    const last = [...one.points].reverse().find((point) => point.value !== null && !point.pinned);
                    return (
                        <g key={one.side}>
                            {one.runs.map((run) => <polyline key={run[0].date} points={run.map((point) => `${x(point.date)},${y(point.value!)}`).join(' ')} className={`${stroke} fill-none`} strokeWidth={2} />)}
                            {one.points.map((point) => point.value === null
                                ? <circle key={point.date} cx={x(point.date)} cy={CHART.height - CHART.bottom + 2} r={3} className="fill-white stroke-dash-faint" strokeWidth={1.5} />
                                : point.pinned ? null : <circle key={point.date} cx={x(point.date)} cy={y(point.value)} r={2.6} className={fill} />)}
                            {last && <text x={x(last.date) + 6} y={labelY[index] ?? 0} className={`${fill} text-[10px] font-bold`}>{one.side ? `${one.side === 'left' ? 'L' : 'R'} ` : ''}{formatNumber(last.value!)}</text>}
                        </g>
                    );
                })}
            </svg>
            <figcaption className="text-[11px] text-dash-faint">{CHART_UNIT[metric]}, best set each day{gaps ? ' · ○ done that day, no number to chart' : ''}</figcaption>
        </figure>
    );
}
