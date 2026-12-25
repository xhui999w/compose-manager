import type {
  AuthStatus, ComposeFile, ComposeVersion, ComposeVersionContent, Container, CreatedProject,
  ImageReference, Project, RemovalPlan, RemovalRequest, RemovalResult, SystemInfo,
  UpdateCheckResult, UpdateCheckStatus, UpdateRecord, UpdateTask, WebAccessConfig,
  WebAccessResult, WorkspaceEntry, WorkspaceFile, WorkspaceRoot,
} from '../types'

export type Envelope<T> = { data: T; warning?: string | null }
type APIErrorPayload = { error?: { code?: string; message?: string } }

export class APIError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly retryAfter?: number,
  ) {
    super(message)
  }
}

export const AUTH_REQUIRED_EVENT = 'compose-manager:auth-required'
export const SYSTEM_REFRESH_EVENT = 'compose-manager:system-refresh'
export const TASKS_CHANGED_EVENT = 'compose-manager:tasks-changed'

export function notifySystemRefresh() {
  window.dispatchEvent(new Event(SYSTEM_REFRESH_EVENT))
}

export function notifyTasksChanged() {
  window.dispatchEvent(new Event(TASKS_CHANGED_EVENT))
}

let csrfToken = ''

function applyAuthStatus(status: AuthStatus) {
  csrfToken = status.authenticated ? status.csrfToken ?? '' : ''
  return status
}

async function rawFetch(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const headers = new Headers(init?.headers)
  if (!headers.has('Content-Type') && init?.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken)
  }
  return fetch(`/api/v1${path}`, {
    ...init,
    credentials: 'same-origin',
    headers,
  })
}

async function request<T>(path: string, init?: RequestInit, retriedCSRF = false): Promise<T> {
  const response = await rawFetch(path, init)
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as APIErrorPayload
    const code = payload.error?.code ?? 'REQUEST_FAILED'
    if (response.status === 403 && code === 'CSRF_FAILED' && !retriedCSRF && !path.startsWith('/auth/')) {
      try {
        const resynced = await rawFetch('/auth/status')
        if (resynced.ok) {
          const authEnvelope = (await resynced.json()) as Envelope<AuthStatus>
          applyAuthStatus(authEnvelope.data)
          if (authEnvelope.data.authenticated && authEnvelope.data.csrfToken) {
            return request<T>(path, init, true)
          }
          window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
        }
      } catch {
        // Fall through and surface original CSRF error.
      }
    }
    if (response.status === 401 && !path.startsWith('/auth/')) {
      csrfToken = ''
      window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
    }
    const retryAfterHeader = response.headers.get('Retry-After')
    const retryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : undefined
    const fallbackMessage = response.statusText || `请求失败 (${response.status})`
    throw new APIError(code, payload.error?.message || fallbackMessage, response.status, Number.isFinite(retryAfter) ? retryAfter : undefined)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export const api = {
  authStatus: async () => applyAuthStatus((await request<Envelope<AuthStatus>>('/auth/status')).data),
  setup: async (setupToken: string, username: string, password: string) =>
    applyAuthStatus((await request<Envelope<AuthStatus>>('/auth/setup', { method: 'POST', body: JSON.stringify({ setupToken, username, password }) })).data),
  login: async (username: string, password: string) =>
    applyAuthStatus((await request<Envelope<AuthStatus>>('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) })).data),
  logout: async () => {
    try {
      await request<void>('/auth/logout', { method: 'POST' })
    } finally {
      csrfToken = ''
    }
  },
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  overviewEnvelope: async () => request<Envelope<SystemInfo>>('/overview'),
  overview: async () => (await request<Envelope<SystemInfo>>('/overview')).data,
  projectsEnvelope: async (fresh = false) => {
    const env = await request<Envelope<Project[]>>(`/compose/projects${fresh ? '?fresh=1' : ''}`)
    return { ...env, data: env.data ?? [] }
  },
  projects: async (fresh = false) => (await request<Envelope<Project[]>>(`/compose/projects${fresh ? '?fresh=1' : ''}`)).data ?? [],
  previewRemoval: async (key: string) => (await request<Envelope<RemovalPlan>>(`/compose/projects/${encodeURIComponent(key)}/deletion`)).data,
  deleteProject: async (key: string, options: RemovalRequest) =>
    (await request<Envelope<RemovalResult>>(`/compose/projects/${encodeURIComponent(key)}/deletion`, { method: 'POST', body: JSON.stringify(options) })).data,
  projectWebAccess: async (key: string) => (await request<Envelope<WebAccessResult>>(`/compose/projects/${encodeURIComponent(key)}/web-access`)).data,
  saveProjectWebAccess: (key: string, config: WebAccessConfig) =>
    request<void>(`/compose/projects/${encodeURIComponent(key)}/web-access`, { method: 'PUT', body: JSON.stringify(config) }),
  deleteProjectWebAccess: (key: string) =>
    request<void>(`/compose/projects/${encodeURIComponent(key)}/web-access`, { method: 'DELETE' }),
  projectAction: (key: string, action: string, service = '') =>
    request<{ output: string }>(`/compose/projects/${encodeURIComponent(key)}/actions`, { method: 'POST', body: JSON.stringify({ action, service }) }),
  logs: (key: string, service = '', tail = 500) =>
    request<{ logs: string }>(`/compose/projects/${encodeURIComponent(key)}/logs?tail=${tail}&service=${encodeURIComponent(service)}`),
  file: async (key: string) => (await request<Envelope<ComposeFile>>(`/compose/projects/${encodeURIComponent(key)}/file`)).data,
  validateFile: (key: string, content: string) =>
    request<{ valid: true; output: string; diff: string }>(`/compose/projects/${encodeURIComponent(key)}/file/validate`, { method: 'POST', body: JSON.stringify({ content }) }),
  saveFile: (key: string, content: string, baseSha: string, apply: boolean) =>
    request<Envelope<ComposeFile>>(`/compose/projects/${encodeURIComponent(key)}/file`, { method: 'PUT', body: JSON.stringify({ content, baseSha, apply }) }),
  versions: async (key: string) => (await request<Envelope<ComposeVersion[]>>(`/compose/projects/${encodeURIComponent(key)}/versions`)).data ?? [],
  versionContent: async (key: string, id: number) =>
    (await request<Envelope<ComposeVersionContent>>(`/compose/projects/${encodeURIComponent(key)}/versions/${id}`)).data,
  restore: (key: string, id: number, baseSha: string, apply: boolean) =>
    request<Envelope<ComposeFile>>(`/compose/projects/${encodeURIComponent(key)}/versions/${id}/restore`, { method: 'POST', body: JSON.stringify({ baseSha, apply }) }),
  createProject: async (rootId: number, directory: string, name: string, content: string, apply: boolean) =>
    (await request<Envelope<CreatedProject>>('/compose/projects', { method: 'POST', body: JSON.stringify({ rootId, directory, name, content, apply }) })).data,
  workspaceRoots: async () => (await request<Envelope<WorkspaceRoot[]>>('/workspace/roots')).data ?? [],
  workspaceEntries: async (rootId: number, path = '') =>
    (await request<Envelope<WorkspaceEntry[]>>(`/workspace/entries?root=${rootId}&path=${encodeURIComponent(path)}`)).data ?? [],
  workspaceFile: async (rootId: number, path: string) =>
    (await request<Envelope<WorkspaceFile>>(`/workspace/file?root=${rootId}&path=${encodeURIComponent(path)}`)).data,
  saveWorkspaceFile: async (rootId: number, path: string, content: string, baseSha: string) =>
    (await request<Envelope<WorkspaceFile>>('/workspace/file', { method: 'PUT', body: JSON.stringify({ rootId, path, content, baseSha }) })).data,
  createWorkspaceDirectory: (rootId: number, path: string) =>
    request<{ ok: boolean }>('/workspace/directories', { method: 'POST', body: JSON.stringify({ rootId, path }) }),
  containers: async () => (await request<Envelope<Container[]>>('/containers')).data ?? [],
  containerAction: (id: string, action: string) =>
    request<{ ok: boolean }>(`/containers/${encodeURIComponent(id)}/actions`, { method: 'POST', body: JSON.stringify({ action }) }),
  containerLogs: (id: string, tail = 500) =>
    request<{ logs: string }>(`/containers/${encodeURIComponent(id)}/logs?tail=${tail}`),
  images: async () => (await request<Envelope<ImageReference[]>>('/images')).data ?? [],
  deleteImage: (id: string) =>
    request<void>(`/images/${encodeURIComponent(id)}?confirm=true`, { method: 'DELETE' }),
  updates: async () => (await request<Envelope<UpdateRecord[]>>('/updates')).data ?? [],
  updateCheckStatus: async () => (await request<Envelope<UpdateCheckStatus>>('/updates/status')).data,
  checkImageUpdates: async () => (await request<Envelope<UpdateCheckResult>>('/updates/check', { method: 'POST' })).data,
  updateTasks: async () => ((await request<Envelope<UpdateTask[]>>('/updates/tasks')).data ?? []).map((task) => ({ ...task, output: task.output ?? [] })),
  runUpdate: async (
    project: string,
    service = '',
    options?: { imageOverrides?: Record<string, string>; cleanupOldImages?: boolean },
  ) => {
    const task = (await request<Envelope<UpdateTask>>('/updates/run', {
      method: 'POST',
      body: JSON.stringify({
        project,
        service,
        ...(options?.imageOverrides && Object.keys(options.imageOverrides).length > 0 ? { imageOverrides: options.imageOverrides } : {}),
        ...(options?.cleanupOldImages ? { cleanupOldImages: true } : {}),
      }),
    })).data
    notifyTasksChanged()
    return { ...task, output: task.output ?? [] }
  },
  runBatchUpdate: async (projects: string[], cleanupOldImages: boolean) => {
    const tasks = (await request<Envelope<UpdateTask[]>>('/updates/batch', {
      method: 'POST',
      body: JSON.stringify({ projects, cleanupOldImages }),
    })).data ?? []
    notifyTasksChanged()
    return tasks.map((task) => ({ ...task, output: task.output ?? [] }))
  },
  exportComposeArchive: async () => {
    const response = await rawFetch('/compose/export')
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as APIErrorPayload
      if (response.status === 401) {
        csrfToken = ''
        window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
      }
      throw new APIError(payload.error?.code ?? 'COMPOSE_EXPORT_FAILED', payload.error?.message || `导出失败 (${response.status})`, response.status)
    }
    const blob = await response.blob()
    const disposition = response.headers.get('Content-Disposition') ?? ''
    const match = disposition.match(/filename="?([^"]+)"?/)
    const filename = match?.[1] || 'compose-backup.tar.gz'
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    return filename
  },
  cancelUpdateTask: async (id: string) => {
    const res = await request<{ ok: boolean }>(`/updates/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
    notifyTasksChanged()
    return res
  },
  settings: async () => (await request<Envelope<Record<string, unknown>>>('/settings')).data ?? {},
  putSettings: (values: Record<string, unknown>) =>
    request<{ ok: boolean }>('/settings', { method: 'PUT', body: JSON.stringify(values) }),
}
