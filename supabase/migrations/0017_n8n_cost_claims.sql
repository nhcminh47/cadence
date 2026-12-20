-- Keep accounting opt-in. Existing n8n claims stay unchanged unless their project explicitly enables this protocol.
alter table public.projects
  add column if not exists limits jsonb,
  add column if not exists cost_limits_active boolean not null default false,
  add column if not exists cost_limits_since timestamptz;
alter table public.tasks add column if not exists limit_baseline jsonb;

create table if not exists public.cost_claims (
  id uuid primary key,
  project_id text not null references public.projects (id) on delete cascade,
  task_id text not null references public.tasks (id) on delete cascade,
  epic_id text,
  worker_token_id text not null,
  workflow_run_id text not null check (char_length(workflow_run_id) between 1 and 60),
  agent_cli text not null,
  phase text not null check (phase in ('implement', 'rework')),
  attempt integer not null check (attempt > 0),
  claimed_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  result_run_id text,
  unique (task_id, workflow_run_id)
);
create unique index if not exists cadence_cost_one_claim_per_task
  on public.cost_claims (task_id) where finished_at is null;
create index if not exists cadence_cost_open_epic_claims
  on public.cost_claims (project_id, epic_id) where finished_at is null;
alter table public.cost_claims enable row level security;
revoke all on public.cost_claims from public, anon, authenticated;
grant select, insert, update, delete on public.cost_claims to service_role;

alter table public.agent_runs
  add column if not exists cost_claim_id uuid references public.cost_claims (id) on delete set null;
create unique index if not exists cadence_run_one_per_cost_claim on public.agent_runs (cost_claim_id)
  where cost_claim_id is not null;

create or replace function public.cadence_set_cost_limits(p_project_id text, p_limits jsonb, p_active boolean)
returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  v_project public.projects%rowtype;
  v_key text;
  v_value jsonb;
  v_n numeric;
begin
  select * into v_project from public.projects where id = p_project_id for update;
  if not found or p_active is null then raise exception 'Invalid project or limits mode'; end if;
  if p_limits is not null and jsonb_typeof(p_limits) <> 'object' then raise exception 'Limits must be an object'; end if;
  if p_active and (p_limits is null or not exists (
    select from jsonb_each(p_limits) e where e.key <> 'warnAt' and e.value <> 'null'::jsonb
  )) then raise exception 'At least one cost or rework limit is required'; end if;
  for v_key, v_value in select * from jsonb_each(coalesce(p_limits, '{}'::jsonb)) loop
    if v_key not in ('ticketTokens', 'ticketUsd', 'epicTokens', 'epicUsd', 'maxReworkRounds', 'warnAt') then
      raise exception 'Unknown limit field: %', v_key;
    end if;
    if v_value = 'null'::jsonb then continue; end if;
    if jsonb_typeof(v_value) <> 'number' then raise exception 'Non-numeric limit: %', v_key; end if;
    v_n := v_value::text::numeric;
    if (v_key in ('ticketTokens', 'epicTokens') and (v_n <> trunc(v_n) or v_n < 1 or v_n > 1e12))
      or (v_key in ('ticketUsd', 'epicUsd') and (v_n <> round(v_n, 2) or v_n < 0.01 or v_n > 1e6))
      or (v_key = 'maxReworkRounds' and (v_n <> trunc(v_n) or v_n < 0 or v_n > 100))
      or (v_key = 'warnAt' and (v_n <= 0 or v_n >= 1)) then
      raise exception 'Out of range limit: %', v_key;
    end if;
  end loop;
  if v_project.cost_limits_active is distinct from p_active and exists (
    select from public.tasks where project_id = p_project_id and pipeline_state in ('claimed', 'running')
  ) then raise exception 'Finish active runs before changing cost enforcement mode'; end if;
  update public.projects set limits = p_limits, cost_limits_active = p_active,
    cost_limits_since = case when p_active and not v_project.cost_limits_active then clock_timestamp()
                            when p_active then v_project.cost_limits_since else null end
  where id = p_project_id;
end;
$$;

-- Legacy/direct code cannot mark a protected project running or finalize consequences without a receipt.
-- This is also a backstop for other task update routes, not just the normal v1 claim RPC.
create or replace function public.cadence_guard_cost_claim_transition()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
declare v_active boolean;
begin
  if tg_op = 'INSERT' then
    if new.pipeline_state not in ('claimed', 'running') then return new; end if;
  else
    if new.pipeline_state not in ('claimed', 'running') and old.pipeline_state not in ('claimed', 'running') then
      return new;
    end if;
    if old.pipeline_state is not distinct from new.pipeline_state and
      old.last_agent_run->>'costClaimId' is not distinct from new.last_agent_run->>'costClaimId' and
      old.last_agent_run->>'workflowRunId' is not distinct from new.last_agent_run->>'workflowRunId' then
      return new;
    end if;
  end if;
  select p.cost_limits_active into v_active from public.projects p where p.id = new.project_id for share;
  if not coalesce(v_active, false) then return new; end if;
  if new.pipeline_state in ('claimed', 'running') and not exists (
    select from public.cost_claims c where c.task_id = new.id and c.project_id = new.project_id
      and c.id::text = new.last_agent_run->>'costClaimId'
      and c.workflow_run_id = new.last_agent_run->>'workflowRunId' and c.finished_at is null
  ) then raise exception 'Protected task requires verified cost claim'; end if;
  if tg_op = 'UPDATE' and old.pipeline_state in ('claimed', 'running') and new.pipeline_state not in ('claimed', 'running') and not exists (
    select from public.cost_claims c where c.task_id = old.id and c.project_id = old.project_id
      and c.id::text = old.last_agent_run->>'costClaimId'
      and c.workflow_run_id = old.last_agent_run->>'workflowRunId' and c.finished_at is not null
  ) then raise exception 'Protected task requires verified cost completion'; end if;
  return new;
end;
$$;
drop trigger if exists cadence_guard_cost_claim_transition on public.tasks;
create trigger cadence_guard_cost_claim_transition before insert or update of pipeline_state, last_agent_run on public.tasks
for each row execute function public.cadence_guard_cost_claim_transition();

-- The v1 RPC continues to walk uncapped projects only. Caller should use v2 for protected work.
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
       and not exists (select from public.projects p where p.id = t.project_id and p.cost_limits_active)
     for update skip locked;
  else
    select t.* into v_task
      from public.tasks t
      left join public.members m on m.id = t.assignee_id
     where t.pipeline_state = 'queued'
       and t.status <> 'done'
       and not exists (select from public.projects p where p.id = t.project_id and p.cost_limits_active)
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



-- Cost totals are exact links from the current protection window with measured, owner-bound receipts.
-- Review cost participates only when 0016's verified review finalizer bound the run.
create or replace function public.cadence_cost_limit_usage(p_project_id text, p_task_ids text[], p_since timestamptz)
returns table (tokens numeric, usd numeric, missing_tokens bigint, missing_usd bigint)
language sql stable security invoker set search_path = ''
as $$
  select coalesce(sum((greatest(0, coalesce(r.input_tokens, 0) - coalesce(r.cached_input_tokens, 0))
                       + coalesce(r.output_tokens, 0)) * link.share), 0),
         coalesce(sum(coalesce(r.cost_usd, r.est_cost_usd) * link.share), 0),
         count(distinct r.id) filter (where r.input_tokens is null or r.output_tokens is null),
         count(distinct r.id) filter (where r.cost_usd is null and r.est_cost_usd is null)
  from public.run_tasks link
  join public.agent_runs r on r.id = link.run_id and r.project_id = p_project_id
  join public.tasks t on t.id = link.task_id and t.project_id = p_project_id
  where link.basis = 'exact' and link.task_id = any(p_task_ids) and r.finished_at >= p_since
    and (r.cost_claim_id is not null or (r.bot_role in ('bug-police', 'qc') and exists (
      select from public.task_reviews review where review.cost_agent_run_id = r.id and review.project_id = p_project_id
    )));
$$;

create or replace function public.cadence_cost_rework_rounds(p_task_id text, p_since timestamptz)
returns bigint
language sql stable security invoker set search_path = ''
as $$
  with ordered as (
    select review.created_at, review.commit_sha,
      lag(review.created_at) over (order by review.created_at, review.id) as prev_at,
      lag(review.commit_sha) over (order by review.created_at, review.id) as prev_commit
    from public.task_reviews review
    where review.task_id = p_task_id and review.verdict = 'fail' and review.created_at >= p_since
  )
  select count(*) from ordered o
  where o.prev_at is null or (o.prev_commit <> '' and o.commit_sha <> '' and o.prev_commit <> o.commit_sha)
     or exists (select from public.agent_runs r where r.task_id = p_task_id
       and r.bot_role is null and r.outcome = 'succeeded' and r.cost_claim_id is not null
       and r.finished_at > o.prev_at and r.finished_at <= o.created_at);
$$;

-- Trusted workspace controller calls this only when a human explicitly removes the budget label.
create or replace function public.cadence_reset_cost_baseline(p_task_id text)
returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  t public.tasks%rowtype;
  p public.projects%rowtype;
  v_ticket record;
  v_epic record;
  v_epic_ids text[];
begin
  select * into t from public.tasks where id = p_task_id for update;
  if not found then raise exception 'Unknown protected task'; end if;
  select * into p from public.projects where id = t.project_id for update;
  if not p.cost_limits_active then
    update public.tasks set labels = array_remove(array_remove(labels,'over-budget'),'rework-cap'),
      updated_at = clock_timestamp(), limit_baseline = null where id = t.id;
    return;
  end if;
  select * into v_ticket from public.cadence_cost_limit_usage(t.project_id,array[t.id],p.cost_limits_since);
  select array_agg(child.id) into v_epic_ids from public.tasks child
     where child.project_id = t.project_id and child.parent_id = t.parent_id and child.type <> 'epic';
  select * into v_epic from public.cadence_cost_limit_usage(t.project_id,v_epic_ids,p.cost_limits_since);
  update public.tasks set labels = array_remove(array_remove(labels,'over-budget'),'rework-cap'),
    updated_at = clock_timestamp(), limit_baseline = jsonb_build_object(
      'since', p.cost_limits_since,
      'tokens', v_ticket.tokens, 'usd', v_ticket.usd, 'epicTokens', v_epic.tokens, 'epicUsd', v_epic.usd,
      'rounds', public.cadence_cost_rework_rounds(t.id,p.cost_limits_since)
    ) where id = t.id;
end;
$$;

create or replace function public.cadence_claim_costed_task(
  p_task_ref text, p_workflow_run_id text, p_claim_id uuid, p_worker_token_id text, p_agent_cli text default null
)
returns table (task_id text, agent_cli text, claim_id uuid, blocked text)
language plpgsql security invoker set search_path = ''
as $$
declare
  t public.tasks%rowtype;
  p public.projects%rowtype;
  v_cli text;
  v_member text;
  v_phase text;
  v_attempt integer;
  v_window timestamptz;
  v_baseline jsonb := '{}'::jsonb;
  v_epic_ids text[];
  v_ticket record;
  v_epic record;
  v_reason text;
  v_now timestamptz := clock_timestamp();
begin
  if not exists (select from public.api_tokens tok where tok.id = p_worker_token_id and tok.agent_cli = 'n8n') then
    raise exception 'Protected claims require a live n8n worker credential'; end if;
  if p_claim_id is null or nullif(trim(p_workflow_run_id), '') is null or length(p_workflow_run_id) > 60 then
    raise exception 'Cost claim requires claim ID and workflow run ID';
  end if;
  select tasks.* into t from public.tasks tasks
  where lower(tasks.id) = lower(p_task_ref) or lower(tasks.key) = lower(p_task_ref)
  for update;
  if not found then return; end if;
  select * into p from public.projects where id = t.project_id for update;
  v_window := p.cost_limits_since;
  if not p.cost_limits_active or v_window is null then
    blocked := 'cost-protocol-disabled'; return next; return;
  end if;
  if (t.limit_baseline->>'since')::timestamptz = v_window then v_baseline := t.limit_baseline; end if;
  task_id := t.id;
  if t.type = 'epic' or t.pipeline_state <> 'queued' or t.status in ('ready_to_release', 'done') then
    blocked := 'not-queued'; return next; return;
  end if;
  if exists (select from public.cost_claims c where c.id = p_claim_id or
      (c.task_id = t.id and (c.workflow_run_id = p_workflow_run_id or c.finished_at is null))) then
    blocked := 'claim-already-seen'; return next; return;
  end if;
  if 'over-budget' = any(t.labels) or 'rework-cap' = any(t.labels) then
    blocked := 'limit-label'; return next; return;
  end if;

  select * into v_ticket from public.cadence_cost_limit_usage(t.project_id, array[t.id], v_window);
  if (p.limits->>'ticketTokens') is not null then
    if v_ticket.missing_tokens > 0 then v_reason := 'unmeasured-ticket-tokens';
    elsif greatest(0, v_ticket.tokens - coalesce((v_baseline->>'tokens')::numeric, 0)) >=
        (p.limits->>'ticketTokens')::numeric then v_reason := 'ticket-tokens'; end if;
  end if;
  if v_reason is null and (p.limits->>'ticketUsd') is not null then
    if v_ticket.missing_usd > 0 then v_reason := 'unpriced-ticket';
    elsif greatest(0, v_ticket.usd - coalesce((v_baseline->>'usd')::numeric, 0)) >=
        (p.limits->>'ticketUsd')::numeric then v_reason := 'ticket-usd'; end if;
  end if;
  if v_reason is null and t.parent_id is not null and
      ((p.limits->>'epicTokens') is not null or (p.limits->>'epicUsd') is not null) then
    -- Project lock serializes claim vs finish. No second in-flight sibling is allowed while
    -- the budget cannot yet know actual spend of the first. This is a start gate, not a live quota.
    if exists (select from public.cost_claims c where c.project_id = t.project_id
         and c.epic_id = t.parent_id and c.finished_at is null) then
      blocked := 'epic-spend-in-flight'; return next; return;
    end if;
    select array_agg(child.id) into v_epic_ids from public.tasks child
      where child.project_id = t.project_id and child.parent_id = t.parent_id and child.type <> 'epic';
    select * into v_epic from public.cadence_cost_limit_usage(t.project_id, v_epic_ids, v_window);
    if (p.limits->>'epicTokens') is not null then
      if v_epic.missing_tokens > 0 then v_reason := 'unmeasured-epic-tokens';
      elsif greatest(0, v_epic.tokens - coalesce((v_baseline->>'epicTokens')::numeric, 0)) >=
          (p.limits->>'epicTokens')::numeric then v_reason := 'epic-tokens'; end if;
    end if;
    if v_reason is null and (p.limits->>'epicUsd') is not null then
      if v_epic.missing_usd > 0 then v_reason := 'unpriced-epic';
      elsif greatest(0, v_epic.usd - coalesce((v_baseline->>'epicUsd')::numeric, 0)) >=
          (p.limits->>'epicUsd')::numeric then v_reason := 'epic-usd'; end if;
    end if;
  end if;
  if v_reason is null and (p.limits->>'maxReworkRounds') is not null and
      public.cadence_cost_rework_rounds(t.id, v_window) - coalesce((v_baseline->>'rounds')::numeric, 0) >
      (p.limits->>'maxReworkRounds')::numeric then v_reason := 'rework-rounds'; end if;
  if v_reason is not null then
    if v_reason in ('ticket-tokens', 'ticket-usd', 'epic-tokens', 'epic-usd', 'rework-rounds') then
      update public.tasks set labels = array_append(labels, case when v_reason = 'rework-rounds'
        then 'rework-cap' else 'over-budget' end), updated_at = v_now where id = t.id;
    end if;
    blocked := v_reason; return next; return;
  end if;
  v_cli := coalesce(p_agent_cli, (select m.cli_kind from public.members m where m.id = t.assignee_id and m.kind = 'agent'), 'agy');
  if v_cli not in ('codex', 'claude-code', 'agy', 'grok') then raise exception 'Invalid cost claim CLI'; end if;
  select m.id into v_member from public.members m where m.kind = 'agent' and m.cli_kind = v_cli order by m.created_at limit 1;
  v_phase := case when 'merge-conflict' = any(t.labels) or exists (
    select from public.review_findings f where f.task_id = t.id and f.state = 'open') then 'rework' else 'implement' end;
  select count(*) + 1 into v_attempt from public.agent_runs r where r.task_id = t.id and r.bot_role is null;
  insert into public.cost_claims (id, project_id, task_id, epic_id, worker_token_id, workflow_run_id, agent_cli, phase, attempt, claimed_at)
    values (p_claim_id, t.project_id, t.id, t.parent_id, p_worker_token_id, p_workflow_run_id, v_cli, v_phase, v_attempt, v_now);
  update public.tasks set assignee_id = coalesce(v_member, assignee_id), status = 'in_progress',
    pipeline_state = 'running', completed_at = null, updated_at = v_now,
    last_agent_run = jsonb_build_object('agentCli', v_cli, 'startedAt', v_now, 'phase', v_phase,
      'attempt', v_attempt, 'workflowRunId', p_workflow_run_id, 'costClaimId', p_claim_id)
    where id = t.id;
  agent_cli := v_cli; claim_id := p_claim_id; return next;
end;
$$;

-- Bind completion to (task, claim UUID, workflow identifier) before any write. Completion, telemetry,
-- attribution trigger, transition trigger and claim receipt all commit or roll back together.
create or replace function public.cadence_finish_costed_task(
  p_task_id text, p_claim_id uuid, p_workflow_run_id text, p_worker_token_id text, p_outcome text,
  p_exit_code integer, p_metrics jsonb default '{}'::jsonb,
  p_repo_branch text default null, p_summary text default null, p_actual_cli text default null,
  p_est_cost_usd numeric default null
)
returns table (task_id text, run_id text, duplicate boolean)
language plpgsql security invoker set search_path = ''
as $$
declare
  t public.tasks%rowtype;
  c public.cost_claims%rowtype;
  v_run_id text;
  v_cli text;
  v_member text;
  v_now timestamptz := clock_timestamp();
begin
  if not exists (select from public.api_tokens tok where tok.id = p_worker_token_id and tok.agent_cli = 'n8n') then
    raise exception 'Protected completion requires a live n8n worker credential'; end if;
  select * into t from public.tasks where id = p_task_id for update;
  if not found then raise exception 'Unknown protected task'; end if;
  perform id from public.projects where id = t.project_id for update;
  select v.* into c from public.cost_claims v where v.id = p_claim_id and v.task_id = t.id
    and v.project_id = t.project_id and v.worker_token_id = p_worker_token_id
    and v.workflow_run_id = p_workflow_run_id for update;
  if not found then raise exception 'Cost completion does not match a claim'; end if;
  if c.finished_at is not null then
    task_id := t.id; run_id := c.result_run_id; duplicate := true; return next; return;
  end if;
  if t.pipeline_state not in ('claimed', 'running') or
    t.last_agent_run->>'costClaimId' is distinct from c.id::text then
    raise exception 'Cost completion is not the active claim';
  end if;
  if p_outcome is null or p_outcome not in ('succeeded', 'failed', 'skipped') or
    p_metrics is null or jsonb_typeof(p_metrics) <> 'object' or
    (p_outcome = 'skipped' and (p_exit_code is distinct from 75 or p_metrics <> '{}'::jsonb)) then
    raise exception 'Invalid protected run outcome';
  end if;
  v_cli := coalesce(p_actual_cli, c.agent_cli);
  if v_cli not in ('codex', 'claude-code', 'agy', 'grok') then raise exception 'Invalid completion CLI'; end if;
  select m.id into v_member from public.members m where m.kind = 'agent' and m.cli_kind = v_cli order by m.created_at limit 1;
  if p_outcome <> 'skipped' then
    v_run_id := 'run-' || c.id::text;
    insert into public.agent_runs (id, project_id, task_id, task_key, agent_cli, outcome,
      exit_code, workflow_run_id, branch, phase, attempt, cost_claim_id, started_at, finished_at,
      model, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens,
      cost_usd, est_cost_usd, duration_ms, num_turns, orchestrated, agent_account, failure_reason)
    values (v_run_id, t.project_id, t.id, t.key, v_cli, p_outcome, p_exit_code, c.workflow_run_id, left(p_repo_branch,100),
      c.phase, c.attempt, c.id, c.claimed_at, v_now, left(p_metrics->>'model',120),
      (p_metrics->>'inputTokens')::bigint, (p_metrics->>'cachedInputTokens')::bigint,
      (p_metrics->>'outputTokens')::bigint, (p_metrics->>'reasoningTokens')::bigint, (p_metrics->>'totalTokens')::bigint,
      (p_metrics->>'costUsd')::numeric, p_est_cost_usd,
      coalesce((p_metrics->>'durationMs')::bigint, greatest(0, round(extract(epoch from v_now - c.claimed_at) * 1000))::bigint),
      (p_metrics->>'numTurns')::integer, coalesce((p_metrics->>'orchestrated')::boolean, false),
      left(p_metrics->>'agentAccount', 100), case when p_outcome = 'failed' then left(p_metrics->>'failureReason',40) end);
  end if;
  update public.cost_claims set finished_at = v_now, result_run_id = v_run_id where id = c.id;
  update public.tasks set pipeline_state = case p_outcome when 'succeeded' then 'completed' when 'skipped' then 'queued' else 'failed' end,
    status = case when p_outcome = 'succeeded' then 'in_review' else status end,
    repo_branch = coalesce(nullif(left(p_repo_branch,100), ''), repo_branch),
    assignee_id = coalesce(v_member, assignee_id), updated_at = v_now,
    last_agent_run = last_agent_run || jsonb_strip_nulls(jsonb_build_object(
      'agentCli',v_cli,'finishedAt',v_now,'summary',left(p_summary,600),'exitCode',p_exit_code,'usage',p_metrics))
    where id = t.id;
  task_id := t.id; run_id := v_run_id; duplicate := false; return next;
end;
$$;

revoke all on function public.cadence_set_cost_limits(text,jsonb,boolean),
  public.cadence_guard_cost_claim_transition(), public.cadence_cost_limit_usage(text,text[],timestamptz),
  public.cadence_cost_rework_rounds(text,timestamptz), public.cadence_reset_cost_baseline(text), public.cadence_claim_costed_task(text,text,uuid,text,text),
  public.cadence_finish_costed_task(text,uuid,text,text,text,integer,jsonb,text,text,text,numeric)
  from public, anon, authenticated;
grant execute on function public.cadence_set_cost_limits(text,jsonb,boolean),
  public.cadence_guard_cost_claim_transition(), public.cadence_cost_limit_usage(text,text[],timestamptz),
  public.cadence_cost_rework_rounds(text,timestamptz), public.cadence_reset_cost_baseline(text), public.cadence_claim_costed_task(text,text,uuid,text,text),
  public.cadence_finish_costed_task(text,uuid,text,text,text,integer,jsonb,text,text,text,numeric)
  to service_role;
notify pgrst, 'reload schema';
