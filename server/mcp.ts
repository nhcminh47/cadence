import { FINDING_REASON_IDS } from '../src/shared/failureReasons.ts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { TeamMember } from '../src/shared/types.ts';
import type { AgentCliKind } from '../src/shared/types.ts';
import { AGENT_CLIS } from '../src/shared/usage.ts';
import {
  BOT_ROLE_IDS,
  RUN_PHASE_IDS,
  EPIC_STATES,
  EPIC_STATE_IDS,
  LABEL_GROUPS,
  LABELS,
  MAX_LABEL_LENGTH,
  MAX_LABELS,
  TASK_STATUSES,
  TASK_STATUS_IDS,
} from '../src/shared/workflow.ts';

/**
 * Cadence MCP server. Every tool calls the dashboard's own /api/v1 REST API with the caller's
 * Agent API Token, so MCP writes get the same validation, activity log and realtime updates
 * as any other agent call. One server instance serves one stateless Streamable HTTP request.
 */
export interface CadenceMcpContext {
  /** Origin of the local REST API, e.g. http://127.0.0.1:3000. */
  apiOrigin: string;
  /** The caller's raw Agent API Token, already verified by the route. */
  token: string;
  getMembers: () => TeamMember[];
}

const status = z
  .enum(TASK_STATUS_IDS)
  .describe(
    'Workflow status: ' +
      TASK_STATUSES.map((s) => `${s.id} (${s.description} Next: ${s.handledBy}.${s.sentBack ? ` Back: ${s.sentBack}` : ''})`).join('; ')
  );

const labelGuide = LABEL_GROUPS.map(
  (g) => `${g.title} (${g.rule}): ${LABELS.filter((l) => l.group === g.id).map((l) => l.id).join(', ')}`
).join('. ');
const epicState = z
  .enum(EPIC_STATE_IDS)
  .describe('Epic lifecycle: ' + EPIC_STATES.map((s) => `${s.id} (${s.description} Next: ${s.handledBy}.)`).join('; '));
const priority = z.enum(['low', 'medium', 'high', 'urgent']);
const taskType = z.enum(['story', 'bug', 'task', 'chore']);
const agentCli = z.enum(AGENT_CLIS as [AgentCliKind, ...AgentCliKind[]]);
const pipelineState = z.enum(['idle', 'queued', 'claimed', 'running', 'completed', 'failed']);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const projectRef = z
  .string()
  .describe('Project key (e.g. CAD) or id. May be omitted while the workspace has exactly one project.');

const taskFields = {
  description: z.string().max(2000).optional().describe('Markdown description, max 2000 chars.'),
  status: status.optional(),
  priority: priority.optional(),
  type: taskType.optional(),
  storyPoints: z.number().int().min(0).max(100).optional(),
  sprintId: z.string().nullable().optional().describe('Sprint id; null moves the task to the backlog.'),
  assigneeId: z.string().nullable().optional().describe('Member id from cadence_list_members; null unassigns.'),
  agentCli: agentCli
    .optional()
    .describe('Agent CLI doing the work: assigns the task to that agent (unless assigneeId is given) and is credited in the activity feed.'),
  labels: z
    .array(z.string().max(MAX_LABEL_LENGTH))
    .max(MAX_LABELS)
    .optional()
    .describe(`Up to ${MAX_LABELS} labels, lowercased, max ${MAX_LABEL_LENGTH} chars each. Replaces the existing labels. ${labelGuide}.`),
  repoBranch: z.string().max(100).optional(),
  prUrl: z.union([z.string().url(), z.literal("")]).optional().describe("http(s) pull request URL; empty string clears it."),
  pipelineState: pipelineState.optional().describe('Set "queued" to hand the task to the local n8n runner.'),
  foundIn: z
    .string()
    .max(64)
    .nullable()
    .optional()
    .describe('Issue key of the ticket this bug was found in (e.g. a QC defect found on sprint-<N> after merge); null clears it.'),
  epic: z
    .string()
    .max(64)
    .nullable()
    .optional()
    .describe('Issue key of the epic this ticket belongs to (from cadence_list_epics); null removes it from its epic.'),
};

const labels = taskFields.labels;

const severity = z.enum(['low', 'medium', 'high', 'urgent']);
const finding = z.object({
  severity,
  title: z.string().min(1).max(180).describe('One line: what is wrong.'),
  detail: z.string().max(2000).optional().describe('Why it is wrong and what the fix should do.'),
  file: z.string().max(300).optional().describe('Repo-relative path.'),
  line: z.number().int().positive().optional(),
  evidence: z.string().max(4000).optional().describe('Log excerpt, failing command, reproduction steps or link.'),
  spinOff: z
    .boolean()
    .optional()
    .describe(
      'true: out of this ticket\'s scope, pre-existing, or a deferred low/medium issue. Creates its own backlog bug (label bug-police or qc-defect, linked "Found in") instead of blocking this ticket.'
    ),
});

type Query = Record<string, string | number | boolean | string[] | undefined>;

export function createCadenceMcpServer(ctx: CadenceMcpContext): McpServer {
  const server = new McpServer(
    { name: 'cadence', version: '1.0.0' },
    {
      instructions:
        'Cadence is a sprint board. Work is grouped in projects (key such as CAD); tasks have issue keys like CAD-12. ' +
        'Start with cadence_list_projects. Tasks without sprintId go to the backlog. ' +
        `Tasks move through ${TASK_STATUS_IDS.join(' -> ')}. ` +
        'Use cadence_list_members for assignee ids, or pass agentCli to assign an agent CLI. ' +
        'Bug Police and QC record their results with cadence_add_review, which moves the ticket; read them with cadence_list_reviews. ' +
        'Epics hold the product vision above the stories: a human logs a rough idea (epicState idea), or the PO brainstorms one; ' +
        'the PO shapes it and sets it proposed; only a human approves it (active) or rejects it; ' +
        'the BA splits an active epic into 1-3 AU backlog stories created with epic set to its key. ' +
        'Use cadence_list_epics / cadence_get_epic / cadence_create_epic / cadence_update_epic; cadence_list_tasks leaves epics out. ' +
        'The PO and the BA each keep a locker (journal and knowledge base) of the project: cadence_locker_search before you research, ' +
        'cadence_locker_write what you learned and decided. The SM reads the worker quota with cadence_get_agent_capacity.',
    }
  );

  async function api(method: string, path: string, { query, body }: { query?: Query; body?: unknown } = {}) {
    const url = new URL(`/api/v1${path}`, ctx.apiOrigin);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, item));
      else if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // Locker writes and searches embed their text first.
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // keep the raw text
    }
    if (!response.ok) {
      const message =
        data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : text;
      throw new Error(`Cadence API ${response.status}: ${message}`);
    }
    return data;
  }

  /** Runs a call and returns its JSON as tool output; API errors become tool errors the agent can read. */
  async function run(call: () => Promise<unknown>) {
    try {
      const data = await call();
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  // ---- Projects ----
  server.registerTool(
    'cadence_list_projects',
    { title: 'List projects', description: 'List all projects with their keys.', annotations: readOnly },
    () => run(() => api('GET', '/projects'))
  );

  server.registerTool(
    'cadence_create_project',
    {
      title: 'Create project',
      description: 'Create a project. The key prefixes its issue keys (KEY-1, KEY-2...).',
      inputSchema: {
        key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, '2-10 chars, uppercase letters/digits, starts with a letter'),
        name: z.string().min(1).max(80),
        description: z.string().max(500).optional(),
        repoPath: z
          .string()
          .max(200)
          .optional()
          .describe("Repo folder under the agent worker's repos root (e.g. audiobook-pipeline); empty = default workspace"),
      },
      annotations: write,
    },
    (args) => run(() => api('POST', '/projects', { body: args }))
  );

  // ---- Members ----
  server.registerTool(
    'cadence_list_members',
    {
      title: 'List members',
      description: 'List workspace members (humans and agent CLIs) with the ids used as assigneeId.',
      annotations: readOnly,
    },
    () => run(async () => ({ members: ctx.getMembers() }))
  );

  // ---- Tasks ----
  server.registerTool(
    'cadence_list_tasks',
    {
      title: 'List tasks',
      description: 'List tasks, newest first, optionally filtered.',
      inputSchema: {
        project: projectRef.optional(),
        sprintId: z.string().optional(),
        backlog: z.boolean().optional().describe('Only tasks not in a sprint.'),
        status: status.optional(),
        pipelineState: pipelineState.optional(),
        agentCli: agentCli.optional().describe('Only tasks assigned to this agent CLI.'),
        type: z.enum(['story', 'bug', 'task', 'chore', 'epic']).optional().describe('Only this type. Epics are left out unless type is epic.'),
        epic: z.string().max(64).optional().describe('Only the tickets of this epic (issue key).'),
        label: z
          .array(z.string().min(1))
          .optional()
          .describe('Label filters, all must hold: "code-only" keeps tasks with that label, "-epic" drops tasks with it.'),
      },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/tasks', { query: args }))
  );

  server.registerTool(
    'cadence_get_task',
    {
      title: 'Get task',
      description: 'Read one task by issue key (e.g. CAD-12) or id.',
      inputSchema: { idOrKey: z.string().min(1) },
      annotations: readOnly,
    },
    ({ idOrKey }) => run(() => api('GET', `/tasks/${encodeURIComponent(idOrKey)}`))
  );

  server.registerTool(
    'cadence_create_task',
    {
      title: 'Create task',
      description:
        'Create a task in a project. Without sprintId it goes to the backlog. Defaults: status backlog, priority medium, type task, 3 points.',
      inputSchema: {
        project: projectRef.optional().describe('Project key or id. Not needed when sprintId is given.'),
        title: z.string().min(1).max(180),
        ...taskFields,
      },
      annotations: write,
    },
    (args) => run(() => api('POST', '/tasks', { body: args }))
  );

  server.registerTool(
    'cadence_update_task',
    {
      title: 'Update task',
      description: 'Update fields of a task. Only the fields given change.',
      inputSchema: {
        idOrKey: z.string().min(1).describe('Issue key (e.g. CAD-12) or id.'),
        title: z.string().min(1).max(180).optional(),
        ...taskFields,
        summary: z.string().max(500).optional().describe('Short note on what was done; recorded with agentCli as the last agent run.'),
      },
      annotations: { ...write, idempotentHint: true },
    },
    ({ idOrKey, ...patch }) => run(() => api('PATCH', `/tasks/${encodeURIComponent(idOrKey)}`, { body: patch }))
  );

  server.registerTool(
    'cadence_delete_task',
    {
      title: 'Delete task',
      description: 'Permanently delete a task.',
      inputSchema: { idOrKey: z.string().min(1), agentCli: agentCli.optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ idOrKey, agentCli: cli }) =>
      run(() => api('DELETE', `/tasks/${encodeURIComponent(idOrKey)}`, { body: cli ? { agentCli: cli } : {} }))
  );

  // ---- Epics ----
  server.registerTool(
    'cadence_list_epics',
    {
      title: 'List epics',
      description:
        'List epics, oldest first, with progress (delivered / total tickets and points) and their tickets. ' +
        'PO: state idea is the inbox of raw notes to shape. BA: state active are the epics to split into stories.',
      inputSchema: {
        project: projectRef.optional(),
        state: z.array(z.enum(EPIC_STATE_IDS)).optional().describe('Only epics in these states; default all.'),
      },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/epics', { query: args }))
  );

  server.registerTool(
    'cadence_get_epic',
    {
      title: 'Get epic',
      description: 'Read one epic with its full description, progress and every ticket under it.',
      inputSchema: { idOrKey: z.string().min(1) },
      annotations: readOnly,
    },
    ({ idOrKey }) => run(() => api('GET', `/epics/${encodeURIComponent(idOrKey)}`))
  );

  server.registerTool(
    'cadence_create_epic',
    {
      title: 'Create epic',
      description:
        'Create an epic: a goal above the stories. It is never in a sprint and never dispatched; its stories are. ' +
        'A bot creates it as idea or proposed (awaiting human approval). Defaults: epicState idea, priority medium.',
      inputSchema: {
        project: projectRef.optional(),
        title: z.string().min(1).max(180),
        description: z
          .string()
          .max(8000)
          .optional()
          .describe('Markdown: problem / vision, scope, out of scope, success criteria, open questions. Max 8000 chars.'),
        priority: priority.optional(),
        epicState: epicState.optional(),
        labels: labels.optional(),
        agentCli: agentCli.optional().describe('Credited in the activity feed.'),
      },
      annotations: write,
    },
    (args) => run(() => api('POST', '/epics', { body: args }))
  );

  server.registerTool(
    'cadence_update_epic',
    {
      title: 'Update epic',
      description:
        'Update an epic: rewrite its description (vision, scope, success criteria), change priority or labels, or move it ' +
        'idea -> proposed (PO shaped it; a human approves it), idea -> rejected (duplicate; say why in the description), ' +
        'active -> done (every story delivered and criteria met). Only a human sets active or rejects a proposed epic. ' +
        'To attach a story, use cadence_update_task with epic set to this key.',
      inputSchema: {
        idOrKey: z.string().min(1).describe('Issue key of the epic (e.g. CAD-40) or id.'),
        title: z.string().min(1).max(180).optional(),
        description: z.string().max(8000).optional(),
        priority: priority.optional(),
        epicState: epicState.optional(),
        labels: labels.optional(),
        agentCli: agentCli.optional(),
      },
      annotations: { ...write, idempotentHint: true },
    },
    ({ idOrKey, ...patch }) => run(() => api('PATCH', `/tasks/${encodeURIComponent(idOrKey)}`, { body: patch }))
  );

  // ---- Sprints ----
  server.registerTool(
    'cadence_list_sprints',
    {
      title: 'List sprints',
      description: 'List sprints with live point counts.',
      inputSchema: { project: projectRef.optional() },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/sprints', { query: args }))
  );

  server.registerTool(
    'cadence_create_sprint',
    {
      title: 'Create sprint',
      description: 'Create a planned sprint. Dates default to today and two weeks later.',
      inputSchema: {
        project: projectRef.optional(),
        name: z.string().min(1).max(80),
        goal: z.string().max(240).optional(),
        startDate: date.optional(),
        endDate: date.optional(),
      },
      annotations: write,
    },
    (args) => run(() => api('POST', '/sprints', { body: args }))
  );

  server.registerTool(
    'cadence_update_sprint',
    {
      title: 'Update sprint',
      description: 'Rename a sprint, change its goal or dates, or start (active) / complete it. A project has one active sprint.',
      inputSchema: {
        sprintId: z.string().min(1),
        name: z.string().min(1).max(80).optional(),
        goal: z.string().max(240).optional(),
        status: z.enum(['planned', 'active', 'completed']).optional(),
        startDate: date.optional(),
        endDate: date.optional(),
      },
      annotations: write,
    },
    ({ sprintId, ...patch }) => run(() => api('PATCH', `/sprints/${encodeURIComponent(sprintId)}`, { body: patch }))
  );

  server.registerTool(
    'cadence_get_velocity',
    {
      title: 'Get velocity',
      description: 'Velocity history and active sprint burndown of a project.',
      inputSchema: { project: projectRef.optional() },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/velocity', { query: args }))
  );

  // ---- Reviews (Bug Police audits, QC evidence) ----
  server.registerTool(
    'cadence_add_review',
    {
      title: 'Add review',
      description:
        'Record one Bug Police audit (kind audit) or QC run (kind qc) of a ticket\'s repoBranch, with its test evidence and findings. ' +
        'The server applies it: audit sets audit-passed / audit-blocked; a fail sends the ticket from In Review or Ready to Merge back to In Progress ' +
        '(the Dev runner gets the open findings); a QC pass on top of a passing audit moves it to Ready to Merge; a pass closes earlier open findings of that kind. ' +
        'Do not set those labels or statuses yourself. A pass may not leave findings on the ticket; a fail needs at least one.',
      inputSchema: {
        idOrKey: z.string().min(1).describe('Issue key (e.g. CAD-12) or id.'),
        kind: z.enum(['audit', 'qc']),
        verdict: z.enum(['pass', 'fail']).describe('audit: pass = 0 urgent/high and no CONSTITUTION.md violation. qc: pass = full CI and every AC green.'),
        commitSha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional().describe('HEAD of repoBranch that was reviewed.'),
        branch: z.string().max(100).optional().describe('Defaults to the ticket\'s repoBranch.'),
        reviewer: z.string().max(60).optional().describe('Defaults to "Bug Police" (audit) or "QC EOD" (qc).'),
        summary: z.string().max(1000).optional().describe('1-3 sentences.'),
        evidence: z.string().max(8000).optional().describe('Markdown test evidence: commands run, CI result, AC checklist with pass/fail.'),
        specRevision: z.number().int().min(1).optional().describe('The spec revision QC actually checked; required for a QC pass after revision 1.'),
        acceptance: z.array(z.object({ id: z.string().regex(/^AC-\d{1,3}$/i), result: z.enum(['pass', 'fail']), test: z.string().max(300).optional(), evidence: z.string().max(2000).optional() })).max(50).optional(),
        tdd: z.object({ redCommit: z.string().regex(/^[0-9a-f]{7,64}$/i), command: z.string().min(1).max(300), redResult: z.enum(['fail', 'pass']), greenResult: z.enum(['fail', 'pass']), note: z.string().max(1000).optional() }).optional(),
        findings: z.array(finding).max(50).optional(),
        agentCli: agentCli.optional(),
      },
      annotations: write,
    },
    ({ idOrKey, ...body }) => run(() => api('POST', `/tasks/${encodeURIComponent(idOrKey)}/reviews`, { body }))
  );

  server.registerTool(
    'cadence_list_reviews',
    {
      title: 'List reviews',
      description: 'Audit and QC reviews of a ticket, newest first, with their findings, plus the findings still open on it.',
      inputSchema: { idOrKey: z.string().min(1) },
      annotations: readOnly,
    },
    ({ idOrKey }) => run(() => api('GET', `/tasks/${encodeURIComponent(idOrKey)}/reviews`))
  );

  server.registerTool(
    'cadence_update_finding',
    {
      title: 'Update finding',
      description:
        'Change one finding: state fixed (Dev fixed it on the branch), wont_fix, or open (reopen); or spinOff: true to move it into its own backlog bug. Add a short note.',
      inputSchema: {
        findingId: z.string().min(1).describe('Finding id (fnd-...), from cadence_list_reviews or the run prompt.'),
        state: z.enum(['open', 'fixed', 'wont_fix']).optional(),
        spinOff: z.boolean().optional(),
        note: z.string().max(500).optional(),
        agentCli: agentCli.optional(),
      },
      annotations: { ...write, idempotentHint: true },
    },
    ({ findingId, ...body }) => run(() => api('PATCH', `/findings/${encodeURIComponent(findingId)}`, { body }))
  );

  server.registerTool(
    'cadence_list_experiments',
    {
      title: 'List workflow experiments',
      description: 'Read experiment status and phase for a project. Changes are made in the workspace by a human.',
      inputSchema: { project: projectRef.optional() },
      annotations: readOnly,
    },
    ({ project }) => run(() => api('GET', '/experiments', { query: { project } }))
  );

  server.registerTool(
    'cadence_list_agent_runs',
    {
      title: 'List agent runs',
      description:
        'Usage telemetry of Dev task runs and role bot runs, newest first, with totals and a byPhase breakdown: tokens, duration, outcome, and cost where the CLI reports it (Claude Code only). ' +
        'Each run has a phase (spec, plan, implement, rework, review, merge) and Dev runs an attempt number.',
      inputSchema: {
        project: projectRef.optional(),
        task: z.string().max(64).optional().describe('Task key or id'),
        botRole: z.enum(BOT_ROLE_IDS).optional().describe('Filter to a specific role bot'),
        kind: z.enum(['task', 'bot']).optional().describe('Filter to Dev task runs or role bot runs'),
        phase: z.enum(RUN_PHASE_IDS).optional().describe('Filter to one workflow phase, e.g. rework'),
        agentCli: agentCli.optional(),
        limit: z.number().int().min(1).max(2000).optional(),
      },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/runs', { query: args }))
  );

  // ---- Lockers (PO and BA) ----
  const lockerRole = z.enum(['po', 'ba']).describe('Whose locker: po or ba.');
  const lockerKind = z
    .enum(['journal', 'knowledge'])
    .describe('journal: one dated entry per run (what you looked at, decided and why). knowledge: one current note per subject, rewritten as you learn.');

  server.registerTool(
    'cadence_locker_search',
    {
      title: 'Search lockers',
      description:
        'Search the PO and BA lockers of a project by meaning (falls back to full text when embeddings are down). ' +
        'Run it before researching or analysing: reuse what is known instead of redoing it. Leave role out to search both lockers.',
      inputSchema: {
        project: projectRef,
        q: z.string().min(1).max(1000).describe('What you are looking for, in plain words.'),
        role: lockerRole.optional(),
        kind: lockerKind.optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/lockers/search', { query: args }))
  );

  server.registerTool(
    'cadence_locker_list',
    {
      title: 'List locker entries',
      description: 'Latest entries of a locker, newest first: your recent journal, or the titles of your knowledge notes.',
      inputSchema: {
        project: projectRef,
        role: lockerRole.optional(),
        kind: lockerKind.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: readOnly,
    },
    (args) => run(() => api('GET', '/lockers', { query: args }))
  );

  server.registerTool(
    'cadence_locker_write',
    {
      title: 'Write to a locker',
      description:
        'Write to your own locker (the PO writes role po, the BA role ba). kind journal adds an entry; kind knowledge writes the note with ' +
        'this title, replacing an existing one with the same title, so send the whole updated note. Cite sources (URLs) in the body. ' +
        'A released, archived project is read-only.',
      inputSchema: {
        project: projectRef,
        role: lockerRole,
        kind: lockerKind,
        title: z.string().min(1).max(180).describe('journal: a short headline of the run. knowledge: the subject, e.g. "Competitor: Linear" or "Use case: offline reading".'),
        body: z.string().min(1).max(20000).describe('Markdown.'),
        tags: z.array(z.string().max(24)).max(6).optional(),
        taskKey: z.string().max(64).optional().describe('Ticket or epic the entry is about.'),
      },
      annotations: write,
    },
    (args) => run(() => api('POST', '/lockers', { body: args }))
  );

  // ---- Worker capacity (SM) ----
  server.registerTool(
    'cadence_get_agent_capacity',
    {
      title: 'Get agent capacity',
      description:
        'Remaining quota of the agent worker CLIs, shared by every project: for codex and agy, remaining % of the 5-hour (short) and weekly ' +
        'windows with reset times (ms epoch), active runs, and blockedUntil when a CLI is paused after a quota rejection. ' +
        'null when the worker has not reported yet. Claude Code is not metered here.',
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(() => api('GET', '/agent-capacity'))
  );

  // ---- Nudging role bots (SM) ----
  server.registerTool(
    'cadence_wake_bot',
    {
      title: 'Wake a role bot',
      description:
        'SM only: wake a role bot whose work has waited on the board too long (Bug Police for unaudited In Review tickets, ' +
        'QC for audited ones, Tech Lead for Ready to Merge, BA for backlog or epics to refine, PO for epics). ' +
        'Refused (woken: false, with the reason) when the role was woken in the last 30 minutes or the worker has no quota. ' +
        'Wake each role at most once per run.',
      inputSchema: {
        project: projectRef,
        role: z.enum(['po', 'ba', 'bug-police', 'qc', 'tech-lead']),
        reason: z.string().min(1).max(300).describe('Which tickets wait on this role and for how long, e.g. "ABP-4, ABP-9 audited 11h ago, no QC".'),
        taskKey: z.string().max(64).optional().describe('The ticket that has waited longest.'),
      },
      annotations: write,
    },
    ({ project, role, ...body }) =>
      run(() => api('POST', `/projects/${encodeURIComponent(project)}/bots/${role}/wake`, { body }))
  );

  return server;
}
