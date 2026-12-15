import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';

// Issue #371: when a save answers 5xx (a D1 error now does, instead of a 404),
// the client's Completion Marks and Logged Sets stay queued and are sent again.

const { useCompletionMarks } = await import('../src/components/dashboard/useCompletionMarks');
const { useLoggedSets } = await import('../src/components/dashboard/useLoggedSets');

const DATE = '2026-11-09';
const mark = { occurrence: 'occ-goblet', round: 1, side: '' as const };
const entry = { ...mark, weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'ex-goblet', exerciseName: 'Goblet Squat' };
// Lets the hook's awaited fetch settle; setImmediate is not faked below.
const settle = () => new Promise((resolve) => setImmediate(resolve));

const hooks = [
    {
        name: 'Completion Marks',
        endpoint: '/api/feedback/workout-checks',
        save: () => { const marks = useCompletionMarks({}, 'client@example.com'); marks.setMarks(DATE, [mark], true); },
    },
    {
        name: 'Logged Sets',
        endpoint: '/api/feedback/logged-sets',
        save: () => { const logged = useLoggedSets([], 'client@example.com'); logged.setValues(DATE, [entry]); },
    },
];

for (const hook of hooks) {
    for (const status of [500, 503]) {
        test(`${hook.name} survive a ${status} and are sent again later`, async (t) => {
            const storage = new Map<string, string>();
            const answers = [status, 200];
            const posts: string[] = [];
            const globals = globalThis as unknown as Record<string, unknown>;
            const saved = { localStorage: globals.localStorage, fetch: globals.fetch };
            globals.localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } };
            globals.fetch = async (url: string) => {
                posts.push(String(url));
                const answer = answers.shift() ?? 200;
                return new Response(answer === 200 ? '{"saved":1}' : '{"error":"could not be saved"}', { status: answer });
            };
            t.mock.timers.enable({ apis: ['setTimeout'] });
            try {
                let sent = false;
                function Probe() {
                    if (!sent) { sent = true; hook.save(); }
                    return null;
                }
                renderToStaticMarkup(createElement(Probe));
                await settle();
                assert.deepEqual(posts, [hook.endpoint], 'the first save went out');
                assert.equal(storage.size, 1, 'and stays queued after the server error');

                t.mock.timers.tick(2_000);
                await settle();
                assert.deepEqual(posts, [hook.endpoint, hook.endpoint], 'it is sent again after the retry delay');
                assert.equal(storage.size, 0, 'and leaves the queue once saved');
            } finally {
                globals.localStorage = saved.localStorage;
                globals.fetch = saved.fetch;
            }
        });
    }
}
