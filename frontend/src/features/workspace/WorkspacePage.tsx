import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EditOutlined, FileOutlined, FolderAddOutlined, FolderOpenOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons'
import { Alert, Breadcrumb, Button, Drawer, Empty, Input, Modal, Select, Skeleton, Space, Table, Tag, Tooltip, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { api, notifySystemRefresh } from '../../api/client'
import { PageHeader } from '../../components/PageHeader'
import type { WorkspaceEntry, WorkspaceFile, WorkspaceRoot } from '../../types'
import { formatBytes, formatDate } from '../../utils/format'

const MonacoEditor = lazy(() => import('../compose/MonacoEditor'))

function joinPath(parent: string, child: string) {
  return parent ? `${parent.replace(/\/$/, '')}/${child}` : child
}

function parentPath(path: string) {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function editorLanguage(path: string) {
  const name = path.toLowerCase()
  if (name.endsWith('.yaml') || name.endsWith('.yml')) return 'yaml'
  if (name.endsWith('.json')) return 'json'
  if (name.endsWith('.ini') || name.endsWith('.conf') || name.endsWith('.cfg') || name.endsWith('.env') || name.endsWith('.toml') || name.endsWith('.properties')) return 'ini'
  return 'plaintext'
}

function isEnvFile(path?: string) {
  if (!path) return false
  const base = path.split('/').pop()?.toLowerCase() ?? ''
  return base === '.env' || base.startsWith('.env.')
}

export function WorkspacePage() {
  const [roots, setRoots] = useState<WorkspaceRoot[]>([])
  const [rootId, setRootId] = useState<number>()
  const [path, setPath] = useState('')
  const [entries, setEntries] = useState<WorkspaceEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [file, setFile] = useState<WorkspaceFile>()
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [folderOpen, setFolderOpen] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const entriesSeqRef = useRef(0)
  const fileSeqRef = useRef(0)
  const [messageApi, contextHolder] = message.useMessage()

  const dirty = file !== undefined && content !== file.content

  const loadEntries = useCallback(async (nextRoot?: number, nextPath?: string) => {
    const targetRoot = nextRoot ?? rootId
    const targetPath = nextPath ?? path
    if (targetRoot === undefined) {
      setEntries([])
      setLoading(false)
      return
    }
    const seq = ++entriesSeqRef.current
    setLoading(true)
    setError('')
    try {
      const items = await api.workspaceEntries(targetRoot, targetPath)
      if (seq === entriesSeqRef.current) setEntries(items)
    } catch (reason) {
      if (seq === entriesSeqRef.current) setError(reason instanceof Error ? reason.message : '无法读取目录')
    } finally {
      if (seq === entriesSeqRef.current) setLoading(false)
    }
  }, [path, rootId])

  useEffect(() => {
    let cancelled = false
    void api.workspaceRoots().then((items) => {
      if (cancelled) return
      setRoots(items)
      if (items.length === 0) {
        setRootId(undefined)
        setEntries([])
        setLoading(false)
        return
      }
      const first = items[0].id
      setRootId(first)
      return loadEntries(first, '')
    }).catch((reason) => {
      if (!cancelled) {
        setError(reason instanceof Error ? reason.message : '无法读取工作区')
        setLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [])

  const navigate = useCallback((nextPath: string) => {
    setPath(nextPath)
    void loadEntries(rootId, nextPath)
  }, [loadEntries, rootId])

  const openFile = useCallback(async (entry: WorkspaceEntry) => {
    if (rootId === undefined) return
    const seq = ++fileSeqRef.current
    setError('')
    setFileError('')
    setFileLoading(true)
    setFile({ rootId, path: entry.path, content: '', sha256: '' })
    setContent('')
    try {
      const loaded = await api.workspaceFile(rootId, entry.path)
      if (seq !== fileSeqRef.current) return
      setFile(loaded)
      setContent(loaded.content)
    } catch (reason) {
      if (seq !== fileSeqRef.current) return
      setFile(undefined)
      setError(reason instanceof Error ? reason.message : '无法打开文件')
    } finally {
      if (seq === fileSeqRef.current) setFileLoading(false)
    }
  }, [rootId])

  const saveFile = async () => {
    if (!file || !file.sha256 || saving) return
    setSaving(true)
    setFileError('')
    try {
      const saved = await api.saveWorkspaceFile(file.rootId, file.path, content, file.sha256)
      setFile(saved)
      setContent(saved.content)
      messageApi.success('已备份并保存')
      await loadEntries()
      notifySystemRefresh()
    } catch (reason) {
      setFileError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const closeFileDrawer = () => {
    if (saving) return
    if (dirty) {
      Modal.confirm({
        title: '放弃未保存的修改？',
        content: '当前配置文件有尚未保存的更改，关闭后将丢失这些修改。',
        okText: '放弃修改',
        okButtonProps: { danger: true },
        cancelText: '继续编辑',
        onOk: () => { setFile(undefined); setFileError('') },
      })
      return
    }
    setFile(undefined)
    setFileError('')
  }

  const createFolder = async () => {
    if (rootId === undefined) return
    const name = folderName.trim()
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      messageApi.error('请输入不含斜杠的文件夹名称')
      return
    }
    setCreatingFolder(true)
    try {
      await api.createWorkspaceDirectory(rootId, joinPath(path, name))
      messageApi.success('文件夹已创建')
      setFolderName('')
      setFolderOpen(false)
      await loadEntries()
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '创建失败')
    } finally {
      setCreatingFolder(false)
    }
  }

  const columns = useMemo<ColumnsType<WorkspaceEntry>>(() => [
    {
      title: '名称',
      dataIndex: 'name',
      render: (value: string, entry) => (
        <button
          className={`workspace-entry workspace-entry--${entry.kind}${entry.editable ? ' is-editable' : ''}`}
          type="button"
          onClick={() => entry.kind === 'directory' ? navigate(entry.path) : entry.editable ? void openFile(entry) : undefined}
        >
          {entry.kind === 'directory' ? <FolderOpenOutlined /> : <FileOutlined />}
          <span>{value}</span>
          {entry.composeFile ? <Tag color="blue">Compose</Tag> : null}
        </button>
      ),
    },
    { title: '类型', dataIndex: 'kind', width: 90, render: (value: WorkspaceEntry['kind']) => value === 'directory' ? '文件夹' : '文件' },
    { title: '大小', dataIndex: 'size', width: 100, render: (value: number, entry) => entry.kind === 'directory' ? '—' : formatBytes(value) },
    { title: '修改时间', dataIndex: 'modifiedAt', width: 150, render: formatDate },
    {
      title: '操作',
      width: 90,
      align: 'center',
      render: (_, entry) => entry.kind === 'directory'
        ? <Tooltip title="打开"><Button aria-label={`打开 ${entry.name}`} size="small" type="text" icon={<FolderOpenOutlined />} onClick={() => navigate(entry.path)} /></Tooltip>
        : <Tooltip title={entry.editable ? '编辑' : '此文件类型只读'}><Button aria-label={`编辑 ${entry.name}`} size="small" type="text" icon={<EditOutlined />} disabled={!entry.editable} onClick={() => void openFile(entry)} /></Tooltip>,
    },
  ], [navigate, openFile])

  const breadcrumbItems = [
    { title: <button type="button" onClick={() => navigate('')}>根目录</button> },
    ...path.split('/').filter(Boolean).map((part, index, parts) => ({
      title: <button type="button" onClick={() => navigate(parts.slice(0, index + 1).join('/'))}>{part}</button>,
    })),
  ]
  const selectedRoot = roots.find((root) => root.id === rootId)

  return (
    <section className="page workspace-page">
      {contextHolder}
      <PageHeader
        title="Docker 根目录"
        description="浏览并编辑已挂载的 Docker 与 Compose 项目文件；所有路径都限制在允许的根目录内。"
        action={
          <Space>
            <Button icon={<FolderAddOutlined />} disabled={rootId === undefined} onClick={() => setFolderOpen(true)}>新建文件夹</Button>
            <Button icon={<ReloadOutlined />} onClick={() => void loadEntries()} loading={loading}>刷新</Button>
          </Space>
        }
      />
      {error ? <Alert className="inline-alert" type="error" showIcon title="文件操作失败" description={error} closable onClose={() => setError('')} /> : null}
      <div className="workspace-toolbar">
        <Select
          aria-label="Compose 根目录"
          placeholder="暂无可用根目录"
          value={rootId}
          disabled={roots.length === 0}
          options={roots.map((root) => ({ value: root.id, label: `${root.name}（${root.path}）` }))}
          onChange={(value) => { setRootId(value); setPath(''); void loadEntries(value, '') }}
        />
        <Breadcrumb items={breadcrumbItems} />
        <Typography.Text type="secondary">NAS 映射目录：{selectedRoot?.path ?? '—'}</Typography.Text>
      </div>
      <Table<WorkspaceEntry>
        className="dense-table workspace-table"
        rowKey="path"
        size="small"
        loading={loading}
        columns={columns}
        dataSource={entries}
        pagination={false}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={roots.length === 0 ? '未配置可用根目录' : '这个目录是空的'} /> }}
      />
      {path ? <Button className="workspace-back" type="link" onClick={() => navigate(parentPath(path))}>返回上一级</Button> : null}

      <Drawer
        className="editor-drawer"
        width="min(1040px, 94vw)"
        open={Boolean(file)}
        onClose={closeFileDrawer}
        closable={!saving}
        maskClosable={!saving}
        keyboard={!saving}
        destroyOnHidden
        title={<div><strong>编辑配置文件</strong>{dirty ? <Tag color="gold" style={{ marginLeft: 8 }}>未保存</Tag> : null}<Typography.Text type="secondary" className="drawer-path">{file?.path}</Typography.Text></div>}
        extra={<Button type="primary" icon={<SaveOutlined />} disabled={fileLoading || !file?.sha256} loading={saving} onClick={() => void saveFile()}>备份并保存</Button>}
      >
        {isEnvFile(file?.path) ? <Alert className="inline-alert" type="warning" showIcon title="敏感配置提醒" description="此环境变量文件可能包含密码、密钥或令牌；请确认周围环境安全，保存前系统会自动备份。" /> : null}
        {fileError ? <Alert className="inline-alert" type="error" showIcon title="保存失败" description={fileError} closable onClose={() => setFileError('')} /> : null}
        {fileLoading ? <Skeleton active /> : (
          <Suspense fallback={<Skeleton active />}>
            <MonacoEditor
              language={file ? editorLanguage(file.path) : 'plaintext'}
              value={content}
              readOnly={saving}
              onSave={() => void saveFile()}
              onChange={setContent}
            />
          </Suspense>
        )}
      </Drawer>

      <Modal
        open={folderOpen}
        title="新建文件夹"
        okText="创建"
        cancelText="取消"
        confirmLoading={creatingFolder}
        cancelButtonProps={{ disabled: creatingFolder }}
        closable={!creatingFolder}
        maskClosable={!creatingFolder}
        keyboard={!creatingFolder}
        onOk={() => void createFolder()}
        onCancel={() => { if (!creatingFolder) { setFolderOpen(false); setFolderName('') } }}
      >
        <Typography.Paragraph type="secondary">将在 {path || '根目录'} 下创建文件夹。</Typography.Paragraph>
        <Input autoFocus value={folderName} placeholder="文件夹名称" onChange={(event) => setFolderName(event.target.value)} onPressEnter={() => void createFolder()} />
      </Modal>
    </section>
  )
}
