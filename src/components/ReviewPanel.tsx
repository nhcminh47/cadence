import { useState } from 'react';
import { coversSpec, criterionSince, parseSpec } from '../shared/spec.ts';
import type { FindingSeverity, FindingState, ReviewFinding, Task, TaskReview } from '../shared/types.ts';
import { STATUS_LABELS } from '../shared/workflow.ts';

export type FindingAction = { state: Exclude<FindingState, 'spun_off'> } | { spinOff: true };

interface ReviewPanelProps {
  task: Task;
  /** This ticket's reviews, newest first. */
  reviews: TaskReview[];
  /** The project's tasks, to name spun-off and "found in" tickets. */
  tasks: Task[];
  onUpdateFinding: (findingId: string, action: FindingAction) => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

const SEVERITY_TEXT: Record<FindingSeverity, string> = {
  urgent: 'text-red-600 dark:text-red-400',
  high: 'text-amber-700 dark:text-amber-400',
  medium: 'text-slate-600 dark:text-slate-300',
  low: 'text-slate-400 dark:text-slate-500',
};

const STATE_TEXT: Record<FindingState, { label: string; className: string }> = {
  open: { label: 'Open', className: 'text-red-600 dark:text-red-400' },
  fixed: { label: 'Fixed', className: 'text-emerald-700 dark:text-emerald-400' },
  wont_fix: { label: "Won't fix", className: 'text-slate-500 dark:text-slate-400' },
  spun_off: { label: 'Spun off', className: 'text-blue-600 dark:text-blue-400' },
};

const KIND_LABEL = { audit: 'Audit', qc: 'QC' } as const;

const linkButton =
  'font-mono text-blue-600 hover:underline focus:outline-none focus-visible:underline dark:text-blue-400';
const actionButton =
  'rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-800';

export function ReviewPanel({ task, reviews, tasks, onUpdateFinding, onOpenTask }: ReviewPanelProps) {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const latest = (kind: 'audit' | 'qc') => reviews.find((r) => r.kind === kind);
  const openCount = reviews.reduce((n, r) => n + r.findings.filter((f) => f.state === 'open').length, 0);
  const foundIn = task.foundInTaskId ? taskById.get(task.foundInTaskId) : undefined;
  const foundHere = tasks.filter((t) => t.foundInTaskId === task.id);

  const gate = (kind: 'audit' | 'qc') => {
    const review = latest(kind);
    if (!review) return <span className="text-slate-400 dark:text-slate-500">none yet</span>;
    if (kind === 'qc' && !coversSpec(review, task)) return <span className="text-amber-700 dark:text-amber-400">Needs QC</span>;
    return (
      <span className={review.verdict === 'pass' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
        {review.verdict === 'pass' ? 'Passed' : 'Failed'}
        {review.commitSha && <span className="ml-1 font-mono text-[11px] text-slate-400">{review.commitSha.slice(0, 8)}</span>}
      </span>
    );
  };

  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-3 gap-3 rounded-md border border-slate-200 px-3 py-2.5 text-xs dark:border-slate-800">
        <div>
          <dt className="text-[11px] text-slate-500 dark:text-slate-400">Bug Police audit</dt>
          <dd className="mt-0.5 font-medium">{gate('audit')}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-slate-500 dark:text-slate-400">QC</dt>
          <dd className="mt-0.5 font-medium">{gate('qc')}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-slate-500 dark:text-slate-400">Open findings</dt>
          <dd
            className={`mt-0.5 font-mono font-semibold tabular-nums ${openCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-slate-100'}`}
          >
            {openCount}
          </dd>
        </div>
      </dl>

      {(foundIn || foundHere.length > 0) && (
        <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
          {foundIn && (
            <p>
              Found in{' '}
              <button type="button" className={linkButton} onClick={() => onOpenTask(foundIn.id)}>
                {foundIn.key}
              </button>{' '}
              <span className="text-slate-500">{foundIn.title}</span>
            </p>
          )}
          {foundHere.length > 0 && (
            <div>
              <p className="font-medium text-slate-900 dark:text-slate-200">Bugs found in this ticket</p>
              <ul className="mt-1 space-y-0.5">
                {foundHere.map((t) => (
                  <li key={t.id} className="flex gap-2">
                    <button type="button" className={linkButton} onClick={() => onOpenTask(t.id)}>
                      {t.key}
                    </button>
                    <span className="truncate">{t.title}</span>
                    <span className="ml-auto shrink-0 text-slate-400">{STATUS_LABELS[t.status]}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <AcceptancePanel task={task} reviews={reviews} />
      {reviews.length === 0 ? (
        <p className="rounded-md border border-dashed border-slate-200 px-4 py-6 text-center text-xs leading-relaxed text-slate-500 dark:border-slate-800 dark:text-slate-400">
          No reviews yet. Bug Police (17:00) and QC (18:00) record their audit, test evidence and findings here with the{' '}
          <code className="font-mono">cadence_add_review</code> MCP tool.
        </p>
      ) : (
        <ol className="space-y-4">
          {reviews.map((review) => (
            <ReviewItem
              key={review.id}
              review={review}
              taskById={taskById}
              onUpdateFinding={onUpdateFinding}
              onOpenTask={onOpenTask}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

const RESULT_TEXT = {
  pass: { label: 'Passed', className: 'text-emerald-700 dark:text-emerald-400' },
  fail: { label: 'Failed', className: 'text-red-600 dark:text-red-400' },
  none: { label: 'Not checked', className: 'text-slate-400 dark:text-slate-500' },
  stale: { label: 'Needs QC', className: 'text-amber-700 dark:text-amber-400' },
} as const;

/** The ticket's acceptance criteria by id, each with its result in the latest QC review that reported one. */
function AcceptancePanel({ task, reviews }: { task: Task; reviews: TaskReview[] }) {
  const criteria = parseSpec(task.description).acceptance;
  if (criteria.length === 0) return null;
  const qc = reviews.find((r) => r.kind === 'qc' && r.acceptance.length > 0);
  const results = new Map((qc?.acceptance ?? []).map((a) => [a.id, a]));
  const revision = task.specRevision ?? 1;
  // A QC review of an earlier revision: its results hold only for criteria whose text it saw unchanged.
  const outdated = qc !== undefined && !coversSpec(qc, task);
  return (
    <section className="space-y-1.5 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-slate-900 dark:text-slate-200">Acceptance criteria</h3>
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          {qc ? `QC ${qc.commitSha ? qc.commitSha.slice(0, 8) : new Date(qc.createdAt).toLocaleDateString()}` : 'No QC results yet'}
          {revision > 1 && ` · spec revision ${revision}`}
        </span>
      </div>
      {outdated && (
        <p className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          This QC is of spec revision {qc.specRevision}; the criteria changed since. QC checks them again before Ready to Merge.
        </p>
      )}
      <ul className="divide-y divide-slate-100 rounded-md border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
        {criteria.map((c) => {
          const found = results.get(c.id);
          const stale = outdated && criterionSince(c, found) === 'changed';
          const r = stale ? undefined : found;
          const state = c.dropped ? null : stale ? RESULT_TEXT.stale : RESULT_TEXT[r?.result ?? 'none'];
          return (
            <li key={c.id} className="flex gap-2 px-3 py-1.5">
              <span className="w-10 shrink-0 font-mono font-semibold text-slate-700 dark:text-slate-300">{c.id}</span>
              <span className={`min-w-0 flex-1 ${c.dropped ? 'text-slate-400 line-through dark:text-slate-500' : 'text-slate-700 dark:text-slate-300'}`}>
                {c.text}
                {r?.test && <span className="mt-0.5 block font-mono text-[11px] text-slate-500 dark:text-slate-400">{r.test}</span>}
              </span>
              {state && (
                <span className={`shrink-0 font-medium ${state.className}`}>
                  {state.label}
                  {outdated && r && <span className="font-normal text-slate-400 dark:text-slate-500"> (rev {qc.specRevision})</span>}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Red must fail and green must pass: anything else is shown as the reason the TDD check did not hold. */
function TddLine({ tdd }: { tdd: NonNullable<TaskReview['tdd']> }) {
  const redOk = tdd.redResult === 'fail';
  const greenOk = tdd.greenResult === 'pass';
  const mark = (ok: boolean, label: string, result: string) => (
    <span className={`font-medium ${ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
      {ok ? '✓' : '✗'} {label} {result === 'fail' ? 'failed' : 'passed'}
    </span>
  );
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded border border-slate-200 px-2 py-1.5 text-xs dark:border-slate-800">
      <span className="font-medium text-slate-600 dark:text-slate-400">TDD</span>
      {mark(redOk, 'red', tdd.redResult)}
      {mark(greenOk, 'green', tdd.greenResult)}
      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
        {tdd.redCommit.slice(0, 8)} · {tdd.command}
      </span>
      {tdd.note && <span className="w-full text-[11px] text-slate-500 dark:text-slate-400">{tdd.note}</span>}
    </div>
  );
}

function ReviewItem({
  review,
  taskById,
  onUpdateFinding,
  onOpenTask,
}: {
  review: TaskReview;
  taskById: Map<string, Task>;
  onUpdateFinding: ReviewPanelProps['onUpdateFinding'];
  onOpenTask: ReviewPanelProps['onOpenTask'];
}) {
  const passed = review.verdict === 'pass';
  return (
    <li className="rounded-md border border-slate-200 dark:border-slate-800">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
        <span className="font-semibold text-slate-900 dark:text-slate-100">{KIND_LABEL[review.kind]}</span>
        <span className={`font-medium ${passed ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
          {passed ? 'Passed' : 'Failed'}
        </span>
        <span className="text-slate-500 dark:text-slate-400">
          {review.reviewer}
          {review.agentCli ? ` · ${review.agentCli}` : ''}
        </span>
        <span className="ml-auto font-mono text-[11px] tabular-nums text-slate-400">
          {new Date(review.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
        </span>
        {(review.commitSha || review.branch) && (
          <span className="w-full font-mono text-[11px] text-slate-500 dark:text-slate-400">
            {review.branch}
            {review.commitSha ? ` @ ${review.commitSha.slice(0, 12)}` : ''}
          </span>
        )}
      </div>

      <div className="space-y-2.5 px-3 py-2.5">
        {review.summary && <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">{review.summary}</p>}
        {review.tdd && <TddLine tdd={review.tdd} />}
        {review.evidence && (
          <details className="text-xs">
            <summary className="cursor-pointer select-none font-medium text-slate-600 dark:text-slate-400">Test evidence</summary>
            <pre className="mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
              {review.evidence}
            </pre>
          </details>
        )}
        {review.findings.length > 0 && (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {review.findings.map((f) => (
              <FindingRow key={f.id} finding={f} taskById={taskById} onUpdateFinding={onUpdateFinding} onOpenTask={onOpenTask} />
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function FindingRow({
  finding: f,
  taskById,
  onUpdateFinding,
  onOpenTask,
}: {
  finding: ReviewFinding;
  taskById: Map<string, Task>;
  onUpdateFinding: ReviewPanelProps['onUpdateFinding'];
  onOpenTask: ReviewPanelProps['onOpenTask'];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const spunOff = f.spunOffTaskId ? taskById.get(f.spunOffTaskId) : undefined;
  const state = STATE_TEXT[f.state];

  async function act(action: FindingAction) {
    setBusy(true);
    setError('');
    try {
      await onUpdateFinding(f.id, action);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="py-2 text-xs first:pt-0 last:pb-0">
      <div className="flex items-baseline gap-2">
        <span className={`w-12 shrink-0 font-medium capitalize ${SEVERITY_TEXT[f.severity]}`}>{f.severity}</span>
        <span className={`min-w-0 flex-1 font-medium text-slate-900 dark:text-slate-100 ${f.state === 'fixed' || f.state === 'wont_fix' ? 'line-through decoration-slate-400' : ''}`}>
          {f.title}
        </span>
        <span className={`shrink-0 text-[11px] font-medium ${state.className}`}>{state.label}</span>
      </div>
      <div className="mt-1 space-y-1 pl-14 text-slate-600 dark:text-slate-400">
        {f.file && (
          <p className="font-mono text-[11px]">
            {f.file}
            {f.line ? `:${f.line}` : ''}
          </p>
        )}
        {f.detail && <p className="leading-relaxed">{f.detail}</p>}
        {f.evidence && (
          <details>
            <summary className="cursor-pointer select-none text-[11px] font-medium">Evidence</summary>
            <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
              {f.evidence}
            </pre>
          </details>
        )}
        {f.state === 'spun_off' && f.spunOffTaskId && (
          <p>
            Tracked in{' '}
            {spunOff ? (
              <button type="button" className={linkButton} onClick={() => onOpenTask(spunOff.id)}>
                {spunOff.key}
              </button>
            ) : (
              <span className="font-mono">a deleted ticket</span>
            )}
          </p>
        )}
        {f.resolutionNote && <p className="italic text-slate-500">{f.resolutionNote}</p>}
        {f.state !== 'spun_off' && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {f.state === 'open' ? (
              <>
                <button type="button" disabled={busy} className={actionButton} onClick={() => act({ state: 'fixed' })}>
                  Mark fixed
                </button>
                <button type="button" disabled={busy} className={actionButton} onClick={() => act({ state: 'wont_fix' })}>
                  Won't fix
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={actionButton}
                  title="Move it to its own bug in the Backlog, linked to this ticket"
                  onClick={() => act({ spinOff: true })}
                >
                  Spin off to Backlog
                </button>
              </>
            ) : (
              <button type="button" disabled={busy} className={actionButton} onClick={() => act({ state: 'open' })}>
                Reopen
              </button>
            )}
            {error && <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span>}
          </div>
        )}
      </div>
    </li>
  );
}
