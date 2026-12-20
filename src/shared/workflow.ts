import type { AgentCapacity, AgentCliKind, BotRole, EpicState, RunPhase, Task, TaskStatus } from './types.ts';

/**
 * The delivery workflow: seven statuses, one per hand-off between the automations
 * (BA, SM, Dev runner, Bug Police, QC, Tech Lead) and the human release.
 * Server validation, the MCP schema, the board columns and the pickers all read this list.
 */
export interface TaskStatusDef {
  id: TaskStatus;
  label: string;
  /** Who moves a ticket into this status. */
  enteredBy: string;
  /** Who picks it up from here. */
  handledBy: string;
  description: string;
  /** The way back, when a review or merge sends a ticket out of this status. */
  sentBack?: string;
}

export const TASK_STATUSES: readonly TaskStatusDef[] = [
  {
    id: 'backlog',
    label: 'Backlog',
    enteredBy: 'PO / SecOps / Bug Police / QC',
    handledBy: 'BA',
    description: 'New ticket, no TDD acceptance criteria yet.',
  },
  {
    id: 'ready',
    label: 'Ready',
    enteredBy: 'BA',
    handledBy: 'SM',
    description: 'Target files and TDD Red/Green/Refactor refined; ready for a sprint.',
  },
  {
    id: 'in_progress',
    label: 'In Progress',
    enteredBy: 'SM → n8n runner',
    handledBy: 'Dev (codex / agy)',
    description: 'In the active sprint (queued → claimed → running), coding on repoBranch.',
  },
  {
    id: 'in_review',
    label: 'In Review',
    enteredBy: 'n8n runner (Dev)',
    handledBy: 'Bug Police & QC',
    description: 'TDD, ci.ps1 and repoBranch done; awaiting audit and QC on that branch.',
    sentBack: 'A failing audit or QC review (cadence_add_review) returns it to in_progress with open findings.',
  },
  {
    id: 'ready_to_merge',
    label: 'Ready to Merge',
    enteredBy: 'QC',
    handledBy: 'Tech Lead',
    description: 'Full CI and AC passed on repoBranch; awaiting merge plan and merge into sprint-<N>.',
    sentBack: 'A failing review, or a merge-conflict label from the Tech Lead, returns it to in_progress.',
  },
  {
    id: 'ready_to_release',
    label: 'Ready to Release',
    enteredBy: 'Tech Lead',
    handledBy: 'Human (release)',
    description: 'Merged --no-ff into sprint-<N> with ci.ps1 green; awaiting sprint-<N> → master.',
  },
  {
    id: 'done',
    label: 'Done',
    enteredBy: 'Human (sprint closeout)',
    handledBy: '(archive)',
    description: 'Released to master and sprint closed.',
  },
];

export const TASK_STATUS_IDS = TASK_STATUSES.map((s) => s.id) as [TaskStatus, ...TaskStatus[]];

export const STATUS_LABELS = Object.fromEntries(TASK_STATUSES.map((s) => [s.id, s.label])) as Record<
  TaskStatus,
  string
>;

export const DEFAULT_TASK_STATUS: TaskStatus = 'backlog';

export const BOT_ROLES: readonly { id: BotRole; label: string }[] = [
  { id: 'po', label: 'PO' },
  { id: 'ba', label: 'BA' },
  { id: 'sm', label: 'SM' },
  { id: 'bug-police', label: 'Bug Police' },
  { id: 'qc', label: 'QC' },
  { id: 'tech-lead', label: 'Tech Lead' },
];

export const BOT_ROLE_IDS = BOT_ROLES.map((r) => r.id) as [BotRole, ...BotRole[]];

/** What a worker account can be limited to (cadence-auth roles=...): Dev ticket runs and the role bots. */
export const ACCOUNT_ROLES: readonly { id: string; label: string }[] = [{ id: 'dev', label: 'Dev runs' }, ...BOT_ROLES];
export const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const BOT_ROLE_LABELS = Object.fromEntries(BOT_ROLES.map((r) => [r.id, r.label])) as Record<
  BotRole,
  string
>;

/**
 * The phase each agent run serves, for usage telemetry (agent_runs.phase): what the delivery of a
 * ticket costs from spec to merge, and how much of it is rework. A role bot's phase follows its role;
 * a Dev run is implement, or rework when it was claimed with open review findings or a merge conflict.
 * A new phase also needs a schema migration: agent_runs.phase has a CHECK list.
 */
export const RUN_PHASES: readonly { id: RunPhase; label: string; description: string }[] = [
  { id: 'spec', label: 'Spec', description: 'PO and BA: epics, stories, acceptance criteria.' },
  { id: 'plan', label: 'Plan', description: 'SM: sprint planning and dispatch.' },
  { id: 'implement', label: 'Implement', description: "A ticket's first Dev run, and retries with no review findings." },
  { id: 'rework', label: 'Rework', description: 'Dev runs fixing open review findings or a merge conflict.' },
  { id: 'review', label: 'Review', description: 'Bug Police audits and QC runs.' },
  { id: 'merge', label: 'Merge', description: 'Tech Lead: merge into the sprint branch.' },
];

export const RUN_PHASE_IDS = RUN_PHASES.map((p) => p.id) as [RunPhase, ...RunPhase[]];

export const RUN_PHASE_LABELS = Object.fromEntries(RUN_PHASES.map((p) => [p.id, p.label])) as Record<RunPhase, string>;

const ROLE_PHASE: Record<BotRole, RunPhase> = {
  po: 'spec',
  ba: 'spec',
  sm: 'plan',
  'bug-police': 'review',
  qc: 'review',
  'tech-lead': 'merge',
};

export const phaseForRole = (role: BotRole): RunPhase => ROLE_PHASE[role];

export function isRunPhase(value: unknown): value is RunPhase {
  return typeof value === 'string' && (RUN_PHASE_IDS as string[]).includes(value);
}

export function isBotRole(value: unknown): value is BotRole {
  return typeof value === 'string' && (BOT_ROLE_IDS as string[]).includes(value);
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUS_IDS as string[]).includes(value);
}

/** The status after this one in the workflow, or undefined for `done`. */
export function nextStatus(status: TaskStatus): TaskStatus | undefined {
  const i = TASK_STATUS_IDS.indexOf(status);
  return i >= 0 ? TASK_STATUS_IDS[i + 1] : undefined;
}

/** Work still to do in a sprint. */
export const REMAINING_STATUSES: readonly TaskStatus[] = ['ready', 'in_progress', 'in_review', 'ready_to_merge'];

/**
 * Sprint work counted as delivered: merged into sprint-<N> (ready_to_release) or released (done).
 * A sprint is ready to close when every ticket is in one of these.
 */
export const DELIVERED_STATUSES: readonly TaskStatus[] = ['ready_to_release', 'done'];

export const isDelivered = (status: TaskStatus) => DELIVERED_STATUSES.includes(status);

/** N of a sprint named "Sprint N …", or null when the name carries no number. */
export function sprintNumber(sprintName: string): number | null {
  const m = /^\s*sprint\s*(\d{1,4})\b/i.exec(sprintName);
  return m ? Number(m[1]) : null;
}

/** The sprint branch the Tech Lead merges into: sprint-<N>. */
export const sprintBranch = (n: number) => `sprint-${n}`;

/**
 * A story's branch in sprint N: sprint-<N>-<KEY>, cut from sprint-<N>. Bug Police diffs it against
 * sprint-<N> and the Tech Lead merges it there, so a branch cut elsewhere fails review.
 */
export const sprintStoryBranch = (n: number, taskKey: string) => `${sprintBranch(n)}-${taskKey}`;

/** The runner's fallback branch for a task outside a numbered sprint. */
export const defaultAgentBranch = (taskKey: string) => `agent/${taskKey}`;

/** WIP: the ticket is in progress, or an agent run for it is queued, claimed or running. */
export function isWip(task: Pick<Task, 'status' | 'pipelineState'>): boolean {
  return (
    task.status === 'in_progress' ||
    task.pipelineState === 'queued' ||
    task.pipelineState === 'claimed' ||
    task.pipelineState === 'running'
  );
}

/** True when the sprint has tickets and every one is ready_to_release or done. */
export function isSprintReadyToClose(sprintTasks: Pick<Task, 'status'>[]): boolean {
  return sprintTasks.length > 0 && sprintTasks.every((t) => isDelivered(t.status));
}

// ---- Epics ----

/**
 * An epic is the vision above the stories: a human logs a rough idea, or the PO brainstorms one from
 * research into products of the same domain; the PO writes scope and success criteria and proposes it;
 * a human approves (active) or rejects it; the BA splits an active epic into 1–3 AU stories that point
 * back at it with parentId. Epics have this lifecycle instead of the seven delivery statuses; they are
 * never in a sprint, never dispatched, and never count towards velocity.
 */
export interface EpicStateDef {
  id: EpicState;
  label: string;
  enteredBy: string;
  handledBy: string;
  description: string;
}

export const EPIC_STATES: readonly EpicStateDef[] = [
  {
    id: 'idea',
    label: 'Idea',
    enteredBy: 'Human / anyone (quick add)',
    handledBy: 'PO',
    description:
      'Raw note: a direction, not a spec. The PO writes the vision, scope, out-of-scope and success criteria, then proposes it (or rejects a duplicate).',
  },
  {
    id: 'proposed',
    label: 'Proposed',
    enteredBy: 'PO',
    handledBy: 'Human (approve or reject)',
    description:
      'Shaped by the PO, from a human idea or its own research into products of the same domain. A human approves it (Active) or rejects it.',
  },
  {
    id: 'active',
    label: 'Active',
    enteredBy: 'Human (approval)',
    handledBy: 'BA',
    description: 'Approved by a human. The BA splits it into 1–3 AU backlog stories with parentId set to this epic.',
  },
  {
    id: 'done',
    label: 'Done',
    enteredBy: 'PO / Human',
    handledBy: '(archive)',
    description: 'Every story delivered and the success criteria met.',
  },
  {
    id: 'rejected',
    label: 'Rejected',
    enteredBy: 'Human / PO (duplicate idea)',
    handledBy: '(archive)',
    description: 'Declined; the reason is recorded in the description.',
  },
];

/**
 * Why a bot (any API or MCP caller, never the dashboard) may not create an epic in, or move one to,
 * this state; null if it may. Approval is a human decision: a bot never makes an epic active, never
 * rejects a proposal, and closes only an active epic.
 */
export function epicMoveBlocker(from: EpicState | null, to: EpicState): string | null {
  if (from === to) return null;
  if (to === 'active') return 'Only a human approves an epic. Propose it (epicState proposed) instead.';
  if (from === null) return to === 'idea' || to === 'proposed' ? null : 'A bot creates an epic as idea or proposed.';
  if (to === 'rejected' && from !== 'idea') return 'Only a human rejects a proposed or active epic.';
  if (to === 'done' && from !== 'active') return 'Only an active epic can be closed.';
  return null;
}

export const EPIC_STATE_IDS = EPIC_STATES.map((s) => s.id) as [EpicState, ...EpicState[]];

export const EPIC_STATE_LABELS = Object.fromEntries(EPIC_STATES.map((s) => [s.id, s.label])) as Record<
  EpicState,
  string
>;

export function isEpicState(value: unknown): value is EpicState {
  return typeof value === 'string' && (EPIC_STATE_IDS as string[]).includes(value);
}

export const isEpic = (task: Pick<Task, 'type'>) => task.type === 'epic';

export interface EpicProgress {
  /** Child tickets of the epic. */
  total: number;
  /** Children in ready_to_release or done. */
  delivered: number;
  /** Children still in backlog (not refined yet). */
  inBacklog: number;
  points: number;
  deliveredPoints: number;
  /** 0–100 by points, or by count when no child has points. */
  percent: number;
  /** The epic has children and every one is delivered. */
  allDelivered: boolean;
}

/** Progress of an epic from its children (`tasks` may hold the whole project). */
export function epicProgress(epicId: string, tasks: Pick<Task, 'parentId' | 'status' | 'storyPoints'>[]): EpicProgress {
  const children = tasks.filter((t) => t.parentId === epicId);
  const delivered = children.filter((t) => isDelivered(t.status));
  const points = children.reduce((s, t) => s + t.storyPoints, 0);
  const deliveredPoints = delivered.reduce((s, t) => s + t.storyPoints, 0);
  const percent =
    points > 0
      ? Math.round((deliveredPoints / points) * 100)
      : children.length > 0
        ? Math.round((delivered.length / children.length) * 100)
        : 0;
  return {
    total: children.length,
    delivered: delivered.length,
    inBacklog: children.filter((t) => t.status === 'backlog').length,
    points,
    deliveredPoints,
    percent,
    allDelivered: children.length > 0 && delivered.length === children.length,
  };
}

// ---- Labels ----

export type LabelGroupId = 'lane' | 'origin' | 'gate' | 'mode';

export interface LabelDef {
  id: string;
  group: LabelGroupId;
  description: string;
  /** The server removes the label when the task enters one of these statuses. */
  clearedOn?: readonly TaskStatus[];
}

export interface LabelGroupDef {
  id: LabelGroupId;
  title: string;
  rule: string;
}

export const LABEL_GROUPS: readonly LabelGroupDef[] = [
  { id: 'lane', title: 'Execution lane', rule: 'Exactly one. SM filters auto-dispatch on it.' },
  { id: 'origin', title: 'Origin & type', rule: 'One or two.' },
  { id: 'gate', title: 'Gate / blocker / SLA', rule: 'Added and removed as the ticket moves.' },
  { id: 'mode', title: 'Run mode', rule: 'Optional. Changes how the agent CLI runs the task.' },
];

export const LABELS: readonly LabelDef[] = [
  { id: 'code-only', group: 'lane', description: 'Auto-dispatch (codex/agy + Docker CI)' },
  { id: 'data-only', group: 'lane', description: 'Human / data lane (SQLite copy, gold set, rag-eval)' },
  { id: 'gpu-required', group: 'lane', description: 'Human / GPU lane (llama-server, gold compare, TTS/Whisper)' },
  { id: 'n8n-live', group: 'lane', description: 'Human / live n8n workflow' },
  { id: 'ops', group: 'lane', description: 'Human / Docker host ops (rebuild image, restart container)' },
  { id: 'device-test', group: 'lane', description: 'Human / real device (phone, physical screen, on-device perf, playtest)' },

  { id: 'feature', group: 'origin', description: 'New feature' },
  { id: 'quality', group: 'origin', description: 'Refine / TTS / RAG quality and benchmarks' },
  { id: 'tech-debt', group: 'origin', description: 'Refactor, test coverage, CI/CD' },
  { id: 'bug-police', group: 'origin', description: 'Bug found by Bug Police' },
  { id: 'qc-defect', group: 'origin', description: 'Defect found by QC' },
  { id: 'docker-sec', group: 'origin', description: 'Finding from Docker Security Monitor (08:30)' },
  { id: 'security', group: 'origin', description: 'CVE, secrets, path traversal, container hardening' },

  { id: 'epic', group: 'gate', description: 'Story ≥ 5 AU; SM blocks dispatch until split (a real epic is type epic)' },
  { id: 'needs-split', group: 'gate', description: 'BA wrote an Epic Split Proposal; awaiting split into 1–3 AU stories' },
  { id: 'audit-passed', group: 'gate', description: 'Bug Police audited repoBranch: 0 urgent/high' },
  { id: 'audit-blocked', group: 'gate', description: 'Bug Police found a severe bug / CONSTITUTION.md violation; blocks merge' },
  {
    id: 'merge-conflict',
    group: 'gate',
    description: 'Tech Lead hit a complex conflict (merge --abort); needs Dev/Human',
    // Reaching Ready to Release means the Tech Lead merged it after all.
    clearedOn: ['ready_to_release', 'done'],
  },
  { id: 'sla-breach', group: 'gate', description: 'Docker Security finding past its 14-day SLA' },

  // cadence-run reads this id from the task's labels.
  { id: 'tdd-exempt', group: 'mode', description: 'Docs or configuration that do not require a test-first commit' },
  { id: 'orchestrate', group: 'mode', description: 'Large task: the main agent delegates independent parts to subagents on a cheaper model' },
];

export const MAX_LABELS = 6;
export const MAX_LABEL_LENGTH = 24;

const LABEL_MAP = new Map(LABELS.map((l) => [l.id, l]));
const LANE_IDS = LABELS.filter((l) => l.group === 'lane').map((l) => l.id);

export const labelDef = (id: string) => LABEL_MAP.get(id);

/**
 * Advisory checks against the label rules. Labels outside the catalogue are allowed;
 * these only flag a missing or doubled lane, too many origin tags, and conflicting gates.
 */
export function labelWarnings(labels: string[]): string[] {
  const inGroup = (g: LabelGroupId) => labels.filter((l) => LABEL_MAP.get(l)?.group === g);
  const warnings: string[] = [];
  const lanes = inGroup('lane');
  if (lanes.length === 0) warnings.push(`No execution lane label (${LANE_IDS.join(', ')}).`);
  if (lanes.length > 1) warnings.push(`More than one execution lane: ${lanes.join(', ')}.`);
  const origins = inGroup('origin');
  if (origins.length === 0) warnings.push('No origin label (feature, quality, tech-debt, …).');
  if (origins.length > 2) warnings.push(`More than two origin labels: ${origins.join(', ')}.`);
  if (labels.includes('audit-passed') && labels.includes('audit-blocked')) {
    warnings.push('Both audit-passed and audit-blocked are set.');
  }
  return warnings;
}

/** The labels a task keeps when it enters this status (see LabelDef.clearedOn). */
export function labelsOnEntering(status: TaskStatus, labels: string[]): string[] {
  return labels.filter((l) => !LABEL_MAP.get(l)?.clearedOn?.includes(status));
}

/** Why an agent run should not be auto-dispatched for these labels, or null if it may be. */
export function dispatchBlocker(labels: string[]): string | null {
  const lane = labels.find((l) => LABEL_MAP.get(l)?.group === 'lane');
  if (lane && lane !== 'code-only') return `lane "${lane}" is a human lane`;
  if (labels.includes('epic')) return 'labelled epic (split it first)';
  if (labels.includes('needs-split')) return 'labelled needs-split';
  return null;
}

// ---- Worker quota ----

/** A capacity report older than this says nothing: the worker may be down or the monitor off. */
export const CAPACITY_STALE_MS = 3 * 60_000;

/**
 * Until when the worker cannot start a codex or agy run (ms epoch), or 0 when it can now.
 * The worker balances codex and agy runs across both accounts, so it is paused only when both are:
 * each publishes blockedUntil, covering a quota rejection and an exhausted window until its reset.
 * Claude Code is never paused here, and an unknown or stale report never pauses anything.
 */
export function quotaPausedUntil(
  capacity: AgentCapacity | null,
  reportedAt: number,
  agentCli: AgentCliKind | undefined = 'codex',
  now = Date.now()
): number {
  if (!capacity || now - reportedAt > CAPACITY_STALE_MS) return 0;
  // A run can move between the CLIs of the pool, so it waits only while all of them are paused.
  // A CLI outside it waits while its own accounts are; one the worker does not report never waits.
  const pool = capacity.pool ?? ['codex', 'agy'];
  const clis = pool.includes(agentCli) ? pool : [agentCli];
  const times = clis.map((cli) => capacity[cli as keyof AgentCapacity] as { blockedUntil?: number } | undefined);
  if (times.some((q) => !q)) return 0;
  const until = Math.min(...times.map((q) => q?.blockedUntil ?? 0));
  return until > now ? until : 0;
}
