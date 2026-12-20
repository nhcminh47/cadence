import {
  claimExperimentTask, EXPERIMENT_WORKER_PROTOCOL, EXPERIMENT_WORKFLOW_ID,
  experimentWorkerEnabled, readExperimentMode, type ExperimentWorkerEnvelope,
} from './server/n8nExperiments.ts';
import { experimentResults } from './server/experimentReport.ts';
import { experimentDraftSchema } from './server/supabaseExperiments.ts';
import { FINDING_REASON_IDS, isFindingReason } from './src/shared/failureReasons.ts';
import { loadEpicReports } from './server/epicReport.ts';
import { createRoleBots, NUDGE_ROLES, type NudgeRole } from './server/roleBots.ts';
import { LOCKER_KINDS, LOCKER_ROLES, LockerError, LockerStore, MAX_LOCKER_BODY, lockerFiles } from './server/lockers.ts';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createCadenceMcpServer } from './server/mcp.ts';
import { registerWorkerAccountRoutes } from './server/workerAccounts.ts';
import { buildAgentPrompt, buildCliCommand, buildN8nWorkflowJson } from './src/shared/agentCommands.ts';
import { acceptanceSignature, coversSpec, parseSpec, qcPassCoversCommit, specGaps, unmetCriteria } from './src/shared/spec.ts';
import { AGENT_CLIS } from './src/shared/usage.ts';
import type {
  AcceptanceResult,
  TddEvidence,
  AccountCapacity,
  AgentCapacity,
  CliCapacity,
  AgentCliKind,
  AgentRunUsage,
  CostLimits,
  EpicState,
  FindingSeverity,
  FindingState,
  PipelineState,
  Project,
  RealtimeMessage,
  ReviewFinding,
  ReviewKind,
  ReviewVerdict,
  SprintStatus,
  Task,
  TaskPriority,
  TaskReview,
  TaskStatus,
  TaskType,
} from './src/shared/types.ts';
import {
  StoreError,
  WorkspaceStore,
  hashSecret,
  safeEqualHex,
  type FindingInput,
  type SprintPatch,
  type TaskPatch,
  type TokenScope,
} from './server/store.ts';
import {
  BOT_ROLE_IDS,
  DEFAULT_TASK_STATUS,
  EPIC_STATE_IDS,
  BOT_ROLE_LABELS,
  EPIC_STATE_LABELS,
  MAX_LABEL_LENGTH,
  MAX_LABELS,
  STATUS_LABELS,
  TASK_STATUS_IDS,
  defaultAgentBranch,
  dispatchBlocker,
  sprintNumber,
  sprintStoryBranch,
  epicProgress,
  isBotRole,
  isRunPhase,
  phaseForRole,
  RUN_PHASE_IDS,
  isDelivered,
  isEpicState,
  epicMoveBlocker,
  labelDef,
  labelsOnEntering,
  quotaPausedUntil,
} from './src/shared/workflow.ts';

dotenv.config();

const PORT = 3000;
const COST_WORKER_PROTOCOL = 'cadence-cost-v2';
const COST_CLAIM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COST_WORKFLOW_ID = /^[A-Za-z0-9_-]{1,60}$/;
const costWorkerEnabled = () => process.env.CADENCE_N8N_COST_V2?.trim() === 'true';
const REALTIME_SESSION_COOKIE = 'cadence_realtime_session';
const VALID_STATUSES = new Set<TaskStatus>(TASK_STATUS_IDS);
const VALID_PRIORITIES = new Set<TaskPriority>(['low', 'medium', 'high', 'urgent']);
const VALID_TYPES = new Set<TaskType>(['story', 'bug', 'task', 'chore', 'epic']);
/** A ticket's description; an epic carries the PO's vision, scope and success criteria, so it may be longer. */
const MAX_DESCRIPTION = 2000;
const MAX_EPIC_DESCRIPTION = 8000;
const VALID_AGENTS = new Set<AgentCliKind>(AGENT_CLIS);
const VALID_PIPELINE_STATES = new Set<PipelineState>([
  'idle',
  'queued',
  'claimed',
  'running',
  'completed',
  'failed',
]);
const VALID_REVIEW_KINDS = new Set<ReviewKind>(['audit', 'qc']);
const VALID_VERDICTS = new Set<ReviewVerdict>(['pass', 'fail']);
const VALID_SEVERITIES = new Set<FindingSeverity>(['low', 'medium', 'high', 'urgent']);
const MAX_FINDINGS = 50;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const REVIEW_LABEL: Record<ReviewKind, { reviewer: string; origin: string }> = {
  audit: { reviewer: 'Bug Police', origin: 'bug-police' },
  qc: { reviewer: 'QC EOD', origin: 'qc-defect' },
};
/** Statuses a failing review sends back to the Dev runner from. */
const REVIEW_STATUSES = new Set<TaskStatus>(['in_review', 'ready_to_merge']);
const VALID_SPRINT_STATUSES = new Set<SprintStatus>(['planned', 'active', 'completed']);
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
// A folder under the agent worker's repos root. Every segment starts with a letter or digit,
// so neither `..` nor an absolute path gets through.
const REPO_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type Actor = { name: string; kind: 'human' | 'agent' | 'n8n'; agentCli?: AgentCliKind };
const WORKSPACE_USER: Actor = { name: 'Workspace User', kind: 'human' };

/** An error that becomes a JSON response with the given status. */
class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function parseRepoPath(value: unknown): string {
  const path = sanitizeString(value, 200).replace(/\\/g, '/').replace(/\/+$/, '');
  if (path && !REPO_PATH_PATTERN.test(path)) {
    throw new HttpError(
      400,
      'Repo folder must be a path under the agent worker repos root, e.g. audiobook-pipeline (letters, digits, . _ - and /).'
    );
  }
  return path;
}

function sanitizeString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function sanitizeSafeUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, 500);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/** A task status from a request; the retired `todo` still reads as `backlog`. */
function parseStatus(value: unknown): TaskStatus | undefined {
  if (value === 'todo') return 'backlog';
  return VALID_STATUSES.has(value as TaskStatus) ? (value as TaskStatus) : undefined;
}

function sanitizeLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim().toLowerCase().slice(0, MAX_LABEL_LENGTH))
    .filter((s, i, all) => s && all.indexOf(s) === i)
    .slice(0, MAX_LABELS);
}

function sanitizeDate(value: unknown): string {
  const raw = sanitizeString(value, 20);
  return DATE_PATTERN.test(raw) && !Number.isNaN(Date.parse(raw)) ? raw : '';
}

/**
 * The `usage` of an n8n report: the CADENCE_USAGE JSON that cadence-run prints, as an object or
 * still as its JSON string. Anything that is not a sane non-negative number is dropped.
 */
function parseRunUsage(value: unknown): AgentRunUsage | undefined {
  let raw = value;
  if (typeof raw === 'string') {
    if (raw.length > 4000) return undefined;
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const usage: AgentRunUsage = {};
  if (VALID_AGENTS.has(src.agentCli as AgentCliKind)) usage.agentCli = src.agentCli as AgentCliKind;
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e13 ? Math.round(v) : undefined);
  const intFields = [
    'durationMs',
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'reasoningTokens',
    'totalTokens',
    'numTurns',
  ] as const;
  for (const field of intFields) {
    const num = count(src[field]);
    if (num !== undefined) usage[field] = num;
  }
  if (typeof src.costUsd === 'number' && Number.isFinite(src.costUsd) && src.costUsd >= 0 && src.costUsd < 1e6) {
    usage.costUsd = Math.round(src.costUsd * 1e6) / 1e6;
  }
  const model = sanitizeString(src.model, 80);
  if (model) usage.model = model;
  if (src.orchestrated === true) usage.orchestrated = true;
  if (typeof src.agentAccount === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(src.agentAccount)) usage.agentAccount = src.agentAccount;
  if (usage.totalTokens === undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
    // Reasoning tokens are already inside outputTokens for the CLIs that report them.
    usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function parseCostLimits(value: unknown): CostLimits | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Cost limits must be an object.');
  const limits: CostLimits = {};
  for (const [key, amount] of Object.entries(value)) {
    const dollars = key === 'ticketUsd' || key === 'epicUsd';
    const tokens = key === 'ticketTokens' || key === 'epicTokens';
    const rounds = key === 'maxReworkRounds';
    if (!dollars && !tokens && !rounds) throw new HttpError(400, `Unknown cost limit ${key}.`);
    if (amount === null) continue;
    const min = dollars ? 0.01 : tokens ? 1 : 0;
    const max = dollars ? 1e6 : tokens ? 1e12 : 100;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < min || amount > max ||
        (dollars ? Number(amount.toFixed(2)) !== amount : !Number.isInteger(amount))) {
      throw new HttpError(400, `Invalid ${key} limit (${min}–${max}${dollars ? ', cents only' : ', whole numbers only'}).`);
    }
    limits[key] = amount;
  }
  return Object.keys(limits).length ? limits : null;
}

function parseStoryPoints(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 40) return undefined;
  return Math.round(num);
}

function getBaseUrl(req: Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  const proto = req.header('x-forwarded-proto') || req.protocol || 'http';
  const host = req.header('x-forwarded-host') || req.header('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

/** Express 4 does not catch rejected promises; route them to the error handler. */
const route =
  (handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    handler(req, res, next).catch(next);
  };

/** The project reference a request carries: `project`, `projectKey` or `projectId`, in body or query. */
function projectRefOf(req: Request): string {
  const source = { ...(req.query as Record<string, unknown>), ...(req.body ?? {}) };
  return sanitizeString(source.project ?? source.projectKey ?? source.projectId, 64);
}

/** Adds and removes labels, keeping the cap. */
function withLabels(labels: string[], add: string[], remove: string[]): string[] {
  const kept = labels.filter((l) => !remove.includes(l) && !add.includes(l));
  return sanitizeLabels([...kept, ...add]);
}

const AC_ID = /^AC-\d{1,3}$/i;

/** QC's result per acceptance criterion: [{ id: "AC-1", result: "pass" | "fail", test?, evidence? }]. */
function parseAcceptanceResults(value: unknown): AcceptanceResult[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'acceptance must be a list of { id, result, test?, evidence? }.');
  if (value.length > MAX_FINDINGS) throw new HttpError(400, `At most ${MAX_FINDINGS} acceptance results per review.`);
  const seen = new Set<string>();
  return value.map((item, i) => {
    const a = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const id = sanitizeString(a.id, 12).toUpperCase();
    if (!AC_ID.test(id)) throw new HttpError(400, `acceptance[${i}].id must be an AC id such as AC-1.`);
    if (seen.has(id)) throw new HttpError(400, `acceptance lists ${id} twice.`);
    seen.add(id);
    if (a.result !== 'pass' && a.result !== 'fail') throw new HttpError(400, `acceptance[${i}].result must be "pass" or "fail".`);
    const test = sanitizeString(a.test, 300);
    const evidence = sanitizeString(a.evidence, 2000);
    return { id, result: a.result, ...(test ? { test } : {}), ...(evidence ? { evidence } : {}) };
  });
}

/** QC's TDD evidence: { redCommit, command, redResult, greenResult, note? }; absent when not sent. */
function parseTddEvidence(value: unknown): TddEvidence | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'tdd must be { redCommit, command, redResult, greenResult, note? }.');
  }
  const t = value as Record<string, unknown>;
  const redCommit = sanitizeString(t.redCommit, 64);
  if (!COMMIT_SHA_PATTERN.test(redCommit)) throw new HttpError(400, 'tdd.redCommit must be the hex id of the "<KEY> red:" commit.');
  const command = sanitizeString(t.command, 300);
  if (!command) throw new HttpError(400, 'tdd.command is required: the test command run at both commits.');
  const result = (v: unknown, field: string) => {
    if (v !== 'fail' && v !== 'pass') throw new HttpError(400, `tdd.${field} must be "fail" or "pass".`);
    return v;
  };
  const note = sanitizeString(t.note, 1000);
  return {
    redCommit,
    command,
    redResult: result(t.redResult, 'redResult'),
    greenResult: result(t.greenResult, 'greenResult'),
    ...(note ? { note } : {}),
  };
}


function parseFinding(value: unknown, index: number): FindingInput & { spinOff: boolean } {
  if (!value || typeof value !== 'object') throw new HttpError(400, `findings[${index}] must be an object.`);
  const f = value as Record<string, unknown>;
  if (!VALID_SEVERITIES.has(f.severity as FindingSeverity)) {
    throw new HttpError(400, `findings[${index}].severity must be low, medium, high or urgent.`);
  }
  const title = sanitizeString(f.title, 180);
  if (!title) throw new HttpError(400, `findings[${index}].title is required.`);
  if (f.reason !== undefined && f.reason !== null && !isFindingReason(f.reason)) {
    throw new HttpError(400, `findings[${index}].reason must be one of: ${FINDING_REASON_IDS.join(', ')}.`);
  }
  const line = Number(f.line);
  return {
    severity: f.severity as FindingSeverity,
    title,
    detail: sanitizeString(f.detail, 2000),
    file: sanitizeString(f.file, 300),
    line: Number.isInteger(line) && line > 0 && line < 10_000_000 ? line : null,
    evidence: sanitizeString(f.evidence, 4000),
    ...(isFindingReason(f.reason) ? { reason: f.reason } : {}),
    state: 'open',
    spunOffTaskId: null,
    spinOff: f.spinOff === true,
  };
}

/** Body of the backlog ticket a finding is spun off into. */
function spinOffDescription(finding: Pick<ReviewFinding, 'severity' | 'detail' | 'file' | 'line' | 'evidence'>, source: { key: string; reviewer: string; commitSha: string }): string {
  const where = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : '';
  return [
    `Found in ${source.key} by ${source.reviewer}${source.commitSha ? ` at ${source.commitSha.slice(0, 12)}` : ''} (severity ${finding.severity}).`,
    where ? `Location: ${where}` : '',
    finding.detail,
    finding.evidence ? `Evidence:\n${finding.evidence}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 2000);
}

async function startServer() {
  const store = WorkspaceStore.fromEnv();
  await store.init();

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '256kb' }));

  const activeUiSessions = new Set<string>();

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) => {
      if (origin) {
        const canonicalUrl = process.env.APP_URL;
        try {
          const browserOrigin = new URL(origin);
          if (canonicalUrl && canonicalUrl !== 'MY_APP_URL') {
            if (browserOrigin.origin !== new URL(canonicalUrl).origin) return false;
          } else if (browserOrigin.host !== req.headers.host) {
            return false;
          }
        } catch {
          return false;
        }
      }

      if (!isPasscodeRequired()) return true;
      const cookiePrefix = `${REALTIME_SESSION_COOKIE}=`;
      const cookie = req.headers.cookie
        ?.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(cookiePrefix));
      return Boolean(cookie && activeUiSessions.has(cookie.slice(cookiePrefix.length)));
    },
  });

  function broadcast(message: RealtimeMessage): void {
    const serialized = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  wss.on('connection', (socket) => {
    store
      .getWorkspaceState()
      .then((payload) => socket.send(JSON.stringify({ type: 'init', payload } satisfies RealtimeMessage)))
      .catch((err) => {
        console.error('Failed to send initial workspace state:', err);
        socket.close(1011, 'Workspace unavailable');
      });
  });

  async function recordActivity(input: Parameters<WorkspaceStore['addActivity']>[0]) {
    const activity = await store.addActivity(input);
    broadcast({ type: 'activity:created', payload: activity });
    return activity;
  }

  /**
   * Resolves the project of a request. With `fallbackToOnly`, a workspace that has exactly one
   * project needs no reference, so single-project agent scripts keep working unchanged.
   */
  async function resolveProject(req: Request, { required = true, fallbackToOnly = true } = {}): Promise<Project | null> {
    const ref = projectRefOf(req);
    if (ref) {
      const project = await store.findProject(ref);
      if (!project) throw new HttpError(404, `Project '${ref}' not found.`);
      return project;
    }
    if (fallbackToOnly) {
      const projects = await store.listProjects();
      if (projects.length === 1) return projects[0];
    }
    if (required) {
      throw new HttpError(400, 'Specify the project with "project" (key such as CAD, or id).');
    }
    return null;
  }

  // Auth helper for optional workspace passcode mode
  function isPasscodeRequired(): boolean {
    return Boolean(process.env.WORKSPACE_PASSCODE?.trim());
  }

  function requireWorkspaceAccess(req: Request, res: Response, next: NextFunction): void {
    if (isPasscodeRequired()) {
      const authHeader = req.header('authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token || !activeUiSessions.has(token)) {
        res.status(401).json({ error: 'Workspace sign-in required.' });
        return;
      }
      next();
      return;
    }

    // Same-origin CSRF defense for mutation routes in local workspace mode
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const customHeader = req.header('x-requested-with');
      if (customHeader !== 'CadenceUI') {
        res.status(403).json({ error: 'Missing required X-Requested-With header.' });
        return;
      }
    }
    next();
  }

  const requireExternalAgentAuth = route(async (req, res, next) => {
    const authHeader = req.header('authorization') || '';
    const bearerToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : (req.header('x-agent-token') || '').trim();

    if (!bearerToken) {
      res.status(401).json({
        error: 'Missing Bearer token. Create an Agent API Token in Cadence -> Agent & n8n Pipelines.',
      });
      return;
    }

    const result = await store.verifyExternalToken(bearerToken);
    if (!result.valid) {
      res.status(403).json({ error: 'Invalid or revoked Agent API Token.' });
      return;
    }

    // Only stored n8n-scoped credentials can own a v2 claim; generic/environment agents stay v1.
    if (result.tokenScope === 'n8n' && result.tokenId) res.locals.costWorkerTokenId = result.tokenId;

    // Enforce HMAC-SHA256 verification on inbound n8n webhook when N8N_WEBHOOK_SECRET is configured
    const webhookSecret = process.env.N8N_WEBHOOK_SECRET?.trim();
    const providedSig = req.header('x-signature-256');
    const isWebhookRoute = req.path === '/api/v1/webhooks/n8n';
    if (webhookSecret && (isWebhookRoute || providedSig)) {
      if (!providedSig) {
        res.status(401).json({ error: 'Missing X-Signature-256 header required by N8N_WEBHOOK_SECRET.' });
        return;
      }
      const expected =
        'sha256=' +
        crypto.createHmac('sha256', webhookSecret).update(JSON.stringify(req.body ?? {})).digest('hex');
      if (!safeEqualHex(providedSig, expected)) {
        res.status(403).json({ error: 'Invalid webhook HMAC signature.' });
        return;
      }
    }

    next();
  });

  // Single worker, account-wide snapshot. Accept only numeric capacity data.
  let capacity: AgentCapacity | null = null;
  let capacityAt = 0;
  // Set once the dispatch handlers exist: re-dispatches held work when quota returns.
  let onCapacity = () => {};
  /** Until when the worker cannot start a run on this CLI (ms epoch), 0 when it can now. */
  const quotaPause = (agentCli?: AgentCliKind) => quotaPausedUntil(capacity, capacityAt, agentCli);
  app.post('/api/v1/agent-capacity', requireExternalAgentAuth, (req, res) => {
    const time = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v < 1e13 ? v : 0;
    const readWindow = (w: { remaining?: number; reset?: number } | undefined) => ({
      remaining: typeof w?.remaining === 'number' && w.remaining >= 0 && w.remaining <= 100 ? w.remaining : null,
      reset: time(w?.reset) || null,
    });
    const readCli = (q: any): CliCapacity => ({
      short: readWindow(q?.short), week: readWindow(q?.week),
      checkedAt: Math.min(Date.now(), time(q?.checkedAt)), blockedUntil: time(q?.blockedUntil),
      active: Number.isSafeInteger(q?.active) && q.active >= 0 ? q.active : 0,
    });
    const names = (v: unknown) => Array.isArray(v)
      ? v.filter((s): s is string => typeof s === 'string' && /^[a-z0-9_-]{1,40}$/.test(s)).slice(0, 50) : [];
    const accounts: AccountCapacity[] = (Array.isArray(req.body?.accounts) ? req.body.accounts : [])
      .filter((a: any) => VALID_AGENTS.has(a?.cli) && typeof a.name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(a.name))
      .slice(0, 100)
      .map((a: any) => ({
        ...readCli(a), cli: a.cli, name: a.name, enabled: a.enabled !== false,
        loggedIn: typeof a.loggedIn === 'boolean' ? a.loggedIn : null,
        priority: Number.isSafeInteger(a.priority) && Math.abs(a.priority) < 1e4 ? a.priority : 0,
        maxJobs: Number.isSafeInteger(a.maxJobs) && a.maxJobs >= 0 && a.maxJobs < 1000 ? a.maxJobs : 0,
        projects: names(a.projects), roles: names(a.roles),
      }));
    // Claude Code and Grok Build come from workers with multi-account support only.
    const extra = Object.fromEntries((['claude-code', 'grok'] as const).filter((cli) => req.body?.[cli]).map((cli) => [cli, readCli(req.body[cli])]));
    const pool = Array.isArray(req.body?.pool) ? [...new Set(req.body.pool.filter((c: unknown) => VALID_AGENTS.has(c as AgentCliKind)))] as AgentCliKind[] : [];
    capacity = {
      codex: readCli(req.body?.codex), agy: readCli(req.body?.agy), ...extra,
      ...(accounts.length ? { accounts } : {}), ...(pool.length ? { pool } : {}),
    };
    capacityAt = Date.now();
    res.sendStatus(204);
    onCapacity();
  });
  app.get('/api/workspace/agent-capacity', requireWorkspaceAccess, (_req, res) => {
    res.set('Cache-Control', 'no-store').json(capacity);
  });
  // Worker accounts (Agent Accounts page): logins and settings, carried out by the worker.
  registerWorkerAccountRoutes(app, {
    requireWorkspaceAccess,
    requireExternalAgentAuth,
    capacity: () => ({ capacity, reportedAt: capacityAt }),
  });
  // The same snapshot for the SM bot, which plans dispatch around the worker's remaining quota.
  app.get('/api/v1/agent-capacity', requireExternalAgentAuth, (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ capacity, now: Date.now() });
  });

  // ---- Workspace Auth Status & Login (only enforced if WORKSPACE_PASSCODE env var is set) ----
  app.get('/api/auth/status', (_req, res) => {
    res.json({ passcodeRequired: isPasscodeRequired() });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!isPasscodeRequired()) {
      res.json({ ok: true, token: null });
      return;
    }
    const supplied = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    const expected = process.env.WORKSPACE_PASSCODE?.trim() ?? '';
    if (!supplied || !safeEqualHex(hashSecret(supplied), hashSecret(expected))) {
      res.status(401).json({ error: 'Invalid workspace passcode.' });
      return;
    }
    const sessionToken = crypto.randomBytes(32).toString('hex');
    activeUiSessions.add(sessionToken);
    res.cookie(REALTIME_SESSION_COOKIE, sessionToken, {
      path: '/ws',
      httpOnly: true,
      sameSite: 'strict',
      secure: req.secure,
    });
    res.json({ ok: true, token: sessionToken });
  });

  // ---- Public Readiness & Agent Manifest ----
  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, service: 'cadence', timestamp: new Date().toISOString() });
  });

  app.get('/api/v1/manifest', (req, res) => {
    const base = getBaseUrl(req);
    res.json({
      service: 'Cadence Agent & n8n API',
      baseUrl: `${base}/api/v1`,
      authentication: 'Authorization: Bearer <AGENT_API_TOKEN>',
      supportedAgentClis: AGENT_CLIS,
      projects:
        'Sprints and tasks belong to a project. Pass "project" (key such as CAD, or id) in the body or query. It may be omitted while the workspace has a single project.',
      endpoints: [
        { method: 'GET', path: '/api/v1/projects', description: 'List projects' },
        { method: 'POST', path: '/api/v1/projects', description: 'Create a project (key, name, description)' },
        { method: 'GET', path: '/api/v1/tasks', description: 'List tasks, epics excluded (query: project, sprintId, status, agentCli, pipelineState, label (prefix - to exclude), backlog=true, type, epic=<key> for its tickets)' },
        { method: 'GET', path: '/api/v1/tasks/:idOrKey', description: 'Read a task by ID or issue key (e.g. CAD-106), with its project (repoPath included) and its epic' },
        { method: 'GET', path: '/api/v1/epics', description: 'List epics, oldest first, with progress and tickets (query: project, state=idea|proposed|active|done|rejected)' },
        { method: 'GET', path: '/api/v1/epics/:idOrKey', description: 'Read an epic with its tickets and progress' },
        { method: 'POST', path: '/api/v1/epics', description: 'Create an epic (title, description, priority, epicState idea or proposed, default idea, labels). Only a human makes an epic active.' },
        { method: 'GET', path: '/api/v1/lockers', description: 'PO/BA lockers, newest first (query: project, role=po|ba, kind=journal|knowledge, limit, archived=true)' },
        { method: 'GET', path: '/api/v1/lockers/search', description: 'Search the lockers by meaning (bge-m3), or full text when embeddings are down (query: project, q, role, kind, limit)' },
        { method: 'POST', path: '/api/v1/lockers', description: 'Write to a locker: kind journal adds an entry, kind knowledge rewrites the note with that title (project, role, kind, title, body, tags, taskKey)' },
        { method: 'DELETE', path: '/api/v1/lockers/:id', description: 'Delete a live locker entry (query: project)' },
        { method: 'GET', path: '/api/v1/projects/:ref/release-pack', description: 'Worker: the lockers of a project whose release a human requested, as Markdown files for the bundle' },
        { method: 'POST', path: '/api/v1/projects/:ref/release-complete', description: 'Worker: the bundle is written (bundle, sha256, commit); archives the lockers and the project' },
        { method: 'POST', path: '/api/v1/projects/:ref/bots/:role/wake', description: `SM: wake a role bot (${NUDGE_ROLES.join(', ')}) whose work waits on the board (body: reason, taskKey). Refused within 30 minutes of its last wake-up.` },
        { method: 'GET', path: '/api/v1/agent-capacity', description: 'Remaining quota of the worker CLIs (codex, agy): 5-hour and weekly windows, active runs, paused until' },
        { method: 'GET', path: '/api/v1/agent-accounts/commands?wait=25', description: 'Agent worker only: long-poll for account changes asked for on the Agent Accounts page' },
        { method: 'POST', path: '/api/v1/agent-accounts/jobs/:id', description: 'Agent worker only: report an account change (state, sign-in URL, one-time code, message)' },
        { method: 'POST', path: '/api/v1/tasks', description: 'Create a backlog or sprint task in a project (epic: key of its epic)' },
        { method: 'PATCH', path: '/api/v1/tasks/:idOrKey', description: 'Update any task fields' },
        { method: 'PATCH', path: '/api/v1/tasks/:idOrKey/status', description: 'Fast status update for CLI agents' },
        { method: 'GET', path: '/api/v1/tasks/:idOrKey/reviews', description: 'Audit and QC reviews of a task with their findings, and its open findings' },
        { method: 'POST', path: '/api/v1/tasks/:idOrKey/reviews', description: 'Record an audit (Bug Police) or QC review: kind, verdict, commitSha, summary, evidence, findings[] (spinOff: true moves one to a backlog bug). Applies labels and status.' },
        { method: 'PATCH', path: '/api/v1/findings/:id', description: 'Mark a finding fixed / wont_fix / open, or spinOff: true into a backlog bug (body: state, spinOff, note)' },
        { method: 'GET', path: '/api/v1/sprints', description: 'List sprints with live velocity counts (query: project)' },
        { method: 'POST', path: '/api/v1/sprints', description: 'Create a new planned sprint in a project' },
        { method: 'PATCH', path: '/api/v1/sprints/:id', description: 'Start or complete a sprint' },
        { method: 'GET', path: '/api/v1/velocity', description: 'Real-time velocity & active sprint burndown of a project' },
        { method: 'GET', path: '/api/v1/pipeline/queue', description: 'List tasks queued for local n8n execution (query: project, agentCli)' },
        { method: 'POST', path: '/api/v1/pipeline/claim', description: 'Atomically claim next queued task & get CLI command (body: project, agentCli)' },
        { method: 'POST', path: '/api/v1/webhooks/n8n', description: 'Push n8n/agent execution events (assign, progress, complete, failed, create_backlog)' },
        { method: 'GET', path: '/api/v1/runs', description: 'Agent & role bot run usage telemetry with totals (query: project, task, botRole, kind, agentCli, limit)' },
        { method: 'POST', path: '/api/v1/runs', description: 'Report a finished role bot run with optional CADENCE_USAGE telemetry (body: project, botRole, agentCli, outcome, exitCode, startedAt, workflowRunId, usage)' },
        { method: 'POST', path: '/mcp', description: 'MCP server (Streamable HTTP) exposing the same project, task, sprint and velocity operations as tools' },
      ],
    });
  });

  // ---- Shared Handlers for Mutations (used by both Workspace UI & External Agent API) ----
  const roleBots = createRoleBots(store, () => quotaPause());
  const lockers = new LockerStore(store.client);
  // Entries written while the embeddings service was down get their vectors once it is back.
  if (lockers.semantic) {
    setInterval(() => void lockers.backfill().catch((err) => console.error('Locker backfill failed:', err.message)), 10 * 60_000).unref();
  }

  async function broadcastTask(type: 'task:created' | 'task:updated', task: Task) {
    const velocity = await store.getVelocity(task.projectId);
    broadcast({ type, payload: { projectId: task.projectId, task, velocity } });
    return velocity;
  }

  // ---- Dashboard -> n8n dispatch trigger ----
  // When a task assigned to an agent CLI moves into a dispatch status (default In Progress), gets
  // assigned to an agent while already in one, or is explicitly queued, the dashboard queues it and
  // POSTs it to the n8n Webhook trigger, which claims that task and runs the CLI on the agent worker.
  const dispatchStatuses = new Set<TaskStatus>(
    (process.env.N8N_DISPATCH_STATUSES ?? 'in_progress')
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is TaskStatus => VALID_STATUSES.has(s as TaskStatus) && !isDelivered(s as TaskStatus))
  );

  function agentCliOf(task: Task): AgentCliKind | undefined {
    const member = store.getMemberById(task.assigneeId);
    return member?.kind === 'agent' ? member.cliKind : undefined;
  }

  /**
   * A task in a numbered sprint runs on sprint-<N>-<KEY>, which cadence-run cuts from sprint-<N>.
   * The runner's fallback agent/<KEY> was sent back by Bug Police for the wrong branch, so it is
   * renamed too (the runner carries its commits over). A branch a person named is kept.
   */
  async function assignSprintBranch(task: Task): Promise<Task> {
    if (!task.sprintId) return task;
    if (task.repoBranch && task.repoBranch !== defaultAgentBranch(task.key)) return task;
    const sprint = await store.getSprint(task.sprintId);
    const n = sprint ? sprintNumber(sprint.name) : null;
    if (n === null) return task;
    return (await store.updateTask(task.id, { repoBranch: sprintStoryBranch(n, task.key) }, task)) ?? task;
  }

  function shouldDispatch(before: Task | null, after: Task, actor: Actor): boolean {
    if (!process.env.N8N_DISPATCH_WEBHOOK_URL?.trim()) return false;
    // The runner's own callbacks must never re-dispatch the task they report on.
    if (actor.kind === 'n8n') return false;
    if (!agentCliOf(after) || isDelivered(after.status)) return false;
    if (after.pipelineState === 'claimed' || after.pipelineState === 'running') return false;

    // A status move only auto-dispatches code-only work that is not an unsplit epic;
    // queueing a task explicitly still dispatches it.
    const inDispatchStatus = dispatchStatuses.has(after.status) && dispatchBlocker(after.labels) === null;
    if (!before) return inDispatchStatus || after.pipelineState === 'queued';
    const statusChanged = before.status !== after.status;
    const assigneeChanged = before.assigneeId !== after.assigneeId;
    const queuedNow = before.pipelineState !== 'queued' && after.pipelineState === 'queued';
    return ((statusChanged || assigneeChanged) && inDispatchStatus) || queuedNow;
  }

  // Queued tasks held back for quota: task id -> earliest re-dispatch (ms epoch, 0: as soon as quota returns).
  const quotaHeld = new Map<string, number>();
  const SYSTEM_ACTOR: Actor = { name: 'Cadence', kind: 'n8n' };
  let resuming = false;
  let scannedAfterStart = false;

  /** Re-dispatches held tasks and role wake-ups once the worker has quota again. */
  async function resumeAfterQuota() {
    if (resuming || quotaPause()) return;
    resuming = true;
    try {
      // Held tasks do not survive a restart: after one, pick up agent tasks left queued for a while.
      if (!scannedAfterStart && capacity && process.env.N8N_DISPATCH_WEBHOOK_URL?.trim()) {
        scannedAfterStart = true;
        const stale = Date.now() - 2 * 60_000;
        for (const t of await store.listTasks()) {
          if (t.pipelineState === 'queued' && !isDelivered(t.status) && t.type !== 'epic' && agentCliOf(t) &&
              Date.parse(t.updatedAt) < stale && !quotaHeld.has(t.id)) quotaHeld.set(t.id, 0);
        }
      }
      roleBots.resume();
      const now = Date.now();
      for (const [id, notBefore] of quotaHeld) {
        if (notBefore > now) continue;
        quotaHeld.delete(id);
        const task = await store.findTask(id);
        if (!task || task.pipelineState !== 'queued' || isDelivered(task.status) || task.type === 'epic' || !agentCliOf(task)) continue;
        if (quotaPause(agentCliOf(task))) { quotaHeld.set(id, 0); continue; }
        await dispatchToN8n(task, SYSTEM_ACTOR);
      }
    } catch (err) {
      console.error('Resuming held agent work failed:', err instanceof Error ? err.message : err);
    } finally {
      resuming = false;
    }
  }
  onCapacity = () => void resumeAfterQuota();
  // Also on a timer: a re-queued run's retry time can pass between capacity reports.
  setInterval(() => void resumeAfterQuota(), 60_000).unref();

  /** Marks the task queued (awaited), then calls the n8n webhook in the background. */
  async function dispatchToN8n(task: Task, actor: Actor): Promise<Task> {
    const url = process.env.N8N_DISPATCH_WEBHOOK_URL!.trim();
    const agentCli = agentCliOf(task)!;
    const queued =
      task.pipelineState === 'queued' ? task : (await store.updateTask(task.id, { pipelineState: 'queued' }, task)) ?? task;
    if (queued !== task) await broadcastTask('task:updated', queued);

    // No quota on the worker: the run would only wait or fail. Keep it queued and send it when quota returns.
    const pausedUntil = quotaPause(agentCli);
    if (pausedUntil) {
      if (!quotaHeld.has(queued.id)) {
        await recordActivity({
          projectId: queued.projectId,
          actorName: actor.name,
          actorKind: actor.kind,
          agentCli,
          action: `Holding ${queued.key}: no agent quota`,
          taskKey: queued.key,
          taskId: queued.id,
          details: `Codex and agy are out of quota until ${new Date(pausedUntil).toISOString()}; it is dispatched when quota returns.`,
        });
      }
      quotaHeld.set(queued.id, 0);
      return queued;
    }
    quotaHeld.delete(queued.id);

    const project = await store.findProject(queued.projectId);
    const body = JSON.stringify({
      event: 'task.dispatch',
      taskId: queued.id,
      taskKey: queued.key,
      projectId: queued.projectId,
      projectKey: project?.key,
      agentCli,
      status: queued.status,
      title: queued.title,
      triggeredBy: actor.name,
      triggeredAt: new Date().toISOString(),
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const secret = process.env.N8N_WEBHOOK_SECRET?.trim();
    if (secret) headers['X-Signature-256'] = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    const agentName = store.getMemberByAgentCli(agentCli)?.name ?? agentCli;

    void (async () => {
      let error = '';
      try {
        const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });
        if (!response.ok) error = `n8n webhook answered HTTP ${response.status}`;
      } catch (err) {
        error = `n8n webhook unreachable: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (error) {
        console.error(`Dispatch ${queued.key} failed: ${error}`);
        const current = await store.findTask(queued.id);
        // Leave it alone if a runner (e.g. a retry) already picked it up meanwhile.
        if (current && current.pipelineState === 'queued') {
          const failed = await store.updateTask(
            current.id,
            {
              pipelineState: 'failed',
              lastAgentRun: {
                agentCli,
                startedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
                summary: error.slice(0, 500),
                exitCode: 1,
              },
            },
            current
          );
          if (failed) await broadcastTask('task:updated', failed);
        }
      }
      await recordActivity({
        projectId: queued.projectId,
        actorName: actor.name,
        actorKind: actor.kind,
        agentCli,
        action: error ? `Dispatch of ${queued.key} to n8n failed` : `Dispatched ${queued.key} to n8n (${agentName})`,
        taskKey: queued.key,
        taskId: queued.id,
        details: error || `Webhook trigger sent; status ${queued.status}.`,
      });
    })().catch((err) => console.error('n8n dispatch error:', err));

    return queued;
  }

  /** Validates that a sprint exists and belongs to the task's project. */
  async function sprintInProject(sprintId: string, projectId: string): Promise<string> {
    const sprint = await store.getSprint(sprintId);
    if (!sprint) throw new HttpError(400, 'Target sprint does not exist.');
    if (sprint.projectId !== projectId) throw new HttpError(400, 'Target sprint belongs to another project.');
    return sprint.id;
  }

  /** Resolves a "found in" ticket reference (key or id) within a project; empty means none. */
  async function foundInRef(value: unknown, projectId: string): Promise<string | null> {
    const ref = sanitizeString(value, 64);
    if (!ref) return null;
    const source = await store.findTask(ref);
    if (!source) throw new HttpError(400, `foundIn task '${ref}' does not exist.`);
    if (source.projectId !== projectId) throw new HttpError(400, 'foundIn task belongs to another project.');
    return source.id;
  }

  /** Resolves the epic a ticket belongs to (key or id) within a project; empty means none. */
  async function epicRef(value: unknown, projectId: string): Promise<string | null> {
    const ref = sanitizeString(value, 64);
    if (!ref) return null;
    const epic = await store.findTask(ref);
    if (!epic) throw new HttpError(400, `Epic '${ref}' does not exist.`);
    if (epic.type !== 'epic') throw new HttpError(400, `${epic.key} is a ${epic.type}, not an epic.`);
    if (epic.projectId !== projectId) throw new HttpError(400, 'The epic belongs to another project.');
    if (epic.epicState === 'rejected') throw new HttpError(400, `Epic ${epic.key} was rejected; reopen it first.`);
    return epic.id;
  }

  /** The parent epic named in a request body: `epic`, `parentId` or `parent`. undefined = not given. */
  function epicRefOf(body: any): unknown {
    if (!body) return undefined;
    return body.epic !== undefined ? body.epic : body.parentId !== undefined ? body.parentId : body.parent;
  }

  /** An epic with its live progress and a compact list of its tickets. */
  function epicView(epic: Task, projectTasks: Task[]) {
    const children = projectTasks
      .filter((t) => t.parentId === epic.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      ...epic,
      progress: epicProgress(epic.id, projectTasks),
      children: children.map((c) => ({
        id: c.id,
        key: c.key,
        title: c.title,
        type: c.type,
        status: c.status,
        storyPoints: c.storyPoints,
        sprintId: c.sprintId,
        labels: c.labels,
      })),
    };
  }

  /**
   * Agents move a ticket past or back from review only on the record of a review:
   * in_review -> ready_to_merge needs the latest audit and QC to pass; leaving in_review or
   * ready_to_merge backwards needs a failing review (or a merge-conflict label from the Tech Lead).
   * Humans in the dashboard are not gated. CADENCE_REVIEW_GATE=false turns the gate off.
   */
  async function assertReviewGate(task: Task, to: TaskStatus, labels: string[]): Promise<void> {
    if (process.env.CADENCE_REVIEW_GATE?.trim().toLowerCase() === 'false') return;
    const from = task.status;
    const order = (s: TaskStatus) => TASK_STATUS_IDS.indexOf(s);
    if (from === 'in_review' && to === 'ready_to_merge') {
      const latest = await store.latestReviews(task.id);
      if (latest.audit?.verdict !== 'pass' || latest.qc?.verdict !== 'pass') {
        throw new HttpError(
          409,
          `${task.key} needs a passing audit and a passing QC review before Ready to Merge (latest audit: ${latest.audit?.verdict ?? 'none'}, QC: ${latest.qc?.verdict ?? 'none'}). Record them with cadence_add_review.`
        );
      }
      if (!coversSpec(latest.qc, task)) throw new HttpError(409, `${task.key} needs a QC pass for spec revision ${task.specRevision ?? 1}.`);
      if ((task.specRevision ?? 1) > 1 || (await store.findProject(task.projectId))?.specGate) {
        if (!qcPassCoversCommit(latest.qc, latest.audit.commitSha, task)) {
          throw new HttpError(409, `${task.key} needs passing audit and current QC at the same identified commit.`);
        }
      }
      return;
    }
    if (REVIEW_STATUSES.has(from) && order(to) < order(from)) {
      if (labels.includes('merge-conflict')) return;
      const open = await store.openFindings(task.id);
      if (open.length === 0) {
        throw new HttpError(
          409,
          `${task.key} goes back from ${STATUS_LABELS[from]} only with a reason: record a failing review with cadence_add_review (it moves the ticket itself), or label it merge-conflict.`
        );
      }
    }
  }

  /**
   * The spec gate (projects with specGate on, docs/spec-tdd.md): an agent takes a ticket out of the
   * backlog only with a complete spec: a goal, acceptance criteria with AC ids, and a TDD Red test
   * (not needed with tdd-exempt). Humans in the dashboard are not gated.
   */
  async function assertSpecGate(projectId: string, description: string, labels: string[], key: string): Promise<void> {
    const project = await store.findProject(projectId);
    if (!project?.specGate) return;
    const gaps = specGaps(description, labels);
    if (gaps.length === 0) return;
    throw new HttpError(
      409,
      `${key} leaves the backlog only with a complete spec (spec gate of ${project.key}). Missing: ${gaps.join('; ')}. Write them into the description, or label the ticket tdd-exempt if it needs no test.`
    );
  }

  /** Creates the backlog bug a finding is spun off into, linked back to its ticket. */
  async function createSpinOffTask(
    source: Task,
    finding: Pick<ReviewFinding, 'severity' | 'title' | 'detail' | 'file' | 'line' | 'evidence'>,
    review: { kind: ReviewKind; reviewer: string; commitSha: string },
    actor: Actor
  ): Promise<Task> {
    const lane = source.labels.find((l) => labelDef(l)?.group === 'lane');
    const task = await store.createTask(source.projectId, {
      title: finding.title,
      description: spinOffDescription(finding, { key: source.key, reviewer: review.reviewer, commitSha: review.commitSha }),
      status: 'backlog',
      priority: finding.severity,
      type: 'bug',
      sprintId: null,
      labels: sanitizeLabels([...(lane ? [lane] : []), REVIEW_LABEL[review.kind].origin]),
      foundInTaskId: source.id,
    });
    await broadcastTask('task:created', task);
    roleBots.changed(null, task);
    await recordActivity({
      projectId: source.projectId,
      actorName: actor.name,
      actorKind: actor.kind,
      agentCli: actor.agentCli,
      action: `Created ${task.key} in Backlog from a ${review.reviewer} finding on ${source.key}`,
      taskKey: task.key,
      taskId: task.id,
      details: `${task.title} (${finding.severity})`,
    });
    return task;
  }

  async function broadcastReview(reviewId: string): Promise<TaskReview | null> {
    const review = await store.getReview(reviewId);
    if (review) broadcast({ type: 'review:updated', payload: review });
    return review;
  }

  /**
   * Records an audit or QC review of a ticket and applies it: spun-off findings become backlog bugs,
   * a pass closes earlier open findings of that kind, the audit-* labels follow the audit verdict,
   * a fail sends the ticket back to In Progress (re-dispatching the Dev runner), and a QC pass on top
   * of a passing audit moves it to Ready to Merge.
   */
  async function handleCreateReview(req: Request, res: Response, idOrKey: string, actor: Actor) {
    const task = await store.findTask(idOrKey);
    if (!task) throw new HttpError(404, `Task '${idOrKey}' not found.`);
    if (task.type === 'epic') throw new HttpError(400, `${task.key} is an epic; review its stories' branches instead.`);

    const kind = req.body?.kind as ReviewKind;
    if (!VALID_REVIEW_KINDS.has(kind)) throw new HttpError(400, 'kind must be "audit" (Bug Police) or "qc" (QC).');
    const verdict = req.body?.verdict as ReviewVerdict;
    if (!VALID_VERDICTS.has(verdict)) throw new HttpError(400, 'verdict must be "pass" or "fail".');
    const commitSha = sanitizeString(req.body?.commitSha, 64);
    if (commitSha && !COMMIT_SHA_PATTERN.test(commitSha)) throw new HttpError(400, 'commitSha must be a hex git commit id.');

    const rawFindings: unknown[] = Array.isArray(req.body?.findings) ? req.body.findings : [];
    if (rawFindings.length > MAX_FINDINGS) throw new HttpError(400, `At most ${MAX_FINDINGS} findings per review.`);
    const findings = rawFindings.map(parseFinding);
    // QC's result per criterion keeps the text it checked, so the board can tell which ones changed since.
    const criteria = new Map(parseSpec(task.description).acceptance.map((c) => [c.id, c.text]));
    const acceptance = parseAcceptanceResults(req.body?.acceptance).map((a) =>
      criteria.has(a.id) ? { ...a, text: criteria.get(a.id)! } : a
    );
    const tdd = parseTddEvidence(req.body?.tdd);
    const specRevision = task.specRevision ?? 1;
    const checkedRevision = req.body?.specRevision;
    if (checkedRevision !== undefined && checkedRevision !== null && (!Number.isInteger(checkedRevision) || checkedRevision < 1)) {
      throw new HttpError(400, 'specRevision must be the ticket\'s spec revision (a whole number from 1).');
    }
    // Past revision 1, a pass must say which criteria it checked: without it, the server cannot tell a
    // check of the old criteria (an older QC client) from one of the current ones.
    if (kind === 'qc' && verdict === 'pass' && specRevision > 1 && typeof checkedRevision !== 'number') {
      throw new HttpError(
        400,
        `${task.key} is at spec revision ${specRevision}: a QC pass must send specRevision, the revision whose acceptance criteria it checked. Read the ticket and send its current specRevision.`
      );
    }
    if (kind === 'qc' && verdict === 'pass' && typeof checkedRevision === 'number' && checkedRevision !== specRevision) {
      throw new HttpError(
        409,
        `${task.key}'s acceptance criteria changed while QC checked them (checked revision ${checkedRevision}, now ${specRevision}): read the ticket again and check the current criteria.`
      );
    }
    const kept = findings.filter((f) => !f.spinOff);
    if (verdict === 'pass' && kept.length > 0) {
      throw new HttpError(
        400,
        'A passing review cannot leave findings open on the ticket: mark them spinOff: true (backlog bug) or fail the review.'
      );
    }
    if (verdict === 'fail' && kept.length === 0) {
      throw new HttpError(400, 'A failing review needs at least one finding that stays on the ticket (spinOff false): it is what the Dev runner fixes.');
    }

    if (kind === 'qc' && verdict === 'pass') {
      const project = await store.findProject(task.projectId);
      const unmet = project?.specGate ? unmetCriteria(task.description, acceptance) : [];
      if (unmet.length > 0) {
        throw new HttpError(
          400,
          `A QC pass must show every acceptance criterion passing (spec gate of ${project!.key}); not shown passing: ${unmet.join(', ')}. Send acceptance: [{ id, result, test }] for each, or fail the review.`
        );
      }
      if (project?.specGate && !task.labels.includes('tdd-exempt') && (tdd?.redResult !== 'fail' || tdd.greenResult !== 'pass')) {
        throw new HttpError(
          400,
          tdd
            ? `A QC pass needs the tests failing at the red commit and passing at HEAD (got red: ${tdd.redResult}, green: ${tdd.greenResult}). A test that passes before the change proves nothing: fail the review.`
            : `A QC pass must carry TDD evidence (spec gate of ${project.key}): tdd: { redCommit, command, redResult: "fail", greenResult: "pass" }, from running the ticket's tests at its "${task.key} red:" commit and at HEAD. Label the ticket tdd-exempt if no test can check it.`
        );
      }
    }

    const reviewer = sanitizeString(req.body?.reviewer, 60) || REVIEW_LABEL[kind].reviewer;
    const spunOffTasks: Task[] = [];
    for (const f of findings) {
      if (!f.spinOff) continue;
      const spun = await createSpinOffTask(task, f, { kind, reviewer, commitSha }, actor);
      f.state = 'spun_off';
      f.spunOffTaskId = spun.id;
      spunOffTasks.push(spun);
    }

    const review = await store.createReview({
      projectId: task.projectId,
      taskId: task.id,
      kind,
      verdict,
      reviewer,
      agentCli: actor.agentCli,
      commitSha,
      branch: sanitizeString(req.body?.branch, 100) || task.repoBranch,
      summary: sanitizeString(req.body?.summary, 1000),
      evidence: sanitizeString(req.body?.evidence, 8000),
      findings: findings.map(({ spinOff: _spinOff, ...f }) => f),
      acceptance,
      tdd,
      specRevision,
    });
    broadcast({ type: 'review:recorded', payload: review });

    if (verdict === 'pass') {
      const note = `Resolved: ${reviewer} passed${commitSha ? ` at ${commitSha.slice(0, 12)}` : ''}.`;
      for (const id of await store.closeOpenFindings(task.id, kind, review.id, note)) await broadcastReview(id);
    }

    // Apply the verdict to the ticket.
    const patch: TaskPatch = {};
    let statusNote = '';
    if (kind === 'audit') {
      patch.labels =
        verdict === 'pass'
          ? withLabels(task.labels, ['audit-passed'], ['audit-blocked'])
          : withLabels(task.labels, ['audit-blocked'], ['audit-passed']);
    }
    if (verdict === 'fail') {
      // The fix makes a new commit, so an earlier passing audit no longer covers the branch.
      if (kind === 'qc') patch.labels = withLabels(task.labels, [], ['audit-passed']);
      if (REVIEW_STATUSES.has(task.status)) patch.status = 'in_progress';
      else statusNote = `Status ${STATUS_LABELS[task.status]} left as is (only In Review and Ready to Merge go back to In Progress).`;
    } else if (kind === 'qc' && task.status === 'in_review') {
      const audit = (await store.latestReviews(task.id)).audit;
      if (audit?.verdict !== 'pass') {
        statusNote = 'QC passed, but there is no passing audit yet: the ticket stays In Review.';
      } else if ((specRevision > 1 || (await store.findProject(task.projectId))?.specGate) && !qcPassCoversCommit(review, audit.commitSha, task)) {
        statusNote = 'QC and the audit must cover the same identified commit and current spec before Ready to Merge.';
      } else if (audit.commitSha && commitSha && audit.commitSha !== commitSha) {
        statusNote = `QC passed at ${commitSha.slice(0, 12)} but the passing audit is of ${audit.commitSha.slice(0, 12)}: the ticket stays In Review until the audit covers this commit.`;
      } else {
        patch.status = 'ready_to_merge';
      }
    } else if (kind === 'audit' && task.status === 'in_review') {
      // QC may have passed this commit before the audit did (an audit fail, then a re-audit with no new
      // commit). QC skips a commit it already covers, so the audit has to complete the hand-off.
      const qc = (await store.latestReviews(task.id)).qc;
      if (qcPassCoversCommit(qc, commitSha, task)) {
        patch.status = 'ready_to_merge';
        statusNote = `QC already passed at ${commitSha.slice(0, 12)}.`;
      }
    }
    if (patch.labels && patch.labels.join() === task.labels.join()) delete patch.labels;

    let updated = task;
    if (Object.keys(patch).length > 0) {
      updated = (await store.updateTask(task.id, patch, task, kind === 'qc' || patch.status === 'ready_to_merge')) ?? task;
      await broadcastTask('task:updated', updated);
    }

    roleBots.changed(task, updated, kind === 'audit' && verdict === 'pass');
    const open = kept.length;
    await recordActivity({
      projectId: task.projectId,
      actorName: actor.agentCli ? `${reviewer} (${actor.name})` : reviewer,
      actorKind: actor.kind,
      agentCli: actor.agentCli,
      action:
        `${reviewer} ${kind === 'audit' ? 'audit' : 'QC'} ${verdict === 'pass' ? 'passed' : 'failed'} on ${task.key}` +
        (updated.status !== task.status ? ` -> ${STATUS_LABELS[updated.status]}` : ''),
      taskKey: task.key,
      taskId: task.id,
      details:
        [
          review.summary,
          open ? `${open} open finding${open === 1 ? '' : 's'}` : '',
          spunOffTasks.length ? `spun off ${spunOffTasks.map((t) => t.key).join(', ')}` : '',
          statusNote,
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
    });

    const result = shouldDispatch(task, updated, actor) ? await dispatchToN8n(updated, actor) : updated;
    res.status(201).json({ review, task: result, spunOffTasks, ...(statusNote ? { statusNote } : {}) });
  }

  /** Changes a finding's state: fixed, wont_fix, reopen (open), or spinOff into a backlog bug. */
  async function handleUpdateFinding(req: Request, res: Response, findingId: string, actor: Actor) {
    const finding = await store.getFinding(findingId);
    if (!finding) throw new HttpError(404, `Finding '${findingId}' not found.`);
    const review = await store.getReview(finding.reviewId);
    const task = await store.findTask(finding.taskId);
    if (!review || !task) throw new HttpError(404, 'The review or ticket of this finding is gone.');

    const note = req.body?.note !== undefined ? sanitizeString(req.body.note, 500) : undefined;
    let spunOff: Task | null = null;
    let state: FindingState | undefined;
    if (req.body?.spinOff === true) {
      if (finding.state === 'spun_off') throw new HttpError(409, 'This finding is already spun off.');
      spunOff = await createSpinOffTask(task, finding, review, actor);
      state = 'spun_off';
    } else if (req.body?.state !== undefined) {
      if (!['open', 'fixed', 'wont_fix'].includes(req.body.state)) {
        throw new HttpError(400, 'state must be open, fixed or wont_fix (use spinOff: true to move it to the backlog).');
      }
      if (finding.state === 'spun_off') throw new HttpError(409, 'A spun-off finding is tracked by its own ticket.');
      state = req.body.state;
    }
    if (state === undefined && note === undefined) throw new HttpError(400, 'Give state, spinOff or note.');

    const updated = await store.updateFinding(finding.id, {
      ...(state ? { state } : {}),
      ...(note !== undefined ? { resolutionNote: note } : {}),
      ...(spunOff ? { spunOffTaskId: spunOff.id } : {}),
    });
    await broadcastReview(finding.reviewId);
    if (state && state !== finding.state) {
      await recordActivity({
        projectId: task.projectId,
        actorName: actor.name,
        actorKind: actor.kind,
        agentCli: actor.agentCli,
        action: `Marked a ${review.reviewer} finding on ${task.key} ${state.replace('_', ' ')}`,
        taskKey: task.key,
        taskId: task.id,
        details: [finding.title, note, spunOff ? `-> ${spunOff.key}` : ''].filter(Boolean).join(' · '),
      });
    }
    res.json({ finding: updated, ...(spunOff ? { spunOffTask: spunOff } : {}) });
  }

  async function handleCreateTask(req: Request, res: Response, actor: Actor) {
    const title = sanitizeString(req.body?.title, 180);
    if (!title) throw new HttpError(400, 'Task title is required (max 180 chars).');
    const type: TaskType = VALID_TYPES.has(req.body?.type) ? req.body.type : 'task';
    const isEpicType = type === 'epic';

    // A sprint pins the project; otherwise the request must name one.
    const sprintRef = sanitizeString(req.body?.sprintId, 64);
    if (isEpicType) {
      if (sprintRef) throw new HttpError(400, 'An epic is never in a sprint; put its stories in the sprint instead.');
      if (req.body?.pipelineState !== undefined && req.body.pipelineState !== 'idle') {
        throw new HttpError(400, 'An epic is never dispatched; queue its stories instead.');
      }
      if (epicRefOf(req.body)) throw new HttpError(400, 'An epic cannot belong to another epic.');
    } else if (req.body?.epicState !== undefined) {
      throw new HttpError(400, 'epicState is only for tasks of type epic.');
    }
    let epicState: EpicState | undefined;
    if (isEpicType) {
      if (req.body?.epicState !== undefined && !isEpicState(req.body.epicState)) {
        throw new HttpError(400, `Invalid epicState. Use one of: ${EPIC_STATE_IDS.join(', ')}.`);
      }
      epicState = req.body?.epicState ?? 'idea';
      const blocked = actor.kind === 'human' ? null : epicMoveBlocker(null, epicState!);
      if (blocked) throw new HttpError(403, blocked);
    }
    const sprint = sprintRef ? await store.getSprint(sprintRef) : null;
    if (sprintRef && !sprint) throw new HttpError(400, 'Target sprint does not exist.');
    const project = sprint
      ? await resolveProject(req, { required: false, fallbackToOnly: false })
      : await resolveProject(req);
    if (sprint && project && project.id !== sprint.projectId) {
      throw new HttpError(400, 'Target sprint belongs to another project.');
    }
    const projectId = sprint?.projectId ?? project!.id;

    const status = isEpicType ? DEFAULT_TASK_STATUS : parseStatus(req.body?.status) ?? DEFAULT_TASK_STATUS;
    if (!isEpicType && status !== 'backlog' && actor.kind !== 'human') {
      await assertSpecGate(projectId, sanitizeString(req.body?.description, MAX_DESCRIPTION), sanitizeLabels(req.body?.labels), title);
    }
    let assigneeId: string | null = null;
    if (typeof req.body?.assigneeId === 'string' && req.body.assigneeId.trim()) {
      const member = store.getMemberById(req.body.assigneeId.trim());
      if (member) assigneeId = member.id;
    } else if (!isEpicType && VALID_AGENTS.has(req.body?.agentCli)) {
      // agentCli credits the caller; on an epic it does not make the agent its owner.
      const agent = store.getMemberByAgentCli(req.body.agentCli);
      if (agent) assigneeId = agent.id;
    }

    const task = await store.createTask(projectId, {
      title,
      description: sanitizeString(req.body?.description, isEpicType ? MAX_EPIC_DESCRIPTION : MAX_DESCRIPTION),
      // An epic's lifecycle is epicState; its status column stays at backlog.
      status,
      priority: VALID_PRIORITIES.has(req.body?.priority) ? req.body.priority : 'medium',
      type,
      storyPoints: isEpicType ? 0 : parseStoryPoints(req.body?.storyPoints) ?? 3,
      sprintId: sprint?.id ?? null,
      assigneeId,
      labels: sanitizeLabels(req.body?.labels),
      repoBranch: isEpicType ? '' : sanitizeString(req.body?.repoBranch, 100),
      prUrl: isEpicType ? '' : sanitizeSafeUrl(req.body?.prUrl),
      pipelineState: !isEpicType && VALID_PIPELINE_STATES.has(req.body?.pipelineState) ? req.body.pipelineState : 'idle',
      foundInTaskId: isEpicType ? null : await foundInRef(req.body?.foundIn ?? req.body?.foundInTaskId, projectId),
      parentId: isEpicType ? null : await epicRef(epicRefOf(req.body), projectId),
      epicState,
    });

    const velocity = await broadcastTask('task:created', task);
    roleBots.changed(null, task);
    const parent = task.parentId ? await store.findTask(task.parentId) : null;
    await recordActivity({
      projectId,
      actorName: actor.name,
      actorKind: actor.kind,
      agentCli: actor.agentCli,
      action: isEpicType
        ? epicState === 'idea'
          ? `Logged idea ${task.key}`
          : `Created epic ${task.key} (${EPIC_STATE_LABELS[epicState!]})`
        : `Created ${task.key}${task.sprintId ? '' : ' in Backlog'}${parent ? ` under ${parent.key}` : ''}`,
      taskKey: task.key,
      taskId: task.id,
      details: isEpicType ? task.title : `${task.title} (${task.storyPoints} pts)`,
    });

    const created = shouldDispatch(null, task, actor) ? await dispatchToN8n(task, actor) : task;
    res.status(201).json({ task: created, velocity });
  }

  async function handleUpdateTask(req: Request, res: Response, idOrKey: string, actor: Actor) {
    const existing = await store.findTask(idOrKey);
    if (!existing) throw new HttpError(404, `Task '${idOrKey}' not found.`);
    const wasEpic = existing.type === 'epic';

    if (req.body?.type !== undefined && req.body.type !== existing.type && (wasEpic || req.body.type === 'epic')) {
      throw new HttpError(
        400,
        wasEpic
          ? 'An epic cannot become another type. Reject it, or move its stories and delete it.'
          : 'A ticket cannot become an epic. Create an epic and set this ticket\'s epic to it.'
      );
    }
    if (wasEpic) {
      if (req.body?.status !== undefined && parseStatus(req.body.status) !== existing.status) {
        throw new HttpError(400, `An epic has no delivery status; set epicState (${EPIC_STATE_IDS.join(', ')}).`);
      }
      if (req.body?.sprintId) throw new HttpError(400, 'An epic is never in a sprint; put its stories in the sprint instead.');
      if (req.body?.pipelineState !== undefined && req.body.pipelineState !== 'idle') {
        throw new HttpError(400, 'An epic is never dispatched; queue its stories instead.');
      }
      if (epicRefOf(req.body)) throw new HttpError(400, 'An epic cannot belong to another epic.');
    } else if (req.body?.epicState !== undefined) {
      throw new HttpError(400, 'epicState is only for tasks of type epic.');
    }

    const patch: TaskPatch = {};
    if (req.body?.title !== undefined) {
      const title = sanitizeString(req.body.title, 180);
      if (!title) throw new HttpError(400, 'Task title cannot be empty.');
      patch.title = title;
    }
    if (req.body?.description !== undefined) {
      patch.description = sanitizeString(req.body.description, wasEpic ? MAX_EPIC_DESCRIPTION : MAX_DESCRIPTION);
    }
    if (wasEpic && req.body?.epicState !== undefined) {
      if (!isEpicState(req.body.epicState)) {
        throw new HttpError(400, `Invalid epicState. Use one of: ${EPIC_STATE_IDS.join(', ')}.`);
      }
      patch.epicState = req.body.epicState;
      const blocked = actor.kind === 'human' ? null : epicMoveBlocker(existing.epicState ?? 'idea', patch.epicState!);
      if (blocked) throw new HttpError(403, blocked);
    }
    if (!wasEpic && epicRefOf(req.body) !== undefined) {
      const ref = epicRefOf(req.body);
      // Re-sending the current epic (the dashboard saves every field) is not a change, even if it was rejected since.
      patch.parentId =
        ref === null || ref === ''
          ? null
          : ref === existing.parentId
            ? existing.parentId
            : await epicRef(ref, existing.projectId);
    }
    if (req.body?.status !== undefined && !wasEpic) {
      const status = parseStatus(req.body.status);
      if (!status) throw new HttpError(400, `Invalid status value. Use one of: ${TASK_STATUS_IDS.join(', ')}.`);
      patch.status = status;
    }
    if (req.body?.priority !== undefined) {
      if (!VALID_PRIORITIES.has(req.body.priority)) throw new HttpError(400, 'Invalid priority value.');
      patch.priority = req.body.priority;
    }
    if (req.body?.type !== undefined) {
      if (!VALID_TYPES.has(req.body.type)) throw new HttpError(400, 'Invalid task type.');
      patch.type = req.body.type;
    }
    if (req.body?.storyPoints !== undefined && !wasEpic) {
      const pts = parseStoryPoints(req.body.storyPoints);
      if (pts === undefined) throw new HttpError(400, 'Story points must be a number between 0 and 40.');
      patch.storyPoints = pts;
    }
    if (req.body?.sprintId !== undefined) {
      if (req.body.sprintId === null || req.body.sprintId === '') {
        patch.sprintId = null;
      } else if (typeof req.body.sprintId === 'string') {
        patch.sprintId = await sprintInProject(req.body.sprintId, existing.projectId);
      }
    }
    if (req.body?.assigneeId !== undefined) {
      if (req.body.assigneeId === null || req.body.assigneeId === '') {
        patch.assigneeId = null;
      } else if (typeof req.body.assigneeId === 'string') {
        const member = store.getMemberById(req.body.assigneeId);
        if (!member) throw new HttpError(400, 'Target assignee does not exist.');
        patch.assigneeId = member.id;
      }
    } else if (!wasEpic && VALID_AGENTS.has(req.body?.agentCli)) {
      const agent = store.getMemberByAgentCli(req.body.agentCli);
      if (agent) patch.assigneeId = agent.id;
    }
    if (req.body?.labels !== undefined) patch.labels = sanitizeLabels(req.body.labels);
    if (req.body?.repoBranch !== undefined) patch.repoBranch = sanitizeString(req.body.repoBranch, 100);
    if (req.body?.prUrl !== undefined) patch.prUrl = sanitizeSafeUrl(req.body.prUrl);
    if (req.body?.pipelineState !== undefined) {
      if (!VALID_PIPELINE_STATES.has(req.body.pipelineState)) throw new HttpError(400, 'Invalid pipelineState.');
      patch.pipelineState = req.body.pipelineState;
    }

    if (req.body?.foundIn !== undefined || req.body?.foundInTaskId !== undefined) {
      const ref = req.body.foundIn ?? req.body.foundInTaskId;
      patch.foundInTaskId = ref === null || ref === '' ? null : await foundInRef(ref, existing.projectId);
      if (patch.foundInTaskId === existing.id) throw new HttpError(400, 'A task cannot be found in itself.');
    }

    const specChanged =
      !wasEpic && existing.status !== 'backlog' && patch.description !== undefined &&
      acceptanceSignature(patch.description) !== acceptanceSignature(existing.description);
    if (specChanged) patch.specRevision = (existing.specRevision ?? 1) + 1;
    // Never let a single update change its spec and rely on the old review to promote it.
    if (patch.status && patch.status !== existing.status && actor.kind !== 'human') {
      if (specChanged && patch.status === 'ready_to_merge') {
        throw new HttpError(409, 'Acceptance criteria changed: save the spec and obtain a fresh QC review before Ready to Merge.');
      }
      await assertReviewGate(existing, patch.status, patch.labels ?? existing.labels);
      if (existing.status === 'backlog') {
        await assertSpecGate(existing.projectId, patch.description ?? existing.description, patch.labels ?? existing.labels, existing.key);
      }
    }
    const requeued = specChanged && existing.status === 'ready_to_merge' && (patch.status ?? existing.status) === 'ready_to_merge';
    if (requeued) patch.status = 'in_review';
    if (patch.status && patch.status !== existing.status) {
      const labels = patch.labels ?? existing.labels;
      const kept = labelsOnEntering(patch.status, labels);
      if (kept.length !== labels.length) patch.labels = kept;
    }

    const summary = sanitizeString(req.body?.summary, 500);
    if (actor.agentCli && (summary || patch.status)) {
      patch.lastAgentRun = {
        agentCli: actor.agentCli,
        startedAt: existing.lastAgentRun?.startedAt ?? new Date().toISOString(),
        // The agent's part ends once the task leaves In Progress for review or later.
        finishedAt:
          patch.status && TASK_STATUS_IDS.indexOf(patch.status) >= TASK_STATUS_IDS.indexOf('in_review')
            ? new Date().toISOString()
            : undefined,
        summary: summary || existing.lastAgentRun?.summary,
        exitCode: typeof req.body?.exitCode === 'number' ? req.body.exitCode : existing.lastAgentRun?.exitCode,
        workflowRunId: sanitizeString(req.body?.workflowRunId, 60) || existing.lastAgentRun?.workflowRunId,
        ...(!req.body?.workflowRunId || req.body.workflowRunId === existing.lastAgentRun?.workflowRunId
          ? { phase: existing.lastAgentRun?.phase, attempt: existing.lastAgentRun?.attempt }
          : {}),
      };
    }

    const updated = await store.updateTask(existing.id, patch, existing, patch.description !== undefined || patch.status !== undefined);
    if (!updated) throw new HttpError(404, 'Task not found.');

    const velocity = await broadcastTask('task:updated', updated);
    roleBots.changed(existing, updated, specChanged && updated.status === 'in_review' && updated.labels.includes('audit-passed'));
    if (specChanged) {
      await recordActivity({
        projectId: updated.projectId,
        actorName: actor.name,
        actorKind: actor.kind,
        agentCli: actor.agentCli,
        action: `Spec of ${updated.key} changed after Ready (revision ${updated.specRevision ?? 1})`,
        taskKey: updated.key,
        taskId: updated.id,
        details: requeued ? 'Back to In Review: QC checks the new criteria before Ready to Merge.' : 'Acceptance criteria changed.',
      });
    }

    const epicStateChanged = wasEpic && existing.epicState !== updated.epicState;
    const parentChanged = (existing.parentId ?? null) !== (updated.parentId ?? null);
    if (
      existing.status !== updated.status ||
      existing.pipelineState !== updated.pipelineState ||
      summary ||
      epicStateChanged ||
      parentChanged
    ) {
      let action = `Updated ${updated.key}`;
      if (epicStateChanged && updated.epicState) {
        action = `Moved epic ${updated.key} to ${EPIC_STATE_LABELS[updated.epicState]}`;
      } else if (parentChanged) {
        const parent = updated.parentId ? await store.findTask(updated.parentId) : null;
        action = parent ? `Added ${updated.key} to epic ${parent.key}` : `Removed ${updated.key} from its epic`;
      } else if (existing.status !== updated.status) {
        action =
          updated.status === 'done'
            ? `Completed ${updated.key} (+${updated.storyPoints} pts)`
            : `Moved ${updated.key} to ${STATUS_LABELS[updated.status]}`;
      } else if (existing.pipelineState !== updated.pipelineState && updated.pipelineState === 'queued') {
        action = `Queued ${updated.key} for n8n pipeline`;
      }
      await recordActivity({
        projectId: updated.projectId,
        actorName: actor.name,
        actorKind: actor.kind,
        agentCli: actor.agentCli,
        action,
        taskKey: updated.key,
        taskId: updated.id,
        details: summary || updated.title,
      });
    }

    const result = shouldDispatch(existing, updated, actor) ? await dispatchToN8n(updated, actor) : updated;
    res.json({ task: result, velocity });
  }

  async function handleDeleteTask(req: Request, res: Response, actor: Actor) {
    const existing = await store.findTask(req.params.idOrKey);
    const orphans = existing?.type === 'epic' ? await store.listChildren(existing.id) : [];
    const deleted = existing ? await store.deleteTask(existing.id) : null;
    if (!deleted) throw new HttpError(404, 'Task not found.');
    // The database unlinked the epic's tickets (ON DELETE SET NULL); tell the clients.
    for (const child of orphans) {
      const { parentId: _gone, ...unlinked } = child;
      await broadcastTask('task:updated', { ...unlinked, parentId: null });
    }

    const velocity = await store.getVelocity(deleted.projectId);
    broadcast({ type: 'task:deleted', payload: { projectId: deleted.projectId, taskId: deleted.id, velocity } });
    await recordActivity({
      projectId: deleted.projectId,
      actorName: actor.name,
      actorKind: actor.kind,
      agentCli: actor.agentCli,
      action: `Deleted ${deleted.key}`,
      taskKey: deleted.key,
      details: deleted.title,
    });
    res.json({ ok: true, deletedId: deleted.id, velocity });
  }

  async function handleCreateSprint(req: Request, res: Response, actor: Actor) {
    const name = sanitizeString(req.body?.name, 80);
    if (!name) throw new HttpError(400, 'Sprint name is required.');
    const project = (await resolveProject(req))!;

    const today = new Date().toISOString().slice(0, 10);
    const twoWeeks = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
    const startDate = sanitizeDate(req.body?.startDate) || today;
    const endDate = sanitizeDate(req.body?.endDate) || twoWeeks;
    if (endDate < startDate) throw new HttpError(400, 'Sprint end date must not be before its start date.');

    const sprint = await store.createSprint(project.id, {
      name,
      goal: sanitizeString(req.body?.goal, 240),
      startDate,
      endDate,
    });
    const velocity = await store.getVelocity(project.id);
    broadcast({ type: 'sprint:created', payload: { projectId: project.id, sprint, velocity } });

    await recordActivity({
      projectId: project.id,
      actorName: actor.name,
      actorKind: actor.kind,
      action: `Created ${sprint.name}`,
      details: sprint.goal || `${sprint.startDate} to ${sprint.endDate}`,
    });

    res.status(201).json({ sprint, velocity });
  }

  async function handleUpdateSprint(req: Request, res: Response, sprintId: string, actor: Actor) {
    const patch: SprintPatch = {};
    if (req.body?.name !== undefined) {
      const name = sanitizeString(req.body.name, 80);
      if (name) patch.name = name;
    }
    if (req.body?.goal !== undefined) patch.goal = sanitizeString(req.body.goal, 240);
    if (req.body?.status !== undefined) {
      if (!VALID_SPRINT_STATUSES.has(req.body.status)) throw new HttpError(400, 'Invalid sprint status.');
      patch.status = req.body.status;
    }
    for (const field of ['startDate', 'endDate'] as const) {
      if (req.body?.[field] === undefined) continue;
      const date = sanitizeDate(req.body[field]);
      if (!date) throw new HttpError(400, `${field} must be a YYYY-MM-DD date.`);
      patch[field] = date;
    }

    const result = await store.updateSprint(sprintId, patch);
    if (!result) throw new HttpError(404, 'Sprint not found.');

    const projectId = result.sprint.projectId;
    const [sprints, tasks, velocity] = await Promise.all([
      store.listSprints(projectId),
      store.listTasks(projectId),
      store.getVelocity(projectId),
    ]);
    broadcast({ type: 'sprint:updated', payload: { projectId, sprint: result.sprint, sprints, tasks, velocity } });

    if (result.started && tasks.some(t => t.sprintId === sprintId && t.status === 'ready')) roleBots.wake(projectId, 'sm');

    if (patch.status) {
      const verb = patch.status === 'active' ? 'Started' : patch.status === 'completed' ? 'Completed' : 'Updated';
      await recordActivity({
        projectId,
        actorName: actor.name,
        actorKind: actor.kind,
        action: `${verb} ${result.sprint.name}`,
        details:
          patch.status === 'completed'
            ? `Delivered ${result.sprint.completedPoints}/${result.sprint.committedPoints} pts (${result.releasedTasks.length} released to Done, ${result.rolledTasks.length} incomplete moved to Backlog).`
            : result.sprint.goal,
      });
    }

    res.json({ sprint: result.sprint, velocity });
  }

  async function handleCreateProject(req: Request, res: Response, actor: Actor) {
    const key = sanitizeString(req.body?.key, 10).toUpperCase();
    if (!PROJECT_KEY_PATTERN.test(key)) {
      throw new HttpError(400, 'Project key must be 2-10 letters or digits and start with a letter (e.g. CAD).');
    }
    const name = sanitizeString(req.body?.name, 80);
    if (!name) throw new HttpError(400, 'Project name is required.');

    const project = await store.createProject({
      key,
      name,
      description: sanitizeString(req.body?.description, 500),
      repoPath: parseRepoPath(req.body?.repoPath),
    });
    const velocity = await store.getVelocity(project.id);
    broadcast({ type: 'project:created', payload: { projectId: project.id, project, velocity } });
    await recordActivity({
      projectId: project.id,
      actorName: actor.name,
      actorKind: actor.kind,
      action: `Created project ${project.key}`,
      details: project.name,
    });
    res.status(201).json({ project });
  }

  async function handleCostWorkerCompletion(
    req: Request, res: Response, existing: Task, event: string, usage: AgentRunUsage | undefined,
    agentCli: AgentCliKind, summary: string, repoBranch: string
  ) {
    const workerTokenId = res.locals.costWorkerTokenId as string | undefined;
    if (req.body?.costWorkerProtocol !== COST_WORKER_PROTOCOL || !workerTokenId) {
      throw new HttpError(403, 'Protected completion needs the scoped n8n v2 worker credential.');
    }
    const claimId = req.body?.costClaimId;
    const workflowRunId = req.body?.workflowRunId;
    if (typeof claimId !== 'string' || !COST_CLAIM_UUID.test(claimId) ||
        typeof workflowRunId !== 'string' || !COST_WORKFLOW_ID.test(workflowRunId)) {
      throw new HttpError(400, 'Protected completion needs the original claim receipt and workflow run ID.');
    }
    if (event !== 'complete' && event !== 'failed') throw new HttpError(400, 'Protected callbacks only finish claims.');
    const exitCode = req.body?.exitCode;
    if (!Number.isInteger(exitCode) || exitCode < -2147483648 || exitCode > 2147483647 ||
        (event === 'complete' && exitCode !== 0) || (event === 'failed' && exitCode === 0)) {
      throw new HttpError(400, 'The protected completion event and exit code must agree.');
    }
    const skipped = event === 'failed' && exitCode === 75 && !usage && /No agent quota available/.test(summary);
    let result;
    try {
      result = await store.finishCostedTask({
        taskId: existing.id, claimId, workflowRunId, workerTokenId,
        outcome: event === 'complete' ? 'succeeded' : skipped ? 'skipped' : 'failed',
        exitCode, metrics: usage, repoBranch, summary,
        actualCli: usage?.agentCli ?? (VALID_AGENTS.has(req.body?.agentCli) ? agentCli : undefined),
      });
    } catch (error) {
      if (error instanceof Error && /does not match|not the active claim|Unknown protected task/.test(error.message)) {
        throw new HttpError(409, 'The receipt does not match this task, worker credential or active run.');
      }
      throw error;
    }
    // The transactional RPC checks retries before making any state, telemetry or status-history change.
    const updated = await store.findTask(result.task_id);
    if (result.duplicate) {
      res.json({ ok: true, duplicate: true, task: updated });
      return;
    }
    if (!updated) throw new HttpError(404, 'Protected task no longer exists.');
    const velocity = await broadcastTask('task:updated', updated);
    roleBots.changed(existing, updated);
    if (skipped) quotaHeld.set(updated.id, Math.max(Date.now() + 10 * 60_000, quotaPause()));
    if (result.run_id) {
      const run = await store.findAgentRun(result.run_id);
      if (run) broadcast({ type: 'run:recorded', payload: run });
    }
    const activity = await recordActivity({
      projectId: updated.projectId, actorName: 'n8n Local Runner', actorKind: 'n8n',
      agentCli: updated.lastAgentRun?.agentCli ?? agentCli, taskKey: updated.key, taskId: updated.id,
      action: skipped ? `No agent quota for ${updated.key}: re-queued until quota returns`
        : `${updated.key} ${event === 'complete' ? 'finished -> In Review' : 'run failed'}`,
      details: summary || `Workflow run ${workflowRunId}`,
    });
    res.json({ ok: true, task: updated, velocity, activity });
    // One sibling per capped epic at a time. Deferred claims already use the queue retry loop.
    void resumeAfterQuota();
  }

  async function handleExperimentWorkerCompletion(
    req: Request, res: Response, existing: Task, event: string, usage: AgentRunUsage | undefined,
    agentCli: AgentCliKind, summary: string, repoBranch: string, prUrl: string
  ) {
    // Same verifier and HMAC route as legacy/cost n8n callbacks; no user-supplied token ID or arm.
    const workerTokenId = res.locals.costWorkerTokenId as string | undefined;
    if (!workerTokenId) throw new HttpError(403, 'Experiment completion requires the verified n8n worker credential.');
    const workflowRunId = req.body?.workflowRunId;
    if (typeof workflowRunId !== 'string' || !EXPERIMENT_WORKFLOW_ID.test(workflowRunId)) {
      throw new HttpError(400, 'Experiment completion requires the original workflow run ID.');
    }
    if (event !== 'complete' && event !== 'failed') throw new HttpError(400, 'Experimental callbacks only finish claims.');
    const exitCode = req.body?.exitCode;
    if (!Number.isInteger(exitCode) || exitCode < -2147483648 || exitCode > 2147483647 ||
        (event === 'complete' && exitCode !== 0) || (event === 'failed' && exitCode === 0)) {
      throw new HttpError(400, 'The experiment completion event and exit code must agree.');
    }
    const reportedMode = readExperimentMode(req.body?.experimentResult, workflowRunId);
    if (reportedMode === null) throw new HttpError(409, 'The experiment worker result does not match this workflow ID.');
    const mode = usage?.agentCli ? reportedMode : 'unknown';
    const skipped = event === 'failed' && exitCode === 75 && !usage && mode === 'unknown' &&
      /No agent quota available/.test(summary);
    let result;
    try {
      result = await store.finishExperimentTask({
        taskId: existing.id, workflowRunId, workerTokenId,
        outcome: event === 'complete' ? 'succeeded' : skipped ? 'skipped' : 'failed',
        exitCode, mode, metrics: usage, repoBranch, prUrl, summary, actualCli: usage?.agentCli,
      });
    } catch (error) {
      if (error instanceof Error && /does not match|not the active claim|Unknown experiment task/.test(error.message)) {
        throw new HttpError(409, 'The receipt does not match this task, worker credential or active run.');
      }
      throw error;
    }
    const updated = await store.findTask(result.task_id);
    if (result.duplicate) {
      res.json({ ok: true, duplicate: true, task: updated });
      return;
    }
    if (!updated) throw new HttpError(404, 'Experiment task no longer exists.');
    const velocity = await broadcastTask('task:updated', updated);
    roleBots.changed(existing, updated);
    if (skipped) quotaHeld.set(updated.id, Math.max(Date.now() + 10 * 60_000, quotaPause()));
    if (result.run_id) {
      const run = await store.findAgentRun(result.run_id);
      if (run) broadcast({ type: 'run:recorded', payload: run });
    }
    const activity = await recordActivity({
      projectId: updated.projectId, actorName: 'n8n Local Runner', actorKind: 'n8n',
      agentCli: updated.lastAgentRun?.agentCli ?? agentCli, taskKey: updated.key, taskId: updated.id,
      action: skipped ? `No agent quota for ${updated.key}: re-queued until quota returns`
        : `${updated.key} ${event === 'complete' ? 'finished -> In Review' : 'run failed'}`,
      details: summary || `Workflow run ${workflowRunId}`,
    });
    res.json({ ok: true, task: updated, velocity, activity });
  }

  async function handleN8nWebhookEvent(req: Request, res: Response) {
    const event = sanitizeString(req.body?.event, 40);
    const finished = event === 'complete' || event === 'failed';
    const usage = finished ? parseRunUsage(req.body?.usage) : undefined;
    // The worker may select a different account after n8n claims the task.
    const agentCli: AgentCliKind = usage?.agentCli ?? (VALID_AGENTS.has(req.body?.agentCli) ? req.body.agentCli : 'agy');
    const agentMember = store.getMemberByAgentCli(agentCli);
    const agentDisplay = agentMember?.name ?? agentCli;

    if (event === 'create_backlog') {
      await handleCreateTask(req, res, { name: `n8n (${agentDisplay})`, kind: 'n8n', agentCli });
      return;
    }

    const taskKeyOrId = sanitizeString(req.body?.taskKey || req.body?.taskId, 40);
    if (!taskKeyOrId) throw new HttpError(400, 'taskKey or taskId is required for this event.');

    const existing = await store.findTask(taskKeyOrId);
    if (!existing) throw new HttpError(404, `Task '${taskKeyOrId}' not found.`);
    if (existing.type === 'epic') throw new HttpError(400, `${existing.key} is an epic; pipeline events go to its stories.`);

    const summary = sanitizeString(req.body?.summary, 600);
    const prUrl = sanitizeSafeUrl(req.body?.prUrl);
    const repoBranch = sanitizeString(req.body?.repoBranch, 100);
    const protectedProject = (await store.findProject(existing.projectId))?.costLimitsActive === true;
    // Match a receipt before consulting current project settings. A prior result remains
    // idempotent after the project changes mode; only the exact ledger owner can finish it.
    if (req.body?.costClaimId !== undefined) {
      await handleCostWorkerCompletion(req, res, existing, event, usage, agentCli, summary, repoBranch);
      return;
    }
    if (existing.lastAgentRun?.experimentClaim === true || req.body?.experimentClaim === true ||
        req.body?.experimentResult !== undefined) {
      await handleExperimentWorkerCompletion(req, res, existing, event, usage, agentCli, summary, repoBranch, prUrl);
      return;
    }
    // Protected tasks must never silently fall back to legacy completion.
    if (protectedProject) {
      await handleCostWorkerCompletion(req, res, existing, event, usage, agentCli, summary, repoBranch);
      return;
    }
    const reportedRunId = sanitizeString(req.body?.workflowRunId, 60);
    const activeRun = ['claimed', 'running'].includes(existing.pipelineState) ? existing.lastAgentRun : undefined;
    if (event !== 'assign' && reportedRunId && activeRun?.workflowRunId && reportedRunId !== activeRun.workflowRunId) {
      throw new HttpError(409, 'Runner event does not match the active claim.');
    }
    const workflowRunId = reportedRunId || activeRun?.workflowRunId || `n8n-${crypto.randomUUID().slice(0, 6)}`;
    const claimMeta = event !== 'assign' && activeRun?.workflowRunId === workflowRunId && activeRun?.attempt
      ? { phase: activeRun.phase, attempt: activeRun.attempt }
      : {};

    // cadence-run's line when codex and agy are both out of quota and it started no CLI (exit 75).
    const quotaSkipped = event === 'failed' && req.body?.exitCode === 75 && /No agent quota available/.test(summary);

    let status: TaskStatus = existing.status;
    let pipelineState: PipelineState = existing.pipelineState;
    let action = `Pipeline event on ${existing.key}`;

    if (event === 'assign') {
      status = req.body?.startImmediately ? 'in_progress' : existing.status;
      pipelineState = req.body?.startImmediately ? 'running' : 'queued';
      action = `Assigned ${existing.key} to ${agentDisplay} via n8n`;
    } else if (event === 'progress') {
      status = 'in_progress';
      pipelineState = 'running';
      action = `${agentDisplay} updated progress on ${existing.key}`;
    } else if (event === 'complete') {
      status = parseStatus(req.body?.status) ?? 'in_review';
      pipelineState = 'completed';
      action =
        status === 'done'
          ? `${agentDisplay} completed ${existing.key} (+${existing.storyPoints} pts)`
          : `${agentDisplay} finished ${existing.key} -> ${STATUS_LABELS[status]}`;
    } else if (event === 'failed' && quotaSkipped) {
      // cadence-run started no CLI: re-queue the task and send it again when quota returns.
      pipelineState = 'queued';
      action = `No agent quota for ${existing.key}: re-queued until quota returns`;
    } else if (event === 'failed') {
      pipelineState = 'failed';
      action = `${agentDisplay} run failed on ${existing.key}`;
    } else {
      throw new HttpError(400, 'Unsupported n8n event. Use: assign, progress, complete, failed, or create_backlog.');
    }

    const updated = await store.updateTask(
      existing.id,
      {
        status,
        pipelineState,
        assigneeId: agentMember?.id ?? existing.assigneeId,
        ...(prUrl ? { prUrl } : {}),
        ...(repoBranch ? { repoBranch } : {}),
        lastAgentRun: {
          agentCli,
          startedAt: existing.lastAgentRun?.startedAt ?? new Date().toISOString(),
          finishedAt: event === 'complete' || event === 'failed' ? new Date().toISOString() : undefined,
          summary: summary || `${event} reported by local n8n pipeline`,
          exitCode: typeof req.body?.exitCode === 'number' ? req.body.exitCode : event === 'failed' ? 1 : 0,
          workflowRunId,
          ...(usage ? { usage } : {}),
          ...claimMeta,
        },
      },
      existing
    );

    const velocity = updated ? await broadcastTask('task:updated', updated) : await store.getVelocity(existing.projectId);

    if (updated) roleBots.changed(existing, updated);
    // Retry no sooner than ten minutes, so a stale quota report cannot loop the dispatch.
    if (updated && quotaSkipped) quotaHeld.set(updated.id, Math.max(Date.now() + 10 * 60_000, quotaPause()));

    // Telemetry: every finished run becomes one agent_runs row, with or without reported usage.
    // A run skipped for quota never started, so it is not recorded.
    if (finished && !quotaSkipped) {
      const finishedAt = new Date().toISOString();
      // The claim stamped startedAt; a run reported without a claim has no start.
      const startedAt = existing.pipelineState === 'running' ? existing.lastAgentRun?.startedAt : undefined;
      const wallClockMs = startedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : NaN;
      const exitCode = typeof req.body?.exitCode === 'number' ? req.body.exitCode : event === 'failed' ? 1 : 0;
      const run = await store.recordAgentRun({
        projectId: existing.projectId,
        taskId: existing.id,
        taskKey: existing.key,
        agentCli,
        outcome: event === 'complete' ? 'succeeded' : 'failed',
        exitCode,
        workflowRunId,
        ...claimMeta,
        ...(repoBranch ? { branch: repoBranch } : {}),
        ...(startedAt ? { startedAt } : {}),
        finishedAt,
        ...usage,
        // cadence-run's own timing wins; otherwise claim-to-report wall clock.
        ...(usage?.durationMs === undefined && Number.isFinite(wallClockMs) && wallClockMs >= 0
          ? { durationMs: wallClockMs }
          : {}),
      });
      broadcast({ type: 'run:recorded', payload: run });
    }
    const activity = await recordActivity({
      projectId: existing.projectId,
      actorName: 'n8n Local Runner',
      actorKind: 'n8n',
      agentCli,
      action,
      taskKey: existing.key,
      taskId: existing.id,
      details: summary || `Workflow run ${workflowRunId}`,
    });

    res.json({ ok: true, task: updated, velocity, activity });
  }

  const agentActor = (req: Request, fallback: string): Actor => {
    const agentCli = VALID_AGENTS.has(req.body?.agentCli) ? (req.body.agentCli as AgentCliKind) : undefined;
    const name = agentCli ? store.getMemberByAgentCli(agentCli)?.name ?? agentCli : fallback;
    return { name, kind: 'agent', agentCli };
  };

  // =========================================================================
  // 1. WORKSPACE UI ROUTES (/api/workspace/*)
  // =========================================================================
  const experiments = store.experimentStore();
  const findExperimentProject = async (req: Request) => {
    const project = await store.findProject(sanitizeString(req.params.projectId, 64));
    if (!project) throw new HttpError(404, 'Project not found.');
    return project;
  };
  const experimentPath = '/api/workspace/projects/:projectId/experiments';
  app.get(experimentPath, requireWorkspaceAccess, route(async (req, res) => {
    const project = await findExperimentProject(req);
    res.json({ experiments: await experiments.list(project.id) });
  }));
  app.get(experimentPath + '/:experimentId/results', requireWorkspaceAccess, route(async (req, res) => {
    const project = await findExperimentProject(req);
    const id = sanitizeString(req.params.experimentId, 64);
    if (!await experiments.get(project.id, id)) throw new HttpError(404, 'Experiment not found.');
    res.json(await experimentResults(experiments, project.id, id));
  }));
  app.post(experimentPath, requireWorkspaceAccess, route(async (req, res) => {
    const project = await findExperimentProject(req);
    if (project.archivedAt) throw new HttpError(409, 'Archived projects cannot run experiments.');
    const result = experimentDraftSchema.safeParse(req.body);
    if (!result.success) throw new HttpError(400, result.error.issues[0]?.message ?? 'Invalid experiment.');
    res.status(201).json({ experiment: await experiments.create(project.id, result.data) });
  }));
  app.post(experimentPath + '/:experimentId/:action(start|stop)', requireWorkspaceAccess, route(async (req, res) => {
    const project = await findExperimentProject(req);
    const id = sanitizeString(req.params.experimentId, 64);
    const action = req.params.action === 'start' ? 'start' : 'stop';
    if (action === 'start' && (project.archivedAt || project.costLimitsActive || !experimentWorkerEnabled() || !await experiments.canStart(project.id))) {
      throw new HttpError(409, 'Enable a compatible n8n worker and leave cost limits off for this project before starting an experiment.');
    }
    const result = await experiments.change(project.id, id, action);
    if (!result) throw new HttpError(409, 'Experiment cannot transition, or a phase already has an active experiment.');
    res.json({ experiment: result });
  }));

  app.get('/api/v1/experiments', requireExternalAgentAuth, route(async (req, res) => {
    const project = (await resolveProject(req))!;
    const summaries = (await experiments.list(project.id)).map(({ arms: _configuration, ...experiment }) => experiment);
    res.json({ experiments: summaries });
  }));
  app.get('/api/v1/experiments/:experimentId/results', requireExternalAgentAuth, route(async (req, res) => {
    const project = (await resolveProject(req))!;
    const id = sanitizeString(req.params.experimentId, 64);
    if (!await experiments.get(project.id, id)) throw new HttpError(404, 'Experiment not found.');
    res.json(await experimentResults(experiments, project.id, id));
  }));

  const listEpicReports = route(async (req, res) => {
    const project = (await resolveProject(req))!;
    res.json(await loadEpicReports(store, project.id));
  });
  const getEpicReport = route(async (req, res) => {
    const project = (await resolveProject(req))!;
    const epicId = sanitizeString(req.params.epicId, 64);
    const report = (await loadEpicReports(store, project.id, { epicId, detail: true })).reports[0];
    if (!report) throw new HttpError(404, 'Epic not found in this project.');
    res.json(report);
  });
  app.get('/api/workspace/epic-reports', requireWorkspaceAccess, listEpicReports);
  app.get('/api/workspace/epic-reports/:epicId', requireWorkspaceAccess, getEpicReport);
  app.get('/api/v1/epic-reports', requireExternalAgentAuth, listEpicReports);
  app.get('/api/v1/epic-reports/:epicId', requireExternalAgentAuth, getEpicReport);

  app.get('/api/workspace/state', requireWorkspaceAccess, route(async (_req, res) => {
    res.json(await store.getWorkspaceState());
  }));

  app.post('/api/workspace/projects', requireWorkspaceAccess, route((req, res) => handleCreateProject(req, res, WORKSPACE_USER)));

  app.patch('/api/workspace/projects/:id', requireWorkspaceAccess, route(async (req, res) => {
    const patch: { name?: string; description?: string; repoPath?: string; specGate?: boolean } = {};
    if (req.body?.specGate !== undefined) {
      if (typeof req.body.specGate !== 'boolean') throw new HttpError(400, 'specGate must be true or false.');
      patch.specGate = req.body.specGate;
    }
    if (req.body?.name !== undefined) {
      const name = sanitizeString(req.body.name, 80);
      if (!name) throw new HttpError(400, 'Project name cannot be empty.');
      patch.name = name;
    }
    if (req.body?.description !== undefined) patch.description = sanitizeString(req.body.description, 500);
    if (req.body?.repoPath !== undefined) patch.repoPath = parseRepoPath(req.body.repoPath);

    const project = await store.updateProject(req.params.id, patch);
    if (!project) throw new HttpError(404, 'Project not found.');
    broadcast({ type: 'project:updated', payload: { project } });
    res.json({ project });
  }));

  app.get('/api/workspace/projects/:id/cost-limits', requireWorkspaceAccess, route(async (req, res) => {
    const project = await store.findProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    res.json({ active: project.costLimitsActive === true, limits: project.costLimits ?? null, workerEnabled: costWorkerEnabled() });
  }));

  app.put('/api/workspace/projects/:id/cost-limits', requireWorkspaceAccess, route(async (req, res) => {
    if (typeof req.body?.active !== 'boolean') throw new HttpError(400, 'active must be true or false.');
    if (req.body.active && !costWorkerEnabled()) throw new HttpError(409, 'Enable the n8n v2 worker before protecting a project.');
    const project = await store.findProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    if (project.archivedAt) throw new HttpError(409, 'Archived projects cannot change cost limits.');
    if (req.body.active && (await store.experimentStore().list(project.id)).some(e => e.status === 'active')) {
      throw new HttpError(409, 'Stop the project’s experiments before enabling cost protection.');
    }
    const limits = parseCostLimits(req.body?.limits);
    try {
      await store.configureCostLimits(project.id, limits, req.body.active);
    } catch (err) {
      if (err instanceof Error && /Finish active runs/.test(err.message)) {
        throw new HttpError(409, 'Finish active runs before changing cost enforcement mode.');
      }
      if (err instanceof Error && /At least one cost or rework limit/.test(err.message)) {
        throw new HttpError(400, 'Enter at least one cost or rework limit before turning protection on.');
      }
      throw err;
    }
    const updated = await store.findProject(project.id);
    if (updated) broadcast({ type: 'project:updated', payload: { project: updated } });
    res.json({ project: updated });
  }));

  app.post('/api/workspace/tasks/:idOrKey/cost-allowance/reset', requireWorkspaceAccess, route(async (req, res) => {
    const task = await store.findTask(req.params.idOrKey);
    if (!task) throw new HttpError(404, 'Task not found.');
    const project = await store.findProject(task.projectId);
    if (!project || project.archivedAt || !task.labels.some((l) => l === 'over-budget' || l === 'rework-cap')) {
      throw new HttpError(409, 'Only a task with a cost-limit label in a non-archived project can reset its allowance.');
    }
    await store.resetTaskAllowance(task.id);
    const updated = await store.findTask(task.id);
    if (updated) await broadcastTask('task:updated', updated);
    res.json({ task: updated });
  }));

  app.delete('/api/workspace/projects/:id', requireWorkspaceAccess, route(async (req, res) => {
    const project = await store.deleteProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    broadcast({ type: 'project:deleted', payload: { projectId: project.id } });
    await recordActivity({
      projectId: null,
      actorName: WORKSPACE_USER.name,
      actorKind: WORKSPACE_USER.kind,
      action: `Deleted project ${project.key}`,
      details: `${project.name}, with its sprints and tasks`,
    });
    res.json({ ok: true, deletedId: project.id });
  }));

  app.post('/api/workspace/tasks', requireWorkspaceAccess, route((req, res) => handleCreateTask(req, res, WORKSPACE_USER)));

  app.patch('/api/workspace/tasks/:idOrKey', requireWorkspaceAccess, route((req, res) =>
    handleUpdateTask(req, res, req.params.idOrKey, WORKSPACE_USER)
  ));

  app.delete('/api/workspace/tasks/:idOrKey', requireWorkspaceAccess, route((req, res) => handleDeleteTask(req, res, WORKSPACE_USER)));

  app.patch('/api/workspace/findings/:id', requireWorkspaceAccess, route((req, res) =>
    handleUpdateFinding(req, res, req.params.id, WORKSPACE_USER)
  ));

  app.post('/api/workspace/sprints', requireWorkspaceAccess, route((req, res) => handleCreateSprint(req, res, WORKSPACE_USER)));

  app.patch('/api/workspace/sprints/:id', requireWorkspaceAccess, route((req, res) =>
    handleUpdateSprint(req, res, req.params.id, WORKSPACE_USER)
  ));

  app.get('/api/workspace/tokens', requireWorkspaceAccess, route(async (_req, res) => {
    res.json({
      tokens: await store.getPublicTokens(),
      envTokenConfigured: Boolean(process.env.AGENT_API_TOKEN?.trim()),
    });
  }));

  app.post('/api/workspace/tokens', requireWorkspaceAccess, route(async (req, res) => {
    const name = sanitizeString(req.body?.name, 60);
    if (!name) throw new HttpError(400, 'Token name is required.');
    const rawAgent = req.body?.agentCli;
    const agentCli: TokenScope = rawAgent === 'n8n' || rawAgent === 'all' || VALID_AGENTS.has(rawAgent) ? rawAgent : 'all';

    const { record, plainToken } = await store.createApiToken(name, agentCli);
    broadcast({ type: 'tokens:updated', payload: await store.getPublicTokens() });
    await recordActivity({
      projectId: null,
      actorName: WORKSPACE_USER.name,
      actorKind: WORKSPACE_USER.kind,
      action: `Generated API token "${record.name}"`,
      details: `Scope: ${record.agentCli} (${record.prefix})`,
    });

    res.status(201).json({ token: record, plainToken });
  }));

  app.delete('/api/workspace/tokens/:id', requireWorkspaceAccess, route(async (req, res) => {
    if (!(await store.revokeApiToken(req.params.id))) throw new HttpError(404, 'Token not found.');
    broadcast({ type: 'tokens:updated', payload: await store.getPublicTokens() });
    res.json({ ok: true });
  }));

  app.get('/api/workspace/n8n-workflow', requireWorkspaceAccess, route(async (req, res) => {
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });
    res.json(buildN8nWorkflowJson(getBaseUrl(req), {
      projectKey: project?.key,
      experimentWorker: experimentWorkerEnabled(),
    }));
  }));

  // Live pipeline webhook tester invoked from UI -> executes real server pipeline handler & WebSocket broadcast
  app.post('/api/workspace/test-n8n-event', requireWorkspaceAccess, route(handleN8nWebhookEvent));

  // =========================================================================
  // 2. EXTERNAL AGENT CLI & LOCAL n8n REST API (/api/v1/*)
  // =========================================================================
  app.get('/api/v1/projects', requireExternalAgentAuth, route(async (_req, res) => {
    res.json({ projects: await store.listProjects() });
  }));

  app.post('/api/v1/projects', requireExternalAgentAuth, route((req, res) =>
    handleCreateProject(req, res, agentActor(req, 'External Agent API'))
  ));

  app.get('/api/v1/tasks', requireExternalAgentAuth, route(async (req, res) => {
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });
    let tasks = await store.listTasks(project?.id);
    const { sprintId, status, agentCli, pipelineState, backlog, label, type, epic } = req.query;

    // Epics are not delivery tickets: they are listed only when asked for (type=epic, or /epics),
    // so a BA or SM reading the backlog never picks one up as a story.
    if (typeof type === 'string' && VALID_TYPES.has(type as TaskType)) {
      tasks = tasks.filter((t) => t.type === type);
    } else {
      tasks = tasks.filter((t) => t.type !== 'epic');
    }
    if (typeof epic === 'string' && epic.trim()) {
      const parent = await store.findTask(epic.trim());
      if (!parent || parent.type !== 'epic') throw new HttpError(404, `Epic '${epic.trim()}' not found.`);
      tasks = tasks.filter((t) => t.parentId === parent.id);
    }

    if (backlog === 'true') {
      tasks = tasks.filter((t) => t.sprintId === null);
    } else if (typeof sprintId === 'string' && sprintId.trim()) {
      tasks = tasks.filter((t) => t.sprintId === sprintId.trim());
    }
    const statusFilter = parseStatus(status);
    if (statusFilter) {
      tasks = tasks.filter((t) => t.status === statusFilter);
    }
    if (typeof pipelineState === 'string' && VALID_PIPELINE_STATES.has(pipelineState as PipelineState)) {
      tasks = tasks.filter((t) => t.pipelineState === pipelineState);
    }
    // label=code-only keeps tasks carrying that label; label=-epic drops tasks carrying it.
    // Repeat the parameter or comma-separate values to combine filters.
    const labelFilters = (Array.isArray(label) ? label : [label])
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => v.split(','))
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    for (const filter of labelFilters) {
      const exclude = filter.startsWith('-');
      const name = exclude ? filter.slice(1) : filter;
      if (name) tasks = tasks.filter((t) => t.labels.includes(name) !== exclude);
    }
    if (typeof agentCli === 'string' && VALID_AGENTS.has(agentCli as AgentCliKind)) {
      const agent = store.getMemberByAgentCli(agentCli as AgentCliKind);
      if (agent) tasks = tasks.filter((t) => t.assigneeId === agent.id);
    }

    res.json({ count: tasks.length, tasks });
  }));

  app.get('/api/v1/tasks/:idOrKey', requireExternalAgentAuth, route(async (req, res) => {
    const task = await store.findTask(req.params.idOrKey);
    if (!task) throw new HttpError(404, `Task '${req.params.idOrKey}' not found.`);
    // The project rides along so the agent worker can pick the repo to clone (cadence-run).
    const [project, openFindings, parent] = await Promise.all([
      store.findProject(task.projectId),
      store.openFindings(task.id),
      task.parentId ? store.findTask(task.parentId) : Promise.resolve(null),
    ]);
    if (task.type === 'epic') {
      const children = await store.listChildren(task.id);
      res.json({ task: epicView(task, children), project, openFindings });
      return;
    }
    res.json({
      task,
      project,
      openFindings,
      ...(parent ? { epic: { id: parent.id, key: parent.key, title: parent.title, epicState: parent.epicState, description: parent.description } } : {}),
    });
  }));

  // ---- Epics: ideas for the PO, the vision the BA splits into stories ----
  app.get('/api/v1/epics', requireExternalAgentAuth, route(async (req, res) => {
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });
    const tasks = await store.listTasks(project?.id);
    const wanted = (Array.isArray(req.query.state) ? req.query.state : [req.query.state])
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(isEpicState);
    const epics = tasks
      .filter((t) => t.type === 'epic' && (wanted.length === 0 || wanted.includes(t.epicState!)))
      .reverse() // oldest first: the PO works the inbox in the order it was written
      .map((epic) => epicView(epic, tasks.filter((t) => t.projectId === epic.projectId)));
    res.json({ count: epics.length, epics });
  }));

  app.get('/api/v1/epics/:idOrKey', requireExternalAgentAuth, route(async (req, res) => {
    const epic = await store.findTask(req.params.idOrKey);
    if (!epic || epic.type !== 'epic') throw new HttpError(404, `Epic '${req.params.idOrKey}' not found.`);
    const [project, children] = await Promise.all([store.findProject(epic.projectId), store.listChildren(epic.id)]);
    res.json({ epic: { ...epicView(epic, children), children }, project });
  }));

  app.post('/api/v1/epics', requireExternalAgentAuth, route((req, res) => {
    req.body = { ...(req.body ?? {}), type: 'epic' };
    return handleCreateTask(req, res, agentActor(req, 'External Agent API'));
  }));

  app.get('/api/v1/tasks/:idOrKey/reviews', requireExternalAgentAuth, route(async (req, res) => {
    const task = await store.findTask(req.params.idOrKey);
    if (!task) throw new HttpError(404, `Task '${req.params.idOrKey}' not found.`);
    const [reviews, openFindings] = await Promise.all([store.listReviews({ taskId: task.id }), store.openFindings(task.id)]);
    res.json({ taskKey: task.key, count: reviews.length, openFindings, reviews });
  }));

  // The SM wakes a role bot whose work has waited on the board too long.
  app.post('/api/v1/projects/:ref/bots/:role/wake', requireExternalAgentAuth, route(async (req, res) => {
    const project = await store.findProject(sanitizeString(req.params.ref, 64));
    if (!project) throw new HttpError(404, `Project '${req.params.ref}' not found.`);
    if (project.archivedAt) throw new HttpError(409, `Project ${project.key} is released and archived.`);
    const role = req.params.role as NudgeRole;
    if (!(NUDGE_ROLES as readonly string[]).includes(role)) {
      throw new HttpError(400, `role must be one of ${NUDGE_ROLES.join(', ')}.`);
    }
    const reason = sanitizeString(req.body?.reason, 300);
    if (!reason) throw new HttpError(400, 'reason is required: which tickets wait on this role, and for how long.');
    const taskKey = sanitizeString(req.body?.taskKey, 64) || undefined;
    const result = roleBots.nudge(project, role, taskKey);
    const actor = agentActor(req, 'SM');
    await recordActivity({
      projectId: project.id,
      actorName: actor.name,
      actorKind: actor.kind,
      agentCli: actor.agentCli,
      action: result.woken ? `Woke the ${BOT_ROLE_LABELS[role]} bot` : `Did not wake the ${BOT_ROLE_LABELS[role]} bot`,
      taskKey,
      details: result.woken ? reason : `${reason} · ${result.reason}`,
    });
    res.status(result.woken ? 202 : 200).json(result);
  }));

  app.post('/api/v1/tasks/:idOrKey/reviews', requireExternalAgentAuth, route((req, res) =>
    handleCreateReview(req, res, req.params.idOrKey, agentActor(req, 'Review Bot'))
  ));

  app.patch('/api/v1/findings/:id', requireExternalAgentAuth, route((req, res) =>
    handleUpdateFinding(req, res, req.params.id, agentActor(req, 'External Agent API'))
  ));

  app.post('/api/v1/tasks', requireExternalAgentAuth, route((req, res) =>
    handleCreateTask(req, res, agentActor(req, 'External Agent API'))
  ));

  app.patch('/api/v1/tasks/:idOrKey', requireExternalAgentAuth, route((req, res) =>
    handleUpdateTask(req, res, req.params.idOrKey, agentActor(req, 'External Agent API'))
  ));

  app.patch('/api/v1/tasks/:idOrKey/status', requireExternalAgentAuth, route((req, res) =>
    handleUpdateTask(req, res, req.params.idOrKey, agentActor(req, 'Agent CLI'))
  ));

  app.delete('/api/v1/tasks/:idOrKey', requireExternalAgentAuth, route((req, res) =>
    handleDeleteTask(req, res, agentActor(req, 'External Agent API'))
  ));

  app.get('/api/v1/sprints', requireExternalAgentAuth, route(async (req, res) => {
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });
    res.json({ sprints: await store.listSprints(project?.id) });
  }));

  app.post('/api/v1/sprints', requireExternalAgentAuth, route((req, res) =>
    handleCreateSprint(req, res, { name: 'External Agent API', kind: 'agent' })
  ));

  app.patch('/api/v1/sprints/:id', requireExternalAgentAuth, route((req, res) =>
    handleUpdateSprint(req, res, req.params.id, { name: 'External Agent API', kind: 'agent' })
  ));

  app.get('/api/v1/velocity', requireExternalAgentAuth, route(async (req, res) => {
    const project = (await resolveProject(req))!;
    res.json({ projectId: project.id, projectKey: project.key, ...(await store.getVelocity(project.id)) });
  }));

  app.get('/api/v1/pipeline/queue', requireExternalAgentAuth, route(async (req, res) => {
    const agentFilter =
      typeof req.query.agentCli === 'string' && VALID_AGENTS.has(req.query.agentCli as AgentCliKind)
        ? (req.query.agentCli as AgentCliKind)
        : undefined;
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });

    const tasks = (await store.listTasks(project?.id))
      .filter((task) => {
        if (task.pipelineState !== 'queued' || isDelivered(task.status)) return false;
        if (!agentFilter) return true;
        return store.getMemberById(task.assigneeId)?.cliKind === agentFilter;
      })
      .reverse(); // oldest first, the order /pipeline/claim hands them out

    res.json({ count: tasks.length, queue: tasks });
  }));

  app.post('/api/v1/pipeline/claim', requireExternalAgentAuth, route(async (req, res) => {
    const agentCli = VALID_AGENTS.has(req.body?.agentCli) ? (req.body.agentCli as AgentCliKind) : undefined;
    const taskRef = typeof req.body?.taskId === 'string' ? req.body.taskId.trim() : undefined;
    const workflowRunId = sanitizeString(req.body?.workflowRunId, 60) || undefined;
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });

    const target = taskRef ? await store.findTask(taskRef) : null;
    if (target?.type === 'epic') {
      res.json({ claimed: false, task: null, reason: `${target.key} is an epic; claim one of its stories.` });
      return;
    }
    // Without quota the run would only wait on the worker; the task stays queued until quota returns.
    const pausedUntil = quotaPause(target ? agentCliOf(target) : agentCli);
    if (pausedUntil) {
      if (target) quotaHeld.set(target.id, 0);
      res.json({ claimed: false, task: null, reason: `No agent quota until ${new Date(pausedUntil).toISOString()}; the task stays queued.` });
      return;
    }
    if (project && target && project.id !== target.projectId) {
      throw new HttpError(400, 'The task belongs to another project.');
    }
    const targetProject = target ? project ?? await store.findProject(target.projectId) : project;
    let claimed: Awaited<ReturnType<typeof store.claimNextQueuedTask>>;
    let experimentWorker: ExperimentWorkerEnvelope | null = null;
    if (targetProject?.costLimitsActive) {
      const workerTokenId = res.locals.costWorkerTokenId as string | undefined;
      if (!costWorkerEnabled() || req.body?.costWorkerProtocol !== COST_WORKER_PROTOCOL || !workerTokenId) {
        res.json({ claimed: false, task: null, reason: 'cost-worker-v2-required' });
        return;
      }
      if (!target || typeof req.body?.workflowRunId !== 'string' || !COST_WORKFLOW_ID.test(req.body.workflowRunId)) {
        throw new HttpError(400, 'Protected n8n claims require a specific task and a valid workflow run ID.');
      }
      const result = await store.claimCostedTask({
        taskRef: target.id, agentCli, workflowRunId: req.body.workflowRunId, claimId: crypto.randomUUID(), workerTokenId,
      });
      if (!result?.claim_id || !result.agent_cli || !result.task_id) {
        if (result?.blocked === 'epic-spend-in-flight') quotaHeld.set(target.id, Date.now() + 5_000);
        if (result?.blocked && /^(ticket-|epic-(?:usd|tokens)$|rework-rounds$)/.test(result.blocked)) {
          const updated = await store.findTask(target.id);
          if (updated) await broadcastTask('task:updated', updated);
        }
        res.json({ claimed: false, task: null, reason: result?.blocked ?? 'no-task' });
        return;
      }
      const task = await store.findTask(result.task_id);
      claimed = task ? { task, agentCli: result.agent_cli } : null;
    } else if (experimentWorkerEnabled() && req.body?.workerCapability === EXPERIMENT_WORKER_PROTOCOL &&
               res.locals.costWorkerTokenId && target) {
      const originalRunId = req.body?.workflowRunId;
      if (typeof originalRunId !== 'string' || !EXPERIMENT_WORKFLOW_ID.test(originalRunId)) {
        throw new HttpError(400, 'Experiment n8n claims need a valid workflow run ID.');
      }
      const result = await claimExperimentTask(store.client, {
        projectId: target.projectId, taskId: target.id, workflowRunId: originalRunId,
        workerTokenId: res.locals.costWorkerTokenId as string, agentCli,
      });
      const task = result ? await store.findTask(result.task_id) : null;
      claimed = result && task ? { task, agentCli: result.agent_cli } : null;
      experimentWorker = result?.experiment_worker ?? null;
    } else {
      claimed = await store.claimNextQueuedTask({ projectId: project?.id, agentCli, taskRef, workflowRunId });
    }
    if (!claimed) {
      res.json({ claimed: false, task: null });
      return;
    }

    claimed.task = await assignSprintBranch(claimed.task);
    const baseUrl = getBaseUrl(req);
    // A ticket back from review carries its open findings into the Dev runner's prompt.
    const [openFindings, epic] = await Promise.all([
      store.openFindings(claimed.task.id),
      claimed.task.parentId ? store.findTask(claimed.task.parentId) : Promise.resolve(null),
    ]);
    await broadcastTask('task:updated', claimed.task);
    await recordActivity({
      projectId: claimed.task.projectId,
      actorName: sanitizeString(req.body?.workerName, 60) || 'n8n Local Runner',
      actorKind: 'n8n',
      agentCli: claimed.agentCli,
      action: `Claimed ${claimed.task.key} for ${claimed.agentCli}`,
      taskKey: claimed.task.key,
      taskId: claimed.task.id,
      details: `Moved to In Progress; ready for ${claimed.agentCli} CLI execution.`,
    });

    res.json({
      claimed: true,
      agentCli: claimed.agentCli,
      task: claimed.task,
      prompt: buildAgentPrompt(claimed.task, openFindings, epic),
      cliCommand: buildCliCommand(claimed.agentCli, claimed.task, baseUrl),
      ...(experimentWorker ? { experimentWorker } : {}),
      openFindings,
    });
  }));

  app.post('/api/v1/webhooks/n8n', requireExternalAgentAuth, route(handleN8nWebhookEvent));

  app.get('/api/v1/runs', requireExternalAgentAuth, route(async (req, res) => {
    const project = await resolveProject(req, { required: false, fallbackToOnly: false });
    const taskRef = typeof req.query.task === 'string' ? req.query.task.trim() : undefined;
    const botRole = isBotRole(req.query.botRole) ? req.query.botRole : undefined;
    const kind = req.query.kind === 'task' || req.query.kind === 'bot' ? req.query.kind : undefined;
    const phase = isRunPhase(req.query.phase) ? req.query.phase : undefined;
    const limit = Number(req.query.limit);
    let runs = await store.listAgentRuns({
      projectId: project?.id,
      taskRef,
      botRole,
      kind,
      phase,
      limit: Number.isFinite(limit) && limit > 0 ? limit : 200,
    });
    if (typeof req.query.agentCli === 'string' && VALID_AGENTS.has(req.query.agentCli as AgentCliKind)) {
      runs = runs.filter((r) => r.agentCli === req.query.agentCli);
    }
    const sum = (pick: (r: (typeof runs)[number]) => number | undefined) =>
      runs.reduce((total, r) => total + (pick(r) ?? 0), 0);
    res.json({
      count: runs.length,
      totals: {
        runs: runs.length,
        succeeded: runs.filter((r) => r.outcome === 'succeeded').length,
        inputTokens: sum((r) => r.inputTokens),
        outputTokens: sum((r) => r.outputTokens),
        totalTokens: sum((r) => r.totalTokens),
        // Only CLIs that report cost contribute; see costReportedRuns.
        costUsd: Math.round(sum((r) => r.costUsd) * 1e6) / 1e6,
        costReportedRuns: runs.filter((r) => r.costUsd !== undefined).length,
        durationMs: sum((r) => r.durationMs),
      },
      byPhase: [...RUN_PHASE_IDS, 'unknown' as const].flatMap((id) => {
        const group = runs.filter((run) => (run.phase ?? 'unknown') === id);
        const sumGroup = (pick: (run: (typeof runs)[number]) => number | undefined) =>
          group.reduce((total, run) => total + (pick(run) ?? 0), 0);
        return group.length ? [{
          phase: id, runs: group.length, failed: group.filter((r) => r.outcome === 'failed').length,
          totalTokens: sumGroup((r) => r.totalTokens),
          costUsd: Math.round(sumGroup((r) => r.costUsd) * 1e6) / 1e6,
          durationMs: sumGroup((r) => r.durationMs),
        }] : [];
      }),
      runs,
    });
  }));

  app.post('/api/v1/runs', requireExternalAgentAuth, route(async (req, res) => {
    const project = (await resolveProject(req))!;
    const botRole = req.body?.botRole;
    if (!isBotRole(botRole)) {
      throw new HttpError(400, `botRole is required (${BOT_ROLE_IDS.join(', ')}).`);
    }
    const usage = parseRunUsage(req.body?.usage);
    const agentCli: AgentCliKind =
      usage?.agentCli ?? (VALID_AGENTS.has(req.body?.agentCli) ? req.body.agentCli : 'codex');
    const exitCode = typeof req.body?.exitCode === 'number' ? req.body.exitCode : req.body?.outcome === 'failed' ? 1 : 0;
    const outcome = req.body?.outcome === 'failed' || exitCode !== 0 ? 'failed' : 'succeeded';
    const startedAt =
      typeof req.body?.startedAt === 'string' && !Number.isNaN(Date.parse(req.body.startedAt))
        ? req.body.startedAt
        : undefined;
    const workflowRunId = sanitizeString(req.body?.workflowRunId, 60) || undefined;
    const finishedAt = new Date().toISOString();
    const wallClockMs = startedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : NaN;
    const run = await store.recordAgentRun({
      projectId: project.id,
      taskId: null,
      taskKey: `bot:${botRole}`,
      botRole,
      phase: phaseForRole(botRole),
      agentCli,
      outcome,
      exitCode,
      ...(workflowRunId ? { workflowRunId } : {}),
      ...(startedAt ? { startedAt } : {}),
      finishedAt,
      ...usage,
      ...(usage?.durationMs === undefined && Number.isFinite(wallClockMs) && wallClockMs >= 0
        ? { durationMs: wallClockMs }
        : {}),
    });
    broadcast({ type: 'run:recorded', payload: run });
    res.status(201).json({ run });
  }));

  // =========================================================================
  // 3. MCP SERVER (/mcp, stateless Streamable HTTP, same Agent API Token as /api/v1)
  // =========================================================================
  app.post('/mcp', requireExternalAgentAuth, route(async (req, res) => {
    const authHeader = req.header('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (req.header('x-agent-token') || '').trim();
    const server = createCadenceMcpServer({
      apiOrigin: `http://127.0.0.1:${PORT}`,
      token,
      getMembers: () => store.getMembers(),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));

  // Stateless: no server-initiated stream (GET) and no session to end (DELETE).
  app.all('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST.' },
      id: null,
    });
  });

  // =========================================================================
  // LOCKERS (PO and BA journal and knowledge base) and PROJECT RELEASE
  // =========================================================================
  const lockerRoleOf = (v: unknown, required: boolean) => {
    if (v === undefined || v === null || v === '') {
      if (required) throw new HttpError(400, `role is required: ${LOCKER_ROLES.join(' or ')}.`);
      return undefined;
    }
    if (!LOCKER_ROLES.includes(v as never)) throw new HttpError(400, `Invalid role. Use ${LOCKER_ROLES.join(' or ')}.`);
    return v as (typeof LOCKER_ROLES)[number];
  };
  const lockerKindOf = (v: unknown, required: boolean) => {
    if (v === undefined || v === null || v === '') {
      if (required) throw new HttpError(400, `kind is required: ${LOCKER_KINDS.join(' or ')}.`);
      return undefined;
    }
    if (!LOCKER_KINDS.includes(v as never)) throw new HttpError(400, `Invalid kind. Use ${LOCKER_KINDS.join(' or ')}.`);
    return v as (typeof LOCKER_KINDS)[number];
  };
  const limitOf = (v: unknown, fallback: number, max: number) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
  };
  const BUNDLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.tar\.gz$/;

  async function lockerProject(req: Request, { writable = false } = {}): Promise<Project> {
    const project = (await resolveProject(req))!;
    if (writable && project.archivedAt) {
      throw new HttpError(409, `Project ${project.key} is released and archived; its lockers are read-only.`);
    }
    return project;
  }

  app.get('/api/v1/lockers', requireExternalAgentAuth, route(async (req, res) => {
    const project = await lockerProject(req);
    const entries = await lockers.list({
      projectId: project.id,
      role: lockerRoleOf(req.query.role, false),
      kind: lockerKindOf(req.query.kind, false),
      limit: limitOf(req.query.limit, 20, 200),
      archived: req.query.archived === 'true',
    });
    res.json({ project: project.key, entries });
  }));

  app.get('/api/v1/lockers/search', requireExternalAgentAuth, route(async (req, res) => {
    const project = await lockerProject(req);
    const query = sanitizeString(req.query.q ?? req.query.query, 1000);
    if (!query) throw new HttpError(400, 'q (what to look for) is required.');
    const result = await lockers.search({
      projectId: project.id,
      query,
      role: lockerRoleOf(req.query.role, false),
      kind: lockerKindOf(req.query.kind, false),
      limit: limitOf(req.query.limit, 8, 50),
    });
    res.json({ project: project.key, ...result });
  }));

  app.post('/api/v1/lockers', requireExternalAgentAuth, route(async (req, res) => {
    const project = await lockerProject(req, { writable: true });
    const title = sanitizeString(req.body?.title, 180);
    if (!title) throw new HttpError(400, 'title is required (max 180 chars).');
    const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, MAX_LOCKER_BODY) : '';
    if (!body) throw new HttpError(400, `body is required (Markdown, max ${MAX_LOCKER_BODY} chars).`);
    const taskKey = sanitizeString(req.body?.taskKey, 64);
    const { entry, updated } = await lockers.write({
      projectId: project.id,
      role: lockerRoleOf(req.body?.role, true)!,
      kind: lockerKindOf(req.body?.kind, true)!,
      title,
      body,
      tags: sanitizeLabels(req.body?.tags),
      ...(taskKey ? { taskKey } : {}),
    });
    res.status(updated ? 200 : 201).json({ entry, updated, embedded: lockers.semantic });
  }));

  app.delete('/api/v1/lockers/:id', requireExternalAgentAuth, route(async (req, res) => {
    const project = await lockerProject(req, { writable: true });
    const entry = await lockers.remove(project.id, sanitizeString(req.params.id, 64));
    if (!entry) throw new HttpError(404, 'Locker entry not found (or archived).');
    res.json({ ok: true, deletedId: entry.id });
  }));

  async function releasingProject(ref: string): Promise<Project> {
    const project = await store.findProject(sanitizeString(ref, 64));
    if (!project) throw new HttpError(404, `Project '${ref}' not found.`);
    if (project.archivedAt) throw new HttpError(409, `Project ${project.key} is already archived (${project.releaseBundle ?? 'no bundle'}).`);
    if (!project.releaseRequestedAt) {
      throw new HttpError(409, `No release was requested for ${project.key}. A human starts it in the dashboard (project settings).`);
    }
    return project;
  }

  app.get('/api/v1/projects/:ref/release-pack', requireExternalAgentAuth, route(async (req, res) => {
    const project = await releasingProject(req.params.ref);
    const entries = await lockers.exportLive(project.id);
    res.json({ project, entries: entries.length, files: lockerFiles(project.key, entries) });
  }));

  app.post('/api/v1/projects/:ref/release-complete', requireExternalAgentAuth, route(async (req, res) => {
    const project = await releasingProject(req.params.ref);
    const bundle = sanitizeString(req.body?.bundle, 160);
    if (!BUNDLE_NAME.test(bundle)) throw new HttpError(400, 'bundle must be the bundle file name (<name>.tar.gz).');
    const sha256 = sanitizeString(req.body?.sha256, 64);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'sha256 of the bundle is required.');
    const commit = sanitizeString(req.body?.commit, 64);
    const archived = await lockers.archive(project.id, bundle);
    const updated = await store.setProjectRelease(project.id, { kind: 'archived', bundle });
    if (!updated) throw new HttpError(404, 'Project not found.');
    broadcast({ type: 'project:updated', payload: { project: updated } });
    await recordActivity({
      projectId: project.id,
      actorName: 'Agent worker',
      actorKind: 'agent',
      action: `Released and archived ${project.key}`,
      details: `${bundle} (sha256 ${sha256.slice(0, 12)}…${commit ? `, commit ${commit.slice(0, 12)}` : ''}): codebase and ${archived} locker entr${archived === 1 ? 'y' : 'ies'}`,
    });
    res.json({ project: updated, archivedEntries: archived });
  }));

  // A human starts the release: the worker packs the codebase and the lockers, then archives them.
  app.post('/api/workspace/projects/:id/release', requireWorkspaceAccess, route(async (req, res) => {
    const project = await store.findProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    if (project.archivedAt) throw new HttpError(409, `Project ${project.key} is already archived.`);
    const updated = (await store.setProjectRelease(project.id, { kind: 'requested' }))!;
    broadcast({ type: 'project:updated', payload: { project: updated } });
    const dispatched = roleBots.canWake(project.key);
    if (dispatched) roleBots.wake(project.id, 'release');
    await recordActivity({
      projectId: project.id,
      actorName: WORKSPACE_USER.name,
      actorKind: WORKSPACE_USER.kind,
      action: `Requested release of ${project.key}`,
      details: dispatched ? 'The agent worker packs the codebase and the bot lockers' : 'Run cadence-pack on the agent worker',
    });
    res.status(202).json({
      project: updated,
      dispatched,
      ...(dispatched ? {} : { hint: `Role bots are not set up for ${project.key}. On the worker run: CADENCE_PROJECT=${project.key} cadence-pack` }),
    });
  }));

  // Back to work after a release (or a cancelled one). Archived locker entries stay in their bundle.
  app.post('/api/workspace/projects/:id/reopen', requireWorkspaceAccess, route(async (req, res) => {
    const project = await store.findProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    const updated = (await store.setProjectRelease(project.id, { kind: 'reopened' }))!;
    broadcast({ type: 'project:updated', payload: { project: updated } });
    await recordActivity({
      projectId: project.id,
      actorName: WORKSPACE_USER.name,
      actorKind: WORKSPACE_USER.kind,
      action: `Reopened ${project.key}`,
      details: project.archivedAt ? `Was archived in ${project.releaseBundle ?? 'a bundle'}` : 'Release request cancelled',
    });
    res.json({ project: updated });
  }));

  app.get('/api/workspace/projects/:id/lockers', requireWorkspaceAccess, route(async (req, res) => {
    const project = await store.findProject(req.params.id);
    if (!project) throw new HttpError(404, 'Project not found.');
    const query = sanitizeString(req.query.q, 1000);
    const role = lockerRoleOf(req.query.role, false);
    const kind = lockerKindOf(req.query.kind, false);
    if (query) {
      res.json(await lockers.search({ projectId: project.id, query, role, kind, limit: 30 }));
      return;
    }
    res.json({ entries: await lockers.list({ projectId: project.id, role, kind, limit: 100, archived: req.query.archived === 'true' }) });
  }));

  // ---- API error handler: HttpError/StoreError keep their status; anything else is a 500 ----
  app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError || err instanceof StoreError || err instanceof LockerError) {
      if (err.status >= 500) console.error(err);
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error('Unhandled API error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  // ---- Vite Middleware (dev) or Static Dist (prod) ----
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Cadence server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal error starting Cadence server:', err);
  process.exit(1);
});
