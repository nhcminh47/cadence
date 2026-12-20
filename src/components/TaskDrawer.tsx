import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, Play, Trash2, X } from 'lucide-react';
import { workspaceApi } from '../lib/api.ts';
import { buildCliCommand } from '../shared/agentCommands.ts';
import {
  AGENT_CLI_LABELS,
  AGENT_CLIS,
  formatCost,
  formatDuration,
  formatTokens,
  totalsOf,
} from '../shared/usage.ts';
import type {
  AgentCliKind,
  AgentRun,
  PipelineState,
  Sprint,
  Task,
  TaskPriority,
  TaskReview,
  TaskStatus,
  TaskType,
  TeamMember,
} from '../shared/types.ts';
import { DEFAULT_TASK_STATUS, EPIC_STATE_LABELS, TASK_STATUSES } from '../shared/workflow.ts';
import { LabelPicker } from './LabelPicker.tsx';
import { ReviewPanel, type FindingAction } from './ReviewPanel.tsx';

interface TaskDrawerProps {
  task: Task | null;
  sprints: Sprint[];
  members: TeamMember[];
  /** Telemetry of this task's agent runs, newest first. */
  runs?: AgentRun[];
  /** This task's audit and QC reviews, newest first. */
  reviews?: TaskReview[];
  /** The project's tasks, for "found in" and spun-off links. */
  tasks?: Task[];
  onUpdateFinding: (findingId: string, action: FindingAction) => Promise<void>;
  onOpenTask: (taskId: string) => void;
  onClose: () => void;
  onSave: (
    taskId: string,
    patch: Partial<{
      title: string;
      description: string;
      status: TaskStatus;
      priority: TaskPriority;
      type: TaskType;
      storyPoints: number;
      sprintId: string | null;
      assigneeId: string | null;
      repoBranch: string;
      prUrl: string;
      labels: string[];
      pipelineState: PipelineState;
      parentId: string | null;
    }>
  ) => Promise<void>;
  onDelete: (taskId: string) => Promise<void>;
}

export function TaskDrawer({
  task,
  sprints,
  members,
  runs = [],
  reviews = [],
  tasks = [],
  onUpdateFinding,
  onOpenTask,
  onClose,
  onSave,
  onDelete,
}: TaskDrawerProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<TaskStatus>(DEFAULT_TASK_STATUS);
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [type, setType] = useState<TaskType>('task');
  const [storyPoints, setStoryPoints] = useState(3);
  const [sprintId, setSprintId] = useState<string>('');
  const [assigneeId, setAssigneeId] = useState<string>('');
  const [repoBranch, setRepoBranch] = useState('');
  const [prUrl, setPrUrl] = useState('');
  const [labels, setLabels] = useState<string[]>([]);
  const [pipelineState, setPipelineState] = useState<PipelineState>('idle');
  const [parentId, setParentId] = useState<string>('');

  const [selectedCli, setSelectedCli] = useState<AgentCliKind>('agy');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<'details' | 'review'>('details');

  // A different ticket opens on its details; live updates of the same one keep the tab.
  useEffect(() => setTab('details'), [task?.id]);

  useEffect(() => {
    if (!task) return;
    setTitle(task.title);
    setDescription(task.description);
    setStatus(task.status);
    setPriority(task.priority);
    setType(task.type);
    setStoryPoints(task.storyPoints);
    setSprintId(task.sprintId ?? '');
    setAssigneeId(task.assigneeId ?? '');
    setRepoBranch(task.repoBranch);
    setPrUrl(task.prUrl);
    setLabels(task.labels);
    setPipelineState(task.pipelineState);
    setParentId(task.parentId ?? '');
    setConfirmDelete(false);

    const assigned = members.find((m) => m.id === task.assigneeId);
    setSelectedCli(assigned?.cliKind ?? 'agy');
  }, [task, members]);

  if (!task) return null;

  const epics = tasks.filter((t) => t.type === 'epic' && (t.epicState !== 'rejected' || t.id === parentId));
  const parentEpic = task.parentId ? tasks.find((t) => t.id === task.parentId) : undefined;
  const openFindings = reviews.reduce((n, r) => n + r.findings.filter((f) => f.state === 'open').length, 0);
  const tabClass = (active: boolean) =>
    `-mb-px inline-flex items-center gap-1.5 border-b-2 px-1 pb-2 pt-2.5 text-xs font-medium transition-colors ${
      active
        ? 'border-blue-600 text-slate-900 dark:border-blue-400 dark:text-slate-100'
        : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
    }`;

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://cadence.local';
  const generatedCmd = buildCliCommand(selectedCli, { ...task, title, description, repoBranch }, origin);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!task || !title.trim()) return;
    setSaving(true);
    try {
      await onSave(task.id, {
        title: title.trim(),
        description: description.trim(),
        status,
        priority,
        type,
        storyPoints,
        sprintId: sprintId || null,
        assigneeId: assigneeId || null,
        repoBranch: repoBranch.trim(),
        prUrl: prUrl.trim(),
        labels,
        pipelineState,
        parentId: parentId || null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  }

  async function handleQuickQueue() {
    if (!task) return;
    const agentMember = members.find((m) => m.cliKind === selectedCli);
    setSaving(true);
    try {
      await onSave(task.id, {
        assigneeId: agentMember?.id ?? (assigneeId || null),
        pipelineState: 'queued',
      });
      setPipelineState('queued');
      if (agentMember) setAssigneeId(agentMember.id);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/40 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Issue ${task.key}`}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-xl flex-col border-l border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
      >
        {/* Drawer Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {task.key}
            </span>
            <span aria-hidden="true">·</span>
            <span className="capitalize">{type}</span>
            {parentEpic && (
              <>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => onOpenTask(parentEpic.id)}
                  title={parentEpic.title}
                  className="max-w-[12rem] truncate font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Epic {parentEpic.key}
                </button>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              Updated {new Date(task.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close issue drawer"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div role="tablist" aria-label="Issue sections" className="flex gap-5 border-b border-slate-200 px-6 dark:border-slate-800">
          <button type="button" role="tab" aria-selected={tab === 'details'} className={tabClass(tab === 'details')} onClick={() => setTab('details')}>
            Details
          </button>
          <button type="button" role="tab" aria-selected={tab === 'review'} className={tabClass(tab === 'review')} onClick={() => setTab('review')}>
            Review
            {reviews.length > 0 && (
              <span
                className={`rounded-full px-1.5 font-mono text-[10px] tabular-nums ${
                  openFindings > 0
                    ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
                title={openFindings > 0 ? `${openFindings} open finding${openFindings === 1 ? '' : 's'}` : `${reviews.length} review${reviews.length === 1 ? '' : 's'}`}
              >
                {openFindings > 0 ? openFindings : reviews.length}
              </span>
            )}
          </button>
        </div>

        {tab === 'review' && (
          <div className="flex-1 overflow-y-auto px-6 py-5">
            <ReviewPanel task={task} reviews={reviews} tasks={tasks} onUpdateFinding={onUpdateFinding} onOpenTask={onOpenTask} />
          </div>
        )}

        {/* Form Body */}
        <form onSubmit={handleSubmit} hidden={tab !== 'details'} className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Summary
            </label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Description &amp; Acceptance Criteria
            </label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
            />
          </div>

          <div>
            {task.labels.some((label) => label === 'over-budget' || label === 'rework-cap') && (
              <CostAllowanceReset key={task.id} task={task} />
            )}
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">Labels</span>
            <div className="mt-1.5">
              <LabelPicker value={labels} onChange={setLabels} />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Epic</label>
            <select
              value={parentId}
              onChange={(e) => setParentId(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="">No epic</option>
              {epics.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.key} · {e.title} ({EPIC_STATE_LABELS[e.epicState ?? 'idea']})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {TASK_STATUSES.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                Next: {TASK_STATUSES.find((s) => s.id === status)?.handledBy}
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Priority
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Story Points
              </label>
              <select
                value={storyPoints}
                onChange={(e) => setStoryPoints(Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {[1, 2, 3, 5, 8, 13, 21].map((pts) => (
                  <option key={pts} value={pts}>
                    {pts} pts
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Assignee / CLI Agent
              </label>
              <select
                value={assigneeId}
                onChange={(e) => {
                  const id = e.target.value;
                  setAssigneeId(id);
                  const m = members.find((mem) => mem.id === id);
                  if (m?.cliKind) setSelectedCli(m.cliKind);
                }}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Sprint
              </label>
              <select
                value={sprintId}
                onChange={(e) => setSprintId(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="">Backlog</option>
                {sprints
                  .filter((s) => s.status !== 'completed' || s.id === sprintId)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.status})
                    </option>
                  ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Pipeline State
              </label>
              <select
                value={pipelineState}
                onChange={(e) => setPipelineState(e.target.value as PipelineState)}
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="idle">Idle</option>
                <option value="queued">Queued for n8n</option>
                <option value="running">Running</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Git Branch
              </label>
              <input
                type="text"
                value={repoBranch}
                onChange={(e) => setRepoBranch(e.target.value)}
                placeholder="feat/cad-115-..."
                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Pull Request URL
              </label>
              <div className="mt-1 flex items-center gap-1.5">
                <input
                  type="url"
                  value={prUrl}
                  onChange={(e) => setPrUrl(e.target.value)}
                  placeholder="https://github.com/..."
                  className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                {prUrl && (prUrl.startsWith('https://') || prUrl.startsWith('http://')) && (
                  <a
                    href={prUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="Open Pull Request"
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:text-slate-100"
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            </div>
          </div>

          {/* Agent CLI Dispatch Block */}
          <div className="border-t border-slate-200 pt-5 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Agent CLI &amp; n8n Dispatch Command
              </h3>
              <div className="flex items-center gap-2">
                <select
                  value={selectedCli}
                  onChange={(e) => setSelectedCli(e.target.value as AgentCliKind)}
                  aria-label="Choose CLI agent binary"
                  className="rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                >
                  {AGENT_CLIS.map((cli) => (
                    <option key={cli} value={cli}>
                      {AGENT_CLI_LABELS[cli]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleQuickQueue}
                  disabled={saving}
                  className="inline-flex whitespace-nowrap items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  Queue for n8n
                </button>
              </div>
            </div>

            <div className="relative mt-2.5">
              <pre className="overflow-x-auto rounded-md border border-slate-200 bg-slate-950 p-3 pr-10 font-mono text-[11px] leading-relaxed text-slate-200 dark:border-slate-800">
                <code>{generatedCmd}</code>
              </pre>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(generatedCmd);
                  setCopiedCmd(true);
                  window.setTimeout(() => setCopiedCmd(false), 1800);
                }}
                title="Copy CLI command"
                className="absolute right-2 top-2 inline-flex h-7 w-7 items-center justify-center rounded bg-slate-800 text-slate-200 hover:bg-slate-700"
              >
                {copiedCmd ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>

            {task.lastAgentRun && (
              <div className="mt-3 text-xs text-slate-600 dark:text-slate-400">
                <span className="font-medium text-slate-900 dark:text-slate-200">
                  Last run ({task.lastAgentRun.agentCli}):
                </span>{' '}
                {task.lastAgentRun.summary || 'Dispatched'}{' '}
                {task.lastAgentRun.workflowRunId && (
                  <span className="font-mono text-[11px] text-slate-400">
                    · {task.lastAgentRun.workflowRunId}
                  </span>
                )}
              </div>
            )}

            {runs.length > 0 && <TaskUsage runs={runs} />}
          </div>

          {/* Drawer Footer */}
          <div className="flex items-center justify-between border-t border-slate-200 pt-4 dark:border-slate-800">
            <div>
              {confirmDelete ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-red-600 dark:text-red-400">Delete {task.key}?</span>
                  <button
                    type="button"
                    onClick={async () => {
                      await onDelete(task.id);
                      onClose();
                    }}
                    className="rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700"
                  >
                    Confirm
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Delete
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}


/** Usage telemetry of one task: totals across its runs, then the latest runs. */
function TaskUsage({ runs }: { runs: AgentRun[] }) {
  const totals = totalsOf(runs);
  const stats: { label: string; value: string }[] = [
    { label: 'Runs', value: totals.failed > 0 ? `${totals.runs} (${totals.failed} failed)` : String(totals.runs) },
    { label: 'Tokens', value: totals.tokenReportedRuns > 0 ? formatTokens(totals.totalTokens) : '—' },
    { label: 'Agent time', value: totals.timedRuns > 0 ? formatDuration(totals.durationMs) : '—' },
    { label: 'Cost', value: totals.costReportedRuns > 0 ? formatCost(totals.costUsd) : '—' },
  ];
  return (
    <div className="mt-4 border-t border-slate-200 pt-3 dark:border-slate-800">
      <div className="mb-2 text-xs font-medium text-slate-900 dark:text-slate-200">Agent usage</div>
      <dl className="grid grid-cols-4 gap-2">
        {stats.map((s) => (
          <div key={s.label}>
            <dt className="text-[11px] text-slate-500 dark:text-slate-400">{s.label}</dt>
            <dd className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">{s.value}</dd>
          </div>
        ))}
      </dl>
      <ul className="mt-2 space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
        {runs.slice(0, 5).map((run) => (
          <li key={run.id} className="flex justify-between gap-3 font-mono tabular-nums">
            <span className="truncate">
              {new Date(run.finishedAt).toLocaleString()} · {AGENT_CLI_LABELS[run.agentCli]} ·{' '}
              {run.outcome === 'succeeded' ? 'succeeded' : `failed (exit ${run.exitCode ?? '?'})`}
            </span>
            <span className="shrink-0">
              {run.totalTokens !== undefined ? `${formatTokens(run.totalTokens)} tokens` : '—'}
              {run.durationMs !== undefined ? ` · ${formatDuration(run.durationMs)}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CostAllowanceReset({ task }: { task: Task }) {
  const [state, setState] = useState('');
  const [busy, setBusy] = useState(false);
  async function reset() {
    if (!window.confirm('Grant this task a new cost allowance? Existing usage stays in the audit history.')) return;
    setBusy(true);
    try {
      await workspaceApi.resetTaskAllowance(task.id);
      setState('Allowance reset. Queue again when ready.');
    } catch (error) {
      setState(error instanceof Error ? error.message : 'Could not reset the allowance.');
    } finally {
      setBusy(false);
    }
  }
  return <div className="mb-2 rounded-md border border-amber-500/40 p-2 text-xs">
    <p>This task has a cost or rework limit label. It blocks new runs while cost protection is enabled.</p>
    <button type="button" disabled={busy} className="mt-1 underline disabled:opacity-60" onClick={() => void reset()}>
      {busy ? 'Resetting…' : 'Reset allowance'}
    </button>
    {state && <p role="status">{state}</p>}
  </div>;
}
