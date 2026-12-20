# A/B experiments on the Supabase/n8n worker

The read-only report never assigns tickets or infers participation from timestamps. Experimental enrollment is opt-in; generic claims, old workflows, and unregistered tokens run as before.

## Storage and assignment

- Use service-role-only Postgres tables with RLS: experiments (project, Dev phase, validated arm configs, status), assignments (experiment ID, task ID, arm, enrollment time and spec revision, unique per experiment/ticket), and attempts (existing claim/workflow ID plus assignment and worker result). A partial unique index admits at most one active experiment per project/Dev phase. Snapshot active arm configs; edits require stopping or cloning a draft.
- Add a versioned opt-in specifically to the operator-configured n8n worker. Generic and legacy claims remain unassigned. A JSON parameter is not authorization; the versioned protocol must also match an explicitly enabled worker identity/credential and the resolved project.
- In the same transaction as the existing `FOR UPDATE SKIP LOCKED` claim, classify phase from claim state, resolve the authorized experiment, insert or reuse assignment deterministically, persist the attempt link and the selected override config. Do not accept the arm or experiment ID from a callback. Persist assignments even when all attempts fall back; do not count the same ticket multiple times.
- Use a new explicitly granted RPC or an optional, backwards-compatible path. Revoke execute from `public`, `anon`, and `authenticated`; only the service-role server performs assignment. Verify the attempted task and experiment match the project (including direct-reference claims). Keep the quota and budget guard before execution.

Migration `0018_agent_experiments.sql` provides these tables and the internal helper. It does **not** change `cadence_claim_next_task` or expose an HTTP endpoint by itself. The 0019 claim RPC calls the helper immediately after writing `last_agent_run` and before committing:

```sql
select * from cadence_experiments_internal.assign_claim(
  project_id, task_id, persisted_workflow_run_id, verified_n8n_api_token_id, 'experiment-v1'
);
```

The supplied token ID must come from the server's successful database-token authentication, never from the caller's JSON or the workspace-wide environment token. A service-role operator must separately register the token and project in `experiment_worker_capabilities`. An unregistered or legacy worker gets no assignment; replays of a proven claim return its recorded snapshot; starting a new attempt after stop must not enroll. New attempts remain `unknown` until trusted worker completion proves their execution mode. Run `scripts/check-experiment-claims.sql` against a disposable migrated database.

## Worker and callback

- Existing n8n dispatch sends prompt bytes through base64 on stdin; the SSH command currently also passes validated agent/task/branch operands. If adding experiment config, transport it as vetted structured data, never interpolate arbitrary model/prompt text into the SSH command or shell-evaluate it. Validate CLI and model values against allowlists/shape again before assembly. Build CLI flags as arrays. Do not change sandbox/auth settings or export secrets in output.
- If the override CLI/model is incompatible with the worker, use original behavior **only when no CLI had started** (or provider gave a confirmed pre-execution rejection with no tool/output/work). Do not replay on unknown state, timeout, cancellation, hidden side effects or exit after tools. Default fallback runs use original quota/account rules unchanged. Prevent the capacity selector switching to an incompatible CLI while declaring the experimental model applied.
- The reporting workflow forwards the server's persisted `lastAgentRun.workflowRunId`. Match task, project, active claim, and trusted worker on receipt. Treat applied/fallback as unknown unless the versioned worker reported its actual mode; missing legacy flags mean unknown, not “applied”. The callback cannot set an arm, switch the experiment, or enroll missing attempts. Make complete/failed recording idempotent per persisted claim, including reports retried after a network failure; a late callback must not replace newer task state.
- Use the existing task/review attribution rather than timestamp-only guessing. The report input's delivery coverage flag may be set only if all applicable run links are accounted for; absent attributable follow-up or unpriced cost must not read as a full zero. Report dataset membership and reads must be scoped by an authorized project/experiment pair.

## Operating the opt-in integration

After the database and upgraded SSH worker are in place, set `CADENCE_N8N_EXPERIMENT_V1=true` on the Cadence server and re-export the workflow through the authenticated `GET /api/workspace/n8n-workflow` endpoint. The repository's plain static template and client-side template default to no opt-in. Use a dedicated Cadence n8n API token registered for that project's `experiment-v1` capability; the global default agent token never enrolls tickets. Do not activate both experiment enrollment and budget-protected claims in the same project: cost enforcement takes priority, so an experimental arm cannot reroute the protected worker. Start with a disposable project and stop the experiment before removing the upgraded worker, as in-flight jobs must still finish through their exact receipts.

Migration `0019_n8n_experiment_claims.sql` adds the service-role wrapper and a transactional completion RPC. Once the claim is experimentally tagged, legacy progress/finish cannot strip its receipt, and only its verified worker and workflow ID can finish it. A duplicate callback does not reinsert usage or notify the next stage. If a job disappears without a valid terminal callback, its receipt remains open; no automatic rerun is inferred. Investigate and reconcile before attempting the same ticket again. The worker/test harness do not run live providers.

## Acceptance before enabling the panel for real workloads

- Two parallel claims cannot assign the same ticket twice. Retries retain the same arm; a quota-rejected or retried completion doesn't double count.
- Ordinary CLI arguments stay unchanged; opted-in compatible variants apply exactly once. Capture worker argv and byte-exact prompt on a disposable n8n/stub worker. Exercise no-start fallback and reject after-side-effect retry.
- Confirm mismatched/stale QC does not count as pass, fallback stays in complete delivery cost but not model-run cost, estimated links are excluded, and missing delivery coverage remains absent. Never show a difference/interval for a metric with fewer than ten contributing **tickets** per arm.
- Verify project boundaries, role restrictions, legacy payload compatibility, and deploy order (schema → server → updated worker/workflow → enable). No actual provider account is needed for the fixture.

Workspace navigation includes **Experiments**. Create a draft first; Start is unavailable until the server and one authorized worker are opted in. Per-delivered-ticket cost stays unavailable while legacy review runs cannot prove complete attribution; the dashboard does not interpret incomplete cost as zero.
