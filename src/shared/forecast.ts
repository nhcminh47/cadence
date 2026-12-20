/**
 * Epic forecasts (docs/cost-limits.md#epic-cost-and-forecast). Pure, seeded functions, used by the
 * server (GET /api/v1/epics/:key/report) and the board: the same seed gives the same forecast.
 */
import type { TaskStatus } from './types.ts';
import { TASK_STATUS_IDS } from './workflow.ts';

const DAY_MS = 86_400_000;

/** A seeded random number generator in [0, 1) (mulberry32 over a string hash). */
export function seededRandom(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The nearest-rank percentile (0–100) of values sorted ascending; undefined when there are none. */
export function percentile(sorted: readonly number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The UTC calendar day (YYYY-MM-DD) of a time. */
export const utcDay = (at: string | number | Date) => new Date(at).toISOString().slice(0, 10);

export const addDays = (day: string, n: number) => utcDay(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);

/** A real, observed delivery transition and its point estimate at that transition. */
export interface ObservedDelivery {
  taskId: string;
  at: string;
  storyPoints: number;
}

/**
 * Throughput over whole UTC days after recording began. Do not turn unknown history (before the
 * tracking migration, or before project creation) into quiet zero-delivery days. Today is omitted.
 */
export function dailyThroughput(
  deliveries: readonly ObservedDelivery[],
  options: { today: string; days: number; observedFrom: string }
): { day: string; points: number }[] {
  const observed = new Date(options.observedFrom).toISOString();
  const day = utcDay(observed);
  const firstWholeDay = observed.endsWith('T00:00:00.000Z') ? day : addDays(day, 1);
  const first = [addDays(options.today, -options.days), firstWholeDay].sort().at(-1)!;
  const output = new Map<string, number>();
  for (let day = first; day < options.today; day = addDays(day, 1)) output.set(day, 0);
  for (const delivery of deliveries) {
    const day = utcDay(delivery.at);
    if (output.has(day)) output.set(day, output.get(day)! + Math.max(delivery.storyPoints, 0));
  }
  return [...output].map(([day, points]) => ({ day, points }));
}

/** A delivered ticket as a sample of what a point costs. */
export interface CostSample {
  points: number;
  /** Uncached input plus output tokens. */
  tokens: number;
  /** Reported or estimated cost; absent when one of its runs had neither. */
  usd?: number;
}

export interface ForecastInput {
  /** Open story points of the epic. */
  remainingPoints: number;
  /** The epic's part of the project's open points (0–1]: how much of each day's throughput it gets. */
  share: number;
  /** Points the project delivered on each day of its history window. */
  daily: readonly number[];
  costSamples?: readonly CostSample[];
  seed: string;
  /** Today (UTC, YYYY-MM-DD): simulated days start tomorrow, so a forecast of n days ends on today + n. */
  today: string;
  runs?: number;
  /** The forecast horizon: a run still short after this many days stops there, unfinished. */
  maxDays?: number;
}

export interface Percentiles<T> {
  p50: T;
  p85: T;
  p95: T;
}

export interface Forecast {
  runs: number;
  /**
   * Days from today until the epic's open points are delivered, and the dates. A percentile no run reaches
   * within the horizon is null: an unfinished run has no completion day, so the horizon is never one.
   */
  days: Percentiles<number | null>;
  dates: Percentiles<string | null>;
  /** Runs that did not finish within the horizon. */
  beyond: number;
  horizonDays: number;
  /** What the open points will still cost, bootstrapped from the cost per point of delivered tickets. */
  remainingCost: { samples: number; tokens: Omit<Percentiles<number>, 'p95'>; usd: Omit<Percentiles<number>, 'p95'> | null } | null;
}

export const FORECAST_RUNS = 10_000;
export const FORECAST_MAX_DAYS = 3650;

/**
 * Monte Carlo on throughput: each run draws past days at random, each giving the epic its share of
 * that day's points, until the open points are covered. Cost draws delivered tickets at random until
 * their points cover the open points, each at its own cost per point.
 */
export function monteCarloForecast(input: ForecastInput): Forecast {
  const runs = input.runs ?? FORECAST_RUNS;
  const maxDays = input.maxDays ?? FORECAST_MAX_DAYS;
  const random = seededRandom(input.seed);
  // Empty/invalid samples cannot deliver work. Treat them as zero throughput, never NaN.
  const positive = input.daily.map((points) => (Number.isFinite(points) && points > 0 ? points : 0));
  const daily = positive.length ? positive : [0];
  const days: number[] = new Array(runs);
  let beyond = 0;
  const maxPointsPerDay = Math.max(...daily) * input.share;
  const impossibleWithinHorizon = !Number.isFinite(maxPointsPerDay) || maxPointsPerDay <= 0
    || maxPointsPerDay * maxDays < input.remainingPoints - 1e-9;
  for (let r = 0; r < runs; r++) {
    if (impossibleWithinHorizon && input.remainingPoints > 1e-9) {
      beyond++;
      days[r] = Infinity;
      continue;
    }
    let left = input.remainingPoints;
    let d = 0;
    while (left > 1e-9 && d < maxDays) {
      left -= daily[Math.floor(random() * daily.length)] * input.share;
      d++;
    }
    // Unfinished: it ranks after every finished run and has no completion day.
    if (left > 1e-9) {
      beyond++;
      days[r] = Infinity;
    } else days[r] = d;
  }
  days.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
  const pick = (p: number) => {
    const v = percentile(days, p);
    return v === undefined || !Number.isFinite(v) ? null : v;
  };
  const dayPct = { p50: pick(50), p85: pick(85), p95: pick(95) };
  const dateOf = (n: number | null) => (n === null ? null : addDays(input.today, n));

  let remainingCost: Forecast['remainingCost'] = null;
  const samples = (input.costSamples ?? []).filter((s) => Number.isFinite(s.points) && s.points > 0 && Number.isFinite(s.tokens) && s.tokens >= 0);
  if (samples.length > 0 && input.remainingPoints > 0) {
    const priced = samples.filter((s) => s.usd !== undefined && Number.isFinite(s.usd) && s.usd >= 0);
    const draw = (pool: readonly CostSample[], value: (s: CostSample) => number) => {
      const totals: number[] = new Array(runs);
      for (let r = 0; r < runs; r++) {
        let left = input.remainingPoints;
        let total = 0;
        while (left > 1e-9) {
          const s = pool[Math.floor(random() * pool.length)];
          const take = Math.min(s.points, left);
          total += (value(s) / s.points) * take;
          left -= take;
        }
        totals[r] = total;
      }
      totals.sort((a, b) => a - b);
      return { p50: percentile(totals, 50) ?? 0, p85: percentile(totals, 85) ?? 0 };
    };
    const tokens = draw(samples, (s) => s.tokens);
    const usd = priced.length > 0 ? draw(priced, (s) => s.usd!) : null;
    remainingCost = {
      samples: samples.length,
      tokens: { p50: Math.round(tokens.p50), p85: Math.round(tokens.p85) },
      usd: usd ? { p50: Math.round(usd.p50 * 100) / 100, p85: Math.round(usd.p85 * 100) / 100 } : null,
    };
  }

  return {
    runs,
    days: dayPct,
    dates: { p50: dateOf(dayPct.p50), p85: dateOf(dayPct.p85), p95: dateOf(dayPct.p95) },
    beyond,
    horizonDays: maxDays,
    remainingCost,
  };
}

/**
 * The median time tickets stayed in each status, from their status history: a stay ends at the next
 * transition, so the status a ticket is in now is not counted. Statuses in workflow order.
 */
export function statusDurations(
  transitions: readonly { taskId: string; toStatus: string; at: string }[]
): { status: TaskStatus; medianMs: number; stays: number }[] {
  const byTask = new Map<string, { toStatus: string; at: string }[]>();
  for (const t of transitions) (byTask.get(t.taskId) ?? byTask.set(t.taskId, []).get(t.taskId)!).push(t);
  const stays = new Map<string, number[]>();
  for (const list of byTask.values()) {
    list.sort((a, b) => a.at.localeCompare(b.at));
    for (let i = 0; i + 1 < list.length; i++) {
      const ms = Date.parse(list[i + 1].at) - Date.parse(list[i].at);
      if (ms >= 0) (stays.get(list[i].toStatus) ?? stays.set(list[i].toStatus, []).get(list[i].toStatus)!).push(ms);
    }
  }
  return TASK_STATUS_IDS.filter((s) => stays.has(s)).map((status) => ({
    status,
    medianMs: Math.round(median(stays.get(status)!)!),
    stays: stays.get(status)!.length,
  }));
}

/**
 * Cumulative observed delivery points only. Scope is not reconstructed from modern estimates:
 * creation gaps and later edits are not a recorded scope history.
 */
export function observedDeliverySeries(
  deliveries: readonly ObservedDelivery[],
  options: { today: string; observedFrom: string; maxDays?: number }
): { day: string; delivered: number }[] {
  if (!deliveries.length) return [];
  const first = [utcDay(options.observedFrom), addDays(options.today, -((options.maxDays ?? 180) - 1))].sort().at(-1)!;
  const byDay = new Map<string, number>();
  let delivered = 0;
  for (const event of deliveries) {
    if (Date.parse(event.at) < Date.parse(options.observedFrom)) continue;
    const eventDay = utcDay(event.at);
    if (eventDay < first) delivered += event.storyPoints;
    else byDay.set(eventDay, (byDay.get(eventDay) ?? 0) + event.storyPoints);
  }
  const out = [];
  for (let day = first; day <= options.today; day = addDays(day, 1)) {
    delivered += byDay.get(day) ?? 0;
    out.push({ day, delivered });
  }
  return out;
}
