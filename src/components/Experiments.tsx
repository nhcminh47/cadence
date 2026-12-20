import { useEffect, useState } from 'react';
import { FlaskConical, Plus, RefreshCw } from 'lucide-react';
import { ARMS, MEASURES, type Cohort, type Comparison, type Experiment, type ExperimentDraft, type ExperimentResults } from '../shared/experiments.ts';
import { AGENT_CLIS, AGENT_CLI_LABELS } from '../shared/usage.ts';
const RUN_PHASE_LABELS = { implement: 'Implement', rework: 'Rework' } as const;

const field = 'mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950';
const panel = 'rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900';
const primary = 'inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50';
const muted = 'text-sm text-slate-600 dark:text-slate-400';

function Draft({ save, cancel, busy }: { save: (draft: ExperimentDraft) => void; cancel: () => void; busy: boolean }) {
  return (
    <form className={panel + ' space-y-5'} onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const value = (key: string) => String(form.get(key) ?? '').trim() || undefined;
      const arm = (key: string) => ({
        agentCli: value(key + 'Cli') as (typeof AGENT_CLIS)[number] | undefined,
        model: value(key + 'Model'),
        promptAddendum: value(key + 'Prompt'),
      });
      save({ name: value('name') ?? '', phase: value('phase') as ExperimentDraft['phase'], arms: { A: arm('A'), B: arm('B') } });
    }}>
      <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
        <label>Name<input required maxLength={120} name="name" className={field} placeholder="Compare implementation models" /></label>
        <label>Dev phase<select name="phase" className={field}>
          <option value="implement">{RUN_PHASE_LABELS.implement}</option>
          <option value="rework">{RUN_PHASE_LABELS.rework}</option>
        </select></label>
      </div>
      <p className={muted}>Leave an arm blank to use the usual CLI, model and prompt. Each ticket keeps its arm across retries.</p>
      <div className="grid gap-5 md:grid-cols-2">
        {ARMS.map((key) => (
          <fieldset key={key} className="min-w-0 space-y-3 rounded-lg bg-slate-50 p-4 dark:bg-slate-800">
            <legend className="font-semibold">Arm {key}</legend>
            <label className="block">Agent CLI<select name={key + 'Cli'} className={field}>
              <option value="">Assigned CLI</option>
              {AGENT_CLIS.map((c) => <option key={c} value={c}>{AGENT_CLI_LABELS[c]}</option>)}
            </select></label>
            <label className="block">Model<input maxLength={160} name={key + 'Model'} className={field} placeholder="Default model" /></label>
            <label className="block">Extra prompt (up to 4 KB)<textarea rows={3} name={key + 'Prompt'} className={field} /></label>
          </fieldset>
        ))}
      </div>
      <div className="flex justify-end gap-5">
        <button type="button" onClick={cancel} disabled={busy}>Cancel</button>
        <button className={primary} disabled={busy}>Create draft</button>
      </div>
    </form>
  );
}

function Row({ name, data, rate = false }: { name: string; data: Comparison; rate?: boolean }) {
  const show = (n: number | null, delta = false) => {
    if (n === null) return '—';
    const value = rate ? n * 100 : n;
    return value.toLocaleString(undefined, { maximumFractionDigits: name.startsWith('USD') ? 6 : 2 }) + (rate ? delta ? ' pp' : '%' : '');
  };
  return (
    <tr className="border-t border-slate-200 dark:border-slate-800">
      <th scope="row" className="py-3 pr-4 text-left font-medium">{name}</th>
      {ARMS.map((arm) => <td key={arm} className="px-3 py-3">{show(data[arm].mean)} · {show(data[arm].median)} · {data[arm].n}</td>)}
      <td className="py-3 pl-4">{data.ci95
        ? <>{show(data.difference, true)} <span className={muted}>[{data.ci95.map((n) => show(n, true)).join(', ')}]</span></>
        : <span className={muted} title="Too few samples">—</span>}</td>
    </tr>
  );
}

function Results({ cohort, title }: { cohort: Cohort; title: string }) {
  const { A, B } = cohort.tickets;
  return (
    <section className={panel + ' space-y-3'}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold">{title}</h3>
        <span className={muted}>Assigned tickets · A {A} / B {B}</span>
      </div>
      {cohort.warning && <p className="text-sm font-medium text-amber-800 dark:text-amber-300">Too few samples. Each metric needs at least 10 tickets per arm.</p>}
      {A + B > 0 && <>
        <p className={muted}>Uncached input + output · exact links only. Delivery totals include fallback runs, follow-up work and reviews from the first assignment. Incomplete delivery coverage stays out of the cost sample. Per-run metrics exclude fallbacks and unconfirmed execution modes.</p>
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-right text-sm tabular-nums">
            <thead className="text-xs text-slate-600 dark:text-slate-400"><tr>
              <th className="py-3 text-left">Metric</th>
              {ARMS.map((arm) => <th className="px-3" key={arm}>{arm} · Mean · Median · n</th>)}
              <th className="pl-4">B − A · Mean [95% CI]</th>
            </tr></thead>
            <tbody>
              {(Object.keys(MEASURES) as (keyof typeof MEASURES)[]).map((key) =>
                <Row key={key} name={MEASURES[key]} data={cohort.metrics[key]} rate={key === 'failed' || key === 'firstPass'} />)}
              {cohort.reasons.map(({ source, reason, counts, share }) =>
                <Row key={source + reason} name={`${source === 'run' ? 'Failed runs' : 'Findings'} · ${reason} (A ${counts.A}, B ${counts.B})`} data={share} rate />)}
            </tbody>
          </table>
        </div>
        <p className={muted}>First pass requires the latest audit and QC to pass the same commit, QC to cover the current spec, and no failed current-spec review. Pending pairs stay out of the rate.</p>
        <p className={muted}>n counts runs, tickets or failure events with data. A missing interval means fewer than 10 tickets in either arm. USD uses reported or estimated costs. Rate differences use percentage points (pp). An interval crossing zero leaves the direction uncertain.</p>
      </>}
    </section>
  );
}

export interface ExperimentDashboardApi {
  listExperiments(projectId: string): Promise<{ experiments: Experiment[] }>;
  experimentResults(projectId: string, experimentId: string): Promise<ExperimentResults>;
  createExperiment(projectId: string, draft: ExperimentDraft): Promise<{ experiment: Experiment }>;
  changeExperiment(projectId: string, experimentId: string, action: 'start' | 'stop'): Promise<{ experiment: Experiment }>;
}

export function Experiments(props: { projectId: string; refreshKey?: string; api: ExperimentDashboardApi }) {
  return <ExperimentProject key={props.projectId} {...props} />;
}

function ExperimentProject({ projectId, refreshKey, api }: { projectId: string; refreshKey?: string; api: ExperimentDashboardApi }) {
  const [list, setList] = useState<Experiment[]>();
  const [id, setId] = useState('');
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<ExperimentResults>();
  const [version, setVersion] = useState(0);
  const selected = list?.find((e) => e.id === id) ?? list?.[0];

  useEffect(() => {
    let disposed = false;
    api.listExperiments(projectId).then(({ experiments }) => {
      if (!disposed) setList(experiments);
    }).catch((e) => { if (!disposed) setError(e.message); });
    return () => { disposed = true; };
  }, [projectId, version, api]);

  useEffect(() => {
    let disposed = false;
    setReport(undefined);
    if (selected && selected.status !== 'draft' && !creating) {
      api.experimentResults(projectId, selected.id).then((data) => {
        if (!disposed) setReport(data);
      }).catch((e) => { if (!disposed) setError(e.message); });
    }
    return () => { disposed = true; };
  }, [selected, creating, refreshKey, api]);

  async function update(request: Promise<{ experiment: Experiment }>) {
    setBusy(true);
    setError('');
    try {
      const { experiment } = await request;
      setList((items) => [experiment, ...(items ?? []).filter((e) => e.id !== experiment.id)]);
      setId(experiment.id);
      setCreating(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5 text-sm text-slate-900 dark:text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className={muted}>Delivery spend is unavailable until all follow-up runs can be attributed.</p>
        <h1 className="text-2xl font-bold tracking-tight">Experiments</h1>
          <p className={muted + ' mt-1'}>Compare two Dev configurations. One experiment can run per phase in this project.</p>
        </div>
        {!creating && <div className="flex items-center gap-4">
          <button aria-label="Refresh experiments" onClick={() => { setError(''); setVersion((v) => v + 1); }}><RefreshCw size={16} /></button>
          <button className={primary} disabled={busy} onClick={() => { setError(''); setCreating(true); }}><Plus size={16} />New experiment</button>
        </div>}
      </header>
      {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      {creating ? <Draft busy={busy} save={(draft) => update(api.createExperiment(projectId, draft))}
        cancel={() => { setCreating(false); setError(''); }} /> : selected ? <>
        <section className={panel + ' space-y-4'}>
          <div className="flex flex-wrap items-center gap-3">
            <select className={field + ' mt-0 min-w-0 sm:flex-1'} aria-label="Experiment" disabled={busy} value={selected.id}
              onChange={(e) => { setId(e.target.value); setError(''); }}>
              {list?.map((e) => <option key={e.id} value={e.id}>{e.name} · {RUN_PHASE_LABELS[e.phase]} · {e.status}</option>)}
            </select>
            {selected.status !== 'stopped' && <button className={primary} disabled={busy}
              onClick={() => update(api.changeExperiment(projectId, selected.id, selected.status === 'draft' ? 'start' : 'stop'))}>
              {selected.status === 'draft' ? 'Start experiment' : 'Stop experiment'}
            </button>}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {ARMS.map((arm) => {
              const config = selected.arms[arm];
              return <div key={arm} className="min-w-0 rounded-lg bg-slate-50 p-4 dark:bg-slate-800">
                <p className="break-words font-semibold">Arm {arm} · {config.agentCli ? AGENT_CLI_LABELS[config.agentCli] : 'Assigned CLI'} · {config.model || 'Default model'}</p>
                <p className={muted + ' mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words'}>{config.promptAddendum || 'Standard prompt'}</p>
              </div>;
            })}
          </div>
          {report && <p className={muted}>Fallback runs · A {report.fallbackRuns.A} / B {report.fallbackRuns.B}</p>}
        </section>
        {report && <>
          <Results title="Original spec" cohort={report.main} />
          {report.revised.tickets.A + report.revised.tickets.B > 0
            ? <Results title="Changed spec · revision 2 or later" cohort={report.revised} />
            : <p className={muted}>No tickets with a changed spec.</p>}
        </>}
      </> : list && <div className={panel + ' py-14 text-center'}>
        <FlaskConical className="mx-auto mb-3 text-indigo-600 dark:text-indigo-400" />
        <h2 className="text-base font-semibold">No experiments yet</h2>
        <p className={muted + ' mt-1'}>Create a draft to try a different CLI, model or prompt on a share of tickets.</p>
      </div>}
    </div>
  );
}
