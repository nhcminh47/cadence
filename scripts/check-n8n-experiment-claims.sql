-- Apply migrations through 0019 to a disposable database before running this fixture.
begin;
insert into public.projects(id,key,name) values ('ab-prot','ABPROT','Versioned worker'),('ab-wrong','ABWRON','Other project');
insert into public.tasks(id,project_id,key,title,status,pipeline_state) values
  ('ab-a','ab-prot','ABPROT-1','Task one','backlog','queued'),
  ('ab-b','ab-prot','ABPROT-2','Task two','backlog','queued'),
  ('ab-c','ab-prot','ABPROT-3','Task three','backlog','queued'),
  ('ab-d','ab-prot','ABPROT-4','Legacy task','backlog','queued');
insert into public.api_tokens(id,name,prefix,token_hash,agent_cli) values
  ('ab-n8n','fixture worker','fixture','workflow-fixture-a','n8n'),
  ('ab-n8n-two','different worker','fixture','workflow-fixture-b','n8n'),
  ('ab-config','not worker','fixture','workflow-fixture-c','all');
insert into public.experiment_worker_capabilities(project_id,token_id,capability) values
  ('ab-prot','ab-n8n','experiment-v1');
insert into public.agent_experiments(id,project_id,name,phase,arms,status,started_at) values
  ('ab-live','ab-prot','Preset comparison','implement',
   '{"A":{"agentCli":"codex","model":"a"},"B":{"agentCli":"codex","model":"b"}}','active',now());

do $$
declare
  c record;
  f record;
  orig_run text;
begin
  if has_function_privilege('anon','public.cadence_claim_experiment_task(text,text,text,text,text)','EXECUTE')
    or has_function_privilege('authenticated','public.cadence_finish_experiment_task(text,text,text,text,integer,text,jsonb,text,text,text,text,numeric)','EXECUTE') then
    raise exception 'Unexpected Experiment RPC grants';
  end if;
  if exists (select 1 from public.cadence_claim_experiment_task('ab-wrong','ab-a','run-a','ab-n8n','codex')) then
    raise exception 'Wrong project authorized a claim';
  end if;
  begin
    perform public.cadence_claim_experiment_task('ab-prot','ab-a','run-a','ab-config','codex');
    raise exception 'Non-n8n token accepted';
  exception when insufficient_privilege then null;
  end;
  select * into strict c from public.cadence_claim_experiment_task('ab-prot','ab-a','run-a','ab-n8n','codex');
  if c.agent_cli <> 'codex' or c.experiment_worker->>'workflowRunId' <> 'run-a'
     or c.experiment_worker ? 'arm' or c.experiment_worker ? 'experimentId'
     or (select last_agent_run->'experimentClaim' from public.tasks where id='ab-a') <> 'true'::jsonb then
    raise exception 'Incorrect claim contract %', c;
  end if;
  begin
    update public.tasks set last_agent_run=last_agent_run-'experimentClaim' where id='ab-a';
    raise exception 'Legacy progress stripped an open marker';
  exception when object_not_in_prerequisite_state then null;
  end;
  begin
    update public.tasks set last_agent_run=last_agent_run || '{"workflowRunId":"other"}'::jsonb where id='ab-a';
    raise exception 'Legacy progress changed an open claim ID';
  exception when object_not_in_prerequisite_state then null;
  end;
  begin
    update public.tasks set pipeline_state='completed',status='in_review' where id='ab-a';
    raise exception 'Legacy completion bypassed an open receipt';
  exception when object_not_in_prerequisite_state then null;
  end;
  begin
    update public.tasks set status='in_review' where id='ab-a';
    raise exception 'Legacy status patch moved an open task';
  exception when object_not_in_prerequisite_state then null;
  end;
  begin
    update public.tasks set pipeline_state='running',last_agent_run='{"experimentClaim":true,"workflowRunId":"fake"}'::jsonb
    where id='ab-b';
    raise exception 'Legacy progress forged a marker without a receipt';
  exception when object_not_in_prerequisite_state then null;
  end;
  update public.tasks set title='Safe edit while working' where id='ab-a';
  begin
    perform public.cadence_finish_experiment_task('ab-a','run-a','ab-n8n-two','succeeded',0,'applied');
    raise exception 'Other worker could complete the claim';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.cadence_finish_experiment_task('ab-b','run-a','ab-n8n','succeeded',0,'fallback');
    raise exception 'Different task received the callback';
  exception when invalid_parameter_value then null;
  end;
  select * into strict f from public.cadence_finish_experiment_task('ab-a','run-a','ab-n8n','succeeded',0,'applied',
    '{"inputTokens":12,"outputTokens":3,"model":"a"}', 'agent/ABPROT-1', null, 'summary','codex');
  if f.duplicate or f.execution_mode <> 'applied' then raise exception 'Expected measured mode: %',f; end if;
  orig_run := f.run_id;
  if (select mode.execution_mode from public.experiment_attempts mode where mode.agent_run_id = orig_run) <> 'applied'
     or not exists (select 1 from public.run_tasks where run_id=orig_run and task_id='ab-a' and basis='exact')
     or (select status from public.tasks where id='ab-a') <> 'in_review' then
    raise exception 'Completion did not atomically link the attempt, charge and task';
  end if;
  select * into strict f from public.cadence_finish_experiment_task('ab-a','run-a','ab-n8n','succeeded',0,'fallback','{}');
  if not f.duplicate or f.run_id <> orig_run or f.execution_mode <> 'applied' then
    raise exception 'Retry replaced immutable completion';
  end if;
  if (select count(*) from public.agent_runs where workflow_run_id='run-a') <> 1 then
    raise exception 'Duplicate report double charged';
  end if;

  perform public.cadence_claim_experiment_task('ab-prot','ab-b','run-b','ab-n8n','codex');
  select * into strict f from public.cadence_finish_experiment_task('ab-b','run-b','ab-n8n','skipped',75,'unknown');
  if f.run_id is not null or f.duplicate or (select pipeline_state from public.tasks where id='ab-b') <> 'queued' then
    raise exception 'No-launch skip consumed a run or failed to requeue';
  end if;
  if exists(select 1 from public.cadence_claim_experiment_task('ab-prot','ab-b','run-b','ab-n8n','codex')) then
    raise exception 'Completed workflow ID re-launched a task';
  end if;
  perform public.cadence_claim_experiment_task('ab-prot','ab-b','run-b2','ab-n8n','codex');
  select * into strict f from public.cadence_finish_experiment_task('ab-b','run-b','ab-n8n','failed',1,'unknown');
  if not f.duplicate or (select last_agent_run->>'workflowRunId' from public.tasks where id='ab-b') <> 'run-b2'
     or (select pipeline_state from public.tasks where id='ab-b') <> 'running' then
    raise exception 'Late duplicate mutated a newer claim';
  end if;

  perform public.cadence_claim_experiment_task('ab-prot','ab-c','run-c','ab-n8n','codex');
  select * into strict f from public.cadence_finish_experiment_task('ab-c','run-c','ab-n8n','succeeded',0,'applied',
    '{}',null,null,null,'grok');
  if f.execution_mode <> 'unknown' then raise exception 'Conflicting CLI was treated as an applied variant'; end if;

  select * into strict c from public.cadence_claim_experiment_task('ab-prot','ab-d','run-d','ab-n8n-two','codex');
  if c.experiment_worker is not null or exists (select 1 from public.experiment_attempts where workflow_run_id='run-d') then
    raise exception 'Unregistered worker was enrolled';
  end if;
end
$$;
rollback;
