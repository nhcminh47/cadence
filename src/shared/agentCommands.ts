import type { AgentCliKind, ReviewFinding, Task } from './types.ts';
import { sprintBranch } from './workflow.ts';

/** Room the open findings may take in the Dev runner's prompt. */
const FINDINGS_PROMPT_BUDGET = 2400;
const SEVERITY_ORDER = ['urgent', 'high', 'medium', 'low'] as const;

function escapeDoubleQuotes(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`');
}

const cleanPromptText = (text: string) =>
  text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[`$"\\]/g, "'")
    .replace(/\s{2,}/g, ' ')
    .trim();

/**
 * The Dev runner's prompt. A ticket sent back by Bug Police or QC carries its open findings,
 * most severe first, so the run fixes those on the same branch before anything else.
 */
export function buildAgentPrompt(
  task: Task,
  openFindings: ReviewFinding[] = [],
  epic?: Pick<Task, 'key' | 'title'> | null
): string {
  const clean = cleanPromptText;
  const parts = [
    `Implement ${clean(task.key)}: ${clean(task.title)}.`,
    // The epic is context for naming and scope only; the ticket's own criteria decide what to build.
    epic ? `It is part of epic ${clean(epic.key)}: ${clean(epic.title)}; stay within this ticket's scope.` : '',
    task.description ? `Requirements: ${clean(task.description)}` : '',
    task.repoBranch ? `Work on branch: ${clean(task.repoBranch)}.` : '',
    branchBasePrompt(task.repoBranch),
    task.labels.includes('merge-conflict')
      ? 'The Tech Lead returned this ticket for a merge conflict. First identify its sprint via Cadence and the corresponding sprint-<N> branch. Merge origin/sprint-<N> into your task branch, resolve conflicts preserving both changes, and verify the sprint tip is an ancestor of HEAD. Do not rewrite history or push to the sprint branch. Avoid reimplementing completed work. Report any unresolved conflict.'
      : '',
    findingsPrompt(openFindings),
    !task.labels.includes('tdd-exempt') && /##\s+TDD\b/i.test(task.description)
      ? `Write a failing test first, commit only its test changes with subject ${clean(task.key)} red: <what the test checks>, then implement and run the same test at HEAD. Map each AC id to its test.`
      : '',
    REWORK_CHECKLIST,
  ].filter(Boolean);
  return parts.join(' ');
}

/**
 * What Bug Police and QC sent tickets back for most often. Each round of rework costs a Dev run
 * plus a fresh audit and QC, so the runner checks these before it reports.
 */
const REWORK_CHECKLIST =
  'Before you report, check each point, because review sends a ticket back for these: ' +
  '(a) Rules: follow the repo CONSTITUTION.md, AGENTS.md or CLAUDE.md, including its branch, cache-invalidation and CI rules. ' +
  '(b) Scope: meet every acceptance criterion, and change no live behaviour the criteria do not ask for (queries, ranking, selection order, output). ' +
  '(c) Existing guards: before changing selection, claim, locking or config logic, list the guards and branches it has now (flags, overrides, pins, locks, fallbacks) and keep each one, with a test. ' +
  '(d) Partial failure: one invalid item in a batch must not drop the valid ones, and incomplete or invalid input must never delete or overwrite stored data. ' +
  '(e) Edge cases: test the limit exactly hit and exceeded, empty tokens, case and spacing variants, and negative cases that must not match. ' +
  '(f) Tests: a test must fail without your change and cover what the criterion says (several items, not just one). Run the full CI gate of the repo, not a subset. ' +
  'Then list each acceptance criterion with the code and test that meet it, and the modified files.';

/** A sprint story branch must stay cut from its sprint branch, which review diffs it against. */
function branchBasePrompt(repoBranch: string): string {
  const m = /^sprint-(\d+)-/.exec(repoBranch);
  if (!m) return '';
  const base = sprintBranch(Number(m[1]));
  return `It is cut from ${base}: if origin/${base} has moved, merge it in; never base it on main or master, and commit only on this branch.`;
}

function findingsPrompt(findings: ReviewFinding[]): string {
  if (findings.length === 0) return '';
  const sorted = [...findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  const items: string[] = [];
  let used = 0;
  for (const [i, f] of sorted.entries()) {
    const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
    const item = `${cleanPromptText(`(${i + 1}) [${f.severity}] ${f.title}${where}: ${f.detail}`).slice(0, 480)} [finding ${f.id}]`;
    if (used + item.length > FINDINGS_PROMPT_BUDGET) {
      items.push(`(+${sorted.length - i} more: read them with cadence_list_reviews)`);
      break;
    }
    items.push(item);
    used += item.length;
  }
  return (
    `This ticket came back from review with ${findings.length} open finding${findings.length === 1 ? '' : 's'}. ` +
    `Fix them first, on the same branch, with a regression test each: ${items.join(' ')}. ` +
    'After fixing one, mark it with cadence_update_finding (state fixed, a short note).'
  );
}

export function buildCliCommand(agentCli: AgentCliKind, task: Task, baseUrl: string): string {
  const safePrompt = escapeDoubleQuotes(buildAgentPrompt(task));
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const statusCallback = `curl -sS -X PATCH "${cleanBase}/api/v1/tasks/${task.key}/status" -H "Authorization: Bearer $CADENCE_TOKEN" -H "Content-Type: application/json" -d '{"status":"in_review","agentCli":"${agentCli}","summary":"Completed implementation and tests"}'`;

  switch (agentCli) {
    case 'codex':
      return `codex exec --sandbox workspace-write "${safePrompt}" && ${statusCallback}`;
    case 'claude-code':
      return `claude -p "${safePrompt}" --allowedTools "Bash,Edit,Read,Write" && ${statusCallback}`;
    case 'agy':
      return `agy -p "${safePrompt}" --dangerously-skip-permissions && ${statusCallback}`;
    case 'grok':
      return `grok -p "${safePrompt}" --always-approve --no-auto-update && ${statusCallback}`;
  }
}

/** Path of the n8n Webhook trigger; the dashboard posts to <n8n>/webhook/<path>. */
export const DEFAULT_N8N_DISPATCH_PATH = 'cadence-dispatch';

/** Name of the n8n Header Auth credential the workflow's HTTP nodes use. */
export const DEFAULT_N8N_API_CREDENTIAL = 'Cadence API Token';

/**
 * n8n runs in its own container, where localhost is n8n itself: point it at the Docker host instead.
 */
export function n8nReachableBase(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  try {
    const url = new URL(clean);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      url.hostname = 'host.docker.internal';
      return url.toString().replace(/\/+$/, '');
    }
  } catch {
    // Not a URL: leave it as given.
  }
  return clean;
}

export function buildN8nWorkflowJson(
  baseUrl: string,
  options: {
    projectKey?: string;
    /** n8n "Header Auth" credential holding `Authorization: Bearer <Cadence Agent API Token>`. */
    apiCredentialName?: string;
    sshCredentialName?: string;
    webhookPath?: string;
    /** Enable only with the updated worker and a registered credential. */
    experimentWorker?: boolean;
  } = {}
): Record<string, unknown> {
  const cleanBase = n8nReachableBase(baseUrl);
  const webhookPath = options.webhookPath ?? DEFAULT_N8N_DISPATCH_PATH;
  // n8n blocks $env in expressions by default, so the token lives in an n8n credential.
  const apiAuth = {
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
  };
  const apiCredentials = { httpHeaderAuth: { name: options.apiCredentialName ?? DEFAULT_N8N_API_CREDENTIAL } };
  // The dashboard's dispatch webhook names the task, and the claim takes exactly that one (task keys
  // are unique across projects), so two dispatches run as two independent n8n executions.
  const capability = options.experimentWorker ? ', workerCapability: "experiment-v1"' : '';
  const claimBody =
    `{ workerName: "local-n8n-runner", costWorkerProtocol: "cadence-cost-v2", taskId: $json.body.taskKey, agentCli: $json.body.agentCli, workflowRunId: "n8n-" + $execution.id${capability} }`;

  return {
    name: `Cadence — Local Agent CLI Dispatcher${options.projectKey ? ` (${options.projectKey})` : ''}`,
    nodes: [
      {
        parameters: {
          httpMethod: 'POST',
          path: webhookPath,
          // Answer the dashboard at once; the agent run can take many minutes.
          responseMode: 'onReceived',
          options: {},
        },
        id: 'trigger-dispatch-webhook',
        // Required for n8n to preserve an explicit path when importing a JSON workflow.
        webhookId: '264ac81a-ca17-4bf6-a9ef-003676f950d2',
        name: 'Cadence Dispatch Webhook',
        type: 'n8n-nodes-base.webhook',
        typeVersion: 2,
        position: [180, 300],
      },
      {
        parameters: {
          method: 'POST',
          url: `${cleanBase}/api/v1/pipeline/claim`,
          ...apiAuth,

          sendBody: true,
          specifyBody: 'json',
          jsonBody: `={{ JSON.stringify(${claimBody}) }}`,
          options: {},
        },
        id: 'http-claim',
        name: 'Claim Dispatched Task',
        type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2,
        credentials: apiCredentials,
        position: [420, 300],
      },
      {
        parameters: {
          conditions: {
            options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 1 },
            conditions: [{
              id: 'cadence-claim-confirmed',
              leftValue: '={{ $json.claimed === true }}',
              rightValue: '',
              operator: { type: 'boolean', operation: 'true', singleValue: true },
            }],
            combinator: 'and',
          },
        },
        id: 'if-claimed',
        name: 'Has Claimed Task?',
        type: 'n8n-nodes-base.if',
        typeVersion: 2,
        position: [660, 300],
      },
      {
        parameters: {
          authentication: 'privateKey',
          // The prompt travels base64-encoded on stdin, so the remote shell never parses it.
          // agentCli is one of three fixed values and task keys are [A-Z0-9-], both set by Cadence.
          // The task's branch is free text, so it is passed only when it is a plain branch name;
          // otherwise cadence-run picks agent/<TASK-KEY>.
          command: "={{ \"printf %s '\" + $json.prompt.base64Encode() + \"' | cadence-run \" + ($json.experimentWorker ? \"--experiment '\" + JSON.stringify($json.experimentWorker).base64Encode() + \"' \" : \"\") + $json.agentCli + \" \" + $json.task.key + (/^[A-Za-z0-9][A-Za-z0-9._\\/-]{0,99}$/.test($json.task.repoBranch || \"\") ? \" \" + $json.task.repoBranch : ($json.experimentWorker ? \" ''\" : \"\")) }}",
          cwd: '/workspace',
        },
        id: 'ssh-agent-worker',
        name: 'Run Agent CLI on Worker (SSH)',
        type: 'n8n-nodes-base.ssh',
        typeVersion: 1,
        position: [900, 280],
        // A failed SSH connection still reaches the report node, which marks the task failed.
        onError: 'continueRegularOutput',
        credentials: {
          // Name only: n8n links it to the SSH credential of that name on import.
          sshPrivateKey: { name: options.sshCredentialName ?? 'Cadence Agent Worker' },
        },
      },
      {
        parameters: {
          method: 'POST',
          url: `${cleanBase}/api/v1/webhooks/n8n`,
          ...apiAuth,

          sendBody: true,
          specifyBody: 'json',
          jsonBody: "={{ JSON.stringify({ event: $json.code === 0 ? \"complete\" : \"failed\", taskKey: $(\"Claim Dispatched Task\").item.json.task.key, agentCli: $(\"Claim Dispatched Task\").item.json.agentCli, workflowRunId: $(\"Claim Dispatched Task\").item.json.task.lastAgentRun?.workflowRunId, costWorkerProtocol: \"cadence-cost-v2\", costClaimId: $(\"Claim Dispatched Task\").item.json.task.lastAgentRun?.costClaimId, status: \"in_review\", experimentClaim: !!$(\"Claim Dispatched Task\").item.json.experimentWorker, experimentResult: $(\"Claim Dispatched Task\").item.json.experimentWorker ? (JSON.parse((String($json.stdout || \"\").match(/^CADENCE_EXPERIMENT=(\\{\"workflowRunId\":\"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,59}\",\"mode\":\"(?:applied|fallback)\"\\})\\r?$/m) || [])[1] || \"null\") || undefined) : undefined, repoBranch: (String($json.stdout || \"\").match(/^CADENCE_BRANCH=(\\S+)$/m) || [])[1], usage: (String($json.stdout || \"\").match(/^CADENCE_USAGE=(\\{.*\\})$/m) || [])[1], summary: String(String($json.stdout || \"\").replace(/^CADENCE_[A-Z]+=.*$/gm, \"\").trim() || $json.stderr || ($json.error && ($json.error.message || $json.error)) || $json.message || ($json.code === undefined ? \"The SSH step returned no result: check the SSH credential (host cadence-agent-worker, port 2222, user agent)\" : \"Agent execution finished\")).slice(-600), exitCode: $json.code ?? 1 }) }}",
          options: {},
        },
        id: 'http-report',
        name: 'Report Completion to Cadence',
        type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2,
        credentials: apiCredentials,
        position: [1160, 280],
      },
    ],
    connections: {
      'Cadence Dispatch Webhook': {
        main: [[{ node: 'Claim Dispatched Task', type: 'main', index: 0 }]],
      },
      'Claim Dispatched Task': {
        main: [[{ node: 'Has Claimed Task?', type: 'main', index: 0 }]],
      },
      'Has Claimed Task?': {
        main: [[{ node: 'Run Agent CLI on Worker (SSH)', type: 'main', index: 0 }], []],
      },
      'Run Agent CLI on Worker (SSH)': {
        main: [[{ node: 'Report Completion to Cadence', type: 'main', index: 0 }]],
      },
    },
    settings: {
      executionOrder: 'v1',
    },
  };
}
