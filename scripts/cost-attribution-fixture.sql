-- Test fixture only: seed this before applying 0016, never apply to deployed databases.
insert into public.projects (id, key, name) values ('cad-cost','CC','Cost fixture'), ('cad-cost-external','CE','External fixture');
insert into public.tasks (id, project_id, key, title, status)
values ('cad-cost-a','cad-cost','CC-1','A','in_progress'),
       ('cad-cost-b','cad-cost','CC-2','B','done'),
       ('cad-cost-foreign','cad-cost-external','CE-1','Foreign','backlog');
insert into public.agent_runs (id, project_id, task_id, task_key, agent_cli, outcome, bot_role, input_tokens, output_tokens, cost_usd)
values ('cad-cost-old-dev','cad-cost','cad-cost-a','CC-1','codex','succeeded',null,10,10,.5),
       ('cad-cost-old-role','cad-cost',null,'role:qc','codex','succeeded','qc',20,5,null),
       ('cad-cost-wrong-project','cad-cost-external','cad-cost-a','CC-1','codex','succeeded',null,50,0,null);
