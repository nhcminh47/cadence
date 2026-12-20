import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentCliKind, AgentRunUsage, CostLimits } from '../src/shared/types.ts';
export type { CostLimits } from '../src/shared/types.ts';

export interface CostClaimResult {
  task_id: string | null;
  agent_cli: AgentCliKind | null;
  claim_id: string | null;
  blocked: string | null;
}

export interface CostFinishResult {
  task_id: string;
  run_id: string | null;
  duplicate: boolean;
}

/** Workspace-user configuration only. Do not turn on until the trusted n8n v2 routes are deployed. */
export async function setWorkspaceCostLimits(db: SupabaseClient, projectId: string, limits: CostLimits | null, active: boolean): Promise<void> {
  const { error } = await db.rpc('cadence_set_cost_limits', {
    p_project_id: projectId, p_limits: limits, p_active: active,
  });
  if (error) throw new Error(`Configure cost limits: ${error.message}`);
}

/** This must be called from a server-verified worker v2 claim, not every old n8n callback. */
export async function claimCostedTask(
  db: SupabaseClient,
  input: { taskRef: string; workflowRunId: string; claimId: string; workerTokenId: string; agentCli?: AgentCliKind }
): Promise<CostClaimResult | null> {
  const { data, error } = await db.rpc('cadence_claim_costed_task', {
    p_task_ref: input.taskRef, p_workflow_run_id: input.workflowRunId,
    p_claim_id: input.claimId, p_worker_token_id: input.workerTokenId, p_agent_cli: input.agentCli ?? null,
  });
  if (error) throw new Error(`Claim protected task: ${error.message}`);
  if (!Array.isArray(data)) throw new Error('Claim protected task: invalid result');
  return (data[0] as CostClaimResult | undefined) ?? null;
}

export async function finishCostedTask(
  db: SupabaseClient,
  input: {
    taskId: string; claimId: string; workflowRunId: string; workerTokenId: string; outcome: 'succeeded' | 'failed' | 'skipped';
    exitCode: number; metrics?: AgentRunUsage & { failureReason?: string }; repoBranch?: string;
    summary?: string; actualCli?: AgentCliKind;
    /** Compute on the server from configured rates; never forward a worker-supplied estimate. */
    estimatedCostUsd?: number;
  }
): Promise<CostFinishResult> {
  const { data, error } = await db.rpc('cadence_finish_costed_task', {
    p_task_id: input.taskId, p_claim_id: input.claimId, p_workflow_run_id: input.workflowRunId,
    p_worker_token_id: input.workerTokenId, p_outcome: input.outcome, p_exit_code: input.exitCode, p_metrics: input.metrics ?? {},
    p_repo_branch: input.repoBranch ?? null, p_summary: input.summary ?? null, p_actual_cli: input.actualCli ?? null,
    p_est_cost_usd: input.estimatedCostUsd ?? null,
  });
  if (error) throw new Error(`Finish protected task: ${error.message}`);
  if (!Array.isArray(data) || data.length !== 1) throw new Error('Finish protected task: invalid result');
  return data[0] as CostFinishResult;
}

/** Invoke only for the explicit human action of lifting a cost hard limit. */
export async function resetProtectedTaskAllowance(db: SupabaseClient, taskId: string): Promise<void> {
  const { error } = await db.rpc('cadence_reset_cost_baseline', { p_task_id: taskId });
  if (error) throw new Error(`Reset cost allowance: ${error.message}`);
}
