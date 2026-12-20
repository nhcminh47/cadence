import type { AgentRun, BotRole, Task, TaskStatus } from '../src/shared/types.ts';
import type { EpicReport, EpicSpend, ProjectOverhead } from '../src/shared/epic-report.ts';
import {
  dailyThroughput, monteCarloForecast, observedDeliverySeries, statusDurations, utcDay,
  type CostSample, type ObservedDelivery,
} from '../src/shared/forecast.ts';
import { BOT_ROLE_IDS, RUN_PHASE_IDS, isDelivered } from '../src/shared/workflow.ts';

export const HISTORY_DAYS = 56;
export const MIN_DELIVERY_DAYS = 10;
export const MIN_EPIC_SAMPLES = 5;

export type EpicReportTask = Pick<Task,
  'id' | 'projectId' | 'key' | 'title' | 'type' | 'status' | 'storyPoints' | 'parentId' | 'epicState' | 'createdAt'
>;

export type EpicReportRun = Pick<AgentRun,
  'id' | 'projectId' | 'botRole' | 'phase' | 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'costUsd' | 'startedAt' | 'finishedAt'
> & { estCostUsd?: number };

export type EpicRunLink = { taskId: string; run: EpicReportRun; share: number; basis: 'exact' | 'estimate' };
export type EpicTransition = { taskId: string; fromStatus: TaskStatus | null; toStatus: TaskStatus; at: string; storyPoints: number; parentId: string | null };
export type EpicReview = {
  taskId: string;
  createdAt: string;
  verdict: 'pass' | 'fail';
  failureReasons?: readonly { reason: string; label: string }[];
};

export interface EpicReportData {
  projectId: string;
  projectCreatedAt: string;
  /** Migration-established start of reliable transition recording, null if no such source exists. */
  historyObservedFrom: string | null;
  tasks: readonly EpicReportTask[];
  /** A project-filtered set of persisted rows. Estimated links do not count toward spend/limits. */
  runLinks: readonly EpicRunLink[];
  /** Real, persisted events only; never rebuild events from the current task status. */
  transitions: readonly EpicTransition[];
  reviews: readonly EpicReview[];
  /** Truly unlinked runs, determined by storage. Do not pass only the runs missing from a page. */
  unlinkedRuns: readonly EpicReportRun[];
  limits?: { epicTokens?: number | null; epicUsd?: number | null } | null;
  reworkRoundsByTask?: ReadonlyMap<string, number>;
}

/** Implementations can batch/paginate PostgREST queries, while assembly stays pure and testable. */
export interface EpicReportSource {
  loadEpicReportData(projectId: string): Promise<EpicReportData>;
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const bucket = out.get(id);
    if (bucket) bucket.push(item);
    else out.set(id, [item]);
  }
  return out;
}

const validAt = (at: string) => Number.isFinite(Date.parse(at));
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;
const isUsageRecorded = (run: EpicReportRun) => Number.isFinite(run.inputTokens) || Number.isFinite(run.outputTokens);
const tokensFor = (r: EpicReportRun) => {
  const input = Math.max(0, r.inputTokens ?? 0);
  return input - Math.min(input, Math.max(0, r.cachedInputTokens ?? 0)) + Math.max(0, r.outputTokens ?? 0);
};

function spendOf(links: readonly EpicRunLink[]): EpicSpend {
  const runs = new Set<string>();
  const unpriced = new Set<string>();
  let tokens = 0;
  let usd = 0;
  for (const { run, share } of links) {
    runs.add(run.id);
    tokens += tokensFor(run) * share;
    const price = run.costUsd ?? run.estCostUsd;
    if (price == null || !Number.isFinite(price) || price < 0) unpriced.add(run.id);
    else usd += price * share;
  }
  return { runs: runs.size, tokens: round(tokens, 0), usd: round(usd, 6), unpricedRuns: unpriced.size };
}

/** A created-already-delivered item or a repeat delivery is not another observed completion. */
type EpicDelivery = ObservedDelivery & { parentId: string | null };

export function firstObservedDeliveries(transitions: readonly EpicTransition[], since: string): Map<string, EpicDelivery> {
  const startingAt = Date.parse(since);
  const byTask = new Map<string, EpicDelivery>();
  if (!Number.isFinite(startingAt)) return byTask;
  for (const t of transitions) {
    const at = Date.parse(t.at);
    if (!Number.isFinite(at) || at < startingAt || !t.fromStatus || isDelivered(t.fromStatus) || !isDelivered(t.toStatus)) continue;
    const current = byTask.get(t.taskId);
    if (!current || at < Date.parse(current.at)) byTask.set(t.taskId, { taskId: t.taskId, at: t.at, storyPoints: t.storyPoints, parentId: t.parentId });
  }
  return byTask;
}

function costSamples(tasks: readonly EpicReportTask[], links: Map<string, EpicRunLink[]>, deliveries: Map<string, EpicDelivery>): CostSample[] {
  return tasks.flatMap((task) => {
    const observed = deliveries.get(task.id);
    const runs = links.get(task.id)?.filter((link) => link.basis === 'exact') ?? [];
    // A ticket with missing token usage is not a zero-cost training sample.
    if (!observed || observed.storyPoints <= 0 || !isDelivered(task.status) || !runs.length || !runs.every((l) => isUsageRecorded(l.run))) return [];
    const spend = spendOf(runs);
    return [{ points: observed.storyPoints, tokens: spend.tokens, ...(spend.unpricedRuns === 0 ? { usd: spend.usd } : {}) }];
  });
}

const meanPerPoint = (samples: readonly CostSample[], field: 'tokens' | 'usd') => {
  const included = samples.filter((sample) => sample[field] !== undefined);
  const points = included.reduce((sum, sample) => sum + sample.points, 0);
  return points ? included.reduce((sum, sample) => sum + sample[field]!, 0) / points : null;
};

/** Shared once per workspace list or epic detail; data access stays on the store side. */
export function buildEpicReports(data: EpicReportData, options: { epicId?: string; detail?: boolean; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const today = utcDay(now);
  const epicTasks = data.tasks.filter((t) => t.projectId === data.projectId);
  const allStories = epicTasks.filter((t) => t.type !== 'epic').sort((a, b) => a.id.localeCompare(b.id));
  const storyIds = new Set(allStories.map((t) => t.id));
  const throughNow = (value: string) => validAt(value) && Date.parse(value) <= now.getTime();
  const links = data.runLinks.filter((l) => l.run.projectId === data.projectId && storyIds.has(l.taskId) && Number.isFinite(l.share) && l.share > 0 && l.share <= 1);
  const byTask = groupBy(links, (l) => l.taskId);
  const transitions = data.transitions.filter((t) => storyIds.has(t.taskId) && throughNow(t.at));
  const reviews = groupBy(data.reviews.filter((review) => storyIds.has(review.taskId) && throughNow(review.createdAt)), (review) => review.taskId);
  const observedFrom = data.historyObservedFrom && validAt(data.historyObservedFrom) && validAt(data.projectCreatedAt)
    ? new Date(Math.max(Date.parse(data.historyObservedFrom), Date.parse(data.projectCreatedAt))).toISOString()
    : null;
  const deliveries = observedFrom ? firstObservedDeliveries(transitions, observedFrom) : new Map<string, EpicDelivery>();
  const observed = [...deliveries.values()];
  const history = observedFrom ? dailyThroughput(observed, { today, days: HISTORY_DAYS, observedFrom }) : [];
  const deliveryDays = history.filter((day) => day.points > 0).length;
  const projectOpen = allStories.filter((t) => !isDelivered(t.status)).reduce((sum, t) => sum + t.storyPoints, 0);
  const projectSamples = costSamples(allStories, byTask, deliveries);
  const storiesByEpic = groupBy(allStories, (story) => story.parentId ?? '');

  const reports: EpicReport[] = epicTasks.filter((t) => t.type === 'epic' && (!options.epicId || options.epicId === t.id || options.epicId === t.key)).map((epic) => {
    const stories = (storiesByEpic.get(epic.id) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const ids = new Set(stories.map((s) => s.id));
    const open = stories.filter((s) => !isDelivered(s.status));
    const points = {
      total: stories.reduce((sum, t) => sum + t.storyPoints, 0),
      delivered: stories.filter((t) => isDelivered(t.status)).reduce((sum, t) => sum + t.storyPoints, 0),
      inProgress: open.filter((t) => t.status !== 'backlog').reduce((sum, t) => sum + t.storyPoints, 0),
      remaining: open.reduce((sum, t) => sum + t.storyPoints, 0),
      unestimated: open.filter((s) => s.storyPoints <= 0).length,
      stories: stories.length,
      deliveredStories: stories.length - open.length,
    };
    const epicLinks = stories.flatMap((t) => byTask.get(t.id) ?? []);
    const exact = epicLinks.filter((l) => l.basis === 'exact');
    const total = spendOf(exact);
    const reviewed = stories.filter((t) => (reviews.get(t.id)?.length ?? 0) > 0).length;
    const failuresByTask = new Map<string, number>();
    const failuresByReason = new Map<string, { reason: string; label: string; count: number }>();
    for (const story of stories) {
      for (const review of reviews.get(story.id) ?? []) {
        if (review.verdict !== 'fail') continue;
        const at = Date.parse(review.createdAt);
        failuresByTask.set(story.id, Math.min(failuresByTask.get(story.id) ?? Infinity, at));
        for (const { reason, label } of review.failureReasons ?? []) {
          const tally = failuresByReason.get(reason);
          if (tally) tally.count++;
          else failuresByReason.set(reason, { reason, label, count: 1 });
        }
      }
    }
    const fixTokens = spendOf(exact.filter((l) => l.run.phase === 'rework' || (l.run.phase === 'review' &&
      Date.parse(l.run.startedAt ?? l.run.finishedAt) > (failuresByTask.get(l.taskId) ?? Infinity)))).tokens;
    const spent = {
      ...total, estimated: spendOf(epicLinks.filter((l) => l.basis === 'estimate')),
      byPhase: [...RUN_PHASE_IDS, 'unknown' as const].map((phase) =>
        ({ phase, ...spendOf(exact.filter((l) => (l.run.phase ?? 'unknown') === phase)) })).filter((phase) => phase.runs > 0),
      fixTokenShare: total.tokens > 0 ? round(fixTokens / total.tokens, 3) : null,
    };

    const own = costSamples(stories.filter((s) => deliveries.get(s.id)?.parentId === epic.id), byTask, deliveries);
    const fallback = own.length < MIN_EPIC_SAMPLES && projectSamples.length > own.length;
    const used = fallback ? projectSamples : own;
    const perToken = meanPerPoint(used, 'tokens');
    const perUsd = meanPerPoint(used, 'usd');
    const costPerPoint = {
      source: fallback ? 'project' as const : own.length ? 'epic' as const : null,
      stories: used.length, tokens: perToken !== null ? round(perToken, 0) : null, usd: perUsd !== null ? round(perUsd, 4) : null,
    };

    const forecastReason = !stories.length ? 'no stories yet' : !open.length ? 'nothing left to deliver'
      : !points.remaining ? 'open stories have no estimates' : !observedFrom ? 'delivery recording has not started'
      : deliveryDays < MIN_DELIVERY_DAYS ? 'not enough observed delivery history' : undefined;
    const share = points.remaining ? points.remaining / Math.max(projectOpen, points.remaining) : 0;
    const forecast = forecastReason ? null : {
      ...monteCarloForecast({ remainingPoints: points.remaining, share, daily: history.map((d) => d.points),
        costSamples: used, seed: `${epic.id}:${today}`, today }),
      share: round(share, 3), historyDays: history.length, deliveryDays, unestimatedStories: points.unestimated,
    };
    const report: EpicReport = {
      epic: { id: epic.id, key: epic.key, title: epic.title, epicState: epic.epicState },
      points, spent, costPerPoint, forecast, forecastReason, historyObservedFrom: observedFrom,
      reworkedStories: { count: failuresByTask.size, reviewed, share: reviewed ? round(failuresByTask.size / reviewed, 3) : null },
      failures: [...failuresByReason.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
      limits: data.limits?.epicTokens || data.limits?.epicUsd ? { epicTokens: data.limits.epicTokens ?? null, epicUsd: data.limits.epicUsd ?? null } : null,
      flow: observedFrom ? statusDurations(transitions.filter((t) => ids.has(t.taskId) && Date.parse(t.at) >= Date.parse(observedFrom))) : [],
    };
    if (options.detail) {
      report.stories = stories.map((s) => ({
        id: s.id, key: s.key, title: s.title, status: s.status, storyPoints: s.storyPoints,
        ...spendOf((byTask.get(s.id) ?? []).filter((l) => l.basis === 'exact')),
        reworkRounds: data.reworkRoundsByTask?.get(s.id) ?? null,
        completedAt: deliveries.get(s.id)?.at ?? null,
      }));
      report.deliveries = observedFrom ? observedDeliverySeries(observed.filter((d) => d.parentId === epic.id), { today, observedFrom }) : [];
    }
    return report;
  });

  const linked = new Set(data.runLinks.map((l) => l.run.id));
  const unmatched = [...new Map(data.unlinkedRuns.filter((run) => run.projectId === data.projectId && !linked.has(run.id)).map((run) => [run.id, run])).values()]
    .map((run): EpicRunLink => ({ run, taskId: '', share: 1, basis: 'exact' }));
  const roleIds: (BotRole | 'dev')[] = [...BOT_ROLE_IDS, 'dev'];
  const overhead: ProjectOverhead = {
    ...spendOf(unmatched), byRole: roleIds.map((role) =>
      ({ role, ...spendOf(unmatched.filter(({ run }) => (run.botRole ?? 'dev') === role)) })).filter((r) => r.runs > 0),
  };
  return { reports, overhead };
}

export async function loadEpicReports(source: EpicReportSource, projectId: string, options: Parameters<typeof buildEpicReports>[1] = {}) {
  const data = await source.loadEpicReportData(projectId);
  if (data.projectId !== projectId) throw new Error('Epic report reader returned data for another project');
  return buildEpicReports(data, options);
}
