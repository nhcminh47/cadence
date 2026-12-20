import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Download, XCircle } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import type { NameType, ValueType } from 'recharts/types/component/DefaultTooltipContent';
import { workspaceApi } from '../lib/api.ts';
import { formatWhen } from './AgentAccountsView.tsx';
import type { AgentCapacity, AgentCliKind, AgentRun, BotRole, RunPhase, Task } from '../shared/types.ts';
import { BOT_ROLE_LABELS, RUN_PHASES, RUN_PHASE_LABELS, isRunPhase } from '../shared/workflow.ts';
import {
  AGENT_CLIS,
  AGENT_CLI_COLORS,
  AGENT_CLI_LABELS,
  addRun,
  emptyTotals,
  formatCost,
  formatDuration,
  formatTokens,
  formatTokensExact,
  localDay,
  totalsOf,
  type UsageTotals,
} from '../shared/usage.ts';

interface AgentUsageViewProps {
  /** Runs of the selected project, newest first. */
  runs: AgentRun[];
  tasks: Task[];
  darkMode: boolean;
  onSelectTask: (taskId: string) => void;
}

const SCOPES = [
  { id: 'all', label: 'All' },
  { id: 'task', label: 'Dev tasks' },
  { id: 'bot', label: 'Role bots' },
] as const;
type RunScope = (typeof SCOPES)[number]['id'];

const RANGES = [
  { id: 7, label: '7 days' },
  { id: 30, label: '30 days' },
  { id: 90, label: '90 days' },
] as const;
type RangeDays = (typeof RANGES)[number]['id'];

/** Runs recorded before phases were tracked have none. */
type PhaseKey = RunPhase | 'unknown';
const PHASE_KEYS: readonly PhaseKey[] = [...RUN_PHASES.map((p) => p.id), 'unknown'];
const phaseLabel = (key: PhaseKey) => (key === 'unknown' ? 'Not tracked' : RUN_PHASE_LABELS[key]);
const PHASE_DESCRIPTIONS: Record<PhaseKey, string> = {
  ...(Object.fromEntries(RUN_PHASES.map((p) => [p.id, p.description])) as Record<RunPhase, string>),
  unknown: 'Dev runs recorded before phases were tracked.',
};

// Status colors are reserved for outcomes and always ship with an icon and a text label.
const STATUS_GOOD = '#0aac23';
const STATUS_CRITICAL = '#dc3c3d';

type DayRow = { day: string; label: string; runs: number } & Record<AgentCliKind, number>;

function OutcomeBadge({ outcome }: { outcome: AgentRun['outcome'] }) {
  const ok = outcome === 'succeeded';
  const Icon = ok ? CheckCircle2 : XCircle;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300">
      <Icon className="h-3.5 w-3.5" style={{ color: ok ? STATUS_GOOD : STATUS_CRITICAL }} aria-hidden="true" />
      {ok ? 'Succeeded' : 'Failed'}
    </span>
  );
}

function CliSwatch({ cli, darkMode }: { cli: AgentCliKind; darkMode: boolean }) {
  return (
    <span
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-xs"
      style={{ backgroundColor: AGENT_CLI_COLORS[cli][darkMode ? 'dark' : 'light'] }}
      aria-hidden="true"
    />
  );
}

/** Tokens when reported, otherwise an explicit dash: unknown is never shown as 0. */
const tokensCell = (t: UsageTotals) => (t.tokenReportedRuns > 0 ? formatTokens(t.totalTokens) : '—');
const costCell = (t: UsageTotals) => (t.costReportedRuns > 0 ? formatCost(t.costUsd) : '—');

function CapacityPanel() {
  const [data, setData] = useState<AgentCapacity | null>(null);
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      const snapshot = await workspaceApi.getCapacity().catch(() => null);
      if (!disposed) setData(snapshot);
    };
    void load();
    const timer = setInterval(load, 15000);
    return () => { disposed = true; clearInterval(timer); };
  }, []);

  return (
    <section aria-label="Worker capacity" className="space-y-3">
      <h2 className="font-semibold text-slate-900 dark:text-slate-100">Quota remaining · All projects</h2>
      <div className="grid gap-4 md:grid-cols-2">
        {AGENT_CLIS.filter((cli) => cli === 'codex' || cli === 'agy' || data?.[cli]).map(cli => {
          const q = data?.[cli];
          const fresh = q && Date.now() - q.checkedAt < 180000;
          const blocked = q && q.blockedUntil > Date.now();
          return (
            <div key={cli} className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm dark:border-slate-800 dark:bg-slate-900">
              <div className="flex justify-between gap-2">
                <strong className="text-slate-900 dark:text-slate-100">{AGENT_CLI_LABELS[cli]}</strong>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {blocked ? 'Retry after ' + formatWhen(q.blockedUntil) :
                    fresh ? q.active + ' running · ' + new Date(q.checkedAt).toLocaleTimeString() : 'Quota unavailable'}
                </span>
              </div>
              {(['short', 'week'] as const).map(key => {
                const value = fresh ? q[key].remaining : null;
                const reset = fresh ? q[key].reset : null;
                return (
                  <div key={key}>
                    <div className="mb-1 flex items-baseline gap-2 text-xs text-slate-600 dark:text-slate-300">
                      <span>{key === 'short' ? '5 hours' : 'Weekly'}</span>
                      {reset && <span className="text-slate-500 dark:text-slate-400">Resets {new Date(reset).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>}
                      <strong className="ml-auto tabular-nums">{value === null ? '—' : value + '%'}</strong>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      {value !== null && <div className="h-full rounded-full" style={{ width: value + '%', background: value <= 10 ? STATUS_CRITICAL : AGENT_CLI_COLORS[cli].light }} />}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function AgentUsageView({ runs, tasks, darkMode, onSelectTask }: AgentUsageViewProps) {
  const [rangeDays, setRangeDays] = useState<RangeDays>(30);
  const [scope, setScope] = useState<RunScope>('all');
  const [phase, setPhase] = useState<PhaseKey | 'all'>('all');
  const mode = darkMode ? 'dark' : 'light';
  const surface = darkMode ? '#0f172a' : '#ffffff';
  const gridStroke = darkMode ? '#1e293b' : '#e2e8f0';
  const tickFill = darkMode ? '#94a3b8' : '#64748b';

  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const inRange = useMemo(() => {
    const since = Date.now() - rangeDays * 86_400_000;
    return runs.filter((r) => Date.parse(r.finishedAt) >= since);
  }, [runs, rangeDays]);

  const filteredRuns = useMemo(() => {
    let list = inRange;
    if (scope === 'task') list = list.filter((r) => !r.botRole);
    if (scope === 'bot') list = list.filter((r) => Boolean(r.botRole));
    if (phase !== 'all') list = list.filter((r) => (r.phase ?? 'unknown') === phase);
    return list;
  }, [inRange, scope, phase]);

  const totals = useMemo(() => totalsOf(filteredRuns), [filteredRuns]);

  const byCli = useMemo(() => {
    const map = new Map<AgentCliKind, UsageTotals>(AGENT_CLIS.map((c) => [c, emptyTotals()]));
    for (const run of filteredRuns) addRun(map.get(run.agentCli)!, run);
    return map;
  }, [filteredRuns]);

  // One row per calendar day of the range, zero-filled so the time axis stays continuous.
  const dayRows = useMemo<DayRow[]>(() => {
    const rows = new Map<string, DayRow>();
    const fmt = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
    for (let i = rangeDays - 1; i >= 0; i -= 1) {
      const date = new Date(Date.now() - i * 86_400_000);
      const day = localDay(date.toISOString());
      rows.set(day, { day, label: fmt.format(date), runs: 0, ...(Object.fromEntries(AGENT_CLIS.map((c) => [c, 0])) as Record<AgentCliKind, number>) });
    }
    for (const run of filteredRuns) {
      const row = rows.get(localDay(run.finishedAt));
      if (!row) continue;
      row.runs += 1;
      row[run.agentCli] += run.totalTokens ?? 0;
    }
    return [...rows.values()];
  }, [filteredRuns, rangeDays]);

  const byPhase = useMemo(() => {
    const map = new Map<PhaseKey, UsageTotals>(PHASE_KEYS.map((k) => [k, emptyTotals()]));
    for (const run of filteredRuns) addRun(map.get(run.phase ?? 'unknown')!, run);
    return PHASE_KEYS.map((key) => ({ key, totals: map.get(key)! })).filter((e) => e.totals.runs > 0);
  }, [filteredRuns]);

  const reworkShare = useMemo(() => {
    const rework = byPhase.find((e) => e.key === 'rework')?.totals;
    const devTokens = byPhase
      .filter((e) => e.key === 'implement' || e.key === 'rework')
      .reduce((sum, e) => sum + e.totals.totalTokens, 0);
    return rework && devTokens > 0 ? Math.round((rework.totalTokens / devTokens) * 100) : null;
  }, [byPhase]);

  const byBot = useMemo(() => {
    const map = new Map<BotRole, { role: BotRole; totals: UsageTotals; last: AgentRun }>();
    for (const run of filteredRuns) {
      if (!run.botRole) continue;
      let entry = map.get(run.botRole);
      // filteredRuns is newest first, so the first run seen is the bot's latest.
      if (!entry) {
        entry = { role: run.botRole, totals: emptyTotals(), last: run };
        map.set(run.botRole, entry);
      }
      addRun(entry.totals, run);
    }
    return [...map.values()].sort((a, b) => b.totals.totalTokens - a.totals.totalTokens || b.totals.runs - a.totals.runs);
  }, [filteredRuns]);

  const byTask = useMemo(() => {
    const map = new Map<string, { key: string; taskId: string | null; totals: UsageTotals; last: AgentRun }>();
    for (const run of filteredRuns) {
      if (run.botRole) continue;
      const id = run.taskId ?? run.taskKey;
      let entry = map.get(id);
      // filteredRuns is newest first, so the first run seen is the task's latest.
      if (!entry) {
        entry = { key: run.taskKey, taskId: run.taskId, totals: emptyTotals(), last: run };
        map.set(id, entry);
      }
      addRun(entry.totals, run);
    }
    return [...map.values()].sort((a, b) => b.totals.totalTokens - a.totals.totalTokens || b.totals.runs - a.totals.runs);
  }, [filteredRuns]);

  const successRate = totals.runs > 0 ? Math.round((totals.succeeded / totals.runs) * 100) : 0;

  function handleExportCsv() {
    const header = [
      'Finished at',
      'Source',
      'Bot role',
      'Phase',
      'Attempt',
      'Task',
      'Agent CLI',
      'Outcome',
      'Exit code',
      'Duration (ms)',
      'Input tokens',
      'Cached input tokens',
      'Output tokens',
      'Reasoning tokens',
      'Total tokens',
      'Cost (USD)',
      'Turns',
      'Model',
      'Branch',
      'Workflow run',
    ];
    const cell = (v: unknown) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = filteredRuns.map((r) =>
      [
        r.finishedAt,
        r.botRole ? 'bot' : 'task',
        r.botRole ?? '',
        r.phase ?? '',
        r.attempt,
        r.taskKey,
        r.agentCli,
        r.outcome,
        r.exitCode,
        r.durationMs,
        r.inputTokens,
        r.cachedInputTokens,
        r.outputTokens,
        r.reasoningTokens,
        r.totalTokens,
        r.costUsd,
        r.numTurns,
        r.model,
        r.branch,
        r.workflowRunId,
      ].map(cell)
    );
    const csv = [header, ...rows].map((row) => row.join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `cadence-agent-runs-${scope}${phase === 'all' ? '' : `-${phase}`}-${rangeDays}d.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function DayTooltip({ active, payload }: TooltipContentProps<ValueType, NameType>) {
    if (!active || !payload?.length) return null;
    const row = payload[0].payload as DayRow;
    const total = AGENT_CLIS.reduce((sum, c) => sum + row[c], 0);
    return (
      <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="mb-1.5 font-medium text-slate-900 dark:text-slate-100">{row.label}</div>
        {[...AGENT_CLIS].reverse().map((cli) => (
          <div key={cli} className="flex items-center justify-between gap-6 py-0.5 text-slate-600 dark:text-slate-300">
            <span className="inline-flex items-center gap-1.5">
              <CliSwatch cli={cli} darkMode={darkMode} />
              {AGENT_CLI_LABELS[cli]}
            </span>
            <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">{formatTokensExact(row[cli])}</span>
          </div>
        ))}
        <div className="mt-1.5 flex justify-between gap-6 border-t border-slate-200 pt-1.5 text-slate-600 dark:border-slate-700 dark:text-slate-300">
          <span>
            {row.runs} run{row.runs === 1 ? '' : 's'}
          </span>
          <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">{formatTokensExact(total)} tokens</span>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Agent Usage</h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Tokens, run time and outcome of every Dev task run and role bot run reported by cadence-run.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div
            role="radiogroup"
            aria-label="Run source"
            className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900"
          >
            {SCOPES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={scope === item.id}
                onClick={() => setScope(item.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  scope === item.id
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
            Phase
            <select
              value={phase}
              onChange={(e) => setPhase(isRunPhase(e.target.value) || e.target.value === 'unknown' ? (e.target.value as PhaseKey) : 'all')}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="all">All phases</option>
              {PHASE_KEYS.map((key) => (
                <option key={key} value={key}>
                  {phaseLabel(key)}
                </option>
              ))}
            </select>
          </label>
          <div
            role="radiogroup"
            aria-label="Time range"
            className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900"
          >
            {RANGES.map((range) => (
              <button
                key={range.id}
                type="button"
                role="radio"
                aria-checked={rangeDays === range.id}
                onClick={() => setRangeDays(range.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  rangeDays === range.id
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {range.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredRuns.length === 0}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Download CSV
          </button>
        </div>
      </div>

      <CapacityPanel />

      {/* KPI strip */}
      <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Agent runs</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {totals.runs}
          </div>
          <div className="mt-1 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
            {totals.runs > 0 ? `${successRate}% succeeded · ${totals.failed} failed` : 'No runs in this range'}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Tokens used</div>
          <div
            className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100"
            title={`${formatTokensExact(totals.totalTokens)} tokens`}
          >
            {tokensCell(totals)}
          </div>
          <div
            className="mt-1 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400"
            title={`${formatTokensExact(totals.cachedInputTokens)} of the input tokens came from the prompt cache`}
          >
            {formatTokens(totals.inputTokens)} in · {formatTokens(totals.outputTokens)} out
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Reported cost</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {costCell(totals)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {totals.costReportedRuns} of {totals.runs} runs report cost (Claude Code only)
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Average run time</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {totals.timedRuns > 0 ? formatDuration(totals.durationMs / totals.timedRuns) : '—'}
          </div>
          <div className="mt-1 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
            {formatDuration(totals.durationMs)} of agent time in total
          </div>
        </div>
      </div>

      {/* Tokens per day, stacked by CLI */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Tokens per day by agent CLI</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Input and output tokens of the runs that finished each day
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs text-slate-600 dark:text-slate-400">
            {AGENT_CLIS.map((cli) => (
              <span key={cli} className="inline-flex items-center gap-1.5">
                <CliSwatch cli={cli} darkMode={darkMode} />
                {AGENT_CLI_LABELS[cli]}
              </span>
            ))}
          </div>
        </div>
        <div className="h-64 w-full">
          {totals.tokenReportedRuns === 0 ? (
            <div className="flex h-full items-center justify-center rounded-md border border-dashed border-slate-200 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
              No token usage reported in this range yet. Usage arrives when n8n reports a finished run.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={dayRows} barCategoryGap={rangeDays > 30 ? 1 : '20%'}>
                <CartesianGrid stroke={gridStroke} vertical={false} />
                <XAxis
                  dataKey="label"
                  tick={{ fill: tickFill, fontSize: 12 }}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  interval="preserveStartEnd"
                  minTickGap={24}
                />
                <YAxis
                  tick={{ fill: tickFill, fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  width={48}
                  tickFormatter={(v: number) => formatTokens(v)}
                />
                <Tooltip content={DayTooltip} cursor={{ fill: darkMode ? '#1e293b' : '#f1f5f9' }} />
                {AGENT_CLIS.map((cli, i) => (
                  <Bar
                    key={cli}
                    dataKey={cli}
                    name={AGENT_CLI_LABELS[cli]}
                    stackId="tokens"
                    fill={AGENT_CLI_COLORS[cli][mode]}
                    // 2px surface-colored gap between stacked segments.
                    stroke={surface}
                    strokeWidth={2}
                    radius={i === AGENT_CLIS.length - 1 ? [4, 4, 0, 0] : 0}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </section>

      {/* Per-CLI comparison (also the table view of the chart) */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Usage by agent CLI</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Runs, outcome and consumption per CLI in the selected range
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                <th className="px-5 py-3">Agent CLI</th>
                <th className="px-5 py-3 text-right">Runs</th>
                <th className="px-5 py-3 text-right">Succeeded</th>
                <th className="px-5 py-3 text-right">Avg run time</th>
                <th className="px-5 py-3 text-right">Input tokens</th>
                <th className="px-5 py-3 text-right">Output tokens</th>
                <th className="px-5 py-3 text-right">Tokens / run</th>
                <th className="px-5 py-3 text-right">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono text-xs tabular-nums text-slate-700 dark:divide-slate-800/80 dark:text-slate-300">
              {AGENT_CLIS.map((cli) => {
                const t = byCli.get(cli)!;
                return (
                  <tr key={cli}>
                    <td className="px-5 py-3 font-sans text-sm font-medium text-slate-900 dark:text-slate-100">
                      <span className="inline-flex items-center gap-2">
                        <CliSwatch cli={cli} darkMode={darkMode} />
                        {AGENT_CLI_LABELS[cli]}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-right">{t.runs}</td>
                    <td className="px-5 py-3 text-right">
                      {t.runs > 0 ? `${Math.round((t.succeeded / t.runs) * 100)}%` : '—'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {t.timedRuns > 0 ? formatDuration(t.durationMs / t.timedRuns) : '—'}
                    </td>
                    <td className="px-5 py-3 text-right">{t.tokenReportedRuns > 0 ? formatTokens(t.inputTokens) : '—'}</td>
                    <td className="px-5 py-3 text-right">{t.tokenReportedRuns > 0 ? formatTokens(t.outputTokens) : '—'}</td>
                    <td className="px-5 py-3 text-right">
                      {t.tokenReportedRuns > 0 ? formatTokens(Math.round(t.totalTokens / t.tokenReportedRuns)) : '—'}
                    </td>
                    <td className="px-5 py-3 text-right">{costCell(t)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Per-phase usage */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Usage by phase</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Where the tokens go, from spec to merge
            {reworkShare !== null ? ` · rework is ${reworkShare}% of Dev tokens` : ''}
          </p>
        </div>
        {byPhase.length === 0 ? (
          <p className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">No agent runs in this range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                  <th className="px-5 py-3">Phase</th>
                  <th className="px-5 py-3 text-right">Runs</th>
                  <th className="px-5 py-3 text-right">Agent time</th>
                  <th className="px-5 py-3 text-right">Tokens</th>
                  <th className="px-5 py-3 text-right">Share of tokens</th>
                  <th className="px-5 py-3 text-right">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {byPhase.map(({ key, totals: t }) => {
                  const share = totals.totalTokens > 0 ? Math.round((t.totalTokens / totals.totalTokens) * 100) : null;
                  return (
                    <tr key={key}>
                      <td className="px-5 py-3">
                        <div className="text-sm font-medium text-slate-900 dark:text-slate-100">{phaseLabel(key)}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{PHASE_DESCRIPTIONS[key]}</div>
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {t.runs}
                        {t.failed > 0 ? ` (${t.failed} failed)` : ''}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {t.timedRuns > 0 ? formatDuration(t.durationMs) : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                        {tokensCell(t)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {t.tokenReportedRuns > 0 && share !== null ? `${share}%` : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {costCell(t)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Per-bot usage */}
      {scope !== 'task' && (
        <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Usage by role bot</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Scheduled and event-driven runs of PO, BA, SM, Bug Police, QC and Tech Lead
            </p>
          </div>
          {byBot.length === 0 ? (
            <p className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">No role bot runs in this range.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                    <th className="px-5 py-3">Bot</th>
                    <th className="px-5 py-3">Last run</th>
                    <th className="px-5 py-3 text-right">Runs</th>
                    <th className="px-5 py-3 text-right">Avg run time</th>
                    <th className="px-5 py-3 text-right">Agent time</th>
                    <th className="px-5 py-3 text-right">Tokens</th>
                    <th className="px-5 py-3 text-right">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {byBot.map((entry) => (
                    <tr key={entry.role}>
                      <td className="px-5 py-3">
                        <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          {BOT_ROLE_LABELS[entry.role]}
                        </div>
                        <div className="font-mono text-xs text-slate-500 dark:text-slate-400">bot:{entry.role}</div>
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex flex-col gap-0.5">
                          <OutcomeBadge outcome={entry.last.outcome} />
                          <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                            <CliSwatch cli={entry.last.agentCli} darkMode={darkMode} />
                            {AGENT_CLI_LABELS[entry.last.agentCli]} · {new Date(entry.last.finishedAt).toLocaleString()}
                          </span>
                        </div>
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {entry.totals.runs}
                        {entry.totals.failed > 0 ? ` (${entry.totals.failed} failed)` : ''}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {entry.totals.timedRuns > 0 ? formatDuration(entry.totals.durationMs / entry.totals.timedRuns) : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {entry.totals.timedRuns > 0 ? formatDuration(entry.totals.durationMs) : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                        {tokensCell(entry.totals)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {costCell(entry.totals)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Per-task usage */}
      {scope !== 'bot' && (
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Usage by task</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Every run of a task added up, most tokens first. Open a task to see its runs.
          </p>
        </div>
        {byTask.length === 0 ? (
          <p className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">No agent runs in this range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                  <th className="px-5 py-3">Task</th>
                  <th className="px-5 py-3">Last run</th>
                  <th className="px-5 py-3 text-right">Runs</th>
                  <th className="px-5 py-3 text-right">Agent time</th>
                  <th className="px-5 py-3 text-right">Tokens</th>
                  <th className="px-5 py-3 text-right">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {byTask.slice(0, 25).map((entry) => {
                  const task = entry.taskId ? taskById.get(entry.taskId) : undefined;
                  return (
                    <tr
                      key={entry.taskId ?? entry.key}
                      className={task ? 'cursor-pointer transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40' : ''}
                      onClick={task ? () => onSelectTask(task.id) : undefined}
                    >
                      <td className="px-5 py-3">
                        <div className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">{entry.key}</div>
                        <div className="max-w-md truncate text-xs text-slate-500 dark:text-slate-400">
                          {task?.title ?? 'Deleted task'}
                        </div>
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex flex-col gap-0.5">
                          <OutcomeBadge outcome={entry.last.outcome} />
                          <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                            <CliSwatch cli={entry.last.agentCli} darkMode={darkMode} />
                            {AGENT_CLI_LABELS[entry.last.agentCli]} · {new Date(entry.last.finishedAt).toLocaleString()}
                          </span>
                        </div>
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {entry.totals.runs}
                        {entry.totals.failed > 0 ? ` (${entry.totals.failed} failed)` : ''}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {entry.totals.timedRuns > 0 ? formatDuration(entry.totals.durationMs) : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                        {tokensCell(entry.totals)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {costCell(entry.totals)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      )}

      {/* Recent runs */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Recent runs</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">The latest 20 runs, updated live</p>
        </div>
        {filteredRuns.length === 0 ? (
          <p className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">No agent runs in this range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                  <th className="px-5 py-3">Finished</th>
                  <th className="px-5 py-3">Task / Bot</th>
                  <th className="px-5 py-3">Phase</th>
                  <th className="px-5 py-3">Agent CLI</th>
                  <th className="px-5 py-3">Outcome</th>
                  <th className="px-5 py-3 text-right">Run time</th>
                  <th className="px-5 py-3 text-right">In / out tokens</th>
                  <th className="px-5 py-3 text-right">Cost</th>
                  <th className="px-5 py-3">Branch</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs dark:divide-slate-800/80">
                {filteredRuns.slice(0, 20).map((run) => {
                  const task = run.taskId ? taskById.get(run.taskId) : undefined;
                  return (
                  <tr key={run.id}>
                    <td className="whitespace-nowrap px-5 py-2.5 text-slate-600 dark:text-slate-400">
                      {new Date(run.finishedAt).toLocaleString()}
                    </td>
                    <td className="px-5 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {run.botRole ? (
                        <span className="inline-flex items-center gap-1.5 font-sans">
                          <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-800 dark:border-sky-900 dark:bg-sky-950/50 dark:text-sky-300">
                            Bot
                          </span>
                          <span>{BOT_ROLE_LABELS[run.botRole]}</span>
                        </span>
                      ) : task ? (
                        <button
                          type="button"
                          onClick={() => onSelectTask(task.id)}
                          className="hover:underline"
                        >
                          {run.taskKey}
                        </button>
                      ) : (
                        run.taskKey
                      )}
                    </td>
                    <td className="whitespace-nowrap px-5 py-2.5 text-slate-700 dark:text-slate-300">
                      {run.phase ? RUN_PHASE_LABELS[run.phase] : '—'}
                      {run.attempt ? <span className="ml-1 font-mono text-slate-500 dark:text-slate-400">#{run.attempt}</span> : null}
                    </td>
                    <td className="whitespace-nowrap px-5 py-2.5 text-slate-700 dark:text-slate-300">
                      <span className="inline-flex items-center gap-1.5">
                        <CliSwatch cli={run.agentCli} darkMode={darkMode} />
                        {AGENT_CLI_LABELS[run.agentCli]}
                        {run.model ? <span className="text-slate-500 dark:text-slate-400">· {run.model}</span> : null}
                        {run.orchestrated ? (
                          <span className="rounded border border-violet-200 bg-violet-50 px-1 text-[10px] font-medium text-violet-800 dark:border-violet-900 dark:bg-violet-950/50 dark:text-violet-300">
                            orchestrated
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-5 py-2.5">
                      <OutcomeBadge outcome={run.outcome} />
                      {run.exitCode !== undefined && run.outcome === 'failed' ? (
                        <span className="ml-1 font-mono text-slate-500 dark:text-slate-400">exit {run.exitCode}</span>
                      ) : null}
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {run.durationMs !== undefined ? formatDuration(run.durationMs) : '—'}
                    </td>
                    <td className="whitespace-nowrap px-5 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {run.totalTokens !== undefined
                        ? `${formatTokens(run.inputTokens ?? 0)} / ${formatTokens(run.outputTokens ?? 0)}`
                        : '—'}
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {run.costUsd !== undefined ? formatCost(run.costUsd) : '—'}
                    </td>
                    <td className="max-w-[12rem] truncate px-5 py-2.5 font-mono text-slate-500 dark:text-slate-400">
                      {run.branch ?? '—'}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
