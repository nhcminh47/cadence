-- Cost/reporting foundation for the Supabase+n8n deployment.
-- This migration is additive and repeatable. Existing direct Dev links are safe to backfill;
-- legacy reviews and historical status transitions cannot be reconstructed precisely.
alter table public.agent_runs
  add column if not exists est_cost_usd numeric(12, 6) check (est_cost_usd >= 0),
  add column if not exists failure_reason text;
alter table public.review_findings
  add column if not exists reason text,
  add column if not exists reason_source text check (reason_source in ('reviewer', 'inferred'));
-- This reference is written by trusted server code after verification, NOT from a review payload.
alter table public.task_reviews
  add column if not exists cost_workflow_run_id text,
  add column if not exists cost_agent_run_id text references public.agent_runs (id) on delete set null;

create index if not exists cadence_review_cost_workflow_idx
  on public.task_reviews (project_id, kind, cost_workflow_run_id)
  where cost_workflow_run_id is not null;
create index if not exists cadence_agent_run_cost_workflow_idx
  on public.agent_runs (project_id, bot_role, workflow_run_id)
  where workflow_run_id is not null and bot_role is not null;
create index if not exists cadence_review_findings_reason_idx
  on public.review_findings (reason) where reason is not null;

create table if not exists public.run_tasks (
  run_id text not null references public.agent_runs (id) on delete cascade,
  task_id text not null references public.tasks (id) on delete cascade,
  share numeric not null check (share > 0 and share <= 1),
  basis text not null check (basis in ('exact', 'estimate')),
  primary key (run_id, task_id)
);
create index if not exists cadence_run_tasks_task_idx on public.run_tasks (task_id);

create table if not exists public.task_transitions (
  id uuid primary key default gen_random_uuid(),
  task_id text not null references public.tasks (id) on delete cascade,
  project_id text not null references public.projects (id) on delete cascade,
  from_status text,
  to_status text not null,
  story_points integer not null check (story_points >= 0),
  parent_id text,
  at timestamptz not null default clock_timestamp()
);
create index if not exists cadence_task_transitions_task_idx
  on public.task_transitions (task_id, at, id);
create index if not exists cadence_task_transitions_project_idx
  on public.task_transitions (project_id, at, id);

-- Earliest global observation time; never reset it on migration replay.
create table if not exists public.cadence_history_coverage (
  id boolean primary key check (id),
  observed_from timestamptz not null default clock_timestamp()
);
insert into public.cadence_history_coverage (id) values (true) on conflict (id) do nothing;

alter table public.run_tasks enable row level security;
alter table public.task_transitions enable row level security;
alter table public.cadence_history_coverage enable row level security;
revoke all on public.run_tasks, public.task_transitions, public.cadence_history_coverage from public, anon, authenticated;
grant select, insert, update, delete on public.run_tasks, public.task_transitions to service_role;
grant select on public.cadence_history_coverage to service_role;

create or replace function public.cadence_link_direct_run_cost()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if new.bot_role is null and new.task_id is not null then
    insert into public.run_tasks (run_id, task_id, share, basis)
    select new.id, t.id, 1, 'exact'
    from public.tasks t
    where t.id = new.task_id and t.project_id = new.project_id
    on conflict (run_id, task_id) do nothing;
  end if;
  return null;
end;
$$;
revoke all on function public.cadence_link_direct_run_cost() from public, anon, authenticated;
grant execute on function public.cadence_link_direct_run_cost() to service_role;
drop trigger if exists cadence_link_direct_run_cost on public.agent_runs;
create trigger cadence_link_direct_run_cost
after insert on public.agent_runs for each row execute function public.cadence_link_direct_run_cost();

insert into public.run_tasks (run_id, task_id, share, basis)
select r.id, t.id, 1, 'exact'
from public.agent_runs r
join public.tasks t on t.id = r.task_id and t.project_id = r.project_id
where r.bot_role is null
on conflict (run_id, task_id) do nothing;

create or replace function public.cadence_capture_status_transition()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.task_transitions (task_id, project_id, from_status, to_status, story_points, parent_id)
    values (new.id, new.project_id, null, new.status, new.story_points, new.parent_id);
  elsif old.status is distinct from new.status then
    insert into public.task_transitions (task_id, project_id, from_status, to_status, story_points, parent_id)
    values (new.id, new.project_id, old.status, new.status, new.story_points, new.parent_id);
  end if;
  return null;
end;
$$;
revoke all on function public.cadence_capture_status_transition() from public, anon, authenticated;
grant execute on function public.cadence_capture_status_transition() to service_role;
drop trigger if exists cadence_capture_status_transition on public.tasks;
create trigger cadence_capture_status_transition
after insert or update of status on public.tasks
for each row execute function public.cadence_capture_status_transition();

-- Only an authenticated server-side finalizer with the complete review list should call this.
-- Review IDs must already have been bound server-side to the same trusted workflow run.
-- Legacy callbacks with missing evidence leave the run unlinked, never guessed as exact.
create or replace function public.cadence_finalize_review_cost(
  p_run_id text, p_review_ids text[]
)
returns integer
language plpgsql security invoker set search_path = ''
as $$
declare
  v_run public.agent_runs%rowtype;
  v_kind text;
  v_review_ids text[];
  v_marked_ids text[];
  v_finalized_ids text[];
  v_task_count integer;
begin
  select * into v_run from public.agent_runs r where r.id = p_run_id for update;
  if not found then raise exception 'Unknown cost run'; end if;
  v_kind := case v_run.bot_role when 'bug-police' then 'audit' when 'qc' then 'qc' end;
  if v_kind is null or nullif(trim(v_run.workflow_run_id), '') is null then
    raise exception 'Run is not an identifiable review run';
  end if;

  -- Serializes finalizers for any duplicated workflow identifier. Do not infer from timestamps.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_run.project_id),
    pg_catalog.hashtext(v_run.bot_role || ':' || v_run.workflow_run_id));
  if exists (
    select 1 from public.agent_runs r
    where r.project_id = v_run.project_id and r.bot_role = v_run.bot_role
      and r.workflow_run_id = v_run.workflow_run_id and r.id <> v_run.id
  ) then raise exception 'Ambiguous cost workflow run'; end if;

  select array_agg(distinct id order by id) into v_review_ids
  from unnest(p_review_ids) input(id);
  if v_review_ids is null or array_position(v_review_ids, null) is not null then
    raise exception 'Expected a complete nonempty review list';
  end if;

  -- Lock claimed reviews in a stable order before recording controller-owned attribution.
  perform review.id from public.task_reviews review
  join public.tasks t on t.id = review.task_id and t.project_id = review.project_id
  where review.project_id = v_run.project_id and review.kind = v_kind
    and review.cost_workflow_run_id = v_run.workflow_run_id
  order by review.id for update of review;
  select array_agg(review.id order by review.id) into v_marked_ids
  from public.task_reviews review
  join public.tasks t on t.id = review.task_id and t.project_id = review.project_id
  where review.project_id = v_run.project_id and review.kind = v_kind
    and review.cost_workflow_run_id = v_run.workflow_run_id
    and (review.cost_agent_run_id is null or review.cost_agent_run_id = v_run.id);
  if v_marked_ids is distinct from v_review_ids then
    raise exception 'Cost review list is incomplete or does not belong to this run';
  end if;
  select array_agg(review.id order by review.id) into v_finalized_ids
  from public.task_reviews review where review.cost_agent_run_id = v_run.id;
  if v_finalized_ids is not null and v_finalized_ids is distinct from v_review_ids then
    raise exception 'Cost review list differs from the finalized run';
  end if;

  update public.task_reviews set cost_agent_run_id = v_run.id where id = any(v_review_ids);
  -- Do not discard an original complete attribution if this is a delivery retry.
  -- Recompute it atomically from the same verified reviews; duplicate reviews per ticket share once.
  delete from public.run_tasks where run_id = v_run.id;
  insert into public.run_tasks (run_id, task_id, share, basis)
  select v_run.id, sampled.task_id, 1::numeric / count(*) over (), 'exact'
  from (select distinct review.task_id from public.task_reviews review where review.id = any(v_review_ids)) sampled;
  get diagnostics v_task_count = row_count;
  return v_task_count;
end;
$$;
revoke all on function public.cadence_finalize_review_cost(text, text[]) from public, anon, authenticated;
grant execute on function public.cadence_finalize_review_cost(text, text[]) to service_role;

-- Aggregate before PostgREST pagination. Distinct run count keeps a shared bot run from
-- being reported twice as unpriced, and exact totals never include estimated links.
create or replace function public.cadence_task_cost_totals(
  p_project_id text, p_task_ids text[], p_since timestamptz default null
)
returns table (basis text, tokens numeric, usd numeric, unpriced_runs bigint)
language sql stable security invoker set search_path = ''
as $$
  select l.basis,
    round(sum((greatest(0, coalesce(r.input_tokens, 0) - coalesce(r.cached_input_tokens, 0))
              + coalesce(r.output_tokens, 0)) * l.share)),
    round(coalesce(sum(coalesce(r.cost_usd, r.est_cost_usd) * l.share), 0), 6),
    count(distinct r.id) filter (where r.cost_usd is null and r.est_cost_usd is null)
  from public.run_tasks l
  join public.agent_runs r on r.id = l.run_id and r.project_id = p_project_id
  join public.tasks t on t.id = l.task_id and t.project_id = p_project_id
  where l.task_id = any(p_task_ids) and (p_since is null or r.finished_at >= p_since)
  group by l.basis;
$$;
revoke all on function public.cadence_task_cost_totals(text, text[], timestamptz) from public, anon, authenticated;
grant execute on function public.cadence_task_cost_totals(text, text[], timestamptz) to service_role;

notify pgrst, 'reload schema';
