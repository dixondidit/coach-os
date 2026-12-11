import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import {
    adjustRestTimer,
    formatRestTime,
    isRestTimerFinished,
    parseRestDuration,
    remainingSeconds,
    startRestTimer,
} from '../src/lib/restTimer';
import type { Group, Prescription, ProgramDay, RoundDetail } from '../src/lib/programGroups';
import { findAll, parseMarkup, textOf } from './support/rendered-markup';

// Client components import CSS modules, which Node cannot load unaided.
const { WorkoutSection, sectionsOf, RestTimerContext } = await import('../src/components/dashboard/WeeklyManager');
const { default: RestTimerBar } = await import('../src/components/dashboard/RestTimerBar');
const { DashboardRuntimeProvider } = await import('../src/lib/dashboardRuntime');

const detail = (reps: string): RoundDetail => ({ reps, load: '', rpe: '' });
const move = (name: string): Prescription => ({ kind: 'prescription', occurrenceId: `occ:${name}`, name, perRound: [detail('10')], uniform: true, notes: '' });
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

test('parseRestDuration parses seconds, minutes, m:ss, compound forms, and ranges at their lower bound', () => {
    // Seconds
    assert.equal(parseRestDuration('90s'), 90);
    assert.equal(parseRestDuration('90 s'), 90);
    assert.equal(parseRestDuration('45 sec'), 45);
    assert.equal(parseRestDuration('45 secs'), 45);
    assert.equal(parseRestDuration('45 second'), 45);
    assert.equal(parseRestDuration('45 seconds'), 45);
    assert.equal(parseRestDuration('60 sec.'), 60);
    assert.equal(parseRestDuration('  30S  '), 30);

    // Minutes
    assert.equal(parseRestDuration('2 min'), 120);
    assert.equal(parseRestDuration('2 mins'), 120);
    assert.equal(parseRestDuration('2 minutes'), 120);
    assert.equal(parseRestDuration('2m'), 120);
    assert.equal(parseRestDuration('1.5 min'), 90);
    assert.equal(parseRestDuration('1 min.'), 60);

    // m:ss and compound
    assert.equal(parseRestDuration('1:30'), 90);
    assert.equal(parseRestDuration('0:45'), 45);
    assert.equal(parseRestDuration(':45'), 45);
    assert.equal(parseRestDuration('2:00'), 120);
    assert.equal(parseRestDuration('1:30 min'), 90);
    assert.equal(parseRestDuration('1m 30s'), 90);
    assert.equal(parseRestDuration('1 min 30 sec'), 90);

    // Ranges start at lower bound
    assert.equal(parseRestDuration('60-90s'), 60);
    assert.equal(parseRestDuration('60–90s'), 60);
    assert.equal(parseRestDuration('60 - 90 sec'), 60);
    assert.equal(parseRestDuration('60s-90s'), 60);
    assert.equal(parseRestDuration('60 to 90 sec'), 60);
    assert.equal(parseRestDuration('1-2 min'), 60);
    assert.equal(parseRestDuration('1–2 minutes'), 60);
    assert.equal(parseRestDuration('1.5-2 min'), 90);
    assert.equal(parseRestDuration('90s-2 min'), 90);
    assert.equal(parseRestDuration('1:30-2:00'), 90);
});

test('parseRestDuration returns null for non-parseable prose, zero, negative, or invalid formats', () => {
    for (const invalid of [
        '',
        '   ',
        null,
        undefined,
        'as needed',
        'minimal',
        'full recovery',
        'until HR < 120',
        'take 2 breaths',
        '-',
        '0s',
        '0:00',
        '-30s',
        '1:75',
        '90',
        '1-2',
        '90-60s',
        '1:30-1:00',
        '99999s',
    ]) {
        assert.equal(parseRestDuration(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
    }
});

test('wall-clock countdown stays accurate across simulated screen lock / tab switch and nudges cleanly', () => {
    const t0 = 1_700_000_000_000;
    const timer = startRestTimer(90, t0, 'R1 → R2');
    assert.equal(timer.endsAt, t0 + 90_000);
    assert.equal(remainingSeconds(timer, t0), 90);
    assert.equal(formatRestTime(remainingSeconds(timer, t0)), '1:30');
    assert.equal(isRestTimerFinished(timer, t0), false);

    // Simulate screen lock for 76 seconds without intermediate ticks.
    const afterWake = t0 + 76_000;
    assert.equal(remainingSeconds(timer, afterWake), 14);
    assert.equal(formatRestTime(remainingSeconds(timer, afterWake)), '0:14');

    // +15s and -15s nudges relative to wall-clock now.
    const added = adjustRestTimer(timer, 15, afterWake);
    assert.equal(remainingSeconds(added, afterWake), 29);
    assert.equal(formatRestTime(remainingSeconds(added, afterWake)), '0:29');

    const subtracted = adjustRestTimer(timer, -15, afterWake);
    assert.equal(remainingSeconds(subtracted, afterWake), 0);
    assert.equal(isRestTimerFinished(subtracted, afterWake), true);

    // Nudging +15s after reaching 0:00 restarts cleanly from now.
    const pastEnd = t0 + 120_000;
    assert.equal(isRestTimerFinished(timer, pastEnd), true);
    assert.equal(remainingSeconds(timer, pastEnd), 0);
    const restarted = adjustRestTimer(timer, 15, pastEnd);
    assert.equal(remainingSeconds(restarted, pastEnd), 15);
    assert.equal(isRestTimerFinished(restarted, pastEnd), false);
});

test('parseable rest chips render as buttons in live mode, and plain text in readOnly preview or for prose', () => {
    const day: ProgramDay = {
        date: '2026-11-30',
        title: 'Rest session',
        nodes: [
            group(3, [move('Squat'), move('Row')], { title: 'Circuit', rest: '90s' }),
            group(1, [group(3, [move('Press'), move('Pull')], { rest: '60-90s' })], { title: 'Superset' }),
            group(3, [move('Deadlift')], { title: 'Heavy', rest: 'as needed' }),
        ],
    };
    const sections = sectionsOf(day);
    const noop = () => undefined;

    const renderSection = (sectionIndex: number, { readOnly = false, writtenOut = false } = {}) => parseMarkup(renderToStaticMarkup(
        createElement(DashboardRuntimeProvider, {
            value: { readOnly },
            children: createElement(RestTimerContext.Provider, {
                value: readOnly ? null : { start: noop, autoStart: false },
                children: createElement(WorkoutSection, {
                    section: sections[sectionIndex],
                    open: true,
                    done: new Set<number>(),
                    onOpen: noop,
                    onClose: noop,
                    onToggleRound: noop,
                    onRoundDone: noop,
                    writtenOut,
                }),
            }),
        }),
    ));

    // GroupPreamble parseable rest -> button in live, plain text in readOnly
    const circuitLive = renderSection(0);
    assert.equal(findAll(circuitLive, (el) => el.tag === 'button' && /Start rest timer: Rest 90s/.test(el.attrs['aria-label'] ?? '')).length, 1);
    const circuitPreview = renderSection(0, { readOnly: true });
    assert.equal(findAll(circuitPreview, (el) => el.tag === 'button' && /Start rest timer/.test(el.attrs['aria-label'] ?? '')).length, 0);
    assert.match(textOf(circuitPreview), /rest 90s/);

    // NestedGroup badge row parseable rest -> button in live, plain text in readOnly
    const supersetLive = renderSection(1);
    assert.equal(findAll(supersetLive, (el) => el.tag === 'button' && /Start rest timer: Rest 60-90s/.test(el.attrs['aria-label'] ?? '')).length, 1);
    const supersetPreview = renderSection(1, { readOnly: true });
    assert.equal(findAll(supersetPreview, (el) => el.tag === 'button' && /Start rest timer/.test(el.attrs['aria-label'] ?? '')).length, 0);
    assert.match(textOf(supersetPreview), /rest 60-90s/);

    // RoundsWrittenOut dividers -> buttons in live, plain text in readOnly
    const writtenLive = renderSection(1, { writtenOut: true });
    assert.equal(findAll(writtenLive, (el) => el.tag === 'button' && /Start rest timer: Rest 60-90s/.test(el.attrs['aria-label'] ?? '')).length, 2);
    const writtenPreview = renderSection(1, { writtenOut: true, readOnly: true });
    assert.equal(findAll(writtenPreview, (el) => el.tag === 'button' && /Start rest timer/.test(el.attrs['aria-label'] ?? '')).length, 0);
    assert.equal((textOf(writtenPreview).match(/Rest 60-90s/g) ?? []).length, 3); // 1 in intro + 2 dividers

    // Non-parseable prose ("as needed") -> never a button even in live mode
    const proseLive = renderSection(2);
    assert.equal(findAll(proseLive, (el) => el.tag === 'button' && /Start rest timer/.test(el.attrs['aria-label'] ?? '')).length, 0);
    assert.match(textOf(proseLive), /rest as needed/);
});

test('RestTimerBar renders countdown controls while running and quiet status when finished', () => {
    const noop = () => undefined;
    const running = parseMarkup(renderToStaticMarkup(createElement(RestTimerBar, {
        timer: startRestTimer(74, Date.now(), 'R1 → R2'),
        onAdjust: noop,
        onDismiss: noop,
    })));
    assert.match(textOf(running), /Rest · R1 → R2/);
    assert.match(textOf(running), /-15s/);
    assert.match(textOf(running), /\+15s/);
    assert.match(textOf(running), /Skip/);
    assert.doesNotMatch(textOf(running), /Rest over/);

    const done = parseMarkup(renderToStaticMarkup(createElement(RestTimerBar, {
        timer: { endsAt: Date.now() - 1000, context: 'R1 → R2' },
        onAdjust: noop,
        onDismiss: noop,
    })));
    const status = findAll(done, (el) => el.attrs.role === 'status');
    assert.equal(status.length, 1);
    assert.match(textOf(status[0]), /Rest over · R1 → R2/);
    assert.match(textOf(done), /Done/);
    assert.doesNotMatch(textOf(done), /-15s/);
});
