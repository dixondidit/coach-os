/**
 * Geometry for the Progress graphs (#464): where a date sits across the page,
 * which round numbers an axis shows, where a line must break, and which
 * values are too far off to draw to scale. Pure; Coach OS's `ClientProgress.tsx`
 * and the client's `ClientProgressView.tsx` (#466) draw what these return and
 * decide nothing themselves.
 */
import type { TrendMetric, TrendPoint, TrendSeries } from './clientProgress';
import { LIMITS } from './loggedSets';

const DAY_MS = 86_400_000;
const dayNumber = (date: string): number => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

/** How full a day's cell is drawn: 0 nothing recorded, then 1 to 11 sets, 12 to 23, 24 or more. */
export const dayBucket = (sets: number): 0 | 1 | 2 | 3 => (sets <= 0 ? 0 : sets < 12 ? 1 : sets < 24 ? 2 : 3);

export type TimeScale = {
    /** Width of one week. */
    weekWidth: number;
    /** The middle of a day: where its point is drawn. */
    x: (date: string) => number;
    /** The left edge of a day: where its week's column starts when it is a Monday. */
    edge: (date: string) => number;
};

/**
 * One horizontal scale for the week grid and every graph under it, so a week's
 * column sits directly above its days. `start` is the first Monday; the scale
 * spans `weeks` whole weeks from `left` across `width`.
 */
export function timeScale(start: string, weeks: number, left: number, width: number): TimeScale {
    const perDay = width / (weeks * 7);
    const offset = (date: string) => dayNumber(date) - dayNumber(start);
    return { weekWidth: perDay * 7, x: (date) => left + (offset(date) + 0.5) * perDay, edge: (date) => left + offset(date) * perDay };
}

export type Axis = { low: number; high: number; ticks: number[] };

const STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];

/** Round bounds and ticks that hold every value, in at most `maxSteps` steps. A single value gets a step either side. */
export function niceAxis(values: number[], maxSteps = 4): Axis {
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = Math.max(max - min, 1);
    const step = STEPS.find((candidate) => span / candidate <= maxSteps) ?? Math.ceil(span / maxSteps);
    let low = Math.floor(min / step) * step;
    let high = Math.ceil(max / step) * step;
    if (low === high) { low = Math.max(0, low - step); high += step; }
    const ticks: number[] = [];
    for (let tick = low; tick <= high + 1e-9; tick += step) ticks.push(tick);
    return { low, high, ticks };
}

/**
 * A value at the most the Log sheet accepts (2000 lb, 1000 reps, an hour, level
 * 100) is almost always a slipped stepper. Drawn to scale it flattens every
 * real value beside it, so the graph pins it to the top edge with its number
 * written out (coach decision, 2026-11-24).
 */
export const isAtCap = (metric: TrendMetric, value: number): boolean => value >= LIMITS[metric];

export type PlottedPoint = TrendPoint & {
    /** Drawn at the top edge with its number, off the line and off the axis. */
    pinned: boolean;
};

export type PlottedSeries = Omit<TrendSeries, 'points'> & {
    points: PlottedPoint[];
    /** Runs of neighbouring points to join with a line. A gap or a pinned value ends a run. */
    runs: PlottedPoint[][];
};

export type Plot = { axis: Axis; series: PlottedSeries[] };

/**
 * One graph: the series of one metric on one axis. A value at the cap is
 * always pinned and never sets the axis; when nothing else was logged the
 * axis has no ticks and only the pinned numbers show.
 */
export function plotSeries(series: TrendSeries[], maxSteps = 4): Plot {
    const real = series.flatMap((one) => one.points.flatMap((point) => point.sets.filter((value) => !isAtCap(one.metric, value))));
    const plotted = series.map((one): PlottedSeries => {
        const points = one.points.map((point) => ({ ...point, pinned: point.value !== null && isAtCap(one.metric, point.value) }));
        const runs: PlottedPoint[][] = [];
        let run: PlottedPoint[] = [];
        for (const point of points) {
            if (point.value === null || point.pinned) {
                if (run.length) runs.push(run);
                run = [];
            } else {
                run.push(point);
            }
        }
        if (run.length) runs.push(run);
        return { ...one, points, runs };
    });
    return { axis: real.length ? niceAxis(real, maxSteps) : { low: 0, high: 1, ticks: [] }, series: plotted };
}

/** Where a value sits between the top and bottom of a plot `height` tall, starting at `top`. */
export const valueY = (axis: Axis, value: number, top: number, height: number): number =>
    top + height - ((value - axis.low) / (axis.high - axis.low)) * height;
