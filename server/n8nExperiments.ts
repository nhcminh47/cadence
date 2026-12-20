import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { AgentCliKind, AgentRunUsage } from '../src/shared/types.ts';
import type { ArmConfig } from '../src/shared/experiments.ts';
import { AGENT_CLIS } from '../src/shared/usage.ts';

export const EXPERIMENT_WORKER_PROTOCOL = 'experiment-v1';
export const EXPERIMENT_WORKFLOW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
export const experimentWorkerEnabled = () => process.env.CADENCE_N8N_EXPERIMENT_V1?.trim() === 'true';

const workflowId = z.string().regex(EXPERIMENT_WORKFLOW_ID);
const workerResult = z.strictObject({ workflowRunId: workflowId, mode: z.enum(['applied', 'fallback']) });
const armConfig = z.strictObject({
  agentCli: z.enum(AGENT_CLIS).optional(),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/).optional(),
  promptAddendum: z.string().refine((v) => !v.includes('\0') && Buffer.byteLength(v) <= 4096).optional(),
});
const claimRow = z.strictObject({
  task_id: z.string(), agent_cli: z.enum(AGENT_CLIS),
  experiment_worker: z.strictObject({ workflowRunId: workflowId, armConfig }).nullable(),
});
const finishRow = z.strictObject({
  task_id: z.string(), run_id: z.string().nullable(), duplicate: z.boolean(),
  execution_mode: z.enum(['unknown','applied','fallback']),
});

export interface ExperimentWorkerEnvelope {
  workflowRunId: string;
  armConfig: ArmConfig;
}

type FinishMode = 'unknown' | 'applied' | 'fallback';
export function readExperimentMode(input: unknown, expectedWorkflowRunId: string): FinishMode | null {
  if (input === null || input === undefined) return 'unknown';
  const result = workerResult.safeParse(input);
  return result.success && result.data.workflowRunId === expectedWorkflowRunId ? result.data.mode : null;
}

export async function claimExperimentTask(db: SupabaseClient, input: {
  projectId: string; taskId: string; workflowRunId: string; workerTokenId: string; agentCli?: AgentCliKind;
}) {
  const {data,error} = await db.rpc('cadence_claim_experiment_task', {
    p_project_id: input.projectId, p_task_id: input.taskId, p_workflow_run_id: input.workflowRunId,
    p_verified_n8n_token_id: input.workerTokenId, p_agent_cli: input.agentCli ?? null,
  });
  if (error) throw new Error(`Claim experiment task: ${error.message}`);
  if (!Array.isArray(data) || data.length > 1) throw new Error('Claim experiment task: invalid rows');
  if (data.length === 0) return null;
  const result = claimRow.parse(data[0]);
  if (result.task_id !== input.taskId || (result.experiment_worker &&
      result.experiment_worker.workflowRunId !== input.workflowRunId)) {
    throw new Error('Claim experiment task: unexpected persisted claim');
  }
  return result;
}

export async function finishExperimentTask(db: SupabaseClient, input: {
  taskId: string; workflowRunId: string; workerTokenId: string; outcome: 'succeeded' | 'failed' | 'skipped';
  exitCode: number; mode: FinishMode; metrics?: AgentRunUsage & { failureReason?: string };
  repoBranch?: string; prUrl?: string; summary?: string; actualCli?: AgentCliKind; estimatedCostUsd?: number;
}) {
  const {data,error} = await db.rpc('cadence_finish_experiment_task', {
    p_task_id: input.taskId, p_workflow_run_id: input.workflowRunId, p_verified_n8n_token_id: input.workerTokenId,
    p_outcome: input.outcome, p_exit_code: input.exitCode, p_execution_mode: input.mode, p_metrics: input.metrics ?? {},
    p_repo_branch: input.repoBranch ?? null, p_pr_url: input.prUrl ?? null,
    p_summary: input.summary ?? null, p_actual_cli: input.actualCli ?? null,
    p_est_cost_usd: input.estimatedCostUsd ?? null,
  });
  if (error) throw new Error(`Finish experiment task: ${error.message}`);
  if (!Array.isArray(data) || data.length !== 1) throw new Error('Finish experiment task: invalid rows');
  const result = finishRow.parse(data[0]);
  if (result.task_id !== input.taskId) throw new Error('Finish experiment task: unexpected persisted receipt');
  return result;
}
