-- Run only on a disposable Postgres database after 0017.
begin;
set local role service_role;
insert into public.api_tokens (id,name,prefix,token_hash,agent_cli) values
 ('worker-a','Worker A','synthetic-a','cost-fixture-a','n8n'),
 ('worker-b','Worker B','synthetic-b','cost-fixture-b','n8n'),
 ('worker-other','Not n8n','synthetic-c','cost-fixture-c','all');
insert into public.projects (id,key,name) values ('capv2','CV2','Protected'), ('legacyv2','LV2','Legacy');
insert into public.tasks (id,project_id,key,title,status,epic_state,type,pipeline_state)
values ('cap-epic','capv2','CV2-1','Epic','backlog','active','epic','idle'),
       ('cap-a','capv2','CV2-2','A','ready',null,'story','queued'),
       ('cap-b','capv2','CV2-3','B','ready',null,'story','queued'),
       ('cap-usd','capv2','CV2-4','USD','ready',null,'task','queued'),
       ('cap-round','capv2','CV2-5','Rework','ready',null,'task','queued'),
       ('legacy-v2','legacyv2','LV2-1','Legacy','ready',null,'task','queued');
update public.tasks set parent_id='cap-epic' where id in ('cap-a','cap-b');

-- A legacy or estimated record, even if linked to the same ticket, cannot become hard spend.
insert into public.agent_runs (id,project_id,task_id,task_key,agent_cli,outcome,input_tokens,output_tokens,cost_usd)
values ('old-cost-run','capv2','cap-a','CV2-2','codex','succeeded',999999,999999,50);
insert into public.agent_runs (id,project_id,task_key,agent_cli,outcome,bot_role,input_tokens,output_tokens,cost_usd)
values ('estimate-role','capv2','role:qc','codex','succeeded','qc',999999,999999,100);
insert into public.run_tasks(run_id,task_id,basis,share) values ('estimate-role','cap-b','estimate',1);

do $$
declare
  x record;
  a uuid := '19999999-0000-0000-0000-000000000001';
  b uuid := '19999999-0000-0000-0000-000000000002';
  c uuid := '19999999-0000-0000-0000-000000000003';
  v_run text;
begin
  if (select cost_limits_active from public.projects where id='capv2') then raise exception 'Limits defaulted on'; end if;
  begin
    perform public.cadence_set_cost_limits('capv2','{"ticketUsd":0.004}',true);
    raise exception 'Sub-cent USD should reject';
  exception when raise_exception then
    if sqlerrm <> 'Out of range limit: ticketUsd' then raise; end if;
  end;
  perform public.cadence_set_cost_limits('capv2','{"epicTokens":100,"ticketUsd":1,"maxReworkRounds":0}',true);
  if exists (select from public.cadence_claim_next_task('capv2','codex','cap-a','legacy-bypass'))
    then raise exception 'Legacy claim bypassed opt-in protection'; end if;
  if not exists (select from public.cadence_claim_next_task('legacyv2','codex','legacy-v2','legacy-normal'))
    then raise exception 'Legacy claim no longer works on unprotected projects'; end if;
  begin
    update public.tasks set pipeline_state='running' where id='cap-a';
    raise exception 'Direct task update must be blocked';
  exception when raise_exception then
    if sqlerrm <> 'Protected task requires verified cost claim' then raise; end if;
  end;
  begin
    perform public.cadence_claim_costed_task('CV2-2','id-a',a,'worker-other','codex');
    raise exception 'Generic token must not opt into protected claims';
  exception when raise_exception then
    if sqlerrm <> 'Protected claims require a live n8n worker credential' then raise; end if;
  end;
  select * into x from public.cadence_claim_costed_task('CV2-2','id-a',a,'worker-a','codex');
  if x.claim_id is distinct from a then raise exception 'First protected claim rejected: %', x; end if;
  select * into x from public.cadence_claim_costed_task('CV2-3','id-b',b,'worker-a','codex');
  if x.blocked is distinct from 'epic-spend-in-flight' then raise exception 'Sibling was not deferred: %', x; end if;
  begin
    update public.tasks set last_agent_run='{"workflowRunId":"fake-legacy"}' where id='cap-a';
    raise exception 'Legacy event must not overwrite claim';
  exception when raise_exception then
    if sqlerrm <> 'Protected task requires verified cost claim' then raise; end if;
  end;
  begin
    perform public.cadence_finish_costed_task('cap-a',a,'id-a','worker-b','succeeded',0,'{}');
    raise exception 'Different n8n token must not finish a protected claim';
  exception when raise_exception then
    if sqlerrm <> 'Cost completion does not match a claim' then raise; end if;
  end;
  begin
    perform public.cadence_finish_costed_task('cap-a',a,'stale-id','worker-a','succeeded',0,'{}');
    raise exception 'Wrong workflow result should reject';
  exception when raise_exception then
    if sqlerrm <> 'Cost completion does not match a claim' then raise; end if;
  end;
  begin
    perform public.cadence_finish_costed_task('cap-a',a,'id-a','worker-a','succeeded',0,'{"inputTokens":-1}');
    raise exception 'Invalid metrics should roll back';
  exception when check_violation then null;
  end;
  if (select pipeline_state from public.tasks where id='cap-a') <> 'running' or
    (select finished_at from public.cost_claims where id=a) is not null then raise exception 'Partial finish leaked'; end if;
  select * into x from public.cadence_finish_costed_task('cap-a',a,'id-a','worker-a','succeeded',0,
     '{"inputTokens":130,"cachedInputTokens":40,"outputTokens":10,"estCostUsd":666}', null,null,null,0.04);
  if x.duplicate or x.run_id is null then raise exception 'Expected first finish'; end if;
  v_run := x.run_id;
  select * into x from public.cadence_finish_costed_task('cap-a',a,'id-a','worker-a','failed',1,'{}');
  if not x.duplicate or x.run_id is distinct from v_run then raise exception 'Replay is not idempotent'; end if;
  if (select count(*) from public.agent_runs where cost_claim_id=a) <> 1 or
     (select est_cost_usd from public.agent_runs where cost_claim_id=a) <> .04 or
     (select status from public.tasks where id='cap-a') <> 'in_review' then
    raise exception 'Replay or untrusted estimate changed result'; end if;
  select * into x from public.cadence_claim_costed_task('CV2-3','id-b',b,'worker-a','codex');
  if x.blocked is distinct from 'epic-tokens' then raise exception 'Exhausted epic should block sibling: %', x; end if;
  if not ('over-budget'=any((select labels from public.tasks where id='cap-b')::text[]))
    then raise exception 'Missing cap blocker label'; end if;
  perform public.cadence_reset_cost_baseline('cap-b');
  select * into x from public.cadence_claim_costed_task('CV2-3','id-b',b,'worker-a','codex');
  if x.claim_id is distinct from b then raise exception 'Verified baseline should permit future work: %', x; end if;
  perform public.cadence_finish_costed_task('cap-b',b,'id-b','worker-a','skipped',75);
  if (select pipeline_state from public.tasks where id='cap-b') <> 'queued' or exists (
    select from public.agent_runs where cost_claim_id=b) then raise exception 'Quota skip must not create billable work'; end if;
  select * into x from public.cadence_claim_costed_task('cap-usd','id-c',c,'worker-a','codex');
  if x.claim_id is distinct from c then raise exception 'Unexpected USD claim blocker: %', x; end if;
  perform public.cadence_finish_costed_task('cap-usd',c,'id-c','worker-a','failed',1,'{"inputTokens":1,"outputTokens":2}');
  update public.tasks set pipeline_state='queued' where id='cap-usd';
  select * into x from public.cadence_claim_costed_task('cap-usd','id-d','19999999-0000-0000-0000-000000000004','worker-a','codex');
  if x.blocked is distinct from 'unpriced-ticket' then raise exception 'Unknown USD should fail closed: %', x; end if;
  insert into public.task_reviews(id,project_id,task_id,kind,verdict,created_at,commit_sha) values
    ('rework-a','capv2','cap-round','audit','fail',clock_timestamp(),'commit1'),
    ('rework-b','capv2','cap-round','qc','fail',clock_timestamp(),'commit1');
  if public.cadence_cost_rework_rounds('cap-round', (select cost_limits_since from public.projects where id='capv2')) <> 1 then
    raise exception 'One commit with audit plus QC failure is one round'; end if;
  select * into x from public.cadence_claim_costed_task('cap-round','id-e','19999999-0000-0000-0000-000000000005','worker-a','codex');
  if x.blocked is distinct from 'rework-rounds' then raise exception 'Zero round cap should block after first fail: %', x; end if;
end $$;
reset role;
do $$
begin
  if has_table_privilege('anon', 'public.cost_claims', 'SELECT') or
     has_function_privilege('authenticated', 'public.cadence_claim_costed_task(text,text,uuid,text,text)', 'EXECUTE') or
     has_function_privilege('anon', 'public.cadence_finish_costed_task(text,uuid,text,text,text,integer,jsonb,text,text,text,numeric)', 'EXECUTE')
   then raise exception 'Protected claims exposed beyond the service role'; end if;
end $$;
rollback;
