import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { CheckCircleOutlined, ClockCircleOutlined, DiffOutlined, EyeOutlined, SaveOutlined } from '@ant-design/icons'
import { Alert, Button, Drawer, List, Modal, Popconfirm, Skeleton, Space, Tabs, Tag, Typography, message } from 'antd'
import { parse } from 'yaml'
import { api, notifySystemRefresh } from '../../api/client'
import type { ComposeFile, ComposeVersion, ComposeVersionContent, Project } from '../../types'
import { formatDate } from '../../utils/format'

const MonacoEditor = lazy(() => import('./MonacoEditor'))

function DiffViewer({ diff }: { diff: string }) {
  if (!diff) return <div className="empty-hint">修改后点击“校验并查看 Diff”。</div>
  const lines = diff.split('\n')
  return (
    <pre className="diff-view">
      {lines.map((line, index) => {
        let cls = 'diff-line'
        if (line.startsWith('+++') || line.startsWith('---')) cls += ' diff-line--meta'
        else if (line.startsWith('@@')) cls += ' diff-line--hunk'
        else if (line.startsWith('+')) cls += ' diff-line--add'
        else if (line.startsWith('-')) cls += ' diff-line--del'
        return <div key={index} className={cls}>{line || ' '}</div>
      })}
    </pre>
  )
}

export function ComposeEditorDrawer({ project, open, onClose, onSaved }: { project?: Project; open: boolean; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const [file, setFile] = useState<ComposeFile>()
  const [content, setContent] = useState('')
  const [validatedContent, setValidatedContent] = useState<string | null>(null)
  const [diff, setDiff] = useState('')
  const [activeTab, setActiveTab] = useState('source')
  const [versions, setVersions] = useState<ComposeVersion[]>([])
  const [previewVersion, setPreviewVersion] = useState<ComposeVersionContent>()
  const [previewLoading, setPreviewLoading] = useState(false)
  const [loading, setLoading] = useState(false)
  const [validating, setValidating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [messageApi, contextHolder] = message.useMessage()
  const validateSeq = useRef(0)

  const dirty = file !== undefined && content !== file.content
  const canSave = validatedContent !== null && validatedContent === content && dirty

  useEffect(() => {
    if (!open || !project) return
    let cancelled = false
    setLoading(true)
    setError('')
    setDiff('')
    setValidatedContent(null)
    setActiveTab('source')
    setPreviewVersion(undefined)
    setFile(undefined)
    setContent('')
    setVersions([])
    void Promise.all([api.file(project.key), api.versions(project.key)]).then(([loadedFile, loadedVersions]) => {
      if (cancelled) return
      setFile(loadedFile)
      setContent(loadedFile.content)
      setVersions(loadedVersions ?? [])
    }).catch((reason: Error) => {
      if (!cancelled) setError(reason.message)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [open, project])

  const validate = async () => {
    if (!project) return
    const snapshot = content
    const seq = ++validateSeq.current
    setValidating(true)
    setError('')
    try {
      parse(snapshot)
      const result = await api.validateFile(project.key, snapshot)
      if (seq !== validateSeq.current) return
      setDiff(result.diff || '没有变更。')
      setValidatedContent(snapshot)
      if (result.diff) setActiveTab('diff')
      messageApi.success('YAML 与 docker compose config 校验通过')
    } catch (reason) {
      if (seq !== validateSeq.current) return
      setDiff('')
      setValidatedContent(null)
      setError(reason instanceof Error ? reason.message : '校验失败')
    } finally {
      if (seq === validateSeq.current) setValidating(false)
    }
  }

  const save = async (apply: boolean) => {
    if (!project || !file || !canSave) return
    setSaving(true)
    setError('')
    try {
      await api.saveFile(project.key, content, file.sha256, apply)
      messageApi.success(apply ? '已备份、保存并应用' : '已备份并保存')
      const [nextFile, nextVersions] = await Promise.all([api.file(project.key), api.versions(project.key)])
      setFile(nextFile)
      setContent(nextFile.content)
      setVersions(nextVersions ?? [])
      setDiff('')
      setValidatedContent(null)
      setActiveTab('source')
      await onSaved()
      notifySystemRefresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const openVersionPreview = async (version: ComposeVersion) => {
    if (!project) return
    setPreviewLoading(true)
    setError('')
    try {
      setPreviewVersion(await api.versionContent(project.key, version.id))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法读取历史版本内容')
    } finally {
      setPreviewLoading(false)
    }
  }

  const restore = async (version: ComposeVersion, apply: boolean) => {
    if (!project || !file || saving) return
    setSaving(true)
    setError('')
    try {
      await api.restore(project.key, version.id, file.sha256, apply)
      messageApi.success(apply ? '历史版本已恢复并应用，当前版本已先备份' : '历史版本已恢复，当前版本已先备份')
      const [nextFile, nextVersions] = await Promise.all([api.file(project.key), api.versions(project.key)])
      setFile(nextFile)
      setContent(nextFile.content)
      setVersions(nextVersions ?? [])
      setDiff('')
      setValidatedContent(null)
      setPreviewVersion(undefined)
      await onSaved()
      notifySystemRefresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '恢复失败')
    } finally {
      setSaving(false)
    }
  }

  const handleClose = () => {
    if (saving || validating) return
    if (dirty) {
      Modal.confirm({
        title: '放弃未保存的修改？',
        content: '当前 Compose 文件有尚未保存的更改，关闭后将丢失这些编辑内容。',
        okText: '放弃修改',
        okButtonProps: { danger: true },
        cancelText: '继续编辑',
        onOk: onClose,
      })
      return
    }
    onClose()
  }

  const handleEditorShortcut = () => {
    if (saving || validating) return
    if (canSave) void save(false)
    else void validate()
  }

  return (
    <Drawer
      className="editor-drawer"
      width="min(1120px, 94vw)"
      open={open}
      onClose={handleClose}
      closable={!saving && !validating}
      maskClosable={!saving && !validating}
      keyboard={!saving && !validating}
      destroyOnHidden
      title={<div><strong>编辑 {project?.name}</strong>{dirty ? <Tag color="gold" style={{ marginLeft: 8 }}>未保存</Tag> : null}<Typography.Text type="secondary" className="drawer-path">{file?.path}</Typography.Text></div>}
      extra={
        <Space>
          <Button icon={<CheckCircleOutlined />} loading={validating} disabled={saving || loading || !file} onClick={() => void validate()}>校验并查看 Diff</Button>
          <Button icon={<SaveOutlined />} disabled={!canSave || validating} loading={saving} onClick={() => void save(false)}>仅保存</Button>
          <Popconfirm title="保存并应用？" description="保存前会创建备份，随后执行 docker compose up -d。" onConfirm={() => void save(true)}>
            <Button type="primary" icon={<SaveOutlined />} disabled={!canSave || validating} loading={saving}>保存并应用</Button>
          </Popconfirm>
        </Space>
      }
    >
      {contextHolder}
      {error ? <Alert className="inline-alert" showIcon type="error" title="操作未执行" description={error} closable onClose={() => setError('')} /> : null}
      {loading ? <Skeleton active /> : (
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: 'source',
              label: '源码',
              children: (
                <Suspense fallback={<Skeleton active />}>
                  <MonacoEditor
                    value={content}
                    readOnly={saving}
                    onSave={handleEditorShortcut}
                    onChange={(value) => {
                      setContent(value)
                      setDiff('')
                      setValidatedContent(null)
                    }}
                  />
                </Suspense>
              ),
            },
            {
              key: 'diff',
              label: <span><DiffOutlined /> Diff</span>,
              children: <DiffViewer diff={diff} />,
            },
            {
              key: 'history',
              label: <span><ClockCircleOutlined /> 历史版本{versions.length ? ` (${versions.length})` : ''}</span>,
              children: (
                <div className="version-history">
                  <List
                    size="small"
                    dataSource={versions}
                    locale={{ emptyText: '暂无历史版本' }}
                    renderItem={(version) => (
                      <List.Item
                        actions={[
                          <Button key="preview" type="link" size="small" icon={<EyeOutlined />} loading={previewLoading} disabled={saving} onClick={() => void openVersionPreview(version)}>预览对比</Button>,
                          <Popconfirm key="restore" title="恢复这个版本？" description="恢复前会先备份当前文件。" onConfirm={() => void restore(version, false)}>
                            <Button type="link" size="small" disabled={saving}>仅恢复</Button>
                          </Popconfirm>,
                          <Popconfirm key="restore-apply" title="恢复并立即应用？" description="恢复前先备份当前文件，随后执行 docker compose up -d。" onConfirm={() => void restore(version, true)}>
                            <Button type="link" size="small" disabled={saving}>恢复并应用</Button>
                          </Popconfirm>,
                        ]}
                      >
                        <List.Item.Meta
                          title={formatDate(version.createdAt)}
                          description={<Space><Tag>{version.sha256.slice(0, 12)}</Tag><Typography.Text type="secondary">{version.filePath}</Typography.Text></Space>}
                        />
                      </List.Item>
                    )}
                  />
                  {previewVersion ? (
                    <div className="version-preview">
                      <div className="version-preview__bar">
                        <strong>历史版本对比（{formatDate(previewVersion.version.createdAt)} · {previewVersion.version.sha256.slice(0, 12)}）</strong>
                        <Space>
                          <Popconfirm title="恢复此历史版本？" description="恢复前会先备份当前版本。" onConfirm={() => void restore(previewVersion.version, false)}>
                            <Button size="small" disabled={saving}>仅恢复</Button>
                          </Popconfirm>
                          <Button size="small" onClick={() => setPreviewVersion(undefined)}>收起预览</Button>
                        </Space>
                      </div>
                      <Tabs
                        size="small"
                        items={[
                          { key: 'diff', label: '与当前文件差异', children: <DiffViewer diff={previewVersion.diff || '与当前文件内容一致。'} /> },
                          { key: 'raw', label: '历史源码', children: <pre className="log-view">{previewVersion.content}</pre> },
                        ]}
                      />
                    </div>
                  ) : null}
                </div>
              ),
            },
          ]}
        />
      )}
    </Drawer>
  )
}
