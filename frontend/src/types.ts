export type Port = { ip?: string; privatePort: number; publicPort?: number; type: string }

export type WebAccessConfig = { service: string; privatePort: number; publicPort: number; scheme: 'http' | 'https'; path: string }
export type WebAccessCandidate = WebAccessConfig & { container: string; url: string; status: 'web' | 'auth' | 'redirect' | 'http' | 'certificate' | 'unreachable' | 'stopped'; httpStatus?: number }
export type WebAccessResult = { candidates: WebAccessCandidate[]; saved?: WebAccessConfig; recommendedUrl?: string }

export type Container = {
  id: string
  name: string
  image: string
  imageId: string
  state: string
  status: string
  project?: string
  service?: string
  cpuPercent: number
  memoryBytes: number
  memoryLimit: number
  createdAt: string
  ports: Port[]
  updateStatus: 'available' | 'current' | 'unknown'
}

export type Project = {
  key: string
  name: string
  status: 'running' | 'stopped' | 'degraded' | 'not-running'
  healthy: number
  total: number
  cpuPercent: number
  memoryBytes: number
  updateStatus: 'available' | 'current' | 'unknown'
  updateCount: number
  internalUrl?: string
  externalUrl?: string
  configFile?: string
  workingDir?: string
  discoverySource: string
  editable: boolean
  containers: Container[]
}

export type SystemInfo = {
  dockerAvailable: boolean
  dockerVersion?: string
  cpus: number
  cpuPercent: number
  memoryUsed: number
  memoryTotal: number
  containersRunning: number
  containersTotal: number
  images: number
  projects: number
  reclaimableBytes: number
}

export type ImageReference = {
  id: string
  repository: string
  tag: string
  digest?: string
  size: number
  createdAt: string
  runningReferences: string[]
  stoppedReferences: string[]
  composeReferences: string[]
  updateStatus: string
  category: string
  reclaimableBytes: number
}

export type UpdateRecord = {
  id: number
  project: string
  service: string
  oldImage: string
  oldDigest: string
  newImage: string
  newDigest: string
  status: string
  error?: string
  createdAt: string
}

export type UpdateTask = {
  id: string
  project: string
  service: string
  status: 'queued' | 'running' | 'success' | 'failed'
  stage: 'queued' | 'pulling' | 'applying' | 'checking' | 'completed' | 'failed'
  progress: number
  message: string
  output: string[]
  error?: string
  createdAt: string
  updatedAt: string
  finishedAt?: string
}

export type UpdateCheckStatus = {
  checking: boolean
  lastCheckedAt?: string
  checkTime: string
  checkTimezone: string
}

export type UpdateCheckResult = {
  available: number
  current: number
  unknown: number
  status: UpdateCheckStatus
}

export type ComposeFile = { path: string; content: string; sha256: string }
export type ComposeVersion = { id: number; projectKey: string; filePath: string; sha256: string; createdAt: string }
export type ComposeVersionContent = { version: ComposeVersion; content: string; diff: string }

export type RemovalItem = { kind: 'container' | 'image' | 'volume'; id: string; name: string; state?: string; reason?: string }
export type RemovalPlan = { key: string; name: string; file: string; directory: string; hostFile?: string; hostDirectory?: string; directoryBlocked?: string; items: RemovalItem[]; retained: string[]; token: string }
export type RemovalRequest = { token: string; name: string; directory: boolean; images: boolean; volumes: boolean }
export type RemovalResult = { deleted: string[]; retained: string[]; errors: string[]; backup: string }

export type WorkspaceRoot = { id: number; name: string; path: string }
export type WorkspaceEntry = { name: string; path: string; kind: 'directory' | 'file'; size: number; modifiedAt: string; editable: boolean; composeFile: boolean }
export type WorkspaceFile = { rootId: number; path: string; content: string; sha256: string }
export type CreatedProject = { key: string; name: string; rootId: number; directory: string; file: string; output?: string }

export type AuthStatus = {
  setupRequired: boolean
  authenticated: boolean
  username?: string
  csrfToken?: string
}
