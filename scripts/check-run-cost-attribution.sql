-- Test 0016 against disposable Postgres with migrations already applied.
-- Run after loading the test fixture described in scripts/cost-attribution-fixture.sql.
begin;
set local role service_role;
do $$
begin
  if (select count(*) from public.run_tasks where run_id = 'cad-cost-old-dev' and task_id = 'cad-cost-a' and basis = 'exact') <> 1
    then raise exception 'Existing Dev run is missing its exact link'; end if;
  if exists (select 1 from public.run_tasks where run_id in ('cad-cost-old-role', 'cad-cost-wrong-project'))
    then raise exception 'Legacy role or cross-project record falsely attributed'; end if;
  if exists (select 1 from public.task_transitions where task_id = 'cad-cost-a')
    then raise exception 'Invented historical task transition'; end if;
end $$;

insert into public.tasks (id, project_id, key, title, status) values ('cad-cost-c','cad-cost','CC-3','C','backlog');
update public.tasks set status = 'ready', story_points = 5 where id = 'cad-cost-c';
update public.tasks set title = 'Renamed', status = 'ready' where id = 'cad-cost-c';

insert into public.agent_runs (id, project_id, task_id, task_key, agent_cli, outcome, input_tokens, cached_input_tokens, output_tokens, est_cost_usd)
values ('cad-cost-dev','cad-cost','cad-cost-a','CC-1','codex','succeeded',10,20,5,.1);
insert into public.agent_runs (id, project_id, task_key, agent_cli, outcome, bot_role, workflow_run_id, input_tokens, cached_input_tokens, output_tokens)
values ('cad-cost-qc','cad-cost','role:qc','codex','succeeded','qc','cost-job-01',100,20,20),
       ('cad-cost-qc-duplicate','cad-cost','role:qc','codex','succeeded','qc','cost-ambiguous',10,0,0),
       ('cad-cost-qc-duplicate-2','cad-cost','role:qc','codex','succeeded','qc','cost-ambiguous',10,0,0);
insert into public.task_reviews (id, project_id, task_id, kind, verdict, cost_workflow_run_id)
values ('cad-cost-review-a1','cad-cost','cad-cost-a','qc','pass','cost-job-01'),
       ('cad-cost-review-a2','cad-cost','cad-cost-a','qc','pass','cost-job-01'),
       ('cad-cost-review-b','cad-cost','cad-cost-b','qc','pass','cost-job-01'),
       ('cad-cost-review-foreign','cad-cost-external','cad-cost-foreign','qc','pass','cost-job-01'),
       ('cad-cost-review-ambiguous','cad-cost','cad-cost-a','qc','pass','cost-ambiguous');

do $$
declare
  totals record;
  estimate record;
begin
  if (select count(*) from public.task_transitions where task_id = 'cad-cost-c') <> 2
    then raise exception 'Transition recording failed or included no-op updates'; end if;
  if not exists (select from public.task_transitions where task_id = 'cad-cost-c' and from_status = 'backlog' and to_status = 'ready' and story_points = 5)
    then raise exception 'Missing actual status change'; end if;
  if exists (select 1 from public.run_tasks where run_id = 'cad-cost-qc')
    then raise exception 'Review cost recorded without proof'; end if;
  begin
    perform public.cadence_finalize_review_cost('cad-cost-qc',array['cad-cost-review-a1']);
    raise exception 'Expected incomplete list to fail';
  exception when raise_exception then
    if sqlerrm <> 'Cost review list is incomplete or does not belong to this run' then raise; end if;
  end;
  begin
    perform public.cadence_finalize_review_cost('cad-cost-qc',array['cad-cost-review-a1','cad-cost-review-a2','cad-cost-review-foreign']);
    raise exception 'Expected cross-project list to fail';
  exception when raise_exception then
    if sqlerrm <> 'Cost review list is incomplete or does not belong to this run' then raise; end if;
  end;
  begin
    perform public.cadence_finalize_review_cost('cad-cost-qc-duplicate',array['cad-cost-review-ambiguous']);
    raise exception 'Expected duplicate workflow ID to fail';
  exception when raise_exception then
    if sqlerrm <> 'Ambiguous cost workflow run' then raise; end if;
  end;
  if public.cadence_finalize_review_cost('cad-cost-qc',array['cad-cost-review-b','cad-cost-review-a1','cad-cost-review-a2']) <> 2
    then raise exception 'Expected exactly two linked tickets'; end if;
  if public.cadence_finalize_review_cost('cad-cost-qc',array['cad-cost-review-a1','cad-cost-review-a2','cad-cost-review-b']) <> 2
    then raise exception 'Expected idempotent retry'; end if;

  insert into public.task_reviews(id,project_id,task_id,kind,verdict,cost_workflow_run_id)
  values('cad-cost-late','cad-cost','cad-cost-c','qc','pass','cost-job-01');
  begin
    perform public.cadence_finalize_review_cost('cad-cost-qc',array['cad-cost-review-a1','cad-cost-review-a2','cad-cost-review-b','cad-cost-late']);
    raise exception 'Expected re-attribution to fail';
  exception when raise_exception then
    if sqlerrm <> 'Cost review list differs from the finalized run' then raise; end if;
  end;
  if (select count(*) from public.run_tasks where run_id = 'cad-cost-qc' and share = 0.5) <> 2
    then raise exception 'Expected half a share per distinct ticket'; end if;

  insert into public.run_tasks (run_id, task_id, share, basis) values ('cad-cost-old-role','cad-cost-b',1,'estimate');
  select * into totals from public.cadence_task_cost_totals('cad-cost',array['cad-cost-a','cad-cost-b']) where basis = 'exact';
  select * into estimate from public.cadence_task_cost_totals('cad-cost',array['cad-cost-a','cad-cost-b']) where basis = 'estimate';
  if totals.tokens is distinct from 125::numeric or totals.usd is distinct from .6::numeric or totals.unpriced_runs is distinct from 1::bigint
    then raise exception 'Wrong exact totals: %', totals; end if;
  if estimate.tokens is distinct from 25::numeric then raise exception 'Wrong estimate totals: %', estimate; end if;
  if exists (select from public.cadence_task_cost_totals('cad-cost-external',array['cad-cost-a']))
    then raise exception 'Exposed another project''s cost'; end if;
  if exists (select from public.cadence_task_cost_totals('cad-cost',array['cad-cost-a'], now() + interval '1 day'))
    then raise exception 'Date filter failed'; end if;
end $$;

reset role;
do $$
begin
  if has_table_privilege('anon', 'public.run_tasks', 'SELECT') or has_table_privilege('anon', 'public.cadence_history_coverage', 'SELECT') or has_table_privilege('authenticated', 'public.task_transitions', 'INSERT')
     or has_function_privilege('authenticated', 'public.cadence_finalize_review_cost(text, text[])', 'EXECUTE')
     or has_function_privilege('anon', 'public.cadence_task_cost_totals(text, text[], timestamptz)', 'EXECUTE')
    then raise exception 'Cost storage exposed beyond the service role'; end if;
end $$;
rollback;
