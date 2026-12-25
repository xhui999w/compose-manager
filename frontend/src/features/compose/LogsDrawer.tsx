import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Drawer, Input, Select, Skeleton, Space, Switch, message } from 'antd'
import { CopyOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { api } from '../../api/client'
import type { Container, Project } from '../../types'

const TAIL_OPTIONS = [
  { value: 200, label: '最近 200 行' },
  { value: 500, label: '最近 500 行' },
  { value: 1000, label: '最近 1000 行' },
  { value: 2000, label: '最近 2000 行' },
]

export function LogsDrawer({
  project,
  container,
  initialService = '',
  open,
  onClose,
}: {
  project?: Project
  container?: Container
  initialService?: string
  open: boolean
  onClose: () => void
}) {
  const [service, setService] = useState(initialService)
  const [tail, setTail] = useState(500)
  const [keyword, setKeyword] = useState('')
  const [autoScroll, setAutoScroll] = useState(true)
  const [logs, setLogs] = useState('')
  const [loading, setLoading] = useState(false)
  const seqRef = useRef(0)
  const preRef = useRef<HTMLPreElement>(null)
  const [messageApi, contextHolder] = message.useMessage()

  const serviceOptions = useMemo(() => {
    if (!project) return []
    const unique = new Set<string>()
    for (const item of project.containers) {
      if (item.service) unique.add(item.service)
    }
    return [...unique].sort().map((value) => ({ value, label: value }))
  }, [project])

  useEffect(() => {
    if (!open) return
    setService(initialService)
    setKeyword('')
    setLogs('')
  }, [open, project?.key, container?.id, initialService])

  const load = useCallback(async () => {
    if (!open || (!project && !container)) return
    const seq = ++seqRef.current
    setLoading(true)
    try {
      const response = container
        ? await api.containerLogs(container.id, tail)
        : await api.logs(project!.key, service, tail)
      if (seq === seqRef.current) setLogs(response.logs ?? '')
    } catch (reason) {
      if (seq === seqRef.current) setLogs(reason instanceof Error ? reason.message : '日志读取失败')
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [container, open, project, service, tail])

  useEffect(() => {
    void load()
  }, [load])

  const filteredLogs = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    if (!q) return logs
    return logs.split('\n').filter((line) => line.toLowerCase().includes(q)).join('\n')
  }, [keyword, logs])

  useEffect(() => {
    if (autoScroll && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight
    }
  }, [autoScroll, filteredLogs])

  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(filteredLogs || logs)
      messageApi.success('已复制日志到剪贴板')
    } catch {
      messageApi.error('浏览器不支持直接复制，请手动选择文本')
    }
  }

  const title = container ? `${container.name} 日志` : `${project?.name ?? ''} 日志`

  return (
    <Drawer
      width="min(920px, 92vw)"
      open={open}
      onClose={onClose}
      destroyOnHidden
      title={title}
      extra={
        <Space wrap>
          {!container && serviceOptions.length > 0 ? (
            <Select
              aria-label="筛选服务"
              allowClear
              style={{ width: 150 }}
              placeholder="全部服务"
              value={service || undefined}
              onChange={(value) => setService(value ?? '')}
              options={serviceOptions}
            />
          ) : null}
          <Select aria-label="日志行数" style={{ width: 120 }} value={tail} onChange={setTail} options={TAIL_OPTIONS} />
          <Button icon={<CopyOutlined />} disabled={!logs} onClick={() => void copyLogs()}>复制</Button>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
        </Space>
      }
    >
      {contextHolder}
      <div className="log-toolbar">
        <Input
          allowClear
          size="small"
          className="log-toolbar__search"
          prefix={<SearchOutlined />}
          placeholder="过滤日志关键字…"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Space size={6}>
          <span className="log-toolbar__label">自动滚到底部</span>
          <Switch size="small" checked={autoScroll} onChange={setAutoScroll} />
        </Space>
      </div>
      {loading ? <Skeleton active /> : <pre ref={preRef} className="log-view">{filteredLogs || (logs ? '没有匹配的日志行' : '暂无日志')}</pre>}
    </Drawer>
  )
}
