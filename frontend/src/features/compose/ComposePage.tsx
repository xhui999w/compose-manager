import { type MouseEvent, useCallback, useEffect, useMemo, useState } from 'react'
import {
  CaretRightOutlined, CloudSyncOutlined, DeleteOutlined, EditOutlined, FileTextOutlined, LinkOutlined, MoreOutlined, PauseOutlined,
  PlayCircleOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, SyncOutlined, UploadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Checkbox, Collapse, Dropdown, Empty, Input, Modal, Pagination, Popconfirm, Select, Spin, Table, Tag, Tooltip, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { APIError, api, notifySystemRefresh } from '../../api/client'
import { PageHeader } from '../../components/PageHeader'
import { StateBadge } from '../../components/StateBadge'
import { useResource } from '../../hooks/useResource'
import type { Container, Project, UpdateCheckStatus } from '../../types'
import { formatBytes, formatDate, formatPercent, formatPorts, safeHttpUrl } from '../../utils/format'
import { ComposeEditorDrawer } from './ComposeEditorDrawer'
import { CreateComposeModal } from './CreateComposeModal'
import { LogsDrawer } from './LogsDrawer'
import { UpdateProjectModal } from './UpdateProjectModal'
import { WebAccessModal } from './WebAccessModal'
import { DeleteProjectModal } from './DeleteProjectModal'

const PROJECT_PAGE_SIZE = 30

type ProjectSort = 'issues' | 'running' | 'memory' | 'cpu' | 'name'

const PROJECT_SORT_OPTIONS: { value: ProjectSort; label: string }[] = [
  { value: 'issues', label: '异常 / 停止' },
  { value: 'running', label: '运行中' },
  { value: 'memory', label: '内存 ↓' },
  { value: 'cpu', label: 'CPU ↓' },
  { value: 'name', label: '名称' },
]

function sortProjects(projects: Project[], sort: ProjectSort) {
  return [...projects].sort((a, b) => {
    let result: number
    if (sort === 'issues' || sort === 'running') {
      result = Number(a.status === 'running') - Number(b.status === 'running')
      if (sort === 'running') result *= -1
    } else if (sort === 'memory') result = b.memoryBytes - a.memoryBytes
    else if (sort === 'cpu') result = b.cpuPercent - a.cpuPercent
    else result = a.name.localeCompare(b.name)
    return result || a.name.localeCompare(b.name)
  })
}

type ProjectCardProps = {
  project: Project
  busyKeys: Set<string>
  onAction: (project: Project, action: string) => Promise<void>
  onUpdate: (project: Project, service?: string) => void
  onEdit: (project: Project) => void
  onLogs: (project: Project, service?: string) => void
  onContainerLogs: (container: Container) => void
  onDelete: (project: Project) => void
  onRefresh: () => Promise<unknown>
}

function ProjectCard({ project, busyKeys, onAction, onUpdate, onEdit, onLogs, onContainerLogs, onDelete, onRefresh }: ProjectCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  const running = project.status === 'running'
  const updateAvailable = project.updateStatus === 'available'
  const safeInternalUrl = safeHttpUrl(project.internalUrl)
  const moreItems = [
    ...(safeInternalUrl ? [{ key: 'access', label: <a href={safeInternalUrl} target="_blank" rel="noopener noreferrer">访问项目</a>, icon: <LinkOutlined /> }] : []),
    { key: 'web-access', label: safeInternalUrl ? '网页访问设置' : '网页访问', icon: <LinkOutlined />, onClick: () => setAccessOpen(true) },
    { key: 'path', label: project.configFile || '未定位 Compose 文件', disabled: true },
    { key: 'refresh', label: '重新发现', icon: <ReloadOutlined />, onClick: () => void onRefresh() },
    { key: 'delete', label: '删除项目', danger: true, icon: <DeleteOutlined />, onClick: () => onDelete(project) },
  ]
  const canExpand = project.containers.length > 0
  const toggleExpand = () => {
    if (canExpand) setExpanded((value) => !value)
  }
  const handleHeadClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!canExpand) return
    if ((event.target as HTMLElement).closest('button, a, input')) return
    if (window.getSelection()?.toString()) return
    toggleExpand()
  }
  return (
    <article className={`project-card${expanded ? ' is-expanded' : ''}${updateAvailable ? ' project-card--update' : ''}`}>
      <div className="project-card__main">
        <div
          className={`project-card__head${canExpand ? ' is-toggleable' : ''}`}
          onClick={handleHeadClick}
          title={canExpand ? (expanded ? '点击标题栏收起容器' : '点击标题栏展开容器') : undefined}
        >
          <Tooltip title={!canExpand ? '暂无容器' : expanded ? '收起容器' : '展开容器'}>
            <Button
              className="project-expand"
              type="text"
              size="small"
              icon={<CaretRightOutlined />}
              aria-label={`${expanded ? '收起' : '展开'} ${project.name}`}
              aria-expanded={expanded}
              disabled={!canExpand}
              onClick={toggleExpand}
            />
          </Tooltip>
          <StateBadge state={project.status} />
          <div className="project-card__identity">
            <Tooltip title={project.name}><strong>{project.name}</strong></Tooltip>
            <span>{project.discoverySource}</span>
          </div>
          {updateAvailable ? <span className="project-card__update">有更新{project.updateCount > 1 ? ` (${project.updateCount})` : ''}</span> : null}
        </div>
        <div className="project-card__metrics">
          <span><small>CPU</small>{formatPercent(project.cpuPercent)}</span>
          <i />
          <span><small>内存</small>{formatBytes(project.memoryBytes)}</span>
        </div>
        <div className="project-card__actions">
          {running ? (
            <Popconfirm title={`停止 ${project.name}？`} description={`这将停止该项目的 ${project.total} 个容器。`} okText="停止" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void onAction(project, 'stop')}>
              <Tooltip title="停止"><Button aria-label={`停止 ${project.name}`} danger size="small" icon={<PauseOutlined />} loading={busyKeys.has(`${project.key}:stop`)} /></Tooltip>
            </Popconfirm>
          ) : (
            <Tooltip title="启动"><Button className="action-start" aria-label={`启动 ${project.name}`} size="small" icon={<PlayCircleOutlined />} loading={busyKeys.has(`${project.key}:start`)} onClick={() => void onAction(project, 'start')} /></Tooltip>
          )}
          <Tooltip title="重启"><Button aria-label={`重启 ${project.name}`} size="small" icon={<SyncOutlined />} loading={busyKeys.has(`${project.key}:restart`)} onClick={() => void onAction(project, 'restart')} /></Tooltip>
          <Tooltip title="更新"><Button className={updateAvailable ? 'action-update' : ''} aria-label={`更新 ${project.name}`} size="small" icon={<UploadOutlined />} onClick={() => onUpdate(project)} /></Tooltip>
          <Tooltip title="编辑"><Button aria-label={`编辑 ${project.name}`} size="small" icon={<EditOutlined />} disabled={!project.editable} onClick={() => onEdit(project)} /></Tooltip>
          <Tooltip title="日志"><Button aria-label={`日志 ${project.name}`} size="small" icon={<FileTextOutlined />} onClick={() => onLogs(project)} /></Tooltip>
          <Dropdown trigger={['click']} menu={{ items: moreItems }}>
            <Button aria-label={`更多 ${project.name}`} size="small" icon={<MoreOutlined />} />
          </Dropdown>
        </div>
      </div>
      {expanded ? (
        <div className="project-card__containers">
          <ContainerSubtable
            project={project}
            onLogs={(container) => container.service ? onLogs(project, container.service) : onContainerLogs(container)}
            onUpdateService={(service) => onUpdate(project, service)}
          />
        </div>
      ) : null}
      {accessOpen ? <WebAccessModal project={project} onClose={() => setAccessOpen(false)} onSaved={async () => { await onRefresh() }} /> : null}
    </article>
  )
}

function ComposeToolbar({ query, status, sort, loading, checkingUpdates, lastCheckedAt, updatableCount, onQuery, onStatus, onSort, onCheckUpdates, onOpenBatchUpdate, onRefresh, onCreate }: {
  query: string
  status: string
  sort: ProjectSort
  loading: boolean
  checkingUpdates: boolean
  lastCheckedAt?: string
  updatableCount: number
  onQuery: (value: string) => void
  onStatus: (value: string) => void
  onSort: (value: ProjectSort) => void
  onCheckUpdates: () => Promise<void>
  onOpenBatchUpdate: () => void
  onRefresh: () => Promise<unknown>
  onCreate: () => void
}) {
  const checkTooltip = checkingUpdates
    ? '正在检查镜像更新…'
    : lastCheckedAt
      ? `立即检查镜像更新（上次检查：${formatDate(lastCheckedAt)}）`
      : '立即检查镜像更新（只检查，不自动升级）'

  return (
    <div className="compose-heading-actions">
      <Input allowClear className="search-input" prefix={<SearchOutlined />} placeholder="搜索项目名称" value={query} onChange={(event) => onQuery(event.target.value)} />
      <Select aria-label="项目状态" value={status} onChange={onStatus} options={[{ value: 'all', label: '全部状态' }, { value: 'running', label: '运行中' }, { value: 'stopped', label: '已停止' }, { value: 'degraded', label: '异常' }, { value: 'updates', label: '有更新' }]} />
      <Select<ProjectSort> aria-label="项目排序" value={sort} onChange={onSort} options={PROJECT_SORT_OPTIONS.map((option) => ({ ...option, label: `排序：${option.label}` }))} />
      {updatableCount > 0 ? (
        <Button icon={<UploadOutlined />} onClick={onOpenBatchUpdate}>批量更新 ({updatableCount})</Button>
      ) : null}
      <Tooltip title={checkTooltip}>
        <Button aria-label="检查镜像更新" icon={<CloudSyncOutlined />} loading={checkingUpdates} onClick={() => void onCheckUpdates()} />
      </Tooltip>
      <Tooltip title="刷新">
        <Button aria-label="刷新 Compose 项目" icon={<ReloadOutlined />} onClick={() => void onRefresh()} loading={loading} />
      </Tooltip>
      <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>新建 Compose</Button>
    </div>
  )
}

export function ComposePage({ onOpenProgress }: { onOpenProgress?: () => void }) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [sort, setSort] = useState<ProjectSort>('issues')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PROJECT_PAGE_SIZE)
  const [editorProject, setEditorProject] = useState<Project>()
  const [logsTarget, setLogsTarget] = useState<{ project?: Project; container?: Container; service?: string }>()
  const [createOpen, setCreateOpen] = useState(false)
  const [updateTarget, setUpdateTarget] = useState<{ project: Project; service?: string }>()
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchSelected, setBatchSelected] = useState<string[]>([])
  const [batchCleanup, setBatchCleanup] = useState(false)
  const [batchSubmitting, setBatchSubmitting] = useState(false)
  const [removalProject, setRemovalProject] = useState<Project>()
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [checkStatus, setCheckStatus] = useState<UpdateCheckStatus>()
  const { data: projectEnv, error, loading, refresh } = useResource(api.projectsEnvelope, [])
  const { data: allContainers = [], refresh: refreshContainers } = useResource(api.containers, [])
  const [messageApi, contextHolder] = message.useMessage()

  const projects = useMemo(() => projectEnv?.data ?? [], [projectEnv])
  const warning = projectEnv?.warning ?? undefined

  const refreshAll = useCallback(async () => {
    await Promise.all([refresh(), refreshContainers()])
  }, [refresh, refreshContainers])

  useEffect(() => {
    let cancelled = false
    void api.updateCheckStatus().then((value) => {
      if (!cancelled) {
        setCheckStatus(value)
        setCheckingUpdates(value.checking)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [])

  const managedContainerIds = useMemo(() => {
    const ids = new Set<string>()
    for (const project of projects) {
      for (const container of project.containers) ids.add(container.id)
    }
    return ids
  }, [projects])

  const standaloneContainers = useMemo(
    () => allContainers.filter((container) => !managedContainerIds.has(container.id)),
    [allContainers, managedContainerIds],
  )

  const filtered = useMemo(() => sortProjects(projects.filter((project) => {
    const matchesText = project.name.toLowerCase().includes(query.trim().toLowerCase())
    const matchesStatus = status === 'all'
      || project.status === status
      || (status === 'stopped' && project.status === 'not-running')
      || (status === 'updates' && project.updateStatus === 'available')
    return matchesText && matchesStatus
  }), sort), [projects, query, status, sort])
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
  const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize)

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    setBusyKeys((prev) => new Set(prev).add(key))
    try {
      await fn()
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const runAction = async (project: Project, action: string) => {
    await withBusy(`${project.key}:${action}`, async () => {
      try {
        await api.projectAction(project.key, action)
        messageApi.success(`${project.name} 操作已完成`)
        await refreshAll()
        notifySystemRefresh()
      } catch (reason) {
        messageApi.error(reason instanceof Error ? reason.message : '操作失败')
      }
    })
  }

  const runStandaloneAction = async (container: Container, action: string) => {
    await withBusy(`container:${container.id}:${action}`, async () => {
      try {
        await api.containerAction(container.id, action)
        messageApi.success(`${container.name} 操作已完成`)
        await refreshAll()
        notifySystemRefresh()
      } catch (reason) {
        messageApi.error(reason instanceof Error ? reason.message : '容器操作失败')
      }
    })
  }

  const updatableProjects = useMemo(
    () => projects.filter((project) => project.updateStatus === 'available' && project.editable),
    [projects],
  )

  const handleUpdateStarted = (projectName: string, service = '') => {
    messageApi.success({
      content: (
        <span>
          {projectName}{service ? ` (${service})` : ''} 已开始更新
          {onOpenProgress ? <Button type="link" size="small" onClick={onOpenProgress}>查看进度</Button> : '，请在左侧“更新进度”查看'}
        </span>
      ),
      duration: 5,
    })
  }

  const openBatchModal = () => {
    setBatchSelected(updatableProjects.map((project) => project.key))
    setBatchCleanup(false)
    setBatchOpen(true)
  }

  const submitBatchUpdate = async () => {
    if (!batchSelected.length) return
    setBatchSubmitting(true)
    try {
      const tasks = await api.runBatchUpdate(batchSelected, batchCleanup)
      setBatchOpen(false)
      messageApi.success({
        content: (
          <span>
            已将 {tasks.length} 个项目加入串行更新队列
            {onOpenProgress ? <Button type="link" size="small" onClick={onOpenProgress}>查看进度</Button> : null}
          </span>
        ),
        duration: 5,
      })
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '批量更新启动失败')
    } finally {
      setBatchSubmitting(false)
    }
  }

  const triggerUpdateCheck = async () => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      const result = await api.checkImageUpdates()
      setCheckStatus(result.status)
      messageApi.success(`镜像检查完成：发现 ${result.available} 个可更新，${result.current} 个最新`)
      await refreshAll()
      notifySystemRefresh()
    } catch (reason) {
      if (reason instanceof APIError && reason.code === 'UPDATE_CHECK_RUNNING') {
        messageApi.info('镜像更新检查正在后台进行中，请稍候刷新')
      } else {
        messageApi.error(reason instanceof Error ? reason.message : '更新检查失败')
      }
    } finally {
      setCheckingUpdates(false)
    }
  }

  const standaloneColumns: ColumnsType<Container> = [
    { title: '容器名称', dataIndex: 'name', width: 200, render: (value) => <strong>{value}</strong> },
    { title: '状态', dataIndex: 'state', width: 68, align: 'center', render: (value) => <StateBadge state={value} /> },
    { title: '镜像', dataIndex: 'image', ellipsis: true },
    { title: '端口', dataIndex: 'ports', width: 150, ellipsis: true, render: formatPorts },
    { title: 'CPU', dataIndex: 'cpuPercent', width: 82, render: formatPercent },
    { title: '内存', dataIndex: 'memoryBytes', width: 92, render: formatBytes },
    {
      title: '操作',
      width: 150,
      render: (_, container) => {
        const isRunning = container.state === 'running'
        return (
          <div className="standalone-actions">
            {isRunning ? (
              <Popconfirm title={`停止容器 ${container.name}？`} okText="停止" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void runStandaloneAction(container, 'stop')}>
                <Tooltip title="停止"><Button danger size="small" type="text" icon={<PauseOutlined />} loading={busyKeys.has(`container:${container.id}:stop`)} /></Tooltip>
              </Popconfirm>
            ) : (
              <Tooltip title="启动"><Button size="small" type="text" icon={<PlayCircleOutlined />} loading={busyKeys.has(`container:${container.id}:start`)} onClick={() => void runStandaloneAction(container, 'start')} /></Tooltip>
            )}
            <Tooltip title="重启"><Button size="small" type="text" icon={<SyncOutlined />} loading={busyKeys.has(`container:${container.id}:restart`)} onClick={() => void runStandaloneAction(container, 'restart')} /></Tooltip>
            <Button size="small" type="link" icon={<FileTextOutlined />} onClick={() => setLogsTarget({ container })}>日志</Button>
          </div>
        )
      },
    },
  ]

  const initialLoading = loading && !projectEnv

  return (
    <section className="page compose-page">
      {contextHolder}
      <PageHeader
        title="Compose 项目"
        action={
          <ComposeToolbar
            query={query}
            status={status}
            sort={sort}
            loading={loading}
            checkingUpdates={checkingUpdates}
            lastCheckedAt={checkStatus?.lastCheckedAt}
            updatableCount={updatableProjects.length}
            onQuery={(value) => { setQuery(value); setPage(1) }}
            onStatus={(value) => { setStatus(value); setPage(1) }}
            onSort={(value) => { setSort(value); setPage(1) }}
            onCheckUpdates={triggerUpdateCheck}
            onOpenBatchUpdate={openBatchModal}
            onRefresh={refreshAll}
            onCreate={() => setCreateOpen(true)}
          />
        }
      />
      {error ? <Alert className="inline-alert" type="warning" showIcon title="无法读取 Docker 数据" description={error.message} action={<Button size="small" onClick={() => void refreshAll()}>重试</Button>} /> : null}
      {!error && warning ? <Alert className="inline-alert" type="warning" showIcon title="部分数据不可用" description={warning} /> : null}
      <Spin spinning={loading}>
        {visible.length ? (
          <div className="compose-project-grid">
            {visible.map((project) => (
              <ProjectCard
                key={project.key}
                project={project}
                busyKeys={busyKeys}
                onAction={runAction}
                onUpdate={(targetProject, targetService) => setUpdateTarget({ project: targetProject, service: targetService })}
                onEdit={setEditorProject}
                onLogs={(targetProject, targetService) => setLogsTarget({ project: targetProject, service: targetService })}
                onContainerLogs={(container) => setLogsTarget({ container })}
                onDelete={setRemovalProject}
                onRefresh={refreshAll}
              />
            ))}
          </div>
        ) : initialLoading ? (
          <div className="compose-empty" />
        ) : (
          <Empty className="compose-empty" description="没有符合条件的 Compose 项目" />
        )}
      </Spin>
      {filtered.length > 20 ? (
        <Pagination
          className="project-pagination"
          current={currentPage}
          pageSize={pageSize}
          total={filtered.length}
          showSizeChanger
          pageSizeOptions={[20, 30, 40, 50]}
          showTotal={(total) => `共 ${total} 项`}
          onChange={(nextPage, nextPageSize) => {
            setPage(nextPageSize === pageSize ? nextPage : 1)
            setPageSize(nextPageSize)
          }}
        />
      ) : null}

      {standaloneContainers.length > 0 ? (
        <Collapse
          className="standalone-collapse"
          size="small"
          items={[{
            key: 'standalone',
            label: <span>独立 / 非 Compose 容器 <Tag style={{ marginLeft: 6 }}>{standaloneContainers.length}</Tag></span>,
            children: (
              <Table<Container>
                className="dense-table"
                rowKey="id"
                size="small"
                columns={standaloneColumns}
                dataSource={standaloneContainers}
                pagination={standaloneContainers.length > 15 ? { pageSize: 15, showTotal: (total) => `共 ${total} 个容器` } : false}
              />
            ),
          }]}
        />
      ) : null}

      <ComposeEditorDrawer project={editorProject} open={Boolean(editorProject)} onClose={() => setEditorProject(undefined)} onSaved={refreshAll} />
      <LogsDrawer
        project={logsTarget?.project}
        container={logsTarget?.container}
        initialService={logsTarget?.service ?? ''}
        open={Boolean(logsTarget)}
        onClose={() => setLogsTarget(undefined)}
      />
      <CreateComposeModal open={createOpen} onClose={() => setCreateOpen(false)} onCreated={refreshAll} />
      {updateTarget ? (
        <UpdateProjectModal
          project={updateTarget.project}
          targetService={updateTarget.service}
          onClose={() => setUpdateTarget(undefined)}
          onStarted={handleUpdateStarted}
        />
      ) : null}
      <Modal
        open={batchOpen}
        title="批量更新项目"
        okText={`加入队列 (${batchSelected.length})`}
        cancelText="取消"
        confirmLoading={batchSubmitting}
        okButtonProps={{ disabled: batchSelected.length === 0 }}
        cancelButtonProps={{ disabled: batchSubmitting }}
        closable={!batchSubmitting}
        maskClosable={!batchSubmitting}
        onOk={() => void submitBatchUpdate()}
        onCancel={() => { if (!batchSubmitting) setBatchOpen(false) }}
      >
        <Typography.Paragraph type="secondary">
          所选项目将按队列<strong>逐个串行</strong>下载镜像并重建容器，避免同时拉取占用过高内存与带宽；随时可在“更新进度”页单独取消。
        </Typography.Paragraph>
        <div className="batch-update-list">
          <Checkbox.Group
            value={batchSelected}
            onChange={(values) => setBatchSelected(values.map(String))}
            options={updatableProjects.map((project) => ({
              value: project.key,
              label: `${project.name}${project.updateCount > 1 ? ` (${project.updateCount} 个镜像)` : ''}`,
            }))}
          />
        </div>
        <Checkbox checked={batchCleanup} onChange={(event) => setBatchCleanup(event.target.checked)}>
          每个项目更新成功后自动清理本次替换下的无引用旧镜像
        </Checkbox>
      </Modal>
      {removalProject ? <DeleteProjectModal project={removalProject} onClose={() => setRemovalProject(undefined)} onDeleted={refreshAll} /> : null}
    </section>
  )
}

function ContainerSubtable({
  project,
  onLogs,
  onUpdateService,
}: {
  project: Project
  onLogs: (container: Container) => void
  onUpdateService: (service: string) => void
}) {
  const columns: ColumnsType<Container> = [
    { title: '容器名称', dataIndex: 'name', width: 180, render: (value) => <strong>{value}</strong> },
    { title: '状态', dataIndex: 'state', width: 68, align: 'center', render: (value) => <StateBadge state={value} /> },
    { title: '镜像', dataIndex: 'image', ellipsis: true },
    { title: '端口', dataIndex: 'ports', width: 140, ellipsis: true, render: formatPorts },
    { title: 'CPU', dataIndex: 'cpuPercent', width: 82, render: formatPercent },
    { title: '内存', dataIndex: 'memoryBytes', width: 92, render: formatBytes },
    { title: '创建时间', dataIndex: 'createdAt', width: 120, render: formatDate },
    {
      title: '操作',
      width: 138,
      render: (_, container) => (
        <div className="subtable-actions">
          <Button size="small" type="link" icon={<FileTextOutlined />} onClick={() => onLogs(container)}>日志</Button>
          {container.service && container.updateStatus === 'available' ? (
            <Button size="small" type="link" icon={<UploadOutlined />} onClick={() => onUpdateService(container.service!)}>更新</Button>
          ) : null}
        </div>
      ),
    },
  ]
  return <Table<Container> className="subtable" rowKey="id" size="small" columns={columns} dataSource={project.containers} pagination={false} />
}
