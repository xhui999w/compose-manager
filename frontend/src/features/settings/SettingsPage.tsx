import { useEffect, useState } from 'react'
import { Alert, Button, Divider, Form, Input, InputNumber, Radio, Select, Space, Switch, Typography, message } from 'antd'
import { DownloadOutlined, LockOutlined, SaveOutlined } from '@ant-design/icons'
import { api, notifySystemRefresh } from '../../api/client'
import { PageHeader } from '../../components/PageHeader'
import { useResource } from '../../hooks/useResource'
import { safeHttpUrl, storageSet } from '../../utils/format'

type SettingsValues = {
  dockerHost: string
  composeRoots: string
  nasIP: string
  defaultScheme: 'http' | 'https'
  externalURL: string
  proxyURL: string
  operationTimeoutMinutes: number
  density: 'compact' | 'comfortable'
}

type PasswordValues = {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

export function SettingsPage({ dark, onThemeChange }: { dark: boolean; onThemeChange: (dark: boolean) => void }) {
  const [form] = Form.useForm<SettingsValues>()
  const [passwordForm] = Form.useForm<PasswordValues>()
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  const { data, error, loading, refresh } = useResource(api.settings, [])
  const [messageApi, contextHolder] = message.useMessage()

  useEffect(() => {
    if (!data) return
    form.setFieldsValue({
      dockerHost: String(data.dockerHost ?? ''),
      composeRoots: String(data.composeRoots ?? ''),
      nasIP: String(data.nasIP ?? ''),
      defaultScheme: data.defaultScheme === 'https' ? 'https' : 'http',
      externalURL: String(data.externalURL ?? ''),
      proxyURL: String(data.proxyURL ?? ''),
      operationTimeoutMinutes: Number(data.operationTimeoutMinutes ?? 15),
      density: data.density === 'comfortable' ? 'comfortable' : 'compact',
    })
  }, [data, form])

  const save = async (values: SettingsValues) => {
    setSaving(true)
    try {
      await api.putSettings(values)
      storageSet('cm-density', values.density)
      document.documentElement.dataset.density = values.density
      notifySystemRefresh()
      messageApi.success('设置已保存；NAS IP、默认协议、代理、更新超时与紧凑度已立即生效，Docker Socket 与扫描目录需重启容器后生效。')
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const submitPasswordChange = async (values: PasswordValues) => {
    setChangingPassword(true)
    try {
      await api.changePassword(values.currentPassword, values.newPassword)
      passwordForm.resetFields()
      messageApi.success('管理员密码已更新，其他设备上的历史会话已自动注销。')
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '密码修改失败')
    } finally {
      setChangingPassword(false)
    }
  }

  const exportBackup = async () => {
    setExporting(true)
    try {
      const filename = await api.exportComposeArchive()
      messageApi.success(`已开始下载配置备份：${filename}`)
    } catch (reason) {
      messageApi.error(reason instanceof Error ? reason.message : '导出备份失败')
    } finally {
      setExporting(false)
    }
  }

  const checkTime = typeof data?.updateCheckTime === 'string' && data.updateCheckTime ? data.updateCheckTime : '03:00'
  const checkTz = typeof data?.updateCheckTimezone === 'string' && data.updateCheckTimezone ? data.updateCheckTimezone : 'Asia/Shanghai'

  return (
    <section className="page settings-page">
      {contextHolder}
      <PageHeader title="设置" description="保持必要配置简单明确。Docker Socket 拥有极高权限，请勿将面板直接暴露到公网。" />
      {error ? (
        <Alert
          className="inline-alert"
          type="warning"
          showIcon
          title="设置读取失败（已锁定保存，防止覆盖服务端配置）"
          description={error.message}
          action={<Button size="small" onClick={() => void refresh()}>重试</Button>}
        />
      ) : null}

      <Form<SettingsValues>
        form={form}
        layout="horizontal"
        labelCol={{ span: 6 }}
        wrapperCol={{ span: 14 }}
        onFinish={(values) => void save(values)}
        disabled={loading || Boolean(error) || !data}
      >
        <div className="settings-section">
          <h2>Docker 与 Compose</h2>
          <Form.Item label="Docker Socket" name="dockerHost" rules={[{ required: true, message: '请输入 Docker Socket 地址' }]} extra="浏览器不会直接访问该地址；仅后端使用（修改后需重启容器生效）。">
            <Input placeholder="unix:///var/run/docker.sock" />
          </Form.Item>
          <Form.Item label="Compose 扫描目录" name="composeRoots" rules={[{ required: true, message: '请输入 Compose 扫描目录' }]} extra="多个目录用逗号分隔；文件访问严格限制在这些目录内（修改后需重启容器生效）。">
            <Input placeholder="/compose,/volume1/docker" />
          </Form.Item>
          <Form.Item label="NAS 内网 IP" name="nasIP" rules={[{ required: true, message: '请输入有效的 NAS 内网 IP 地址' }]} extra="用于生成内网网页访问地址与端口探测（立即生效）。">
            <Input placeholder="192.168.31.126" />
          </Form.Item>
          <Form.Item label="Compose 配置备份" extra="一键打包下载扫描目录内所有项目的 compose.yaml（.tar.gz），不包含 .env 密钥与应用数据。">
            <Button icon={<DownloadOutlined />} loading={exporting} onClick={() => void exportBackup()}>导出全部 Compose 配置</Button>
          </Form.Item>
        </div>

        <Divider />

        <div className="settings-section">
          <h2>更新与访问</h2>
          <Form.Item label="镜像更新检查">
            <Typography.Text>每天 {checkTime}（{checkTz}）统一自动检查，也可在 Compose 或镜像页手动检查；仅提示结果，升级必须由用户确认。</Typography.Text>
          </Form.Item>
          <Form.Item
            label="检查代理地址"
            name="proxyURL"
            rules={[{ validator: (_, value?: string) => !value || !value.trim() || safeHttpUrl(value.trim()) ? Promise.resolve() : Promise.reject(new Error('请输入完整的 http:// 或 https:// 代理地址')) }]}
            extra="可留空；用于镜像版本检查，例如 http://192.168.31.126:7890。实际镜像下载仍使用 NAS Docker Engine 的代理配置（立即生效）。"
          >
            <Input allowClear placeholder="http://192.168.31.126:7890" />
          </Form.Item>
          <Form.Item label="单阶段更新超时" name="operationTimeoutMinutes" rules={[{ required: true, message: '请输入超时时间' }]} extra="下载镜像和重建容器分别计时；建议 15～30 分钟（立即生效）。">
            <InputNumber min={2} max={60} precision={0} suffix="分钟" style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="默认协议" name="defaultScheme">
            <Select options={[{ value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }]} />
          </Form.Item>
          <Form.Item
            label="默认外网 URL"
            name="externalURL"
            rules={[{ validator: (_, value?: string) => !value || !value.trim() || safeHttpUrl(value.trim()) ? Promise.resolve() : Promise.reject(new Error('仅允许 http:// 或 https:// 地址')) }]}
            extra="第一版支持手动 URL；不会调用 UGREENlink 未公开 API。"
          >
            <Input allowClear placeholder="https://nas.example.com" />
          </Form.Item>
        </div>

        <Divider />

        <div className="settings-section">
          <h2>界面</h2>
          <Form.Item label="页面紧凑度" name="density">
            <Radio.Group options={[{ value: 'compact', label: '紧凑' }, { value: 'comfortable', label: '舒适' }]} />
          </Form.Item>
          <Form.Item label="深色主题">
            <Space>
              <Switch checked={dark} onChange={(checked) => { onThemeChange(checked); storageSet('cm-theme', checked ? 'dark' : 'light') }} />
              <Typography.Text type="secondary">{dark ? '深色' : '浅色'}</Typography.Text>
            </Space>
          </Form.Item>
        </div>

        <Form.Item wrapperCol={{ offset: 6, span: 14 }}>
          <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存设置</Button>
        </Form.Item>
      </Form>

      <Form<PasswordValues>
        className="settings-password-form"
        form={passwordForm}
        layout="horizontal"
        labelCol={{ span: 6 }}
        wrapperCol={{ span: 14 }}
        onFinish={(values) => void submitPasswordChange(values)}
      >
        <div className="settings-section">
          <h2>管理员安全</h2>
          <Form.Item label="当前密码" name="currentPassword" rules={[{ required: true, message: '请输入当前密码' }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" placeholder="输入当前管理员密码" />
          </Form.Item>
          <Form.Item label="新密码" name="newPassword" rules={[{ required: true, message: '请输入新密码' }, { min: 12, max: 128, message: '密码长度为 12–128 个字符' }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="new-password" placeholder="至少 12 个字符" />
          </Form.Item>
          <Form.Item
            label="确认新密码"
            name="confirmPassword"
            dependencies={['newPassword']}
            rules={[
              { required: true, message: '请再次输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  return !value || getFieldValue('newPassword') === value ? Promise.resolve() : Promise.reject(new Error('两次输入的新密码不一致'))
                },
              }),
            ]}
          >
            <Input.Password prefix={<LockOutlined />} autoComplete="new-password" placeholder="再次输入新密码" />
          </Form.Item>
        </div>
        <Form.Item wrapperCol={{ offset: 6, span: 14 }}>
          <Button htmlType="submit" icon={<LockOutlined />} loading={changingPassword}>修改管理员密码</Button>
        </Form.Item>
      </Form>
    </section>
  )
}
