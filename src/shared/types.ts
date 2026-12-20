import type { FindingReason } from './failureReasons.ts';
/** The seven workflow statuses, in order. Labels, owners and rules live in ./workflow.ts. */
export type TaskStatus =
  | 'backlog'
  | 'ready'
  | 'in_progress'
  | 'in_review'
  | 'ready_to_merge'
  | 'ready_to_release'
  | 'done';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
/** `epic` groups stories under one goal; it is never in a sprint and never dispatched. */
export type TaskType = 'story' | 'bug' | 'task' | 'chore' | 'epic';
/** An epic's lifecycle (instead of the seven delivery statuses). Rules live in ./workflow.ts. */
export type EpicState = 'idea' | 'proposed' | 'active' | 'done' | 'rejected';
export type AgentCliKind = 'codex' | 'claude-code' | 'agy' | 'grok';
export type BotRole = 'po' | 'ba' | 'sm' | 'bug-police' | 'qc' | 'tech-lead';

/** The workflow phase an agent run served (RUN_PHASES in workflow.ts). */
export type RunPhase = 'spec' | 'plan' | 'implement' | 'rework' | 'review' | 'merge';
export type AssigneeKind = 'human' | 'agent';
export type PipelineState = 'idle' | 'queued' | 'claimed' | 'running' | 'completed' | 'failed';
export type SprintStatus = 'planned' | 'active' | 'completed';

export interface CostLimits {
  ticketTokens?: number | null;
  ticketUsd?: number | null;
  epicTokens?: number | null;
  epicUsd?: number | null;
  maxReworkRounds?: number | null;
}

export interface Project {
  id: string;
  key: string;
  name: string;
  description: string;
  /** Repo folder under the agent worker's repos root (e.g. `audiobook-pipeline`); empty = the worker's default workspace. */
  repoPath: string;
  /** Whether agent status changes and QC are gated by a complete spec. */
  specGate: boolean;
  costLimitsActive?: boolean;
  costLimits?: CostLimits | null;
  createdAt: string;
  /** Set when a human asked to release and archive the project; the worker is packing it. */
  releaseRequestedAt?: string;
  /** Set when the project was released and archived: the bots leave it alone. */
  archivedAt?: string;
  /** File name of the release bundle (codebase and bot lockers) under the worker's bundles folder. */
  releaseBundle?: string;
}

/** The PO's and the BA's lockers: a journal (one entry per run) and a knowledge base (one note per subject). */
export type LockerRole = 'po' | 'ba';
export type LockerKind = 'journal' | 'knowledge';

export interface LockerEntry {
  id: string;
  projectId: string;
  role: LockerRole;
  kind: LockerKind;
  title: string;
  body: string;
  tags: string[];
  taskKey?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  /** Cosine similarity, on semantic search results. */
  score?: number;
}

export interface TeamMember {
  id: string;
  name: string;
  role: string;
  kind: AssigneeKind;
  cliKind?: AgentCliKind;
  avatarUrl?: string;
  cliBinary?: string;
}

export interface AgentRunMeta {
  agentCli: AgentCliKind;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  exitCode?: number;
  workflowRunId?: string;
  /** Server-generated receipt, owned by the authenticated n8n v2 credential. */
  costClaimId?: string;
  /** This n8n run requires the matching experiment receipt on completion. */
  experimentClaim?: boolean;
  usage?: AgentRunUsage;
  /** Set when the run is claimed: a first implementation or rework after review / a merge conflict. */
  phase?: RunPhase;
  /** 1 for the task's first Dev run, then one more for each run after it. */
  attempt?: number;
}

/**
 * What one agent CLI run consumed, as cadence-run reads it from the CLI's JSON output.
 * A field the CLI does not report is absent, never 0 (Codex and agy report no cost).
 */
export interface AgentRunUsage {
  agentCli?: AgentCliKind;
  durationMs?: number;
  inputTokens?: number;
  /** Part of inputTokens served from the prompt cache. */
  cachedInputTokens?: number;
  outputTokens?: number;
  /** Thinking / reasoning tokens, when reported separately from outputTokens. */
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  numTurns?: number;
  model?: string;
  /** The worker account that ran it (cadence-auth): "default" or a named Codex/agy login. */
  agentAccount?: string;
  /** Run with the orchestrate label: the agent split the work across subagents. */
  orchestrated?: boolean;
}

export type AgentRunOutcome = 'succeeded' | 'failed';

/** One reported agent run: the telemetry record behind the Agent Usage view. */
export interface AgentRun extends AgentRunUsage {
  id: string;
  projectId: string;
  taskId: string | null;
  taskKey: string;
  botRole?: BotRole;
  agentCli: AgentCliKind;
  outcome: AgentRunOutcome;
  exitCode?: number;
  workflowRunId?: string;
  branch?: string;
  startedAt?: string;
  finishedAt: string;
  /** Absent on Dev runs recorded before phases were tracked. */
  phase?: RunPhase;
  /** Dev runs only: which run of the task this was. */
  attempt?: number;
}

export interface Task {
  id: string;
  projectId: string;
  key: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  type: TaskType;
  storyPoints: number;
  sprintId: string | null;
  assigneeId: string | null;
  labels: string[];
  repoBranch: string;
  prUrl: string;
  pipelineState: PipelineState;
  lastAgentRun?: AgentRunMeta;
  specRevision?: number;
  /** The ticket whose review found this bug (a finding spun off, or a defect found after merge). */
  foundInTaskId?: string | null;
  /** The epic this ticket belongs to. Epics themselves have none. */
  parentId?: string | null;
  /** Set on epics only: idea (raw note) -> active (PO accepted) -> done, or rejected. */
  epicState?: EpicState;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ---- Reviews: Bug Police audits and QC runs on a ticket's repoBranch ----

/** audit = Bug Police (17:00), qc = QC EOD (18:00). */
export type ReviewKind = 'audit' | 'qc';
export type ReviewVerdict = 'pass' | 'fail';
export type FindingSeverity = 'low' | 'medium' | 'high' | 'urgent';
/** open: must be fixed on the ticket's branch; spun_off: moved to its own backlog ticket. */
export type FindingState = 'open' | 'fixed' | 'wont_fix' | 'spun_off';

export interface ReviewFinding {
  reason?: FindingReason;
  id: string;
  reviewId: string;
  taskId: string;
  severity: FindingSeverity;
  title: string;
  detail: string;
  file: string;
  line: number | null;
  /** Log excerpt, failing command, reproduction or link. */
  evidence: string;
  state: FindingState;
  /** The backlog ticket this finding was spun off into. */
  spunOffTaskId: string | null;
  resolutionNote: string;
  updatedAt: string;
}

export interface AcceptanceResult {
  /** "AC-1", as the ticket's spec numbers it. */
  id: string;
  result: 'pass' | 'fail';
  /** The criterion's text when QC checked it (set by the server; absent on reviews from before V9). */
  text?: string;
  /** The test (or command) that shows it. */
  test?: string;
  evidence?: string;
}

/** QC's TDD evidence: the tests run at the test-first commit (must fail) and at the reviewed HEAD (must pass). */
export interface TddEvidence {
  /** The branch's "<KEY> red:" commit. */
  redCommit: string;
  /** The test command QC ran at both commits. */
  command: string;
  redResult: 'fail' | 'pass';
  greenResult: 'fail' | 'pass';
  /** Why the red run failed (the assertion), or what went wrong. */
  note?: string;
}

/** One review run on a ticket: append-only, newest first in lists. */
export interface TaskReview {
  id: string;
  projectId: string;
  taskId: string;
  kind: ReviewKind;
  verdict: ReviewVerdict;
  /** Who ran it, e.g. "Bug Police" or "QC EOD". */
  reviewer: string;
  agentCli?: AgentCliKind;
  /** The repoBranch commit that was reviewed. */
  commitSha: string;
  branch: string;
  summary: string;
  /** Test evidence: CI output, AC checklist, links. Markdown. */
  evidence: string;
  createdAt: string;
  findings: ReviewFinding[];
  acceptance: AcceptanceResult[];
  tdd?: TddEvidence;
  specRevision: number;
}

export interface BurndownPoint {
  day: string;
  remaining: number;
  ideal: number;
}

export interface Sprint {
  id: string;
  projectId: string;
  name: string;
  goal: string;
  status: SprintStatus;
  startDate: string;
  endDate: string;
  committedPoints: number;
  completedPoints: number;
  historicalAgentPoints?: number;
  historicalHumanPoints?: number;
  burndown?: BurndownPoint[];
}

export interface ActivityEvent {
  id: string;
  projectId: string | null;
  timestamp: string;
  actorName: string;
  actorKind: 'human' | 'agent' | 'n8n';
  agentCli?: AgentCliKind;
  action: string;
  taskKey?: string;
  taskId?: string;
  details?: string;
}

export interface ApiTokenPublic {
  id: string;
  name: string;
  prefix: string;
  agentCli: AgentCliKind | 'n8n' | 'all';
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SprintVelocityRow {
  sprintId: string;
  sprintName: string;
  status: SprintStatus;
  committedPoints: number;
  completedPoints: number;
  agentCompletedPoints: number;
  humanCompletedPoints: number;
  completionRate: number;
}

export interface AgentThroughputRow {
  id: string;
  name: string;
  role: string;
  kind: AssigneeKind;
  cliKind?: AgentCliKind;
  completedPoints: number;
  activePoints: number;
  completedTasks: number;
  activeTasks: number;
}

export interface VelocitySnapshot {
  sprints: SprintVelocityRow[];
  averageVelocity: number;
  agentSharePercent: number;
  activeSprintProgress: {
    sprintId: string | null;
    sprintName: string;
    totalPoints: number;
    /** Points delivered: ready_to_release + done. */
    completedPoints: number;
    /** Points still to do: ready, in_progress, in_review, ready_to_merge. */
    remainingPoints: number;
    pointsByStatus: Record<TaskStatus, number>;
    totalTasks: number;
    /** Tickets in ready_to_release or done. */
    doneTasks: number;
    /** Tickets in progress or with an agent run queued, claimed or running. */
    wipTasks: number;
    /** Every ticket is ready_to_release or done. */
    readyToClose: boolean;
    burndown: BurndownPoint[];
  };
  agentBreakdown: AgentThroughputRow[];
}

export interface WorkspaceState {
  projects: Project[];
  members: TeamMember[];
  sprints: Sprint[];
  tasks: Task[];
  activities: ActivityEvent[];
  /** Most recent agent runs, newest first (capped server-side). */
  agentRuns: AgentRun[];
  /** Recent reviews with their findings, newest first (capped server-side). */
  reviews: TaskReview[];
  velocityByProject: Record<string, VelocitySnapshot>;
  tokens: ApiTokenPublic[];
  envTokenConfigured: boolean;
}

export interface ProjectScopedPayload {
  projectId: string;
  velocity: VelocitySnapshot;
}

export type RealtimeMessage =
  | { type: 'init'; payload: WorkspaceState }
  | { type: 'project:created'; payload: ProjectScopedPayload & { project: Project } }
  | { type: 'project:updated'; payload: { project: Project } }
  | { type: 'project:deleted'; payload: { projectId: string } }
  | { type: 'task:created'; payload: ProjectScopedPayload & { task: Task } }
  | { type: 'task:updated'; payload: ProjectScopedPayload & { task: Task } }
  | { type: 'task:deleted'; payload: ProjectScopedPayload & { taskId: string } }
  | { type: 'sprint:created'; payload: ProjectScopedPayload & { sprint: Sprint } }
  | { type: 'sprint:updated'; payload: ProjectScopedPayload & { sprint: Sprint; sprints: Sprint[]; tasks: Task[] } }
  | { type: 'activity:created'; payload: ActivityEvent }
  | { type: 'run:recorded'; payload: AgentRun }
  | { type: 'review:recorded'; payload: TaskReview }
  | { type: 'review:updated'; payload: TaskReview }
  | { type: 'tokens:updated'; payload: ApiTokenPublic[] };

export interface CapacityWindow {
  remaining: number | null;
  reset: number | null;
}

export interface CliCapacity {
  short: CapacityWindow;
  week: CapacityWindow;
  active: number;
  checkedAt: number;
  blockedUntil: number;
}

/** One worker login (cadence-auth). Credentials stay on the worker; this is its metadata and quota. */
export interface AccountCapacity extends CliCapacity {
  cli: AgentCliKind;
  name: string;
  enabled: boolean;
  /** null: the worker could not tell. */
  loggedIn: boolean | null;
  priority: number;
  /** 0: no limit. */
  maxJobs: number;
  /** Project keys and roles it is limited to; empty means all. */
  projects: string[];
  roles: string[];
}

/**
 * Per CLI, the best of its accounts (paused only while all are); then every account. `pool` names
 * the CLIs a run may be switched between (CADENCE_BALANCE_CLIS, default codex and agy); a CLI outside
 * it balances across its own accounts only. Older workers report codex and agy alone.
 */
export type AgentCapacity = Record<'codex' | 'agy', CliCapacity> &
  Partial<Record<'claude-code' | 'grok', CliCapacity>> & { accounts?: AccountCapacity[]; pool?: AgentCliKind[] };

/** The settings of a worker account that the board can change. */
export interface AccountSettings {
  enabled: boolean;
  priority: number;
  maxJobs: number;
  projects: string[];
  roles: string[];
}

export type AccountJobAction = 'login' | 'logout' | 'remove' | 'set';
export type AccountJobState = 'queued' | 'running' | 'awaiting_user' | 'awaiting_code' | 'succeeded' | 'failed';

/**
 * One account change asked for on the board and carried out by the worker. A login shows the
 * provider's sign-in URL (and Codex's one-time code); agy then waits for the authorization code.
 * Jobs live in the dashboard's memory only; credentials and authorization codes are never stored.
 */
export interface AccountJob {
  id: string;
  action: AccountJobAction;
  cli: AgentCliKind;
  name: string;
  state: AccountJobState;
  url?: string;
  userCode?: string;
  message?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgentAccountsState {
  accounts: AccountCapacity[];
  /** When the worker last reported capacity (ms epoch), 0 if never. */
  reportedAt: number;
  /** Whether the worker is listening for account commands right now. */
  workerConnected: boolean;
  jobs: AccountJob[];
  now: number;
}
