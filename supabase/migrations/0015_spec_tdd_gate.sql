-- Project opt-in for existing workspaces; new projects default to the spec gate.
alter table public.projects add column if not exists spec_gate boolean not null default false;
alter table public.projects alter column spec_gate set default true;
alter table public.tasks add column if not exists spec_revision integer not null default 1 check (spec_revision >= 1);
alter table public.task_reviews add column if not exists spec_revision integer not null default 1 check (spec_revision >= 1);
alter table public.task_reviews add column if not exists acceptance jsonb not null default '[]'::jsonb check (jsonb_typeof(acceptance) = 'array');
alter table public.task_reviews add column if not exists tdd jsonb check (tdd is null or jsonb_typeof(tdd) = 'object');

-- Serialize a QC pass with edits to the ticket. The HTTP layer compares the submitted
-- revision first, but a spec edit could commit while the review request is in flight.
create or replace function public.cadence_reject_stale_qc()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_revision integer;
begin
  if new.kind = 'qc' and new.verdict = 'pass' then
    select spec_revision into current_revision from public.tasks where id = new.task_id for update;
    if found and current_revision <> new.spec_revision then
      raise exception 'Spec changed while recording this QC pass; reload the ticket and review it again'
        using errcode = '40001';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.cadence_reject_stale_qc() from public, anon, authenticated;
drop trigger if exists cadence_qc_revision_guard on public.task_reviews;
create trigger cadence_qc_revision_guard before insert on public.task_reviews
for each row execute function public.cadence_reject_stale_qc();

notify pgrst, 'reload schema';
