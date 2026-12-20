import { reviewFindingReason } from '../src/shared/failureReasons.ts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isBotRole, isEpicState, isRunPhase, isTaskStatus } from '../src/shared/workflow.ts';
import type {
  EpicReportSource, EpicReportData, EpicReportRun, EpicReportTask, EpicReview, EpicRunLink, EpicTransition,
} from './epicReport.ts';

const pageSize = 250;
const maxReportRows = 25_000;
type QueryResult<T> = { data: T[] | null; error: { message: string } | null };

/** Use stable keyset pagination, including when PostgREST's row cap is below pageSize. */
export async function allEpicRows<T extends { id: string }>(
  load: (after: string | undefined, size: number) => PromiseLike<QueryResult<T>>, label: string,
): Promise<T[]> {
  const rows: T[] = [];
  let after: string | undefined;
  while (true) {
    const result = await load(after, pageSize);
    if (result.error) throw new Error(`${label}: ${result.error.message}`);
    const page = result.data;
    if (!page?.length) return rows;
    const next = page.at(-1)?.id;
    if (!next || after === next) throw new Error(`${label}: pagination did not advance`);
    rows.push(...page);
    if (rows.length > maxReportRows) throw new Error(`${label}: project exceeds the report size limit`);
    after = next;
  }
}

function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

const taskTypes = new Set<EpicReportTask['type']>(['story', 'bug', 'task', 'chore', 'epic']);
type TaskRow = {
  id: string; project_id: string; key: string; title: string; type: EpicReportTask['type']; status: unknown;
  story_points: unknown; parent_id: string | null; epic_state: unknown; created_at: string;
};
type RunRow = {
  id: string; project_id: string; bot_role: unknown; phase: unknown; input_tokens: unknown; cached_input_tokens: unknown;
  output_tokens: unknown; cost_usd: unknown; est_cost_usd: unknown; started_at: string | null; finished_at: string;
};
type TransitionRow = {
  id: string; task_id: string; from_status: unknown; to_status: unknown; at: string; story_points: unknown; parent_id: string | null;
};
type ReviewRow = {
  id: string; task_id: string; created_at: string; verdict: unknown; review_findings: { reason: string | null }[];
};
type LinkRow = { run_id: string; task_id: string; share: unknown; basis: unknown };

/** Server-only: call with the existing service-role client, after resolving a permitted project. */
export function createSupabaseEpicReportSource(
  db: SupabaseClient,
  options: {
    limits?: (projectId: string) => Promise<EpicReportData['limits']>;
    rounds?: (projectId: string) => Promise<EpicReportData['reworkRoundsByTask']>;
  } = {},
): EpicReportSource {
  return {
    async loadEpicReportData(projectId) {
      // Do not scan or paginate any other project's data.
      const project = await db.from('projects').select('id,created_at').eq('id', projectId).maybeSingle();
      if (project.error || !project.data) throw new Error('Epic report project not found');
      const [taskRows, runRows, transitionRows, reviewRows, coverage, limits, reworkRoundsByTask] = await Promise.all([
        allEpicRows<TaskRow>((after, limit) => {
          let query = db.from('tasks').select('id,project_id,key,title,type,status,story_points,parent_id,epic_state,created_at')
            .eq('project_id', projectId).order('id').limit(limit);
          if (after) query = query.gt('id', after);
          return query;
        }, 'Read project tasks'),
        allEpicRows<RunRow>((after, limit) => {
          let query = db.from('agent_runs').select('id,project_id,bot_role,phase,input_tokens,cached_input_tokens,output_tokens,cost_usd,est_cost_usd,started_at,finished_at')
            .eq('project_id', projectId).order('id').limit(limit);
          if (after) query = query.gt('id', after);
          return query;
        }, 'Read project runs'),
        allEpicRows<TransitionRow>((after, limit) => {
          let query = db.from('task_transitions').select('id,task_id,from_status,to_status,at,story_points,parent_id')
            .eq('project_id', projectId).order('id').limit(limit);
          if (after) query = query.gt('id', after);
          return query;
        }, 'Read observed status history'),
        allEpicRows<ReviewRow>((after, limit) => {
          let query = db.from('task_reviews').select('id,task_id,created_at,verdict,review_findings(reason)')
            .eq('project_id', projectId).order('id').limit(limit);
          if (after) query = query.gt('id', after);
          return query;
        }, 'Read project reviews'),
        db.from('cadence_history_coverage').select('observed_from').eq('id', true).maybeSingle(),
        options.limits?.(projectId),
        options.rounds?.(projectId),
      ]);
      if (coverage.error) throw new Error(`Read history coverage: ${coverage.error.message}`);

      const tasks: EpicReportTask[] = taskRows.map((t) => {
        const storyPoints = numeric(t.story_points);
        if (!isTaskStatus(t.status) || !taskTypes.has(t.type) || storyPoints === undefined) throw new Error('Invalid epic report task record');
        return {
          id: t.id, projectId: t.project_id, title: t.title, key: t.key, type: t.type, status: t.status, storyPoints,
          parentId: t.parent_id, epicState: isEpicState(t.epic_state) ? t.epic_state : undefined, createdAt: t.created_at,
        };
      });

      const runs = new Map<string, EpicReportRun>(runRows.map((r) => [r.id, {
        id: r.id, projectId: r.project_id, botRole: isBotRole(r.bot_role) ? r.bot_role : undefined,
        phase: isRunPhase(r.phase) ? r.phase : undefined,
        inputTokens: numeric(r.input_tokens), cachedInputTokens: numeric(r.cached_input_tokens), outputTokens: numeric(r.output_tokens),
        costUsd: numeric(r.cost_usd), estCostUsd: numeric(r.est_cost_usd), startedAt: r.started_at ?? undefined, finishedAt: r.finished_at,
      }]));

      const rows: LinkRow[] = [];
      const ids = [...runs.keys()];
      // Composite key; batch bounded in() lists and page in a stable order within each batch.
      for (let i = 0; i < ids.length; i += 80) {
        const batch = ids.slice(i, i + 80);
        for (let offset = 0; ; ) {
          const { data, error } = await db.from('run_tasks').select('run_id,task_id,share,basis')
            .in('run_id', batch).order('run_id').order('task_id').range(offset, offset + pageSize - 1);
          if (error) throw new Error(`Read run attribution: ${error.message}`);
          if (!data?.length) break;
          rows.push(...data as LinkRow[]);
          if (rows.length > maxReportRows) throw new Error('Run attribution exceeds the report size limit');
          offset += data.length;
        }
      }

      const attributedRunIds = new Set<string>();
      const runLinks: EpicRunLink[] = rows.map((row) => {
        const run = runs.get(row.run_id);
        const share = numeric(row.share);
        if (!run || share === undefined || share <= 0 || share > 1 || (row.basis !== 'exact' && row.basis !== 'estimate')) {
          throw new Error('Invalid run attribution record');
        }
        attributedRunIds.add(run.id);
        return { run, taskId: row.task_id, share, basis: row.basis };
      });

      const transitions: EpicTransition[] = transitionRows.map((t) => {
        const storyPoints = numeric(t.story_points);
        if (!isTaskStatus(t.to_status) || (t.from_status !== null && !isTaskStatus(t.from_status)) || storyPoints === undefined) {
          throw new Error('Invalid observed task transition');
        }
        return { taskId: t.task_id, toStatus: t.to_status, fromStatus: t.from_status, at: t.at, storyPoints, parentId: t.parent_id };
      });
      const reviews: EpicReview[] = reviewRows.map((r) => {
        if (r.verdict !== 'pass' && r.verdict !== 'fail') throw new Error('Invalid epic report review verdict');
        return {
          taskId: r.task_id, createdAt: r.created_at, verdict: r.verdict,
          failureReasons: (r.review_findings ?? []).map((f) => reviewFindingReason(f.reason)),
        };
      });
      return {
        projectId, projectCreatedAt: project.data.created_at, historyObservedFrom: coverage.data?.observed_from ?? null,
        tasks, transitions, reviews, runLinks, limits, reworkRoundsByTask,
        unlinkedRuns: [...runs.values()].filter((run) => !attributedRunIds.has(run.id)),
      };
    },
  };
}
