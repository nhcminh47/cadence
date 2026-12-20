import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { AGENT_CLIS } from '../src/shared/usage.ts';
import type { Experiment, ExperimentDraft } from '../src/shared/experiments.ts';
import { isTaskStatus } from '../src/shared/workflow.ts';
import type { ExperimentReportReader, ExperimentTicketData, ExperimentUsage } from './experimentReport.ts';
import { allEpicRows } from './supabaseEpicReports.ts';

const arm = z.strictObject({
  agentCli: z.enum(AGENT_CLIS).optional(),
  model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/).optional(),
  promptAddendum: z.string().refine(v => !v.includes('\0') && Buffer.byteLength(v) <= 4096).optional(),
});
export const experimentDraftSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  phase: z.enum(['implement', 'rework']),
  arms: z.strictObject({ A: arm, B: arm }),
});

type Row = Record<string, any>; // Existing Supabase client has no generated schema types.
const usageColumns = 'id,project_id,bot_role,outcome,failure_reason,started_at,finished_at,input_tokens,cached_input_tokens,output_tokens,cost_usd,est_cost_usd';
const numer = (x: unknown) => x !== null && x !== '' && x !== undefined && Number.isFinite(Number(x)) ? Number(x) : undefined;
const usage = (row: Row): ExperimentUsage => ({
  inputTokens: numer(row.input_tokens), cachedInputTokens: numer(row.cached_input_tokens),
  outputTokens: numer(row.output_tokens), costUsd: numer(row.cost_usd), estCostUsd: numer(row.est_cost_usd),
});
const fromRow = (row: Row): Experiment => ({
  id: row.id, projectId: row.project_id, name: row.name, phase: row.phase, arms: row.arms, status: row.status,
  createdAt: row.created_at, startedAt: row.started_at, stoppedAt: row.stopped_at,
});
function checked<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) throw Error(`${what}: ${result.error.message}`);
  return result.data;
}
type Query = PromiseLike<{ data: Row[] | null; error: { message: string } | null }>;
async function pages(query: (lo: number, hi: number) => Query, what: string): Promise<Row[]> {
  const rows: Row[] = [];
  while (true) {
    const batch = checked(await query(rows.length, rows.length + 249), what) ?? [];
    if (!batch.length) return rows;
    rows.push(...batch);
    if (rows.length > 25_000) throw Error(`${what}: report size limit exceeded`);
  }
}

export function createSupabaseExperimentStore(db: SupabaseClient): ExperimentReportReader & {
  list(projectId: string): Promise<Experiment[]>;
  get(projectId: string, id: string): Promise<Experiment | null>;
  create(projectId: string, draft: ExperimentDraft): Promise<Experiment>;
  canStart(projectId: string): Promise<boolean>;
  change(projectId: string, id: string, action: 'start' | 'stop'): Promise<Experiment | null>;
} {
  const get = async (projectId: string, id: string): Promise<Experiment | null> => {
    const row = checked(await db.from('agent_experiments').select('*').eq('project_id', projectId).eq('id', id).maybeSingle(), 'Find experiment');
    return row ? fromRow(row) : null;
  };
  const canStart = async (projectId: string) => {
    const rows = checked(await db.from('experiment_worker_capabilities')
      .select('token_id,api_tokens!inner(agent_cli)').eq('project_id', projectId)
      .eq('capability', 'experiment-v1').eq('api_tokens.agent_cli', 'n8n').limit(1), 'Check enrolled worker');
    return !!rows?.length;
  };
  return {
    async list(projectId) {
      const rows = await allEpicRows<Row & { id: string }>((after, limit) => {
        const query = db.from('agent_experiments').select('*').eq('project_id', projectId).order('id').limit(limit);
        return after ? query.gt('id', after) : query;
      }, 'List experiments');
      return rows.map(fromRow).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
    },
    get,
    canStart,
    async create(projectId, draft) {
      const row = checked(await db.from('agent_experiments').insert({
        id: randomUUID(), project_id: projectId, name: draft.name, phase: draft.phase, arms: draft.arms,
      }).select().single(), 'Create experiment');
      return fromRow(row);
    },
    async change(projectId, id, action) {
      const stamp = new Date().toISOString();
      const patch = action === 'start' ? { status: 'active', started_at: stamp } : { status: 'stopped', stopped_at: stamp };
      const result = await db.from('agent_experiments').update(patch).eq('project_id', projectId)
        .eq('id', id).eq('status', action === 'start' ? 'draft' : 'active').select().maybeSingle();
      if (result.error?.code === '23505') return null;
      const row = checked(result, 'Update experiment');
      return row ? fromRow(row) : null;
    },
    async loadExperimentTickets(projectId, experimentId) {
      if (!await get(projectId, experimentId)) throw Error('Experiment not found in this project');
      const assignments = await pages((lo, hi) => db.from('experiment_assignments')
        .select('task_id,arm,spec_revision,enrolled_at,tasks!inner(project_id,status,spec_revision)')
        .eq('project_id', projectId).eq('experiment_id', experimentId).eq('tasks.project_id', projectId)
        .order('task_id').range(lo, hi), 'List experiment assignments');
      const attempts = await pages((lo, hi) => db.from('experiment_attempts')
        .select(`task_id,execution_mode,worker_token_id,workflow_run_id,agent_runs(${usageColumns})`)
        .eq('project_id', projectId).eq('experiment_id', experimentId)
        .order('worker_token_id').order('workflow_run_id').range(lo, hi), 'List experiment attempts');
      const output: ExperimentTicketData[] = [];
      const allAttempts = new Map<string, Row[]>();
      for (const attempt of attempts) {
        const list = allAttempts.get(attempt.task_id) ?? [];
        list.push(attempt);
        allAttempts.set(attempt.task_id, list);
      }
      for (let i = 0; i < assignments.length; i += 75) {
        const batch = assignments.slice(i, i + 75);
        const ids = batch.map(a => a.task_id);
        const [links, reviews, history] = await Promise.all([
          pages((lo, hi) => db.from('run_tasks').select(`run_id,task_id,share,basis,agent_runs!inner(${usageColumns})`)
            .in('task_id', ids).eq('agent_runs.project_id', projectId).order('run_id').order('task_id').range(lo, hi), 'List experiment links'),
          pages((lo, hi) => db.from('task_reviews').select('id,task_id,kind,verdict,commit_sha,spec_revision,created_at,review_findings(reason)')
            .eq('project_id', projectId).in('task_id', ids).order('id').range(lo, hi), 'List experiment reviews'),
          pages((lo, hi) => db.from('task_transitions').select('id,task_id,to_status,at')
            .eq('project_id', projectId).in('task_id', ids).order('id').range(lo, hi), 'List experiment transitions'),
        ]);
        for (const a of batch) {
          if (a.arm !== 'A' && a.arm !== 'B') throw Error('Invalid persisted experiment arm');
          output.push({
            assignment: { taskId: a.task_id, arm: a.arm, enrolledAt: a.enrolled_at, specRevision: numer(a.spec_revision) },
            status: isTaskStatus(a.tasks?.status) ? a.tasks.status : undefined,
            specRevision: numer(a.tasks?.spec_revision),
            attempts: (allAttempts.get(a.task_id) ?? []).flatMap(({ agent_runs: r, execution_mode }) =>
              r && r.project_id === projectId && (r.outcome === 'succeeded' || r.outcome === 'failed') ? [{
                ...usage(r), runId: r.id, outcome: r.outcome, finishedAt: r.finished_at,
                startedAt: r.started_at ?? undefined, failureReason: r.failure_reason ?? undefined,
                fallback: execution_mode === 'unknown' ? undefined : execution_mode === 'fallback',
              }] : []),
            links: links.filter(l => l.task_id === a.task_id && l.agent_runs?.project_id === projectId)
              .map(l => ({ ...usage(l.agent_runs), runId: l.run_id, share: Number(l.share), basis: l.basis,
                startedAt: l.agent_runs.started_at ?? undefined, finishedAt: l.agent_runs.finished_at,
                succeededDev: l.agent_runs.outcome === 'succeeded' && !l.agent_runs.bot_role })),
            // The older role worker cannot yet prove all follow-up costs. Do not report partial spend as delivery cost.
            deliveryCoverageComplete: false,
            reviews: reviews.filter(r => r.task_id === a.task_id).map(r => ({
              id: r.id, kind: r.kind, verdict: r.verdict, commitSha: r.commit_sha || undefined,
              specRevision: numer(r.spec_revision), createdAt: r.created_at, findings: r.review_findings ?? [],
            })),
            transitions: history.flatMap(t => t.task_id === a.task_id && isTaskStatus(t.to_status) ? [{ toStatus: t.to_status, at: t.at }] : []),
          });
        }
      }
      return output;
    },
  };
}
