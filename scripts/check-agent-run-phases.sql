-- Run on a disposable Cadence database after applying the migrations.
begin;
insert into public.projects (id, key, name) values ('phase-smoke-p', 'TPHASE', 'Phase smoke');
insert into public.tasks (id, project_id, key, title, status, pipeline_state) values
  ('phase-smoke-t', 'phase-smoke-p', 'TPHASE-1', 'Implementation then rework', 'backlog', 'queued'),
  ('phase-smoke-l', 'phase-smoke-p', 'TPHASE-2', 'Label rework', 'backlog', 'queued');
update public.tasks set labels = '{merge-conflict}' where id = 'phase-smoke-l';

do $$
declare
  meta jsonb;
begin
  if has_function_privilege('anon', 'public.cadence_claim_next_task(text,text,text,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.cadence_claim_next_task(text,text,text,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.cadence_claim_next_task(text,text,text,text)', 'EXECUTE') then
    raise exception 'Unexpected claim grants';
  end if;
  perform * from public.cadence_claim_next_task('phase-smoke-p', 'codex', 'TPHASE-1', 'phase-claim-1');
  select last_agent_run into meta from public.tasks where id = 'phase-smoke-t';
  if meta->>'phase' is distinct from 'implement' or meta->>'attempt' is distinct from '1'
     or meta->>'workflowRunId' is distinct from 'phase-claim-1' then
    raise exception 'Expected first implement claim: %', meta;
  end if;
  if exists (select 1 from public.cadence_claim_next_task('phase-smoke-p', 'codex', 'TPHASE-1', 'duplicate')) then
    raise exception 'Already-running task was claimed';
  end if;
  insert into public.agent_runs (id, project_id, task_id, task_key, agent_cli, outcome, phase, attempt)
    values ('phase-smoke-r1', 'phase-smoke-p', 'phase-smoke-t', 'TPHASE-1', 'codex', 'succeeded', 'implement', 1);
  insert into public.task_reviews (id, project_id, task_id, kind, verdict)
    values ('phase-smoke-rev', 'phase-smoke-p', 'phase-smoke-t', 'qc', 'fail');
  insert into public.review_findings (id, review_id, task_id, severity, title)
    values ('phase-smoke-f', 'phase-smoke-rev', 'phase-smoke-t', 'high', 'Fix me');
  update public.tasks set pipeline_state = 'queued' where id = 'phase-smoke-t';
  perform * from public.cadence_claim_next_task('phase-smoke-p', 'codex', 'TPHASE-1', 'phase-claim-2');
  select last_agent_run into meta from public.tasks where id = 'phase-smoke-t';
  if meta->>'phase' is distinct from 'rework' or meta->>'attempt' is distinct from '2' then
    raise exception 'Expected second claim to be rework: %', meta;
  end if;
  perform * from public.cadence_claim_next_task('phase-smoke-p', 'codex', 'TPHASE-2', 'phase-claim-3');
  select last_agent_run into meta from public.tasks where id = 'phase-smoke-l';
  if meta->>'phase' is distinct from 'rework' or meta->>'attempt' is distinct from '1' then
    raise exception 'Expected merge-conflict rework: %', meta;
  end if;
end $$;
rollback;
