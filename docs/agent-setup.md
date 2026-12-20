# Set up Cadence: a runbook for agents

This is the shortest path from a fresh clone to a task that an agent runs by itself. It is written for a coding agent (Claude Code, Codex, Agy, Cursor) working in a shell on the Docker host, and works as well for a human. Run each step, then its **Check**. Do not go on until the check passes; the **If it fails** line names the usual cause.

Commands are POSIX shell (Git Bash on Windows works). Run them from the repo root unless a step says otherwise.

**Rules for the agent**

- Never print a secret. Read it into a variable, or pipe it into the file that needs it.
- Never pass `--force` to `generate-keys.mjs` on a machine that already has data: it replaces the keys, and the dashboard loses access to the existing database.
- Never run `docker compose down -v`: it deletes the database volume.
- If a step finds the piece already running and healthy, skip it.

| Step | Result |
| --- | --- |
| 1. Prerequisites | Docker, Compose, Node, git |
| 2. Supabase | Postgres, PostgREST, Kong and Studio on `cadence-supabase` |
| 3. Dashboard | Cadence on <http://localhost:3001> |
| 4. Agent API token | A token for the worker, n8n and bots |
| 5. Agent worker | SSH target with the Codex, Claude Code and Agy CLIs |
| 6. n8n dispatch workflow | Moving a task to In Progress runs it |
| 7. First project | A project bound to a repo folder |
| 8. End-to-end check | One small task runs and lands In Review |

Steps 1–4 give you a board and an API. Steps 5–6 make agents run tasks, and step 8 proves that.

## 1. Prerequisites

```sh
docker version --format '{{.Server.Version}}'
docker compose version
node --version          # any LTS; only used to generate keys
git --version
```

**Check:** every command prints a version.
**If it fails:** install Docker Desktop (or Docker Engine with the Compose plugin) and Node.js.

## 2. Supabase

```sh
cd supabase
[ -f .env ] || node scripts/generate-keys.mjs   # writes supabase/.env once
docker compose up -d
docker compose ps
cd ..
```

**Check:** `docker compose ps` in `supabase/` shows `cadence-supabase-db`, `-rest`, `-kong`, `-meta`, `-studio` running, and the `migrate` service exited with code 0:

```sh
docker compose -f supabase/docker-compose.yml ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}'
```

**If it fails:** `docker compose -f supabase/docker-compose.yml logs migrate db`. A port clash on 3010 or 3020 is fixed with `KONG_HTTP_PORT` or `POSTGRES_HOST_PORT` in `supabase/.env`.

## 3. Dashboard

Create `.env` from the template and copy the service role key into it, without printing it:

```sh
[ -f .env ] || cp .env.example .env
key="$(sed -n 's/^SERVICE_ROLE_KEY=//p' supabase/.env)"
sed -i "s|^SUPABASE_SERVICE_ROLE_KEY=.*|SUPABASE_SERVICE_ROLE_KEY=$key|" .env
unset key
docker compose up --build -d
```

**Check:**

```sh
curl -fsS http://localhost:3001/api/v1/health
```

prints JSON with an ok status.
**If it fails:** `docker compose logs --tail 50 cadence`. "Set SUPABASE_SERVICE_ROLE_KEY" means `.env` is missing the key. A Supabase timeout means step 2 is not up, or `SUPABASE_NETWORK` does not match the network that `supabase/` created.

Leave `N8N_DISPATCH_WEBHOOK_URL` empty for now; step 6 sets it.

## 4. Agent API token

The worker, n8n and every bot authenticate with an Agent API token. Create one from the API (or in **Agent & n8n Pipelines → API tokens** in the UI) and keep it in a variable:

```sh
CADENCE=http://localhost:3001
# Only when WORKSPACE_PASSCODE is set in .env: sign in first.
# auth="Authorization: Bearer $(curl -fsS -X POST $CADENCE/api/auth/login -H 'Content-Type: application/json' \
#   -d "{\"passcode\":\"$WORKSPACE_PASSCODE\"}" | jq -r .token)"
CADENCE_TOKEN="$(curl -fsS -X POST $CADENCE/api/workspace/tokens \
  -H 'X-Requested-With: CadenceUI' -H 'Content-Type: application/json' ${auth:+-H "$auth"} \
  -d '{"name":"agent-worker","agentCli":"all"}' | jq -r .plainToken)"
```

The plain token is shown only once. Store it where step 5 needs it, not in a log.

**Check:**

```sh
curl -fsS $CADENCE/api/v1/projects -H "Authorization: Bearer $CADENCE_TOKEN"
```

returns `{"projects":[...]}`.
**If it fails:** a 403 means a wrong or revoked token. A 401 from `/api/workspace/tokens` means a passcode is set and you skipped the sign-in.

## 5. Agent worker

The worker is the SSH target n8n runs agents on. It needs a key pair for n8n, the token from step 4, and the folder that holds your project repos.

```sh
cd agent-worker
[ -f .env ] || cp .env.example .env
sed -i "s|^CADENCE_TOKEN=.*|CADENCE_TOKEN=\"$CADENCE_TOKEN\"|" .env
[ -f config/n8n_ed25519 ] || ssh-keygen -t ed25519 -N "" -C n8n -f config/n8n_ed25519
cp config/n8n_ed25519.pub config/authorized_keys
```

Before you start it, check two values in `agent-worker/.env`:

- `AGENT_REPOS`: the host folder that holds the repos that projects point at (default `../..`, the folder above this repo). Every repo in it is visible to the agents.
- `N8N_NETWORK`: the Docker network n8n is on (`docker inspect n8n --format '{{json .NetworkSettings.Networks}}'`). The worker joins it so n8n can reach `cadence-agent-worker:2222`.

```sh
docker compose up -d --build
cd ..
```

Log in to the CLIs once as the `agent` user. These are interactive, so **ask the human to run them** (or set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` in `agent-worker/.env` instead):

```sh
docker exec -it -u agent cadence-agent-worker claude            # then /login
docker exec -it -u agent cadence-agent-worker codex login --device-auth
docker exec -it -u agent cadence-agent-worker agy login
```

More Codex or agy accounts for the balancing: `cadence-auth login <codex|agy> <name>` (see [Several accounts per CLI](bots.md#several-accounts-per-cli)).

**Check:**

```sh
printf %s 'Reply with the single word: ready' | base64 | \
  ssh -i agent-worker/config/n8n_ed25519 -p 2222 -o StrictHostKeyChecking=accept-new agent@localhost cadence-run codex
```

prints `ready` and a `CADENCE_USAGE=` line. Repeat with `claude-code` and `agy` for each CLI you will use.
**If it fails:** exit 127 means the CLI is not installed. An auth error means the login step was skipped. `Permission denied (publickey)` means `config/authorized_keys` does not hold `n8n_ed25519.pub`.

## 6. n8n dispatch workflow

You need a running n8n. Cadence does not ship one.

1. In n8n, create two credentials. Ask the human to do this, because the values are secrets:
   - **SSH Private Key**, named `Cadence Agent Worker`: host `cadence-agent-worker`, port `2222`, user `agent`, with the contents of `agent-worker/config/n8n_ed25519` as the key.
   - **Header Auth**, named `Cadence API Token`: name `Authorization`, value `Bearer <token from step 4>`.
2. Download the workflow from **Agent & n8n Pipelines** in Cadence, import it into n8n and **activate** it. From the CLI:

   ```sh
   curl -fsS "$CADENCE/api/workspace/n8n-workflow" ${auth:+-H "$auth"} > /tmp/cadence-dispatch.json
   docker cp /tmp/cadence-dispatch.json n8n:/tmp/cadence-dispatch.json
   docker exec n8n n8n import:workflow --input=/tmp/cadence-dispatch.json
   ```

   Then open it in the n8n editor, check that both credentials are selected, and switch it to Active.
3. Point the dashboard at the webhook and restart it:

   ```sh
   sed -i "s|^N8N_DISPATCH_WEBHOOK_URL=.*|N8N_DISPATCH_WEBHOOK_URL=http://host.docker.internal:8010/webhook/cadence-dispatch|" .env
   docker compose up -d
   ```

   Replace `8010` with the host port n8n is published on.

**Check:** a GET from inside the dashboard container reaches the production webhook:

```sh
docker exec cadence-dashboard bun -e 'const r = await fetch(process.env.N8N_DISPATCH_WEBHOOK_URL); console.log(r.status, await r.text())'
```

prints `404 … not registered for GET requests. Did you mean to make a POST request?`. That means the workflow is active and only accepts POST, which is what you want.
**If it fails:** `The requested webhook "cadence-dispatch" is not registered` means the workflow is not active. A connection error means the URL or port is wrong.

## 7. First project

A project binds its tasks to a repo folder under `AGENT_REPOS`. The folder must be a git repo with at least one commit, and should hold what the agents need to see.

```sh
curl -fsS -X POST $CADENCE/api/v1/projects -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"key":"DEMO","name":"Demo","repoPath":"my-repo-folder"}'
```

**Check:** the worker sees the repo:

```sh
docker exec cadence-agent-worker git -C /repos/my-repo-folder log --oneline -1
```

**If it fails:** the folder is not directly under `AGENT_REPOS`, or it has no commit.

## 8. End-to-end check

Create a small `code-only` task assigned to an agent CLI, in the active sprint, and move it to In Progress. That move is what dispatches it; creating a sprint or starting it does not.

```sh
SPRINT=$(curl -fsS -X POST $CADENCE/api/v1/sprints -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H 'Content-Type: application/json' -d '{"project":"DEMO","name":"Sprint 1"}' | jq -r .sprint.id)
curl -fsS -X PATCH $CADENCE/api/v1/sprints/$SPRINT -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"active"}' > /dev/null
KEY=$(curl -fsS -X POST $CADENCE/api/v1/tasks -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"project\":\"DEMO\",\"title\":\"Add a one-line CADENCE.md saying hello\",\"agentCli\":\"codex\",\"labels\":[\"code-only\",\"tech-debt\"],\"sprintId\":\"$SPRINT\",\"status\":\"ready\"}" \
  | jq -r .task.key)
curl -fsS -X PATCH $CADENCE/api/v1/tasks/$KEY -H "Authorization: Bearer $CADENCE_TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"in_progress"}' > /dev/null
```

**Check:** within a few minutes the task's `pipelineState` goes `queued` → `claimed` → `running` → `completed`, its status becomes `in_review`, and `repoBranch` is `agent/<KEY>`:

```sh
curl -fsS $CADENCE/api/v1/tasks/$KEY -H "Authorization: Bearer $CADENCE_TOKEN" | jq '.task | {status, pipelineState, repoBranch, lastAgentRun}'
```

**If it fails**, see the table below.

## Why a task does not run

| Symptom | Cause | Fix |
| --- | --- | --- |
| Stays `idle` in Ready or Backlog | Only a move **into** `in_progress` (or **Queue for n8n**) dispatches. Starting a sprint does not. | Move it to In Progress, or create the SM bot ([docs/bots.md](bots.md)) for this project. |
| Stays `idle` in In Progress | It is in a human lane (`data-only`, `gpu-required`, `n8n-live`, `ops`, `device-test`) or labelled `epic` / `needs-split`. | Use **Queue for n8n**, or relabel it `code-only` if an agent can really do it. |
| Stays `idle`, any label | Not assigned to an agent CLI (Codex CLI, Claude Code, Agy CLI), or `N8N_DISPATCH_WEBHOOK_URL` is empty. | Assign it; set the URL (step 6). |
| `failed`, summary "n8n webhook unreachable" or "HTTP 404" | Wrong URL or port, or the workflow is inactive. | Step 6 check. |
| `queued` for ever | n8n received it but could not claim it: wrong `Cadence API Token` credential. | Look at the execution in n8n. |
| `failed`, exit 66 | The project's repo folder is not under `AGENT_REPOS`. | Step 7 check. |
| `failed`, exit 69 | The worker has no `CADENCE_TOKEN`, or it is wrong. | Step 5: set it and `docker compose up -d` in `agent-worker/`. |
| `failed`, exit 127 | That CLI is not installed in the worker. | Rebuild the worker. |
| `failed`, exit 75 | The same task was already running. | Wait, then move it again. |
| A project's tasks never move between stages | Its role bots do not exist; bots are per project. | [docs/bots.md](bots.md). |

## Optional: n8n cost protection

See [Protected n8n cost claims](n8n-cost-claims.md) for the workflow upgrade, dedicated token, opt-in and recovery steps. Existing workers remain unchanged until protection is enabled for a project.
