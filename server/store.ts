import { finishExperimentTask } from './n8nExperiments.ts';
import { createSupabaseExperimentStore } from './supabaseExperiments.ts';
import { isFindingReason, type FindingReason } from '../src/shared/failureReasons.ts';
import fs from 'node:fs';
import { estimateRunCost, parseCostPriceTable, type PriceEntry } from './costPricing.ts';
import { createSupabaseEpicReportSource } from './supabaseEpicReports.ts';
import type { EpicReportData } from './epicReport.ts';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  ActivityEvent,
  AcceptanceResult,
  TddEvidence,
  AgentCliKind,
  AgentRun,
  AgentRunMeta,
  ApiTokenPublic,
  BotRole,
  RunPhase,
  EpicState,
  FindingSeverity,
  FindingState,
  PipelineState,
  Project,
  ReviewFinding,
  ReviewKind,
  ReviewVerdict,
  Sprint,
  SprintStatus,
  Task,
  TaskPriority,
  TaskReview,
  TaskStatus,
  TaskType,
  TeamMember,
  VelocitySnapshot,
  WorkspaceState,
} from '../src/shared/types.ts';
import { computeVelocity, hydrateSprints } from './metrics.ts';
import { DEFAULT_TASK_STATUS, isDelivered } from '../src/shared/workflow.ts';
import { createSeedData } from './seed.ts';

import {
  claimCostedTask,
  finishCostedTask,
  resetProtectedTaskAllowance,
  setWorkspaceCostLimits,
  type CostLimits,
} from './costClaims.ts';

export type TokenScope = AgentCliKind | 'n8n' | 'all';

export interface TaskPatch {
  title?: string;
  description?: string;
  specRevision?: number;
  status?: TaskStatus;
  priority?: TaskPriority;
  type?: TaskType;
  storyPoints?: number;
  sprintId?: string | null;
  assigneeId?: string | null;
  labels?: string[];
  repoBranch?: string;
  prUrl?: string;
  pipelineState?: PipelineState;
  lastAgentRun?: AgentRunMeta;
  foundInTaskId?: string | null;
  parentId?: string | null;
  epicState?: EpicState;
}

export type TaskInput = TaskPatch & { title: string };

export interface SprintPatch {
  name?: string;
  goal?: string;
  status?: SprintStatus;
  startDate?: string;
  endDate?: string;
}

export interface FindingInput {
  reason?: FindingReason;
  severity: FindingSeverity;
  title: string;
  detail: string;
  file: string;
  line: number | null;
  evidence: string;
  state: FindingState;
  spunOffTaskId: string | null;
}

export interface ReviewInput {
  projectId: string;
  taskId: string;
  kind: ReviewKind;
  verdict: ReviewVerdict;
  reviewer: string;
  agentCli?: AgentCliKind;
  commitSha: string;
  branch: string;
  summary: string;
  evidence: string;
  findings: FindingInput[];
  acceptance: AcceptanceResult[];
  tdd?: TddEvidence;
  specRevision: number;
}

const ACTIVITY_LIMIT = 300;
/** Reviews in the workspace snapshot; older ones are still served per task. */
const REVIEW_LIMIT = 1000;
/** Runs in the workspace snapshot: enough for the Agent Usage view's 90-day window on a busy board. */
const AGENT_RUN_LIMIT = 2000;
/** Ids and issue keys only ever contain these characters; anything else cannot match a row. */
const REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function hashSecret(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class StoreError extends Error {
  constructor(
    message: string,
    public readonly status = 500
  ) {
    super(message);
  }
}

const shortId = (prefix: string, len = 8) => `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, len)}`;

// ---------------------------------------------------------------------------
// Row mappers (snake_case Postgres rows <-> camelCase API objects)
// ---------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

const toProject = (r: Row): Project => ({
  id: r.id,
  key: r.key,
  name: r.name,
  description: r.description ?? '',
  repoPath: r.repo_path ?? '',
  specGate: r.spec_gate === true,
  costLimitsActive: r.cost_limits_active === true,
  costLimits: r.limits ?? null,
  createdAt: r.created_at,
  ...(r.release_requested_at ? { releaseRequestedAt: r.release_requested_at } : {}),
  ...(r.archived_at ? { archivedAt: r.archived_at } : {}),
  ...(r.release_bundle ? { releaseBundle: r.release_bundle } : {}),
});

const toMember = (r: Row): TeamMember => ({
  id: r.id,
  name: r.name,
  role: r.role ?? '',
  kind: r.kind,
  ...(r.cli_kind ? { cliKind: r.cli_kind } : {}),
  ...(r.cli_binary ? { cliBinary: r.cli_binary } : {}),
  ...(r.avatar_url ? { avatarUrl: r.avatar_url } : {}),
});

const fromMember = (m: TeamMember): Row => ({
  id: m.id,
  name: m.name,
  role: m.role,
  kind: m.kind,
  cli_kind: m.cliKind ?? null,
  cli_binary: m.cliBinary ?? null,
  avatar_url: m.avatarUrl ?? null,
});

const toSprint = (r: Row): Sprint => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  goal: r.goal ?? '',
  status: r.status,
  startDate: r.start_date,
  endDate: r.end_date,
  committedPoints: r.committed_points ?? 0,
  completedPoints: r.completed_points ?? 0,
  ...(r.historical_agent_points != null ? { historicalAgentPoints: r.historical_agent_points } : {}),
  ...(r.historical_human_points != null ? { historicalHumanPoints: r.historical_human_points } : {}),
});

const fromSprint = (s: Sprint): Row => ({
  id: s.id,
  project_id: s.projectId,
  name: s.name,
  goal: s.goal,
  status: s.status,
  start_date: s.startDate,
  end_date: s.endDate,
  committed_points: s.committedPoints,
  completed_points: s.completedPoints,
  historical_agent_points: s.historicalAgentPoints ?? null,
  historical_human_points: s.historicalHumanPoints ?? null,
});

const toTask = (r: Row): Task => ({
  id: r.id,
  projectId: r.project_id,
  key: r.key,
  title: r.title,
  description: r.description ?? '',
  status: r.status,
  priority: r.priority,
  type: r.type,
  storyPoints: r.story_points,
  sprintId: r.sprint_id,
  assigneeId: r.assignee_id,
  labels: r.labels ?? [],
  repoBranch: r.repo_branch ?? '',
  prUrl: r.pr_url ?? '',
  pipelineState: r.pipeline_state,
  specRevision: r.spec_revision ?? 1,
  ...(r.last_agent_run ? { lastAgentRun: r.last_agent_run } : {}),
  ...(r.found_in_task_id ? { foundInTaskId: r.found_in_task_id } : {}),
  ...(r.parent_id ? { parentId: r.parent_id } : {}),
  ...(r.epic_state ? { epicState: r.epic_state } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  completedAt: r.completed_at,
});

const fromTask = (t: Task): Row => ({
  id: t.id,
  project_id: t.projectId,
  key: t.key,
  title: t.title,
  description: t.description,
  status: t.status,
  priority: t.priority,
  type: t.type,
  story_points: t.storyPoints,
  sprint_id: t.sprintId,
  assignee_id: t.assigneeId,
  labels: t.labels,
  repo_branch: t.repoBranch,
  pr_url: t.prUrl,
  pipeline_state: t.pipelineState,
  spec_revision: t.specRevision ?? 1,
  last_agent_run: t.lastAgentRun ?? null,
  found_in_task_id: t.foundInTaskId ?? null,
  parent_id: t.parentId ?? null,
  epic_state: t.epicState ?? null,
  created_at: t.createdAt,
  updated_at: t.updatedAt,
  completed_at: t.completedAt,
});

const toFinding = (r: Row): ReviewFinding => ({
  id: r.id,
  reviewId: r.review_id,
  taskId: r.task_id,
  severity: r.severity,
  title: r.title,
  detail: r.detail ?? '',
  ...(isFindingReason(r.reason) ? { reason: r.reason } : {}),
  file: r.file ?? '',
  line: r.line ?? null,
  evidence: r.evidence ?? '',
  state: r.state,
  spunOffTaskId: r.spun_off_task_id ?? null,
  resolutionNote: r.resolution_note ?? '',
  updatedAt: r.updated_at,
});

/** A task_reviews row with its review_findings embedded (PostgREST resource embedding). */
const toReview = (r: Row): TaskReview => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id,
  kind: r.kind,
  verdict: r.verdict,
  reviewer: r.reviewer ?? '',
  ...(r.agent_cli ? { agentCli: r.agent_cli } : {}),
  commitSha: r.commit_sha ?? '',
  branch: r.branch ?? '',
  summary: r.summary ?? '',
  evidence: r.evidence ?? '',
  createdAt: r.created_at,
  specRevision: r.spec_revision ?? 1,
  acceptance: Array.isArray(r.acceptance) ? r.acceptance : [],
  ...(r.tdd ? { tdd: r.tdd } : {}),
  findings: ((r.review_findings ?? []) as Row[])
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(toFinding),
});

const REVIEW_SELECT = '*, review_findings(*)';

const toActivity = (r: Row): ActivityEvent => ({
  id: r.id,
  projectId: r.project_id,
  timestamp: r.occurred_at,
  actorName: r.actor_name,
  actorKind: r.actor_kind,
  ...(r.agent_cli ? { agentCli: r.agent_cli } : {}),
  action: r.action,
  ...(r.task_key ? { taskKey: r.task_key } : {}),
  ...(r.task_id ? { taskId: r.task_id } : {}),
  ...(r.details ? { details: r.details } : {}),
});

/** bigint and numeric columns may arrive as strings; null stays absent. */
const optNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
};

const toAgentRun = (r: Row): AgentRun => {
  const run: AgentRun = {
    id: r.id,
    projectId: r.project_id,
    taskId: r.task_id ?? null,
    taskKey: r.task_key,
    agentCli: r.agent_cli,
    outcome: r.outcome,
    finishedAt: r.finished_at,
  };
  const optional: Partial<AgentRun> = {
    botRole: r.bot_role ?? undefined,
    exitCode: optNumber(r.exit_code),
    workflowRunId: r.workflow_run_id ?? undefined,
    branch: r.branch ?? undefined,
    model: r.model ?? undefined,
    startedAt: r.started_at ?? undefined,
    durationMs: optNumber(r.duration_ms),
    inputTokens: optNumber(r.input_tokens),
    cachedInputTokens: optNumber(r.cached_input_tokens),
    outputTokens: optNumber(r.output_tokens),
    reasoningTokens: optNumber(r.reasoning_tokens),
    totalTokens: optNumber(r.total_tokens),
    costUsd: optNumber(r.cost_usd),
    numTurns: optNumber(r.num_turns),
    orchestrated: r.orchestrated === true ? true : undefined,
    agentAccount: r.agent_account ?? undefined,
    phase: r.phase ?? undefined,
    attempt: optNumber(r.attempt),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) (run as unknown as Record<string, unknown>)[key] = value;
  }
  return run;
};

const fromAgentRun = (a: AgentRun): Row => ({
  id: a.id,
  project_id: a.projectId,
  task_id: a.taskId,
  task_key: a.taskKey,
  bot_role: a.botRole ?? null,
  agent_cli: a.agentCli,
  outcome: a.outcome,
  exit_code: a.exitCode ?? null,
  workflow_run_id: a.workflowRunId ?? null,
  branch: a.branch ?? null,
  model: a.model ?? null,
  started_at: a.startedAt ?? null,
  finished_at: a.finishedAt,
  duration_ms: a.durationMs ?? null,
  input_tokens: a.inputTokens ?? null,
  cached_input_tokens: a.cachedInputTokens ?? null,
  output_tokens: a.outputTokens ?? null,
  reasoning_tokens: a.reasoningTokens ?? null,
  total_tokens: a.totalTokens ?? null,
  cost_usd: a.costUsd ?? null,
  num_turns: a.numTurns ?? null,
  orchestrated: a.orchestrated === true,
  agent_account: a.agentAccount ?? null,
  phase: a.phase ?? null,
  attempt: a.attempt ?? null,
});

const fromActivity = (a: ActivityEvent): Row => ({
  id: a.id,
  project_id: a.projectId,
  occurred_at: a.timestamp,
  actor_name: a.actorName,
  actor_kind: a.actorKind,
  agent_cli: a.agentCli ?? null,
  action: a.action,
  task_key: a.taskKey ?? null,
  task_id: a.taskId ?? null,
  details: a.details ?? null,
});

const toPublicToken = (r: Row): ApiTokenPublic => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  agentCli: r.agent_cli,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

function taskPatchToRow(patch: TaskPatch): Row {
  const row: Row = {};
  if (patch.title !== undefined) row.title = patch.title;
  if (patch.description !== undefined) row.description = patch.description;
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.specRevision !== undefined) row.spec_revision = patch.specRevision;
  if (patch.priority !== undefined) row.priority = patch.priority;
  if (patch.type !== undefined) row.type = patch.type;
  if (patch.storyPoints !== undefined) row.story_points = patch.storyPoints;
  if (patch.sprintId !== undefined) row.sprint_id = patch.sprintId;
  if (patch.assigneeId !== undefined) row.assignee_id = patch.assigneeId;
  if (patch.labels !== undefined) row.labels = patch.labels;
  if (patch.repoBranch !== undefined) row.repo_branch = patch.repoBranch;
  if (patch.prUrl !== undefined) row.pr_url = patch.prUrl;
  if (patch.pipelineState !== undefined) row.pipeline_state = patch.pipelineState;
  if (patch.lastAgentRun !== undefined) row.last_agent_run = patch.lastAgentRun;
  if (patch.foundInTaskId !== undefined) row.found_in_task_id = patch.foundInTaskId;
  if (patch.parentId !== undefined) row.parent_id = patch.parentId;
  if (patch.epicState !== undefined) row.epic_state = patch.epicState;
  return row;
}

/** Unwraps a Supabase result. Rows are untyped (no generated types); the mappers above give them shape. */
function must(result: { data: unknown; error: { message: string; code?: string } | null }, what: string): any {
  if (result.error) {
    // 23505 = unique_violation
    if (result.error.code === '40001') throw new StoreError(`${what}: ${result.error.message}`, 409);
    if (result.error.code === '23505') throw new StoreError(`${what}: already exists.`, 409);
    throw new StoreError(`${what}: ${result.error.message}`);
  }
  return result.data;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------
export class WorkspaceStore {
  private readonly db: SupabaseClient;
  private prices: PriceEntry[] | undefined;
  private members: TeamMember[] = [];

  constructor(url: string, serviceRoleKey: string) {
    this.db = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }

  static fromEnv(): WorkspaceStore {
    const url = process.env.SUPABASE_URL?.trim();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!url || !key) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set. See README "Supabase".');
    }
    return new WorkspaceStore(url, key);
  }

  /** Waits for Supabase and the Cadence schema, then ensures the agent members (and the demo project, if enabled). */
  public async init({ attempts = 30, delayMs = 2000 } = {}): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const { error } = await this.db.from('projects').select('id').limit(1);
      if (!error) break;
      if (attempt >= attempts) {
        throw new Error(`Supabase is not reachable or the Cadence schema is missing: ${error.message}`);
      }
      console.log(`Waiting for Supabase (${attempt}/${attempts}): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    await this.seedIfEmpty();
    await this.reloadMembers();
  }

  private async seedIfEmpty(): Promise<void> {
    const seed = createSeedData();
    // The agent CLI members route work to codex / claude-code / agy, so they always exist.
    const agents = seed.members.filter((m) => m.kind === 'agent');
    must(await this.db.from('members').upsert(agents.map(fromMember), { ignoreDuplicates: true }), 'Seed agent members');

    // The demo project and its fictional team are opt-in: CADENCE_SEED_DEMO=true.
    if (process.env.CADENCE_SEED_DEMO?.trim().toLowerCase() !== 'true') return;

    const { count, error } = await this.db.from('projects').select('id', { count: 'exact', head: true });
    if (error) throw new StoreError(`Count projects: ${error.message}`);
    if ((count ?? 0) > 0) return;

    console.log(`Empty database: seeding demo project ${seed.project.key}.`);
    must(await this.db.from('members').upsert(seed.members.map(fromMember), { ignoreDuplicates: true }), 'Seed members');
    must(
      await this.db.from('projects').insert({
        id: seed.project.id,
        key: seed.project.key,
        name: seed.project.name,
        description: seed.project.description,
        spec_gate: seed.project.specGate,
        next_issue_number: seed.nextIssueNumber,
        created_at: seed.project.createdAt,
      }),
      'Seed project'
    );
    must(await this.db.from('sprints').insert(seed.sprints.map(fromSprint)), 'Seed sprints');
    must(await this.db.from('tasks').insert(seed.tasks.map(fromTask)), 'Seed tasks');
    must(await this.db.from('activities').insert(seed.activities.map(fromActivity)), 'Seed activities');
  }

  private async reloadMembers(): Promise<void> {
    const rows = must(await this.db.from('members').select('*').order('created_at'), 'Load members');
    this.members = rows.map(toMember);
  }

  // ---- Members (workspace-wide, cached: they only change through the database) ----
  public getMembers(): TeamMember[] {
    return this.members;
  }

  public getMemberById(id: string | null | undefined): TeamMember | undefined {
    if (!id) return undefined;
    return this.members.find((m) => m.id === id);
  }

  public getMemberByAgentCli(cli: AgentCliKind): TeamMember | undefined {
    return this.members.find((m) => m.kind === 'agent' && m.cliKind === cli);
  }

  // ---- Projects ----
  public async listProjects(): Promise<Project[]> {
    const rows = must(await this.db.from('projects').select('*').order('created_at'), 'List projects');
    return rows.map(toProject);
  }

  /** Finds a project by id (`prj-...`) or key (`CAD`, case-insensitive). */
  public async findProject(ref: string): Promise<Project | null> {
    const trimmed = ref.trim();
    if (!REF_PATTERN.test(trimmed)) return null;
    const rows = must(
      await this.db
        .from('projects')
        .select('*')
        .or(`id.eq.${trimmed.toLowerCase()},key.eq.${trimmed.toUpperCase()}`)
        .limit(1),
      'Find project'
    );
    return rows[0] ? toProject(rows[0]) : null;
  }

  public async createProject(input: { key: string; name: string; description: string; repoPath: string }): Promise<Project> {
    const row = must(
      await this.db
        .from('projects')
        .insert({ id: shortId('prj'), key: input.key, name: input.name, description: input.description, repo_path: input.repoPath })
        .select('*')
        .single(),
      `Project key ${input.key}`
    );
    return toProject(row);
  }

  public async updateProject(id: string, patch: { name?: string; description?: string; repoPath?: string; specGate?: boolean }): Promise<Project | null> {
    const row: Row = {};
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.description !== undefined) row.description = patch.description;
    if (patch.repoPath !== undefined) row.repo_path = patch.repoPath;
    if (patch.specGate !== undefined) row.spec_gate = patch.specGate;
    if (Object.keys(row).length === 0) return this.findProject(id);
    const rows = must(await this.db.from('projects').update(row).eq('id', id).select('*'), 'Update project');
    return rows[0] ? toProject(rows[0]) : null;
  }

  /**
   * Release lifecycle of a project: 'requested' (a human asked for it), 'archived' (the worker packed the
   * bundle), or 'reopened' (back to work; the bundle name is kept for reference).
   */
  public async setProjectRelease(
    id: string,
    step: { kind: 'requested' } | { kind: 'archived'; bundle: string } | { kind: 'reopened' }
  ): Promise<Project | null> {
    const now = new Date().toISOString();
    const row =
      step.kind === 'requested'
        ? { release_requested_at: now }
        : step.kind === 'archived'
          ? { archived_at: now, release_bundle: step.bundle }
          : { archived_at: null, release_requested_at: null };
    const rows = must(await this.db.from('projects').update(row).eq('id', id).select('*'), 'Archive project');
    return rows[0] ? toProject(rows[0]) : null;
  }

  /** The Supabase client, for modules with tables of their own (server/lockers.ts). */
  public get client(): SupabaseClient {
    return this.db;
  }

  /** Deletes the project with its sprints, tasks and activity (ON DELETE CASCADE). */
  public async deleteProject(id: string): Promise<Project | null> {
    const rows = must(await this.db.from('projects').delete().eq('id', id).select('*'), 'Delete project');
    return rows[0] ? toProject(rows[0]) : null;
  }

  // ---- API tokens (workspace-wide) ----
  public async getPublicTokens(): Promise<ApiTokenPublic[]> {
    const rows = must(
      await this.db
        .from('api_tokens')
        .select('id, name, prefix, agent_cli, created_at, last_used_at')
        .order('created_at', { ascending: false }),
      'List tokens'
    );
    return rows.map(toPublicToken);
  }

  public async createApiToken(name: string, agentCli: TokenScope): Promise<{ record: ApiTokenPublic; plainToken: string }> {
    const plainToken = `cad_live_${crypto.randomBytes(24).toString('hex')}`;
    const row = must(
      await this.db
        .from('api_tokens')
        .insert({
          id: shortId('tok'),
          name,
          prefix: `${plainToken.slice(0, 14)}...`,
          token_hash: hashSecret(plainToken),
          agent_cli: agentCli,
        })
        .select('id, name, prefix, agent_cli, created_at, last_used_at')
        .single(),
      'Create token'
    );
    return { record: toPublicToken(row), plainToken };
  }

  public async revokeApiToken(id: string): Promise<boolean> {
    const rows = must(await this.db.from('api_tokens').delete().eq('id', id).select('id'), 'Revoke token');
    return rows.length > 0;
  }

  public async verifyExternalToken(rawToken: string): Promise<{ valid: boolean; tokenName?: string; tokenId?: string; tokenScope?: TokenScope }> {
    if (!rawToken || rawToken.length > 256) return { valid: false };
    const candidateHash = hashSecret(rawToken);
    const envToken = process.env.AGENT_API_TOKEN?.trim();
    if (envToken && safeEqualHex(candidateHash, hashSecret(envToken))) {
      return { valid: true, tokenName: 'Environment Token' };
    }
    // The lookup is by SHA-256 digest, so timing reveals nothing about the raw token.
    const rows = must(
      await this.db
        .from('api_tokens')
        .update({ last_used_at: new Date().toISOString() })
        .eq('token_hash', candidateHash)
        .select('id, name, agent_cli'),
      'Verify token'
    );
    return rows[0] ? { valid: true, tokenName: rows[0].name, tokenId: rows[0].id, tokenScope: rows[0].agent_cli } : { valid: false };
  }

  // ---- Tasks ----
  public async findTask(ref: string): Promise<Task | null> {
    const trimmed = ref.trim();
    if (!REF_PATTERN.test(trimmed)) return null;
    const rows = must(
      await this.db
        .from('tasks')
        .select('*')
        .or(`id.eq.${trimmed.toLowerCase()},key.eq.${trimmed.toUpperCase()}`)
        .limit(1),
      'Find task'
    );
    return rows[0] ? toTask(rows[0]) : null;
  }

  /** Tickets whose epic is `epicId`, oldest first. */
  public async listChildren(epicId: string): Promise<Task[]> {
    return must(
      await this.db.from('tasks').select('*').eq('parent_id', epicId).order('created_at'),
      'List epic children'
    ).map(toTask);
  }

  public async listTasks(projectId?: string): Promise<Task[]> {
    let query = this.db.from('tasks').select('*').order('created_at', { ascending: false });
    if (projectId) query = query.eq('project_id', projectId);
    return must(await query, 'List tasks').map(toTask);
  }

  public async createTask(projectId: string, input: TaskInput): Promise<Task> {
    const project = must(await this.db.from('projects').select('key').eq('id', projectId).maybeSingle(), 'Load project');
    if (!project) throw new StoreError('Project not found.', 404);
    const num = must(await this.db.rpc('cadence_next_issue_number', { p_project_id: projectId }), 'Reserve issue number');

    const nowIso = new Date().toISOString();
    const status: TaskStatus = input.status ?? DEFAULT_TASK_STATUS;
    const task: Task = {
      id: shortId('tsk'),
      projectId,
      key: `${project.key}-${num}`,
      title: input.title,
      description: input.description ?? '',
      status,
      priority: input.priority ?? 'medium',
      type: input.type ?? 'task',
      storyPoints: input.storyPoints ?? 3,
      sprintId: input.sprintId ?? null,
      assigneeId: input.assigneeId ?? null,
      labels: input.labels ?? [],
      repoBranch: input.repoBranch ?? '',
      prUrl: input.prUrl ?? '',
      pipelineState: input.pipelineState ?? 'idle',
      ...(input.lastAgentRun ? { lastAgentRun: input.lastAgentRun } : {}),
      ...(input.foundInTaskId ? { foundInTaskId: input.foundInTaskId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...(input.epicState ? { epicState: input.epicState } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: (input.epicState ? input.epicState === 'done' : isDelivered(status)) ? nowIso : null,
    };
    const row = must(await this.db.from('tasks').insert(fromTask(task)).select('*').single(), 'Create task');
    return toTask(row);
  }

  public async updateTask(id: string, patch: TaskPatch, previous?: Task, compareVersion = false): Promise<Task | null> {
    const row = taskPatchToRow(patch);
    const nowIso = new Date().toISOString();
    row.updated_at = nowIso;
    if (patch.status !== undefined) {
      // completedAt marks delivery (ready_to_release or done); moving between those keeps it.
      row.completed_at = isDelivered(patch.status)
        ? previous && isDelivered(previous.status)
          ? previous.completedAt
          : nowIso
        : null;
    }
    if (patch.epicState !== undefined) {
      // An epic's completedAt marks when it was closed as done.
      row.completed_at =
        patch.epicState === 'done' ? (previous?.epicState === 'done' ? previous.completedAt : nowIso) : null;
    }
    let query = this.db.from('tasks').update(row).eq('id', id);
    if (compareVersion && previous) query = query.eq('spec_revision', previous.specRevision ?? 1).eq('updated_at', previous.updatedAt);
    const rows = must(await query.select('*'), 'Update task');
    if (compareVersion && rows.length === 0) throw new StoreError('Ticket changed; reload it and retry.', 409);
    return rows[0] ? toTask(rows[0]) : null;
  }

  public async deleteTask(id: string): Promise<Task | null> {
    const rows = must(await this.db.from('tasks').delete().eq('id', id).select('*'), 'Delete task');
    return rows[0] ? toTask(rows[0]) : null;
  }

  public async claimNextQueuedTask(options: {
    projectId?: string;
    agentCli?: AgentCliKind;
    taskRef?: string;
    workflowRunId?: string;
  }): Promise<{ task: Task; agentCli: AgentCliKind } | null> {
    if (options.taskRef && !REF_PATTERN.test(options.taskRef)) return null;
    const rows = must(
      await this.db.rpc('cadence_claim_next_task', {
        p_project_id: options.projectId ?? null,
        p_agent_cli: options.agentCli ?? null,
        p_task_ref: options.taskRef ?? null,
        p_workflow_run_id: options.workflowRunId ?? null,
      }),
      'Claim task'
    ) as { task_id: string; agent_cli: AgentCliKind }[] | null;
    if (!rows?.[0]) return null;
    const task = await this.findTask(rows[0].task_id);
    return task ? { task, agentCli: rows[0].agent_cli } : null;
  }

  // ---- Sprints ----
  public async listSprints(projectId?: string): Promise<Sprint[]> {
    let sprintQuery = this.db.from('sprints').select('*').order('start_date');
    if (projectId) sprintQuery = sprintQuery.eq('project_id', projectId);
    const [sprints, tasks] = await Promise.all([
      sprintQuery.then((r) => must(r, 'List sprints').map(toSprint)),
      this.listTasks(projectId),
    ]);
    return hydrateSprints(sprints, tasks);
  }

  public async getSprint(id: string): Promise<Sprint | null> {
    if (!REF_PATTERN.test(id)) return null;
    const row = must(await this.db.from('sprints').select('*').eq('id', id).maybeSingle(), 'Load sprint');
    return row ? toSprint(row) : null;
  }

  public async createSprint(
    projectId: string,
    input: { name: string; goal: string; startDate: string; endDate: string }
  ): Promise<Sprint> {
    const sprint: Sprint = {
      id: shortId('spr', 6),
      projectId,
      name: input.name,
      goal: input.goal,
      status: 'planned',
      startDate: input.startDate,
      endDate: input.endDate,
      committedPoints: 0,
      completedPoints: 0,
    };
    const row = must(await this.db.from('sprints').insert(fromSprint(sprint)).select('*').single(), 'Create sprint');
    return toSprint(row);
  }

  public async updateSprint(sprintId: string, patch: SprintPatch): Promise<{ sprint: Sprint; started: boolean; rolledTasks: Task[]; releasedTasks: Task[] } | null> {
    const sprint = await this.getSprint(sprintId);
    if (!sprint) return null;

    const row: Row = {};
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.goal !== undefined) row.goal = patch.goal;
    if (patch.startDate !== undefined) row.start_date = patch.startDate;
    if (patch.endDate !== undefined) row.end_date = patch.endDate;

    let rolledTasks: Task[] = [];
    let releasedTasks: Task[] = [];
    if (patch.status && patch.status !== sprint.status) {
      row.status = patch.status;
      if (patch.status === 'active') {
        // One active sprint per project (also enforced by a unique index).
        must(
          await this.db
            .from('sprints')
            .update({ status: 'completed' })
            .eq('project_id', sprint.projectId)
            .eq('status', 'active')
            .neq('id', sprint.id),
          'Close active sprint'
        );
      } else if (patch.status === 'completed') {
        // Sprint closeout: work merged into sprint-<N> is released (ready_to_release -> done),
        // metrics are frozen, and unfinished work moves back to the backlog.
        let sprintTasks: Task[] = must(await this.db.from('tasks').select('*').eq('sprint_id', sprint.id), 'Load sprint tasks').map(toTask);
        const releaseIds = sprintTasks.filter((t) => t.status === 'ready_to_release').map((t) => t.id);
        if (releaseIds.length > 0) {
          releasedTasks = must(
            await this.db
              .from('tasks')
              .update({ status: 'done', updated_at: new Date().toISOString() })
              .in('id', releaseIds)
              .select('*'),
            'Release tasks'
          ).map(toTask);
          const byId = new Map(releasedTasks.map((t) => [t.id, t]));
          sprintTasks = sprintTasks.map((t) => byId.get(t.id) ?? t);
        }
        const done = sprintTasks.filter((t) => t.status === 'done');
        const agentPoints = done
          .filter((t) => this.getMemberById(t.assigneeId)?.kind === 'agent')
          .reduce((s, t) => s + t.storyPoints, 0);
        row.committed_points = sprintTasks.reduce((s, t) => s + t.storyPoints, 0);
        row.completed_points = done.reduce((s, t) => s + t.storyPoints, 0);
        row.historical_agent_points = agentPoints;
        row.historical_human_points = row.completed_points - agentPoints;

        const unfinishedIds = sprintTasks.filter((t) => t.status !== 'done').map((t) => t.id);
        if (unfinishedIds.length > 0) {
          rolledTasks = must(
            await this.db
              .from('tasks')
              .update({ sprint_id: null, updated_at: new Date().toISOString() })
              .in('id', unfinishedIds)
              .select('*'),
            'Roll over tasks'
          ).map(toTask);
        }
      }
    }

    if (Object.keys(row).length > 0) {
      must(await this.db.from('sprints').update(row).eq('id', sprint.id), 'Update sprint');
    }
    const hydrated = (await this.listSprints(sprint.projectId)).find((s) => s.id === sprint.id) ?? sprint;
    return { sprint: hydrated, started: row.status === 'active', rolledTasks, releasedTasks };
  }

  // ---- Activity ----
  public async addActivity(input: Omit<ActivityEvent, 'id' | 'timestamp'>): Promise<ActivityEvent> {
    const event: ActivityEvent = { ...input, id: shortId('act'), timestamp: new Date().toISOString() };
    must(await this.db.from('activities').insert(fromActivity(event)), 'Record activity');
    return event;
  }

  // ---- Agent run telemetry ----
  private estimateUsageCost(run: Pick<AgentRun, 'model' | 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'costUsd'>) {
    if (this.prices === undefined) {
      this.prices = [];
      const file = process.env.CADENCE_PRICES?.trim();
      if (file) {
        try {
          this.prices = parseCostPriceTable(JSON.parse(fs.readFileSync(file, 'utf8')));
        } catch {
          console.warn('CADENCE_PRICES could not be loaded; unreported costs remain unknown.');
        }
      }
    }
    return run.costUsd === undefined ? estimateRunCost(this.prices, run) : undefined;
  }

  public async recordAgentRun(input: Omit<AgentRun, 'id'>): Promise<AgentRun> {
    const run: AgentRun = { ...input, id: shortId('run') };
    const row = { ...fromAgentRun(run), est_cost_usd: this.estimateUsageCost(run) ?? null };
    const rows = must(await this.db.from('agent_runs').insert(row).select('*'), 'Record agent run');
    return rows[0] ? toAgentRun(rows[0]) : run;
  }

  public async findAgentRun(id: string): Promise<AgentRun | null> {
    const row = must(await this.db.from('agent_runs').select('*').eq('id', id).maybeSingle(), 'Find agent run');
    return row ? toAgentRun(row) : null;
  }

  public claimCostedTask(input: Parameters<typeof claimCostedTask>[1]) {
    return claimCostedTask(this.db, input);
  }

  public finishCostedTask(input: Omit<Parameters<typeof finishCostedTask>[1], 'estimatedCostUsd'>) {
    const estimatedCostUsd = input.outcome !== 'skipped' && input.metrics ? this.estimateUsageCost(input.metrics) : undefined;
    return finishCostedTask(this.db, { ...input, estimatedCostUsd });
  }

  public finishExperimentTask(input: Omit<Parameters<typeof finishExperimentTask>[1], 'estimatedCostUsd'>) {
    const estimatedCostUsd = input.outcome !== 'skipped' && input.metrics ? this.estimateUsageCost(input.metrics) : undefined;
    return finishExperimentTask(this.db, { ...input, estimatedCostUsd });
  }

  public configureCostLimits(projectId: string, limits: CostLimits | null, active: boolean) {
    return setWorkspaceCostLimits(this.db, projectId, limits, active);
  }

  public resetTaskAllowance(taskId: string) {
    return resetProtectedTaskAllowance(this.db, taskId);
  }

  public async listAgentRuns(options: { projectId?: string; taskRef?: string; botRole?: BotRole; kind?: 'task' | 'bot'; phase?: RunPhase; limit?: number } = {}): Promise<AgentRun[]> {
    let query = this.db
      .from('agent_runs')
      .select('*')
      .order('finished_at', { ascending: false })
      .limit(Math.min(Math.max(options.limit ?? AGENT_RUN_LIMIT, 1), AGENT_RUN_LIMIT));
    if (options.projectId) query = query.eq('project_id', options.projectId);
    if (options.phase) query = query.eq('phase', options.phase);
    if (options.taskRef) {
      if (!REF_PATTERN.test(options.taskRef)) return [];
      query = query.or(`task_id.eq.${options.taskRef.toLowerCase()},task_key.eq.${options.taskRef.toUpperCase()}`);
    }
    if (options.botRole) {
      query = query.eq('bot_role', options.botRole);
    } else if (options.kind === 'bot') {
      query = query.not('bot_role', 'is', null);
    } else if (options.kind === 'task') {
      query = query.is('bot_role', null);
    }
    return must(await query, 'List agent runs').map(toAgentRun);
  }

  public experimentStore() {
    return createSupabaseExperimentStore(this.db);
  }

  public loadEpicReportData(projectId: string): Promise<EpicReportData> {
    return createSupabaseEpicReportSource(this.db).loadEpicReportData(projectId);
  }

  // ---- Reviews ----
  public async createReview(input: ReviewInput): Promise<TaskReview> {
    const id = shortId('rev');
    must(
      await this.db.from('task_reviews').insert({
        id,
        project_id: input.projectId,
        task_id: input.taskId,
        kind: input.kind,
        verdict: input.verdict,
        reviewer: input.reviewer,
        agent_cli: input.agentCli ?? null,
        commit_sha: input.commitSha,
        branch: input.branch,
        summary: input.summary,
        evidence: input.evidence,
        spec_revision: input.specRevision,
        acceptance: input.acceptance,
        tdd: input.tdd ?? null,
      }),
      'Record review'
    );
    if (input.findings.length > 0) {
      must(
        await this.db.from('review_findings').insert(
          input.findings.map((f, position) => ({
            id: shortId('fnd'),
            review_id: id,
            task_id: input.taskId,
            severity: f.severity,
            title: f.title,
            detail: f.detail,
            file: f.file,
            line: f.line,
            evidence: f.evidence,
            state: f.state,
            spun_off_task_id: f.spunOffTaskId,
            reason: f.reason ?? null,
            reason_source: f.reason ? 'reviewer' : null,
            position,
          }))
        ),
        'Record findings'
      );
    }
    const review = await this.getReview(id);
    if (!review) throw new StoreError('Review vanished after insert.');
    return review;
  }

  public async getReview(id: string): Promise<TaskReview | null> {
    if (!REF_PATTERN.test(id)) return null;
    const row = must(await this.db.from('task_reviews').select(REVIEW_SELECT).eq('id', id).maybeSingle(), 'Load review');
    return row ? toReview(row) : null;
  }

  /** Reviews newest first, optionally of one task or project. */
  public async listReviews(options: { taskId?: string; projectId?: string; limit?: number } = {}): Promise<TaskReview[]> {
    let query = this.db
      .from('task_reviews')
      .select(REVIEW_SELECT)
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(options.limit ?? REVIEW_LIMIT, 1), REVIEW_LIMIT));
    if (options.taskId) query = query.eq('task_id', options.taskId);
    if (options.projectId) query = query.eq('project_id', options.projectId);
    return must(await query, 'List reviews').map(toReview);
  }

  /** The newest review of each kind on a task. */
  public async latestReviews(taskId: string): Promise<Partial<Record<ReviewKind, TaskReview>>> {
    const latest: Partial<Record<ReviewKind, TaskReview>> = {};
    for (const review of await this.listReviews({ taskId, limit: 50 })) {
      if (!latest[review.kind]) latest[review.kind] = review;
    }
    return latest;
  }

  /** Findings still open on a task, oldest first: what the Dev runner has to fix. */
  public async openFindings(taskId: string): Promise<ReviewFinding[]> {
    if (!REF_PATTERN.test(taskId)) return [];
    const rows = must(
      await this.db
        .from('review_findings')
        .select('*')
        .eq('task_id', taskId)
        .eq('state', 'open')
        .order('updated_at')
        .order('position'),
      'List open findings'
    );
    return rows.map(toFinding);
  }

  public async getFinding(id: string): Promise<ReviewFinding | null> {
    if (!REF_PATTERN.test(id)) return null;
    const row = must(await this.db.from('review_findings').select('*').eq('id', id).maybeSingle(), 'Load finding');
    return row ? toFinding(row) : null;
  }

  public async updateFinding(
    id: string,
    patch: { state?: FindingState; resolutionNote?: string; spunOffTaskId?: string | null }
  ): Promise<ReviewFinding | null> {
    const row: Row = { updated_at: new Date().toISOString() };
    if (patch.state !== undefined) row.state = patch.state;
    if (patch.resolutionNote !== undefined) row.resolution_note = patch.resolutionNote;
    if (patch.spunOffTaskId !== undefined) row.spun_off_task_id = patch.spunOffTaskId;
    const rows = must(await this.db.from('review_findings').update(row).eq('id', id).select('*'), 'Update finding');
    return rows[0] ? toFinding(rows[0]) : null;
  }

  /**
   * Closes the open findings of earlier reviews of this kind on a task: a passing review means
   * they no longer reproduce. Returns the ids of the reviews that changed.
   */
  public async closeOpenFindings(taskId: string, kind: ReviewKind, exceptReviewId: string, note: string): Promise<string[]> {
    const reviewIds = must(
      await this.db.from('task_reviews').select('id').eq('task_id', taskId).eq('kind', kind).neq('id', exceptReviewId),
      'List earlier reviews'
    ).map((r: Row) => r.id as string);
    if (reviewIds.length === 0) return [];
    const rows = must(
      await this.db
        .from('review_findings')
        .update({ state: 'fixed', resolution_note: note, updated_at: new Date().toISOString() })
        .in('review_id', reviewIds)
        .eq('state', 'open')
        .select('review_id'),
      'Close findings'
    );
    return [...new Set<string>(rows.map((r: Row) => r.review_id as string))];
  }

  // ---- Aggregates ----
  public async getVelocity(projectId: string): Promise<VelocitySnapshot> {
    const [sprints, tasks] = await Promise.all([
      this.db.from('sprints').select('*').eq('project_id', projectId).order('start_date').then((r) => must(r, 'List sprints').map(toSprint)),
      this.listTasks(projectId),
    ]);
    return computeVelocity(sprints, tasks, this.members);
  }

  public async getWorkspaceState(): Promise<WorkspaceState> {
    const [projects, sprintRows, tasks, activityRows, tokens, agentRuns, reviews] = await Promise.all([
      this.listProjects(),
      this.db.from('sprints').select('*').order('start_date').then((r) => must(r, 'List sprints')),
      this.listTasks(),
      this.db
        .from('activities')
        .select('*')
        .order('occurred_at', { ascending: false })
        .limit(ACTIVITY_LIMIT)
        .then((r) => must(r, 'List activity')),
      this.getPublicTokens(),
      this.listAgentRuns(),
      this.listReviews(),
    ]);
    const rawSprints: Sprint[] = sprintRows.map(toSprint);

    const velocityByProject: Record<string, VelocitySnapshot> = {};
    for (const project of projects) {
      velocityByProject[project.id] = computeVelocity(
        rawSprints.filter((s) => s.projectId === project.id),
        tasks.filter((t) => t.projectId === project.id),
        this.members
      );
    }

    return {
      projects,
      members: this.members,
      sprints: hydrateSprints(rawSprints, tasks),
      tasks,
      activities: activityRows.map(toActivity),
      agentRuns,
      reviews,
      velocityByProject,
      tokens,
      envTokenConfigured: Boolean(process.env.AGENT_API_TOKEN?.trim()),
    };
  }
}
