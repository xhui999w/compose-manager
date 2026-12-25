import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, LoadingOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons'
import { Alert, Button, Empty, Popconfirm, Progress, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { api, notifySystemRefresh, notifyTasksChanged } from '../../api/client'
import { PageHeader } from '../../components/PageHeader'
import type { UpdateTask } from '../../types'
import { formatDate } from '../../utils/format'

const stageLabels: Record<UpdateTask['stage'], string> = {
  queued: '等待开始',
  pulling: '下载镜像',
  applying: '重建容器',
  checking: '检查状态',
  completed: '更新完成',
  failed: '更新失败',
}

const statusColors: Record<UpdateTask['status'], string> = {
  queued: 'default',
  running: 'processing',
  success: 'success',
  failed: 'error',
}

function taskIcon(status: UpdateTask['status']) {
  if (status === 'running') return <LoadingOutlined spin />
  if (status === 'success') return <CheckCircleOutlined />
  if (status === 'failed') return <CloseCircleOutlined />
  return <ClockCircleOutlined />
}

export function UpdateProgressPage() {
  const [tasks, setTasks] = useState<UpdateTask[]>([])
  const [loading, setLoading] = useState(true)
  const [cancelingId, setCancelingId] = useState('')
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const prevActiveRef = useRef(0)
  const mountedRef = useRef(true)
  const [messageApi, contextHolder] = message.useMessage()

  const fetchTasks = useCallback(async (silent = false) => {
    const seq = ++seqRef.current
    if (!silent) setLoading(true)
    try {
      const next = await api.updateTasks()
      if (!mountedRef.current || seq !== seqRef.current) return 0
      setTasks(next)
      setError('')
      const active = next.filter((task) => task.status === 'queued' || task.status === 'running').length
      if (prevActiveRef.current > 0 && active === 0) {
        notifySystemRefresh()
        notifyTasksChanged()
      }
      prevActiveRef.current = active
      return active
    } catch (reason) {
      if (mountedRef.current && seq === seqRef.current) {
        setError(reason instanceof Error ? reason.message : '更新进度读取失败')
      }
      return 0
    } finally {
      if (mountedRef.current && seq === seqRef.current && !silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    let timer: number | undefined
    const schedule = (activeCount: number) => {
      if (!mountedRef.current) return
      const delay = activeCount > 0 ? 1500 : 10000
      timer = window.setTimeout(async () => {
        if (!mountedRef.current) return
        if (document.hidden) {
          schedule(activeCount)
          return
        }
        const nextActive = await fetchTasks(true)
        schedule(nextActive)
      }, delay)
    }

    void fetchTasks(false).then(schedule)

    const onVisibility = () => {
      if (!document.hidden) {
        if (timer) window.clearTimeout(timer)
        void fetchTasks(true).then(schedule)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      mountedRef.current = false
      if (timer) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [fetchTasks])

  const cancelTask = async (id: string) => {
    setCancelingId(id)
    try {
      await api.cancelUpdateTask(id)
      messageApi.info('已发送取消信号')
      await fetchTasks(true)
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '无法取消任务')
    } finally {
      if (mountedRef.current) setCancelingId('')
    }
  }

  const activeCount = useMemo(() => tasks.filter((task) => task.status === 'queued' || task.status === 'running').length, [tasks])
  const columns: ColumnsType<UpdateTask> = [
    { title: '状态', dataIndex: 'status', width: 96, render: (value: UpdateTask['status'], task) => <Tag icon={taskIcon(value)} color={statusColors[value]}>{stageLabels[task.stage] ?? task.stage}</Tag> },
    { title: 'Compose 项目', dataIndex: 'project', width: 170, render: (value) => <strong>{value}</strong> },
    { title: '服务', dataIndex: 'service', width: 140, render: (value) => value || '全部服务' },
    {
      title: '执行进度',
      dataIndex: 'progress',
      width: 290,
      render: (value: number, task) => (
        <div className="update-progress-cell">
          <Progress percent={value} size="small" status={task.status === 'failed' ? 'exception' : task.status === 'success' ? 'success' : 'active'} />
          <Typography.Text type="secondary">{task.message}</Typography.Text>
        </div>
      ),
    },
    { title: '开始时间', dataIndex: 'createdAt', width: 130, render: formatDate },
    { title: '最后变化', dataIndex: 'updatedAt', width: 130, render: formatDate },
    { title: '错误', dataIndex: 'error', ellipsis: true, render: (value) => value ? <Typography.Text type="danger">{value}</Typography.Text> : '—' },
    {
      title: '操作',
      width: 82,
      render: (_, task) => (task.status === 'queued' || task.status === 'running') ? (
        <Popconfirm title="取消该更新任务？" description="正在运行的镜像拉取或重建会被中止。" okText="取消任务" cancelText="继续等待" okButtonProps={{ danger: true }} onConfirm={() => void cancelTask(task.id)}>
          <Button danger type="link" size="small" icon={<StopOutlined />} loading={cancelingId === task.id}>取消</Button>
        </Popconfirm>
      ) : '—',
    },
  ]

  return (
    <section className="page update-progress-page">
      {contextHolder}
      <PageHeader
        title="更新进度"
        description={activeCount > 0 ? '存在进行中任务，每 1.5 秒自动刷新进度。' : '实时查看镜像下载、容器重建和状态检查；页面空闲时降低轮询频率。'}
        action={<Space><Tag color={activeCount ? 'processing' : 'default'}>{activeCount ? `${activeCount} 个任务进行中` : '当前无进行中任务'}</Tag><Button icon={<ReloadOutlined />} loading={loading} onClick={() => void fetchTasks(false)}>刷新</Button></Space>}
      />
      {error ? <Alert className="inline-alert" type="warning" showIcon title="无法读取更新进度" description={error} /> : null}
      <Table<UpdateTask>
        className="dense-table"
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={tasks}
        loading={loading}
        scroll={{ x: 1160 }}
        pagination={{ pageSize: 20, showTotal: (total) => `共 ${total} 个任务` }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无更新任务；从 Compose 页面点击更新后，会在这里显示实时进度。" /> }}
        expandable={{
          rowExpandable: (task) => (task.output?.length ?? 0) > 0,
          expandedRowRender: (task) => <pre className="update-output">{(task.output ?? []).join('\n')}</pre>,
        }}
      />
    </section>
  )
}
