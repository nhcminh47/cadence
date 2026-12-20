import assert from 'node:assert/strict';
import { buildEpicReports, firstObservedDeliveries, loadEpicReports, type EpicReportData, type EpicReportRun, type EpicTransition } from '../server/epicReport.ts';
import { addDays, dailyThroughput, monteCarloForecast } from '../src/shared/forecast.ts';
import type { Task } from '../src/shared/types.ts';

const today = '2026-12-20';
const now = new Date(today + 'T10:00:00.000Z');
const timed = (day: string) => day + 'T12:00:00.000Z';
const trackingStart = '2026-12-03T08:15:00.000Z';
const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id, key: `TEST-${id}`, projectId: 'test-project', title: 'A synthetic task', type: 'story',
  description: '', status: 'backlog', priority: 'medium', storyPoints: 2, labels: [],
  assigneeId: null, sprintId: null, repoBranch: '', prUrl: '', pipelineState: 'idle',
  createdAt: timed('2026-11-20'), updatedAt: now.toISOString(), completedAt: null, ...extra,
});
const epic = task('EPIC', { type: 'epic', storyPoints: 0, epicState: 'active' });
const taskA = task('A', { parentId: epic.id, storyPoints: 4 });
const taskB = task('B', { parentId: epic.id, storyPoints: 0 });
const taskC = task('C', { parentId: epic.id, storyPoints: 20, status: 'done' });
const former = task('LEGACY', { parentId: epic.id, storyPoints: 8, status: 'done', completedAt: timed('2026-12-04') });
const others = Array.from({ length: 10 }, (_, i) => task(`DONE-${i}`, { storyPoints: 50, status: 'done' }));
const t = (taskId: string, day: string, more: Partial<EpicTransition> = {}): EpicTransition =>
  ({ taskId, fromStatus: 'ready_to_merge', toStatus: 'ready_to_release', at: timed(day), storyPoints: 2, parentId: null, ...more });
const run = (id: string, data: Partial<EpicReportRun> = {}): EpicReportRun =>
  ({ id, projectId: 'test-project', finishedAt: timed('2026-12-09'), inputTokens: 50, cachedInputTokens: 30, outputTokens: 10, ...data });

const mixed = monteCarloForecast({ remainingPoints: 1, share: 1, daily: [1, 1, 1, 0], seed: 'horizon-mixed', today, maxDays: 1, runs: 1000 });
assert.deepEqual(mixed.days, { p50: 1, p85: null, p95: null });
assert.deepEqual(mixed.dates, { p50: '2026-12-21', p85: null, p95: null });
assert.equal(mixed.beyond, 266);
const empty = monteCarloForecast({ remainingPoints: 2, share: 1, daily: [], seed: 'empty', today, maxDays: 3, runs: 10 });
assert.deepEqual(empty.days, { p50: null, p85: null, p95: null });
assert.equal(empty.beyond, 10);
assert.deepEqual(monteCarloForecast({ remainingPoints: 1, share: 1, daily: [1, 1, 1, 0], seed: 'horizon-mixed', today, maxDays: 1, runs: 1000 }), mixed);

const data: EpicReportData = {
  projectId: 'test-project', projectCreatedAt: timed('2026-11-18'), historyObservedFrom: trackingStart,
  tasks: [epic, taskA, taskB, taskC, former, ...others],
  transitions: [
    t(taskC.id, '2026-12-05', { storyPoints: 3, parentId: epic.id }),
    t(taskC.id, '2026-12-10', { storyPoints: 20, parentId: 'another-epic' }),
    t(former.id, '2026-12-04', { fromStatus: null }),
    t(former.id, '2026-12-02', { storyPoints: 100 }),
    t(others[0].id, today, { at: today + 'T05:00:00.000Z', storyPoints: 1 }),
    ...others.map((s, i) => t(s.id, addDays('2026-12-04', i))),
  ],
  runLinks: [
    { taskId: taskC.id, run: run('actual', { phase: 'rework', costUsd: 0.3 }), share: 1, basis: 'exact' },
    { taskId: taskC.id, run: run('guess', { phase: 'review' }), share: 0.5, basis: 'estimate' },
    { taskId: taskA.id, run: run('foreign', { projectId: 'wrong-project' }), share: 1, basis: 'exact' },
  ],
  reviews: [{ taskId: taskA.id, verdict: 'fail', createdAt: timed('2026-12-08'), failureReasons: [{ reason: 'unit', label: 'Unit test' }] }],
  unlinkedRuns: [run('overhead', { botRole: 'po', costUsd: 0.5 }), run('actual')],
  reworkRoundsByTask: new Map([[taskA.id, 1]]),
};

const deliveries = firstObservedDeliveries(data.transitions, trackingStart);
assert.equal(deliveries.get(taskC.id)?.storyPoints, 3);
assert.equal(deliveries.has(former.id), false);
const throughput = dailyThroughput([...deliveries.values()], { today, days: 56, observedFrom: trackingStart });
assert.equal(throughput[0].day, '2026-12-04');
assert.equal(throughput.at(-1)?.day, '2026-12-19');
assert.equal(throughput.find((d) => d.day === '2026-12-05')?.points, 5);
assert.equal(throughput.length, 16);
assert.equal(throughput.filter((d) => d.points > 0).length, 10);

const { reports: [report], overhead } = buildEpicReports(data, { now, detail: true });
assert.equal(report.points.total, 32);
assert.equal(report.points.remaining, 4);
assert.equal(report.points.unestimated, 1);
assert.equal(report.spent.tokens, 30);
assert.equal(report.spent.usd, 0.3);
assert.equal(report.spent.estimated.tokens, 15);
assert.equal(report.costPerPoint.tokens, 10);
assert.equal(report.costPerPoint.usd, 0.1);
assert.equal(report.spent.fixTokenShare, 1);
assert.equal(report.forecast?.deliveryDays, 10);
assert.equal(report.forecast?.unestimatedStories, 1);
assert.equal(report.deliveries?.at(-1)?.delivered, 3);
assert.equal(report.stories?.find((s) => s.id === former.id)?.completedAt, null);
assert.equal(report.stories?.find((s) => s.id === taskA.id)?.reworkRounds, 1);
assert.equal(report.stories?.find((s) => s.id === taskC.id)?.reworkRounds, null);
assert.equal(report.failures[0]?.count, 1);
assert.equal(overhead.runs, 1);
assert.equal(overhead.byRole[0].role, 'po');

const untracked = buildEpicReports({ ...data, historyObservedFrom: null }, { now, detail: true }).reports[0];
assert.equal(untracked.forecast, null);
assert.equal(untracked.costPerPoint.tokens, null);
assert.deepEqual(untracked.deliveries, []);

assert.deepEqual(await loadEpicReports({ loadEpicReportData: async () => data }, data.projectId, { now, detail: true, epicId: epic.key }), { reports: [report], overhead });
await assert.rejects(loadEpicReports({ loadEpicReportData: async () => data }, 'foreign'), /another project/);
console.log('PASS seeded horizon, observed UTC deliveries, missing-history, exact/estimated spend, cost per observed point and async workspace isolation.');
