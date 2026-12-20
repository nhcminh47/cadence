import type { ExperimentDashboardApi } from '../components/Experiments.tsx';
import type { EpicReport, ProjectOverhead } from '../shared/epic-report.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountJob,
  AccountJobAction,
  AccountSettings,
  AgentAccountsState,
  AgentCapacity,
  AgentCliKind,
  ApiTokenPublic,
  CostLimits,
  EpicState,
  PipelineState,
  Project,
  RealtimeMessage,
  Sprint,
  SprintStatus,
  Task,
  TaskPriority,
  TaskStatus,
  TaskType,
  WorkspaceState,
} from '../shared/types.ts';

let inMemorySessionToken: string | null = null;

export function setSessionToken(token: string | null) {
  inMemorySessionToken = token;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'CadenceUI',
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (inMemorySessionToken) {
    headers['Authorization'] = `Bearer ${inMemorySessionToken}`;
  }

  const res = await fetch(url, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const epicReportApi = {
  list: (projectId: string) => apiFetch<{ reports: EpicReport[]; overhead: ProjectOverhead }>(
    `/api/workspace/epic-reports?project=${encodeURIComponent(projectId)}`),
  detail: (projectId: string, epicId: string) => apiFetch<EpicReport>(
    `/api/workspace/epic-reports/${encodeURIComponent(epicId)}?project=${encodeURIComponent(projectId)}`),
};

const experimentsUrl = (id: string) => `/api/workspace/projects/${encodeURIComponent(id)}/experiments`;
export const experimentDashboardApi: ExperimentDashboardApi = {
  listExperiments: id => apiFetch(experimentsUrl(id)),
  experimentResults: (id, experimentId) => apiFetch(`${experimentsUrl(id)}/${encodeURIComponent(experimentId)}/results`),
  createExperiment: (id, draft) => apiFetch(experimentsUrl(id), { method: 'POST', body: JSON.stringify(draft) }),
  changeExperiment: (id, experimentId, action) => apiFetch(`${experimentsUrl(id)}/${encodeURIComponent(experimentId)}/${action}`, { method: 'POST' }),
};

export const workspaceApi = {
  getAuthStatus: () => apiFetch<{ passcodeRequired: boolean }>('/api/auth/status'),
  login: (passcode: string) =>
    apiFetch<{ ok: boolean; token: string | null }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  getCapacity: () => apiFetch<AgentCapacity | null>('/api/workspace/agent-capacity'),
  getAgentAccounts: () => apiFetch<AgentAccountsState>('/api/workspace/agent-accounts'),
  startAccountJob: (payload: { action: AccountJobAction; cli: AgentCliKind; name: string; settings?: AccountSettings }) =>
    apiFetch<{ job: AccountJob }>('/api/workspace/agent-accounts/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  sendAccountCode: (jobId: string, code: string) =>
    apiFetch<{ job: AccountJob }>(`/api/workspace/agent-accounts/jobs/${encodeURIComponent(jobId)}/code`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  cancelAccountJob: (jobId: string) =>
    apiFetch<{ job: AccountJob }>(`/api/workspace/agent-accounts/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
  getState: () => apiFetch<WorkspaceState>('/api/workspace/state'),
  createProject: (payload: { key: string; name: string; description?: string; repoPath?: string }) =>
    apiFetch<{ project: Project }>('/api/workspace/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProject: (projectId: string, patch: { name?: string; description?: string; repoPath?: string; specGate?: boolean }) =>
    apiFetch<{ project: Project }>(`/api/workspace/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getProjectCostLimits: (projectId: string) =>
    apiFetch<{ active: boolean; limits: CostLimits | null; workerEnabled: boolean }>(
      `/api/workspace/projects/${encodeURIComponent(projectId)}/cost-limits`),
  setProjectCostLimits: (projectId: string, limits: CostLimits | null, active: boolean) =>
    apiFetch<{ project: Project }>(`/api/workspace/projects/${encodeURIComponent(projectId)}/cost-limits`, {
      method: 'PUT', body: JSON.stringify({ limits, active }),
    }),
  resetTaskAllowance: (taskId: string) =>
    apiFetch<{ task: Task }>(`/api/workspace/tasks/${encodeURIComponent(taskId)}/cost-allowance/reset`, { method: 'POST' }),
  /** Starts the release: the worker packs the codebase with the PO/BA lockers, then archives the project. */
  releaseProject: (projectId: string) =>
    apiFetch<{ project: Project; dispatched: boolean; hint?: string }>(
      `/api/workspace/projects/${encodeURIComponent(projectId)}/release`,
      { method: 'POST' }
    ),
  reopenProject: (projectId: string) =>
    apiFetch<{ project: Project }>(`/api/workspace/projects/${encodeURIComponent(projectId)}/reopen`, { method: 'POST' }),
  deleteProject: (projectId: string) =>
    apiFetch<{ ok: boolean }>(`/api/workspace/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    }),
  createTask: (payload: {
    projectId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    type?: TaskType;
    storyPoints?: number;
    sprintId?: string | null;
    assigneeId?: string | null;
    labels?: string[];
    repoBranch?: string;
    pipelineState?: PipelineState;
    /** Id of the epic the ticket belongs to. */
    parentId?: string | null;
    /** For type epic: defaults to idea. */
    epicState?: EpicState;
  }) =>
    apiFetch<{ task: Task }>('/api/workspace/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateTask: (
    idOrKey: string,
    patch: Partial<{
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
      parentId: string | null;
      epicState: EpicState;
    }>
  ) =>
    apiFetch<{ task: Task }>(`/api/workspace/tasks/${encodeURIComponent(idOrKey)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteTask: (idOrKey: string) =>
    apiFetch<{ ok: boolean }>(`/api/workspace/tasks/${encodeURIComponent(idOrKey)}`, {
      method: 'DELETE',
    }),
  updateFinding: (findingId: string, body: { state?: 'open' | 'fixed' | 'wont_fix'; spinOff?: true; note?: string }) =>
    apiFetch<{ finding: unknown }>(`/api/workspace/findings/${encodeURIComponent(findingId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  createSprint: (payload: { projectId: string; name: string; goal: string; startDate: string; endDate: string }) =>
    apiFetch<{ sprint: Sprint }>('/api/workspace/sprints', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateSprint: (
    sprintId: string,
    patch: Partial<{ name: string; goal: string; status: SprintStatus; startDate: string; endDate: string }>
  ) =>
    apiFetch<{ sprint: Sprint }>(`/api/workspace/sprints/${encodeURIComponent(sprintId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  createToken: (name: string, agentCli: AgentCliKind | 'n8n' | 'all') =>
    apiFetch<{ token: ApiTokenPublic; plainToken: string }>('/api/workspace/tokens', {
      method: 'POST',
      body: JSON.stringify({ name, agentCli }),
    }),
  revokeToken: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/workspace/tokens/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  triggerTestN8nEvent: (payload: {
    event: 'assign' | 'progress' | 'complete' | 'failed' | 'create_backlog';
    projectId?: string;
    agentCli: AgentCliKind;
    taskKey?: string;
    status?: TaskStatus;
    summary?: string;
    title?: string;
    storyPoints?: number;
    startImmediately?: boolean;
  }) =>
    apiFetch<{ ok?: boolean; task?: Task }>('/api/workspace/test-n8n-event', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

export function useWorkspaceRealtime(enabled: boolean) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const retryRef = useRef<number | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const fetchSnapshot = useCallback(async () => {
    try {
      const snapshot = await workspaceApi.getState();
      setState(snapshot);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load workspace');
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    fetchSnapshot();

    function connect() {
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        if (cancelled) return;
        setConnection('connected');
      };

      socket.onmessage = (event) => {
        if (cancelled) return;
        try {
          const msg = JSON.parse(event.data) as RealtimeMessage;
          setState((prev) => {
            if (msg.type === 'init') {
              return msg.payload;
            }
            if (!prev) return prev;

            const withVelocity = (projectId: string, velocity: WorkspaceState['velocityByProject'][string]) => ({
              ...prev.velocityByProject,
              [projectId]: velocity,
            });

            switch (msg.type) {
              case 'project:created': {
                const exists = prev.projects.some((p) => p.id === msg.payload.project.id);
                return {
                  ...prev,
                  projects: exists ? prev.projects : [...prev.projects, msg.payload.project],
                  velocityByProject: withVelocity(msg.payload.projectId, msg.payload.velocity),
                };
              }
              case 'project:updated':
                return {
                  ...prev,
                  projects: prev.projects.map((p) => (p.id === msg.payload.project.id ? msg.payload.project : p)),
                };
              case 'project:deleted': {
                const { projectId } = msg.payload;
                const { [projectId]: _removed, ...velocityByProject } = prev.velocityByProject;
                return {
                  ...prev,
                  projects: prev.projects.filter((p) => p.id !== projectId),
                  sprints: prev.sprints.filter((s) => s.projectId !== projectId),
                  tasks: prev.tasks.filter((t) => t.projectId !== projectId),
                  activities: prev.activities.filter((a) => a.projectId !== projectId),
                  agentRuns: prev.agentRuns.filter((r) => r.projectId !== projectId),
                  reviews: prev.reviews.filter((r) => r.projectId !== projectId),
                  velocityByProject,
                };
              }
              case 'task:created':
              case 'task:updated': {
                const exists = prev.tasks.some((t) => t.id === msg.payload.task.id);
                return {
                  ...prev,
                  tasks: exists
                    ? prev.tasks.map((t) => (t.id === msg.payload.task.id ? msg.payload.task : t))
                    : [msg.payload.task, ...prev.tasks],
                  velocityByProject: withVelocity(msg.payload.projectId, msg.payload.velocity),
                };
              }
              case 'task:deleted':
                return {
                  ...prev,
                  tasks: prev.tasks.filter((t) => t.id !== msg.payload.taskId),
                  // Reviews are deleted with their ticket (ON DELETE CASCADE).
                  reviews: prev.reviews.filter((r) => r.taskId !== msg.payload.taskId),
                  velocityByProject: withVelocity(msg.payload.projectId, msg.payload.velocity),
                };
              case 'sprint:created': {
                const exists = prev.sprints.some((s) => s.id === msg.payload.sprint.id);
                return {
                  ...prev,
                  sprints: exists ? prev.sprints : [...prev.sprints, msg.payload.sprint],
                  velocityByProject: withVelocity(msg.payload.projectId, msg.payload.velocity),
                };
              }
              case 'sprint:updated': {
                // The server sends the project's full sprint and task lists; replace that slice.
                const { projectId } = msg.payload;
                return {
                  ...prev,
                  sprints: [...prev.sprints.filter((s) => s.projectId !== projectId), ...msg.payload.sprints],
                  tasks: [...prev.tasks.filter((t) => t.projectId !== projectId), ...msg.payload.tasks],
                  velocityByProject: withVelocity(projectId, msg.payload.velocity),
                };
              }
              case 'activity:created': {
                const exists = prev.activities.some((a) => a.id === msg.payload.id);
                if (exists) return prev;
                return {
                  ...prev,
                  activities: [msg.payload, ...prev.activities].slice(0, 300),
                };
              }
              case 'run:recorded': {
                if (prev.agentRuns.some((r) => r.id === msg.payload.id)) return prev;
                return {
                  ...prev,
                  agentRuns: [msg.payload, ...prev.agentRuns].slice(0, 2000),
                };
              }
              case 'review:recorded':
              case 'review:updated': {
                const others = prev.reviews.filter((r) => r.id !== msg.payload.id);
                return {
                  ...prev,
                  reviews: [msg.payload, ...others]
                    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                    .slice(0, 1000),
                };
              }
              case 'tokens:updated':
                return {
                  ...prev,
                  tokens: msg.payload,
                };
              default:
                return prev;
            }
          });
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (cancelled) return;
        setConnection('reconnecting');
        retryRef.current = window.setTimeout(() => {
          connect();
        }, 2500);
      };

      socket.onerror = () => {
        socket.close();
      };
    }

    connect();

    return () => {
      cancelled = true;
      if (retryRef.current !== null) window.clearTimeout(retryRef.current);
      if (wsRef.current) wsRef.current.close();
    };
  }, [enabled, fetchSnapshot]);

  return { state, connection, error, refresh: fetchSnapshot };
}
