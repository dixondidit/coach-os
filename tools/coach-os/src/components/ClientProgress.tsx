import { useEffect, useLayoutEffect, useState } from 'react';
import { METRIC_UNITS, trendSeries, type ExerciseProgress, type GridWeek, type TrendMetric, type TrendSeries } from '../../../../src/lib/clientProgress';
import type { MarkSide } from '../../../../src/lib/completionMarks';
import { formatLoggedSet, formatNumber } from '../../../../src/lib/loggedSets';
import { formatDuration, formatMiles, formatPacePerMile, formatRunHeartRate, formatTotalMiles, type ClientRun } from '../../../../src/lib/clientRuns';
import { describeActivity, progressView, type ClientProgressPayload, type RecentRhythmPayload } from '../lib/clientProgress';
import { dayBucket, isAtCap, plotSeries, timeScale, valueY, type TimeScale } from '../../../../src/lib/progressChart';
import { describeAsOf, formatMonthDay, formatShortDate } from '../lib/todayDashboard';
import { RunFormDialog } from './ClientRunForm';

/**
 * Client Progress: the `Progress` mode of a client workspace (issue #464,
 * `?view=progress`). Two questions, one time axis: on which days the client
 * recorded work, and what they logged for one exercise. The week grid's
 * columns and the graphs' days share a horizontal scale, so a quiet week sits
 * above the gap it left.
 *
 * It only ever says what was recorded. A blank day is not a missed one, a
 * line stops at a day the exercise was done without numbers (an open ring
 * under the graph), and each graph has one unit and one axis. Everything is
 * read from the local mirror through `/api/client-progress`; nothing is
 * written.
 *
 * `RecentRhythmCard` is the same grid's last four weeks, for the Cockpit rail.
 * It asks for the finished grid (`view=rhythm`), not the sets behind it.
 */

/** One read of `/api/client-progress`, made again each time `active` turns true. Null while loading. */
function useProgressRead<Payload>(url: string, active: boolean, accept: (body: unknown) => body is Payload) {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    setError(null);
    fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then(async (response) => {
        const body: unknown = await response.json();
        if (!response.ok || !accept(body)) throw new Error((body as { error?: string } | null)?.error || 'Could not load progress.');
        setPayload(body);
      })
      .catch((reason) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not load progress.'); });
    return () => controller.abort();
  }, [url, active, attempt]);

  return { payload, error, retry: () => setAttempt((count) => count + 1) };
}

const isProgress = (body: unknown): body is ClientProgressPayload => typeof body === 'object' && body !== null && 'recorded' in body;
const isRhythm = (body: unknown): body is RecentRhythmPayload => typeof body === 'object' && body !== null && 'weeks' in body;

/** The Progress mode's answer for one client: twelve weeks of recorded sets. */
export function useClientProgress(email: string, active = true) {
  return useProgressRead(`/api/client-progress?email=${encodeURIComponent(email)}`, active, isProgress);
}

/** A ref to attach and that element's width in CSS pixels: 0 until it is measured, and while it is hidden. */
function useWidth() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return undefined;
    const measure = () => setWidth(Math.floor(element.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, width] as const;
}

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SIDES: Record<MarkSide, { label: string; short: string }> = { '': { label: 'Both sides', short: '' }, left: { label: 'Left', short: 'L' }, right: { label: 'Right', short: 'R' } };
const METRICS: Record<TrendMetric, { label: string; note: string }> = {
  weightLb: { label: 'Weight', note: 'lb, top set' },
  reps: { label: 'Reps', note: 'top set' },
  holdSeconds: { label: 'Hold', note: 'seconds, top set' },
  level: { label: 'Level', note: 'top set' },
  rpm: { label: 'RPM', note: 'top set' },
};
// The left gutter holds weekday letters and axis numbers; the right one holds a line's end label.
const GUTTER = { left: 34, right: 46 };
const CHIP_LIMIT = 6;

const dayWords = (day: GridWeek['days'][number]): string => {
  const date = formatShortDate(day.date);
  if (day.future) return `${date}: not yet`;
  if (day.sets === 0) return `${date}: nothing recorded`;
  return `${date}: ${day.sets} ${day.sets === 1 ? 'set' : 'sets'} recorded, ${day.loggedSets} with numbers`;
};

/** Seven weekday rows, one column per week, on the graphs' own horizontal scale. */
function WeekGrid({ weeks, width, scale, openDay }: { openDay: Props['openDay']; weeks: GridWeek[]; width: number; scale: TimeScale }) {
  const row = 15;
  const top = 18;
  const height = top + row * 7 + 18;
  const labelEvery = scale.weekWidth >= 58 ? 1 : 2;
  return (
    <svg className="progress-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={`Days with work recorded over ${weeks.length} weeks. The table of weeks below lists them.`}>
      {WEEKDAYS.map((letter, index) => <text key={index} className="progress-axis" x={GUTTER.left - 8} y={top + index * row + 11} textAnchor="end">{letter}</text>)}
      {weeks.map((week, column) => {
        const x = scale.edge(week.weekStart);
        return (
          <g key={week.weekStart}>
            {column % labelEvery === 0 && <text className="progress-tick" x={x + 1} y={11}>{formatMonthDay(week.weekStart)}</text>}
            {week.days.map((day, index) => (
              <g key={day.date} {...(day.sets && !day.future ? {
                role: 'button', tabIndex: 0, 'aria-label': `Open workout · ${dayWords(day)}`,
                onClick: () => openDay(day.date),
                onKeyDown: (event: React.KeyboardEvent) => {
                  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDay(day.date); }
                }
              } : {})}>
                <rect className="progress-cell" data-bucket={day.future ? 'future' : dayBucket(day.sets)} x={x + 1} y={top + index * row + 1} width={Math.max(scale.weekWidth - 2, 1)} height={row - 2} rx={3}><title>{dayWords(day)}</title></rect>
                {day.loggedSets > 0 && <circle className="progress-cell-logged" cx={x + scale.weekWidth - 7} cy={top + index * row + row / 2} r={1.8} />}
              </g>
            ))}
            {week.activeDays > 0 && <text className="progress-tick" x={x + scale.weekWidth / 2} y={top + row * 7 + 13} textAnchor="middle">{week.activeDays} d</text>}
          </g>
        );
      })}
    </svg>
  );
}

type GraphProps = { series: TrendSeries[]; width: number; scale: TimeScale; weeks: GridWeek[]; sessionDates: string[]; showDates: boolean };

/** One metric on one axis: a line per side, broken at gaps, with a ring under the graph for each gap. */
function TrendGraph({ series, width, scale, weeks, sessionDates, showDates }: GraphProps) {
  const metric = series[0]!.metric;
  const unit = METRIC_UNITS[metric];
  const { axis, series: plotted } = plotSeries(series);
  const top = 16;
  const plot = 96;
  const gapLane = top + plot + 10;
  const height = gapLane + (showDates ? 26 : 10);
  const y = (value: number) => valueY(axis, value, top, plot);
  // Left and right often log the same number; nudging each sideways keeps both dots in view.
  const nudge = (side: MarkSide) => (plotted.length > 1 ? (side === 'left' ? -3 : side === 'right' ? 3 : 0) : 0);
  const labelEvery = scale.weekWidth >= 58 ? 1 : 2;
  const ends = plotted.flatMap((one) => {
    const last = [...one.points].reverse().find((point) => point.value !== null && !point.pinned);
    return last ? [{ side: one.side, date: last.date, value: last.value! }] : [];
  });

  return (
    <svg className="progress-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${METRICS[metric].label} in ${unit} by day. The table of sets below lists every value.`}>
      {axis.ticks.map((tick) => (
        <g key={tick}>
          <line className="progress-gridline" x1={GUTTER.left} x2={width - GUTTER.right} y1={y(tick)} y2={y(tick)} />
          <text className="progress-axis" x={GUTTER.left - 8} y={y(tick) + 3.5} textAnchor="end">{formatNumber(tick)}</text>
        </g>
      ))}
      {sessionDates.map((date) => (
        <g key={date} className="progress-session">
          <line x1={scale.x(date)} x2={scale.x(date)} y1={top - 6} y2={top + plot} />
          <path d={`M${scale.x(date) - 3} ${top - 8}h6l-3 4z`} />
          <title>Live session {formatShortDate(date)}</title>
        </g>
      ))}
      {showDates && weeks.map((week, column) => column % labelEvery === 0 && <text key={week.weekStart} className="progress-tick" x={scale.edge(week.weekStart) + 1} y={height - 5}>{formatMonthDay(week.weekStart)}</text>)}
      {plotted.map((one) => (
        <g key={one.side} data-side={one.side || 'both'}>
          {one.runs.map((run) => <path key={run[0]!.date} className="progress-line" d={run.map((point, index) => `${index ? 'L' : 'M'}${scale.x(point.date) + nudge(one.side)} ${y(point.value!)}`).join('')} />)}
          {one.points.map((point) => {
            const x = scale.x(point.date) + nudge(one.side);
            const when = `${formatShortDate(point.date)}${one.side ? `, ${SIDES[one.side].label.toLowerCase()}` : ''}`;
            // The dots of that day's other sets, drawn whatever became of its top set. A value at the cap is never one of them; the table has it.
            const others = point.sets.filter((value) => value !== point.value && !isAtCap(metric, value) && value >= axis.low && value <= axis.high).map((value, index) => <circle key={index} className="progress-set" cx={x} cy={y(value)} r={2} />);
            if (point.value === null) {
              const what = METRICS[metric].label.toLowerCase();
              return <g key={point.date}>{others}<circle className="progress-gap" cx={x} cy={gapLane} r={3.5}><title>{when}: {point.sets.length ? `no ${what} on the top set; other sets ${point.sets.map(formatNumber).join(', ')} ${unit}` : `done, no ${what} logged`}</title></circle></g>;
            }
            if (point.pinned) {
              // Left and right pinned on one day (a whole-exercise slip) keep a marker each and share one number.
              const pair = one.side !== '' && plotted.some((other) => other.side !== '' && other.side !== one.side && other.points.some((twin) => twin.pinned && twin.date === point.date));
              return (
                <g key={point.date} className="progress-pinned">
                  {others}
                  <path d={`M${x - 5} ${top + 7}h10l-5 -8z`} />
                  {!(pair && one.side === 'right') && <text className="progress-end" x={pair ? x + 3 : x} y={top + 20} textAnchor="middle">{pair ? `L R ${formatNumber(point.value)}` : formatNumber(point.value)}</text>}
                  <title>{when}: {formatNumber(point.value)} {unit} logged, the most the log accepts. Not drawn to scale.</title>
                </g>
              );
            }
            return (
              <g key={point.date}>
                {others}
                <circle className="progress-point" cx={x} cy={y(point.value)} r={4}><title>{when}: {point.sets.map(formatNumber).join(', ')} {unit}</title></circle>
              </g>
            );
          })}
        </g>
      ))}
      {ends.map((end) => {
        // Two sides ending on the same day at the same number share one label.
        const twin = end.side !== '' && ends.find((other) => other.side !== '' && other.side !== end.side && other.date === end.date && other.value === end.value);
        if (twin && end.side === 'right') return null;
        const label = twin ? `L R ${formatNumber(end.value)}` : `${SIDES[end.side].short} ${formatNumber(end.value)}`.trim();
        // A both-sides line ending on a sided line's number sits a row above it.
        const lifted = end.side === '' && ends.some((other) => other.side !== '' && other.date === end.date && other.value === end.value);
        return <text key={end.side} className="progress-end" x={scale.x(end.date) + (twin ? 3 : nudge(end.side)) + 9} y={y(end.value) + 3.5 - (lifted ? 12 : 0)}>{label}</text>;
      })}
    </svg>
  );
}

/** Every logged set of the exercise, newest day first: the graphs' values as text. */
function SetTable({ exercise, openDay }: { openDay: Props['openDay']; exercise: ExerciseProgress }) {
  const dates = [...new Set(exercise.sessions.map((session) => session.date))].reverse();
  const sides = (['left', 'right', ''] as const).filter((side) => exercise.sessions.some((session) => session.side === side));
  const cell = (date: string, side: MarkSide) => {
    const session = exercise.sessions.find((one) => one.date === date && one.side === side);
    if (!session) return '';
    return session.sets.length ? session.sets.map(formatLoggedSet).join(', ') : <span className="progress-quiet">done, no numbers</span>;
  };
  return (
    <table className="progress-table">
      <thead><tr><th scope="col">Date</th>{sides.map((side) => <th key={side} scope="col">{side ? SIDES[side].label : 'Sets'}</th>)}</tr></thead>
      <tbody>{dates.map((date) => <tr key={date}><th scope="row"><button className="progress-link" onClick={() => openDay(date)}>{formatShortDate(date)} ↗</button></th>{sides.map((side) => <td key={side}>{cell(date, side)}</td>)}</tr>)}</tbody>
    </table>
  );
}

/** The week grid as rows of text, newest first: the sets recorded on each day, for anyone who cannot read the cells. */
function WeekTable({ weeks, openDay }: { openDay: Props['openDay']; weeks: GridWeek[] }) {
  return (
    <table className="progress-table">
      <thead><tr><th scope="col">Week of</th>{WEEKDAY_NAMES.map((name) => <th key={name} scope="col">{name}</th>)}<th scope="col">Days</th><th scope="col">With numbers</th></tr></thead>
      <tbody>{[...weeks].reverse().map((week) => (
        <tr key={week.weekStart}>
          <th scope="row">{formatMonthDay(week.weekStart)}</th>
          {week.days.map((day) => <td key={day.date} title={dayWords(day)}> {day.sets > 0 && <button className="progress-link" aria-label={dayWords(day)} onClick={() => openDay(day.date)}>{day.sets}</button>}</td>)}
          <td>{week.activeDays || ''}</td>
          <td>{week.days.reduce((sum, day) => sum + day.loggedSets, 0) || ''}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

function GridKey() {
  return (
    <ul className="progress-key" aria-label="Key">
      <li><i className="progress-swatch" data-bucket="0" />nothing recorded</li>
      <li><i className="progress-swatch" data-bucket="1" />1 to 11 sets</li>
      <li><i className="progress-swatch" data-bucket="2" />12 to 23</li>
      <li><i className="progress-swatch" data-bucket="3" />24 or more</li>
      <li><i className="progress-swatch" data-bucket="2" data-logged />numbers logged</li>
    </ul>
  );
}

type Props = { email: string; clientName: string; active: boolean; openDay: (date: string) => void };

export default function ClientProgress({ email, clientName, active, openDay }: Props) {
  const { payload, error, retry } = useClientProgress(email, active);
  const [weekCount, setWeekCount] = useState<8 | 12>(12);
  const [picked, setPicked] = useState<string | null>(null);
  const [runDialog, setRunDialog] = useState<{ open: boolean; run: ClientRun | null }>({ open: false, run: null });
  const [bodyRef, width] = useWidth();

  const view = payload ? progressView(payload, weekCount) : null;
  const exercise = view ? view.exercises.find((one) => one.key === picked) ?? view.exercises[0] : undefined;
  const scale = view && width > 0 ? timeScale(view.start, view.weeks.length, GUTTER.left, width - GUTTER.left - GUTTER.right) : null;
  const series = exercise ? trendSeries(exercise) : [];
  const metrics = [...new Set(series.map((one) => one.metric))];
  const rest = view ? view.exercises.slice(CHIP_LIMIT) : [];
  const hasGap = series.some((one) => one.points.some((point) => point.value === null));
  const hasOtherSets = series.some((one) => one.points.some((point) => point.sets.some((value) => value !== point.value)));

  return (
    <div className="client-progress">
      <header className="progress-head">
        <div>
          <h1>Progress</h1>
          <p className="progress-fresh">{clientName}{payload && <> · <span className="ledger-chip" data-tone="plain">local mirror</span> {describeAsOf(payload.asOf)}</>}</p>
        </div>
        <div className="progress-range" role="group" aria-label="Weeks shown">
          {([8, 12] as const).map((count) => <button key={count} type="button" aria-pressed={weekCount === count} onClick={() => setWeekCount(count)}>{count} wk</button>)}
        </div>
      </header>

      {error && <div role="alert" className="progress-card progress-section"><p>{error}</p><button type="button" className="progress-retry" onClick={retry}>Retry</button></div>}
      {!payload && !error && <p role="status" className="progress-card progress-section progress-quiet">Loading progress…</p>}

      {view && (
        <div className="progress-card">
          <section className="progress-section" aria-labelledby="progress-work-heading">
            <h2 id="progress-work-heading">Work recorded <small>{describeActivity(view)}</small></h2>
            <div ref={bodyRef}>{scale && <WeekGrid openDay={openDay} weeks={view.weeks} width={width} scale={scale} />}</div>
            <GridKey />
            <details className="progress-details"><summary>Sets recorded each day, as a table</summary><WeekTable openDay={openDay} weeks={view.weeks} /></details>
          </section>

          <section className="progress-section" aria-labelledby="progress-exercise-heading">
            <h2 id="progress-exercise-heading">Exercise <small>{view.exercises.length ? `${view.exercises.length} with logged numbers, latest first` : 'none with logged numbers yet'}</small></h2>
            {!exercise && <p className="progress-quiet">No weight, reps, hold, level or RPM logged in these weeks. Ticked work shows in the grid above; a graph needs numbers.</p>}
            {exercise && (
              <>
                <div className="progress-chips">
                  {view.exercises.slice(0, CHIP_LIMIT).map((one) => (
                    <button key={one.key} type="button" className="progress-chip" aria-pressed={one.key === exercise.key} onClick={() => setPicked(one.key)}>{one.name} <small>{one.loggedDays} d</small></button>
                  ))}
                  {rest.length > 0 && (
                    <select className="progress-chip" aria-label="More exercises" value={rest.some((one) => one.key === exercise.key) ? exercise.key : ''} onChange={(event) => { if (event.target.value) setPicked(event.target.value); }}>
                      <option value="">{rest.length} more</option>
                      {rest.map((one) => <option key={one.key} value={one.key}>{one.name} ({one.loggedDays} d)</option>)}
                    </select>
                  )}
                </div>
                {exercise.loggedDays === 1 && <div className="my-3 rounded border border-coach-border p-3">
                  <strong>{exercise.name} · First entry in this range</strong>
                  {exercise.sessions.filter(item => item.sets.length).map(item =>
                    <div key={item.date + item.side} className="flex flex-wrap justify-between gap-2">
                      <span>{item.side && SIDES[item.side].label + ' · '}{item.sets.map(formatLoggedSet).join(', ')}</span>
                      <button className="progress-link" onClick={() => openDay(item.date)}>{formatShortDate(item.date)} · Open workout ↗</button>
                    </div>)}
                </div>}
                {exercise.loggedDays > 1 && scale && metrics.map((metric, index) => (
                  <figure key={metric} className="progress-graph">
                    <figcaption>{METRICS[metric].label} <small>{METRICS[metric].note}</small></figcaption>
                    <TrendGraph series={series.filter((one) => one.metric === metric)} width={width} scale={scale} weeks={view.weeks} sessionDates={view.sessionDates} showDates={index === metrics.length - 1} />
                  </figure>
                ))}
                {exercise.loggedDays > 1 && <ul className="progress-key" aria-label="Key">
                  {exercise.sides.length > 1 && exercise.sides.map((side) => <li key={side}><i className="progress-dot" data-side={side || 'both'} />{SIDES[side].label}</li>)}
                  {hasOtherSets && <li><i className="progress-dot" data-kind="set" />other sets that day</li>}
                  {hasGap && <li><i className="progress-dot" data-kind="gap" />done, no numbers logged</li>}
                  {view.sessionDates.length > 0 && <li><i className="progress-dot" data-kind="session" />live session</li>}
                </ul>}
                <details className="progress-details" open={exercise.loggedDays > 1}><summary>Every set, as a table</summary><SetTable openDay={openDay} exercise={exercise} /></details>
              </>
            )}
          </section>

          <section className="progress-section" aria-labelledby="progress-runs-heading">
            <div className="progress-runs-head">
              <h2 id="progress-runs-heading">
                Runs{' '}
                <small>
                  {view.runs.length
                    ? `${view.runs.length} ${view.runs.length === 1 ? 'run' : 'runs'} · ${formatTotalMiles(view.runs)} in the last ${view.weeks.length} weeks`
                    : `none logged in the last ${view.weeks.length} weeks`}
                </small>
              </h2>
              <button type="button" className="ledger-button" data-small onClick={() => setRunDialog({ open: true, run: null })}>
                + Log run
              </button>
            </div>
            {view.runs.length > 0 && (
              <table className="progress-table">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Distance</th>
                    <th scope="col">Duration</th>
                    <th scope="col">Pace</th>
                    <th scope="col">HR / Cadence</th>
                    <th scope="col">Note</th>
                    <th scope="col"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {view.runs.map((run) => {
                    const pace = formatPacePerMile(run.distanceMeters, run.durationSeconds);
                    const hr = formatRunHeartRate(run.avgHr, run.maxHr);
                    const extras = [hr, run.avgCadence !== null ? `${run.avgCadence} spm` : null].filter(Boolean).join(' · ');
                    return (
                      <tr key={run.id}>
                        <th scope="row">
                          {formatShortDate(run.runDate)}
                          {run.title && <span className="progress-run-title"> · {run.title}</span>}
                        </th>
                        <td>{formatMiles(run.distanceMeters)}</td>
                        <td>{formatDuration(run.durationSeconds)}</td>
                        <td>{pace ?? '—'}</td>
                        <td>{extras || '—'}</td>
                        <td>
                          {run.clientNote || ''}
                          {run.sourceUrl && (
                            <>
                              {run.clientNote ? ' ' : ''}
                              <a className="run-link" href={run.sourceUrl} target="_blank" rel="noopener noreferrer">Garmin ↗</a>
                            </>
                          )}
                        </td>
                        <td>
                          <button type="button" className="progress-link" onClick={() => setRunDialog({ open: true, run })}>Edit</button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        </div>
      )}
      {runDialog.open && (
        <RunFormDialog
          email={email}
          run={runDialog.run}
          defaultDate={payload?.today ?? new Date().toISOString().slice(0, 10)}
          onClose={() => setRunDialog({ open: false, run: null })}
          onSaved={() => retry()}
          onDeleted={() => retry()}
        />
      )}
    </div>
  );
}

/**
 * Recent rhythm, in the Cockpit rail: the last four weeks of the same grid.
 * Renders nothing while loading or when the read fails; the Cockpit works
 * without it.
 */
export function RecentRhythmCard({ email, active, onOpenProgress }: { email: string; active: boolean; onOpenProgress: () => void }) {
  const { payload } = useProgressRead(`/api/client-progress?email=${encodeURIComponent(email)}&view=rhythm`, active, isRhythm);
  if (!payload) return null;
  const { weeks } = payload;
  return (
    <section className="cockpit-card" aria-label="Recent rhythm">
      <div className="cockpit-section">
        <h2>Recent rhythm <small><button type="button" className="progress-link" onClick={onOpenProgress}>Progress</button></small></h2>
        <table className="rhythm">
          <thead><tr><td />{WEEKDAYS.map((letter, index) => <th key={index} scope="col">{letter}</th>)}<td /></tr></thead>
          <tbody>{weeks.map((week) => (
            <tr key={week.weekStart}>
              <th scope="row">{formatMonthDay(week.weekStart)}</th>
              {week.days.map((day) => <td key={day.date}><i className="progress-swatch" data-bucket={day.future ? 'future' : dayBucket(day.sets)} data-logged={day.loggedSets > 0 || undefined} title={dayWords(day)} /><span className="sr-only">{dayWords(day)}</span></td>)}
              <td>{week.activeDays > 0 && `${week.activeDays} ${week.activeDays === 1 ? 'day' : 'days'}`}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}
