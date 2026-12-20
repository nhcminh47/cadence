import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createSupabaseEpicReportSource } from '../server/supabaseEpicReports.ts';
import { loadEpicReports } from '../server/epicReport.ts';

const projectId = 'project-synth';
const atlas = { id: projectId, created_at: '2026-12-01T00:00:00.000Z' };
const run = (id: string, p = projectId) => ({
  id, project_id: p, phase: 'implement', bot_role: null, input_tokens: '90', cached_input_tokens: '30',
  output_tokens: 10, cost_usd: '0.25', est_cost_usd: null, started_at: null, finished_at: '2026-12-05T00:00:00Z',
});
const task = (id: string, type: string, parent: string | null, status: string) => ({
  id, project_id: projectId, key: `QA-${id}`, title: id, type, status, story_points: 2, parent_id: parent,
  epic_state: type === 'epic' ? 'active' : null, created_at: atlas.created_at,
});
const tables: Record<string, Record<string, unknown>[]> = {
  projects: [atlas],
  tasks: [task('1', 'epic', null, 'backlog'), task('2', 'story', '1', 'done'), task('3', 'story', '1', 'ready')],
  agent_runs: [run('a'), run('b'), run('c'), run('x', 'another-project')],
  task_transitions: [{
    id: 'tr1', task_id: '2', project_id: projectId, from_status: 'ready_to_merge', to_status: 'ready_to_release',
    at: '2026-12-05T00:00:00Z', story_points: 2, parent_id: '1',
  }],
  task_reviews: [{ id: 'rev', project_id: projectId, task_id: '2', verdict: 'fail', created_at: '2026-12-04T00:00:00Z',
    review_findings: [{ reason: 'test-missing' }, { reason: null }] }],
  cadence_history_coverage: [{ id: true, observed_from: '2026-12-01T00:00:00.000Z' }],
  run_tasks: [
    { run_id: 'a', task_id: '2', share: '1', basis: 'exact' },
    { run_id: 'b', task_id: '2', share: '1', basis: 'estimate' },
  ],
};

const requests: URL[] = [];
const client = createClient('https://supabase-fixture.invalid', 'synthetic-service-role', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: {
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      requests.push(url);
      const table = url.pathname.split('/').at(-1)!;
      let rows = [...tables[table]];
      const filter = url.searchParams.get('project_id');
      if (filter) rows = rows.filter((row) => `eq.${row.project_id}` === filter);
      const idFilter = url.searchParams.get('id');
      if (idFilter?.startsWith('eq.')) rows = rows.filter((row) => `eq.${row.id}` === idFilter);
      if (idFilter?.startsWith('gt.')) rows = rows.filter((row) => String(row.id) > idFilter.slice(3));
      const runIds = url.searchParams.get('run_id');
      if (runIds?.startsWith('in.')) rows = rows.filter((row) => runIds.slice(4, -1).split(',').includes(String(row.run_id)));
      const headers = new Headers(init?.headers);
      const accept = headers.get('accept');
      if (accept?.includes('pgrst.object')) return Response.json(rows[0] ?? null);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      // Emulate a stricter PostgREST cap than the requested page size.
      return Response.json(rows.slice(offset, offset + 1));
    },
  },
});
const { reports: [report], overhead } = await loadEpicReports(createSupabaseEpicReportSource(client), projectId,
  { now: new Date('2026-12-10T00:00:00Z'), detail: true });
assert.equal(report.points.total, 4);
assert.equal(report.spent.tokens, 70);
assert.equal(report.spent.estimated.tokens, 70);
assert.equal(report.failures[0]?.reason, 'test-missing');
assert.equal(report.deliveries?.at(-1)?.delivered, 2);
assert.equal(overhead.runs, 1);
assert.equal(overhead.tokens, 70);
assert(requests.some((u) => u.pathname.endsWith('/tasks') && u.searchParams.get('id') === 'gt.2'));
assert(requests.some((u) => u.pathname.endsWith('/run_tasks') && u.searchParams.get('offset') === '1'));
assert(!requests.some((u) => u.pathname.endsWith('/run_tasks') && u.searchParams.get('run_id')?.includes('x')));
console.log('PASS Supabase client query adapter with strict row cap, project filters, exact vs estimated links and recorded history.');
