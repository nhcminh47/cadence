import { useEffect, useState } from 'react';
import type { EpicReport, EpicSpend, ProjectOverhead } from '../shared/epic-report.ts';
import { BOT_ROLE_LABELS, RUN_PHASE_LABELS, STATUS_LABELS } from '../shared/workflow.ts';
import { formatCost, formatDuration, formatTokens } from '../shared/usage.ts';

export interface EpicCostViewApi {
  list(projectId: string): Promise<{ reports: EpicReport[]; overhead: ProjectOverhead }>;
  detail(projectId: string, epicId: string): Promise<EpicReport>;
}

interface EpicCostViewProps {
  api: EpicCostViewApi;
  projectId: string;
  refreshKey?: string;
  epicId: string | null;
  onOpenEpic: (epicId: string | null) => void;
  onSelectTask: (taskId: string) => void;
}

function spendText(spend: EpicSpend) {
  if (!spend.runs) return 'No linked usage';
  const tokens = `${formatTokens(spend.tokens)} tokens`;
  if (spend.unpricedRuns === spend.runs) return `${tokens} · unpriced`;
  return `${tokens} · ${formatCost(spend.usd)}${spend.unpricedRuns ? ' (incomplete)' : ''}`;
}

const forecastText = (report: EpicReport) => report.forecast
  ? report.forecast.dates.p85 ? `P85 ${report.forecast.dates.p85} UTC` : 'P85 beyond forecast horizon'
  : report.forecastReason ?? 'No forecast';

function ForecastDetail({ report }: { report: EpicReport }) {
  const f = report.forecast;
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Delivery forecast</h3>
      {f ? <>
        <p>{forecastText(report)} · {f.deliveryDays} delivery days in {f.historyDays} observed days.</p>
        <dl className="flex flex-wrap gap-4">
          {(['p50', 'p85', 'p95'] as const).map((p) => <div key={p}><dt className="text-xs uppercase">{p}</dt>
            <dd>{f.dates[p] ?? 'Beyond horizon'}</dd></div>)}
        </dl>
        {f.beyond > 0 && <p>{f.beyond.toLocaleString()} of {f.runs.toLocaleString()} simulations did not finish inside {f.horizonDays.toLocaleString()} days.</p>}
        {f.remainingCost && <p>Estimated remaining spend: P50 {formatTokens(f.remainingCost.tokens.p50)} tokens,
          P85 {formatTokens(f.remainingCost.tokens.p85)} tokens
          {f.remainingCost.usd && ` · P50 ${formatCost(f.remainingCost.usd.p50)}, P85 ${formatCost(f.remainingCost.usd.p85)}`}.</p>}
      </> : <p>No forecast: {report.forecastReason ?? 'insufficient data'}.</p>}
      {report.points.unestimated > 0 && <p>{report.points.unestimated} open ticket(s) without points are excluded from the forecast.</p>}
      {report.historyObservedFrom && <p className="text-sm text-slate-500">Delivery tracking began {report.historyObservedFrom.slice(0, 10)} UTC. Earlier activity is not inferred.</p>}
    </section>
  );
}

function Detail({ report, onSelectTask }: { report: EpicReport; onSelectTask: (taskId: string) => void }) {
  const perPoint = report.costPerPoint;
  return (
    <div className="space-y-5">
      <h2 className="text-xl font-semibold">{report.epic.key} · {report.epic.title}</h2>
      <p>{report.points.delivered} / {report.points.total} delivered points · {report.points.remaining} open points.</p>
      <section className="space-y-2">
        <h3 className="font-semibold">Spend and rework</h3>
        <p>{spendText(report.spent)} · uncached input + output, exact run links only.</p>
        <ul>{report.spent.byPhase.map((p) => <li key={p.phase}>{p.phase === 'unknown' ? 'Unclassified' : RUN_PHASE_LABELS[p.phase]}: {spendText(p)}</li>)}</ul>
        {report.spent.estimated.runs > 0 && <p>Excluded estimated links: {spendText(report.spent.estimated)}.</p>}
        {report.spent.fixTokenShare !== null && <p>{Math.round(report.spent.fixTokenShare * 100)}% of linked tokens went to fixes and subsequent review.</p>}
        {report.reworkedStories.reviewed > 0 && <p>{report.reworkedStories.count} of {report.reworkedStories.reviewed} reviewed tickets were sent back.</p>}
        {perPoint.tokens !== null && <p>{formatTokens(perPoint.tokens)} tokens / point{perPoint.usd !== null ? ` · ${formatCost(perPoint.usd)} / point` : ''}
          {perPoint.source === 'project' ? ' (project sample)' : ' (epic sample)'}.</p>}
        {report.limits && <p>Epic limits: {report.limits.epicTokens !== null ? `${formatTokens(report.limits.epicTokens)} tokens` : 'no token limit'}
          {' · '}{report.limits.epicUsd !== null ? formatCost(report.limits.epicUsd) : 'no USD limit'}.</p>}
      </section>
      <ForecastDetail report={report} />
      {(report.deliveries?.length ?? 0) > 0 && <details>
        <summary>Observed delivered points by day</summary>
        <table className="w-full text-left text-sm">
          <thead><tr><th scope="col">Day (UTC)</th><th scope="col">Cumulative points</th></tr></thead>
          <tbody>{report.deliveries?.map((d) => <tr key={d.day}><td>{d.day}</td><td>{d.delivered}</td></tr>)}</tbody>
        </table>
      </details>}
      {report.flow.length > 0 && <section><h3 className="font-semibold">Median time in status</h3>
        <ul>{report.flow.map((row) => <li key={row.status}>{STATUS_LABELS[row.status]}: {formatDuration(row.medianMs)} ({row.stays} recorded stays)</li>)}</ul>
      </section>}
      {report.failures.length > 0 && <section><h3 className="font-semibold">Review findings</h3>
        <ul>{report.failures.map((row) => <li key={row.reason}>{row.label}: {row.count}</li>)}</ul>
      </section>}
      {(report.stories?.length ?? 0) > 0 && <section><h3 className="font-semibold">Tickets</h3>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead><tr><th scope="col">Ticket</th><th scope="col">Status</th><th scope="col">Points</th><th scope="col">Tokens</th><th scope="col">Rework</th></tr></thead>
          <tbody>{report.stories?.map((s) => <tr key={s.id}><th scope="row">
            <button type="button" onClick={() => onSelectTask(s.id)} className="py-1 text-left underline">{s.key} · {s.title}</button></th>
          <td>{STATUS_LABELS[s.status]}</td><td>{s.storyPoints}</td><td>{formatTokens(s.tokens)}</td><td>{s.reworkRounds ?? '—'}</td></tr>)}</tbody>
        </table></div>
      </section>}
    </div>
  );
}

export function EpicCostView({ api, projectId, refreshKey, epicId, onOpenEpic, onSelectTask }: EpicCostViewProps) {
  const [state, setState] = useState<
    { key: string; detail: EpicReport } | { key: string; list: { reports: EpicReport[]; overhead: ProjectOverhead } } | { key: string; error: string } | null
  >(null);
  const key = JSON.stringify([projectId, epicId, refreshKey]);
  useEffect(() => {
    let ignore = false;
    const load = async () => epicId
      ? { key, detail: await api.detail(projectId, epicId) }
      : { key, list: await api.list(projectId) };
    void load().then((data) => { if (!ignore) setState(data); }, (err: unknown) => {
      if (!ignore) setState({ key, error: err instanceof Error ? err.message : 'Could not load the epic report.' });
    });
    return () => { ignore = true; };
  }, [api, projectId, epicId, key]);

  return <main className="space-y-4" aria-label="Epic cost and forecast">
    <h1 className="text-2xl font-semibold">Epic Cost &amp; Forecast</h1>
    {epicId && <button type="button" className="underline" onClick={() => onOpenEpic(null)}>Back to epics</button>}
    {state?.key !== key ? <p role="status">Loading epic report…</p>
      : 'error' in state ? <p role="alert">{state.error}</p>
      : 'detail' in state ? <Detail report={state.detail} onSelectTask={onSelectTask} />
      : <>
        {state.list.reports.length === 0 ? <p>No epics in this project.</p> : <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr><th scope="col">Epic</th><th scope="col">Points</th><th scope="col">Linked spend</th><th scope="col">Forecast</th></tr></thead>
            <tbody>{state.list.reports.map((r) => <tr key={r.epic.id}>
              <th scope="row"><button type="button" className="py-1 text-left underline" onClick={() => onOpenEpic(r.epic.id)}>{r.epic.key} · {r.epic.title}</button></th>
              <td>{r.points.delivered} / {r.points.total}</td><td>{spendText(r.spent)}</td><td>{forecastText(r)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {state.list.overhead.runs > 0 && <section><h2 className="font-semibold">Unlinked project spend</h2>
          <p>{spendText(state.list.overhead)} · not assigned to any epic.</p>
          <ul>{state.list.overhead.byRole.map((r) => <li key={r.role}>{r.role === 'dev' ? 'Dev' : BOT_ROLE_LABELS[r.role]}: {spendText(r)}</li>)}</ul>
        </section>}
      </>}
  </main>;
}
