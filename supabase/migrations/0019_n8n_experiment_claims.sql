-- Explicit versioned n8n entry points for experimental claims. Existing polling, manual
-- and cost-protected claim RPCs are all unchanged. Do not use this entry point to bypass a
-- cost gate: deployments with cost protection choose the cost protocol instead.
alter table public.experiment_attempts add column if not exists finished_at timestamptz;
create unique index if not exists experiment_attempts_one_open_per_task
  on public.experiment_attempts(project_id,task_id) where finished_at is null;

-- Defense in depth for legacy task patches/progress, even when a caller reports no marker.
-- The finish RPC first closes the receipt in this transaction, then moves the task.
create or replace function cadence_experiments_internal.guard_open_claim()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
declare
  v_receipt public.experiment_attempts%rowtype;
begin
  if tg_op = 'UPDATE' then
    select q.* into v_receipt from public.experiment_attempts q
      where q.project_id=old.project_id and q.task_id=old.id and q.finished_at is null;
    if found and (
      new.project_id is distinct from old.project_id or new.id is distinct from old.id
      or new.pipeline_state <> 'running' or new.status is distinct from old.status
      or new.last_agent_run->>'workflowRunId' is distinct from v_receipt.workflow_run_id
      or new.last_agent_run->'experimentClaim' is distinct from 'true'::jsonb
      or new.last_agent_run->'phase' is distinct from old.last_agent_run->'phase'
      or new.last_agent_run->'attempt' is distinct from old.last_agent_run->'attempt'
      or new.last_agent_run->'startedAt' is distinct from old.last_agent_run->'startedAt'
      or new.last_agent_run->'agentCli' is distinct from old.last_agent_run->'agentCli'
    ) then raise exception 'Open experiment requires atomic completion' using errcode='55000'; end if;
  end if;
  if new.pipeline_state='running' and new.last_agent_run->'experimentClaim' = 'true'::jsonb
    and not exists (
      select 1 from public.experiment_attempts q where q.project_id=new.project_id and q.task_id=new.id
        and q.workflow_run_id=new.last_agent_run->>'workflowRunId' and q.finished_at is null
    ) then raise exception 'Experiment marker requires an open receipt' using errcode='55000'; end if;
  return new;
end
$$;
revoke all on function cadence_experiments_internal.guard_open_claim() from public, anon, authenticated;
grant execute on function cadence_experiments_internal.guard_open_claim() to service_role;
drop trigger if exists cadence_guard_open_experiment_claim on public.tasks;
create trigger cadence_guard_open_experiment_claim
  before insert or update of id,project_id,pipeline_state,status,last_agent_run on public.tasks
  for each row execute function cadence_experiments_internal.guard_open_claim();


create or replace function public.cadence_claim_experiment_task(
  p_project_id text, p_task_id text, p_workflow_run_id text, p_verified_n8n_token_id text, p_agent_cli text default null
)
returns table(task_id text, agent_cli text, experiment_worker jsonb)
language plpgsql security invoker set search_path = ''
as $$
declare
  v_claim record;
  v_assignment record;
begin
  -- The server derives token ID from a successfully authenticated database token.
  if p_workflow_run_id is null or p_workflow_run_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$'
     or not exists (
       select 1 from public.api_tokens t where t.id = p_verified_n8n_token_id and t.agent_cli = 'n8n'
     ) then
    raise exception 'Experiment claim requires a verified n8n credential and workflow ID' using errcode='42501';
  end if;

  -- Named legacy claim ignores its project parameter. Establish project and target scope
  -- while holding the task row lock before invoking it. The SQL cost guard, when installed,
  -- still runs on the task update below.
  perform t.id from public.tasks t
    where t.id = p_task_id and t.project_id = p_project_id and t.pipeline_state = 'queued'
      and t.type <> 'epic' and t.status not in ('ready_to_release','done')
      and not (t.labels && array['over-budget','rework-cap'])
    for update skip locked;
  if not found then return; end if;
  if exists (
    select 1 from public.experiment_attempts a where a.project_id=p_project_id
      and a.worker_token_id=p_verified_n8n_token_id and a.workflow_run_id=p_workflow_run_id
  ) then return; end if;

  select * into v_claim from public.cadence_claim_next_task(p_project_id,p_agent_cli,p_task_id,p_workflow_run_id);
  if not found then return; end if;

  select * into v_assignment from cadence_experiments_internal.assign_claim(
    p_project_id,p_task_id,p_workflow_run_id,p_verified_n8n_token_id,'experiment-v1'
  );
  if found then
    update public.tasks as t
      set last_agent_run = t.last_agent_run || '{"experimentClaim":true}'::jsonb
      where t.id = p_task_id;
    experiment_worker := pg_catalog.jsonb_build_object('workflowRunId',p_workflow_run_id,'armConfig',v_assignment.arm_config);
  end if;
  task_id := v_claim.task_id;
  agent_cli := v_claim.agent_cli;
  return next;
end
$$;

create or replace function public.cadence_finish_experiment_task(
  p_task_id text, p_workflow_run_id text, p_verified_n8n_token_id text,
  p_outcome text, p_exit_code integer, p_execution_mode text default 'unknown',
  p_metrics jsonb default '{}'::jsonb, p_repo_branch text default null, p_pr_url text default null,
  p_summary text default null, p_actual_cli text default null, p_est_cost_usd numeric default null
)
returns table(task_id text, run_id text, duplicate boolean, execution_mode text)
language plpgsql security invoker set search_path = ''
as $$
declare
  t public.tasks%rowtype;
  a public.experiment_attempts%rowtype;
  v_config jsonb;
  v_mode text;
  v_cli text;
  v_run_id text;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if not exists (
    select 1 from public.api_tokens tok where tok.id = p_verified_n8n_token_id and tok.agent_cli = 'n8n'
  ) then
    raise exception 'Experiment completion requires a verified n8n credential' using errcode='42501';
  end if;
  select * into t from public.tasks q where q.id = p_task_id for update;
  if not found then raise exception 'Unknown experiment task' using errcode='22023'; end if;
  select * into a from public.experiment_attempts r
    where r.project_id = t.project_id and r.task_id = t.id and r.worker_token_id = p_verified_n8n_token_id
      and r.workflow_run_id = p_workflow_run_id for update;
  if not found then raise exception 'Experiment completion does not match a claim' using errcode='22023'; end if;
  if a.finished_at is not null then
    task_id := t.id; run_id := a.agent_run_id; duplicate := true; execution_mode := a.execution_mode;
    return next; return;
  end if;
  if t.pipeline_state <> 'running' or t.last_agent_run->>'workflowRunId' is distinct from p_workflow_run_id
     or t.last_agent_run->'experimentClaim' is distinct from 'true'::jsonb then
    raise exception 'Experiment completion is not the active claim' using errcode='22023';
  end if;
  if p_outcome is null or p_outcome not in ('succeeded','failed','skipped')
     or p_execution_mode is null or p_execution_mode not in ('unknown','applied','fallback')
     or pg_catalog.jsonb_typeof(p_metrics) is distinct from 'object'
     or (p_outcome = 'skipped' and
          (p_exit_code is distinct from 75 or p_execution_mode <> 'unknown' or p_metrics <> '{}'::jsonb)) then
    raise exception 'Invalid experiment completion' using errcode='22023';
  end if;
  v_cli := coalesce(p_actual_cli,t.last_agent_run->>'agentCli');
  if v_cli is null or v_cli not in ('codex','claude-code','agy','grok') then
    raise exception 'Invalid experiment execution CLI' using errcode='22023';
  end if;

  select q.arm_config into strict v_config from public.experiment_assignments q
    where q.experiment_id = a.experiment_id and q.task_id = t.id and q.project_id = t.project_id;
  v_mode := p_execution_mode;
  -- Conflicting execution data is not proof that the assigned arm ran; preserve actual
  -- outcome and usage without adding a misattributed model sample to the report.
  if v_mode = 'applied' and (v_config->>'agentCli' is not null and p_actual_cli is distinct from v_config->>'agentCli') then
    v_mode := 'unknown';
  end if;

  if p_outcome <> 'skipped' then
    v_run_id := 'run-ab-' || pg_catalog.gen_random_uuid()::text;
    insert into public.agent_runs (
      id, project_id, task_id, task_key, agent_cli, outcome, exit_code, workflow_run_id, branch, phase, attempt,
      started_at, finished_at, model, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens,
      cost_usd, est_cost_usd, duration_ms, num_turns, orchestrated, agent_account, failure_reason
    ) values (
      v_run_id,t.project_id,t.id,t.key,v_cli,p_outcome,p_exit_code,a.workflow_run_id,pg_catalog.left(p_repo_branch,100),
      t.last_agent_run->>'phase',(t.last_agent_run->>'attempt')::integer,a.claimed_at,v_now,pg_catalog.left(p_metrics->>'model',120),
      (p_metrics->>'inputTokens')::bigint,(p_metrics->>'cachedInputTokens')::bigint,(p_metrics->>'outputTokens')::bigint,
      (p_metrics->>'reasoningTokens')::bigint,(p_metrics->>'totalTokens')::bigint,(p_metrics->>'costUsd')::numeric,p_est_cost_usd,
      coalesce((p_metrics->>'durationMs')::bigint,greatest(0,pg_catalog.round(extract(epoch from v_now-a.claimed_at)*1000))::bigint),
      (p_metrics->>'numTurns')::integer,coalesce((p_metrics->>'orchestrated')::boolean,false),
      pg_catalog.left(p_metrics->>'agentAccount',32),case when p_outcome='failed' then pg_catalog.left(p_metrics->>'failureReason',40) end
    );
  end if;

  update public.experiment_attempts q set finished_at=v_now,agent_run_id=v_run_id,execution_mode=v_mode
    where q.project_id=a.project_id and q.worker_token_id=a.worker_token_id and q.workflow_run_id=a.workflow_run_id;
  update public.tasks q set
    pipeline_state = case p_outcome when 'succeeded' then 'completed' when 'skipped' then 'queued' else 'failed' end,
    status = case when p_outcome='succeeded' then 'in_review' else q.status end,
    repo_branch = coalesce(nullif(pg_catalog.left(p_repo_branch,100),''),q.repo_branch),
    pr_url = coalesce(nullif(pg_catalog.left(p_pr_url,500),''),q.pr_url),
    updated_at = v_now,
    last_agent_run = q.last_agent_run || pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'agentCli',v_cli,'finishedAt',v_now,'summary',pg_catalog.left(p_summary,600),'exitCode',p_exit_code,'usage',p_metrics
    ))
    where q.id=t.id;
  task_id := t.id; run_id := v_run_id; duplicate := false; execution_mode := v_mode; return next;
end
$$;

revoke all on function public.cadence_claim_experiment_task(text,text,text,text,text),
  public.cadence_finish_experiment_task(text,text,text,text,integer,text,jsonb,text,text,text,text,numeric)
  from public, anon, authenticated;
grant execute on function public.cadence_claim_experiment_task(text,text,text,text,text),
  public.cadence_finish_experiment_task(text,text,text,text,integer,text,jsonb,text,text,text,text,numeric)
  to service_role;

notify pgrst, 'reload schema';
