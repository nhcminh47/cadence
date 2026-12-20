-- Against a disposable database after migrations:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/spec_tdd_gate.sql
begin;

insert into public.projects (id, key, name) values ('spec-fixture-project', 'SPQ', 'Spec fixture');
insert into public.tasks (id, project_id, key, title, status, spec_revision)
values ('spec-fixture-task', 'spec-fixture-project', 'SPQ-1', 'Spec changed', 'in_review', 2);

do $$
begin
  if not (select spec_gate from public.projects where id = 'spec-fixture-project') then
    raise exception 'Spec gate not enabled for new projects';
  end if;
  begin
    insert into public.task_reviews(id, project_id, task_id, kind, verdict, spec_revision)
    values ('spec-fixture-stale', 'spec-fixture-project', 'spec-fixture-task', 'qc', 'pass', 1);
    raise exception 'Stale QC pass accepted';
  exception when serialization_failure then null;
  end;
  insert into public.task_reviews(id, project_id, task_id, kind, verdict, spec_revision, acceptance, tdd)
  values ('spec-fixture-current', 'spec-fixture-project', 'spec-fixture-task', 'qc', 'pass', 2,
    '[{"id":"AC-1","result":"pass"}]', '{"redCommit":"abc1234","command":"test","redResult":"fail","greenResult":"pass"}');
  if not exists (select 1 from public.task_reviews
    where id = 'spec-fixture-current' and acceptance->0->>'id' = 'AC-1' and tdd->>'greenResult' = 'pass') then
    raise exception 'Current QC evidence not stored';
  end if;
  if has_table_privilege('anon', 'public.task_reviews', 'INSERT') or
    has_table_privilege('authenticated', 'public.task_reviews', 'INSERT') then
    raise exception 'Review permission expanded';
  end if;
end;
$$;

rollback;
