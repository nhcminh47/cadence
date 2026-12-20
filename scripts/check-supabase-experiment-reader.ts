import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createSupabaseExperimentStore } from '../server/supabaseExperiments.ts';
import { experimentResults } from '../server/experimentReport.ts';

const project = 'project-fixture', id = 'experiment-fixture', at = '2026-12-01T00:00:00Z';
const tables: Record<string, Record<string, unknown>[]> = {
  agent_experiments: [{ id, project_id: project, phase: 'implement', name: 'Fixture', status: 'active', created_at: at,
    arms: { A: {}, B: { model: 'fixture' } }, started_at: at, stopped_at: null }],
  experiment_worker_capabilities: [{ token_id: 'fixture-token' }],
  experiment_assignments: [{ task_id: 'task-fixture', arm: 'A', enrolled_at: at, spec_revision: 1,
    tasks: { project_id: project, status: 'done', spec_revision: 1 } }],
  experiment_attempts: [{ task_id: 'task-fixture', execution_mode: 'applied', worker_token_id: 'fixture-token',
    workflow_run_id: 'fixture-run', agent_runs: { id: 'run-fixture', project_id: project, outcome: 'succeeded',
      input_tokens: 80, cached_input_tokens: 20, output_tokens: 20, finished_at: at } }],
  run_tasks: [{ run_id: 'run-fixture', task_id: 'task-fixture', share: 1, basis: 'exact',
    agent_runs: { id: 'run-fixture', project_id: project, input_tokens: 80, output_tokens: 20, finished_at: at } }],
  task_reviews: [],
  task_transitions: [],
};
const fetchFake: typeof fetch = async (input) => {
  const url = new URL(input.toString());
  const table = url.pathname.split('/').at(-1)!;
  assert.ok(Object.hasOwn(tables, table), table);
  if (table === 'run_tasks') assert.equal(url.searchParams.get('agent_runs.project_id'), 'eq.' + project);
  else if (table !== 'agent_experiments') assert.equal(url.searchParams.get('project_id'), 'eq.' + project);
  if (url.searchParams.get('project_id') === 'eq.other-project') return Response.json([]);
  if (Number(url.searchParams.get('offset') ?? 0) > 0 || url.searchParams.has('id') && url.searchParams.get('id')?.startsWith('gt.')) return Response.json([]);
  return Response.json(tables[table]);
};
const db = createClient('http://127.0.0.1:9999','fixture-key',{global:{fetch:fetchFake},auth:{persistSession:false,autoRefreshToken:false}});
const store = createSupabaseExperimentStore(db);
assert.equal((await store.list(project)).length, 1);
assert.equal(await store.canStart(project), true);
assert.equal(await store.get('other-project', id), null);
const result = await experimentResults(store, project, id);
assert.equal(result.main.tickets.A, 1);
assert.equal(result.main.metrics.tokensPerRun.A.mean, 80);
assert.equal(result.main.metrics.tokensPerDelivery.A.n, 0, 'Incomplete review coverage must not produce delivery totals');
assert.equal(result.main.metrics.tokensPerRun.difference, null);
console.log('PASS project-scoped experiment store, known attempt spend, unknown delivery coverage and minimum cohort');
