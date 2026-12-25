import { ReloadOutlined } from '@ant-design/icons'
import { Button, Skeleton, Tooltip } from 'antd'
import type { SystemInfo } from '../types'
import { formatBytes, formatPercent } from '../utils/format'

export function SystemStatusBar({
  data,
  warning,
  error,
  loading,
  onRefresh,
}: {
  data?: SystemInfo
  warning?: string
  error?: Error
  loading: boolean
  onRefresh: () => Promise<unknown>
}) {
  const initialLoading = loading && !data && !error
  const unhealthy = Boolean(error) || (data !== undefined && !data.dockerAvailable)
  const statusDetail = error?.message || warning || (data?.dockerVersion ? `Docker Engine ${data.dockerVersion} · ${data.cpus} CPUs` : '等待连接状态')

  return (
    <header className="system-bar">
      {initialLoading ? <Skeleton.Input active size="small" /> : (
        <div className="system-stats">
          <span>CPU <strong>{formatPercent(data?.cpuPercent)}</strong></span><i />
          <span>RAM <strong>{formatBytes(data?.memoryUsed)} / {formatBytes(data?.memoryTotal)}</strong></span><i />
          <span>Compose <strong>{data?.projects ?? '—'}</strong></span><i />
          <span>容器 <strong>{data?.containersRunning ?? '—'} / {data?.containersTotal ?? '—'}</strong></span><i />
          <span>镜像 <strong>{data?.images ?? '—'}</strong></span><i />
          <span>可清理 <strong>{formatBytes(data?.reclaimableBytes)}</strong></span>
        </div>
      )}
      <div className="system-health">
        <Tooltip title={statusDetail}>
          <span className="system-health__status">
            <span className={`health-dot ${initialLoading ? 'health-dot--loading' : unhealthy ? 'health-dot--error' : ''}`} />
            <span>{initialLoading ? '检查中…' : unhealthy ? 'Docker 未连接' : warning ? '部分异常' : '系统正常'}</span>
          </span>
        </Tooltip>
        <Tooltip title="刷新系统状态">
          <Button aria-label="刷新系统状态" type="text" size="small" icon={<ReloadOutlined spin={loading && Boolean(data)} />} onClick={() => void onRefresh()} />
        </Tooltip>
      </div>
    </header>
  )
}
