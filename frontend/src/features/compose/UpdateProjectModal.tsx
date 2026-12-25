import { useMemo, useState } from 'react'
import { Alert, Checkbox, Input, Modal, Space, Tag, Typography } from 'antd'
import { api } from '../../api/client'
import type { Project } from '../../types'

type ServiceImageEntry = {
  service: string
  currentImage: string
  updateAvailable: boolean
}

export function UpdateProjectModal({
  project,
  targetService = '',
  onClose,
  onStarted,
}: {
  project: Project
  targetService?: string
  onClose: () => void
  onStarted: (projectName: string, service: string) => void
}) {
  const services = useMemo<ServiceImageEntry[]>(() => {
    const map = new Map<string, ServiceImageEntry>()
    for (const c of project.containers) {
      if (!c.service) continue
      if (targetService && c.service !== targetService) continue
      if (!map.has(c.service)) {
        map.set(c.service, {
          service: c.service,
          currentImage: c.image,
          updateAvailable: c.updateStatus === 'available',
        })
      }
    }
    return [...map.values()].sort((a, b) => a.service.localeCompare(b.service))
  }, [project.containers, targetService])

  const [edits, setEdits] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const item of services) initial[item.service] = item.currentImage
    return initial
  })
  const [showTagEditor, setShowTagEditor] = useState(false)
  const [cleanupOldImages, setCleanupOldImages] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const overrides = useMemo(() => {
    const result: Record<string, string> = {}
    if (!showTagEditor) return result
    for (const item of services) {
      const next = (edits[item.service] ?? '').trim()
      if (next && next !== item.currentImage) {
        result[item.service] = next
      }
    }
    return result
  }, [edits, services, showTagEditor])

  const hasOverrides = Object.keys(overrides).length > 0

  const start = async () => {
    setSubmitting(true)
    setError('')
    try {
      await api.runUpdate(project.key, targetService, {
        imageOverrides: hasOverrides ? overrides : undefined,
        cleanupOldImages,
      })
      onStarted(project.name, targetService)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法开始更新')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open
      width={560}
      title={`更新 ${project.name}${targetService ? ` · ${targetService}` : ''}`}
      okText="开始更新"
      cancelText="取消"
      confirmLoading={submitting}
      cancelButtonProps={{ disabled: submitting }}
      closable={!submitting}
      maskClosable={!submitting}
      keyboard={!submitting}
      onOk={() => void start()}
      onCancel={onClose}
    >
      <Space orientation="vertical" size={12} style={{ width: '100%' }}>
        <Typography.Text type="secondary">
          将执行拉取镜像并重新创建{targetService ? `服务 ${targetService} 的` : '项目'}容器，实时日志可在左侧“更新进度”查看。
        </Typography.Text>
        {error ? <Alert type="error" showIcon title={error} /> : null}

        {project.editable && services.length > 0 ? (
          <div className="update-tag-box">
            <Checkbox checked={showTagEditor} onChange={(event) => setShowTagEditor(event.target.checked)}>
              指定镜像或切换标签（Tag）
            </Checkbox>
            {showTagEditor ? (
              <div className="update-tag-list">
                {services.map((item) => (
                  <div key={item.service} className="update-tag-row">
                    <div className="update-tag-row__label">
                      <strong>{item.service}</strong>
                      {item.updateAvailable ? <Tag color="gold">有更新</Tag> : null}
                    </div>
                    <Input
                      size="small"
                      value={edits[item.service] ?? item.currentImage}
                      placeholder={item.currentImage}
                      onChange={(event) => setEdits((prev) => ({ ...prev, [item.service]: event.target.value }))}
                    />
                  </div>
                ))}
                {hasOverrides ? (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    修改镜像后，系统会先自动备份原 Compose 文件并执行 <code>docker compose config</code> 校验，校验通过后才写入并开始更新。
                  </Typography.Text>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <Checkbox checked={cleanupOldImages} onChange={(event) => setCleanupOldImages(event.target.checked)}>
          更新成功后自动清理本次替换下的旧镜像（仅清理无任何容器和 Compose 引用的镜像）
        </Checkbox>
      </Space>
    </Modal>
  )
}
