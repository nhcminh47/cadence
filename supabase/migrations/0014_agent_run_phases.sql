-- Cadence's self-hosted migrator replays these files, so every operation is idempotent.
alter table public.agent_runs add column if not exists phase text
  check (phase in ('spec', 'plan', 'implement', 'rework', 'review', 'merge'));
alter table public.agent_runs add column if not exists attempt integer check (attempt > 0);
update public.agent_runs set phase = case bot_role
  when 'po' then 'spec' when 'ba' then 'spec' when 'sm' then 'plan'
  when 'bug-police' then 'review' when 'qc' then 'review' when 'tech-lead' then 'merge' end
where bot_role is not null and phase is null;
create index if not exists agent_runs_project_phase_finished_idx
  on public.agent_runs (project_id, phase, finished_at desc);

create or replace function public.cadence_claim_next_task(
  p_project_id text default null,
  p_agent_cli text default null,
  p_task_ref text default null,
  p_workflow_run_id text default null
)
returns table (task_id text, agent_cli text)
language plpgsql
as $$
declare
  v_task public.tasks%rowtype;
  v_assignee public.members%rowtype;
  v_cli text;
  v_agent_id text;
  v_phase text;
  v_attempt integer;
  v_now timestamptz := now();
begin
  if p_task_ref is not null then
    select t.* into v_task
      from public.tasks t
     where (lower(t.id) = lower(p_task_ref) or lower(t.key) = lower(p_task_ref))
       and t.pipeline_state not in ('claimed', 'running')
       and t.status <> 'done'
     for update skip locked;
  else
    select t.* into v_task
      from public.tasks t
      left join public.members m on m.id = t.assignee_id
     where t.pipeline_state = 'queued'
       and t.status <> 'done'
       and (p_project_id is null or t.project_id = p_project_id)
       and (p_agent_cli is null or m.cli_kind = p_agent_cli)
     order by t.created_at asc
     limit 1
     for update of t skip locked;
  end if;

  if not found then
    return;
  end if;

  select m.* into v_assignee from public.members m where m.id = v_task.assignee_id;

  v_cli := coalesce(
    p_agent_cli,
    case when v_assignee.kind = 'agent' then v_assignee.cli_kind end,
    'agy'
  );

  select m.id into v_agent_id
    from public.members m
   where m.kind = 'agent' and m.cli_kind = v_cli
   order by m.created_at
   limit 1;

  -- This is inside the same row lock as the claim. Unknown historical Dev phases stay null.
  v_phase := case when 'merge-conflict' = any(v_task.labels) or exists (
    select 1 from public.review_findings f where f.task_id = v_task.id and f.state = 'open'
  ) then 'rework' else 'implement' end;
  select count(*) + 1 into v_attempt from public.agent_runs r
    where r.task_id = v_task.id and r.bot_role is null;

  update public.tasks
     set assignee_id = coalesce(v_agent_id, assignee_id),
         status = 'in_progress',
         pipeline_state = 'running',
         completed_at = null,
         updated_at = v_now,
         last_agent_run = jsonb_build_object(
           'agentCli', v_cli,
           'startedAt', to_char(v_now at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'summary', 'Claimed by local n8n pipeline; executing CLI runner.',
           'phase', v_phase,
           'attempt', v_attempt,
           'workflowRunId', coalesce(p_workflow_run_id, 'n8n-' || substr(md5(random()::text), 1, 6))
         )
   where id = v_task.id;

  task_id := v_task.id;
  agent_cli := v_cli;
  return next;
end;
$$;

revoke execute on function public.cadence_claim_next_task(text, text, text, text) from public, anon, authenticated;
grant execute on function public.cadence_claim_next_task(text, text, text, text) to service_role;

notify pgrst, 'reload schema';
