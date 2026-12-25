import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Alert, Form, Input, Modal, Select, Skeleton, Space, Switch, Typography, message } from 'antd'
import { api, notifySystemRefresh } from '../../api/client'
import type { CreatedProject, WorkspaceRoot } from '../../types'

const MonacoEditor = lazy(() => import('./MonacoEditor'))

const TEMPLATES: Record<string, { label: string; content: string }> = {
  web: {
    label: '单服务 Web（Nginx）',
    content: `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8080:80"
`,
  },
  appData: {
    label: '应用 + 本地数据卷',
    content: `services:
  app:
    image: alpine:latest
    restart: unless-stopped
    environment:
      TZ: Asia/Shanghai
    volumes:
      - ./data:/data
`,
  },
  webWithDb: {
    label: 'Web + PostgreSQL',
    content: `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8080:80"
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_PASSWORD: change-me
    volumes:
      - ./pgdata:/var/lib/postgresql/data
`,
  },
}

type CreateValues = {
  rootId?: number
  name: string
  directory: string
  apply: boolean
}

export function CreateComposeModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (project: CreatedProject) => Promise<unknown> }) {
  const [form] = Form.useForm<CreateValues>()
  const [roots, setRoots] = useState<WorkspaceRoot[]>([])
  const [templateKey, setTemplateKey] = useState('web')
  const [content, setContent] = useState(TEMPLATES.web.content)
  const [loadingRoots, setLoadingRoots] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const directoryTouchedRef = useRef(false)
  const [messageApi, contextHolder] = message.useMessage()

  useEffect(() => {
    if (!open) return
    let cancelled = false
    directoryTouchedRef.current = false
    setError('')
    setTemplateKey('web')
    setContent(TEMPLATES.web.content)
    setLoadingRoots(true)
    void api.workspaceRoots().then((items) => {
      if (cancelled) return
      setRoots(items)
      form.setFieldsValue({ rootId: items[0]?.id })
    }).catch((reason) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : '无法读取 Compose 根目录')
    }).finally(() => {
      if (!cancelled) setLoadingRoots(false)
    })
    return () => { cancelled = true }
  }, [form, open])

  const handleClose = () => {
    if (creating) return
    form.resetFields()
    setContent(TEMPLATES.web.content)
    setError('')
    onClose()
  }

  const create = async () => {
    setError('')
    let values: CreateValues
    try { values = await form.validateFields() } catch { return }
    if (values.rootId === undefined) {
      setError('未找到可用的 Compose 根目录，请先在设置中配置')
      return
    }
    setCreating(true)
    try {
      const project = await api.createProject(values.rootId, values.directory, values.name, content, values.apply)
      messageApi.success(values.apply ? '项目已创建并启动' : '项目已创建')
      await onCreated(project)
      notifySystemRefresh()
      form.resetFields()
      setContent(TEMPLATES.web.content)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建失败')
    } finally { setCreating(false) }
  }

  return (
    <Modal
      width="min(980px, 94vw)"
      open={open}
      title="新建 Compose 项目"
      okText="创建项目"
      cancelText="取消"
      confirmLoading={creating}
      okButtonProps={{ disabled: loadingRoots || roots.length === 0 }}
      cancelButtonProps={{ disabled: creating }}
      closable={!creating}
      maskClosable={!creating}
      keyboard={!creating}
      onOk={() => void create()}
      onCancel={handleClose}
      destroyOnHidden
    >
      {contextHolder}
      {error ? <Alert className="inline-alert" type="error" showIcon title="无法创建项目" description={error} /> : null}
      {!loadingRoots && roots.length === 0 ? <Alert className="inline-alert" type="warning" showIcon title="尚未配置可用的 Compose 根目录" description="请先在设置页确认 Compose 扫描目录挂载正确。" /> : null}
      <Form<CreateValues> form={form} layout="vertical" initialValues={{ name: '', directory: '', apply: false }} disabled={loadingRoots || creating}>
        <div className="create-compose-fields">
          <Form.Item label="保存位置" name="rootId" rules={[{ required: true, message: '请选择保存位置' }]}>
            <Select loading={loadingRoots} placeholder="选择根目录" options={roots.map((root) => ({ value: root.id, label: `${root.name}（${root.path}）` }))} />
          </Form.Item>
          <Form.Item label="项目名称" name="name" rules={[{ required: true, message: '请输入项目名称' }, { pattern: /^[a-z0-9][a-z0-9_.-]{0,127}$/, message: '仅使用小写字母、数字、点、下划线或短横线' }]}>
            <Input
              placeholder="例如：my-app"
              onChange={(event) => {
                if (!directoryTouchedRef.current) {
                  form.setFieldValue('directory', event.target.value)
                }
              }}
            />
          </Form.Item>
          <Form.Item label="相对目录" name="directory" rules={[{ required: true, message: '请输入项目目录' }, { validator: (_, value: string) => !value || (!value.startsWith('/') && !value.split(/[\\/]+/).includes('..')) ? Promise.resolve() : Promise.reject(new Error('必须是根目录内的相对路径')) }]}>
            <Input placeholder="例如：my-app 或 media/my-app" onChange={() => { directoryTouchedRef.current = true }} />
          </Form.Item>
          <Form.Item className="create-compose-apply" label="创建后启动" name="apply" valuePropName="checked">
            <Switch checkedChildren="启动" unCheckedChildren="仅保存" />
          </Form.Item>
        </div>
        <div className="create-compose-template-bar">
          <Typography.Text type="secondary" className="create-compose-help">系统会先执行 YAML 与 docker compose config 校验；校验失败不会留下 Compose 文件。项目目录必须不存在，防止覆盖已有数据。</Typography.Text>
          <Space size={6}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>模板</Typography.Text>
            <Select
              aria-label="Compose 模板"
              size="small"
              style={{ width: 170 }}
              value={templateKey}
              options={Object.entries(TEMPLATES).map(([value, item]) => ({ value, label: item.label }))}
              onChange={(value) => {
                setTemplateKey(value)
                setContent(TEMPLATES[value].content)
              }}
            />
          </Space>
        </div>
        <Form.Item label="compose.yaml">
          <div className="create-compose-editor"><Suspense fallback={<Skeleton active />}><MonacoEditor height="380px" readOnly={creating} value={content} onChange={setContent} /></Suspense></div>
        </Form.Item>
      </Form>
    </Modal>
  )
}
