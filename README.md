<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Cadence

Cadence is a sprint board, backlog planner, and workspace for agent and n8n pipelines.

Work is organized in **projects**. Each project has its own issue key (`CAD-101`, `MOB-7`), backlog, sprints, velocity, and activity feed. Team members, agent CLIs, and agent API tokens are shared across the workspace. Data lives in a self-hosted [Supabase](https://supabase.com) instance that runs as its own Docker Compose stack, separate from the dashboard.

```
supabase/docker-compose.yml          docker-compose.yml
┌──────────────────────────────┐     ┌───────────────────┐
│ kong :8000 ─► rest (PostgREST)│◄────│ cadence-dashboard │
│      └─────► studio           │     └───────────────────┘
│ db (Postgres) ◄─ migrate      │      joins network "cadence-supabase"
└──────────────────────────────┘
```

**Docs:** [docs/agent-setup.md](docs/agent-setup.md) is a step-by-step setup runbook with a check per step, written so a coding agent can run it. [docs/bots.md](docs/bots.md) explains how to create the role bots (PO, BA, SM, Bug Police, QC, Tech Lead) for a project, either as platform bots or as n8n runner bots.

## 1. Start Supabase

Install Docker with the Compose plugin and Node.js (only to generate keys). Then run:

```sh
cd supabase
node scripts/generate-keys.mjs      # writes supabase/.env with fresh secrets and JWTs
docker compose up -d
docker compose ps
```

- The `migrate` service applies `supabase/migrations/*.sql` on every `up`. The migrations are idempotent, so a migration you add later reaches existing databases too.
- Host ports follow the docker-monitor grouping: Cadence owns 3000–3999, with the dashboard on 3001, Kong and Studio on 3010, and Postgres on 3020. Override them with `KONG_HTTP_PORT` and `POSTGRES_HOST_PORT` in `supabase/.env`.
- Studio runs at <http://localhost:3010>. The user is `supabase` and the password is `DASHBOARD_PASSWORD` in `supabase/.env`.
- Postgres listens on `127.0.0.1:3020` for `psql` access. The password is `POSTGRES_PASSWORD`.
- Cadence tables have row level security enabled with no policies, so only the `service_role` key can read them. The anon key gets `permission denied`.
- `docker compose down` keeps the `db_data` volume. `docker compose down -v` deletes all data.

## 2. Start the dashboard

From the repo root, copy `.env.example` to `.env`. Set `SUPABASE_SERVICE_ROLE_KEY` to the `SERVICE_ROLE_KEY` value from `supabase/.env`; `generate-keys.mjs` also prints it. Then run:

```sh
docker compose up --build -d
docker compose logs -f cadence
```

Open [Cadence](http://localhost:3001). The dashboard joins the `cadence-supabase` network and reaches Supabase at `http://kong:8000`, so Supabase must already be running. On startup the server waits up to a minute for Supabase. It always creates the three agent CLI members (Codex CLI, Claude Code, Agy CLI). It seeds the demo project `CAD` into an empty database only when `CADENCE_SEED_DEMO=true`.

Compose binds to `127.0.0.1` by default. Set `CADENCE_PORT` to change the host port. For a reverse proxy, configure `APP_URL` with the public URL, forward WebSocket upgrades for `/ws`, and set `WORKSPACE_PASSCODE` before exposing the dashboard.

## Run locally

Start Supabase as above. Then use Bun 1.4.5, set `SUPABASE_URL=http://localhost:3010` in `.env`, and run:

```sh
bun install --frozen-lockfile
bun run dev
```

## Upgrading from the JSON store

Earlier versions kept everything in `data/cadence-store.json` on the `cadence_data` volume. To move that workspace into Supabase as a project:

```sh
docker cp cadence-dashboard:/app/data/cadence-store.json ./cadence-store.json   # before replacing the old container
docker compose up --build -d
docker compose run --rm -v "$PWD/cadence-store.json:/tmp/store.json:ro" cadence \
  bun scripts/import-json-store.ts /tmp/store.json --replace
docker compose restart cadence
```

`--replace` deletes the existing project with the same key first, such as the seeded demo `CAD`. The import keeps issue keys and numbering, and keeps API tokens, so existing agents still authenticate. When the data is safe in Supabase, remove the old volume with `docker volume rm cadence_cadence_data`.

## Agent API and projects

`GET /api/v1/manifest` lists the endpoints. Calls that create or list project data take `project`, which is a key such as `CAD` or a project id, in the JSON body or query string:

```sh
curl -X POST "$CADENCE/api/v1/projects" -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H "Content-Type: application/json" -d '{"key":"MOB","name":"Mobile Checkout"}'

curl -X POST "$CADENCE/api/v1/tasks" -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H "Content-Type: application/json" -d '{"project":"MOB","title":"Apple Pay button","agentCli":"codex","pipelineState":"queued"}'

curl -X POST "$CADENCE/api/v1/pipeline/claim" -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H "Content-Type: application/json" -d '{"project":"MOB","agentCli":"codex"}'
```

- While the workspace has a single project, `project` may be omitted when creating tasks and sprints or reading velocity. Scripts written before projects existed keep working.
- Task routes address a task by its key, which is unique across projects.
- `pipeline/claim` without `project` takes queued work from every project. It hands out the oldest queued task first, and concurrent runners never receive the same task.
- `pipeline/claim` with `taskId` (an id or key) claims that task unless a runner already holds it (`claimed` or `running`).

## Workflow statuses and labels

A task moves through seven statuses, one per hand-off. The list, its owners and the label catalogue live in `src/shared/workflow.ts`; the REST API, the MCP schema and the board all read it.

| Status | Moved in by | Picked up by | Meaning |
| --- | --- | --- | --- |
| `backlog` | PO / SecOps / Bug Police / QC | BA (09:30) | New, no TDD acceptance criteria yet |
| `ready` | BA (09:30) | SM (10:00) | Target files and TDD Red/Green/Refactor refined |
| `in_progress` | SM (10:00) → n8n runner | Dev (codex / agy) | In the active sprint, coding on `repoBranch` |
| `in_review` | n8n runner | Bug Police (17:00), QC (18:00) | TDD and `ci.ps1` done; audit and QC on the branch |
| `ready_to_merge` | QC EOD (18:00) | Tech Lead (18:30) | Full CI and AC passed on `repoBranch` |
| `ready_to_release` | Tech Lead (18:30) | Human | Merged `--no-ff` into `sprint-<N>`, CI green |
| `done` | Human (sprint closeout) | — | Released to `master`, sprint closed |

- **WIP** is `in_progress`, or a task whose run is `queued`, `claimed` or `running`. **Remaining** is `ready` + `in_progress` + `in_review` + `ready_to_merge`. **Delivered** (completed points, velocity) is `ready_to_release` + `done`.
- A sprint is ready to close when every task is `ready_to_release` or `done`. Completing a sprint moves its `ready_to_release` tasks to `done` and the unfinished ones back to the backlog.
- The old `todo` status was renamed `backlog` (migration `0005`). The REST API still accepts `todo` as `backlog`.

Labels are lowercase, at most 24 characters, at most 6 per task:

- **Execution lane**, exactly one: `code-only` (auto-dispatch), `data-only`, `gpu-required`, `n8n-live`, `ops`, `device-test` (human lanes). `device-test` is work that needs a real device: a phone, a physical screen, on-device performance or a playtest.
- **Origin**, one or two: `feature`, `quality`, `tech-debt`, `bug-police`, `qc-defect`, `docker-sec`, `security`.
- **Gate / blocker / SLA**, added and removed as the task moves: `epic`, `needs-split`, `audit-passed`, `audit-blocked`, `merge-conflict`, `sla-breach`. `merge-conflict` is removed by the server when the task reaches Ready to Release.
- **Run mode**, optional: `orchestrate` marks a large task. The worker runs the main agent on `CADENCE_ORCHESTRATE_<CLI>_MODEL` and the prompt tells it to delegate independent parts to subagents on `CADENCE_ORCHESTRATE_<CLI>_SUBAGENT_MODEL` (codex: gpt-6.3-astra, effort medium, with gpt-6-luna subagents; agy: gemini-4-neon-high with `flash` subagents, since agy subagents take only `inherit`, `flash_lite`, `flash` or `pro`). Agent Usage marks the run `orchestrated` and counts the subagents' tokens. Measured, it costs more than a single agent: see [docs/orchestrate-ab.md](docs/orchestrate-ab.md).

The task editor groups these and warns about a missing or doubled lane; other labels are still allowed. `GET /api/v1/tasks?label=code-only&label=-epic` (and `cadence_list_tasks` with `label`) filters on them: a leading `-` excludes.

## Reviews: audit, QC evidence and findings

See the [per-project Spec & TDD gate and QC revisions](docs/spec-tdd.md). Existing projects are opt-in; new projects enable the gate by default.

Bug Police and QC record each run as a **review** of the ticket's `repoBranch` (migration `0006`): kind `audit` or `qc`, verdict `pass` or `fail`, the commit reviewed, a summary, test evidence (Markdown: commands, CI output, AC checklist) and a list of findings (severity, title, `file:line`, detail, evidence). Reviews are append-only, so every round stays visible in the ticket's **Review** tab.

`cadence_add_review` (or `POST /api/v1/tasks/:key/reviews`) applies the verdict, so the bots do not set these labels or statuses themselves:

| Review | Effect on the ticket |
| --- | --- |
| audit pass | `audit-passed` on, `audit-blocked` off; earlier open audit findings become `fixed` |
| audit fail | `audit-blocked` on; `in_review` / `ready_to_merge` → `in_progress` |
| QC pass | earlier open QC findings `fixed`; `in_review` → `ready_to_merge` if the latest audit passed (and covers the same commit) |
| QC fail | `audit-passed` off (the fix needs a new audit); `in_review` / `ready_to_merge` → `in_progress` |

A pass may not leave findings on the ticket, and a fail needs at least one: that is what the Dev runner gets. Moving back to `in_progress` dispatches the ticket again like any other move, and the claim adds its open findings to the agent's prompt, most severe first, with their ids for `cadence_update_finding`.

A finding stays on its ticket when it must be fixed on that branch before the merge. A finding that is out of scope, already there before, or a low/medium issue to defer, is sent with `spinOff: true`. The server then creates a `bug` in the backlog with the ticket's lane label and `bug-police` or `qc-defect`, linked back to the ticket ("Found in CAD-12"). The finding's **Spin off to Backlog** button in the Review tab does the same later. A defect found on `sprint-<N>` after merge is a new task with `foundIn` set.

Agents are gated on the reviews: an API or MCP move from `in_review` to `ready_to_merge` needs a passing audit and QC. A move back from `in_review` or `ready_to_merge` needs open findings or the `merge-conflict` label. The dashboard user is not gated. Set `CADENCE_REVIEW_GATE=false` to turn the gate off.

## Epics and ideas: the vision above the stories

An **epic** is a task of type `epic` (migration `0007`). Its stories point back at it with `parentId`. An epic has its own lifecycle, `epicState`, instead of the seven statuses:

| `epicState` | Moved in by | Picked up by | Meaning |
| --- | --- | --- | --- |
| `idea` | Human / anyone (quick add) | PO (next morning) | A raw note: a direction, not a spec |
| `active` | PO | BA (09:30) | The PO wrote the vision, scope, out-of-scope and success criteria; the BA splits it into 1–3 AU stories |
| `done` | PO / Human | — | Every story delivered and the criteria met |
| `rejected` | PO / Human | — | Declined, with the reason in the description |

- **Epics & Ideas** in the dashboard has a one-line *Log Idea* box and Idea / Active / Done columns. Each epic shows its progress (tickets and points delivered). The epic drawer lists its tickets and has an *Add story* button. The create modal and the task drawer have an **Epic** picker.
- An epic is never in a sprint, never queued or claimed, takes no reviews or n8n events, and counts toward no velocity. Its description may run to 8000 characters.
- `GET /api/v1/tasks` and `cadence_list_tasks` **leave epics out**, so a BA or SM reading the backlog never picks one up as a story. Pass `type=epic` to list them, or `epic=CAD-40` for an epic's tickets.
- `GET /api/v1/epics?state=idea` (`cadence_list_epics`), `GET /api/v1/epics/:key` (`cadence_get_epic`), `POST /api/v1/epics` (`cadence_create_epic`), and `PATCH /api/v1/tasks/:key` with `epicState` (`cadence_update_epic`). To attach a ticket, pass `epic: "CAD-40"` to `cadence_create_task` or `cadence_update_task`.
- `GET /api/v1/tasks/:key` returns the ticket's `epic`, and the Dev runner's prompt names it for context.
- The `epic` *label* still marks a story of 5 AU or more that the SM won't dispatch until it is split. A real epic is the `epic` *type*.

### Wiring the PO and BA

The PO and BA prompts live with the automations, not in this repo. To make them read the inbox, add something like this:

```text
PO (morning), before IMPROVEMENT_ROADMAP.md:
1. cadence_list_epics { project, state: ["idea"] }: the humans' inbox, oldest first. Ideas outrank the roadmap.
2. For each idea: read code/runtime as needed, then cadence_update_epic with a description of
   ## Problem / ## Vision / ## In scope / ## Out of scope / ## Success criteria / ## Open questions
   and epicState "active". If it is a duplicate or out of product scope, set "rejected" and say why.
3. Only when the inbox is empty, take the next item from IMPROVEMENT_ROADMAP.md and log it with cadence_create_epic (epicState "active").
4. For active epics whose progress.allDelivered is true: check the success criteria, then epicState "done".

BA (09:30):
1. cadence_list_epics { project, state: ["active"] }: epics with no children, or with uncovered scope.
2. Split each into 1–3 AU stories: cadence_create_task { epic: "<EPIC-KEY>", type: "story", labels: [lane, origin], ... }.
3. Refine backlog tickets as before (cadence_list_tasks still excludes epics).
```

## Dispatch trigger (dashboard → n8n)

The workflow from **Agent & n8n Pipelines** starts with a **Webhook** trigger at `/webhook/cadence-dispatch`. Set `N8N_DISPATCH_WEBHOOK_URL` in `.env` to its production URL (n8n published on the host at 8010: `http://host.docker.internal:8010/webhook/cadence-dispatch`) and activate the workflow. The dashboard then calls it when a task assigned to an agent CLI (Codex CLI, Claude Code, Agy CLI):

- moves into a status in `N8N_DISPATCH_STATUSES` (default `in_progress`), or
- is assigned to an agent CLI while already in such a status, or
- is queued with **Queue for n8n** or created with *Queue immediately*.

Cadence marks the task `queued` and posts `{ event: "task.dispatch", taskKey, agentCli, projectKey, status, ... }`, signed with `X-Signature-256` when `N8N_WEBHOOK_SECRET` is set. n8n answers at once, claims that task by key and runs it over SSH. If n8n cannot be reached, the task is marked `failed` and the activity feed says why; move it again to retry. Updates from n8n itself never dispatch. A status move does not dispatch a task in a human lane (`data-only`, `gpu-required`, `n8n-live`, `ops`, `device-test`) or labelled `epic` or `needs-split`; **Queue for n8n** still does.

## Agent worker (n8n over SSH)

The workflow from **Agent & n8n Pipelines** runs agents through n8n's SSH node, on the `cadence-agent-worker` container in `agent-worker/`. The container has `sshd`, Codex CLI, Claude Code, Antigravity CLI (`agy`) and Bun. It mounts the repo at `/workspace`, and it joins n8n's network (`audiobook-net`) and the dashboard's network (`cadence_default`).

```
n8n ──claim──► cadence-dashboard
 │
 └─ SSH agent@cadence-agent-worker:2222
      printf %s '<prompt base64>' | cadence-run claude-code CAD-12
        └─► claude -p "…"  in /workspace
 ◄── stdout, exit code ── n8n ──webhook complete/failed──► cadence-dashboard
```

1. Create a key for n8n and allow it on the worker:

   ```sh
   cd agent-worker
   cp .env.example .env
   ssh-keygen -t ed25519 -N "" -C n8n -f config/n8n_ed25519
   cp config/n8n_ed25519.pub config/authorized_keys
   docker compose up -d --build
   ```

   `config/` is ignored by git. Set `AGENT_WORKSPACE` in `agent-worker/.env` to change the default repo; projects can also name their own (see *One worker, several repos*).

2. Log in to the CLIs once, as the `agent` user. The logins are kept on the `agent_home` volume:

   ```sh
   docker exec -it -u agent cadence-agent-worker claude          # then /login
   docker exec -it -u agent cadence-agent-worker codex login --device-auth
   docker exec -it -u agent cadence-agent-worker agy login       # open the URL, paste the code back
   ```

   Alternatively, set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY` in `agent-worker/.env`. `agy` uses `GEMINI_API_KEY` only when `~/.gemini/antigravity-cli/settings.json` sets `"modelProvider": "gemini"`.

3. In n8n, create an **SSH Private Key** credential named `Cadence Agent Worker`: host `cadence-agent-worker`, port `2222`, user `agent`, and the contents of `config/n8n_ed25519` as the private key. Create a **Header Auth** credential named `Cadence API Token` with name `Authorization` and value `Bearer <Agent API Token>` (n8n blocks `{{ $env }}` in expressions). Then import the workflow downloaded from **Agent & n8n Pipelines**.

The SSH node reports the exit code to Cadence: `0` marks the task `complete` (In Review), anything else marks it `failed`. Tasks run in parallel, with the same CLI or different ones: by default (`CADENCE_ISOLATION=clone`) `cadence-run` gives each task its own clone of the workspace repo on the `agent_runs` volume, on the task's branch or `agent/<TASK-KEY>`, starting from the workspace's current `HEAD` (so commit what the agents should see). When the agent exits, `cadence-run` commits what changed and pushes the branch back to the workspace repo, prints `CADENCE_BRANCH=<branch>` (n8n stores it on the task), and removes the clone. A failed run keeps its clone, and the next run of that task continues in it. The same task never runs twice at once. Set `CADENCE_ISOLATION=shared` to run in `/workspace` itself, one task at a time; runs without a task key and workspaces that are not git repos always do that. To change the CLI flags, set `CODEX_ARGS`, `CLAUDE_ARGS` and `AGY_ARGS`. `agy` runs with `--dangerously-skip-permissions` by default, because in headless mode it otherwise denies every tool that needs approval. A run without a task key (a role bot) can name its project with `CADENCE_PROJECT=<KEY>`, and then runs in that project's repo; see [docs/bots.md](docs/bots.md). To test the worker by hand:

```sh
ssh -i config/n8n_ed25519 -p 2222 agent@localhost
printf %s 'Say hello' | base64 | ssh -i config/n8n_ed25519 -p 2222 agent@localhost cadence-run claude-code
```

### One worker, several repos

A project can name its own repo: **Agent Repo Folder** in the project form (`repoPath` in the API), a folder under `AGENT_REPOS` (default `../..`, the folder that holds this repo), which the worker mounts at `/repos`. For a task key, `cadence-run` asks Cadence for the task's project (with `CADENCE_TOKEN`) and clones `/repos/<folder>` instead of `/workspace`. If the lookup fails, the run stops (exit 69) rather than work on the wrong repo; if the folder is missing it exits 66. A project with no folder uses `/workspace`, as before. Every repo under `AGENT_REPOS` is visible to the agents, so point it at a folder that holds only repos they may work on.

The image has a Rust toolchain (cargo, clippy, rustfmt, plus gcc, cmake and OpenSSL headers for native crates); set `RUST_TOOLCHAIN=none` to leave it out, or a version to pin it. Build output goes to `/cache/cargo-target/<repo>` on the `agent_cache` volume, so a fresh clone reuses earlier builds. The worker has no Docker and no PowerShell: `cadence-run` tells the agent so in its prompt and, when the repo has `scripts/ci.sh`, to run it directly with `CI_SRC="$PWD" bash scripts/ci.sh`.

## Usage telemetry

Every agent run is recorded in the `agent_runs` table and shown in **Agent Usage** (per project), with totals in the task drawer:

- `cadence-run` runs each CLI with JSON output (`claude --output-format json`, `codex exec --json`, `agy --output-format json`), prints the agent's answer as before, then one line `CADENCE_USAGE={...}` with input, cached, output and reasoning tokens, turns, wall-clock `durationMs`, the model when known and `costUsd` when the CLI reports one (only Claude Code does).
- The n8n report node sends that line as `usage` with the `complete` or `failed` event, and strips `CADENCE_*` lines from the summary. Cadence stores one row per finished run, failed runs and runs without usage included. A value the CLI does not report stays empty instead of 0.
- **Agent Usage** shows runs and success rate, tokens, reported cost and run time for 7, 30 or 90 days. It also has tokens per day by CLI, a table per CLI, usage per task, and the latest runs, and exports the runs as CSV. It updates live.
- `GET /api/v1/runs` (query: `project`, `task`, `agentCli`, `limit`) and the MCP tool `cadence_list_agent_runs` return the runs with totals.

### Workflow phase and attempt

Agent Usage can filter and group new runs by Spec, Plan, Implement, Rework, Review and Merge.
The Supabase claim records a Dev run's phase and attempt. Open review findings or the
`merge-conflict` label mark a claim as rework. Earlier Dev telemetry remains unclassified;
older bot telemetry is backfilled from its role. The API and MCP accept a `phase` filter.

Apply the Supabase migrations before deploying this version. Reimport the updated
`n8n-workflow.json` to forward the claim's workflow run ID back to Cadence. Older workflows
that omitted the ID still work. Verify a disposable database with
`psql <connection> -f scripts/check-agent-run-phases.sql`.

### Epic cost and forecast

**Epic Cost & Forecast** shows exact-linked Dev usage, separately lists unallocated project
runs, and estimates delivery only after enough observed delivery days. Existing incomplete
history is not reconstructed. Read the [cost attribution guide](docs/cost-attribution.md)
before relying on these numbers. This feature does not block n8n claims on a budget.

## MCP server

The dashboard also serves an [MCP](https://modelcontextprotocol.io) server at `/mcp` (Streamable HTTP, stateless), so agents such as Claude Code, Codex or n8n's MCP Client node can read and enter data. It uses the same Agent API Token as `/api/v1`: create one in **Agent & n8n Pipelines**, or set `AGENT_API_TOKEN`.

Every tool calls the `/api/v1` API, so MCP writes are validated the same way, show up in the activity feed and update open dashboards live.

| Tool | What it does |
| --- | --- |
| `cadence_list_projects`, `cadence_create_project` | List and create projects |
| `cadence_list_members` | Member ids for `assigneeId` (humans and agent CLIs) |
| `cadence_list_tasks`, `cadence_get_task` | Read tasks (filters: project, sprint, backlog, status, pipelineState, agentCli, label) |
| `cadence_create_task`, `cadence_update_task`, `cadence_delete_task` | Create, change and delete tasks |
| `cadence_list_sprints`, `cadence_create_sprint`, `cadence_update_sprint` | Plan, start and complete sprints |
| `cadence_get_velocity` | Velocity and burndown of a project |
| `cadence_add_review`, `cadence_list_reviews`, `cadence_update_finding` | Record audit / QC reviews with evidence and findings, read them, fix or spin off a finding |
| `cadence_list_agent_runs` | Agent run usage: tokens, duration, outcome, cost |

**Agent & n8n Pipelines → MCP Server Settings** shows ready-to-copy settings for Claude Code, Codex, Agy and n8n's MCP Client Tool node, with the right URL for where the client runs. They fill in a token you just created on that page.

| Client runs on | URL |
| --- | --- |
| This machine | `http://localhost:3001/mcp` |
| `cadence-agent-worker`, or another container on `cadence_default` | `http://cadence-dashboard:3000/mcp` |
| Other containers, such as n8n | `http://host.docker.internal:3001/mcp` |

Claude Code:

```sh
claude mcp add --scope user --transport http cadence http://localhost:3001/mcp \
  --header "Authorization: Bearer $CADENCE_TOKEN"
```

Codex:

```sh
codex mcp add cadence --url http://localhost:3001/mcp --bearer-token-env-var CADENCE_TOKEN
```

Agy (stored in `~/.gemini/config/mcp_config.json`; agy does not expand environment variables there):

```sh
agy mcp add --type http --header "Authorization: Bearer $CADENCE_TOKEN" cadence http://localhost:3001/mcp
```

In the agent worker, set `CADENCE_TOKEN` in `agent-worker/.env`. On every start the worker runs `cadence-mcp-setup`, which registers `http://cadence-dashboard:3000/mcp` as `cadence` for all three CLIs. `cadence-run` allows the MCP tools for Claude Code (`mcp__cadence`). Set `CADENCE_MCP=false` to skip the registration, or re-run it with `docker exec -u agent cadence-agent-worker cadence-mcp-setup`.

The dashboard listens on `127.0.0.1` by default (`CADENCE_BIND_IP`), so from other machines `/mcp` is unreachable until you change `CADENCE_BIND_IP`.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT), at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or conditions.
