-- Persistence for experimental n8n claims, without changing the existing claim RPC.
-- The helper is deliberately not exposed through PostgREST. Call it inside the transaction
-- immediately AFTER updating last_agent_run on a successfully claimed task.
create schema if not exists cadence_experiments_internal;
revoke all on schema cadence_experiments_internal from public, anon, authenticated;
grant usage on schema cadence_experiments_internal to service_role;

create or replace function cadence_experiments_internal.valid_arm(p_arm jsonb)
returns boolean
language sql immutable security invoker set search_path = ''
as $$
  select case when pg_catalog.jsonb_typeof(p_arm) is distinct from 'object' then false
    else not exists (
      select 1 from pg_catalog.jsonb_object_keys(p_arm) as k(key)
      where k.key not in ('agentCli', 'model', 'promptAddendum')
    )
    and (not (p_arm ? 'agentCli') or (
      pg_catalog.jsonb_typeof(p_arm->'agentCli') = 'string'
      and p_arm->>'agentCli' in ('codex', 'claude-code', 'agy', 'grok')
    ))
    and (not (p_arm ? 'model') or (
      pg_catalog.jsonb_typeof(p_arm->'model') = 'string'
      and p_arm->>'model' ~ '^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$'
    ))
    and (not (p_arm ? 'promptAddendum') or (
      pg_catalog.jsonb_typeof(p_arm->'promptAddendum') = 'string'
      and pg_catalog.octet_length(p_arm->>'promptAddendum') <= 4096
    ))
  end
$$;
revoke all on function cadence_experiments_internal.valid_arm(jsonb) from public, anon, authenticated;
grant execute on function cadence_experiments_internal.valid_arm(jsonb) to service_role;

create table if not exists public.agent_experiments (
  id text primary key,
  project_id text not null references public.projects(id) on delete cascade,
  name text not null check (pg_catalog.char_length(pg_catalog.btrim(name)) between 1 and 120),
  phase text not null check (phase in ('implement', 'rework')),
  arms jsonb not null check (
    pg_catalog.jsonb_typeof(arms) = 'object'
    and arms ? 'A' and arms ? 'B'
    and (arms - 'A' - 'B') = '{}'::jsonb
    and cadence_experiments_internal.valid_arm(arms->'A')
    and cadence_experiments_internal.valid_arm(arms->'B')
  ),
  status text not null default 'draft' check (status in ('draft', 'active', 'stopped')),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  stopped_at timestamptz,
  unique (id, project_id),
  check (
    (status = 'draft' and started_at is null and stopped_at is null)
    or (status = 'active' and started_at is not null and stopped_at is null)
    or (status = 'stopped' and started_at is not null and stopped_at is not null and stopped_at >= started_at)
  )
);
create unique index if not exists agent_experiments_one_active_per_phase
  on public.agent_experiments(project_id, phase) where status = 'active';
create index if not exists agent_experiments_by_project
  on public.agent_experiments(project_id, created_at desc);

-- Dedicated n8n API token + project registration, not a claimed worker name or an env token.
-- Deleting the token revokes opt-in without deleting historical attempts.
create table if not exists public.experiment_worker_capabilities (
  project_id text not null references public.projects(id) on delete cascade,
  token_id text not null references public.api_tokens(id) on delete cascade,
  capability text not null check (capability = 'experiment-v1'),
  primary key (project_id, token_id, capability)
);

create table if not exists public.experiment_assignments (
  experiment_id text not null,
  project_id text not null,
  task_id text not null references public.tasks(id) on delete cascade,
  arm text not null check (arm in ('A', 'B')),
  arm_config jsonb not null check (cadence_experiments_internal.valid_arm(arm_config)),
  enrolled_at timestamptz not null default now(),
  spec_revision integer not null check (spec_revision >= 1),
  primary key (experiment_id, task_id),
  unique (experiment_id, project_id, task_id),
  foreign key (experiment_id, project_id)
    references public.agent_experiments(id, project_id) on delete cascade
);

create table if not exists public.experiment_attempts (
  project_id text not null,
  task_id text not null,
  experiment_id text not null,
  -- Historical identifier, deliberately not an FK to a revocable token.
  worker_token_id text not null,
  workflow_run_id text not null check (workflow_run_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,59}$'),
  claimed_at timestamptz not null default now(),
  spec_revision integer not null check (spec_revision >= 1),
  execution_mode text not null default 'unknown' check (execution_mode in ('unknown', 'applied', 'fallback')),
  agent_run_id text unique references public.agent_runs(id) on delete set null,
  primary key (project_id, worker_token_id, workflow_run_id),
  foreign key (experiment_id, project_id, task_id)
    references public.experiment_assignments(experiment_id, project_id, task_id) on delete cascade
);
create index if not exists experiment_attempts_by_assignment
  on public.experiment_attempts(experiment_id, project_id, task_id);

alter table public.agent_experiments enable row level security;
alter table public.experiment_worker_capabilities enable row level security;
alter table public.experiment_assignments enable row level security;
alter table public.experiment_attempts enable row level security;
revoke all on public.agent_experiments, public.experiment_worker_capabilities,
  public.experiment_assignments, public.experiment_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.agent_experiments, public.experiment_worker_capabilities,
  public.experiment_assignments, public.experiment_attempts to service_role;

create or replace function cadence_experiments_internal.freeze_experiment()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if old.status in ('active', 'stopped') and (
    new.id is distinct from old.id or new.project_id is distinct from old.project_id
    or new.phase is distinct from old.phase or new.arms is distinct from old.arms
    or new.started_at is distinct from old.started_at or new.status = 'draft'
  ) then
    raise exception 'Activated experiment configuration is immutable';
  end if;
  if old.status = 'stopped' and (
    new.status <> 'stopped' or new.stopped_at is distinct from old.stopped_at
  ) then
    raise exception 'A stopped experiment cannot be restarted';
  end if;
  return new;
end
$$;
revoke all on function cadence_experiments_internal.freeze_experiment() from public, anon, authenticated;
grant execute on function cadence_experiments_internal.freeze_experiment() to service_role;
drop trigger if exists cadence_freeze_experiment on public.agent_experiments;
create trigger cadence_freeze_experiment before update on public.agent_experiments
  for each row execute function cadence_experiments_internal.freeze_experiment();

-- p_verified_n8n_token_id must come from successful server-side authentication, never the
-- request body. Legacy/unknown workers return no rows; callers keep ordinary execution.
create or replace function cadence_experiments_internal.assign_claim(
  p_project_id text,
  p_task_id text,
  p_workflow_run_id text,
  p_verified_n8n_token_id text,
  p_worker_capability text
)
returns table (experiment_id text, arm text, arm_config jsonb)
language plpgsql security invoker set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
  v_experiment public.agent_experiments%rowtype;
  v_assignment public.experiment_assignments%rowtype;
  v_attempt public.experiment_attempts%rowtype;
  v_arm text;
begin
  if p_worker_capability is distinct from 'experiment-v1'
     or p_workflow_run_id is null or p_workflow_run_id !~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,59}$'
     or not exists (
       select 1 from public.experiment_worker_capabilities c
       join public.api_tokens tok on tok.id = c.token_id
       where c.project_id = p_project_id and c.token_id = p_verified_n8n_token_id
         and c.capability = p_worker_capability and tok.agent_cli = 'n8n'
     ) then return; end if;

  select t.* into v_task from public.tasks t
  where t.id = p_task_id and t.project_id = p_project_id
    and t.type <> 'epic' and t.status = 'in_progress' and t.pipeline_state = 'running'
    and t.last_agent_run->>'workflowRunId' = p_workflow_run_id
    and t.last_agent_run->>'phase' in ('implement', 'rework')
  for update;
  if not found then return; end if;

  select a.* into v_attempt from public.experiment_attempts a
  where a.project_id = p_project_id and a.worker_token_id = p_verified_n8n_token_id
    and a.workflow_run_id = p_workflow_run_id;
  if found then
    if v_attempt.task_id <> p_task_id then
      raise exception 'Experiment claim ID already belongs to another task' using errcode = '23505';
    end if;
    -- A same-claim retry returns the original config, even if enrollment has since stopped.
    return query select a.experiment_id, a.arm, a.arm_config from public.experiment_assignments a
      where a.experiment_id = v_attempt.experiment_id and a.task_id = v_attempt.task_id;
    return;
  end if;

  select e.* into v_experiment from public.agent_experiments e
  where e.project_id = p_project_id and e.phase = v_task.last_agent_run->>'phase'
    and e.status = 'active'
  for share;
  if not found then return; end if;

  -- This hash is only a stable A/B bucket (not a security boundary or credential).
  -- Use length-unambiguous JSON array serialization, not concatenated raw IDs.
  v_arm := case when pg_catalog.substr(pg_catalog.md5(pg_catalog.jsonb_build_array(v_experiment.id, p_task_id)::text), 1, 1)
    in ('0', '2', '4', '6', '8', 'a', 'c', 'e') then 'A' else 'B' end;
  insert into public.experiment_assignments as a (experiment_id, project_id, task_id, arm, arm_config, spec_revision)
    values (v_experiment.id, p_project_id, p_task_id, v_arm, v_experiment.arms->v_arm, v_task.spec_revision)
    on conflict on constraint experiment_assignments_pkey do nothing;
  select a.* into strict v_assignment from public.experiment_assignments a
    where a.experiment_id = v_experiment.id and a.task_id = p_task_id;

  insert into public.experiment_attempts (project_id, task_id, experiment_id, worker_token_id, workflow_run_id, spec_revision)
    values (p_project_id, p_task_id, v_assignment.experiment_id, p_verified_n8n_token_id,
      p_workflow_run_id, v_task.spec_revision);
  return query select v_assignment.experiment_id, v_assignment.arm, v_assignment.arm_config;
end
$$;
revoke all on function cadence_experiments_internal.assign_claim(text, text, text, text, text) from public, anon, authenticated;
grant execute on function cadence_experiments_internal.assign_claim(text, text, text, text, text) to service_role;

notify pgrst, 'reload schema';
