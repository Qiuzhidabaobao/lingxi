// 项目属性条 —— 常驻横条：展示并编辑项目属性，支持外部存档文件双向同步。
import { useEffect, useState, type ReactNode } from 'react'
import {
  App as AntdApp,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Tag,
  Typography
} from 'antd'
import {
  EditOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  MinusCircleOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { ProjectProperties } from '@shared/types'

const { Text } = Typography

/** 表单值结构：自定义字段以「键值对数组」形式编辑。 */
interface CustomFieldItem {
  key: string
  value: string
}

interface PropsFormValues {
  name: string
  leader: string
  contact: string
  members: string[]
  client?: string
  deadline?: string
  notes?: string
  customFields: CustomFieldItem[]
}

/** 横条上的单个「标签 + 值」字段。 */
function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <Space size={6}>
      <Text type="secondary">{label}</Text>
      {children}
    </Space>
  )
}

function missing(v: string | undefined): ReactNode {
  return v && v.trim() ? <Text>{v}</Text> : <Text type="secondary">未填写</Text>
}

export default function PropertyBar(): JSX.Element | null {
  const projectId = useAppStore((s) => s.currentProjectId)
  const [props, setProps] = useState<ProjectProperties | null>(null)
  const [editing, setEditing] = useState(false)
  const [form] = Form.useForm<PropsFormValues>()
  const { message } = AntdApp.useApp()

  // 拉取属性 + 订阅外部编辑同步；切换项目或卸载时取消订阅。
  useEffect(() => {
    if (!projectId) {
      setProps(null)
      return
    }
    let mounted = true
    api.properties.get(projectId).then((r) => {
      if (!mounted) return
      if (r.ok && r.data) setProps(r.data)
      else if (!r.ok) message.error(r.error ?? '加载属性失败')
    })
    const off = window.api.on('properties:changed', (p) => {
      const next = p as ProjectProperties
      if (next && next.projectId === projectId) setProps(next)
    })
    return () => {
      mounted = false
      off()
    }
  }, [projectId, message])

  if (!projectId) return null

  const openEdit = (): void => {
    if (!props) return
    form.setFieldsValue({
      name: props.name,
      leader: props.leader,
      contact: props.contact,
      members: props.members ?? [],
      client: props.client,
      deadline: props.deadline,
      notes: props.notes,
      customFields: Object.entries(props.custom ?? {}).map(([key, value]) => ({ key, value }))
    })
    setEditing(true)
  }

  const handleSave = async (values: PropsFormValues): Promise<void> => {
    if (!projectId) return
    const custom: Record<string, string> = {}
    for (const item of values.customFields ?? []) {
      const k = item.key?.trim()
      if (k) custom[k] = item.value ?? ''
    }
    const next: ProjectProperties = {
      projectId,
      name: values.name,
      leader: values.leader,
      contact: values.contact,
      members: values.members ?? [],
      client: values.client?.trim() || undefined,
      deadline: values.deadline?.trim() || undefined,
      notes: values.notes?.trim() || undefined,
      custom
    }
    const r = await api.properties.save(projectId, next)
    if (r.ok && r.data) {
      setProps(r.data)
      message.success('属性已保存')
      setEditing(false)
    } else {
      message.error(r.error ?? '保存失败')
    }
  }

  const openFile = async (): Promise<void> => {
    if (!projectId) return
    const r = await api.properties.openFile(projectId)
    if (r.ok) {
      message.info('已打开存档文件，编辑保存后软件会自动同步')
    } else {
      message.error(r.error ?? '打开存档文件失败')
    }
  }

  const members = props?.members ?? []

  return (
    <>
      <Card size="small" style={{ borderRadius: 8 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8
          }}
        >
          {props ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px 24px'
              }}
            >
              <Field label="项目名">
                <Text strong>{props.name || '未填写'}</Text>
              </Field>
              <Field label="总负责人">{missing(props.leader)}</Field>
              <Field label="对接人">{missing(props.contact)}</Field>
              <Field label="参与人员">
                {members.length > 0 ? (
                  <Space size={4} wrap>
                    {members.map((m, i) => (
                      <Tag key={`${m}-${i}`}>{m}</Tag>
                    ))}
                  </Space>
                ) : (
                  <Text type="secondary">未填写</Text>
                )}
              </Field>
            </div>
          ) : (
            <Text type="secondary">属性加载中…</Text>
          )}

          <Space>
            <Button size="small" icon={<EditOutlined />} disabled={!props} onClick={openEdit}>
              编辑属性
            </Button>
            <Button size="small" icon={<FolderOpenOutlined />} onClick={openFile}>
              打开存档文件
            </Button>
          </Space>
        </div>
      </Card>

      <Modal
        title="编辑项目属性"
        open={editing}
        onOk={() => form.submit()}
        onCancel={() => setEditing(false)}
        okText="保存"
        cancelText="取消"
        width={640}
        forceRender
      >
        <Form<PropsFormValues> form={form} layout="vertical" onFinish={handleSave}>
          <Form.Item
            name="name"
            label="项目名"
            rules={[{ required: true, message: '请输入项目名' }]}
          >
            <Input placeholder="项目名称" />
          </Form.Item>
          <div style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="leader" label="总负责人" style={{ flex: 1 }}>
              <Input placeholder="项目总负责人" />
            </Form.Item>
            <Form.Item name="contact" label="对接人" style={{ flex: 1 }}>
              <Input placeholder="对接人" />
            </Form.Item>
          </div>
          <Form.Item name="members" label="参与人员">
            <Select
              mode="tags"
              placeholder="输入后回车添加参与人员"
              tokenSeparators={[',', '，']}
              open={false}
            />
          </Form.Item>
          <div style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="client" label="客户 / 品牌" style={{ flex: 1 }}>
              <Input placeholder="客户或品牌名称" />
            </Form.Item>
            <Form.Item name="deadline" label="交付时间" style={{ flex: 1 }}>
              <Input placeholder="YYYY-MM-DD" />
            </Form.Item>
          </div>
          <Form.Item name="notes" label="备注">
            <Input.TextArea rows={2} placeholder="备注信息" />
          </Form.Item>

          <Form.List name="customFields">
            {(fields, { add, remove }) => (
              <div>
                <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                  自定义字段
                </Text>
                {fields.map(({ key, name }) => (
                  <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8 }}>
                    <Form.Item name={[name, 'key']} style={{ marginBottom: 0 }}>
                      <Input placeholder="字段名" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item name={[name, 'value']} style={{ marginBottom: 0 }}>
                      <Input placeholder="字段值" style={{ width: 260 }} />
                    </Form.Item>
                    <Button
                      type="text"
                      icon={<MinusCircleOutlined />}
                      onClick={() => remove(name)}
                      aria-label="删除该字段"
                    />
                  </Space>
                ))}
                <Button
                  type="dashed"
                  block
                  icon={<PlusOutlined />}
                  onClick={() => add({ key: '', value: '' })}
                >
                  添加自定义字段
                </Button>
              </div>
            )}
          </Form.List>
        </Form>
      </Modal>
    </>
  )
}
