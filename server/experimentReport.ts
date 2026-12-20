import { z } from 'zod';
import type { TaskStatus } from '../src/shared/types.ts';
import { AGENT_CLIS } from '../src/shared/usage.ts';
import { MEASURES, type Arm, type Cohort, type Comparison, type ExperimentResults } from '../src/shared/experiments.ts';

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

const arm = z.strictObject({
  agentCli: z.enum(AGENT_CLIS).optional(),
  model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/, 'Invalid model name').optional(),
  promptAddendum: z.string().refine((s) => !s.includes('\0') && Buffer.byteLength(s) <= 4096,
    'Use up to 4096 UTF-8 bytes with no NUL characters').optional(),
});
export const experimentDraft = z.object({
  name: z.string().trim().min(1).max(120),
  phase: z.enum(['implement', 'rework']),
  arms: z.strictObject({ A: arm, B: arm }),
});

type Measure = keyof typeof MEASURES;
interface Ticket {
  arm: Arm;
  samples: Record<Measure, number[]>;
  run: string[];
  finding: string[];
}

const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);

// The unit of randomisation is the ticket. Draw whole tickets with replacement, keeping
// repeated runs together. The mean for a run metric is still weighted by number of runs.
function compare(tickets: Ticket[], sample: (t: Ticket) => number[], seed: string): Comparison {
  function group(arm: Arm) {
    const groups = tickets.filter((t) => t.arm === arm).map(sample).filter((v) => v.length);
    const values = groups.flat();
    const n = values.length;
    const stats = { n, tickets: groups.length, mean: n ? sum(values) / n : null, median: median(values) ?? null };
    const totals = groups.map(sum);
    function draw(random: () => number) {
      let total = 0, count = 0;
      for (let i = 0; i < groups.length; i++) {
        const index = Math.floor(random() * groups.length);
        total += totals[index];
        count += groups[index].length;
      }
      return total / count;
    }
    return { stats, draw };
  }
  const a = group('A'), b = group('B');
  const A = a.stats, B = b.stats;
  if (Math.min(A.tickets, B.tickets) < 10) return { A, B, difference: null, ci95: null };
  const random = seededRandom(seed);
  const deltas = Array.from({ length: 2000 }, () => b.draw(random) - a.draw(random)).sort((x, y) => x - y);
  return { A, B, difference: B.mean! - A.mean!, ci95: [percentile(deltas, 2.5)!, percentile(deltas, 97.5)!] };
}

function cohort(rows: Ticket[], seed: string): Cohort {
  const A = rows.filter((r) => r.arm === 'A').length;
  const B = rows.length - A;
  const metrics = {} as Cohort['metrics'];
  for (const key of Object.keys(MEASURES) as Measure[]) metrics[key] = compare(rows, (r) => r.samples[key], seed + key);
  const reasons: Cohort['reasons'] = [];
  for (const source of ['finding', 'run'] as const) {
    for (const reason of new Set(rows.flatMap((t) => t[source]))) {
      const counts = { A: 0, B: 0 };
      const share = compare(rows, (t) => {
        const hits = t[source].map((s) => Number(s === reason));
        counts[t.arm] += sum(hits);
        return hits;
      }, seed + source + reason);
      reasons.push({ source, reason, counts, share });
    }
  }
  return { tickets: { A, B }, warning: Math.min(A, B) < 10 ? 'too few samples' : null, metrics, reasons };
}

export interface ExperimentAssignment {
  taskId: string;
  arm: Arm;
  enrolledAt: string;
  specRevision?: number;
}

export interface ExperimentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  estCostUsd?: number;
}

export interface ExperimentAttempt extends ExperimentUsage {
  runId: string;
  /** Omit when collection cannot prove whether an override was applied. */
  fallback?: boolean;
  startedAt?: string;
  finishedAt: string;
  outcome: 'succeeded' | 'failed';
  failureReason?: string;
}

export interface ExperimentUsageLink extends ExperimentUsage {
  runId: string;
  basis: 'exact' | 'estimate';
  share: number;
  startedAt?: string;
  finishedAt: string;
  /** Only a succeeded Dev run can separate failures into separate rework rounds. */
  succeededDev?: boolean;
}

export interface ExperimentReview {
  id: string;
  kind: 'audit' | 'qc';
  verdict: 'pass' | 'fail';
  commitSha?: string;
  specRevision?: number;
  createdAt: string;
  findings?: readonly { reason?: string }[];
}

export interface ExperimentTicketData {
  assignment: ExperimentAssignment;
  status?: TaskStatus;
  specRevision?: number;
  /** Attempts whose persisted claim is linked to this experiment, not time-matched runs. */
  attempts: readonly ExperimentAttempt[];
  /** Authoritative exact links and optional estimates; estimates never enter a metric. */
  links: readonly ExperimentUsageLink[];
  /** True only if the source can account for all follow-up work since enrollment. */
  deliveryCoverageComplete: boolean;
  reviews: readonly ExperimentReview[];
  transitions: readonly { toStatus: TaskStatus; at: string }[];
}

const time = (at: string) => Date.parse(at);
const measured = (r: ExperimentUsage) =>
  (Number.isFinite(r.inputTokens) && r.inputTokens! >= 0) ||
  (Number.isFinite(r.outputTokens) && r.outputTokens! >= 0);
const tokens = (r: ExperimentUsage) => {
  const input = r.inputTokens ?? 0;
  return input - Math.min(input, r.cachedInputTokens ?? 0) + (r.outputTokens ?? 0);
};
const usd = (r: ExperimentUsage): number | undefined => {
  const n = r.costUsd ?? r.estCostUsd;
  return Number.isFinite(n) && n! >= 0 ? n : undefined;
};
const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;

function ticket(t: ExperimentTicketData): Ticket {
  const enrolled = time(t.assignment.enrolledAt);
  const seen = new Set<string>();
  const exact = t.links.filter((l) => {
    if (l.basis !== 'exact' || !Number.isFinite(l.share) || l.share <= 0 || l.share > 1 ||
        !(time(l.startedAt ?? l.finishedAt) >= enrolled) || seen.has(l.runId)) return false;
    seen.add(l.runId);
    return true;
  });
  const covered = t.deliveryCoverageComplete && exact.length > 0 &&
    t.attempts.every((r) => seen.has(r.runId));
  const delivered = t.status === 'ready_to_release' || t.status === 'done';
  const modelRuns = t.attempts.filter((r) => r.fallback === false)
    .map((r) => ({ run: r, start: time(r.startedAt ?? r.finishedAt) }))
    .filter(({ start }) => start >= enrolled).sort((a, b) => a.start - b.start);
  const start = modelRuns[0]?.start;
  const revision = t.specRevision ?? t.assignment.specRevision ?? 1;
  const after = start === undefined ? [] : t.reviews.filter((r) => time(r.createdAt) >= start)
    .sort((a, b) => time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id));
  // Audit covers the commit. QC covers both commit and current spec; a legacy review is rev 1.
  const latestAudit = after.filter((r) => r.kind === 'audit').at(-1);
  const latestQc = after.filter((r) => r.kind === 'qc').at(-1);
  const fails = after.filter((r) => r.verdict === 'fail' &&
    (r.kind === 'audit' || (r.specRevision ?? 1) === revision));
  const passes = !fails.length && latestAudit?.verdict === 'pass' &&
    latestQc?.verdict === 'pass' && !!latestAudit.commitSha &&
    latestAudit.commitSha === latestQc.commitSha && (latestQc.specRevision ?? 1) === revision;
  let rounds = 0;
  for (let i = 0; i < fails.length; i++) {
    const current = fails[i];
    const previous = fails[i - 1];
    const differentCommit = previous && !!previous.commitSha && !!current.commitSha &&
      current.commitSha !== previous.commitSha;
    const separatedByDev = previous && exact.some((r) => r.succeededDev &&
      time(r.finishedAt) > time(previous.createdAt) && time(r.finishedAt) <= time(current.createdAt));
    if (!previous || differentCommit || separatedByDev) rounds++;
  }
  const alreadyReady = start === undefined ? [] : t.transitions
    .filter((x) => x.toStatus === 'ready' && time(x.at) <= start).map((x) => time(x.at)).sort((a, b) => a - b);
  const nowMerged = start === undefined ? [] : t.transitions
    .filter((x) => x.toStatus === 'ready_to_merge' && time(x.at) >= start).map((x) => time(x.at)).sort((a, b) => a - b);
  const runs = modelRuns.map((r) => r.run);
  return {
    arm: t.assignment.arm,
    run: runs.filter((r) => r.outcome === 'failed').map((r) => r.failureReason || 'unknown'),
    finding: fails.flatMap((r) => (r.findings ?? []).map((f) => f.reason || 'unknown')),
    samples: {
      tokensPerRun: runs.filter(measured).map(tokens),
      usdPerRun: runs.map(usd).filter((x): x is number => x !== undefined),
      tokensPerDelivery: delivered && covered && exact.every(measured)
        ? [Math.round(sum(exact.map((r) => tokens(r) * r.share)))] : [],
      usdPerDelivery: delivered && covered && exact.every((r) => usd(r) !== undefined)
        ? [roundUsd(sum(exact.map((r) => usd(r)! * r.share)))] : [],
      firstPass: passes || fails.length ? [Number(passes)] : [],
      rounds: passes || fails.length ? [rounds] : [],
      leadHours: alreadyReady.length && nowMerged.length ? [(nowMerged[0] - alreadyReady[0]) / 3_600_000] : [],
      failed: runs.map((r) => Number(r.outcome === 'failed')),
    },
  };
}

/** Aggregates persisted assignments; no read-only report can enroll a ticket. */
export function computeExperimentResults(experimentId: string, data: readonly ExperimentTicketData[]): ExperimentResults {
  const main: Ticket[] = [], revised: Ticket[] = [];
  const fallbackRuns = { A: 0, B: 0 };
  const seen = new Set<string>();
  const sorted = [...data].sort((a, b) => a.assignment.taskId.localeCompare(b.assignment.taskId));
  for (const item of sorted) {
    if (seen.has(item.assignment.taskId)) throw new Error('Duplicate persisted experiment assignment');
    seen.add(item.assignment.taskId);
    fallbackRuns[item.assignment.arm] += item.attempts.filter((r) =>
      r.fallback === true && time(r.startedAt ?? r.finishedAt) >= time(item.assignment.enrolledAt)).length;
    const changed = (item.specRevision ?? 1) > 1 || (item.assignment.specRevision ?? 1) > 1;
    (changed ? revised : main).push(ticket(item));
  }
  return { main: cohort(main, experimentId), revised: cohort(revised, experimentId), fallbackRuns };
}

/** The adapter must independently scope the read to an authorized project/experiment pair. */
export interface ExperimentReportReader {
  loadExperimentTickets(projectId: string, experimentId: string): Promise<readonly ExperimentTicketData[]>;
}

export async function experimentResults(reader: ExperimentReportReader, projectId: string, experimentId: string) {
  return computeExperimentResults(experimentId, await reader.loadExperimentTickets(projectId, experimentId));
}
