import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  FolderKanban,
  Gauge,
  KeyRound,
  Kanban,
  Lightbulb,
  ListTodo,
  Menu,
  Moon,
  Plus,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { AgentAccountsView } from './components/AgentAccountsView.tsx';
import { AgentPipelineHub } from './components/AgentPipelineHub.tsx';
import { AgentUsageView } from './components/AgentUsageView.tsx';
import { BacklogSprintsView } from './components/BacklogSprintsView.tsx';
import { CreateTaskModal } from './components/CreateTaskModal.tsx';
import { EpicCostView } from './components/EpicCostView.tsx';
import { Experiments } from './components/Experiments.tsx';
import { EpicDrawer } from './components/EpicDrawer.tsx';
import { EpicsView } from './components/EpicsView.tsx';
import { ProjectModal } from './components/ProjectModal.tsx';
import { ProjectSwitcher } from './components/ProjectSwitcher.tsx';
import { ProjectsView } from './components/ProjectsView.tsx';
import { SprintBoardView } from './components/SprintBoardView.tsx';
import { TaskDrawer } from './components/TaskDrawer.tsx';
import { VelocityView } from './components/VelocityView.tsx';
import { epicReportApi, experimentDashboardApi, setSessionToken, useWorkspaceRealtime, workspaceApi } from './lib/api.ts';
import type { Project, Task, TaskStatus, TaskType } from './shared/types.ts';
import { DEFAULT_TASK_STATUS, isDelivered } from './shared/workflow.ts';

type ViewId = 'projects' | 'board' | 'backlog' | 'epics' | 'epic-cost' | 'velocity' | 'usage' | 'experiments' | 'accounts' | 'agents';

const SELECTED_PROJECT_STORAGE_KEY = 'cadence:selected-project';

function readStoredProjectId(): string | null {
  try {
    return window.localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY);
  } catch {
    return null;
  }
}

const NAV_ITEMS: { id: ViewId; label: string; icon: typeof Kanban }[] = [
  { id: 'projects', label: 'Projects', icon: FolderKanban },
  { id: 'board', label: 'Active Sprint', icon: Kanban },
  { id: 'backlog', label: 'Backlog & Sprints', icon: ListTodo },
  { id: 'epics', label: 'Epics & Ideas', icon: Lightbulb },
  { id: 'epic-cost', label: 'Epic Cost & Forecast', icon: BarChart3 },
  { id: 'velocity', label: 'Velocity & Insights', icon: Activity },
  { id: 'usage', label: 'Agent Usage', icon: Gauge },
  { id: 'experiments', label: 'Experiments', icon: Gauge },
  { id: 'accounts', label: 'Agent Accounts', icon: KeyRound },
  { id: 'agents', label: 'Agent & n8n Pipelines', icon: Terminal },
];

export default function App() {
  const [activeView, setActiveView] = useState<ViewId>('board');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState(false);

  // Optional passcode check (active only when WORKSPACE_PASSCODE env var is configured)
  const [authChecked, setAuthChecked] = useState(false);
  const [passcodeRequired, setPasscodeRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);

  const [costEpicId, setCostEpicId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(readStoredProjectId);
  const [projectModal, setProjectModal] = useState<{ project: Project | null } | null>(null);
  // A project just created over HTTP may reach us before its realtime event; don't reset away from it.
  const pendingProjectIdRef = useRef<string | null>(null);
  const [createModalState, setCreateModalState] = useState<{
    open: boolean;
    sprintId: string | null;
    status: TaskStatus;
    parentId?: string | null;
    type?: TaskType;
  }>({ open: false, sprintId: null, status: DEFAULT_TASK_STATUS });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  useEffect(() => {
    workspaceApi
      .getAuthStatus()
      .then((res) => {
        setPasscodeRequired(res.passcodeRequired);
        setAuthenticated(!res.passcodeRequired);
        setAuthChecked(true);
      })
      .catch(() => {
        setAuthenticated(true);
        setAuthChecked(true);
      });
  }, []);

  const { state, connection, error, refresh } = useWorkspaceRealtime(authChecked && authenticated);

  // Keep the selection valid: fall back to the first project when the stored one is gone.
  const projects = state?.projects ?? [];
  const currentProject = projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null;
  const currentProjectId = currentProject?.id ?? null;

  useEffect(() => {
    if (!state) return;
    if (pendingProjectIdRef.current && state.projects.some((p) => p.id === pendingProjectIdRef.current)) {
      pendingProjectIdRef.current = null;
    }
    if (currentProjectId === selectedProjectId || selectedProjectId === pendingProjectIdRef.current) return;
    setSelectedProjectId(currentProjectId);
  }, [state, currentProjectId, selectedProjectId]);

  useEffect(() => {
    try {
      if (selectedProjectId) window.localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, selectedProjectId);
    } catch {
      // Storage unavailable (private mode); the selection just won't persist.
    }
  }, [selectedProjectId]);

  const projectData = useMemo(() => {
    if (!state || !currentProjectId) return null;
    return {
      sprints: state.sprints.filter((s) => s.projectId === currentProjectId),
      tasks: state.tasks.filter((t) => t.projectId === currentProjectId),
      activities: state.activities
        .filter((a) => a.projectId === currentProjectId || a.projectId === null)
        .slice(0, 60),
      velocity: state.velocityByProject[currentProjectId] ?? null,
      agentRuns: state.agentRuns.filter((r) => r.projectId === currentProjectId),
    };
  }, [state, currentProjectId]);

  const activeSprint = useMemo(
    () => projectData?.sprints.find((s) => s.status === 'active') ?? null,
    [projectData]
  );

  const selectedTask = useMemo(
    () => (selectedTaskId && state ? state.tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [selectedTaskId, state]
  );

  const projectEpics = useMemo(() => projectData?.tasks.filter((t) => t.type === 'epic') ?? [], [projectData]);
  const ideaCount = useMemo(() => projectEpics.filter((t) => t.epicState === 'idea').length, [projectEpics]);
  const proposedCount = useMemo(() => projectEpics.filter((t) => t.epicState === 'proposed').length, [projectEpics]);

  const queuedCount = useMemo(
    () => projectData?.tasks.filter((t) => t.pipelineState === 'queued' && !isDelivered(t.status)).length ?? 0,
    [projectData]
  );

  function openProject(projectId: string) {
    setSelectedProjectId(projectId);
    setSelectedTaskId(null);
    setActiveView('board');
  }

  async function handleDeleteProject(project: Project) {
    const confirmed = window.confirm(
      `Delete project ${project.key} (${project.name})?\n\nIts sprints, issues and activity are deleted permanently.`
    );
    if (!confirmed) return;
    try {
      await workspaceApi.deleteProject(project.id);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Could not delete the project.');
    }
  }

  async function handlePasscodeSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPasscodeError(null);
    try {
      const res = await workspaceApi.login(passcodeInput);
      setSessionToken(res.token);
      setAuthenticated(true);
      setPasscodeInput('');
    } catch (err) {
      setPasscodeError(err instanceof Error ? err.message : 'Sign-in failed.');
    }
  }

  if (authChecked && passcodeRequired && !authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
        <form
          onSubmit={handlePasscodeSubmit}
          className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900"
        >
          <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">Cadence</h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Enter the workspace passcode to access the sprint board and agent pipelines.
          </p>
          <input
            type="password"
            required
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            placeholder="Workspace passcode"
            className="mt-4 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
          {passcodeError && (
            <p className="mt-2 text-xs text-red-600 dark:text-red-400">{passcodeError}</p>
          )}
          <button
            type="submit"
            className="mt-4 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            Sign In
          </button>
        </form>
      </div>
    );
  }

  useEffect(() => { setCostEpicId(null); }, [currentProjectId]);

  const currentNavLabel = NAV_ITEMS.find((n) => n.id === activeView)?.label ?? 'Workspace';

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/40 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Left Sidebar (248px) */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-[248px] shrink-0 flex-col border-r border-slate-200 bg-white transition-transform lg:static lg:translate-x-0 dark:border-slate-800 dark:bg-slate-900 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-14 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 dark:text-slate-100">
            Cadence
          </span>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 lg:hidden dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="border-b border-slate-200 px-3 py-3 dark:border-slate-800">
          <ProjectSwitcher
            projects={projects}
            currentProject={currentProject}
            onSelect={(projectId) => {
              setSelectedProjectId(projectId);
              setSelectedTaskId(null);
            }}
            onCreate={() => setProjectModal({ project: null })}
            onManage={() => {
              setActiveView('projects');
              setMobileMenuOpen(false);
            }}
          />
        </div>

        <nav className="flex-1 space-y-1 px-3 py-4" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveView(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5 whitespace-nowrap">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </span>
                {item.id === 'agents' && queuedCount > 0 && (
                  <span className="font-mono text-xs tabular-nums text-blue-600 dark:text-blue-400">
                    {queuedCount}
                  </span>
                )}
                {item.id === 'epics' && proposedCount > 0 && (
                  <span
                    className="rounded bg-amber-100 px-1 font-mono text-xs font-semibold tabular-nums text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                    title={`${proposedCount} epic${proposedCount === 1 ? '' : 's'} waiting for your approval`}
                  >
                    {proposedCount}
                  </span>
                )}
                {item.id === 'epics' && proposedCount === 0 && ideaCount > 0 && (
                  <span
                    className="font-mono text-xs tabular-nums text-amber-600 dark:text-amber-400"
                    title={`${ideaCount} idea${ideaCount === 1 ? '' : 's'} waiting for the PO`}
                  >
                    {ideaCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Quiet Sidebar Footer: Real WebSocket Sync Status + Theme Switch */}
        <div className="border-t border-slate-200 px-4 py-3.5 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  connection === 'connected'
                    ? 'bg-emerald-500'
                    : connection === 'reconnecting'
                      ? 'bg-amber-500'
                      : 'bg-slate-400'
                }`}
                aria-hidden="true"
              />
              <span className="whitespace-nowrap">
                {connection === 'connected'
                  ? 'Live sync'
                  : connection === 'reconnecting'
                    ? 'Reconnecting'
                    : 'Connecting'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              {darkMode ? (
                <Sun className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Moon className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar Contract: Breadcrumbs left — 1 Primary Action right */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-8 border-b border-slate-200 bg-white px-4 sm:px-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Menu className="h-4 w-4" aria-hidden="true" />
            </button>

            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-2 truncate text-sm text-slate-500 dark:text-slate-400"
            >
              <span className="hidden whitespace-nowrap sm:inline">
                {currentProject?.name ?? 'No project'}
              </span>
              <span className="hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="truncate font-medium text-slate-900 dark:text-slate-100">
                {currentNavLabel}
              </span>
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              disabled={!currentProjectId}
              onClick={() =>
                setCreateModalState({
                  open: true,
                  sprintId: activeView === 'backlog' || activeView === 'epics' ? null : activeSprint?.id ?? null,
                  status: DEFAULT_TASK_STATUS,
                  type: activeView === 'epics' ? 'epic' : undefined,
                })
              }
              className="inline-flex whitespace-nowrap shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New Issue
            </button>
          </div>
        </header>

        {/* Workspace Viewport */}
        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {error ? (
            <div className="rounded-lg border border-red-200 bg-white p-6 text-sm text-red-700 dark:border-red-900 dark:bg-slate-900 dark:text-red-400">
              <p>{error}</p>
              <button
                type="button"
                onClick={refresh}
                className="mt-3 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white dark:bg-slate-100 dark:text-slate-900"
              >
                Retry Connection
              </button>
            </div>
          ) : !state ? (
            <div className="space-y-4">
              <div className="h-10 w-64 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
              <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
                {[1, 2, 3, 4].map((i) => (
                  <div
                    key={i}
                    className="h-80 animate-pulse rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
                  />
                ))}
              </div>
            </div>
          ) : activeView === 'projects' ? (
            <ProjectsView
              projects={state.projects}
              sprints={state.sprints}
              tasks={state.tasks}
              velocityByProject={state.velocityByProject}
              selectedProjectId={currentProjectId}
              onOpenProject={openProject}
              onCreateProject={() => setProjectModal({ project: null })}
              onEditProject={(project) => setProjectModal({ project })}
              onDeleteProject={handleDeleteProject}
            />
          ) : activeView === 'accounts' ? (
            // Worker accounts serve every project, so this page works without one too.
            <AgentAccountsView projectKeys={state.projects.map((p) => p.key)} />
          ) : activeView === 'agents' ? (
            // Tokens, n8n and MCP settings are workspace-wide, so this page works without a project.
            <AgentPipelineHub
              key={currentProjectId ?? 'no-project'}
              projectKey={currentProject?.key ?? ''}
              tasks={projectData?.tasks ?? []}
              tokens={state.tokens}
              envTokenConfigured={state.envTokenConfigured}
              activities={projectData?.activities ?? state.activities.slice(0, 60)}
              onCreateToken={async (name, agentCli) => {
                const res = await workspaceApi.createToken(name, agentCli);
                return res.plainToken;
              }}
              onRevokeToken={async (id) => {
                await workspaceApi.revokeToken(id);
              }}
              onTriggerTestEvent={async (payload) => {
                if (!currentProjectId) throw new Error('Create a project first: pipeline events belong to a project.');
                await workspaceApi.triggerTestN8nEvent({ ...payload, projectId: currentProjectId });
              }}
            />
          ) : !projectData ? (
            <NoProjectState
              viewLabel={currentNavLabel}
              onCreateProject={() => setProjectModal({ project: null })}
              onOpenProjects={() => setActiveView('projects')}
            />
          ) : (
            <>
              {activeView === 'board' && (
                <SprintBoardView
                  activeSprint={activeSprint}
                  tasks={projectData.tasks}
                  members={state.members}
                  onSelectTask={(task) => setSelectedTaskId(task.id)}
                  onMoveStatus={async (taskId, status) => {
                    await workspaceApi.updateTask(taskId, { status });
                  }}
                  onQueueForN8n={async (task: Task) => {
                    await workspaceApi.updateTask(task.id, { pipelineState: 'queued' });
                  }}
                  onOpenCreateTask={(sprintId, status = DEFAULT_TASK_STATUS) =>
                    setCreateModalState({ open: true, sprintId, status })
                  }
                />
              )}

              {activeView === 'backlog' && (
                <BacklogSprintsView
                  sprints={projectData.sprints}
                  tasks={projectData.tasks}
                  members={state.members}
                  onSelectTask={(task) => setSelectedTaskId(task.id)}
                  onUpdateTask={async (taskId, patch) => {
                    await workspaceApi.updateTask(taskId, patch);
                  }}
                  onCreateSprint={async (payload) => {
                    await workspaceApi.createSprint({ ...payload, projectId: currentProjectId! });
                  }}
                  onUpdateSprintStatus={async (sprintId, status) => {
                    await workspaceApi.updateSprint(sprintId, { status });
                  }}
                  onOpenCreateTask={(sprintId) =>
                    setCreateModalState({ open: true, sprintId, status: DEFAULT_TASK_STATUS })
                  }
                />
              )}

              {activeView === 'epics' && (
                <EpicsView
                  tasks={projectData.tasks}
                  onSelectTask={setSelectedTaskId}
                  onLogIdea={async ({ title, description, priority }) => {
                    await workspaceApi.createTask({
                      projectId: currentProjectId!,
                      title,
                      description,
                      priority,
                      type: 'epic',
                      epicState: 'idea',
                    });
                  }}
                  onOpenCreateEpic={() =>
                    setCreateModalState({ open: true, sprintId: null, status: DEFAULT_TASK_STATUS, type: 'epic' })
                  }
                />
              )}

              {activeView === 'epic-cost' && currentProjectId && (
                <EpicCostView api={epicReportApi} projectId={currentProjectId} epicId={costEpicId}
                  onOpenEpic={setCostEpicId} onSelectTask={setSelectedTaskId} />
              )}

              {activeView === 'velocity' && projectData.velocity && (
                <VelocityView
                  velocity={projectData.velocity}
                  members={state.members}
                  darkMode={darkMode}
                />
              )}

              {activeView === 'experiments' && currentProjectId && (
                <Experiments projectId={currentProjectId} api={experimentDashboardApi} />
              )}

              {activeView === 'usage' && (
                <AgentUsageView
                  runs={projectData.agentRuns}
                  tasks={projectData.tasks}
                  darkMode={darkMode}
                  onSelectTask={setSelectedTaskId}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Modals & Drawers */}
      {selectedTask?.type === 'epic' && (
        <EpicDrawer
          epic={selectedTask}
          tasks={projectData?.tasks ?? []}
          onOpenTask={setSelectedTaskId}
          onAddStory={(epicId) =>
            setCreateModalState({ open: true, sprintId: null, status: DEFAULT_TASK_STATUS, parentId: epicId, type: 'story' })
          }
          onClose={() => setSelectedTaskId(null)}
          onSave={async (epicId, patch) => {
            await workspaceApi.updateTask(epicId, patch);
          }}
          onDelete={async (epicId) => {
            await workspaceApi.deleteTask(epicId);
          }}
        />
      )}
      <TaskDrawer
        task={selectedTask?.type === 'epic' ? null : selectedTask}
        sprints={projectData?.sprints ?? []}
        members={state?.members ?? []}
        runs={selectedTask && state ? state.agentRuns.filter((r) => r.taskId === selectedTask.id) : []}
        reviews={selectedTask && state ? state.reviews.filter((r) => r.taskId === selectedTask.id) : []}
        tasks={projectData?.tasks ?? []}
        onUpdateFinding={async (findingId, action) => {
          await workspaceApi.updateFinding(findingId, action);
        }}
        onOpenTask={setSelectedTaskId}
        onClose={() => setSelectedTaskId(null)}
        onSave={async (taskId, patch) => {
          await workspaceApi.updateTask(taskId, patch);
        }}
        onDelete={async (taskId) => {
          await workspaceApi.deleteTask(taskId);
        }}
      />

      <CreateTaskModal
        key={`${createModalState.open}-${createModalState.sprintId}-${createModalState.status}-${createModalState.parentId ?? ''}-${createModalState.type ?? ''}`}
        open={createModalState.open}
        defaultSprintId={createModalState.sprintId}
        defaultStatus={createModalState.status}
        defaultParentId={createModalState.parentId ?? null}
        defaultType={createModalState.type}
        sprints={projectData?.sprints ?? []}
        members={state?.members ?? []}
        epics={projectEpics}
        onClose={() => setCreateModalState((prev) => ({ ...prev, open: false }))}
        onCreate={async (payload) => {
          if (!currentProjectId) return;
          await workspaceApi.createTask({ ...payload, projectId: currentProjectId });
        }}
      />

      {projectModal && (
        <ProjectModal
          project={projectModal.project}
          existingKeys={projects.map((p) => p.key)}
          onClose={() => setProjectModal(null)}
          onSubmit={async (payload) => {
            if (projectModal.project) {
              await workspaceApi.updateProject(projectModal.project.id, {
                name: payload.name,
                description: payload.description,
                repoPath: payload.repoPath,
              });
            } else {
              const { project } = await workspaceApi.createProject(payload);
              pendingProjectIdRef.current = project.id;
              openProject(project.id);
            }
          }}
        />
      )}
    </div>
  );
}

function NoProjectState({
  viewLabel,
  onCreateProject,
  onOpenProjects,
}: {
  viewLabel: string;
  onCreateProject: () => void;
  onOpenProjects: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white px-6 py-16 text-center dark:border-slate-700 dark:bg-slate-900">
      <FolderKanban className="h-8 w-8 text-slate-400" aria-hidden="true" />
      <h2 className="mt-3 text-base font-semibold text-slate-900 dark:text-slate-100">No project yet</h2>
      <p className="mt-1 max-w-md text-sm text-slate-500 dark:text-slate-400">
        {viewLabel} shows the sprints and issues of one project. Create a project to start planning.
      </p>
      <div className="mt-5 flex items-center gap-2">
        <button
          type="button"
          onClick={onCreateProject}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-700"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Create Project
        </button>
        <button
          type="button"
          onClick={onOpenProjects}
          className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          View Projects
        </button>
      </div>
    </div>
  );
}
