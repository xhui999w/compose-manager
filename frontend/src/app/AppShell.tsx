import type { ReactNode } from 'react'
import { CloudDownloadOutlined, ClusterOutlined, DatabaseOutlined, FileTextOutlined, FolderOpenOutlined, LogoutOutlined, SettingOutlined, UserOutlined } from '@ant-design/icons'
import { Badge, Button, Layout, Menu, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import type { SystemInfo } from '../types'
import { SystemStatusBar } from './SystemStatusBar'

export type PageKey = 'compose' | 'workspace' | 'images' | 'progress' | 'updates' | 'settings'

export function AppShell({
  page,
  dark,
  onPageChange,
  username,
  onLogout,
  overview,
  overviewWarning,
  overviewError,
  overviewLoading,
  onRefreshOverview,
  activeUpdates,
  children,
}: {
  page: PageKey
  dark: boolean
  onPageChange: (page: PageKey) => void
  username: string
  onLogout: () => void
  overview?: SystemInfo
  overviewWarning?: string
  overviewError?: Error
  overviewLoading: boolean
  onRefreshOverview: () => Promise<unknown>
  activeUpdates: number
  children: ReactNode
}) {
  const items: MenuProps['items'] = [
    { key: 'compose', icon: <ClusterOutlined />, label: 'Compose' },
    { key: 'workspace', icon: <FolderOpenOutlined />, label: 'Docker 根目录' },
    { key: 'images', icon: <DatabaseOutlined />, label: '镜像管理' },
    {
      key: 'progress',
      icon: <CloudDownloadOutlined />,
      label: (
        <span className="menu-badge-label">
          <span>更新进度</span>
          {activeUpdates > 0 ? <Badge count={activeUpdates} size="small" color="#2f6fed" /> : null}
        </span>
      ),
    },
    { key: 'updates', icon: <FileTextOutlined />, label: '更新记录' },
    { key: 'settings', icon: <SettingOutlined />, label: '设置' },
  ]

  const engineUnhealthy = Boolean(overviewError) || (overview !== undefined && !overview.dockerAvailable)
  const engineTitle = overview?.dockerVersion ? `Docker ${overview.dockerVersion}` : engineUnhealthy ? 'Docker Engine 未连接' : 'Docker Engine'

  return (
    <Layout className="app-shell">
      <Layout.Sider className="app-sidebar" width={196} theme={dark ? 'dark' : 'light'} breakpoint="xl" collapsedWidth={60}>
        <div className="sidebar-inner">
          <div className="brand">
            <div className="brand-mark"><ClusterOutlined /></div>
            <div className="brand-copy"><strong>Compose Manager</strong><span>更简单的 Compose 管理</span></div>
          </div>
          <Menu className="app-menu" theme={dark ? 'dark' : 'light'} mode="inline" selectedKeys={[page]} items={items} onClick={({ key }) => onPageChange(key as PageKey)} />
          <div className="sidebar-foot">
            <Tooltip title={engineTitle}>
              <div className="sidebar-engine">
                <span className={`health-dot ${overviewLoading && !overview ? 'health-dot--loading' : engineUnhealthy ? 'health-dot--error' : ''}`} />
                <span>{overview?.dockerVersion ? `Docker ${overview.dockerVersion}` : 'Docker Engine'}</span>
              </div>
            </Tooltip>
            <div className="sidebar-user">
              <UserOutlined />
              <span title={username}>{username}</span>
              <Tooltip title="退出登录">
                <Button aria-label="退出登录" type="text" size="small" icon={<LogoutOutlined />} onClick={onLogout} />
              </Tooltip>
            </div>
          </div>
        </div>
      </Layout.Sider>
      <Layout className="app-main">
        <SystemStatusBar data={overview} warning={overviewWarning} error={overviewError} loading={overviewLoading} onRefresh={onRefreshOverview} />
        <Layout.Content className="app-content">{children}</Layout.Content>
      </Layout>
    </Layout>
  )
}
