-- Regression fixture for disposable Cadence Postgres after applying 0018.
begin;
insert into public.projects (id,key,name) values ('ab-smoke-p','ABSMK','A/B check'),('ab-other','ABOTH','Other project');
insert into public.tasks (id,project_id,key,title,status,pipeline_state) values
  ('ab-smoke-one','ab-smoke-p','ABSMK-1','Main','backlog','queued'),
  ('ab-smoke-two','ab-smoke-p','ABSMK-2','Separate','backlog','queued'),
  ('ab-smoke-three','ab-smoke-p','ABSMK-3','Rework','backlog','queued'),
  ('ab-other-one','ab-other','ABOTH-1','Other','backlog','queued');
update public.tasks set labels='{merge-conflict}' where id='ab-smoke-three';
insert into public.api_tokens (id, name, prefix, token_hash, agent_cli) values
  ('ab-worker','fixture worker','fixture','ab-worker-test-hash','n8n'),
  ('ab-legacy','legacy worker','fixture','ab-legacy-test-hash','n8n'),
  ('ab-bot','fixture bot','fixture','ab-bot-test-hash','all');
insert into public.experiment_worker_capabilities (project_id,token_id,capability) values
  ('ab-smoke-p','ab-worker','experiment-v1'),
  ('ab-smoke-p','ab-bot','experiment-v1');
insert into public.agent_experiments (id,project_id,name,phase,arms,status,started_at) values
  ('ab-impl','ab-smoke-p','Impl comparison','implement','{"A":{"model":"model-a"},"B":{"model":"model-b"}}','active',now()),
  ('ab-rework','ab-smoke-p','Rework comparison','rework','{"A":{"agentCli":"codex"},"B":{"agentCli":"grok"}}','active',now());

do $$
declare
  initial record;
  replay record;
  followup record;
  n integer;
  rel text;
begin
  if has_schema_privilege('anon','cadence_experiments_internal','USAGE')
    or has_schema_privilege('authenticated','cadence_experiments_internal','USAGE')
    or has_function_privilege('anon','cadence_experiments_internal.assign_claim(text,text,text,text,text)','EXECUTE')
    or has_function_privilege('authenticated','cadence_experiments_internal.assign_claim(text,text,text,text,text)','EXECUTE')
    or not has_function_privilege('service_role','cadence_experiments_internal.assign_claim(text,text,text,text,text)','EXECUTE') then
    raise exception 'Unexpected helper grants';
  end if;
  foreach rel in array array['agent_experiments','experiment_worker_capabilities','experiment_assignments','experiment_attempts'] loop
    if has_table_privilege('anon','public.'||rel,'SELECT')
       or has_table_privilege('authenticated','public.'||rel,'INSERT')
       or not exists (select 1 from pg_class c join pg_namespace ns on ns.oid=c.relnamespace
         where ns.nspname='public' and c.relname=rel and c.relrowsecurity) then
      raise exception 'Unexpected RLS/grants on %',rel;
    end if;
  end loop;

  if exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-worker','experiment-v1')) then
    raise exception 'Unclaimed task was assigned';
  end if;
  perform * from public.cadence_claim_next_task('ab-smoke-p','codex','ABSMK-1','run-1');
  if exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-legacy','experiment-v1'))
     or exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-bot','experiment-v1'))
     or exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-worker','experiment-v2'))
     or exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','wrong-run','ab-worker','experiment-v1'))
     or exists (select 1 from cadence_experiments_internal.assign_claim('ab-other','ab-smoke-one','run-1','ab-worker','experiment-v1')) then
    raise exception 'Invalid protocol, worker, project or claim was assigned';
  end if;

  select * into strict initial from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-worker','experiment-v1');
  if initial.experiment_id <> 'ab-impl' or initial.arm not in ('A','B')
     or initial.arm_config->>'model' is distinct from ('model-' || lower(initial.arm)) then
    raise exception 'Incorrect arm %',initial;
  end if;
  select * into strict replay from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-1','ab-worker','experiment-v1');
  if row(initial.experiment_id,initial.arm,initial.arm_config) is distinct from row(replay.experiment_id,replay.arm,replay.arm_config) then
    raise exception 'Retry changed assignment';
  end if;

  -- Reusing the same workflow ID for a different task must abort, not switch assignments.
  begin
    perform * from public.cadence_claim_next_task('ab-smoke-p','codex','ABSMK-2','run-1');
    perform * from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-two','run-1','ab-worker','experiment-v1');
    raise exception 'Duplicate attempt ID was allowed on another task';
  exception when unique_violation then null;
  end;
  if (select pipeline_state from public.tasks where id='ab-smoke-two') <> 'queued' then
    raise exception 'Failed claim did not roll back';
  end if;

  -- A new attempt for the same experiment and ticket pins the original config/spec membership.
  -- This fixture tests assignment directly, not the 0019 completion API. If the later
  -- receipt guard is installed, simulate the state established by its atomic finalizer.
  if exists (select 1 from information_schema.columns where table_schema='public'
      and table_name='experiment_attempts' and column_name='finished_at') then
    execute 'update public.experiment_attempts set finished_at=now() where workflow_run_id=$1 and task_id=$2'
      using 'run-1','ab-smoke-one';
  end if;
  update public.tasks set pipeline_state='queued',spec_revision=2 where id='ab-smoke-one';
  perform * from public.cadence_claim_next_task('ab-smoke-p','codex','ABSMK-1','run-2');
  select * into strict followup from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-2','ab-worker','experiment-v1');
  if followup.arm <> initial.arm or followup.arm_config <> initial.arm_config then
    raise exception 'New attempt switched arms';
  end if;
  if (select spec_revision from public.experiment_assignments where task_id='ab-smoke-one') <> 1
    or (select spec_revision from public.experiment_attempts where workflow_run_id='run-2') <> 2 then
    raise exception 'Enrollment and claim revisions must remain distinct';
  end if;
  select count(*) into n from public.experiment_assignments where task_id='ab-smoke-one';
  if n<>1 or (select count(*) from public.experiment_attempts where task_id='ab-smoke-one')<>2
     or (select count(*) from public.experiment_attempts where task_id='ab-smoke-one' and execution_mode='unknown')<>2 then
    raise exception 'Assignment or attempt replay counts are wrong';
  end if;

  perform * from public.cadence_claim_next_task('ab-smoke-p','codex','ABSMK-3','run-3');
  select * into strict followup from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-three','run-3','ab-worker','experiment-v1');
  if followup.experiment_id<>'ab-rework' then raise exception 'Wrong phase enrollment'; end if;

  begin
    insert into public.agent_experiments (id,project_id,name,phase,arms,status,started_at)
      values ('ab-duplicate','ab-smoke-p','Duplicate','implement','{"A":{},"B":{}}','active',now());
    raise exception 'Second active experiment allowed within phase';
  exception when unique_violation then null;
  end;
  begin
    insert into public.agent_experiments (id,project_id,name,phase,arms)
      values ('ab-bad','ab-smoke-p','Bad arm','implement','{"A":{"model":"--help"},"B":{}}');
    raise exception 'Invalid arm allowed';
  exception when check_violation then null;
  end;
  begin
    update public.agent_experiments set arms='{"A":{},"B":{}}' where id='ab-impl';
    raise exception 'Active arm config editable';
  exception when raise_exception then
    if sqlerrm <> 'Activated experiment configuration is immutable' then raise; end if;
  end;

  update public.agent_experiments set status='stopped',stopped_at=now() where id='ab-impl';
  select * into strict replay from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-one','run-2','ab-worker','experiment-v1');
  if replay.arm <> initial.arm then raise exception 'Stopped experiment replay lost original arm'; end if;
  perform * from public.cadence_claim_next_task('ab-smoke-p','codex','ABSMK-2','run-4');
  if exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-two','run-4','ab-worker','experiment-v1')) then
    raise exception 'Stopped experiment enrolled a new task';
  end if;

  delete from public.api_tokens where id='ab-worker';
  if exists (select 1 from cadence_experiments_internal.assign_claim('ab-smoke-p','ab-smoke-three','run-3','ab-worker','experiment-v1'))
     or not exists (select 1 from public.experiment_attempts where workflow_run_id='run-3') then
    raise exception 'Revocation must stop assignment access without erasing history';
  end if;
end
$$;
rollback;
