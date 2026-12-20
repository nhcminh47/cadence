import { useState } from 'react';
import { X } from 'lucide-react';
import type { Project } from '../shared/types.ts';
import { workspaceApi } from '../lib/api.ts';

interface ProjectModalProps {
  /** The project to edit; omit to create one. */
  project?: Project | null;
  existingKeys: string[];
  onClose: () => void;
  onSubmit: (payload: { key: string; name: string; description: string; repoPath: string }) => Promise<void>;
}

const KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
// Mirrors the server: a folder under the agent worker's repos root, no `..` or absolute paths.
const REPO_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function normalizeRepoPath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

/** First letters of the words in a name, e.g. "Mobile Checkout App" -> "MCA". */
function suggestKey(name: string): string {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  const key = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 4);
  return key.replace(/^[0-9]+/, '').slice(0, 10);
}

export function ProjectModal({ project, existingKeys, onClose, onSubmit }: ProjectModalProps) {
  const editing = Boolean(project);
  const [name, setName] = useState(project?.name ?? '');
  const [key, setKey] = useState(project?.key ?? '');
  const [keyTouched, setKeyTouched] = useState(editing);
  const [description, setDescription] = useState(project?.description ?? '');
  const [repoPath, setRepoPath] = useState(project?.repoPath ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [release, setRelease] = useState<{ project: Project; note?: string } | null>(null);
  const [releasing, setReleasing] = useState(false);
  const current = release?.project ?? project;

  async function runRelease(action: 'release' | 'reopen') {
    if (!project) return;
    if (
      action === 'release' &&
      !window.confirm(
        `Release and archive ${project.key}?\n\nThe agent worker packs the codebase with the PO and BA lockers into a bundle, ` +
          'then archives the lockers and stops the bots for this project.'
      )
    ) {
      return;
    }
    setReleasing(true);
    setError(null);
    try {
      if (action === 'release') {
        const result = await workspaceApi.releaseProject(project.id);
        setRelease({ project: result.project, note: result.hint ?? 'The worker is packing the bundle.' });
      } else {
        setRelease({ project: (await workspaceApi.reopenProject(project.id)).project });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the release.');
    } finally {
      setReleasing(false);
    }
  }

  const effectiveKey = keyTouched ? key : suggestKey(name);
  const keyTaken = !editing && existingKeys.includes(effectiveKey);
  const keyValid = KEY_PATTERN.test(effectiveKey);
  const normalizedRepoPath = normalizeRepoPath(repoPath);
  const repoPathValid = normalizedRepoPath === '' || REPO_PATH_PATTERN.test(normalizedRepoPath);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !keyValid || keyTaken || !repoPathValid) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        key: effectiveKey,
        name: name.trim(),
        description: description.trim(),
        repoPath: normalizedRepoPath,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the project.');
    } finally {
      setSubmitting(false);
    }
  }

  const inputClass =
    'mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? 'Edit project' : 'Create project'}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-lg border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {editing ? 'Edit Project' : 'Create Project'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          <div>
            <label htmlFor="project-name" className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Project Name
            </label>
            <input
              id="project-name"
              type="text"
              required
              autoFocus
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Mobile Checkout"
              className={inputClass}
            />
          </div>

          <div>
            <label htmlFor="project-key" className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Issue Key Prefix
            </label>
            <input
              id="project-key"
              type="text"
              required
              disabled={editing}
              maxLength={10}
              value={effectiveKey}
              onChange={(e) => {
                setKeyTouched(true);
                setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
              }}
              placeholder="MC"
              className={`${inputClass} font-mono uppercase`}
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {editing
                ? 'The key is fixed: issue keys and agent scripts refer to it.'
                : keyTaken
                  ? `${effectiveKey} is already used by another project.`
                  : `Issues are numbered ${effectiveKey || 'KEY'}-1, ${effectiveKey || 'KEY'}-2, … (2–10 letters or digits, starting with a letter).`}
            </p>
          </div>

          <div>
            <label htmlFor="project-description" className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Description
            </label>
            <textarea
              id="project-description"
              rows={3}
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What this project delivers"
              className={inputClass}
            />
          </div>

          <div>
            <label htmlFor="project-repo" className="block text-xs font-medium text-slate-600 dark:text-slate-400">
              Agent Repo Folder
            </label>
            <input
              id="project-repo"
              type="text"
              maxLength={200}
              spellCheck={false}
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="e.g. audiobook-pipeline"
              aria-invalid={!repoPathValid}
              aria-describedby="project-repo-help"
              className={`${inputClass} font-mono`}
            />
            <p
              id="project-repo-help"
              className={`mt-1 text-xs ${repoPathValid ? 'text-slate-500 dark:text-slate-400' : 'text-red-600 dark:text-red-400'}`}
            >
              {repoPathValid
                ? normalizedRepoPath
                  ? `Agent runs clone /repos/${normalizedRepoPath} in the agent worker (AGENT_REPOS on the host).`
                  : 'Empty: agent runs use the worker\'s default workspace (/workspace).'
                : 'Use a folder under the repos root: letters, digits, . _ - and /, no .. or drive letters.'}
            </p>
          </div>

          {editing && current && <SpecGatePanel key={current.id} project={current} onError={setError} />}
          {editing && current && (
            <div className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
              <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">Release &amp; archive</span>
              <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                {current.archivedAt
                  ? `Archived ${current.archivedAt.slice(0, 10)} in ${current.releaseBundle ?? 'a bundle'} (worker bundles folder). The bots leave it alone.`
                  : current.releaseRequestedAt
                    ? 'Release requested: the worker is packing the codebase with the PO and BA lockers.'
                    : 'When the project is done: pack the codebase with the PO and BA lockers into a bundle, then archive the lockers to free resources.'}
              </p>
              {release?.note && <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">{release.note}</p>}
              <div className="mt-2 flex gap-2">
                {!current.archivedAt && !current.releaseRequestedAt && (
                  <button
                    type="button"
                    disabled={releasing}
                    onClick={() => void runRelease('release')}
                    className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    Release &amp; archive
                  </button>
                )}
                {(current.archivedAt || current.releaseRequestedAt) && (
                  <button
                    type="button"
                    disabled={releasing}
                    onClick={() => void runRelease('reopen')}
                    className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    {current.archivedAt ? 'Reopen project' : 'Cancel release'}
                  </button>
                )}
              </div>
            </div>
          )}

          {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}

          <div className="flex justify-end gap-2 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim() || !keyValid || keyTaken || !repoPathValid}
              className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Saving…' : editing ? 'Save Changes' : 'Create Project'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** The spec & TDD gate of the project (docs/spec-tdd.md). Saves at once. */
function SpecGatePanel({ project, onError }: { project: Project; onError: (message: string | null) => void }) {
  const [enabled, setEnabled] = useState(project.specGate);
  const [busy, setBusy] = useState(false);

  async function toggle(next: boolean) {
    setBusy(true);
    onError(null);
    try {
      const { project: updated } = await workspaceApi.updateProject(project.id, { specGate: next });
      setEnabled(updated.specGate);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not change the spec gate.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
      <label className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Spec &amp; TDD gate</span>
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy || Boolean(project.archivedAt)}
          onChange={(e) => void toggle(e.target.checked)}
          aria-label="Gate this project's tickets on their spec"
        />
      </label>
      <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
        {enabled
          ? 'Agents move a ticket to Ready only with a goal, acceptance criteria numbered AC-1, AC-2, … and a TDD Red test (not needed with tdd-exempt). A QC pass must show every criterion passing. You are not gated on the board.'
          : 'Off: specs and QC evidence are free text, as before.'}
      </p>
    </div>
  );
}
