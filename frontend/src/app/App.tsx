import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { App as AntApp, Button, ConfigProvider, Result, Skeleton, Spin, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { AUTH_REQUIRED_EVENT, SYSTEM_REFRESH_EVENT, TASKS_CHANGED_EVENT, api } from '../api/client'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { useResource } from '../hooks/useResource'
import type { AuthStatus } from '../types'
import { storageGet } from '../utils/format'
import { AuthPage } from '../features/auth/AuthPage'
import { ComposePage } from '../features/compose/ComposePage'
import { AppShell, type PageKey } from './AppShell'

const WorkspacePage = lazy(() => import('../features/workspace/WorkspacePage').then((module) => ({ default: module.WorkspacePage })))
const ImagesPage = lazy(() => import('../features/images/ImagesPage').then((module) => ({ default: module.ImagesPage })))
const UpdateProgressPage = lazy(() => import('../features/updates/UpdateProgressPage').then((module) => ({ default: module.UpdateProgressPage })))
const UpdatesPage = lazy(() => import('../features/updates/UpdatesPage').then((module) => ({ default: module.UpdatesPage })))
const SettingsPage = lazy(() => import('../features/settings/SettingsPage').then((module) => ({ default: module.SettingsPage })))

const VALID_PAGES: PageKey[] = ['compose', 'workspace', 'images', 'progress', 'updates', 'settings']

function pageFromLocation(): PageKey {
  const segment = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] as PageKey
  return VALID_PAGES.includes(segment) ? segment : 'compose'
}

function AuthGate({ dark, onThemeChange }: { dark: boolean; onThemeChange: (dark: boolean) => void }) {
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [loadError, setLoadError] = useState('')
  const [expiredNotice, setExpiredNotice] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setLoadError('')
    void api.authStatus().then((value) => {
      if (active) setStatus(value)
    }).catch((reason) => {
      if (active) setLoadError(reason instanceof Error ? reason.message : '无法连接服务')
    })
    const requireAuth = () => {
      setExpiredNotice(true)
      setStatus((current) => ({ setupRequired: current?.setupRequired ?? false, authenticated: false }))
    }
    window.addEventListener(AUTH_REQUIRED_EVENT, requireAuth)
    return () => { active = false; window.removeEventListener(AUTH_REQUIRED_EVENT, requireAuth) }
  }, [attempt])

  if (loadError) {
    return (
      <main className="auth-page">
        <section className="auth-panel">
          <Result
            status="warning"
            title="无法连接 Compose Manager"
            subTitle={loadError}
            extra={<Button type="primary" onClick={() => setAttempt((n) => n + 1)}>重试连接</Button>}
          />
        </section>
      </main>
    )
  }
  if (!status) {
    return (
      <main className="auth-page auth-page--loading">
        <Spin size="large" description="正在检查登录状态…"><div className="auth-loading-space" /></Spin>
      </main>
    )
  }
  if (!status.authenticated) {
    return (
      <AuthPage
        setupRequired={status.setupRequired}
        sessionExpired={expiredNotice}
        onSwitchToLogin={() => { setExpiredNotice(false); setStatus({ setupRequired: false, authenticated: false }) }}
        onAuthenticated={(next) => { setExpiredNotice(false); setStatus(next) }}
      />
    )
  }

  const logout = async () => {
    try {
      await api.logout()
    } catch {
      // Clear local session state even if the network request fails.
    } finally {
      setExpiredNotice(false)
      setStatus({ setupRequired: false, authenticated: false })
    }
  }
  return <AuthenticatedApp dark={dark} onThemeChange={onThemeChange} username={status.username ?? 'admin'} onLogout={() => void logout()} />
}

function AuthenticatedApp({ dark, onThemeChange, username, onLogout }: { dark: boolean; onThemeChange: (dark: boolean) => void; username: string; onLogout: () => void }) {
  const [page, setPage] = useState<PageKey>(pageFromLocation)
  const [activeUpdates, setActiveUpdates] = useState(0)
  const { data: overviewEnv, error: overviewError, loading: overviewLoading, refresh: refreshOverview } = useResource(api.overviewEnvelope, [])

  const navigate = useCallback((nextPage: PageKey) => {
    setPage(nextPage)
    const targetPath = `/${nextPage}`
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ page: nextPage }, '', targetPath)
    }
  }, [])

  useEffect(() => {
    const handlePopState = () => setPage(pageFromLocation())
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  useEffect(() => {
    const onRefresh = () => { void refreshOverview() }
    window.addEventListener(SYSTEM_REFRESH_EVENT, onRefresh)
    return () => window.removeEventListener(SYSTEM_REFRESH_EVENT, onRefresh)
  }, [refreshOverview])

  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    const pollTasks = async () => {
      try {
        const tasks = await api.updateTasks()
        if (disposed) return
        const running = tasks.filter((task) => task.status === 'queued' || task.status === 'running').length
        setActiveUpdates(running)
        if (running > 0 && !document.hidden) {
          timer = window.setTimeout(() => void pollTasks(), 3000)
        }
      } catch {
        // Ignore transient badge poll errors.
      }
    }
    const triggerPoll = () => {
      if (timer) window.clearTimeout(timer)
      void pollTasks()
    }
    triggerPoll()
    window.addEventListener(TASKS_CHANGED_EVENT, triggerPoll)
    return () => {
      disposed = true
      if (timer) window.clearTimeout(timer)
      window.removeEventListener(TASKS_CHANGED_EVENT, triggerPoll)
    }
  }, [])

  const content = useMemo(() => {
    switch (page) {
      case 'workspace': return <WorkspacePage />
      case 'images': return <ImagesPage />
      case 'progress': return <UpdateProgressPage />
      case 'updates': return <UpdatesPage />
      case 'settings': return <SettingsPage dark={dark} onThemeChange={onThemeChange} />
      default: return <ComposePage onOpenProgress={() => navigate('progress')} />
    }
  }, [page, dark, onThemeChange, navigate])

  return (
    <AppShell
      page={page}
      dark={dark}
      onPageChange={navigate}
      username={username}
      onLogout={onLogout}
      overview={overviewEnv?.data}
      overviewWarning={overviewEnv?.warning ?? undefined}
      overviewError={overviewError}
      overviewLoading={overviewLoading}
      onRefreshOverview={refreshOverview}
      activeUpdates={activeUpdates}
    >
      <ErrorBoundary>
        <Suspense fallback={<div className="page"><Skeleton active /></div>}>{content}</Suspense>
      </ErrorBoundary>
    </AppShell>
  )
}

export function App() {
  const [dark, setDark] = useState(() => storageGet('cm-theme') === 'dark')
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.dataset.density = storageGet('cm-density', 'compact')
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', dark ? '#111827' : '#ffffff')
  }, [dark])

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: { colorPrimary: '#2f6fed', colorSuccess: '#20a464', colorWarning: '#e89b13', colorError: '#dc3948', borderRadius: 5, fontSize: 13, controlHeight: 32, colorBgLayout: dark ? '#111827' : '#f6f8fb' },
        components: {
          Table: { cellPaddingBlockSM: 7, cellPaddingInlineSM: 10, headerBg: dark ? '#1f2937' : '#f7f9fc', headerColor: dark ? '#d8deea' : '#516079' },
          Menu: { itemHeight: 38, itemBorderRadius: 5 },
          Button: { controlHeightSM: 26, paddingInlineSM: 7 },
        },
      }}
    >
      <ErrorBoundary>
        <AntApp><AuthGate dark={dark} onThemeChange={setDark} /></AntApp>
      </ErrorBoundary>
    </ConfigProvider>
  )
}
