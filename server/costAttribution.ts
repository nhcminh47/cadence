import type { SupabaseClient } from '@supabase/supabase-js';

export interface CostUsage {
  tokens: number;
  usd: number;
  unpricedRuns: number;
}

export interface CostAttribution {
  /** The only figures eligible for hard limits. */
  exact: CostUsage;
  /** Optional estimates are for display, never enforcement. */
  estimate: CostUsage;
}

type CostRow = {
  basis: 'exact' | 'estimate';
  tokens: number | string;
  usd: number | string;
  unpriced_runs: number | string;
};

const zero = (): CostUsage => ({ tokens: 0, usd: 0, unpricedRuns: 0 });

function nonnegative(value: number | string): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) {
    throw Error('Missing cost data from Supabase');
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) throw Error('Bad cost data from Supabase');
  return numeric;
}

/** DB-side aggregation prevents row limits from quietly reducing usage. */
export async function readCostAttribution(
  db: SupabaseClient,
  projectId: string,
  taskIds: readonly string[],
  since?: string
): Promise<CostAttribution> {
  const costs = { exact: zero(), estimate: zero() };
  if (!taskIds.length) return costs;
  const { data, error } = await db.rpc('cadence_task_cost_totals', {
    p_project_id: projectId,
    p_task_ids: [...new Set(taskIds)],
    p_since: since ?? null,
  });
  if (error) throw Error(`Read cost attribution: ${error.message}`);
  if (!Array.isArray(data)) throw Error('Cost attribution: invalid result');
  for (const row of data as CostRow[]) {
    if (row.basis !== 'exact' && row.basis !== 'estimate') throw Error('Unknown cost attribution basis');
    costs[row.basis] = {
      tokens: nonnegative(row.tokens),
      usd: nonnegative(row.usd),
      unpricedRuns: nonnegative(row.unpriced_runs),
    };
  }
  return costs;
}

/**
 * Internal only: the authenticated worker must have finished the identifiable run and
 * the server must already have stamped the complete review list with its trusted workflow ID.
 * Do not call with review IDs or workflow IDs copied directly from an unverified request.
 */
export async function finalizeReviewAttribution(
  db: SupabaseClient,
  runId: string,
  verifiedReviewIds: readonly string[]
): Promise<number> {
  if (!verifiedReviewIds.length) return 0;
  const { data, error } = await db.rpc('cadence_finalize_review_cost', {
    p_run_id: runId,
    p_review_ids: [...new Set(verifiedReviewIds)],
  });
  if (error) throw Error(`Finalize review attribution: ${error.message}`);
  if (typeof data !== 'number' || !Number.isSafeInteger(data) || data < 1) {
    throw Error('Finalize review attribution: invalid result');
  }
  return data;
}

export async function readHistoryCoverage(db: SupabaseClient): Promise<string> {
  const { data, error } = await db.from('cadence_history_coverage').select('observed_from').eq('id', true).single();
  if (error) throw Error(`Read history coverage: ${error.message}`);
  if (typeof data?.observed_from !== 'string' || !Number.isFinite(Date.parse(data.observed_from))) {
    throw Error('Missing cost history coverage');
  }
  return data.observed_from;
}
